//! 实时占用观测：按工具配置声明式识别当前打开工程的 GUI 应用，驱动卡片亮灯与槽位保护；
//! 连续空闲超过宽限期后自动收工（只解除 Launcher 自己的保护、只释放 Launcher 自己的租约）。
//!
//! 不依赖固定启动链路：从 Launcher 点击启动只登记 60 秒启动保护窗，实时观测命中后立即消费清除；
//! Rider 等 JetBrains IDE 优先匹配可见主窗口标题里的工程路径，再用最近打开工程列表（opened 条目）兜底；
//! GUI 应用按可执行名和命令行里的工程路径边界匹配，支持排除参数（如 `-batchmode`）；
//! 桌面手动打开的应用同样参与观测，自动亮灯并保护槽位。判定空闲后真正收工的仍是 Python 端，
//! 它会再核对一次占用，发现占用就拒绝。
//! 池里遗留的 `filauncher:` 保护（崩溃、旧版本、超时被杀的工具）会被收编，按同样规则空闲后收工。

use crate::domain::{normalize_root, persist, root_key, strip_verbatim, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_GRACE_MINUTES: u64 = 30;
const FIRST_SCAN: Duration = Duration::from_millis(300);
const INTERVAL: Duration = Duration::from_secs(15);
/// 从 Launcher 点击启动后，等待目标进程/窗口/IDE 方案落盘的最长启动保护窗（ms）。
/// 一旦实时观测命中目标工具，该保护窗立即消费清除，后续关窗/退出立刻灭灯。
pub const LAUNCH_GRACE_MS: u64 = 60_000;
const MAX_SESSIONS: usize = 32;
const MAX_SIGNALS: usize = 8;

pub fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

/// 后台扫描唤醒器：在 open / kill / release / sync 后立即触发一次观测扫描，避免用户干等 15 秒。
fn scan_notifier() -> &'static (Mutex<u64>, Condvar) {
    static NOTIFIER: OnceLock<(Mutex<u64>, Condvar)> = OnceLock::new();
    NOTIFIER.get_or_init(|| (Mutex::new(0), Condvar::new()))
}

pub fn trigger_scan() {
    let (lock, cvar) = scan_notifier();
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    pub pid: u32,
    /// 被观测进程的创建时间（ms）；0 表示启动保护期尚未观测到目标进程。
    pub created: u64,
    pub launched_at: u64,
    pub executable: String,
    pub app_id: String,
    pub confirmed: bool,
    /// launching：刚从 Launcher 启动的短暂保护窗；observed：进程路径命中；
    /// window：主窗口标题命中；jetbrains-xml：JetBrains 已打开方案命中。
    pub via: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub window_match: String,
    #[serde(default)]
    pub window_seen: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    /// 工程简要信息（id / poolId / poolRoot / branch），自动收工请求直接使用。
    pub project: Value,
    /// 稳定入口与物理槽位目录，用于路径匹配。
    pub paths: Vec<String>,
    /// Launcher 在池里持有的保护，收工时逐一解除。
    pub hold_ids: Vec<String>,
    pub sessions: Vec<Session>,
    /// 兼容历史字段（不再收编遗留保护）。
    pub adopted: bool,
    /// active / idle / releasing / released
    pub state: String,
    pub idle_since: Option<u64>,
    pub signals: Vec<String>,
    pub message: Option<String>,
    pub task_id: Option<String>,
    /// 登记或收工结束的时间（ms）；扫描用它判断池状态读取是否晚于这次变化。
    pub updated_at: u64,
}

pub type Board = BTreeMap<String, Entry>;

pub fn load_board(file: &Path) -> Board {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Board::new(),
        Err(error) => { eprintln!("无法读取占用记录，已忽略：{error}"); return Board::new(); }
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|error| { eprintln!("占用记录损坏，已忽略：{error}"); Board::new() })
}

fn brief(project: &Value) -> Value {
    json!({"id":project["id"],"origin":project["origin"],"poolId":project["poolId"],"poolRoot":project["poolRoot"],"root":project["root"],
        "branch":project["branch"],"copyId":project["copyId"],"pinnedSlot":project["pinnedSlot"],"linkName":project["linkName"]})
}

/// 本地/直连/固定独占工程不走自动收工流程：占用只用于实时展示，空闲后清理显示记录，不释放持久独占锁。
pub fn is_display_only(entry: &Entry) -> bool {
    matches!(entry.project["origin"].as_str(), Some("direct" | "local" | "git" | "copy"))
        || entry.project["pinnedSlot"] == true
}

/// 清理已空闲且无需自动收工的条目（含直连卡、固定独占卡、以及无池保护的外部手动打开观测条目）。
pub fn drop_idle_local(board: &mut Board) -> bool {
    let before = board.len();
    board.retain(|_, entry| !(entry.state == "idle" && (is_display_only(entry) || entry.hold_ids.is_empty())));
    board.len() != before
}

/// 比较用路径键：去 verbatim 前缀、`\` 转 `/`、小写、去末尾分隔符。
pub fn path_key(raw: &str) -> String {
    strip_verbatim(raw).replace('\\', "/").to_lowercase().trim_end_matches('/').to_owned()
}

fn push_unique(list: &mut Vec<String>, value: &str) {
    if !value.is_empty() && !list.iter().any(|x| x == value) { list.push(value.to_owned()); }
}

/// open 成功后登记启动保护窗与池保护；后续由实时观测引擎接管并自动消费保护窗。
pub fn register(board: &mut Board, project: &Value, session: &Value) {
    let Some(id) = project["id"].as_str() else { return };
    let pid = session["pid"].as_u64().and_then(|p| u32::try_from(p).ok()).unwrap_or(0);
    let launched_at = session["launchedAt"].as_f64().map(|s| (s * 1000.0) as u64).unwrap_or_else(now_ms);
    let app_id = session["appId"].as_str().unwrap_or("").trim().to_owned();
    let hold_id = session["holdId"].as_str().unwrap_or("").trim();
    if app_id.is_empty() && hold_id.is_empty() { return; }

    let entry = board.entry(id.to_owned()).or_default();
    if entry.state == "released" { *entry = Entry::default(); }
    entry.project = brief(project);
    entry.adopted = false;
    for path in session["paths"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        if !entry.paths.iter().any(|p| path_key(p) == path_key(path)) { entry.paths.push(path.to_owned()); }
    }
    push_unique(&mut entry.hold_ids, hold_id);
    if !app_id.is_empty() {
        let window_match = session["windowMatch"].as_str().unwrap_or("").trim().to_owned();
        entry.sessions.retain(|s| !(s.via == "launching" && s.app_id == app_id));
        entry.sessions.push(Session {
            pid,
            created: 0,
            launched_at,
            executable: session["executable"].as_str().unwrap_or("").to_owned(),
            app_id: app_id.clone(),
            confirmed: false,
            via: "launching".into(),
            window_match,
            window_seen: false,
            reason: "正在启动".into(),
        });
        let sig = format!("{app_id}（启动中）");
        if !entry.signals.iter().any(|x| x == &sig) {
            entry.signals.push(sig);
            entry.signals.truncate(MAX_SIGNALS);
        }
    }
    if entry.sessions.len() > MAX_SESSIONS {
        let extra = entry.sessions.len() - MAX_SESSIONS;
        entry.sessions.drain(..extra);
    }
    entry.state = "active".into();
    entry.idle_since = None;
    entry.message = None;
    entry.task_id = None;
    entry.updated_at = now_ms();
}

/// 收工任务结束。成功：标记 released（下一轮扫描读到池里已无保护后删除）。
/// 失败：置回 active，由实时观测重新判定是否真正空闲。
pub fn release_finished(board: &mut Board, id: &str, succeeded: bool, _auto: bool, message: &str) {
    let Some(entry) = board.get_mut(id) else { return };
    entry.task_id = None;
    entry.updated_at = now_ms();
    if succeeded {
        entry.state = "released".into();
        entry.sessions.clear();
        entry.signals.clear();
        entry.idle_since = None;
        entry.message = None;
        return;
    }
    entry.state = "active".into();
    entry.idle_since = None;
    entry.message = Some(format!("收工未完成：{message}"));
}

pub fn view(entry: &Entry, grace_ms: u64) -> Value {
    if entry.state == "released" { return Value::Null; }
    let mut app_ids: Vec<&str> = entry.sessions.iter().map(|s| s.app_id.as_str()).filter(|id| !id.is_empty()).collect();
    app_ids.sort_unstable();
    app_ids.dedup();
    json!({"state":entry.state,"signals":entry.signals,"appIds":app_ids,"idleSince":entry.idle_since,
        "releaseAt":entry.idle_since.filter(|_| entry.state == "idle" && !is_display_only(entry) && !entry.hold_ids.is_empty()).map(|t| t + grace_ms),
        "sessions":entry.sessions.len(),"adopted":entry.adopted,"message":entry.message})
}

pub fn grace_ms(settings: &Value) -> u64 {
    settings["occupancy"]["graceMinutes"].as_u64().unwrap_or(DEFAULT_GRACE_MINUTES).clamp(1, 1440) * 60_000
}

// ---------- 进程与窗口快照 ----------

#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Proc {
    #[serde(rename = "p")] pub pid: u32,
    #[serde(rename = "pp")] pub ppid: u32,
    #[serde(rename = "n")] pub name: Option<String>,
    #[serde(rename = "e")] pub exe: Option<String>,
    #[serde(rename = "c")] pub cmd: Option<String>,
    /// 创建时间（Unix ms）；0 表示未知。
    #[serde(rename = "t")] pub created: u64,
}

/// ConvertTo-Json 对单个对象不包数组。空快照视为失败：宁可本轮不判定，也不误判空闲。
pub fn parse_snapshot(text: &str) -> Result<Vec<Proc>, String> {
    let text = text.trim().trim_start_matches('\u{feff}');
    if text.is_empty() { return Err("进程快照为空".into()); }
    let value: Value = serde_json::from_str(text).map_err(|e| format!("进程快照解析失败：{e}"))?;
    let items = match value { Value::Array(items) => items, other => vec![other] };
    let procs: Vec<Proc> = items.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
    if procs.is_empty() { return Err("进程快照为空".into()); }
    Ok(procs)
}

#[cfg(windows)]
pub(crate) fn snapshot() -> Result<(u64, Vec<Proc>), String> {
    use std::{io::Read, os::windows::process::CommandExt, process::{Command, Stdio}, time::Instant};
    const SCRIPT: &str = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object {[pscustomobject]@{p=$_.ProcessId;pp=$_.ParentProcessId;n=$_.Name;e=$_.ExecutablePath;c=$_.CommandLine;t=if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}} | ConvertTo-Json -Compress";
    let taken = now_ms();
    let mut child = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .creation_flags(0x08000000).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|e| format!("无法启动进程快照：{e}"))?;
    let mut stdout = child.stdout.take().ok_or("无法读取进程快照")?;
    let reader = thread::spawn(move || { let mut buffer = vec![]; let _ = stdout.read_to_end(&mut buffer); buffer });
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(100)),
            _ => { let _ = child.kill(); let _ = child.wait(); let _ = reader.join(); return Err("进程快照超时".into()); }
        }
    };
    let buffer = reader.join().map_err(|_| "进程快照读取异常")?;
    if !status.success() { return Err(format!("进程快照失败，exit={status}")); }
    parse_snapshot(&String::from_utf8_lossy(&buffer)).map(|procs| (taken, procs))
}
#[cfg(not(windows))]
pub(crate) fn snapshot() -> Result<(u64, Vec<Proc>), String> { Err("占用跟踪首版仅支持 Windows".into()) }

#[derive(Clone, Debug, Default, PartialEq)]
pub struct WindowInfo {
    pub pid: u32,
    pub title: String,
    /// true 表示无 owner 且非 WS_EX_TOOLWINDOW 的顶层主窗口（排除模态对话框与悬浮工具条）。
    pub is_main: bool,
}

/// 枚举当前桌面会话所有可见且带非空标题的顶层窗口（最小化到任务栏的窗口仍为可见）。
#[cfg(windows)]
pub(crate) fn snapshot_windows() -> Option<Vec<WindowInfo>> {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW,
    };
    use windows::core::BOOL;

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return BOOL(1);
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize]);
        let title = title.trim();
        if title.is_empty() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != 0 {
            let owner = GetWindow(hwnd, GW_OWNER).unwrap_or(HWND(std::ptr::null_mut()));
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let is_main = owner.0.is_null() && (ex_style & WS_EX_TOOLWINDOW.0) == 0;
            let list = &mut *(lparam.0 as *mut Vec<WindowInfo>);
            list.push(WindowInfo { pid, title: title.to_owned(), is_main });
        }
        BOOL(1)
    }

    let mut list: Vec<WindowInfo> = Vec::new();
    let ok = unsafe { EnumWindows(Some(callback), LPARAM(&mut list as *mut _ as isize)) }.is_ok();
    if !ok || list.is_empty() {
        return None;
    }
    Some(list)
}

#[cfg(not(windows))]
pub(crate) fn snapshot_windows() -> Option<Vec<WindowInfo>> { None }

// ---------- JetBrains IDE 已打开方案读取（单开与不同名方案兜底） ----------

#[derive(Clone, Debug, Default, PartialEq)]
pub struct JetBrainsOpened {
    pub path: String,
    pub display_name: String,
    pub activation_ts: u64,
}

fn jetbrains_product_prefix(exe: &str) -> Option<&'static str> {
    let base = path_key(exe);
    let file = base.rsplit('/').next().unwrap_or("");
    match file {
        "rider64.exe" | "rider.exe" => Some("Rider"),
        "idea64.exe" | "idea.exe" => Some("IntelliJIdea"),
        "clion64.exe" | "clion.exe" => Some("CLion"),
        "pycharm64.exe" | "pycharm.exe" => Some("PyCharm"),
        "webstorm64.exe" | "webstorm.exe" => Some("WebStorm"),
        "goland64.exe" | "goland.exe" => Some("GoLand"),
        "datagrip64.exe" | "datagrip.exe" => Some("DataGrip"),
        "phpstorm64.exe" | "phpstorm.exe" => Some("PhpStorm"),
        "rubymine64.exe" | "rubymine.exe" => Some("RubyMine"),
        _ => None,
    }
}

fn unescape_xml(raw: &str) -> String {
    raw.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn extract_xml_attr(tag: &str, attr: &str) -> Option<String> {
    let pattern = format!(r#"{attr}=""#);
    let pos = tag.find(&pattern)?;
    let rest = &tag[pos + pattern.len()..];
    let end = rest.find('"')?;
    Some(unescape_xml(&rest[..end]))
}

/// 纯函数：解析 JetBrains `recentSolutions.xml` / `recentProjects.xml` 中所有 `opened="true"` 的项目条目。
pub(crate) fn parse_jetbrains_recent_xml(xml: &str, user_home: &str) -> Vec<JetBrainsOpened> {
    let mut out = Vec::new();
    let home_norm = strip_verbatim(user_home).replace('\\', "/").trim_end_matches('/').to_owned();
    let mut cursor = 0usize;
    while let Some(rel) = xml[cursor..].find("<entry ") {
        let start = cursor + rel;
        let Some(end_rel) = xml[start..].find("</entry>") else { break };
        let block = &xml[start..start + end_rel + "</entry>".len()];
        cursor = start + end_rel + "</entry>".len();

        let Some(entry_open_end) = block.find('>') else { continue };
        let entry_tag = &block[..entry_open_end];
        let Some(mut path) = extract_xml_attr(entry_tag, "key") else { continue };
        if !home_norm.is_empty() && path.contains("$USER_HOME$") {
            path = path.replace("$USER_HOME$", &home_norm);
        }

        let Some(meta_pos) = block.find("<RecentProjectMetaInfo") else { continue };
        let Some(meta_end) = block[meta_pos..].find('>') else { continue };
        let meta_tag = &block[meta_pos..meta_pos + meta_end];
        if extract_xml_attr(meta_tag, "opened").as_deref() != Some("true") {
            continue;
        }
        let display_name = extract_xml_attr(meta_tag, "displayName").unwrap_or_default();
        let mut activation_ts = 0u64;
        if let Some(act_pos) = block.find(r#"name="activationTimestamp""#) {
            if let Some(line_end) = block[act_pos..].find('>') {
                if let Some(val) = extract_xml_attr(&block[act_pos..act_pos + line_end], "value") {
                    activation_ts = val.trim().parse::<u64>().unwrap_or(0);
                }
            }
        }
        if activation_ts == 0 {
            if let Some(open_pos) = block.find(r#"name="projectOpenTimestamp""#) {
                if let Some(line_end) = block[open_pos..].find('>') {
                    if let Some(val) = extract_xml_attr(&block[open_pos..open_pos + line_end], "value") {
                        activation_ts = val.trim().parse::<u64>().unwrap_or(0);
                    }
                }
            }
        }
        out.push(JetBrainsOpened { path, display_name, activation_ts });
    }
    out.sort_by(|a, b| b.activation_ts.cmp(&a.activation_ts));
    out
}

/// 扫描 `%APPDATA%\JetBrains\<Prefix>*\options\{recentSolutions.xml,recentProjects.xml}`，取最新修改的一份。
fn read_jetbrains_opened(product_prefix: &str) -> Vec<JetBrainsOpened> {
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    if appdata.trim().is_empty() { return vec![]; }
    let jb_root = PathBuf::from(&appdata).join("JetBrains");
    let Ok(entries) = fs::read_dir(&jb_root) else { return vec![] };
    let prefix_lower = product_prefix.to_ascii_lowercase();
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() { continue; }
        let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let name_lower = name.to_ascii_lowercase();
        if !name_lower.starts_with(&prefix_lower) || name_lower.contains("backup") { continue; }
        let options = dir.join("options");
        for fname in ["recentSolutions.xml", "recentProjects.xml"] {
            let f = options.join(fname);
            if let Ok(meta) = fs::metadata(&f) {
                if let Ok(mtime) = meta.modified() {
                    if best.as_ref().is_none_or(|(prev, _)| mtime > *prev) {
                        best = Some((mtime, f));
                    }
                }
            }
        }
    }
    let Some((_, file)) = best else { return vec![] };
    let Ok(xml) = fs::read_to_string(&file) else { return vec![] };
    let user_home = std::env::var("USERPROFILE").unwrap_or_default();
    parse_jetbrains_recent_xml(&xml, &user_home)
}

// ---------- 声明式工具跟踪模型 ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrackMode {
    None,
    ProcessPath,
    JetBrainsIde,
    Window,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolTracker {
    pub app_id: String,
    pub mode: TrackMode,
    pub executables: Vec<String>,
    pub exclude_args: Vec<String>,
    pub window_rule: String,
}

const SCRIPT_INTERPRETERS: &[&str] = &[
    "cmd.exe", "cmd", "powershell.exe", "powershell", "pwsh.exe", "pwsh",
    "python.exe", "python", "pythonw.exe", "py.exe", "node.exe", "node",
    "bash.exe", "sh.exe", "wscript.exe", "cscript.exe",
];

fn extract_command_first_token(command: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() { return String::new(); }
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return rest[..end].trim().to_owned();
        }
    }
    trimmed.split_whitespace().next().unwrap_or("").to_owned()
}

fn auto_executable_from_command(command: &str) -> Option<String> {
    let first = extract_command_first_token(command);
    if first.is_empty() || first.contains('{') { return None; }
    let base = path_key(&first);
    let file = base.rsplit('/').next().unwrap_or("");
    if !file.ends_with(".exe") { return None; }
    if SCRIPT_INTERPRETERS.contains(&file) { return None; }
    Some(first)
}

fn parse_executables(raw: &str) -> Vec<String> {
    raw.split([',', '，', ';', '\n', '\r'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn effective_run_mode_str(app: &Value) -> &'static str {
    match app["runMode"].as_str().map(str::trim).unwrap_or("") {
        "detach" => "detach",
        "captured" => "captured",
        "terminal" => "terminal",
        _ => if app["console"] == true { "captured" } else { "detach" },
    }
}

/// 从 `settings.apps[]` 条目解析出声明式 GUI 跟踪策略。
/// 受管命令行工具（`captured`）、`chain` 与 `provider` 始终返回 `TrackMode::None`。
pub fn resolve_tool_tracker(app: &Value) -> ToolTracker {
    let app_id = app["id"].as_str().unwrap_or("").trim().to_owned();
    let kind = app["kind"].as_str().unwrap_or("tool");
    if app_id.is_empty() || kind == "chain" || kind == "provider" || app["helper"] == true {
        return ToolTracker { app_id, mode: TrackMode::None, executables: vec![], exclude_args: vec![], window_rule: String::new() };
    }
    if effective_run_mode_str(app) == "captured" {
        return ToolTracker { app_id, mode: TrackMode::None, executables: vec![], exclude_args: vec![], window_rule: String::new() };
    }
    let explicit_mode = app["trackMode"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    if explicit_mode == "none" {
        return ToolTracker { app_id, mode: TrackMode::None, executables: vec![], exclude_args: vec![], window_rule: String::new() };
    }

    let mut executables = parse_executables(app["track"].as_str().unwrap_or(""));
    if executables.is_empty() {
        if let Some(auto) = auto_executable_from_command(app["command"].as_str().unwrap_or("")) {
            executables.push(auto);
        }
    }
    let exclude_args: Vec<String> = app["trackExcludeArgs"].as_array().into_iter().flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    let window_rule = app["trackWindow"].as_str().unwrap_or("").trim().to_owned();

    if executables.is_empty() {
        return ToolTracker { app_id, mode: TrackMode::None, executables, exclude_args, window_rule };
    }

    let mode = match explicit_mode.as_str() {
        "process-path" => TrackMode::ProcessPath,
        "jetbrains-ide" => TrackMode::JetBrainsIde,
        "window" => TrackMode::Window,
        _ => {
            if executables.iter().any(|e| jetbrains_product_prefix(e).is_some()) {
                TrackMode::JetBrainsIde
            } else if !window_rule.is_empty() {
                TrackMode::Window
            } else {
                TrackMode::ProcessPath
            }
        }
    };

    ToolTracker { app_id, mode, executables, exclude_args, window_rule }
}

/// 收集单张卡片应观测的全部 GUI 工具跟踪器（按卡片有效按钮 + 正在启动保护期内的工具并集去重）。
pub fn card_trackers(settings: &Value, card: &Value, extra_app_ids: &[String]) -> Vec<ToolTracker> {
    let (_, buttons) = crate::domain::project_set_view(settings, card);
    let mut ids: Vec<String> = buttons.iter().filter_map(Value::as_str).map(str::to_owned).collect();
    for extra in extra_app_ids {
        if !extra.is_empty() && !ids.iter().any(|x| x == extra) {
            ids.push(extra.clone());
        }
    }
    let apps = settings["apps"].as_array();
    let mut out = Vec::new();
    for id in ids {
        let Some(app) = apps.and_then(|list| list.iter().find(|a| a["id"].as_str() == Some(id.as_str()))) else {
            continue;
        };
        let tracker = resolve_tool_tracker(app);
        if tracker.mode != TrackMode::None {
            out.push(tracker);
        }
    }
    out
}

#[derive(Clone, Debug, Default)]
pub struct ObservationContext {
    pub taken: u64,
    pub procs: Vec<Proc>,
    pub windows: Option<Vec<WindowInfo>>,
    pub jetbrains_opened: HashMap<String, Vec<JetBrainsOpened>>,
}

impl ObservationContext {
    pub fn collect(settings: &Value) -> Result<Self, String> {
        let (taken, procs) = snapshot()?;
        let windows = snapshot_windows();
        let mut jetbrains_opened = HashMap::new();
        let mut prefixes = HashSet::new();
        for app in settings["apps"].as_array().into_iter().flatten() {
            let t = resolve_tool_tracker(app);
            if t.mode == TrackMode::JetBrainsIde {
                for exe in &t.executables {
                    if let Some(prefix) = jetbrains_product_prefix(exe) {
                        prefixes.insert(prefix);
                    }
                }
            }
        }
        for prefix in prefixes {
            jetbrains_opened.insert(prefix.to_ascii_lowercase(), read_jetbrains_opened(prefix));
        }
        Ok(Self { taken, procs, windows, jetbrains_opened })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ObservedHit {
    pub app_id: String,
    pub pid: u32,
    pub created: u64,
    pub executable: String,
    pub via: &'static str,
    pub reason: &'static str,
}

// ---------- 确定性匹配函数 ----------

fn same_executable(configured: &str, actual: &str) -> bool {
    let (configured, actual) = (path_key(configured), path_key(actual));
    if configured.is_empty() || actual.is_empty() { return false; }
    if configured.contains('/') { return configured == actual; }
    actual.rsplit('/').next() == Some(configured.as_str())
}

fn is_unity_hub(p: &Proc) -> bool {
    let pname = p.name.as_deref().unwrap_or("").trim().to_ascii_lowercase();
    let exe_name = p.exe.as_deref().map(path_key).and_then(|s| s.rsplit('/').next().map(str::to_owned)).unwrap_or_default();
    pname == "unity hub.exe" || exe_name == "unity hub.exe"
}

fn matches_any_executable(executables: &[String], p: &Proc) -> bool {
    if is_unity_hub(p) { return false; }
    executables.iter().any(|cfg| {
        p.exe.as_deref().is_some_and(|e| same_executable(cfg, e))
            || (!cfg.contains(['/', '\\']) && p.name.as_deref().is_some_and(|n| same_executable(cfg, n)))
    })
}

fn cmd_has_excluded_arg(cmd: Option<&str>, exclude_args: &[String]) -> bool {
    if exclude_args.is_empty() { return false; }
    let Some(raw) = cmd else { return false };
    let lower = raw.to_ascii_lowercase();
    exclude_args.iter().any(|arg| {
        let needle = arg.trim().to_ascii_lowercase();
        if needle.is_empty() { return false; }
        let mut start = 0;
        while let Some(pos) = lower[start..].find(&needle) {
            let abs = start + pos;
            let before_ok = abs == 0 || matches!(lower.as_bytes()[abs - 1], b' ' | b'\t' | b'"' | b'\'');
            let after = abs + needle.len();
            let after_ok = match lower.as_bytes().get(after) {
                None => true,
                Some(b) => matches!(b, b' ' | b'\t' | b'"' | b'\'' | b'='),
            };
            if before_ok && after_ok { return true; }
            start = abs + 1;
        }
        false
    })
}

fn looks_like_abs_path(text: &str) -> bool {
    let b = text.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\'))
        || text.starts_with("//") || text.starts_with("\\\\")
}

/// 判断窗口标题是否已包含 `[绝对路径]` 片段（如 JetBrains 多开同名方案或开启全路径标题时）。
fn extract_bracket_path(title: &str) -> Option<&str> {
    let mut rest = title;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let Some(close) = after.find(']') else { break };
        let inner = after[..close].trim();
        if looks_like_abs_path(inner) {
            return Some(inner);
        }
        rest = &after[close + 1..];
    }
    None
}

fn is_jetbrains_welcome_title(title: &str) -> bool {
    let lower = title.trim().to_ascii_lowercase();
    lower.starts_with("welcome to ") && extract_bracket_path(title).is_none()
}

/// 判断一条窗口标题是否命中指定的窗口规则：
/// - `{path}`：命中工程任意已知路径（逻辑入口或物理槽位），采用路径分隔符归一与边界校验；
/// - 其他文本：若像绝对路径则同样做边界校验，否则做分隔符归一后的大小写不敏感子串匹配。
pub(crate) fn title_matches_rule(title: &str, rule: &str, paths: &[String]) -> bool {
    let rule = rule.trim();
    if rule.is_empty() { return true; }
    if rule.eq_ignore_ascii_case("{path}") {
        return paths.iter()
            .map(|p| path_key(p))
            .filter(|k| k.len() >= 3)
            .any(|needle| path_matches_text(title, &needle));
    }
    if looks_like_abs_path(rule) {
        let needle = path_key(rule);
        return !needle.is_empty() && path_matches_text(title, &needle);
    }
    let hay = strip_verbatim(title).replace('\\', "/").to_lowercase();
    let needle = strip_verbatim(rule).replace('\\', "/").to_lowercase();
    !needle.is_empty() && hay.contains(&needle)
}

fn render_window_rule(rule: &str, card: &Value, paths: &[String]) -> String {
    let r = rule.trim();
    if r.is_empty() || r.eq_ignore_ascii_case("{path}") { return r.to_owned(); }
    let dir_name = paths.first()
        .map(|p| path_key(p))
        .and_then(|k| k.rsplit('/').next().map(str::to_owned))
        .unwrap_or_default();
    let proj_name = card["name"].as_str().unwrap_or("");
    let branch = card["branch"].as_str().unwrap_or("");
    r.replace("{dirName}", &dir_name)
        .replace("{projectName}", proj_name)
        .replace("{branch}", branch)
}

fn path_hits_any(text: &str, needles: &[String]) -> bool {
    needles.iter().any(|n| path_matches_text(text, n))
}

/// 实时观测单张工程卡片上此刻真正处于打开状态的全部 GUI 工具。
pub fn observe_card(
    card: &Value,
    paths: &[String],
    trackers: &[ToolTracker],
    ctx: &ObservationContext,
) -> Vec<ObservedHit> {
    let me = std::process::id();
    let needles: Vec<String> = paths.iter().map(|p| path_key(p)).filter(|k| k.len() >= 3).collect();
    if needles.is_empty() || trackers.is_empty() { return vec![]; }

    let mut out = Vec::new();
    let mut seen: HashSet<(String, u32)> = HashSet::new();

    for tracker in trackers {
        match tracker.mode {
            TrackMode::None => continue,
            TrackMode::ProcessPath => {
                for p in &ctx.procs {
                    if p.pid == 0 || p.pid == me { continue; }
                    if !matches_any_executable(&tracker.executables, p) { continue; }
                    if cmd_has_excluded_arg(p.cmd.as_deref(), &tracker.exclude_args) { continue; }
                    let hit = p.exe.as_deref().is_some_and(|e| path_hits_any(e, &needles))
                        || p.cmd.as_deref().is_some_and(|c| path_hits_any(c, &needles));
                    if hit && seen.insert((tracker.app_id.clone(), p.pid)) {
                        out.push(ObservedHit {
                            app_id: tracker.app_id.clone(),
                            pid: p.pid,
                            created: p.created,
                            executable: p.exe.clone().or_else(|| p.name.clone()).unwrap_or_default(),
                            via: "observed",
                            reason: "进程路径匹配",
                        });
                    }
                }
            }
            TrackMode::JetBrainsIde => {
                let ide_procs: Vec<&Proc> = ctx.procs.iter()
                    .filter(|p| p.pid != 0 && p.pid != me && matches_any_executable(&tracker.executables, p))
                    .collect();
                if ide_procs.is_empty() { continue; }
                let Some(win_list) = ctx.windows.as_deref() else { continue };
                let ide_pids: HashSet<u32> = ide_procs.iter().map(|p| p.pid).collect();

                let project_windows: Vec<&WindowInfo> = win_list.iter()
                    .filter(|w| ide_pids.contains(&w.pid) && w.is_main && !is_jetbrains_welcome_title(&w.title))
                    .collect();
                if project_windows.is_empty() { continue; }

                let mut matched_by_title = false;
                let mut bracket_paths: Vec<String> = Vec::new();
                let mut unpathed_count = 0usize;
                for w in &project_windows {
                    if let Some(bp) = extract_bracket_path(&w.title) {
                        bracket_paths.push(path_key(bp));
                    } else {
                        unpathed_count += 1;
                    }
                    if title_matches_rule(&w.title, "{path}", paths) {
                        matched_by_title = true;
                        let proc_info = ide_procs.iter().find(|p| p.pid == w.pid).copied().unwrap_or(ide_procs[0]);
                        if seen.insert((tracker.app_id.clone(), proc_info.pid)) {
                            out.push(ObservedHit {
                                app_id: tracker.app_id.clone(),
                                pid: proc_info.pid,
                                created: proc_info.created,
                                executable: proc_info.exe.clone().or_else(|| proc_info.name.clone()).unwrap_or_default(),
                                via: "window",
                                reason: "IDE 窗口标题匹配",
                            });
                        }
                    }
                }
                if matched_by_title || unpathed_count == 0 {
                    continue;
                }

                let mut opened_entries: Vec<&JetBrainsOpened> = Vec::new();
                for exe in &tracker.executables {
                    if let Some(prefix) = jetbrains_product_prefix(exe) {
                        if let Some(list) = ctx.jetbrains_opened.get(&prefix.to_ascii_lowercase()) {
                            opened_entries.extend(list.iter());
                        }
                    }
                }
                opened_entries.retain(|entry| {
                    !bracket_paths.iter().any(|bp| path_matches_text(&entry.path, bp))
                });
                opened_entries.sort_by(|a, b| b.activation_ts.cmp(&a.activation_ts));
                opened_entries.truncate(unpathed_count);

                if opened_entries.iter().any(|entry| path_hits_any(&entry.path, &needles)) {
                    let primary = ide_procs.iter().find(|p| project_windows.iter().any(|w| w.pid == p.pid))
                        .copied().unwrap_or(ide_procs[0]);
                    if seen.insert((tracker.app_id.clone(), primary.pid)) {
                        out.push(ObservedHit {
                            app_id: tracker.app_id.clone(),
                            pid: primary.pid,
                            created: primary.created,
                            executable: primary.exe.clone().or_else(|| primary.name.clone()).unwrap_or_default(),
                            via: "jetbrains-xml",
                            reason: "IDE 已打开方案",
                        });
                    }
                }
            }
            TrackMode::Window => {
                let matching_procs: Vec<&Proc> = ctx.procs.iter()
                    .filter(|p| p.pid != 0 && p.pid != me && matches_any_executable(&tracker.executables, p))
                    .collect();
                if matching_procs.is_empty() { continue; }
                let Some(win_list) = ctx.windows.as_deref() else { continue };
                let rendered = render_window_rule(&tracker.window_rule, card, paths);
                if rendered.is_empty() { continue; }
                for w in win_list {
                    let owner = matching_procs.iter().find(|p| {
                        w.pid == p.pid || ctx.procs.iter().any(|c| c.pid == w.pid && c.ppid == p.pid)
                    });
                    if let Some(proc_info) = owner {
                        if title_matches_rule(&w.title, &rendered, paths)
                            && seen.insert((tracker.app_id.clone(), proc_info.pid))
                        {
                            out.push(ObservedHit {
                                app_id: tracker.app_id.clone(),
                                pid: proc_info.pid,
                                created: proc_info.created,
                                executable: proc_info.exe.clone().or_else(|| proc_info.name.clone()).unwrap_or_default(),
                                via: "window",
                                reason: "窗口标题匹配",
                            });
                        }
                    }
                }
            }
        }
    }
    out
}

/// 将实时观测结果与短暂启动保护窗合并写入卡片的 `Entry`。
pub fn evaluate_observed_card(
    entry: &mut Entry,
    card: &Value,
    paths: &[String],
    trackers: &[ToolTracker],
    ctx: &ObservationContext,
) {
    let hits = observe_card(card, paths, trackers, ctx);
    let observed_apps: HashSet<String> = hits.iter().map(|h| h.app_id.clone()).collect();

    let mut next_sessions: Vec<Session> = Vec::new();
    let mut signals: Vec<String> = Vec::new();

    for hit in hits {
        signals.push(format!("{} #{}", hit.app_id, hit.pid));
        next_sessions.push(Session {
            pid: hit.pid,
            created: hit.created,
            launched_at: ctx.taken,
            executable: hit.executable,
            app_id: hit.app_id,
            confirmed: true,
            via: hit.via.into(),
            window_match: String::new(),
            window_seen: hit.via == "window",
            reason: hit.reason.into(),
        });
    }

    for s in &entry.sessions {
        if s.via != "launching" || s.app_id.is_empty() { continue; }
        if observed_apps.contains(s.app_id.as_str()) { continue; }
        if ctx.taken < s.launched_at.saturating_add(LAUNCH_GRACE_MS) {
            signals.push(format!("{}（启动中）", s.app_id));
            next_sessions.push(s.clone());
        }
    }

    next_sessions.truncate(MAX_SESSIONS);
    signals.truncate(MAX_SIGNALS);
    entry.sessions = next_sessions;
    entry.signals = signals;

    if !entry.sessions.is_empty() {
        if entry.state != "active" { entry.message = None; }
        entry.state = "active".into();
        entry.idle_since = None;
    } else if entry.state != "idle" || entry.idle_since.is_none() {
        entry.state = "idle".into();
        entry.idle_since = Some(ctx.taken);
    }
}

/// 归还独占槽位前的实时占用核验（直接跑一次实时观测）。
pub fn assert_closed(settings: &Value, card: &Value, paths: &[String], entry: Option<Entry>) -> Result<(), String> {
    let ctx = ObservationContext::collect(settings)?;
    let extra: Vec<String> = entry.as_ref().map(|e| e.sessions.iter().map(|s| s.app_id.clone()).collect()).unwrap_or_default();
    let trackers = card_trackers(settings, card, &extra);
    let mut probe = entry.unwrap_or_default();
    evaluate_observed_card(&mut probe, card, paths, &trackers, &ctx);
    if probe.signals.is_empty() {
        Ok(())
    } else {
        Err(format!("仍发现任务副本占用：{}", probe.signals.join("、")))
    }
}

pub(crate) fn path_matches_text(text: &str, needle: &str) -> bool {
    if needle.is_empty() { return false; }
    let hay = strip_verbatim(text).replace('\\', "/").to_lowercase();
    let mut start = 0;
    while let Some(pos) = hay[start..].find(needle) {
        let abs = start + pos;
        let after = abs + needle.len();
        let boundary_ok = match hay.as_bytes().get(after) {
            None => true,
            Some(b) => matches!(b, b'/' | b'\\' | b' ' | b'"' | b'\'' | b',' | b';' | b')' | b']' | b'|' | b'\t'),
        };
        if boundary_ok { return true; }
        start = abs + 1;
    }
    false
}

pub(crate) fn name_matches_filter(proc_item: &Proc, filters: &[String]) -> bool {
    if is_unity_hub(proc_item) {
        return false;
    }
    let proc_name = proc_item.name.as_deref().unwrap_or("").trim().to_ascii_lowercase();
    let exe_name = proc_item.exe.as_deref()
        .map(path_key)
        .and_then(|p| p.rsplit('/').next().map(str::to_owned))
        .unwrap_or_default();
    filters.iter().any(|raw| {
        let f = raw.trim().to_ascii_lowercase();
        if f.is_empty() { return false; }
        if proc_name == f || exe_name == f { return true; }
        if !f.ends_with(".exe") {
            let with_exe = format!("{f}.exe");
            return proc_name == with_exe || exe_name == with_exe;
        }
        false
    })
}

/// 纯函数：从进程快照里找出可执行文件或命令行落在指定目录集合下的进程（跳过自身与 Unity Hub）。
/// 仅供 Preflight 锁进程守卫与「关联进程」面板外部进程视图使用，绝不参与槽位自动收工判定。
pub fn match_directory_processes(procs: &[Proc], paths: &[String], name_filters: Option<&[String]>) -> Vec<Proc> {
    let me = std::process::id();
    let needles: Vec<String> = paths.iter()
        .map(|p| path_key(p))
        .filter(|k| k.len() >= 3)
        .collect();
    if needles.is_empty() { return vec![]; }
    let mut out = Vec::new();
    for p in procs {
        if p.pid == 0 || p.pid == me { continue; }
        if is_unity_hub(p) { continue; }
        if let Some(filters) = name_filters {
            if !name_matches_filter(p, filters) { continue; }
        }
        let hit = needles.iter().any(|n| {
            p.exe.as_deref().is_some_and(|e| path_matches_text(e, n))
                || p.cmd.as_deref().is_some_and(|c| path_matches_text(c, n))
        });
        if hit { out.push(p.clone()); }
    }
    out
}

/// 扫描当前系统里命中指定工程目录（且可选匹配进程名白名单）的进程，用于 Preflight 前置锁守卫。
pub fn directory_processes(paths: &[String], name_filters: Option<&[String]>) -> Result<Vec<Value>, String> {
    if paths.is_empty() { return Ok(vec![]); }
    let (_taken, procs) = snapshot()?;
    Ok(match_directory_processes(&procs, paths, name_filters)
        .into_iter()
        .map(|p| json!({
            "pid": p.pid,
            "name": p.name.unwrap_or_default(),
            "exe": p.exe,
            "cmd": p.cmd,
            "created": p.created,
            "appId": "",
            "reason": "目录外部进程",
            "source": "external",
        }))
        .collect())
}

/// 统一实时进程清单纯函数（单一真相源）：
/// 1. 声明式工具观测（与卡片按钮亮灯完全同源 `observe_card`）；
/// 2. Windows Restart Manager 精确文件句柄命中（升级并保留工具归属 `appId`/`appLabel`）；
/// 3. 目录外部进程兜底（`match_directory_processes`）；
/// 4. 父子进程树归组（`ppid` → `rootPid`，子进程继承根应用归属）；
/// 5. 按优先级排序（`file-handle` 组 > `tracked` 组 > `external` 组，组内根在前）。
pub fn build_project_processes(
    ctx: &ObservationContext,
    settings: &Value,
    card: &Value,
    trackers: &[ToolTracker],
    paths: &[String],
    file_handle_hits: &[(u32, String)],
) -> Vec<Value> {
    let proc_map: HashMap<u32, &Proc> = ctx.procs.iter().map(|p| (p.pid, p)).collect();
    let app_labels: HashMap<&str, &str> = settings["apps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| {
            let id = a["id"].as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            let label = a["label"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(id);
            Some((id, label))
        })
        .collect();

    let mut items: Vec<Value> = Vec::new();
    let mut index_by_pid: HashMap<u32, usize> = HashMap::new();

    // Layer 1: 与卡片按钮完全一致的声明式实时观测
    for h in observe_card(card, paths, trackers, ctx) {
        if index_by_pid.contains_key(&h.pid) {
            continue;
        }
        let app_label = app_labels.get(h.app_id.as_str()).copied().unwrap_or(h.app_id.as_str());
        let p_opt = proc_map.get(&h.pid).copied();
        let idx = items.len();
        index_by_pid.insert(h.pid, idx);
        items.push(json!({
            "pid": h.pid,
            "ppid": p_opt.map(|p| p.ppid).unwrap_or(0),
            "name": p_opt.and_then(|p| p.name.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| h.executable.clone()),
            "exe": p_opt.and_then(|p| p.exe.clone()),
            "cmd": p_opt.and_then(|p| p.cmd.clone()),
            "created": p_opt.map(|p| p.created).unwrap_or(h.created),
            "appId": h.app_id,
            "appLabel": app_label,
            "reason": h.reason,
            "source": "tracked",
        }));
    }

    // Layer 2: Windows Restart Manager 精确文件句柄命中（保留已有工具归属）
    for (pid, rm_name) in file_handle_hits {
        if *pid == 0 {
            continue;
        }
        if let Some(&idx) = index_by_pid.get(pid) {
            let item = &mut items[idx];
            if item["source"].as_str() != Some("file-handle") {
                let prev_reason = item["reason"].as_str().unwrap_or("").to_owned();
                item["source"] = json!("file-handle");
                item["reason"] = if prev_reason.is_empty() {
                    json!("持有被锁文件句柄")
                } else {
                    json!(format!("持有被锁文件句柄（{prev_reason}）"))
                };
            }
            continue;
        }
        let p_opt = proc_map.get(pid).copied();
        let name = p_opt
            .and_then(|p| p.name.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| (!rm_name.is_empty()).then(|| rm_name.clone()))
            .unwrap_or_else(|| format!("PID {pid}"));
        let idx = items.len();
        index_by_pid.insert(*pid, idx);
        items.push(json!({
            "pid": *pid,
            "ppid": p_opt.map(|p| p.ppid).unwrap_or(0),
            "name": name,
            "exe": p_opt.and_then(|p| p.exe.clone()),
            "cmd": p_opt.and_then(|p| p.cmd.clone()),
            "created": p_opt.map(|p| p.created).unwrap_or(0),
            "appId": "",
            "appLabel": "",
            "reason": "持有被锁文件句柄",
            "source": "file-handle",
        }));
    }

    // Layer 3: 目录外部进程兜底
    for p in match_directory_processes(&ctx.procs, paths, None) {
        if index_by_pid.contains_key(&p.pid) {
            continue;
        }
        let idx = items.len();
        index_by_pid.insert(p.pid, idx);
        items.push(json!({
            "pid": p.pid,
            "ppid": p.ppid,
            "name": p.name.unwrap_or_default(),
            "exe": p.exe,
            "cmd": p.cmd,
            "created": p.created,
            "appId": "",
            "appLabel": "",
            "reason": "目录外部进程",
            "source": "external",
        }));
    }

    // Layer 4: 父子进程树归组（ppid → rootPid，子进程继承根应用归属）
    let emitted_meta: HashMap<u32, (String, String, String, String)> = items
        .iter()
        .map(|it| {
            (
                it["pid"].as_u64().unwrap_or(0) as u32,
                (
                    it["source"].as_str().unwrap_or("").to_owned(),
                    it["appId"].as_str().unwrap_or("").to_owned(),
                    it["appLabel"].as_str().unwrap_or("").to_owned(),
                    it["name"].as_str().unwrap_or("").to_owned(),
                ),
            )
        })
        .collect();

    let mut root_pid_by_pid: HashMap<u32, u32> = HashMap::new();
    let mut child_counts: HashMap<u32, usize> = HashMap::new();

    for item in &mut items {
        let pid = item["pid"].as_u64().unwrap_or(0) as u32;
        let mut cur = item["ppid"].as_u64().unwrap_or(0) as u32;
        let mut visited: HashSet<u32> = HashSet::new();
        visited.insert(pid);
        let mut ancestors: Vec<u32> = Vec::new();
        for _ in 0..16 {
            if cur == 0 || !visited.insert(cur) {
                break;
            }
            if emitted_meta.contains_key(&cur) {
                ancestors.push(cur);
            }
            match proc_map.get(&cur) {
                Some(parent_proc) => cur = parent_proc.ppid,
                None => break,
            }
        }
        // 优先取最顶层的 tracked / file-handle 祖先，否则取最顶层的已收集祖先
        let chosen_ancestor = ancestors
            .iter()
            .rev()
            .copied()
            .find(|anc| {
                emitted_meta
                    .get(anc)
                    .is_some_and(|(src, _, _, _)| src == "tracked" || src == "file-handle")
            })
            .or_else(|| ancestors.last().copied());

        if let Some(anc_pid) = chosen_ancestor.filter(|a| *a != pid) {
            root_pid_by_pid.insert(pid, anc_pid);
            *child_counts.entry(anc_pid).or_insert(0) += 1;
            item["rootPid"] = json!(anc_pid);
            item["isChild"] = json!(true);
            if let Some((_, anc_app_id, anc_app_label, anc_name)) = emitted_meta.get(&anc_pid) {
                if item["appId"].as_str().unwrap_or("").is_empty() && !anc_app_id.is_empty() {
                    item["appId"] = json!(anc_app_id);
                    item["appLabel"] = json!(anc_app_label);
                }
                if item["source"].as_str() == Some("external") {
                    let display = if !anc_app_label.is_empty() {
                        anc_app_label.as_str()
                    } else {
                        anc_name.as_str()
                    };
                    if !display.is_empty() {
                        item["reason"] = json!(format!("{display} 子进程"));
                    }
                }
            }
        } else {
            root_pid_by_pid.insert(pid, pid);
            item["rootPid"] = json!(pid);
            item["isChild"] = json!(false);
        }
    }

    for item in &mut items {
        let pid = item["pid"].as_u64().unwrap_or(0) as u32;
        let is_child = item["isChild"] == true;
        item["childCount"] = json!(if is_child { 0 } else { child_counts.get(&pid).copied().unwrap_or(0) });
        let is_prot = crate::lock_guard::is_protected_process(item);
        item["protected"] = json!(is_prot);
    }

    // Layer 5: 按组确定性优先级排序（file-handle 组 > tracked 组 > external/directory 组）
    let mut groups: HashMap<u32, Vec<Value>> = HashMap::new();
    for item in items {
        let pid = item["pid"].as_u64().unwrap_or(0) as u32;
        let root_pid = root_pid_by_pid.get(&pid).copied().unwrap_or(pid);
        groups.entry(root_pid).or_default().push(item);
    }

    let mut group_keys: Vec<(u8, std::cmp::Reverse<usize>, String, u32)> = groups
        .iter()
        .map(|(&root_pid, members)| {
            let has_handle = members.iter().any(|m| m["source"].as_str() == Some("file-handle"));
            let root_item = members.iter().find(|m| m["isChild"] != true).unwrap_or(&members[0]);
            let root_source = root_item["source"].as_str().unwrap_or("");
            let rank = if has_handle {
                0u8
            } else if root_source == "tracked" {
                1u8
            } else {
                2u8
            };
            let cc = root_item["childCount"].as_u64().unwrap_or(0) as usize;
            let name_lower = root_item["name"].as_str().unwrap_or("").to_ascii_lowercase();
            (rank, std::cmp::Reverse(cc), name_lower, root_pid)
        })
        .collect();
    group_keys.sort();

    let mut out = Vec::new();
    for (_, _, _, root_pid) in group_keys {
        if let Some(mut members) = groups.remove(&root_pid) {
            members.sort_by(|a, b| {
                let a_child = a["isChild"] == true;
                let b_child = b["isChild"] == true;
                let a_non_handle = a["source"].as_str() != Some("file-handle");
                let b_non_handle = b["source"].as_str() != Some("file-handle");
                let a_name = a["name"].as_str().unwrap_or("").to_ascii_lowercase();
                let b_name = b["name"].as_str().unwrap_or("").to_ascii_lowercase();
                let a_pid = a["pid"].as_u64().unwrap_or(0);
                let b_pid = b["pid"].as_u64().unwrap_or(0);
                (a_child, a_non_handle, a_name, a_pid).cmp(&(b_child, b_non_handle, b_name, b_pid))
            });
            out.extend(members);
        }
    }
    out
}

/// 采集当前工程的统一实时进程视图（供 `/api/projects/:id/processes` 与 `lock_guard` 共用）。
pub fn collect_project_processes(
    settings: &Value,
    card: &Value,
    entry: Option<&Entry>,
    paths: &[String],
    file_handle_hits: &[(u32, String)],
) -> Result<Vec<Value>, String> {
    let ctx = ObservationContext::collect(settings)?;
    let extra: Vec<String> = entry
        .map(|e| e.sessions.iter().map(|s| s.app_id.clone()).collect())
        .unwrap_or_default();
    let trackers = card_trackers(settings, card, &extra);
    Ok(build_project_processes(&ctx, settings, card, &trackers, paths, file_handle_hits))
}

/// 「关联进程」面板与强杀白名单：委托给统一的 `collect_project_processes`。
pub fn related_and_external_processes(
    settings: &Value,
    card: &Value,
    entry: Option<&Entry>,
    paths: &[String],
) -> Result<Vec<Value>, String> {
    collect_project_processes(settings, card, entry, paths, &[])
}

/// 强杀指定 pid；调用方必须先用白名单过滤。Windows 用 taskkill /F（不带 /T），不杀 Launcher 自身。
pub fn kill_pids(pids: &[u32]) -> Vec<u32> {
    let me = std::process::id();
    let mut killed = vec![];
    for pid in pids {
        if *pid == me || *pid == 0 { continue; }
        #[cfg(windows)] {
            use std::{os::windows::process::CommandExt, process::{Command, Stdio}};
            let ok = Command::new("taskkill").args(["/PID", &pid.to_string(), "/F"])
                .creation_flags(0x08000000).stdout(Stdio::null()).stderr(Stdio::null()).status()
                .map(|s| s.success()).unwrap_or(false);
            if ok { killed.push(*pid); }
        }
        #[cfg(not(windows))] { let _ = pid; }
    }
    killed
}

pub fn due(entry: &Entry, now: u64, grace_ms: u64) -> bool {
    entry.state == "idle" && !entry.hold_ids.is_empty() && !is_display_only(entry) && entry.idle_since.is_some_and(|t| now >= t + grace_ms)
}

// ---------- 池状态对账与唯一快照（SSOT） ----------

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SlotHold {
    pub id: String,
    pub at: String,
    pub path: String,
    pub label: String,
    pub pid: Option<u64>,
    pub expires_at: String,
    pub mode: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SlotInfo {
    pub id: String,
    pub branch: String,
    pub copy: String,
    pub link_name: String,
    pub url: String,
    pub revision: Option<u64>,
    pub state: String,
    pub phase: String,
    pub target: String,
    pub path: String,
    pub link: String,
    pub lease: Option<Value>,
    pub vhdx: Option<Value>,
    pub holds: Vec<String>,
    pub hold_details: Vec<SlotHold>,
}
pub type PoolRead = HashMap<String, Result<Vec<SlotInfo>, String>>;

/// 解析池引擎返回的 `pool` 对象里的 `slots[]`；作为全应用唯一的槽位快照解析入口。
pub fn parse_slots_value(pool: &Value) -> Result<Vec<SlotInfo>, String> {
    let slots = pool["slots"].as_array().ok_or("池引擎没有返回槽位视图")?;
    let text = |v: &Value| v.as_str().unwrap_or("").to_owned();
    Ok(slots.iter().map(|s| {
        let hold_details: Vec<SlotHold> = s["holds"].as_array().into_iter().flatten()
            .filter_map(|x| {
                let id = x["id"].as_str()?.trim();
                if id.is_empty() { return None; }
                Some(SlotHold {
                    id: id.to_owned(),
                    at: text(&x["at"]),
                    path: text(&x["path"]),
                    label: text(&x["label"]),
                    pid: x["pid"].as_u64(),
                    expires_at: text(&x["expiresAt"]),
                    mode: text(&x["mode"]),
                })
            })
            .collect();
        let holds = hold_details.iter().map(|h| h.id.clone()).collect();
        let lease = if s["lease"].is_object() { Some(s["lease"].clone()) } else { None };
        let vhdx = if s["vhdx"].is_object() { Some(s["vhdx"].clone()) } else { None };
        SlotInfo {
            id: text(&s["id"]),
            branch: text(&s["branch"]),
            copy: text(&s["copy"]),
            link_name: text(&s["linkName"]),
            url: text(&s["url"]),
            revision: s["revision"].as_u64(),
            state: text(&s["state"]),
            phase: text(&s["phase"]),
            target: text(&s["target"]),
            path: text(&s["path"]),
            link: text(&s["link"]),
            lease,
            vhdx,
            holds,
            hold_details,
        }
    }).collect())
}

/// 解析池引擎 `status --brief` 的结果：`pool.slots[]`，保护是 `[{id,…}]` 列表，`link` 是挂槽时的 `work/<名称>` 入口。
pub fn parse_state(text: &str) -> Result<Vec<SlotInfo>, String> {
    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("池状态解析失败：{e}"))?;
    parse_slots_value(&value["pool"])
}

/// 调用池引擎所需的一切：Node 与入口，均与任务执行时一致。
pub struct Engine { pub node: std::path::PathBuf, pub entry: std::path::PathBuf }
impl Engine {
    pub fn from_model(settings: &Value, checked: &BTreeMap<String, Value>) -> Self {
        let configured = settings["runtime"]["node"].as_str().map(strip_verbatim).filter(|s| !s.trim().is_empty());
        let node = checked.get("node").and_then(|n| n["path"].as_str()).map(str::to_owned).or(configured).unwrap_or_else(|| "node".into());
        Engine { node: node.into(), entry: crate::deps::pool_entry(settings).0 }
    }
}
/// 只读：`status --brief` 不跑 svn、不写池日志，可以每轮扫描调用。
/// 只读：给设置页列出该池当前实际槽位（含空闲、被保护、任务副本）。
pub fn slot_list(engine: &Engine, root: &str) -> Result<Vec<SlotInfo>, String> {
    read_slots_with_options(engine, root, false)
}

pub fn read_slots_with_options(engine: &Engine, root: &str, do_reconcile: bool) -> Result<Vec<SlotInfo>, String> {
    if !Path::new(root).is_dir() { return Err("池根目录不存在或不可访问".into()); }
    let result = std::env::temp_dir().join(format!("filauncher-pool-{}.json", uuid::Uuid::new_v4().simple()));
    let mut command = std::process::Command::new(&engine.node);
    command.arg(&engine.entry).args(["status", "--brief"]);
    if do_reconcile { command.arg("--reconcile"); }
    command.args(["--project-root", root, "--result-json"]).arg(&result);
    let timeout = if do_reconcile { Duration::from_secs(120) } else { Duration::from_secs(60) };
    let done = crate::deps::run(command, timeout, &|| false, &mut || {});
    let text = fs::read_to_string(&result).ok();
    let _ = fs::remove_file(&result);
    let done = done.map_err(|e| format!("池引擎 {e}"))?;
    if !done.success {
        let detail = text.as_deref().and_then(|t| serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')).ok())
            .and_then(|v| v["detail"].as_str().map(str::to_owned))
            .or_else(|| done.stderr.trim().lines().last().map(str::to_owned)).unwrap_or_default();
        return Err(format!("池引擎读取状态失败（exit={}）{detail}", done.code.unwrap_or(-1)));
    }
    parse_state(&text.ok_or("池引擎没有写回结果")?)
}

/// 单一快照写入入口：把最新池快照写入 `m.pool_views`，同时淘汰已换槽/解挂的 `dirty_cache` 并对账 `m.sessions`。
pub fn apply_pool_read(m: &mut crate::domain::Model, read: &PoolRead, read_at: u64) -> bool {
    for (key, result) in read {
        m.pool_views.insert(key.clone(), result.clone());
        match result {
            Ok(slots) => {
                m.dirty_cache.retain(|(pool_key, slot_id, branch), _| {
                    pool_key != key || slots.iter().any(|s| s.id == *slot_id && s.branch == *branch)
                });
            }
            Err(_) => {
                m.dirty_cache.retain(|(pool_key, _, _), _| pool_key != key);
            }
        }
    }
    let before = m.sessions.clone();
    let pools = m.settings["pools"].as_array().cloned().unwrap_or_default();
    let busy: Vec<String> = m.tasks.values().filter(|t| active_task(t))
        .filter_map(|t| t["projectId"].as_str().map(str::to_owned)).collect();
    let tasks = &m.tasks;
    reconcile(&mut m.sessions, &pools, read, &m.projects, &busy, &|id| tasks.get(id).is_some_and(active_task), read_at);
    m.sessions != before
}

/// 写入单个池的最新快照（供任务结束、slots_admin 变更复用）。
pub fn apply_single_pool_slots(m: &mut crate::domain::Model, root: &str, slots: Result<Vec<SlotInfo>, String>) -> bool {
    let key = root_key(root);
    if key.is_empty() { return false; }
    let mut read = PoolRead::new();
    read.insert(key, slots);
    apply_pool_read(m, &read, now_ms())
}

/// 主动重拉单个工程池的最新快照并更新唯一内存视图（无锁执行引擎调用）。
fn needs_link_reconcile(result: &Result<Vec<SlotInfo>, String>) -> bool {
    let Ok(slots) = result else { return false };
    slots.iter().any(|s| {
        s.phase == "ready"
            && !s.link.is_empty()
            && !Path::new(&s.link).exists()
            && Path::new(&s.path).is_dir()
    })
}

pub fn refresh_pool_view(state: &Shared, root: &str, do_reconcile: bool) -> Result<Vec<SlotInfo>, String> {
    let norm = normalize_root(root);
    if norm.is_empty() { return Err("池根目录为空".into()); }
    let engine = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        Engine::from_model(&m.settings, &m.deps.checked)
    };
    let read_at = now_ms();
    let mut result = read_slots_with_options(&engine, &norm, do_reconcile);
    if !do_reconcile && needs_link_reconcile(&result) {
        if let Ok(reconciled) = read_slots_with_options(&engine, &norm, true) {
            result = Ok(reconciled);
        }
    }
    let mut read = PoolRead::new();
    read.insert(root_key(&norm), result.clone());
    if let Ok(mut guard) = state.model.lock() {
        let sessions_changed = apply_pool_read(&mut guard, &read, read_at);
        if sessions_changed { let _ = persist(state, &guard); }
    }
    result
}

/// 主动重拉全部相关工程池（设置中的池 + 卡片/会话引用的池）的最新快照并更新唯一内存视图。
pub fn refresh_all_pool_views(state: &Shared, do_reconcile: bool) -> Result<(), String> {
    let (roots, engine) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let mut roots: Vec<String> = m.settings["pools"].as_array().into_iter().flatten()
            .filter_map(|p| p["root"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()).collect();
        roots.extend(m.projects.iter()
            .filter(|p| crate::domain::is_pooled(p))
            .filter_map(|p| p["poolRoot"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()));
        roots.extend(m.sessions.values()
            .filter_map(|e| e.project["poolRoot"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()));
        (roots, Engine::from_model(&m.settings, &m.deps.checked))
    };
    let read_at = now_ms();
    let mut read = PoolRead::new();
    for root in roots {
        let key = root_key(&root);
        if !read.contains_key(&key) {
            let mut result = read_slots_with_options(&engine, &root, do_reconcile);
            if !do_reconcile && needs_link_reconcile(&result) {
                if let Ok(reconciled) = read_slots_with_options(&engine, &root, true) {
                    result = Ok(reconciled);
                }
            }
            read.insert(key, result);
        }
    }
    let mut guard = state.model.lock().map_err(|_| "状态锁异常")?;
    let sessions_changed = apply_pool_read(&mut guard, &read, read_at);
    if sessions_changed { persist(state, &guard)?; }
    Ok(())
}

/// 对账（锁内，纯数据）：收工任务已不在的 releasing 条目复位；同步池里仍存在的保护；
/// 保留处于 active 状态的外部手动打开观测条目，仅清理无保护且非 active 的条目。
pub fn reconcile(board: &mut Board, _pools: &[Value], read: &PoolRead, _projects: &[Value], busy: &[String], task_alive: &dyn Fn(&str) -> bool, read_at: u64) {
    for entry in board.values_mut() {
        if entry.state == "releasing" && !entry.task_id.as_deref().is_some_and(task_alive) {
            entry.state = "idle".into();
            entry.idle_since = None;
            entry.task_id = None;
        }
    }
    board.retain(|id, entry| {
        if entry.updated_at >= read_at || entry.state == "releasing" || busy.contains(id) { return true; }
        if entry.state == "released" { return false; }
        if is_display_only(entry) { return true; }
        let root = root_key(entry.project["poolRoot"].as_str().unwrap_or(""));
        let Some(Ok(slots)) = read.get(&root) else { return true };
        let branch = entry.project["branch"].as_str().unwrap_or("");
        let present: Vec<String> = slots.iter().find(|s| s.copy.is_empty() && s.branch == branch)
            .map(|s| entry.hold_ids.iter().filter(|h| s.holds.contains(h)).cloned().collect()).unwrap_or_default();
        entry.hold_ids = present;
        // 有池保护，或当前仍被实时观测为 active（如桌面手动打开的外部进程），均保留。
        !entry.hold_ids.is_empty() || entry.state == "active"
    });
}

// ---------- 后台扫描 ----------

pub fn start(state: &Shared) {
    let state = state.clone();
    thread::spawn(move || {
        thread::sleep(FIRST_SCAN);
        let mut last_seq = 0u64;
        loop {
            if let Err(error) = scan(&state) { eprintln!("占用扫描失败：{error}"); }
            let (lock, cvar) = scan_notifier();
            if let Ok(guard) = lock.lock() {
                if *guard == last_seq {
                    let (after, _) = cvar.wait_timeout(guard, INTERVAL).unwrap_or_else(|e| e.into_inner());
                    last_seq = *after;
                } else {
                    last_seq = *guard;
                }
            } else {
                thread::sleep(INTERVAL);
            }
            // 被 trigger_scan 唤醒时短防抖 500ms，让刚启动或刚杀掉的进程落稳。
            thread::sleep(Duration::from_millis(500));
        }
    });
}

fn active_task(task: &Value) -> bool { matches!(task["state"].as_str(), Some("queued" | "working")) }

/// 纯数据批处理：用一份实时观测快照一次性刷新全部卡片的占用板状态（方便单元测试与后台扫描共用）。
pub fn sync_board_with_observation(
    m: &mut crate::domain::Model,
    ctx: &ObservationContext,
) -> Vec<(String, Value)> {
    let busy: Vec<String> = m.tasks.values().filter(|t| active_task(t))
        .filter_map(|t| t["projectId"].as_str().map(str::to_owned)).collect();
    let grace = grace_ms(&m.settings);
    let now = ctx.taken;
    let settings = m.settings.clone();

    let hydrated_cards: Vec<(String, Value, Vec<String>)> = m.projects.iter()
        .filter_map(|p| {
            let id = p["id"].as_str()?.to_owned();
            let hydrated = crate::domain::hydrate_project(m, p);
            let paths = crate::activity::project_paths(&hydrated);
            Some((id, hydrated, paths))
        })
        .collect();
    let card_ids: HashSet<String> = hydrated_cards.iter().map(|(id, _, _)| id.clone()).collect();

    // 1. 全量观测每张已知卡片（包括用户在 Launcher 外手动打开的工程工具）。
    for (id, hydrated, paths) in &hydrated_cards {
        if paths.is_empty() { continue; }
        let extra: Vec<String> = m.sessions.get(id)
            .map(|e| e.sessions.iter().filter(|s| s.via == "launching").map(|s| s.app_id.clone()).collect())
            .unwrap_or_default();
        let trackers = card_trackers(&settings, hydrated, &extra);

        if let Some(entry) = m.sessions.get_mut(id) {
            if !matches!(entry.state.as_str(), "active" | "idle") { continue; }
            entry.project = brief(hydrated);
            entry.paths = paths.clone();
            evaluate_observed_card(entry, hydrated, paths, &trackers, ctx);
        } else if !trackers.is_empty() {
            let hits = observe_card(hydrated, paths, &trackers, ctx);
            if !hits.is_empty() {
                let mut fresh = Entry {
                    project: brief(hydrated),
                    paths: paths.clone(),
                    state: "active".into(),
                    updated_at: now,
                    ..Default::default()
                };
                evaluate_observed_card(&mut fresh, hydrated, paths, &trackers, ctx);
                m.sessions.insert(id.clone(), fresh);
            }
        }
    }

    // 2. 卡片已移除但池保护仍在的孤立条目，继续用全量 GUI 跟踪器观测以便到期收工。
    let fallback_trackers: Vec<ToolTracker> = settings["apps"].as_array().into_iter().flatten()
        .map(resolve_tool_tracker)
        .filter(|t| t.mode != TrackMode::None)
        .collect();
    for (id, entry) in m.sessions.iter_mut() {
        if card_ids.contains(id) || !matches!(entry.state.as_str(), "active" | "idle") { continue; }
        let paths = entry.paths.clone();
        let proj = entry.project.clone();
        evaluate_observed_card(entry, &proj, &paths, &fallback_trackers, ctx);
    }

    // 3. 收集到达空闲宽限期且持有池保护的自动收工任务。
    let mut starts = Vec::new();
    for (id, entry) in m.sessions.iter_mut() {
        if busy.contains(id) || !matches!(entry.state.as_str(), "active" | "idle") { continue; }
        if due(entry, now, grace) {
            entry.state = "releasing".into();
            entry.task_id = None;
            let project = m.projects.iter().find(|p| p["id"] == id.as_str()).map(brief)
                .unwrap_or_else(|| entry.project.clone());
            starts.push((id.clone(), json!({
                "action": "release",
                "settings": settings,
                "project": project,
                "confirmedClosed": true,
                "auto": true,
                "holdIds": entry.hold_ids,
            })));
        }
    }

    drop_idle_local(&mut m.sessions);
    starts
}

fn scan(state: &Shared) -> Result<(), String> {
    let (mut roots, engine) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let mut roots: Vec<String> = m.settings["pools"].as_array().into_iter().flatten()
            .filter_map(|p| p["root"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()).collect();
        roots.extend(m.projects.iter()
            .filter(|p| crate::domain::is_pooled(p))
            .filter_map(|p| p["poolRoot"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()));
        roots.extend(m.sessions.values()
            .filter_map(|e| e.project["poolRoot"].as_str().map(normalize_root))
            .filter(|s| !s.is_empty()));
        (roots, Engine::from_model(&m.settings, &m.deps.checked))
    };
    let read_at = now_ms();
    let mut read = PoolRead::new();
    for root in roots.drain(..) {
        let key = root_key(&root);
        if !read.contains_key(&key) { read.insert(key, read_slots_with_options(&engine, &root, false)); }
    }
    let (should_observe, settings_snap) = {
        let mut guard = state.model.lock().map_err(|_| "状态锁异常")?;
        let m = &mut *guard;
        let sessions_changed = apply_pool_read(m, &read, read_at);
        if sessions_changed { persist(state, m)?; }
        let has_trackable_apps = m.settings["apps"].as_array().into_iter().flatten()
            .any(|a| resolve_tool_tracker(a).mode != TrackMode::None);
        let need = (!m.projects.is_empty() && has_trackable_apps)
            || m.sessions.values().any(|e| matches!(e.state.as_str(), "active" | "idle"));
        (need, m.settings.clone())
    };
    if !should_observe { return Ok(()); }

    let ctx = ObservationContext::collect(&settings_snap)?;
    let starts = {
        let mut guard = state.model.lock().map_err(|_| "状态锁异常")?;
        let m = &mut *guard;
        let before = m.sessions.clone();
        let starts = sync_board_with_observation(m, &ctx);
        if m.sessions != before { persist(state, m)?; }
        starts
    };
    for (id, request) in starts {
        let result = crate::tasks::start(state, request);
        let mut guard = state.model.lock().map_err(|_| "状态锁异常")?;
        let m = &mut *guard;
        if let Some(entry) = m.sessions.get_mut(&id).filter(|e| e.state == "releasing" && e.task_id.is_none()) {
            match result {
                Ok(receipt) => entry.task_id = receipt["taskId"].as_str().map(str::to_owned),
                Err(error) => {
                    entry.state = "active".into();
                    entry.idle_since = None;
                    entry.message = Some(format!("自动收工未能启动：{error}"));
                }
            }
        }
        persist(state, m)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const RIDER: &str = "C:/Users/a/AppData/Local/Programs/Rider/bin/rider64.exe";
    const UNITY_S1: &str = "E:/demo-pool-full/slots/s01/UnityEngine/WindowsEditor/x64/Release/Unity.exe";
    const UNITY_S2: &str = "E:/demo-pool-full/slots/s02/UnityEngine/WindowsEditor/x64/Release/Unity.exe";
    const BP_TRUNK: &str = "D:/workspace/Demo_Trunk1/Tools/Builder/Publish/Builder.exe";

    fn proc(pid: u32, ppid: u32, name: &str, exe: &str, cmd: &str, created: u64) -> Proc {
        Proc { pid, ppid, name: Some(name.into()), exe: Some(exe.into()), cmd: Some(cmd.into()), created }
    }
    fn win(pid: u32, title: &str) -> WindowInfo {
        WindowInfo { pid, title: title.into(), is_main: true }
    }
    fn entry(paths: &[&str], sessions: Vec<Session>) -> Entry {
        Entry {
            project: json!({"id":"p","origin":"pool","poolRoot":"D:/Pool","branch":"trunk"}),
            paths: paths.iter().map(|s| s.to_string()).collect(),
            hold_ids: vec!["filauncher:p".into()],
            sessions,
            state: "active".into(),
            ..Default::default()
        }
    }
    fn tracker_unity() -> ToolTracker {
        resolve_tool_tracker(&json!({
            "id": "app-unity",
            "command": "{projectRoot}/open_unity_editor.bat",
            "runMode": "detach",
            "trackMode": "process-path",
            "track": "Unity.exe",
            "trackExcludeArgs": ["-batchmode"]
        }))
    }
    fn tracker_rider() -> ToolTracker {
        resolve_tool_tracker(&json!({
            "id": "app-rider",
            "command": "rider64.exe {projectRoot}/AppCore/Build/build_win/AppCore.slnx",
            "runMode": "detach",
            "trackMode": "jetbrains-ide",
            "track": "rider64.exe"
        }))
    }
    fn tracker_builder() -> ToolTracker {
        resolve_tool_tracker(&json!({
            "id": "app-builder",
            "command": "{projectRoot}/Tools/Builder/Publish/Builder.exe",
            "runMode": "detach",
            "track": "Builder.exe, Builder.Plugin.exe"
        }))
    }

    #[test] fn kill_pids_never_targets_self_or_zero() {
        assert!(kill_pids(&[0, std::process::id()]).is_empty());
    }

    #[test] fn snapshot_accepts_single_object_and_rejects_empty() {
        assert_eq!(parse_snapshot(r#"{"p":4,"pp":0,"n":"System","e":null,"c":null,"t":0}"#).unwrap().len(), 1);
        assert_eq!(parse_snapshot("\u{feff}[{\"p\":1,\"pp\":0,\"n\":\"a\",\"e\":null,\"c\":null,\"t\":5},{\"p\":2,\"pp\":1,\"n\":\"b\",\"e\":\"x\",\"c\":\"y\",\"t\":6}]").unwrap()[1].ppid, 1);
        assert!(parse_snapshot("  ").is_err());
        assert!(parse_snapshot("[]").is_err());
    }

    #[test] fn resolve_tracker_enforces_captured_none_and_auto_inference() {
        // 受管 CLI 即使历史遗留了 track，也绝不进入 GUI 占用观测
        let warmup = resolve_tool_tracker(&json!({
            "id": "app-unity-warmup", "runMode": "captured", "track": "unity.exe", "command": "Unity.exe -batchmode"
        }));
        assert_eq!(warmup.mode, TrackMode::None);

        // 工具链与参数提供器不进 GUI 观测
        assert_eq!(resolve_tool_tracker(&json!({"id":"ch","kind":"chain","track":"rider64.exe"})).mode, TrackMode::None);
        assert_eq!(resolve_tool_tracker(&json!({"id":"pv","kind":"provider","track":"rider64.exe"})).mode, TrackMode::None);

        // Rider 未显式写 trackMode 时自动推导为 JetBrainsIde
        let rider = resolve_tool_tracker(&json!({"id":"rider","runMode":"detach","command":"rider64.exe {projectRoot}","track":"rider64.exe"}));
        assert_eq!(rider.mode, TrackMode::JetBrainsIde);

        // Unity 经 bat 启动、配了 track=Unity.exe 时自动推导为 ProcessPath
        let unity = resolve_tool_tracker(&json!({"id":"app-unity","runMode":"detach","command":"{projectRoot}/open.bat","track":"Unity.exe"}));
        assert_eq!(unity.mode, TrackMode::ProcessPath);

        // Cursor 配了 trackWindow 时自动推导为 Window
        let cursor = resolve_tool_tracker(&json!({"id":"cursor","runMode":"detach","command":"Cursor.exe {projectRoot}","track":"Cursor.exe","trackWindow":"{dirName}"}));
        assert_eq!(cursor.mode, TrackMode::Window);
    }

    #[test] fn process_path_distinguishes_multiple_unity_instances_and_ignores_warmup_and_hub() {
        let t_unity = tracker_unity();
        let ctx = ObservationContext {
            taken: 200_000,
            procs: vec![
                // s01 的交互式 Unity 编辑器
                proc(101, 1, "Unity.exe", UNITY_S1, r#"Unity.exe -devMode -projectPath "E:\demo-pool-full\slots\s01\Project""#, 100_000),
                // s02 的后台预热 Unity（-batchmode），必须被 trackExcludeArgs 排除
                proc(102, 1, "Unity.exe", UNITY_S2, r#"Unity.exe -devMode -quit -batchmode -nographics -projectPath "E:\demo-pool-full\slots\s02/Project""#, 100_000),
                // 常驻 Unity Hub（命令行恰好带 s02 路径），必须强制排除
                proc(103, 1, "Unity Hub.exe", "C:/Program Files/Unity Hub/Unity Hub.exe", r#"Unity Hub.exe -projectPath "E:\demo-pool-full\slots\s02\Project""#, 50_000),
                // 非声明工具（MCP Python / Excel），即使命令行带 s01 路径也绝不命中
                proc(104, 1, "python.exe", "C:/Python/python.exe", r#"python.exe E:\demo-pool-full\slots\s01\helper.py"#, 60_000),
            ],
            ..Default::default()
        };

        let card_s1 = json!({"id": "c1", "name": "S1"});
        let hits_s1 = observe_card(&card_s1, &["D:/Pool/work/b1".into(), "E:/demo-pool-full/slots/s01".into()], &[t_unity.clone()], &ctx);
        assert_eq!(hits_s1.len(), 1);
        assert_eq!((hits_s1[0].app_id.as_str(), hits_s1[0].pid), ("app-unity", 101));

        // s02 只有 -batchmode 预热与 Unity Hub，交互式 app-unity 必须为 0 命中，绝不串到 s01 的 101
        let card_s2 = json!({"id": "c2", "name": "S2"});
        let hits_s2 = observe_card(&card_s2, &["D:/Pool/work/b2".into(), "E:/demo-pool-full/slots/s02".into()], &[t_unity], &ctx);
assert!(hits_s2.is_empty(), "batchmode 预热与 Unity Hub 不得误亮 app-unity，也不得串占 s01");
    }

    #[test] fn process_path_matches_builder_by_executable_location() {
        let t_bp = tracker_builder();
        let ctx = ObservationContext {
            taken: 200_000,
            procs: vec![proc(201, 1, "Builder.exe", BP_TRUNK, BP_TRUNK, 100_000)],
            ..Default::default()
        };
        let hits_trunk = observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_bp.clone()], &ctx);
        assert_eq!(hits_trunk.len(), 1);
        assert_eq!(hits_trunk[0].pid, 201);

        // 严格路径边界：Demo_Trunk10 绝不误命中 Demo_Trunk1
        let hits_other = observe_card(&json!({"id":"t10"}), &["D:/workspace/Demo_Trunk10".into()], &[t_bp], &ctx);
        assert!(hits_other.is_empty());
    }

    #[test] fn jetbrains_xml_parser_extracts_only_opened_entries_sorted_by_activation() {
        let xml = r#"
        <application><component name="RiderRecentProjectsManager"><option name="additionalInfo"><map>
          <entry key="D:/workspace/Demo_Closed/AppCore.slnx">
            <value><RecentProjectMetaInfo displayName="AppCore"><option name="activationTimestamp" value="999" /></RecentProjectMetaInfo></value>
          </entry>
          <entry key="$USER_HOME$/work/Older/AppCore.slnx">
            <value><RecentProjectMetaInfo displayName="AppCore" opened="true"><option name="activationTimestamp" value="1000" /></RecentProjectMetaInfo></value>
          </entry>
          <entry key="D:/workspace/Demo_Trunk1/AppCore/Build/build_win/AppCore.slnx">
            <value><RecentProjectMetaInfo displayName="AppCore" opened="true"><option name="activationTimestamp" value="2000" /></RecentProjectMetaInfo></value>
          </entry>
        </map></option></component></application>"#;
        let opened = parse_jetbrains_recent_xml(xml, r"C:\Users\dev");
        assert_eq!(opened.len(), 2);
        assert_eq!(opened[0].path, "D:/workspace/Demo_Trunk1/AppCore/Build/build_win/AppCore.slnx");
        assert_eq!(opened[1].path, "C:/Users/dev/work/Older/AppCore.slnx");
    }

    #[test] fn jetbrains_single_open_without_path_in_title_is_reliably_observed() {
        // 示例场景：单开 Demo_Trunk1 时 Rider 窗口标题不含路径（仅 "AppCore – MainSceneController.cpp"）
        let t_rider = tracker_rider();
        let rider = proc(118708, 1, "rider64.exe", RIDER, "", 100_000);
        let ctx = ObservationContext {
            taken: 500_000,
            procs: vec![rider],
            windows: Some(vec![
                win(118708, "AppCore – MainSceneController.cpp"),
                // 模态设置弹窗不应干扰主窗口计数
                WindowInfo { pid: 118708, title: "Settings".into(), is_main: false },
            ]),
            jetbrains_opened: HashMap::from([(
                "rider".into(),
                vec![JetBrainsOpened {
                    path: "D:/workspace/Demo_Trunk1/AppCore/Build/build_win/AppCore.slnx".into(),
                    display_name: "AppCore".into(),
                    activation_ts: 1797584711752,
                }],
            )]),
        };
        let hits_trunk = observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_rider.clone()], &ctx);
        assert_eq!(hits_trunk.len(), 1);
        assert_eq!((hits_trunk[0].via, hits_trunk[0].pid), ("jetbrains-xml", 118708));

        // 其他工程卡片不命中
        let hits_other = observe_card(&json!({"id":"f"}), &["D:/workspace/DemoCoreOnly_Feature1".into()], &[t_rider], &ctx);
        assert!(hits_other.is_empty());
    }

    #[test] fn jetbrains_multi_open_and_close_delay_never_cross_lights_cards() {
        let t_rider = tracker_rider();
        let rider = proc(80752, 1, "rider64.exe", RIDER, "", 100_000);

        // 场景 A：同时开 2 个同名方案，标题都带 [路径]；即使 XML 里还有历史残留也只认窗口标题，零延迟
        let ctx_pathed = ObservationContext {
            taken: 300_000,
            procs: vec![rider.clone()],
            windows: Some(vec![
                win(80752, "AppCore [E:/workspace/Demo-Pool-Lite-Slots/s02/AppCore/Build/build_win] – Class.cpp"),
            ]),
            jetbrains_opened: HashMap::from([(
                "rider".into(),
                vec![
                    JetBrainsOpened { path: "D:/workspace/Demo_Trunk1/AppCore/Build/build_win/AppCore.slnx".into(), display_name: "AppCore".into(), activation_ts: 200 },
                    JetBrainsOpened { path: "E:/workspace/Demo-Pool-Lite-Slots/s02/AppCore/Build/build_win/AppCore.slnx".into(), display_name: "AppCore".into(), activation_ts: 100 },
                ],
            )]),
        };
        assert!(observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_rider.clone()], &ctx_pathed).is_empty(), "全部主窗口已带路径时直接按标题判空，零延迟灭灯");
        assert_eq!(observe_card(&json!({"id":"s2"}), &["E:/workspace/Demo-Pool-Lite-Slots/s02".into()], &[t_rider.clone()], &ctx_pathed).len(), 1);

        // 场景 B：刚从 2 个关到只剩 1 个（标题退回无路径），XML 还没来得及删掉旧条目的几秒内：
        // 只保留最近激活的 1 条，被关掉的 Feature1 立刻灭灯
        let ctx_closing = ObservationContext {
            taken: 300_000,
            procs: vec![rider.clone()],
            windows: Some(vec![win(80752, "AppCore – GraphNode.cpp")]),
            jetbrains_opened: HashMap::from([(
                "rider".into(),
                vec![
                    JetBrainsOpened { path: "D:/workspace/Demo_Trunk1/AppCore/Build/build_win/AppCore.slnx".into(), display_name: "AppCore".into(), activation_ts: 9000 },
                    JetBrainsOpened { path: "D:/workspace/DemoCoreOnly_Feature1/AppCore/Build/build_win/AppCore.slnx".into(), display_name: "AppCore".into(), activation_ts: 5000 },
                ],
            )]),
        };
        assert_eq!(observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_rider.clone()], &ctx_closing).len(), 1);
        assert!(observe_card(&json!({"id":"f"}), &["D:/workspace/DemoCoreOnly_Feature1".into()], &[t_rider.clone()], &ctx_closing).is_empty());

        // 场景 C：只剩欢迎页或进程退出，全部灭灯（即使 XML 还有 opened=true）
        let ctx_welcome = ObservationContext {
            taken: 300_000,
            procs: vec![rider],
            windows: Some(vec![win(80752, "Welcome to JetBrains Rider")]),
            jetbrains_opened: ctx_closing.jetbrains_opened.clone(),
        };
        assert!(observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_rider.clone()], &ctx_welcome).is_empty());

        let ctx_exited = ObservationContext { taken: 300_000, procs: vec![], windows: Some(vec![]), jetbrains_opened: ctx_closing.jetbrains_opened };
        assert!(observe_card(&json!({"id":"t"}), &["D:/workspace/Demo_Trunk1".into()], &[t_rider], &ctx_exited).is_empty());
    }

    #[test] fn launch_grace_window_protects_startup_then_hands_off_to_observation_immediately() {
        let t_unity = tracker_unity();
        let card = json!({"id": "c1", "origin": "pool", "poolRoot": "D:/Pool", "branch": "trunk"});
        let paths = vec!["D:/Pool/work/trunk".into(), "E:/demo-pool-full/slots/s01".into()];
        let mut board = Board::new();
        register(&mut board, &card, &json!({
            "pid": 500, "launchedAt": 100.0, "executable": "Unity.exe",
            "holdId": "filauncher:c1", "paths": paths, "appId": "app-unity"
        }));
        let e = board.get_mut("c1").unwrap();
        assert_eq!(e.sessions[0].via, "launching");

        // t=115s：Unity.exe 还没拉起来，保护窗内保持 active（启动中）
        let ctx_boot = ObservationContext { taken: 115_000, ..Default::default() };
        evaluate_observed_card(e, &card, &paths, &[t_unity.clone()], &ctx_boot);
        assert_eq!(e.state, "active");
        assert_eq!(e.signals, vec!["app-unity（启动中）"]);

        // t=120s：Unity.exe 出现，立即消费 launching 保护窗并切换为实时观测
        let ctx_up = ObservationContext {
            taken: 120_000,
            procs: vec![proc(601, 500, "Unity.exe", UNITY_S1, r#"Unity.exe -projectPath "E:\demo-pool-full\slots\s01\Project""#, 119_000)],
            ..Default::default()
        };
        evaluate_observed_card(e, &card, &paths, &[t_unity.clone()], &ctx_up);
        assert_eq!(e.state, "active");
        assert_eq!(e.sessions.len(), 1);
        assert_eq!((e.sessions[0].via.as_str(), e.sessions[0].pid), ("observed", 601));

        // t=125s（仍在 60s 内）：用户关闭 Unity.exe，因为保护窗已被消费，立即进入 idle！
        let ctx_closed = ObservationContext { taken: 125_000, ..Default::default() };
        evaluate_observed_card(e, &card, &paths, &[t_unity.clone()], &ctx_closed);
        assert_eq!(e.state, "idle");
        assert_eq!(e.idle_since, Some(125_000));

        // 启动彻底失败时，超过 60s LAUNCH_GRACE_MS 自动清理不挂死
        register(&mut board, &card, &json!({
            "pid": 700, "launchedAt": 200.0, "executable": "Unity.exe",
            "holdId": "filauncher:c1", "paths": paths, "appId": "app-unity"
        }));
        let e2 = board.get_mut("c1").unwrap();
        let ctx_timeout = ObservationContext { taken: 200_000 + LAUNCH_GRACE_MS, ..Default::default() };
        evaluate_observed_card(e2, &card, &paths, &[t_unity], &ctx_timeout);
        assert_eq!(e2.state, "idle");
        assert!(e2.sessions.is_empty());
    }

    #[test] fn window_mode_supports_custom_templates_for_cursor() {
        let t_cursor = resolve_tool_tracker(&json!({
            "id": "cursor", "runMode": "detach", "command": "Cursor.exe {projectRoot}",
            "track": "Cursor.exe", "trackWindow": "{dirName}"
        }));
        let ctx = ObservationContext {
            taken: 100_000,
            procs: vec![proc(90, 1, "Cursor.exe", "C:/Apps/Cursor/Cursor.exe", "", 10_000)],
            windows: Some(vec![win(90, "main.rs - FiLauncher - Cursor")]),
            ..Default::default()
        };
        let hits = observe_card(&json!({"id":"p","name":"FiLauncher"}), &["D:/workspace/FiLauncher".into()], &[t_cursor], &ctx);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].app_id, "cursor");
    }

    #[test] fn externally_opened_tool_is_auto_observed_and_cleaned_up_on_close() {
        let settings = json!({
            "pools": [],
            "sets": [],
            "apps": [{
                "id": "app-unity", "label": "UnityEditor", "runMode": "detach", "console": false,
                "command": "{projectRoot}/open.bat", "track": "Unity.exe", "trackMode": "process-path",
                "trackExcludeArgs": ["-batchmode"], "cwd": "{projectRoot}"
            }],
            "occupancy": {"graceMinutes": 30}
        });
        let card = json!({
            "id": "dir-1", "origin": "direct", "root": "E:/demo-pool-full/slots/s01", "name": "S1",
            "buttons": ["app-unity"], "inspection": {"state": "ready", "path": "E:/demo-pool-full/slots/s01"}
        });
        let mut model = crate::domain::Model {
            settings,
            projects: vec![card],
            canceled: vec![],
            sessions: Board::new(),
            tasks: BTreeMap::new(),
            deps: Default::default(),
            schedules: json!({}),
            param_history: json!({"values":{},"lastRun":{}}),
            pool_views: HashMap::new(),
            dirty_cache: HashMap::new(),
            update_handoff: false,
        };

        // 1. 用户从桌面手动打开 Unity（未点 Launcher，sessions 初始为空）
        let ctx_open = ObservationContext {
            taken: 100_000,
            procs: vec![proc(888, 1, "Unity.exe", UNITY_S1, r#"Unity.exe -projectPath "E:\demo-pool-full\slots\s01\Project""#, 90_000)],
            ..Default::default()
        };
        sync_board_with_observation(&mut model, &ctx_open);
        assert_eq!(model.sessions["dir-1"].state, "active");
        assert_eq!(view(&model.sessions["dir-1"], 30 * 60_000)["appIds"], json!(["app-unity"]));

        // 2. 用户手动关闭 Unity：自动从占用板清理，不留僵尸
        let ctx_closed = ObservationContext { taken: 120_000, ..Default::default() };
        sync_board_with_observation(&mut model, &ctx_closed);
        assert!(!model.sessions.contains_key("dir-1"));
    }

    #[test] fn idle_timer_resets_when_tool_reopens_and_triggers_auto_release_after_grace() {
        let mut e = entry(&["E:/demo-pool-full/slots/s01"], vec![]);
        let card = json!({"id":"p","origin":"pool","poolRoot":"D:/Pool","branch":"trunk"});
        let paths = vec!["E:/demo-pool-full/slots/s01".into()];
        let t_unity = tracker_unity();

        evaluate_observed_card(&mut e, &card, &paths, &[t_unity.clone()], &ObservationContext { taken: 1_000, ..Default::default() });
        assert_eq!((e.state.as_str(), e.idle_since), ("idle", Some(1_000)));
        evaluate_observed_card(&mut e, &card, &paths, &[t_unity.clone()], &ObservationContext { taken: 50_000, ..Default::default() });
        assert_eq!(e.idle_since, Some(1_000));
        assert!(!due(&e, 60_000, 60_000) && due(&e, 61_000, 60_000));

        // 期间手动重新打开 Unity，空闲计时立刻清零
        let ctx_reopen = ObservationContext {
            taken: 70_000,
            procs: vec![proc(10, 1, "Unity.exe", UNITY_S1, r#"Unity.exe -projectPath "E:\demo-pool-full\slots\s01\Project""#, 69_000)],
            ..Default::default()
        };
        evaluate_observed_card(&mut e, &card, &paths, &[t_unity], &ctx_reopen);
        assert_eq!((e.state.as_str(), e.idle_since), ("active", None));
    }

    #[test] fn register_release_and_reconcile_preserve_active_external_observations() {
        let mut board = Board::new();
        let project = json!({"id":"p","origin":"pool","poolId":"p1","poolRoot":"D:/Pool","branch":"trunk","name":"x"});
        let sess = json!({"pid":10,"launchedAt":100.5,"executable":RIDER,"holdId":"filauncher:p","paths":[r"D:\Pool\branch\trunk","E:/s01"],"appId":"app-rider"});
        register(&mut board, &project, &sess);
        assert_eq!((board["p"].sessions.len(), board["p"].paths.len(), board["p"].hold_ids.len()), (1, 2, 1));
        release_finished(&mut board, "p", true, false, "已收工");
        assert_eq!(board["p"].state, "released");
        assert!(view(&board["p"], 1).is_null());

        // 池化卡无 hold 但处于 active（桌面手动打开）时，reconcile 必须保留
        let ext = Entry {
            project: json!({"id":"ext","origin":"pool","poolRoot":"D:/Pool","branch":"trunk"}),
            hold_ids: vec![],
            state: "active".into(),
            updated_at: 500,
            ..Default::default()
        };
        let mut b2 = Board::from([("ext".to_owned(), ext)]);
        let read = PoolRead::from([(root_key("D:/Pool"), Ok(vec![SlotInfo {
            id: "s01".into(), branch: "trunk".into(), path: "E:/s01".into(), ..Default::default()
        }]))]);
        reconcile(&mut b2, &[], &read, &[], &[], &|_| false, 1_000);
        assert!(b2.contains_key("ext"), "无池保护但活跃观测的池化卡不应被 reconcile 误删");
        b2.get_mut("ext").unwrap().state = "idle".into();
        reconcile(&mut b2, &[], &read, &[], &[], &|_| false, 2_000);
        assert!(!b2.contains_key("ext"), "变为空闲且无池保护后应清理");
    }

    #[test] fn failed_auto_release_returns_to_active() {
        let mut board = Board::from([("p".to_owned(), Entry { state: "releasing".into(), task_id: Some("t".into()), ..entry(&[], vec![]) })]);
        release_finished(&mut board, "p", false, true, "仍发现工程占用：Rider #3");
        let e = &board["p"];
        assert_eq!(e.state, "active");
        assert!(e.idle_since.is_none() && e.task_id.is_none() && e.message.as_deref().unwrap().contains("Rider #3"));
    }

    #[test] fn engine_view_parsing_and_grace() {
        let text = "\u{feff}{\"summary\":\"x\",\"pool\":{\"root\":\"D:/Pool\",\"slots\":[{\"id\":\"s01\",\"branch\":\"trunk\",\"path\":\"E:\\\\s01\",\"link\":\"D:/Pool/work/trunk\",\"holds\":[{\"id\":\"filauncher:a\",\"at\":\"t\"}]},{\"id\":\"s02\",\"branch\":null,\"lease\":null,\"holds\":[],\"link\":null}]}}";
        let slots = parse_state(text).unwrap();
        assert_eq!((slots[0].holds.clone(), slots[0].link.as_str()), (vec!["filauncher:a".to_owned()], "D:/Pool/work/trunk"));
        assert!(slots[1].holds.is_empty() && slots[1].branch.is_empty() && slots[1].link.is_empty());
        assert_eq!(grace_ms(&json!({})), 30 * 60_000);
        assert_eq!(grace_ms(&json!({"occupancy":{"graceMinutes":5}})), 5 * 60_000);
    }

    #[test] fn directory_process_matching_respects_boundaries_and_name_filter() {
        let procs = vec![
            proc(101, 1, "Unity.exe", "D:\\workspace\\Demo_Trunk1\\UnityEngine\\Unity.exe", "Unity.exe -projectPath D:\\workspace\\Demo_Trunk1\\Project", 1),
            proc(102, 1, "Unity Hub.exe", "C:\\Program Files\\Unity Hub\\Unity Hub.exe", "Unity Hub.exe -projectPath D:\\workspace\\Demo_Trunk1\\Project", 1),
            proc(103, 1, "Unity.exe", "D:\\workspace\\Demo_Trunk10\\UnityEngine\\Unity.exe", "Unity.exe -projectPath D:\\workspace\\Demo_Trunk10\\Project", 1),
            proc(104, 1, "rider64.exe", "C:\\Rider\\rider64.exe", "rider64.exe D:\\workspace\\Demo_Trunk1\\AppCore.slnx", 1),
        ];
        let paths = vec!["D:/workspace/Demo_Trunk1".into()];
        let all_pids: Vec<u32> = match_directory_processes(&procs, &paths, None).iter().map(|p| p.pid).collect();
        assert_eq!(all_pids, vec![101, 104]);
        let conflicts = vec!["Unity.exe".into(), "Builder.exe".into()];
        let conflict_pids: Vec<u32> = match_directory_processes(&procs, &paths, Some(&conflicts)).iter().map(|p| p.pid).collect();
        assert_eq!(conflict_pids, vec![101]);
    }

    #[test] fn build_project_processes_groups_children_and_unifies_observations() {
        let settings = json!({
            "apps": [
                {"id": "app-unity", "label": "UnityEditor", "command": "Unity.exe", "track": "Unity.exe", "runMode": "detach"},
                {"id": "app-rider", "label": "App Rider", "command": "rider64.exe", "track": "rider64.exe", "runMode": "detach"},
            ]
        });
        let card = json!({"id": "c1", "branch": "RelPub", "buttons": ["app-unity", "app-rider"]});
        let paths = vec!["E:/demo-pool-full/slots/s01".to_owned()];
        let procs = vec![
            proc(1000, 1, "Unity.exe", "E:/demo-pool-full/slots/s01/UnityEngine/Unity.exe", "Unity.exe -projectPath E:/demo-pool-full/slots/s01/Project", 1),
            proc(1001, 1000, "UnityShaderCompiler.exe", "E:/demo-pool-full/slots/s01/UnityEngine/Data/Tools/UnityShaderCompiler.exe", "UnityShaderCompiler.exe E:/demo-pool-full/slots/s01/Project/Temp", 2),
            proc(1002, 1000, "UnityShaderCompiler.exe", "E:/demo-pool-full/slots/s01/UnityEngine/Data/Tools/UnityShaderCompiler.exe", "UnityShaderCompiler.exe E:/demo-pool-full/slots/s01/Project/Temp", 3),
            proc(1003, 1000, "UnityShaderCompiler.exe", "E:/demo-pool-full/slots/s01/UnityEngine/Data/Tools/UnityShaderCompiler.exe", "UnityShaderCompiler.exe E:/demo-pool-full/slots/s01/Project/Temp", 4),
            // Rider 命令行无路径，依赖主窗口标题命中
            proc(2000, 1, "rider64.exe", "C:/Rider/bin/rider64.exe", "rider64.exe", 5),
        ];
        let ctx = ObservationContext {
            taken: 100,
            procs,
            windows: Some(vec![WindowInfo { pid: 2000, title: "AppCore [E:\\demo-pool-full\\slots\\s01\\AppCore\\Build\\build_win]".into(), is_main: true }]),
            jetbrains_opened: HashMap::new(),
        };
        let trackers = card_trackers(&settings, &card, &[]);
        let list = build_project_processes(&ctx, &settings, &card, &trackers, &paths, &[]);

        let unity = list.iter().find(|x| x["pid"] == 1000).expect("unity root");
        assert_eq!(unity["appId"], "app-unity");
        assert_eq!(unity["appLabel"], "UnityEditor");
        assert_eq!(unity["source"], "tracked");
        assert_eq!(unity["isChild"], false);
        assert_eq!(unity["childCount"], 3);

        for child_pid in [1001, 1002, 1003] {
            let child = list.iter().find(|x| x["pid"] == child_pid).expect("shader compiler child");
            assert_eq!(child["rootPid"], 1000);
            assert_eq!(child["isChild"], true);
            assert_eq!(child["appId"], "app-unity");
            assert_eq!(child["appLabel"], "UnityEditor");
            assert_eq!(child["reason"], "UnityEditor 子进程");
        }

        let rider = list.iter().find(|x| x["pid"] == 2000).expect("rider via window title");
        assert_eq!(rider["appId"], "app-rider");
        assert_eq!(rider["appLabel"], "App Rider");
        assert_eq!(rider["source"], "tracked");

        // file-handle 命中子进程时：保留 appLabel，且该组排序最前
        let with_handle = build_project_processes(&ctx, &settings, &card, &trackers, &paths, &[(1002, "UnityShaderCompiler.exe".into())]);
        assert_eq!(with_handle[0]["pid"], 1000, "含 file-handle 命中的组应排在首位");
        let h_child = with_handle.iter().find(|x| x["pid"] == 1002).unwrap();
        assert_eq!(h_child["source"], "file-handle");
        assert_eq!(h_child["appLabel"], "UnityEditor");
    }
}
