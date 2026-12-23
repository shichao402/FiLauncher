//! 宿主级统一文件锁冲突治理（Preflight + Reactive 句柄归因 + 策略恢复）。
//!
//! 职责边界：
//! 1. **事前拦截（Preflight）**：对声明了 `conflictProcesses` 的写操作工具，在起跑前复用
//!    `occupancy::directory_processes` 拦截明显冲突进程（如写二进制构建工具遇到运行中的编辑器）。
//! 2. **事中归因（Reactive）**：对未声明 `conflictProcesses`（如零项目假设的 `svn-tool` / `git-tool`）或
//!    运行中撞到非预期进程锁的任意工具，通过「工具上报 `lockHint` 优先 + 宿主日志尾解析兜底」提取被锁文件路径，
//!    并调用 Windows Restart Manager (`RmGetList`) 精确反查持有该文件句柄的进程（失败或无路径时回退目录进程扫描）。
//! 3. **策略决策与安全闸门**：统一支持 `stop` / `cleanup-and-stop` / `kill-and-retry` 三档策略，
//!    所有强杀动作必须通过系统进程黑名单与工程归属安全闸门，杜绝误杀无关进程。

use crate::activity::project_paths;
use crate::domain::{normalize_root, root_key, Model};
use crate::occupancy;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockPolicy {
    Stop,
    CleanupAndStop,
    KillAndRetry,
}

impl LockPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            LockPolicy::Stop => "stop",
            LockPolicy::CleanupAndStop => "cleanup-and-stop",
            LockPolicy::KillAndRetry => "kill-and-retry",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "stop" => Some(LockPolicy::Stop),
            "cleanup-and-stop" => Some(LockPolicy::CleanupAndStop),
            "kill-and-retry" => Some(LockPolicy::KillAndRetry),
            _ => None,
        }
    }
}

pub fn validate_policy_field(owner: &str, value: Option<&Value>) -> Result<(), String> {
    let Some(v) = value.filter(|v| !v.is_null()) else { return Ok(()); };
    let ok = v.as_str().is_some_and(|s| LockPolicy::parse(s).is_some());
    if !ok {
        return Err(format!("「{owner}」的锁处理策略 lockPolicy 只能是 stop、cleanup-and-stop 或 kill-and-retry"));
    }
    Ok(())
}

/// 确定生效的锁策略：请求/步骤级显式指定优先，其次工具默认配置，缺省为 `stop`。
pub fn effective_policy(profile: Option<&Value>, override_val: Option<&str>) -> LockPolicy {
    if let Some(raw) = override_val.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(p) = LockPolicy::parse(raw) {
            return p;
        }
    }
    if let Some(raw) = profile.and_then(|p| p["lockPolicy"].as_str()) {
        if let Some(p) = LockPolicy::parse(raw) {
            return p;
        }
    }
    LockPolicy::Stop
}

#[derive(Debug, Clone)]
pub struct LockHint {
    pub files: Vec<String>,
    pub needs_recovery: bool,
}

#[derive(Debug, Clone)]
pub struct LockConflict {
    pub phase: &'static str, // "preflight" | "runtime"
    pub policy: LockPolicy,
    pub tool_id: String,
    pub tool_label: String,
    pub locked_files: Vec<String>,
    pub locked_processes: Vec<Value>,
    pub needs_recovery: bool,
    pub recovery_attempted: u32,
    pub summary: String,
}

impl LockConflict {
    pub fn to_json(&self) -> Value {
        json!({
            "phase": self.phase,
            "policy": self.policy.as_str(),
            "toolId": self.tool_id,
            "toolLabel": self.tool_label,
            "lockedFiles": self.locked_files,
            "lockedProcesses": self.locked_processes,
            "needsRecovery": self.needs_recovery,
            "recoveryAttempted": self.recovery_attempted,
            "summary": self.summary,
        })
    }
}

/// 硬黑名单：任何策略（含自动强杀与 resolve-lock）均永不结束的系统关键进程与非占锁宿主。
const PROTECTED_PROCESS_NAMES: &[&str] = &[
    "system",
    "registry",
    "smss.exe",
    "csrss.exe",
    "wininit.exe",
    "services.exe",
    "lsass.exe",
    "svchost.exe",
    "winlogon.exe",
    "dwm.exe",
    "explorer.exe",
    "conhost.exe",
    "fontdrvhost.exe",
    "taskmgr.exe",
    "unity hub.exe",
    "filauncher.exe",
];

pub fn is_protected_process(proc_item: &Value) -> bool {
    let pid = proc_item["pid"].as_u64().unwrap_or(0) as u32;
    if pid == 0 || pid == std::process::id() {
        return true;
    }
    let name = proc_item["name"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    let exe_name = proc_item["exe"]
        .as_str()
        .map(occupancy::path_key)
        .and_then(|p| p.rsplit('/').next().map(str::to_owned))
        .unwrap_or_default();
    PROTECTED_PROCESS_NAMES.iter().any(|p| *p == name || *p == exe_name)
}

/// 自动强杀安全闸门：
/// 1. 绝不结束受保护系统进程或 Launcher 自身；
/// 2. 必须能确认该进程归属于目标工程（exe/cmd 命中目标工程路径、或经句柄反查命中目标工程内被锁文件且匹配允许名/目录）。
pub fn is_safe_to_auto_kill(proc_item: &Value, target_paths: &[String], conflict_names: &[String]) -> bool {
    if is_protected_process(proc_item) {
        return false;
    }
    let needles: Vec<String> = target_paths
        .iter()
        .map(|p| occupancy::path_key(p))
        .filter(|k| k.len() >= 3)
        .collect();
    let matches_dir = !needles.is_empty()
        && needles.iter().any(|n| {
            proc_item["exe"].as_str().is_some_and(|e| occupancy::path_matches_text(e, n))
                || proc_item["cmd"].as_str().is_some_and(|c| occupancy::path_matches_text(c, n))
        });
    if matches_dir {
        return true;
    }
    // 若是 Windows Restart Manager 精确句柄反查得到的进程，且进程名命中声明的冲突进程列表，允许自动结束。
    if proc_item["source"].as_str() == Some("file-handle") && !conflict_names.is_empty() {
        let p = occupancy::Proc {
            pid: proc_item["pid"].as_u64().unwrap_or(0) as u32,
            name: proc_item["name"].as_str().map(str::to_owned),
            exe: proc_item["exe"].as_str().map(str::to_owned),
            cmd: proc_item["cmd"].as_str().map(str::to_owned),
            ..Default::default()
        };
        if occupancy::name_matches_filter(&p, conflict_names) {
            return true;
        }
    }
    false
}

/// 从工具配置提取声明的冲突进程列表（`conflictProcesses`）。
pub fn conflict_processes_of_profile(profile: Option<&Value>) -> Vec<String> {
    let Some(raw) = profile.map(|p| &p["conflictProcesses"]) else { return vec![]; };
    raw.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

/// 判断本次调用的参数是否属于纯只读操作（无需被写锁进程拦截）。
pub fn is_readonly_params(param_values: &Value, raw_params: &str) -> bool {
    if let Some(action) = param_values["action"].as_str().map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(action.as_str(), "status" | "fetch" | "info" | "log" | "query") {
            return true;
        }
    }
    if let Some(mode) = param_values["mode"].as_str() {
        let tokens: Vec<String> = mode
            .split_whitespace()
            .map(|t| t.trim_start_matches('-').to_ascii_lowercase())
            .collect();
        if !tokens.is_empty() && tokens.iter().all(|t| t == "query" || t == "skippause") {
            return true;
        }
    }
    // 定时任务步骤也可能把 --action status 写在 literal 或附加 params 里。
    let lower = raw_params.to_ascii_lowercase();
    for tok in ["--action status", "--action fetch", "--action info", "--action query"] {
        if lower.contains(tok) {
            return true;
        }
    }
    false
}

pub fn is_readonly_invocation(request: &Value) -> bool {
    if request["profile"]["readonly"].as_bool() == Some(true) {
        return true;
    }
    is_readonly_params(&request["paramValues"], request["profile"]["params"].as_str().unwrap_or(""))
}

/// 收集待执行请求的目标目录路径列表，供 Preflight 与 Reactive 锁守卫使用。
pub fn request_target_paths(m: &Model, request: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    let mut push = |raw: &str| {
        let norm = normalize_root(raw);
        if norm.is_empty() { return; }
        let key = root_key(&norm);
        if !paths.iter().any(|p: &String| root_key(p) == key) {
            paths.push(norm);
        }
    };
    if let Some(r) = request["projectRoot"].as_str() {
        push(r);
    }
    if let Some(pid) = request["project"]["id"].as_str() {
        if let Some(proj) = m.projects.iter().find(|p| p["id"].as_str() == Some(pid)) {
            let hydrated = crate::domain::hydrate_project(m, proj);
            for p in project_paths(&hydrated) {
                push(&p);
            }
        }
    }
    for p in project_paths(&request["project"]) {
        push(&p);
    }
    paths
}

fn format_process_list(procs: &[Value]) -> String {
    let roots: Vec<&Value> = procs.iter().filter(|p| p["isChild"] != true).collect();
    let list: Vec<&Value> = if roots.is_empty() { procs.iter().collect() } else { roots };
    let summary: Vec<String> = list
        .iter()
        .take(5)
        .map(|p| {
            let name = p["name"].as_str().filter(|s| !s.is_empty()).unwrap_or("进程");
            let app_label = p["appLabel"].as_str().filter(|s| !s.is_empty());
            let pid = p["pid"].as_u64().unwrap_or(0);
            let child_count = p["childCount"].as_u64().unwrap_or(0);
            let display = match app_label {
                Some(label) => format!("{label} ({name} #{pid}"),
                None => format!("{name} (#{pid}"),
            };
            if child_count > 0 {
                format!("{display}，含 {child_count} 个子进程)")
            } else {
                format!("{display})")
            }
        })
        .collect();
    let more = if list.len() > 5 {
        format!(" 等 {} 组进程", list.len())
    } else {
        String::new()
    };
    format!("{}{}", summary.join("、"), more)
}

fn format_file_list(files: &[String]) -> String {
    if files.is_empty() {
        return String::new();
    }
    let names: Vec<String> = files
        .iter()
        .take(3)
        .map(|f| {
            let norm = f.replace('\\', "/");
            norm.rsplit('/').next().unwrap_or(f).to_owned()
        })
        .collect();
    let more = if files.len() > 3 {
        format!(" 等 {} 个文件", files.len())
    } else {
        String::new()
    };
    format!("{}{}", names.join("、"), more)
}

/// 事前冲突检查（Preflight）：若工具声明了 `conflictProcesses` 且目标目录被这些进程占用，
/// 返回统一 `LockConflict`（`phase = "preflight"`）。
pub fn check_preflight(
    paths: &[String],
    conflicts: &[String],
    tool_id: &str,
    tool_label: &str,
    policy: LockPolicy,
    readonly: bool,
    force: bool,
) -> Option<LockConflict> {
    if conflicts.is_empty() || paths.is_empty() || force || readonly {
        return None;
    }
    let hits = match occupancy::directory_processes(paths, Some(conflicts)) {
        Ok(list) => list,
        Err(_) => return None,
    };
    if hits.is_empty() {
        return None;
    }
    let summary = format!(
        "前置检查拦截：检测到工程正被 {} 占用，继续执行「{}」可能因 DLL/文件锁导致更新或构建失败；请先关闭上述进程（可在「处理锁冲突」面板一键结束并重试）",
        format_process_list(&hits),
        tool_label,
    );
    Some(LockConflict {
        phase: "preflight",
        policy,
        tool_id: tool_id.to_owned(),
        tool_label: tool_label.to_owned(),
        locked_files: vec![],
        locked_processes: hits,
        needs_recovery: false,
        recovery_attempted: 0,
        summary,
    })
}

// ---------- 文件锁线索提取（双通道：工具主动上报 lockHint 优先 + 宿主日志尾解析兜底） ----------

fn is_file_lock_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let has_code = lower.contains("e720005")
        || lower.contains("e155009")
        || lower.contains("lnk1104")
        || lower.contains("access is denied")
        || lower.contains("being used by another process")
        || lower.contains("permission denied")
        || lower.contains("unlink of file")
        || lower.contains("unable to unlink old")
        || lower.contains("index.lock")
        || text.contains("拒绝访问")
        || text.contains("另一个程序正在使用此文件")
        || text.contains("正由另一进程使用");
    if !has_code {
        return false;
    }
    // 排除与本地文件锁无关的远端鉴权 Permission denied (publickey)
    if lower.contains("permission denied (publickey") || lower.contains("permission denied, please try again") {
        return false;
    }
    true
}

fn looks_like_file_path(raw: &str) -> bool {
    let s = raw.trim();
    if s.len() < 3 || s.len() > 520 {
        return false;
    }
    if s.starts_with("http://") || s.starts_with("https://") || s.starts_with("svn://") || s.starts_with("ssh://") {
        return false;
    }
    let bytes = s.as_bytes();
    let is_win_abs = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/');
    if is_win_abs {
        return true;
    }
    s.contains('/') || s.contains('\\')
}

fn resolve_candidate_path(raw: &str, base_dir: Option<&str>) -> Option<String> {
    let trimmed = raw.trim().trim_matches(|c| matches!(c, '\'' | '"' | '`' | '‘' | '’' | '“' | '”' | '.' | ',' | ';' | ':'));
    if !looks_like_file_path(trimmed) {
        return None;
    }
    let p = Path::new(trimmed);
    let resolved = if p.is_absolute() {
        trimmed.to_owned()
    } else if let Some(base) = base_dir.filter(|b| !b.is_empty()) {
        Path::new(base).join(trimmed).to_string_lossy().into_owned()
    } else {
        trimmed.to_owned()
    };
    let norm = normalize_root(&resolved);
    // 跳过 .svn 临时文件本身，优先保留真实目标文件路径（如 .dll / .exe）
    if norm.to_ascii_lowercase().contains("/.svn/tmp/") {
        return None;
    }
    Some(norm)
}

/// 从单行报错文本中抽取引号内路径，特别适配 SVN (`Can't move 'A' to 'B'`)、Git (`Unlink of file 'X' failed`)、LNK1104。
fn extract_paths_from_line(line: &str, base_dir: Option<&str>) -> Vec<String> {
    let mut found = Vec::new();
    let mut push = |raw: &str| {
        if let Some(p) = resolve_candidate_path(raw, base_dir) {
            if !found.iter().any(|x: &String| x.eq_ignore_ascii_case(&p)) {
                found.push(p);
            }
        }
    };

    // 1. 提取单引号 '...' 与双引号 "..." 包裹的路径（注意 SVN `Can't` 的撇号不是成对路径引号）。
    for quote in ['\'', '"'] {
        let mut chars = line.char_indices().peekable();
        while let Some((i, ch)) = chars.next() {
            if ch != quote {
                continue;
            }
            // 跳过英文缩写撇号（如 Can't）：前后都是字母。
            if quote == '\'' {
                let prev_alpha = i > 0 && line[..i].chars().last().is_some_and(|c| c.is_ascii_alphabetic());
                let next_alpha = chars.peek().is_some_and(|(_, c)| c.is_ascii_alphabetic());
                if prev_alpha && next_alpha {
                    continue;
                }
            }
            let start = i + ch.len_utf8();
            if let Some(rel_end) = line[start..].find(quote) {
                let candidate = &line[start..start + rel_end];
                push(candidate);
                // 快进迭代器跳过已消费区间
                let target_end = start + rel_end + quote.len_utf8();
                while let Some((idx, _)) = chars.peek() {
                    if *idx < target_end {
                        chars.next();
                    } else {
                        break;
                    }
                }
            }
        }
    }

    // 2. 兜底提取未加引号的 Windows 盘符路径（例如 `to D:\workspace\...\Foo.dll: 拒绝访问`）。
    let bytes = line.as_bytes();
    let mut idx = 0;
    while idx + 2 < bytes.len() {
        if bytes[idx].is_ascii_alphabetic()
            && bytes[idx + 1] == b':'
            && matches!(bytes[idx + 2], b'\\' | b'/')
            && (idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric())
        {
            let mut end = idx + 3;
            while end < bytes.len() {
                let b = bytes[end];
                if matches!(b, b'\r' | b'\n' | b'\'' | b'"' | b',' | b';' | b')' | b'>' | b'|') {
                    break;
                }
                if b == b':' && end > idx + 2 {
                    break;
                }
                end += 1;
            }
            let slice = line[idx..end].trim();
            push(slice);
            idx = end;
        } else {
            idx += 1;
        }
    }

    found
}

/// 从工具返回 JSON 与最近日志尾行中提取文件锁线索。
pub fn extract_lock_hint(value: &Value, log_tail: &[String], target_paths: &[String]) -> Option<LockHint> {
    let base_dir = target_paths.first().map(String::as_str);

    // 通道 1：工具主动通过 result.lockHint 上报
    let hint_obj = if value["result"]["lockHint"].is_object() {
        Some(&value["result"]["lockHint"])
    } else if value["lockHint"].is_object() {
        Some(&value["lockHint"])
    } else {
        None
    };
    if let Some(h) = hint_obj {
        let mut files: Vec<String> = Vec::new();
        for f in h["files"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if let Some(norm) = resolve_candidate_path(f, base_dir) {
                if !files.iter().any(|x| x.eq_ignore_ascii_case(&norm)) {
                    files.push(norm);
                }
            }
        }
        let needs_recovery = h["needsRecovery"].as_bool().unwrap_or(true);
        return Some(LockHint { files, needs_recovery });
    }

    // 通道 1b：原子工具抛出标准异常码 FILE_LOCK（即使未提供具体文件路径，也触发 RmGetList/目录反查）
    let err_obj = if value["result"]["error"].is_object() {
        Some(&value["result"]["error"])
    } else if value["error"].is_object() {
        Some(&value["error"])
    } else {
        None
    };
    if let Some(e) = err_obj {
        if e["code"].as_str() == Some("FILE_LOCK") {
            let mut files: Vec<String> = Vec::new();
            if let Some(detail) = e["detail"].as_str() {
                for p in extract_paths_from_line(detail, base_dir) {
                    if !files.iter().any(|x| x.eq_ignore_ascii_case(&p)) {
                        files.push(p);
                    }
                }
            }
            for s in log_tail {
                for p in extract_paths_from_line(s, base_dir) {
                    if !files.iter().any(|x| x.eq_ignore_ascii_case(&p)) {
                        files.push(p);
                    }
                }
            }
            let needs_recovery = e["recoverable"].as_bool().unwrap_or(true);
            return Some(LockHint { files, needs_recovery });
        }
    }

    // 通道 2：汇总结果摘要、detail、tail 与日志尾行进行通用解析
    let mut lines: Vec<String> = Vec::new();
    for key in ["summary", "detail"] {
        if let Some(s) = value[key].as_str().filter(|s| !s.is_empty()) {
            lines.push(s.to_owned());
        }
    }
    for arr in [&value["tail"], &value["result"]["tail"]] {
        for s in arr.as_array().into_iter().flatten().filter_map(Value::as_str) {
            lines.push(s.to_owned());
        }
    }
    for s in log_tail {
        lines.push(s.clone());
    }
    // 兼容定时任务单步嵌套 errors/details
    if let Some(steps) = value["result"]["steps"].as_array() {
        for st in steps {
            if let Some(s) = st["summary"].as_str() {
                lines.push(s.to_owned());
            }
            for arr in [&st["errors"], &st["details"]] {
                for s in arr.as_array().into_iter().flatten().filter_map(Value::as_str) {
                    lines.push(s.to_owned());
                }
            }
        }
    }

    let lock_lines: Vec<&String> = lines.iter().filter(|l| is_file_lock_text(l)).collect();
    if lock_lines.is_empty() {
        return None;
    }

    let mut files = Vec::new();
    let mut needs_recovery = false;
    for l in &lock_lines {
        let lower = l.to_ascii_lowercase();
        if lower.contains("e720005") || lower.contains("e155009") || lower.contains("e155004") || lower.contains("index.lock") || lower.contains("svn:") {
            needs_recovery = true;
        }
        for p in extract_paths_from_line(l, base_dir) {
            if !files.iter().any(|x: &String| x.eq_ignore_ascii_case(&p)) {
                files.push(p);
            }
        }
    }
    Some(LockHint { files, needs_recovery })
}

// ---------- Windows Restart Manager 精确文件句柄反查 ----------

fn expand_rm_target_files(files: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let push_unique = |list: &mut Vec<String>, path_str: String| {
        if list.len() >= 32 {
            return;
        }
        if !list.iter().any(|x| x.eq_ignore_ascii_case(&path_str)) {
            list.push(path_str);
        }
    };
    for raw in files {
        if out.len() >= 32 {
            break;
        }
        let clean = crate::domain::strip_verbatim(raw);
        let p = Path::new(&clean);
        if p.is_file() {
            push_unique(&mut out, clean);
            continue;
        }
        if p.is_dir() {
            let Ok(entries) = std::fs::read_dir(p) else { continue; };
            let mut preferred: Vec<String> = Vec::new();
            let mut others: Vec<String> = Vec::new();
            for entry in entries.flatten() {
                let ep = entry.path();
                if !ep.is_file() {
                    continue;
                }
                let s = crate::domain::strip_verbatim(&ep.to_string_lossy());
                let lower = s.to_ascii_lowercase();
                if lower.ends_with(".log")
                    || lower.ends_with(".dll")
                    || lower.ends_with(".exe")
                    || lower.ends_with(".lock")
                    || lower.ends_with(".db")
                {
                    preferred.push(s);
                } else {
                    others.push(s);
                }
            }
            for item in preferred.into_iter().chain(others).take(16) {
                push_unique(&mut out, item);
            }
        }
    }
    out
}

#[cfg(windows)]
pub(crate) fn query_restart_manager_pids(files: &[String]) -> Vec<(u32, String)> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows::Win32::System::RestartManager::{
        RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY, RM_PROCESS_INFO,
    };

    let targets = expand_rm_target_files(files);
    let existing: Vec<Vec<u16>> = targets
        .iter()
        .map(|f| {
            let win_path = f.replace('/', "\\");
            OsStr::new(&win_path).encode_wide().chain(std::iter::once(0)).collect()
        })
        .collect();
    if existing.is_empty() {
        return vec![];
    }

    let mut session: u32 = 0;
    let mut key_buf = vec![0u16; (CCH_RM_SESSION_KEY as usize) + 1];
    let start_err = unsafe { RmStartSession(&mut session, Some(0), PWSTR(key_buf.as_mut_ptr())) };
    if start_err != ERROR_SUCCESS {
        return vec![];
    }
    struct RmSessionGuard(u32);
    impl Drop for RmSessionGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }
    let _guard = RmSessionGuard(session);

    let ptrs: Vec<PCWSTR> = existing.iter().map(|w| PCWSTR(w.as_ptr())).collect();
    let reg_err = unsafe { RmRegisterResources(session, Some(&ptrs), None, None) };
    if reg_err != ERROR_SUCCESS {
        return vec![];
    }

    let mut needed: u32 = 0;
    let mut count: u32 = 0;
    let mut reboot: u32 = 0;
    let probe_err = unsafe { RmGetList(session, &mut needed, &mut count, None, &mut reboot) };
    if probe_err != ERROR_MORE_DATA || needed == 0 {
        return vec![];
    }

    let cap = (needed as usize).min(128);
    let mut infos: Vec<RM_PROCESS_INFO> = vec![RM_PROCESS_INFO::default(); cap];
    let mut actual_count = cap as u32;
    let list_err = unsafe {
        RmGetList(
            session,
            &mut needed,
            &mut actual_count,
            Some(infos.as_mut_ptr()),
            &mut reboot,
        )
    };
    if list_err != ERROR_SUCCESS && list_err != ERROR_MORE_DATA {
        return vec![];
    }

    let me = std::process::id();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for info in infos.into_iter().take(actual_count as usize) {
        let pid = info.Process.dwProcessId;
        if pid == 0 || pid == me || !seen.insert(pid) {
            continue;
        }
        let end = info.strAppName.iter().position(|&c| c == 0).unwrap_or(info.strAppName.len());
        let app_name = String::from_utf16_lossy(&info.strAppName[..end]).trim().to_owned();
        out.push((pid, app_name));
    }
    out
}

#[cfg(not(windows))]
pub(crate) fn query_restart_manager_pids(_files: &[String]) -> Vec<(u32, String)> {
    vec![]
}

/// 精确反查持有指定文件句柄的进程（优先 Windows Restart Manager `RmGetList`），
/// 并通过 `occupancy::snapshot` 补全进程 `name` / `exe` / `cmd` / `created`。
pub fn file_lock_processes(files: &[String]) -> Vec<Value> {
    let rm_hits = query_restart_manager_pids(files);
    if rm_hits.is_empty() {
        return vec![];
    }
    let procs = occupancy::snapshot().map(|(_, p)| p).unwrap_or_default();
    rm_hits
        .into_iter()
        .map(|(pid, rm_name)| {
            if let Some(p) = procs.iter().find(|x| x.pid == pid) {
                json!({
                    "pid": p.pid,
                    "name": p.name.clone().filter(|s| !s.is_empty()).unwrap_or(rm_name),
                    "exe": p.exe,
                    "cmd": p.cmd,
                    "created": p.created,
                    "appId": "",
                    "reason": "持有被锁文件句柄",
                    "source": "file-handle",
                })
            } else {
                json!({
                    "pid": pid,
                    "name": if rm_name.is_empty() { format!("PID {pid}") } else { rm_name },
                    "exe": Value::Null,
                    "cmd": Value::Null,
                    "created": 0,
                    "appId": "",
                    "reason": "持有被锁文件句柄",
                    "source": "file-handle",
                })
            }
        })
        .collect()
}

/// 事中/事后锁冲突归因：统一走 `occupancy::collect_project_processes`（声明式工具观测 +
/// `RmGetList` 精确句柄反查 + 目录外部进程 + 父子进程树归组），保证与卡片按钮亮灯完全同源。
#[allow(clippy::too_many_arguments)]
pub fn diagnose_runtime_conflict(
    value: &Value,
    log_tail: &[String],
    target_paths: &[String],
    conflict_names: &[String],
    tool_id: &str,
    tool_label: &str,
    policy: LockPolicy,
    recovery_attempted: u32,
    settings: &Value,
    card: &Value,
    entry: Option<&occupancy::Entry>,
) -> Option<LockConflict> {
    let hint = extract_lock_hint(value, log_tail, target_paths)?;
    let rm_hits = query_restart_manager_pids(&hint.files);
    let mut locked_procs = match occupancy::collect_project_processes(settings, card, entry, target_paths, &rm_hits) {
        Ok(unified) if !unified.is_empty() => unified,
        _ => {
            if !rm_hits.is_empty() {
                file_lock_processes(&hint.files)
            } else {
                vec![]
            }
        }
    };
    if locked_procs.is_empty() && !target_paths.is_empty() {
        let filter = if conflict_names.is_empty() { None } else { Some(conflict_names) };
        locked_procs = occupancy::directory_processes(target_paths, filter).unwrap_or_default();
        if locked_procs.is_empty() && filter.is_some() {
            locked_procs = occupancy::directory_processes(target_paths, None).unwrap_or_default();
        }
        for p in &mut locked_procs {
            if let Some(obj) = p.as_object_mut() {
                obj.insert("source".into(), json!("directory"));
                obj.insert("reason".into(), json!("目录占用进程（回退推断）"));
            }
        }
    }

    let file_part = format_file_list(&hint.files);
    let summary = match (!file_part.is_empty(), !locked_procs.is_empty()) {
        (true, true) => format!(
            "文件锁冲突：「{}」写入 {} 时被 {} 占用；请先结束占锁进程后重试（重试时将自动解锁续传）",
            tool_label,
            file_part,
            format_process_list(&locked_procs),
        ),
        (false, true) => format!(
            "文件锁冲突：「{}」执行时遇到文件占用，检测到工程关联进程 {}；请先结束占锁进程后重试",
            tool_label,
            format_process_list(&locked_procs),
        ),
        (true, false) => format!(
            "文件锁冲突：「{}」写入 {} 时被拒绝访问（当前未检测到持续占锁进程，可能是瞬时句柄冲突）；请直接重试",
            tool_label,
            file_part,
        ),
        (false, false) => format!(
            "文件锁冲突：「{}」遇到文件占用/拒绝访问（未定位到持续占锁进程）；请检查后重试",
            tool_label,
        ),
    };

    Some(LockConflict {
        phase: "runtime",
        policy,
        tool_id: tool_id.to_owned(),
        tool_label: tool_label.to_owned(),
        locked_files: hint.files,
        locked_processes: locked_procs,
        needs_recovery: hint.needs_recovery,
        recovery_attempted,
        summary,
    })
}

/// 强杀指定进程并轮询确认其全部退出，确保 Windows 内核释放文件句柄。
pub fn kill_and_wait_exit(pids: &[u32], timeout_ms: u64) -> Vec<u32> {
    if pids.is_empty() {
        return vec![];
    }
    let killed = occupancy::kill_pids(pids);
    if killed.is_empty() {
        return killed;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(300));
    while Instant::now() < deadline {
        let alive = match occupancy::snapshot() {
            Ok((_, procs)) => killed.iter().any(|pid| procs.iter().any(|p| p.pid == *pid)),
            Err(_) => false,
        };
        if !alive {
            // 进程退出后再给 OS 极短缓冲以完成句柄关闭与文件系统刷盘
            thread::sleep(Duration::from_millis(120));
            break;
        }
        thread::sleep(Duration::from_millis(150));
    }
    killed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_svn_and_git_locked_files() {
        let log = vec![
            "Updating 'D:\\workspace\\Demo_Trunk1':".to_owned(),
            "svn: E720005: Can't move 'D:\\workspace\\Demo_Trunk1\\.svn\\tmp\\svn-1234' to 'D:\\workspace\\Demo_Trunk1\\Project\\Assets\\Plugins\\CustomUI_Unity.dll': 拒绝访问。".to_owned(),
        ];
        let hint = extract_lock_hint(&json!({}), &log, &["D:/workspace/Demo_Trunk1".into()]).expect("should detect svn lock");
        assert!(hint.needs_recovery);
        assert_eq!(hint.files, vec!["D:/workspace/Demo_Trunk1/Project/Assets/Plugins/CustomUI_Unity.dll"]);

        let git_log = vec![
            "error: unable to unlink old 'Assets/Plugins/AppCore.dll': Permission denied".to_owned(),
        ];
        let git_hint = extract_lock_hint(&json!({}), &git_log, &["D:/workspace/Repo".into()]).expect("should detect git lock");
        assert_eq!(git_hint.files, vec!["D:/workspace/Repo/Assets/Plugins/AppCore.dll"]);
    }

    #[test]
    fn ignores_ssh_auth_permission_denied() {
        let ssh_log = vec!["git@git.example.com: Permission denied (publickey).".to_owned()];
        assert!(extract_lock_hint(&json!({}), &ssh_log, &["D:/workspace/Repo".into()]).is_none());
    }

    #[test]
    fn tool_reported_lock_hint_takes_precedence() {
        let val = json!({
            "ok": false,
            "result": {
                "failed": true,
                "lockHint": {
                    "files": ["D:\\workspace\\Demo_Trunk1\\Project\\AppCore.dll"],
                    "needsRecovery": true
                }
            }
        });
        let hint = extract_lock_hint(&val, &[], &["D:/workspace/Demo_Trunk1".into()]).expect("hint from tool");
        assert_eq!(hint.files, vec!["D:/workspace/Demo_Trunk1/Project/AppCore.dll"]);
        assert!(hint.needs_recovery);
    }

    #[test]
    fn safety_gate_blocks_system_processes_and_unrelated_dirs() {
        let paths = vec!["D:/workspace/Demo_Trunk1".to_owned()];
        let conflicts = vec!["Unity.exe".to_owned()];

        let explorer = json!({"pid": 4200, "name": "explorer.exe", "exe": "C:/Windows/explorer.exe", "cmd": "explorer.exe D:/workspace/Demo_Trunk1", "source": "file-handle"});
        assert!(!is_safe_to_auto_kill(&explorer, &paths, &conflicts), "system process must never be auto-killed");

        let unrelated = json!({"pid": 5500, "name": "notepad.exe", "exe": "C:/Windows/notepad.exe", "cmd": "notepad.exe D:/other/foo.txt", "source": "file-handle"});
        assert!(!is_safe_to_auto_kill(&unrelated, &paths, &conflicts), "unrelated process must not be auto-killed");

        let unity_in_proj = json!({"pid": 69024, "name": "Unity.exe", "exe": "D:/workspace/Demo_Trunk1/UnityEngine/Unity.exe", "cmd": "Unity.exe -projectPath D:/workspace/Demo_Trunk1/Project", "source": "file-handle"});
        assert!(is_safe_to_auto_kill(&unity_in_proj, &paths, &conflicts), "process inside project dir passes safety gate");

        let unity_handle_only = json!({"pid": 69025, "name": "Unity.exe", "exe": "C:/Program Files/Unity/Editor/Unity.exe", "cmd": "", "source": "file-handle"});
        assert!(is_safe_to_auto_kill(&unity_handle_only, &paths, &conflicts), "RmGetList file-handle hit matching conflictProcesses passes safety gate");
    }

    #[test]
    fn readonly_invocations_are_recognized() {
        assert!(is_readonly_invocation(&json!({"paramValues": {"action": "status"}})));
        assert!(is_readonly_invocation(&json!({"paramValues": {"mode": "query SkipPause"}})));
        assert!(!is_readonly_invocation(&json!({"paramValues": {"action": "update"}})));
        assert!(!is_readonly_invocation(&json!({"paramValues": {"mode": "quick build"}})));
    }

    #[test]
    fn policy_validation_and_resolution() {
        assert!(validate_policy_field("svn-tool", Some(&json!("stop"))).is_ok());
        assert!(validate_policy_field("svn-tool", Some(&json!("cleanup-and-stop"))).is_ok());
        assert!(validate_policy_field("svn-tool", Some(&json!("kill-and-retry"))).is_ok());
        assert!(validate_policy_field("svn-tool", Some(&json!("invalid"))).is_err());

        let profile = json!({"lockPolicy": "cleanup-and-stop"});
        assert_eq!(effective_policy(Some(&profile), None), LockPolicy::CleanupAndStop);
        assert_eq!(effective_policy(Some(&profile), Some("kill-and-retry")), LockPolicy::KillAndRetry);
        assert_eq!(effective_policy(None, None), LockPolicy::Stop);
    }

    #[test]
    fn cleans_verbatim_prefix_and_summarizes_root_processes() {
        let log = vec![
            "svn: E720005: Can't remove directory '//?/E:/demo-pool-full/slots/s01/Project/Logs': 拒绝访问。".to_owned(),
        ];
        let hint = extract_lock_hint(&json!({}), &log, &["E:/demo-pool-full/slots/s01".into()]).expect("verbatim lock hint");
        assert_eq!(hint.files, vec!["E:/demo-pool-full/slots/s01/Project/Logs"]);

        let procs = vec![
            json!({"pid": 1000, "name": "Unity.exe", "appLabel": "UnityEditor", "isChild": false, "childCount": 32}),
            json!({"pid": 1001, "name": "UnityShaderCompiler.exe", "appLabel": "UnityEditor", "isChild": true, "childCount": 0}),
        ];
        let text = format_process_list(&procs);
        assert!(text.contains("UnityEditor (Unity.exe #1000，含 32 个子进程)"), "got: {text}");
        assert!(!text.contains("UnityShaderCompiler.exe"), "child should not crowd summary: {text}");
    }
}
