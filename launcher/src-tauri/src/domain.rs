use crate::host::HostSink;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, HashMap}, fs, path::{Path, PathBuf}, sync::{Arc, Mutex}, time::{SystemTime, UNIX_EPOCH}};

pub fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() }
fn drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}
/// 跨平台统一池路径：`\` 转 `/`、合并重复分隔符（保留 UNC 前导 `//`）、去掉末尾分隔符（保留盘符根与 `/`）、盘符大写。
/// 保存、显示、去重与 identifier 都走这一套，前端 `normalizeRoot` 必须保持同一规则。
pub fn normalize_root(raw: &str) -> String {
    let cleaned = strip_verbatim(raw);
    let s = cleaned.trim().replace('\\', "/");
    let unc = s.starts_with("//");
    let mut out = String::with_capacity(s.len());
    for c in s.chars() { if c == '/' && out.ends_with('/') { continue; } out.push(c); }
    if unc { out.insert(0, '/'); }
    while out.ends_with('/') && out.len() > 1 && !(out.len() == 3 && drive_prefix(&out)) && out != "//" { out.pop(); }
    if drive_prefix(&out) {
        let letter = out[..1].to_ascii_uppercase();
        out.replace_range(..1, &letter);
        if out.len() == 2 { out.push('/'); }
    }
    out
}
/// 比较用的根路径键：Windows 文件系统大小写不敏感统一小写；Unix 保留大小写。
pub fn root_key(raw: &str) -> String {
    let normalized = normalize_root(raw);
    if cfg!(windows) { normalized.to_lowercase() } else { normalized }
}
/// 生产构建或部分 Windows API/Node 工具可能把路径报成 verbatim 前缀（`\\?\D:\…`、`//?/D:/…`、`\\?\UNC\server\…`、`//?/UNC/server/…`）：
/// 写进设置与显示时都换成普通写法，否则用户复制或 Restart Manager 查询会认不出。
pub fn strip_verbatim(raw: &str) -> String {
    let text = raw.trim();
    const UNC_BACK: &str = r"\\?\UNC\";
    const UNC_SLASH: &str = "//?/UNC/";
    if text.get(..UNC_BACK.len()).is_some_and(|head| head.eq_ignore_ascii_case(UNC_BACK)) {
        return format!(r"\\{}", &text[UNC_BACK.len()..]);
    }
    if text.get(..UNC_SLASH.len()).is_some_and(|head| head.eq_ignore_ascii_case(UNC_SLASH)) {
        return format!("//{}", &text[UNC_SLASH.len()..]);
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return rest.to_owned();
    }
    if let Some(rest) = text.strip_prefix("//?/") {
        return rest.to_owned();
    }
    text.to_owned()
}
fn absolute_root(raw: &str) -> bool {
    let n = normalize_root(raw);
    (drive_prefix(&n) && n.as_bytes().get(2) == Some(&b'/')) || n.starts_with("//") || (cfg!(not(windows)) && n.starts_with('/'))
}
/// 生成稳定的工程卡片 UUID（24 位十六进制），与目录或分支名解耦，切分支/换槽永不失效。
pub fn new_card_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..24].to_owned()
}
pub fn identifier(root: &str, branch: &str) -> String {
    let normalized = root_key(root);
    format!("{:x}", Sha256::digest(format!("{normalized}\n{branch}").as_bytes()))[..24].to_string()
}
/// 历史本地工程 ID 规则（保留导出供旧迁移测试参考；新建直连卡一律使用 `new_card_id()`）。
#[allow(dead_code)]
pub fn local_identifier(root: &str) -> String {
    format!("{:x}", Sha256::digest(format!("local\n{}", root_key(root)).as_bytes()))[..24].to_string()
}
/// 历史 Git 工程 ID 规则（保留导出供旧迁移测试参考；新建直连卡一律使用 `new_card_id()`）。
#[allow(dead_code)]
pub fn git_identifier(root: &str) -> String {
    format!("{:x}", Sha256::digest(format!("git\n{}", root_key(root)).as_bytes()))[..24].to_string()
}
/// 新建卡片时的默认按钮：全部当前已配置的原子工具与工具链（不含参数提供器）；删除应用后不会随新工程重新出现。
/// 池不再有精简/全量类型，工具适用性由项目集与工具参数控制，不按类型过滤。
fn buttons_for_settings(settings: &Value) -> Vec<Value> {
    settings["apps"].as_array().into_iter().flatten()
        .filter(|a| !crate::chains::is_provider(a))
        .filter_map(|a| a["id"].as_str().map(|id| json!(id))).collect()
}
/// `child` 与 `parent` 相同或在其下（按规范化小写比较，`D:/Pool` 不包含 `D:/Pool2`）。
fn within(child: &str, parent: &str) -> bool {
    let (child, parent) = (root_key(child), root_key(parent));
    if parent.is_empty() || child.is_empty() { return false; }
    let prefix = if parent.ends_with('/') { parent.clone() } else { format!("{parent}/") };
    child == parent || child.starts_with(&prefix)
}
/// 解析目录链接后的真实路径（读不到返回 None），用于识别指向池槽位的 junction。
fn canonical(path: &str) -> Option<String> {
    fs::canonicalize(path).ok().map(|p| normalize_root(&strip_verbatim(&p.to_string_lossy())))
}
fn valid_branch(branch: &str) -> bool {
    !branch.is_empty() && branch.len() <= 160 && !branch.contains("..") && !branch.chars().any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
}
fn task_active(task: &Value) -> bool { matches!(task["state"].as_str(), Some("queued" | "working")) }
pub fn atomic_json(file: &Path, value: &Value) -> Result<(), String> {
    let temp = file.with_extension("new.json");
    fs::write(&temp, serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    // Windows rename replaces files on the same volume through MoveFileEx.
    fs::rename(temp, file).map_err(|e| e.to_string())
}
pub fn load(file: &Path, default: Value) -> Result<Value, String> {
    if !file.exists() { return Ok(default); }
    serde_json::from_slice(&fs::read(file).map_err(|e| e.to_string())?).map_err(|e| format!("{}: {e}", file.display()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UpdateMode { Automatic, Manual }

pub type PoolViews = HashMap<String, Result<Vec<crate::occupancy::SlotInfo>, String>>;
pub type DirtyCache = HashMap<(String, String, String), Option<bool>>;

/// 是否用户自管的直连目录卡片（统一 `origin="direct"`，同时向后兼容历史 `local` / `git`）。
pub fn is_self_managed(project: &Value) -> bool {
    matches!(project["origin"].as_str(), Some("direct" | "local" | "git"))
}

/// 是否受池引擎管辖的卡片（origin 为 pool 或历史 copy；direct / local / git 为用户自管目录）。
pub fn is_pooled(project: &Value) -> bool {
    !is_self_managed(project)
}

/// 是否开启「固定独占槽位」（持久锁保护、不自动收工、跳过定时任务；兼容历史 origin="copy"）。
pub fn is_pinned_slot(project: &Value) -> bool {
    project["pinnedSlot"] == true || project["origin"] == "copy"
}

/// 工程池卡片的槽位实例 ID（为空表示常规共享主槽，非空表示独立隔离槽位实例）。
pub fn card_copy_id(project: &Value) -> &str {
    project["copyId"].as_str().map(str::trim).unwrap_or("")
}

pub fn new_copy_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_owned()
}

/// 与 pool-engine 的 `branchDirName` 保持一致的入口目录名归一化。
pub fn branch_dir_name(raw: &str) -> String {
    raw.chars().map(|c| {
        if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_whitespace() {
            '_'
        } else {
            c
        }
    }).collect()
}

pub const LINK_NAME_ERR: &str = "入口目录名仅支持 ASCII 字母、数字、下划线(_)、连字符(-)和点(.)，且须以字母或数字开头、不能以点结尾";

pub fn valid_link_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 120 || trimmed.ends_with('.') {
        return false;
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn fallback_copy_link_name(branch: &str, copy_id: &str) -> String {
    let base = branch_dir_name(branch);
    let suffix: String = copy_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    if !base.is_empty() && valid_link_name(&base) {
        if suffix.is_empty() { base } else { format!("{base}_{}", &suffix[..suffix.len().min(6)]) }
    } else if !suffix.is_empty() {
        format!("copy_{suffix}")
    } else {
        "copy_slot".into()
    }
}

/// 工程池卡片对应的独立稳定入口名（work/<name>）：显式合法 ASCII linkName > 合法 ASCII 自定义名/副本名 > 归一化分支名。
pub fn effective_link_name(project: &Value) -> String {
    if let Some(explicit) = project["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty() && valid_link_name(s)) {
        return explicit.to_owned();
    }
    if project["customName"] == true || !card_copy_id(project).is_empty() {
        if let Some(name) = project["name"].as_str().map(str::trim).filter(|s| !s.is_empty() && valid_link_name(s)) {
            return name.to_owned();
        }
    }
    branch_dir_name(project["branch"].as_str().map(str::trim).unwrap_or(""))
}

pub fn link_name_key(project: &Value) -> String {
    branch_dir_name(&effective_link_name(project)).to_lowercase()
}

/// 解析 Git remote URL 为平台 / 作者 / 仓库信息（兼容 https/ssh/scp 写法）。
pub fn parse_git_remote_url(remote: &str) -> (String, String, String, String) {
    let text = remote.trim().trim_end_matches('/');
    if text.is_empty() { return (String::new(), String::new(), String::new(), String::new()); }
    let (host, path) = if let Some(rest) = text.strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))
        .or_else(|| text.strip_prefix("ssh://"))
        .or_else(|| text.strip_prefix("git://"))
    {
        let mut parts = rest.splitn(2, '/');
        let auth_host = parts.next().unwrap_or("");
        let h = auth_host.rsplit('@').next().unwrap_or("").split(':').next().unwrap_or("").to_lowercase();
        let p = parts.next().unwrap_or("").trim_matches('/');
        (h, p)
    } else if let Some((left, right)) = text.split_once(':') {
        if let Some((_, h)) = left.split_once('@') {
            (h.to_lowercase(), right.trim_matches('/'))
        } else {
            (String::new(), text.trim_matches('/'))
        }
    } else {
        (String::new(), text.trim_matches('/'))
    };
    let clean_path = path.strip_suffix(".git").unwrap_or(path);
    let segs: Vec<&str> = clean_path.split('/').filter(|s| !s.is_empty()).collect();
    let short_host = host.split('.').next().unwrap_or("").to_owned();
    let (owner, repo) = if segs.len() >= 2 {
        (segs[segs.len() - 2].to_lowercase(), segs[segs.len() - 1].to_lowercase())
    } else if segs.len() == 1 {
        (String::new(), segs[0].to_lowercase())
    } else {
        (String::new(), String::new())
    };
    (text.to_owned(), short_host, owner, repo)
}

/// 解析 `<dir>/.git` 指向的实际 gitdir（支持常规 `.git/` 目录，也支持 worktree/submodule 的 `.git` 指针文件）。
fn resolve_git_dir(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    if dot_git.is_dir() { return Some(dot_git); }
    if dot_git.is_file() {
        let text = fs::read_to_string(&dot_git).ok()?;
        let line = text.lines().next()?.trim();
        let raw = line.strip_prefix("gitdir:")?.trim();
        if raw.is_empty() { return None; }
        let p = PathBuf::from(raw);
        let resolved = if p.is_absolute() { p } else { dir.join(p) };
        if resolved.is_dir() { return Some(resolved); }
    }
    None
}

/// 从 `.git/config` 提取 `[remote "origin"]` 的 url（纯文件读取，零子进程）。
fn read_git_origin_url(git_dir: &Path) -> String {
    let mut cfg_path = git_dir.join("config");
    if !cfg_path.is_file() {
        if let Ok(common) = fs::read_to_string(git_dir.join("commondir")) {
            let rel = common.trim();
            if !rel.is_empty() {
                let p = PathBuf::from(rel);
                cfg_path = if p.is_absolute() { p.join("config") } else { git_dir.join(p).join("config") };
            }
        }
    }
    let Ok(text) = fs::read_to_string(&cfg_path) else { return String::new() };
    let mut in_origin = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') { continue; }
        if line.starts_with('[') && line.ends_with(']') {
            in_origin = line.eq_ignore_ascii_case("[remote \"origin\"]");
            continue;
        }
        if in_origin {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    return v.trim().to_owned();
                }
            }
        }
    }
    String::new()
}

pub struct GitProbe {
    pub branch: String,
    pub commit: String,
    pub git_url: String,
    pub git_host: String,
    pub git_owner: String,
    pub git_repo: String,
}

/// 零子进程探测任意目录的 Git 状态（支持分支与 detached HEAD 短 SHA）。
pub fn probe_git_dir(dir: &Path) -> Option<GitProbe> {
    let git_dir = resolve_git_dir(dir)?;
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = head.trim();
    let (branch, commit) = if let Some(rest) = trimmed.strip_prefix("ref:") {
        let ref_name = rest.trim();
        let b = ref_name.strip_prefix("refs/heads/")
            .or_else(|| ref_name.strip_prefix("refs/tags/"))
            .unwrap_or(ref_name)
            .to_owned();
        let sha = fs::read_to_string(git_dir.join(ref_name)).ok()
            .map(|s| s.trim().chars().take(8).collect::<String>())
            .unwrap_or_default();
        (b, sha)
    } else if !trimmed.is_empty() {
        let short: String = trimmed.chars().take(8).collect();
        (String::new(), short)
    } else {
        (String::new(), String::new())
    };
    let origin = read_git_origin_url(&git_dir);
    let (git_url, git_host, git_owner, git_repo) = parse_git_remote_url(&origin);
    Some(GitProbe { branch, commit, git_url, git_host, git_owner, git_repo })
}

/// 汇总工程所属全部项目集声明的 `subRepos` 探针配置（按相对路径去重）。
fn set_sub_repos_for(settings: &Value, project: &Value) -> Vec<Value> {
    let Some(sets) = settings["sets"].as_array() else { return vec![] };
    let mut out: Vec<Value> = vec![];
    let mut seen: Vec<String> = vec![];
    for set in sets {
        if !set_matches(set, project) { continue; }
        for item in set["subRepos"].as_array().into_iter().flatten() {
            let label = item["label"].as_str().unwrap_or("").trim();
            let rel = item["path"].as_str().unwrap_or("").trim().replace('\\', "/").trim_matches('/').to_owned();
            if label.is_empty() || rel.is_empty() { continue; }
            let key = rel.to_lowercase();
            if seen.contains(&key) { continue; }
            seen.push(key);
            let vcs = item["vcs"].as_str().unwrap_or("auto").trim().to_lowercase();
            out.push(json!({"label": label, "path": rel, "vcs": if vcs.is_empty() { "auto" } else { vcs.as_str() }}));
        }
    }
    out
}

/// 按项目集声明的 `subRepos` 实时探测子仓库状态：Git 子仓零子进程秒读，SVN 子仓核验目录并复用上次 inspect 结果。
fn probe_sub_repos(root_dir: &Path, specs: &[Value], prev_sub_repos: Option<&Vec<Value>>) -> Vec<Value> {
    let mut results = Vec::with_capacity(specs.len());
    for spec in specs {
        let label = spec["label"].as_str().unwrap_or("");
        let rel = spec["path"].as_str().unwrap_or("");
        let req_vcs = spec["vcs"].as_str().unwrap_or("auto");
        let target = root_dir.join(rel);
        if !target.is_dir() {
            results.push(json!({"label": label, "path": rel, "vcs": req_vcs, "state": "missing"}));
            continue;
        }
        let want_git = req_vcs == "git" || (req_vcs == "auto" && target.join(".git").exists());
        if want_git {
            if let Some(g) = probe_git_dir(&target) {
                let mut entry = json!({
                    "label": label,
                    "path": rel,
                    "vcs": "git",
                    "state": "ready",
                    "branch": if g.branch.is_empty() { g.commit.clone() } else { g.branch.clone() },
                });
                if !g.commit.is_empty() { entry["commit"] = json!(g.commit); }
                if !g.git_url.is_empty() { entry["gitUrl"] = json!(g.git_url); }
                results.push(entry);
            } else {
                results.push(json!({"label": label, "path": rel, "vcs": "git", "state": "invalid"}));
            }
            continue;
        }
        let want_svn = req_vcs == "svn" || (req_vcs == "auto" && target.join(".svn").is_dir());
        if want_svn {
            if target.join(".svn").is_dir() {
                let prev = prev_sub_repos.and_then(|arr| {
                    arr.iter().find(|x| x["path"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(rel)))
                });
                let mut entry = json!({
                    "label": label,
                    "path": rel,
                    "vcs": "svn",
                    "state": "ready",
                    "branch": prev.and_then(|p| p["branch"].as_str()).unwrap_or(""),
                });
                if let Some(rev) = prev.and_then(|p| p["revision"].as_u64()) { entry["revision"] = json!(rev); }
                if let Some(url) = prev.and_then(|p| p["svnUrl"].as_str()).filter(|s| !s.is_empty()) { entry["svnUrl"] = json!(url); }
                results.push(entry);
            } else {
                results.push(json!({"label": label, "path": rel, "vcs": "svn", "state": "invalid"}));
            }
            continue;
        }
        results.push(json!({"label": label, "path": rel, "vcs": req_vcs, "state": "invalid"}));
    }
    results
}

pub struct Model {
    pub settings: Value,
    pub projects: Vec<Value>,
    pub tasks: BTreeMap<String, Value>,
    pub canceled: Vec<String>,
    pub deps: crate::deps::Board,
    /// 占用跟踪（sessions.json）：按工程 ID 记录 Launcher 打开的应用与它持有的保护。
    pub sessions: crate::occupancy::Board,
    pub schedules: Value,
    /// 工具参数历史（param-history.json）：按最后使用时间倒序保存参数历史值与上次使用组合。
    pub param_history: Value,
    /// 池槽位实时快照（按 root_key(poolRoot) 索引）：所有池化卡与任务副本卡状态的唯一派生源（SSOT，不落盘）。
    pub pool_views: PoolViews,
    /// SVN 本地改动观测缓存（键：(root_key(poolRoot), slotId, branch)）：换槽或解挂自动失效，不污染主状态。
    pub dirty_cache: DirtyCache,
pub(crate) update_handoff: bool,
}
impl Model {
    /// 排队或执行中的工具任务与依赖安装总数；退出和安装更新前必须为 0。
    pub fn busy(&self) -> usize {
        self.tasks.values().filter(|t| task_active(t)).count() + self.deps.busy()
    }

    pub fn ensure_work_allowed(&self) -> Result<(), String> {
        if self.update_handoff { Err("FiLauncher 正在安装更新，重新打开后请重试".into()) } else { Ok(()) }
    }

    /// 在任务、依赖入队使用的同一把锁下检查并预留安装交接。
    /// 手动更新与正常退出一样，不关闭已启动的应用，也不释放工程保护。
    pub fn begin_update(&mut self, mode: UpdateMode) -> Result<(), String> {
        self.ensure_work_allowed()?;
        let running = self.busy();
        if running > 0 {
            return Err(format!("还有 {running} 个工具任务或依赖安装在排队或执行。"));
        }
        if mode == UpdateMode::Automatic && self.sessions.values().any(|entry| entry.state == "active") {
            return Err("Launcher 跟踪的应用仍在使用工程。".into());
        }
        self.update_handoff = true;
        Ok(())
    }

    pub fn end_update(&mut self) { self.update_handoff = false; }
}
pub struct State {
    pub home: PathBuf,
    pub toolset: PathBuf,
    pub host: Arc<dyn HostSink>,
    pub model: Mutex<Model>,
    pub gate: crate::concurrency::ConcurrencyGate,
}
pub type Shared = Arc<State>;

fn located(name: &str) -> String {
    #[cfg(windows)]
    {
        std::process::Command::new("where.exe").arg(name).output().ok()
            .and_then(|o| String::from_utf8(o.stdout).ok()).and_then(|s| s.lines().next().map(str::to_owned))
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        if let Some(paths) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&paths) {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
        String::new()
    }
}
fn default_python() -> String {
    if cfg!(windows) {
        located("python.exe")
    } else {
        let py3 = located("python3");
        if !py3.is_empty() { py3 } else { located("python") }
    }
}
fn default_node() -> String {
    if cfg!(windows) { located("node.exe") } else { located("node") }
}
fn default_palette_hotkey() -> &'static str {
    #[cfg(feature = "desktop")]
    { crate::palette::DEFAULT_HOTKEY }
    #[cfg(not(feature = "desktop"))]
    { if cfg!(dev_flavor) { "Alt+Shift+D" } else { "Alt+Shift+Space" } }
}
fn default_update_channel() -> String {
    #[cfg(feature = "desktop")]
    { crate::updater::default_channel() }
    #[cfg(not(feature = "desktop"))]
    { if cfg!(dev_flavor) { "dev".to_owned() } else { "stable".to_owned() } }
}
fn normalize_palette_setting(value: &mut Value) {
    #[cfg(feature = "desktop")]
    crate::palette::normalize(value);
    #[cfg(not(feature = "desktop"))]
    {
        if !value.is_object() { *value = json!({}); }
        if !value["enabled"].is_boolean() { value["enabled"] = json!(true); }
        if !value["hotkey"].is_string() || value["hotkey"].as_str().unwrap_or("").trim().is_empty() {
            value["hotkey"] = json!(default_palette_hotkey());
        }
    }
}
fn validate_palette_setting(value: &Value) -> Result<(), String> {
    #[cfg(feature = "desktop")]
    { crate::palette::validate(value) }
    #[cfg(not(feature = "desktop"))]
    {
        if !value["enabled"].is_boolean() { return Err("快速启动的开关必须为布尔值".into()); }
        let hotkey = value["hotkey"].as_str().ok_or("缺少快速启动的呼出快捷键")?;
        let parts: Vec<&str> = hotkey.split('+').map(str::trim).collect();
        let Some((key, mods)) = parts.split_last().filter(|(k, m)| !k.is_empty() && !m.is_empty()) else {
            return Err(format!("快捷键「{hotkey}」格式不对，应写成 Alt+Shift+Space 这样：修饰键在前，最后一个是按键"));
        };
        let _ = key;
        let has_primary_mod = mods.iter().any(|m| matches!(
            m.to_ascii_lowercase().as_str(),
            "ctrl" | "control" | "alt" | "win" | "super" | "meta" | "cmd"
        ));
        if !has_primary_mod {
            return Err(format!("快捷键「{hotkey}」至少要带 Ctrl、Alt 或 Win 其中一个"));
        }
        Ok(())
    }
}
pub fn defaults(toolset: &Path) -> Value {
    json!({
        "runtime":{"toolsetRoot":toolset,"python":default_python(),"node":default_node(),"poolEntry":""},
        "pools":[],"sets":[],"schedules":crate::scheduler::defaults(),"concurrency":{},
        "apps":[],
        "toolSource":{"url":"","keyPath":"","username":"","passwordEnc":""},
        "appearance":{"theme":"system","closeToTray":true,"notifications":true},
        "occupancy":{"graceMinutes":crate::occupancy::DEFAULT_GRACE_MINUTES},
        "launch":{"allowLinks":false},
        "logs":crate::logs::defaults(),
        "palette":{"enabled":true,"hotkey":default_palette_hotkey()},
        "skills":crate::skills::defaults(),
        "update":{"channel":default_update_channel()}
    })
}
pub fn initialize(home: PathBuf, host: Arc<dyn HostSink>, toolset: PathBuf) -> Result<Shared, String> {
    fs::create_dir_all(home.join("requests")).map_err(|e| e.to_string())?;
    let file = home.join("settings.json");
    let existed = file.exists();
    let mut settings = load(&file, defaults(&toolset))?;
    let stored = settings.clone();
    normalize_settings(&mut settings);
    validate_settings(&settings)?;
    // 旧版本可能把 `\\?\D:\…` 这类 verbatim 路径写进了设置：规范化有变化就落盘，界面与后续调用都不用再处理。
    if existed && settings != stored { atomic_json(&file, &settings)?; }
    let mut projects = load(&home.join("projects.json"), json!([]))?.as_array().ok_or("工程数据损坏")?.clone();
    for project in &mut projects {
        if let Some(root) = project["poolRoot"].as_str() { project["poolRoot"] = json!(normalize_root(root)); }
        if let Some(root) = project["root"].as_str() { project["root"] = json!(normalize_root(root)); }
        let pooled = is_pooled(project);
        if let Some(map) = project.as_object_mut() {
            map.remove("kind");
            if pooled { map.remove("inspection"); }
        }
    }
    let saved = load(&home.join("tasks.json"), json!({}))?;
    let mut tasks = BTreeMap::new();
    if let Some(values) = saved.as_object() {
        for (id, task) in values {
            let mut task = task.clone();
            if matches!(task["state"].as_str(), Some("queued" | "working")) {
                // 进程归属：重启后先终止上次遗留的工具进程树，再改状态；IDE 会话不动。
                if let Some(pid) = task["pid"].as_u64().and_then(|p| u32::try_from(p).ok()) {
                    crate::tasks::terminate_pid(pid);
                }
                task["pid"] = Value::Null;
                task["state"] = json!("interrupted");
                task["finishedAt"] = json!(now());
                task["message"] = json!("上次执行中断，相关工具进程已终止；请刷新工程状态");
            }
            tasks.insert(id.clone(), task);
        }
    }
    let sessions = crate::occupancy::load_board(&home.join("sessions.json"));
    let schedules = match load(&home.join("schedules.json"), json!({})) {
        Ok(value) if value.is_object() => value,
        _ => { eprintln!("无法读取定时任务记录，将按最新计划重新执行"); json!({}) }
    };
    let param_history = match load(&home.join("param-history.json"), json!({"values":{},"lastRun":{}})) {
        Ok(value) if value.is_object() => normalize_param_history(value),
        _ => json!({"values":{},"lastRun":{}}),
    };
    let state = Arc::new(State { home, toolset, host, model: Mutex::new(Model { settings, projects, tasks, canceled:vec![], deps:Default::default(), sessions, schedules, param_history, pool_views:HashMap::new(), dirty_cache:HashMap::new(), update_handoff:false }), gate: crate::concurrency::ConcurrencyGate::default() });
    {
        let model = state.model.lock().map_err(|_| "状态锁异常")?;
        persist(&state, &model)?;
        crate::tasks::cleanup_requests(&state.home, &model.tasks);
    }
    Ok(state)
}
pub(crate) fn normalize_settings(value: &mut Value) {
    if value.is_object() && value["concurrency"].is_null() {
        value["concurrency"] = json!({});
    }
    if let Some(pools) = value["pools"].as_array_mut() {
        // 池不再有精简/全量类型，工具也不再按工程类型挂接：载入旧设置时清掉这两个字段。
        for pool in pools {
            if let Some(root) = pool["root"].as_str() { pool["root"] = json!(normalize_root(root)); }
            if let Some(map) = pool.as_object_mut() { map.remove("kind"); }
        }
    }
    if value.is_object() {
        // 先迁移旧版定时任务（可能把内联 steps 抽出为 kind=chain 工具链写入 apps），随后统一归一化 apps。
        crate::scheduler::normalize_legacy(value);
    }
    if let Some(apps) = value["apps"].as_array_mut() {
        for app in apps {
            if let Some(map) = app.as_object_mut() {
                let has_target_param = map.get("paramDefs").and_then(Value::as_array)
                    .is_some_and(|defs| defs.iter().any(|d| d["name"].as_str().map(str::trim) == Some("target")));
                if !has_target_param {
                    for key in ["command", "params"] {
                        if let Some(text) = map.get(key).and_then(Value::as_str) {
                            if text.contains("{target}") {
                                map.insert(key.into(), json!(text.replace("{target}", "{projectRoot}")));
                            }
                        }
                    }
                }
                if let Some(deps) = map.get("deps").and_then(Value::as_array) {
                    let mut cleaned: Vec<Value> = vec![];
                    for item in deps {
                        if let Some(s) = item.as_str() {
                            let norm = s.trim().to_ascii_lowercase();
                            if !norm.is_empty() && !cleaned.iter().any(|x| x.as_str() == Some(norm.as_str())) {
                                cleaned.push(json!(norm));
                            }
                        } else {
                            cleaned.push(item.clone());
                        }
                    }
                    if cleaned.is_empty() { map.remove("deps"); } else { map.insert("deps".into(), json!(cleaned)); }
                }
                if let Some(conc) = map.get("concurrency").cloned() {
                    if conc.is_string() || conc.as_array().is_some_and(|a| a.iter().all(|v| v.is_string())) {
                        let keys = crate::concurrency::normalize_keys(&conc);
                        if keys.is_empty() { map.remove("concurrency"); } else { map.insert("concurrency".into(), json!(keys)); }
                    }
                }
                if let Some(cp) = map.get("conflictProcesses").cloned() {
                    let mut cleaned: Vec<Value> = vec![];
                    let push_item = |raw: &str, out: &mut Vec<Value>| {
                        let t = raw.trim();
                        if !t.is_empty() && !out.iter().any(|x| x.as_str().is_some_and(|s| s.eq_ignore_ascii_case(t))) {
                            out.push(json!(t));
                        }
                    };
                    if let Some(s) = cp.as_str() {
                        for part in s.split(|c: char| c == ',' || c == ';' || c == '\n') { push_item(part, &mut cleaned); }
                        if cleaned.is_empty() { map.remove("conflictProcesses"); } else { map.insert("conflictProcesses".into(), json!(cleaned)); }
                    } else if let Some(arr) = cp.as_array() {
                        if arr.iter().all(|v| v.is_string()) {
                            for item in arr { if let Some(s) = item.as_str() { push_item(s, &mut cleaned); } }
                            if cleaned.is_empty() { map.remove("conflictProcesses"); } else { map.insert("conflictProcesses".into(), json!(cleaned)); }
                        }
                    }
                }
                if let Some(lp) = map.get("lockPolicy").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()) {
                    if lp.is_empty() {
                        map.remove("lockPolicy");
                    } else if crate::lock_guard::LockPolicy::parse(&lp).is_some() {
                        map.insert("lockPolicy".into(), json!(lp));
                    }
                }
                if let Some(ts) = map.get("timeoutSec") {
                    if ts.is_null() || ts.as_u64() == Some(0) || ts.as_str().is_some_and(|s| s.trim().is_empty()) {
                        map.remove("timeoutSec");
                    }
                }
                if let Some(internal) = map.get("internal") {
                    if internal.is_null() || internal.as_bool() == Some(false) {
                        map.remove("internal");
                    }
                }
                if let Some(expose) = map.get("exposeToAgent") {
                    if expose.is_null() {
                        map.remove("exposeToAgent");
                    }
                }
                if let Some(desc) = map.get("agentDesc") {
                    if desc.is_null() {
                        map.remove("agentDesc");
                    } else if let Some(s) = desc.as_str() {
                        let t = s.trim();
                        if t.is_empty() { map.remove("agentDesc"); }
                        else { map.insert("agentDesc".into(), json!(t)); }
                    }
                }
                if let Some(desc) = map.get("description") {
                    if desc.is_null() {
                        map.remove("description");
                    } else if let Some(s) = desc.as_str() {
                        let t = s.trim();
                        if t.is_empty() { map.remove("description"); }
                        else { map.insert("description".into(), json!(t)); }
                    }
                }
                if let Some(digest) = map.get("sourceDigest") {
                    if digest.is_null() {
                        map.remove("sourceDigest");
                    } else if let Some(s) = digest.as_str() {
                        let t = s.trim().to_ascii_lowercase();
                        if t.is_empty() { map.remove("sourceDigest"); }
                        else { map.insert("sourceDigest".into(), json!(t)); }
                    }
                }
                map.remove("kinds");
                map.remove("scope");
                map.remove("target");
                let run_mode = match map.get("runMode").and_then(Value::as_str).map(str::trim) {
                    Some("detach") => "detach",
                    Some("captured") => "captured",
                    Some("terminal") => "terminal",
                    _ => if map.get("console").and_then(Value::as_bool) == Some(true) { "captured" } else { "detach" },
                };
                map.insert("runMode".into(), json!(run_mode));
                map.insert("console".into(), json!(run_mode == "terminal"));
                crate::chains::normalize_app(map);
            }
        }
    }
    if let Some(sets) = value["sets"].as_array_mut() {
        for set in sets {
            if let Some(map) = set.as_object_mut() {
                map.remove("projects");
                if let Some(sr) = map.get("subRepos").and_then(Value::as_array) {
                    let cleaned: Vec<Value> = sr.iter().filter_map(|item| {
                        let obj = item.as_object()?;
                        let label = obj.get("label").and_then(Value::as_str).unwrap_or("").trim();
                        let rel = obj.get("path").and_then(Value::as_str).unwrap_or("").trim().replace('\\', "/").trim_matches('/').to_owned();
                        if label.is_empty() && rel.is_empty() { return None; }
                        let vcs = obj.get("vcs").and_then(Value::as_str).unwrap_or("auto").trim().to_ascii_lowercase();
                        let vcs_norm = if matches!(vcs.as_str(), "git" | "svn" | "auto") { vcs } else { "auto".into() };
                        Some(json!({"label": label, "path": rel, "vcs": vcs_norm}))
                    }).collect();
                    if cleaned.is_empty() { map.remove("subRepos"); } else { map.insert("subRepos".into(), json!(cleaned)); }
                }
            }
            if let Some(rules) = set["rules"].as_array_mut() {
                rules.retain(|r| r["field"].as_str() != Some("kind"));
            }
        }
    }
    if value["runtime"].is_object() {
        for key in ["python", "node", "toolsetRoot", "poolEntry"] {
            let Some(plain) = value["runtime"][key].as_str().map(strip_verbatim) else { continue };
            if value["runtime"][key].as_str() != Some(plain.as_str()) { value["runtime"][key] = json!(plain); }
        }
    }
    if value.is_object() {
        // 工具源的密码只以密文形式落盘：界面若回传了明文 password，先加密成 passwordEnc 再清掉。
        if value["toolSource"].get("password").is_some() {
            let plain = value["toolSource"]["password"].as_str().unwrap_or("").to_string();
            let home = crate::home();
            let enc = if plain.is_empty() { Some(String::new()) } else { crate::tool_source::encrypt_credential(&home, &plain).ok() };
            if let Some(enc) = enc { value["toolSource"]["passwordEnc"] = json!(enc); }
            if let Some(map) = value["toolSource"].as_object_mut() { map.remove("password"); }
        }
        crate::logs::normalize(&mut value["logs"]);
        normalize_palette_setting(&mut value["palette"]);
        crate::skills::normalize(&mut value["skills"]);
    }
    // 旧设置没有更新渠道或残留历史 "local"：统一规整为 dev / stable（缺省取构建渠道）。
    if value.is_object() {
        if !value["update"].is_object() {
            value["update"] = json!({});
        }
        if !matches!(value["update"]["channel"].as_str(), Some("dev" | "stable")) {
            value["update"]["channel"] = json!(default_update_channel());
        }
    }
}
pub(crate) fn validate_settings(value: &Value) -> Result<(), String> {
    if !value["runtime"].is_object() || !value["appearance"].is_object() { return Err("设置结构不合法".into()); }
    if !value["launch"]["allowLinks"].is_boolean() { return Err("工程路径选项不合法".into()); }
    if !matches!(value["update"]["channel"].as_str(), Some("dev" | "stable")) {
        return Err("更新渠道不合法（仅支持 dev 或 stable）".into());
    }
    if !value["occupancy"]["graceMinutes"].as_u64().is_some_and(|m| (1..=1440).contains(&m)) {
        return Err("空闲宽限期需为 1–1440 分钟的整数".into());
    }
    if let Some(logs) = value.get("logs").filter(|v| !v.is_null()) {
        crate::logs::validate(logs)?;
    }
    if let Some(conc) = value.get("concurrency") {
        crate::concurrency::validate_map(conc)?;
    }
    validate_palette_setting(&value["palette"])?;
    crate::skills::validate(&value["skills"])?;
    let pools = value["pools"].as_array().ok_or("缺少工程池")?;
    let (mut pool_ids, mut roots) = (vec![], vec![]);
    for pool in pools {
        let id = pool["id"].as_str().unwrap_or("");
        if id.is_empty() || id.len()>64 || !id.chars().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()||c=='-') || pool_ids.contains(&id) { return Err("工程池 ID 不合法或重复".into()); }
        pool_ids.push(id);
        let root = pool["root"].as_str().unwrap_or("");
        if !absolute_root(root) { return Err("工程池需要绝对路径".into()); }
        let key = root_key(root);
        if roots.contains(&key) { return Err(format!("工程池根目录重复：{}", normalize_root(root))); }
        roots.push(key);
    }
    let apps = value["apps"].as_array().ok_or("缺少应用配置")?;
    let mut ids = vec![];
    for app in apps {
        let id = app["id"].as_str().ok_or("缺少应用 ID")?;
        if id.is_empty() || id.len()>64 || !id.chars().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()||c=='-') || ids.contains(&id) { return Err("应用 ID 不合法或重复".into()); }
        ids.push(id);
        let label = app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        if let Some(kind) = app.get("kind").filter(|v| !v.is_null()) {
            let ok = kind.as_str().is_some_and(|s| matches!(s, "" | "tool" | "provider" | "chain"));
            if !ok { return Err(format!("「{label}」的工具类型 kind 只能是 tool、provider 或 chain")); }
        }
        let is_chain = crate::chains::is_chain(app);
        if !is_chain {
            if !app["command"].is_string() || !app["track"].is_string() || !app["console"].is_boolean() || !app["cwd"].is_string() {
                return Err("应用的启动命令、占用识别进程和工作目录必须为字符串，控制台选项必须为布尔值".into());
            }
            if let Some(tw) = app.get("trackWindow").filter(|v| !v.is_null()) {
                let ok = tw.as_str().is_some_and(|s| s.len() <= 256 && !s.chars().any(char::is_control));
                if !ok { return Err(format!("「{label}」的占用识别窗口标题 trackWindow 须为不超过 256 字符的单行文本")); }
            }
            let command = app["command"].as_str().unwrap_or("");
            if command.contains(['\r', '\n']) { return Err(format!("「{label}」的启动命令只能写一行")); }
            if command.matches('"').count() % 2 == 1 { return Err(format!("「{label}」的启动命令双引号没有配对")); }
        }
        if let Some(mutex) = app.get("mutex").filter(|v| !v.is_null()) {
            let ok = mutex.as_str().is_some() || mutex.as_array().is_some_and(|a| a.iter().all(|v| v.as_str().is_some()));
            if !ok { return Err(format!("「{label}」的互斥组须为字符串或字符串数组")); }
        }
        if let Some(conc) = app.get("concurrency").filter(|v| !v.is_null()) {
            crate::concurrency::validate_app_keys(label, conc)?;
        }
        if let Some(cp) = app.get("conflictProcesses").filter(|v| !v.is_null()) {
            let arr = cp.as_array().ok_or_else(|| format!("「{label}」的冲突进程 conflictProcesses 必须是字符串数组"))?;
            if arr.len() > 32 {
                return Err(format!("「{label}」的冲突进程数量不能超过 32 个"));
            }
            for item in arr {
                let s = item.as_str().map(str::trim).unwrap_or("");
                if s.is_empty() || s.len() > 128 || s.contains(['/', '\\']) || s.chars().any(char::is_control) {
                    return Err(format!("「{label}」的冲突进程名不合法：{item}"));
                }
            }
        }
        crate::lock_guard::validate_policy_field(label, app.get("lockPolicy"))?;
        if let Some(ts) = app.get("timeoutSec").filter(|v| !v.is_null()) {
            let valid = ts.as_u64().is_some_and(|n| (30..=21600).contains(&n));
            if !valid {
                return Err(format!("「{label}」的执行超时 timeoutSec 须为 30～21600 秒之间的整数"));
            }
        }
        if let Some(helper) = app.get("helper").filter(|v| !v.is_null()) {
            if !helper.is_boolean() { return Err(format!("「{label}」的辅助工具标记须为布尔值")); }
        }
        if let Some(internal) = app.get("internal").filter(|v| !v.is_null()) {
            if !internal.is_boolean() { return Err(format!("「{label}」的内部工具标记 internal 须为布尔值")); }
        }
        if let Some(readonly) = app.get("readonly").filter(|v| !v.is_null()) {
            if !readonly.is_boolean() { return Err(format!("「{label}」的只读标记 readonly 须为布尔值")); }
        }
        if let Some(expose) = app.get("exposeToAgent").filter(|v| !v.is_null()) {
            if !expose.is_boolean() { return Err(format!("「{label}」的外部开放标记 exposeToAgent 须为布尔值")); }
        }
        if let Some(desc) = app.get("agentDesc").filter(|v| !v.is_null()) {
            let ok = desc.as_str().is_some_and(|s| s.chars().count() <= 300 && !s.chars().any(char::is_control));
            if !ok { return Err(format!("「{label}」的外部说明 agentDesc 须为不超过 300 字符且不含控制字符的文本")); }
        }
        if let Some(desc) = app.get("description").filter(|v| !v.is_null()) {
            let ok = desc.as_str().is_some_and(|s| s.chars().count() <= 500 && !s.chars().any(char::is_control));
            if !ok { return Err(format!("「{label}」的用途说明 description 须为不超过 500 字符且不含控制字符的文本")); }
        }
        if let Some(digest) = app.get("sourceDigest").filter(|v| !v.is_null()) {
            let ok = digest.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 128 && s.chars().all(|c| c.is_ascii_hexdigit()));
            if !ok { return Err(format!("「{label}」的来源摘要 sourceDigest 不合法")); }
        }
        if let Some(cat) = app.get("category").filter(|v| !v.is_null()) {
            let ok = cat.as_str().is_some_and(|s| s.len() <= 32 && !s.chars().any(|c| c.is_control()));
            if !ok { return Err(format!("「{label}」的工具分类须为不超过 32 字符的文本")); }
        }
        if let Some(pt) = app.get("projectTarget").filter(|v| !v.is_null()) {
            let ok = pt.as_str().is_some_and(|s| matches!(s, "" | "none" | "optional" | "required"));
            if !ok { return Err(format!("「{label}」的工程绑定模式只能是 none、optional 或 required")); }
        }
        if let Some(rm) = app.get("runMode").filter(|v| !v.is_null()) {
            let ok = rm.as_str().is_some_and(|s| matches!(s, "" | "detach" | "captured" | "terminal"));
            if !ok { return Err(format!("「{label}」的运行模式只能是 detach、captured 或 terminal")); }
        }
        if let Some(tm) = app.get("trackMode").filter(|v| !v.is_null()) {
            let ok = tm.as_str().is_some_and(|s| matches!(s, "" | "auto" | "none" | "process-path" | "jetbrains-ide" | "window"));
            if !ok { return Err(format!("「{label}」的占用识别模式 trackMode 只能是 auto、none、process-path、jetbrains-ide 或 window")); }
        }
        if let Some(tea) = app.get("trackExcludeArgs").filter(|v| !v.is_null()) {
            let arr = tea.as_array().ok_or_else(|| format!("「{label}」的排除参数 trackExcludeArgs 必须是字符串数组"))?;
            if arr.len() > 32 { return Err(format!("「{label}」的排除参数数量不能超过 32 个")); }
for item in arr {
                let s = item.as_str().map(str::trim).unwrap_or("");
                if s.is_empty() || s.len() > 128 || s.chars().any(char::is_control) {
                    return Err(format!("「{label}」的排除参数 trackExcludeArgs 不合法：{item}"));
                }
            }
        }
        if let Some(deps) = app.get("deps").filter(|v| !v.is_null()) {
            let arr = deps.as_array().ok_or_else(|| format!("「{label}」的运行依赖 deps 必须是数组"))?;
            for item in arr {
                let dep = item.as_str().map(str::trim).unwrap_or("");
                if dep.is_empty() || crate::deps::known_dep_id(dep).is_none() {
                    return Err(format!("「{label}」包含未知的运行依赖「{dep}」"));
                }
            }
        }
        if let Some(defs) = app.get("paramDefs").filter(|v| !v.is_null()) {
            let list = defs.as_array().ok_or_else(|| format!("「{label}」的 paramDefs 必须是数组"))?;
            if list.len() > 32 { return Err(format!("「{label}」最多定义 32 个交互参数")); }
            let mut param_names: Vec<String> = vec![];
            for def in list {
                let name = def["name"].as_str().unwrap_or("").trim();
                let valid_name = !name.is_empty() && name.len() <= 64
                    && name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                    && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                if !valid_name { return Err(format!("「{label}」含非法参数名「{name}」（须以字母开头，仅含字母/数字/下划线）")); }
                if param_names.iter().any(|n| n == name) { return Err(format!("「{label}」的参数名「{name}」重复")); }
                param_names.push(name.to_owned());
                if let Some(v) = def.get("required").filter(|v| !v.is_null()) { if !v.is_boolean() { return Err(format!("「{label}」参数「{name}」的 required 须为布尔值")); } }
                if let Some(v) = def.get("allowCustom").filter(|v| !v.is_null()) { if !v.is_boolean() { return Err(format!("「{label}」参数「{name}」的 allowCustom 须为布尔值")); } }
                for text_key in ["label", "default", "provider", "providerParams"] {
                    if let Some(v) = def.get(text_key).filter(|v| !v.is_null()) {
                        if !v.is_string() { return Err(format!("「{label}」参数「{name}」的 {text_key} 须为字符串")); }
                    }
                }
                if let Some(opts) = def.get("options").filter(|v| !v.is_null()) {
                    let arr = opts.as_array().ok_or_else(|| format!("「{label}」参数「{name}」的 options 须为数组"))?;
                    if arr.len() > 200 { return Err(format!("「{label}」参数「{name}」最多 200 个静态候选项")); }
                    for opt in arr {
                        let ok = opt.as_object().is_some_and(|m| m.get("value").and_then(Value::as_str).is_some_and(|s| !s.is_empty()));
                        if !ok { return Err(format!("「{label}」参数「{name}」的静默候选项必须包含非空 value")); }
                    }
                }
            }
        }
    }
    // 二次校验：动态候选提供器 provider 须指向已配置的工具且不可引用自身。
    for app in apps {
        let id = app["id"].as_str().unwrap_or("");
        let label = app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        for def in app["paramDefs"].as_array().into_iter().flatten() {
            let provider = def["provider"].as_str().unwrap_or("").trim();
            if provider.is_empty() { continue; }
            if provider == id { return Err(format!("「{label}」的参数提供器不能引用自身")); }
            if !ids.contains(&provider) { return Err(format!("「{label}」引用的动态参数提供器「{provider}」不存在")); }
        }
    }
    crate::chains::validate_all_chains(value)?;
    // 校验工程池生命周期钩子：prepareTool 与 postMountTools 若非空，必须指向已注册的工具 ID。
    for pool in pools {
        let pool_label = pool["label"].as_str().filter(|s| !s.is_empty()).or_else(|| pool["id"].as_str()).unwrap_or("工程池");
        if let Some(prep) = pool.get("prepareTool").filter(|v| !v.is_null()) {
            let pid = prep.as_str().ok_or_else(|| format!("工程池「{pool_label}」的 prepareTool 须为字符串"))?.trim();
            if !pid.is_empty() && !ids.contains(&pid) {
                return Err(format!("工程池「{pool_label}」的 prepareTool「{pid}」未在工具列表中注册"));
            }
        }
        if let Some(hooks) = pool.get("postMountTools").filter(|v| !v.is_null()) {
            let arr = hooks.as_array().ok_or_else(|| format!("工程池「{pool_label}」的 postMountTools 须为字符串数组"))?;
            for item in arr {
                let hid = item.as_str().ok_or_else(|| format!("工程池「{pool_label}」的 postMountTools 元素须为字符串"))?.trim();
                if !hid.is_empty() && !ids.contains(&hid) {
                    return Err(format!("工程池「{pool_label}」的 postMountTools「{hid}」未在工具列表中注册"));
                }
            }
        }
    }
    let sets = value["sets"].as_array().ok_or("缺少项目集")?;
    let (mut set_ids, mut set_labels) = (vec![], vec![]);
    for set in sets {
        let id = set["id"].as_str().unwrap_or("");
        if id.is_empty() || id.len()>64 || !id.chars().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()||c=='-') || set_ids.contains(&id) { return Err("项目集 ID 不合法或重复".into()); }
        set_ids.push(id);
        let label = set["label"].as_str().unwrap_or("").trim();
        if label.is_empty() || label.len()>200 || set_labels.contains(&label.to_owned()) { return Err("项目集名称不能为空、过长或重复".into()); }
        set_labels.push(label.to_owned());
        for key in ["pools","buttons"] {
            let Some(list) = set[key].as_array() else { return Err(format!("项目集的 {key} 必须是数组")); };
            if list.len()>200 || !list.iter().all(|v| v.as_str().is_some_and(|s| s.len()<=80)) { return Err(format!("项目集的 {key} 含非法项")); }
        }
        let Some(rules) = set["rules"].as_array() else { return Err("项目集的 rules 必须是数组".into()); };
        if rules.len()>50 { return Err("单个项目集最多 50 条规则".into()); }
        for rule in rules {
            let field = rule["field"].as_str().unwrap_or("");
            if !["svnUrl","branch","name","tags","path","root","poolRoot","origin","vcs","gitHost","gitOwner","gitRepo","gitUrl"].contains(&field) { return Err(format!("规则字段不合法：{field}")); }
            let op = rule["op"].as_str().unwrap_or("");
            if !["contains","equals","startsWith","endsWith","notContains"].contains(&op) { return Err(format!("规则匹配方式不合法：{op}")); }
            if !rule["value"].is_string() { return Err("规则的比较值必须是字符串".into()); }
        }
        if let Some(sub_repos) = set.get("subRepos").filter(|v| !v.is_null()) {
            let Some(list) = sub_repos.as_array() else { return Err("项目集的 subRepos 必须是数组".into()); };
            if list.len() > 16 { return Err("单个项目集最多配置 16 个子仓库探针".into()); }
            for item in list {
                let slabel = item["label"].as_str().unwrap_or("").trim();
                let spath = item["path"].as_str().unwrap_or("").trim().replace('\\', "/");
                if slabel.is_empty() || slabel.chars().count() > 40 {
                    return Err("子仓库探针的名称须为 1~40 个字符".into());
                }
                if spath.is_empty() || spath.len() > 260 || spath.starts_with('/') || drive_prefix(&spath)
                    || spath.split('/').any(|seg| seg == "..") || spath.chars().any(char::is_control)
                {
                    return Err(format!("子仓库探针「{slabel}」的路径须为相对子路径且不可越界：{spath}"));
                }
                let svcs = item["vcs"].as_str().unwrap_or("auto").trim();
                if !matches!(svcs, "" | "auto" | "git" | "svn") {
                    return Err(format!("子仓库探针「{slabel}」的 vcs 仅支持 auto / git / svn"));
                }
            }
        }
    }
    crate::scheduler::validate(value)?;
    Ok(())
}
/// 项目集规则是否命中工程。字段取自卡片与 inspection；多个规则按“全部满足”处理。
fn rule_hits(rule: &Value, project: &Value) -> bool {
    let field = rule["field"].as_str().unwrap_or("");
    let op = rule["op"].as_str().unwrap_or("");
    let is_path = matches!(field, "path" | "root" | "poolRoot");
    let mut needle = rule["value"].as_str().unwrap_or("").to_lowercase();
    let inferred_vcs = || -> String {
        if let Some(v) = project["inspection"]["vcs"].as_str().filter(|s| !s.is_empty()) {
            return v.to_owned();
        }
        match project["origin"].as_str().unwrap_or("") {
            "git" => "git".into(),
            "local" | "pool" | "copy" => "svn".into(),
            _ => {
                if !project["inspection"]["gitUrl"].as_str().unwrap_or("").is_empty() { "git".into() }
                else if !project["inspection"]["svnUrl"].as_str().unwrap_or("").is_empty() { "svn".into() }
                else { String::new() }
            }
        }
    };
    if field == "origin" {
        let raw_origin = project["origin"].as_str().unwrap_or("").to_lowercase();
        let vcs = inferred_vcs().to_lowercase();
        // 直连卡 origin="direct" 同时兼容历史规则里写的 origin=local（SVN）和 origin=git（Git）。
        let mut aliases = vec![raw_origin.clone()];
        if raw_origin == "direct" {
            if vcs == "git" { aliases.push("git".into()); }
            else if vcs == "svn" { aliases.push("local".into()); }
        } else if raw_origin == "local" || raw_origin == "git" {
            aliases.push("direct".into());
        }
        return match op {
            "notContains" => needle.is_empty() || aliases.iter().all(|a| !a.contains(&needle)),
            "equals" => aliases.iter().any(|a| a == &needle),
            "contains" => aliases.iter().any(|a| a.contains(&needle)),
            "startsWith" => aliases.iter().any(|a| a.starts_with(&needle)),
            "endsWith" => aliases.iter().any(|a| a.ends_with(&needle)),
            _ => false,
        };
    }
    let mut hay = match field {
        "svnUrl" => project["inspection"]["svnUrl"].as_str().unwrap_or("").to_owned(),
        "gitHost" => project["inspection"]["gitHost"].as_str().unwrap_or("").to_owned(),
        "gitOwner" => project["inspection"]["gitOwner"].as_str().unwrap_or("").to_owned(),
        "gitRepo" => project["inspection"]["gitRepo"].as_str().unwrap_or("").to_owned(),
        "gitUrl" => project["inspection"]["gitUrl"].as_str().unwrap_or("").to_owned(),
        "vcs" => inferred_vcs(),
        "branch" => project["branch"].as_str().unwrap_or("").to_owned(),
        "name" => project["name"].as_str().unwrap_or("").to_owned(),
        "tags" => project["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")).unwrap_or_default(),
        "path" => project["inspection"]["path"].as_str().unwrap_or("").to_owned(),
        "root" => project["root"].as_str().unwrap_or("").to_owned(),
        "poolRoot" => project["poolRoot"].as_str().unwrap_or("").to_owned(),
        _ => String::new(),
    }.to_lowercase();
    if is_path {
        hay = hay.replace('\\', "/");
        needle = needle.replace('\\', "/");
        if op == "equals" {
            if hay.len() > 3 { hay = hay.trim_end_matches('/').to_owned(); }
            if needle.len() > 3 { needle = needle.trim_end_matches('/').to_owned(); }
        }
    }
    match op {
        "contains" => hay.contains(&needle),
        "equals" => hay == needle,
        "startsWith" => hay.starts_with(&needle),
        "endsWith" => hay.ends_with(&needle),
        "notContains" => needle.is_empty() || !hay.contains(&needle),
        _ => false,
    }
}

/// 工程是否属于某个项目集：勾选所属工程池，或规则全部命中，二者取或。
pub(crate) fn set_matches(set: &Value, project: &Value) -> bool {
    let pool_id = project["poolId"].as_str().unwrap_or("");
    let by_pool = !pool_id.is_empty() && set["pools"].as_array().is_some_and(|a| a.iter().any(|v| v.as_str() == Some(pool_id)));
    let by_rules = set["rules"].as_array().is_some_and(|rules| !rules.is_empty() && rules.iter().all(|r| rule_hits(r, project)));
    by_pool || by_rules
}

/// 返回工程所属项目集 ID，以及最终按钮：所属集合的 buttons 取并集；不属于任何集合时回退到卡片自身的 buttons。
pub(crate) fn project_set_view(settings: &Value, project: &Value) -> (Vec<String>, Vec<Value>) {
    let Some(sets) = settings["sets"].as_array() else { return (vec![], project["buttons"].as_array().cloned().unwrap_or_default()) };
    let mut ids = vec![];
    let mut buttons: Vec<Value> = vec![];
    for set in sets {
        if !set_matches(set, project) { continue; }
        ids.push(set["id"].as_str().unwrap_or("").to_owned());
        for b in set["buttons"].as_array().into_iter().flatten() {
            if !buttons.contains(b) { buttons.push(b.clone()); }
        }
    }
    if ids.is_empty() { (ids, project["buttons"].as_array().cloned().unwrap_or_default()) }
    else { (ids, buttons) }
}

/// 单个工具的工程绑定模式：显式配置优先，未配置时按 command/params/cwd 是否引用工程级变量自动推断。
pub fn effective_project_target(app: &Value) -> &'static str {
    match app["projectTarget"].as_str().unwrap_or("").trim() {
        "none" => "none",
        "optional" => "optional",
        "required" => "required",
        _ => {
            let uses_project = ["command", "params", "cwd"].iter().any(|k| {
                let s = app[*k].as_str().unwrap_or("");
                s.contains("{projectRoot}") || s.contains("{physicalPath}") || s.contains("{branch}")
                    || s.contains("{pool.") || s.contains("{slot.")
            });
            if uses_project { "required" } else { "none" }
        }
    }
}

/// 考虑工具链聚合的工程绑定模式：工具链未显式覆盖时由所有展平原子步骤聚合推导。
pub fn effective_project_target_in(settings: &Value, app: &Value) -> &'static str {
    match app["projectTarget"].as_str().unwrap_or("").trim() {
        "none" => "none",
        "optional" => "optional",
        "required" => "required",
        _ => {
            if crate::chains::is_chain(app) {
                if let Some(id) = app["id"].as_str() {
                    return crate::chains::aggregate_tool(settings, id).project_target;
                }
            }
            effective_project_target(app)
        }
    }
}

/// 工具的运行模式：工具链一律走 captured 流水线；原子工具支持 detach / captured / terminal。
pub fn effective_run_mode(app: &Value) -> &'static str {
    if crate::chains::is_chain(app) { return "captured"; }
    match app["runMode"].as_str().unwrap_or("").trim() {
        "detach" => "detach",
        "captured" => "captured",
        "terminal" => "terminal",
        _ => if app["console"] == true { "captured" } else { "detach" },
    }
}

/// 应用是否挂接到工程：按项目集并集后的有效按钮判断（无项目集时即工程自身按钮）；参数提供器不允许作为常规卡片工具直接打开。
/// open / preview 据此拒绝卡片与快速启动里没有的工具，让项目集挂接成为硬约束而不只是 UI 展示。
fn app_available(settings: &Value, project: &Value, app_id: &str) -> bool {
    if settings["apps"].as_array().is_some_and(|apps| apps.iter().any(|a| a["id"] == app_id && crate::chains::is_provider(a))) {
        return false;
    }
    let (_, buttons) = project_set_view(settings, project);
    buttons.iter().any(|b| b.as_str() == Some(app_id))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn normalize_param_history(mut value: Value) -> Value {
    if !value.is_object() { return json!({"values":{},"lastRun":{},"lastRunByProject":{}}); }
    if !value["values"].is_object() { value["values"] = json!({}); }
    if !value["lastRun"].is_object() { value["lastRun"] = json!({}); }
    if !value["lastRunByProject"].is_object() { value["lastRunByProject"] = json!({}); }
    value
}

/// 记录一次工具参数使用：更新 lastRun[toolId]、按工程隔离的 lastRunByProject[projectId][toolId]，并将每个非空参数值按最后使用时间倒序置顶（每项最多保留 20 条）。
fn record_param_history(
    history: &mut Value,
    tool_id: &str,
    project_id: Option<&str>,
    values: &serde_json::Map<String, Value>,
    at_ms: u64,
) -> bool {
    if tool_id.is_empty() || values.is_empty() { return false; }
    *history = normalize_param_history(history.clone());
    let mut changed = false;
    {
        let last_run = history["lastRun"].as_object_mut().unwrap();
        let entry = last_run.entry(tool_id.to_owned()).or_insert_with(|| json!({}));
        if !entry.is_object() { *entry = json!({}); }
        let last_map = entry.as_object_mut().unwrap();
        for (name, raw) in values {
            if let Some(text) = raw.as_str() {
                last_map.insert(name.clone(), json!(text));
                changed = true;
            }
        }
    }
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        let by_proj = history["lastRunByProject"].as_object_mut().unwrap();
        let proj_entry = by_proj.entry(pid.to_owned()).or_insert_with(|| json!({}));
        if !proj_entry.is_object() { *proj_entry = json!({}); }
        let tool_entry = proj_entry.as_object_mut().unwrap()
            .entry(tool_id.to_owned()).or_insert_with(|| json!({}));
        if !tool_entry.is_object() { *tool_entry = json!({}); }
        let last_map = tool_entry.as_object_mut().unwrap();
        for (name, raw) in values {
            if let Some(text) = raw.as_str() {
                last_map.insert(name.clone(), json!(text));
                changed = true;
            }
        }
    }
    {
        let vals_root = history["values"].as_object_mut().unwrap();
        let tool_entry = vals_root.entry(tool_id.to_owned()).or_insert_with(|| json!({}));
        if !tool_entry.is_object() { *tool_entry = json!({}); }
        let tool_map = tool_entry.as_object_mut().unwrap();
        for (name, raw) in values {
            let Some(text) = raw.as_str() else { continue };
            if text.is_empty() { continue; }
            let list_val = tool_map.entry(name.clone()).or_insert_with(|| json!([]));
            if !list_val.is_array() { *list_val = json!([]); }
            let list = list_val.as_array_mut().unwrap();
            list.retain(|item| item["value"].as_str() != Some(text));
            list.insert(0, json!({"value": text, "usedAt": at_ms}));
            list.sort_by(|a, b| b["usedAt"].as_u64().unwrap_or(0).cmp(&a["usedAt"].as_u64().unwrap_or(0)));
            list.truncate(20);
        }
    }
    changed
}

fn project_input(settings: &Value, existing_projects: &[Value], body: &Value) -> Result<Value, String> {
    let pool_id = body["poolId"].as_str().ok_or("缺少 poolId")?;
    let pool = settings["pools"].as_array().ok_or("工程池未配置")?.iter().find(|p| p["id"] == pool_id).ok_or("工程池未配置")?;
    let branch = body["branch"].as_str().ok_or("缺少分支")?.trim();
    if !valid_branch(branch) { return Err("分支名称不合法".into()); }
    let root = normalize_root(pool["root"].as_str().ok_or("缺少池路径")?);
    let custom = body["name"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let name = custom.unwrap_or(branch);
    if name.chars().count() > 200 || name.chars().any(char::is_control) { return Err("显示名称不合法或过长".into()); }
    let note = body["note"].as_str().unwrap_or("");
    if note.chars().count() > 2000 { return Err("卡片备注须不超过 2000 字".into()); }

    let p_root_key = root_key(&root);
    let has_same_branch = existing_projects.iter().any(|p| is_pooled(p)
        && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root_key
        && p["branch"].as_str().unwrap_or("") == branch);
    let has_revision = match body.get("revision") {
        None | Some(Value::Null) => false,
        Some(Value::Number(n)) => n.as_u64().is_some_and(|v| v > 0),
        Some(Value::String(s)) => s.trim().parse::<u64>().ok().is_some_and(|v| v > 0),
        _ => false,
    };
    let pinned_slot = body.get("pinnedSlot").and_then(Value::as_bool).unwrap_or(has_same_branch || has_revision);
    let need_copy_id = has_same_branch || has_revision || body["independent"] == true;
    let copy_id = if need_copy_id { Some(new_copy_id()) } else { None };
    let custom_name = custom.is_some() && custom != Some(branch);
    let explicit_link = body["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let link_name = if let Some(ln) = explicit_link {
        if !valid_link_name(ln) { return Err(LINK_NAME_ERR.into()); }
        Some(ln.to_owned())
    } else if custom_name && valid_link_name(name) {
        Some(name.to_owned())
    } else if copy_id.is_some() {
        return Err("同分支多开或指定版本需要填写独立的 ASCII 入口目录名（如 trunk-verify）".into());
    } else {
        None
    };
    let claimable = match body.get("claimable") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err("claimable 须为布尔值".into()),
    };
    let mut card = json!({
        "id": new_card_id(),
        "poolId": pool_id,
        "poolRoot": root,
        "branch": branch,
        "origin": "pool",
        "pinnedSlot": pinned_slot,
        "claimable": claimable,
        "claim": Value::Null,
        "issue": null,
        "name": name,
        "customName": custom_name,
        "note": note,
        "meta": {},
        "tags": [],
        "buttons": json!(buttons_for_settings(settings)),
        "pinned": false
    });
    if let Some(cid) = copy_id {
        card["copyId"] = json!(cid);
    }
    if let Some(ln) = link_name {
        card["linkName"] = json!(ln);
    }
    Ok(card)
}

fn validate_card_patch_fields(body: &Value) -> Result<(), String> {
    if let Some(value) = body.get("name") {
        let valid = value.as_str().is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 200 && !s.chars().any(char::is_control));
        if !valid { return Err("显示名称不能为空、超长或含控制字符".into()); }
    }
    if let Some(value) = body.get("pinned") {
        if !value.is_boolean() { return Err("pinned 须为布尔值".into()); }
    }
    if let Some(value) = body.get("claimable") {
        if !value.is_boolean() { return Err("claimable 须为布尔值".into()); }
    }
    if let Some(value) = body.get("tags") {
        let valid = value.as_array().is_some_and(|a| a.len() <= 50 && a.iter().all(|v| v.as_str().is_some_and(|s| s.len() <= 80)));
        if !valid { return Err("tags 须为不超过 50 项的字符串数组".into()); }
    }
    if let Some(value) = body.get("buttons") {
        let valid = value.as_array().is_some_and(|a| a.len() <= 200 && a.iter().all(|v| v.as_str().is_some_and(|s| s.len() <= 80)));
        if !valid { return Err("buttons 须为不超过 200 项的字符串数组".into()); }
    }
    Ok(())
}

/// 卡片增删的唯一入口：POST /api/projects 与 DELETE /api/projects/{id} 都走这里。
/// 校验、去重（按 ID、同池入口链接名、同池共享主槽防撞或同直连目录）、busy 保护、占用记录清理与落盘时机保持一致；只改内存 model，落盘由调用方负责。
fn add_project(m: &mut Model, card: Value) -> Result<Value, String> {
    if m.projects.iter().any(|p| p["id"] == card["id"]) { return Err("已存在同名工程卡片".into()); }
    if is_pooled(&card) {
        let p_root = root_key(card["poolRoot"].as_str().unwrap_or(""));
        let p_branch = card["branch"].as_str().unwrap_or("");
        let p_copy = card_copy_id(&card);
        let p_link = link_name_key(&card);
        if !p_link.is_empty() {
            if let Some(dup) = m.projects.iter().find(|p| is_pooled(p)
                && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
                && link_name_key(p) == p_link)
            {
                let dname = dup["name"].as_str().unwrap_or(p_branch);
                let eln = effective_link_name(&card);
                return Err(format!("该工程池里已经存在入口名「{eln}」的卡片（{dname}），请修改显示名称以区分独立入口"));
            }
        }
        if p_copy.is_empty() && m.projects.iter().any(|p| is_pooled(p)
            && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
            && p["branch"].as_str().unwrap_or("") == p_branch
            && card_copy_id(p).is_empty())
        {
            return Err(format!("该工程池里已经存在分支「{p_branch}」的共享主卡，请为其指定独立名称以作为独立槽位副本添加"));
        }
    } else if is_self_managed(&card) {
        let c_root = root_key(card["root"].as_str().unwrap_or(""));
        if !c_root.is_empty() && m.projects.iter().any(|p| is_self_managed(p) && root_key(p["root"].as_str().unwrap_or("")) == c_root) {
            return Err("这个目录已经添加过".into());
        }
    }
    m.projects.push(card.clone());
    Ok(card)
}

fn remove_project(m: &mut Model, id: &str) -> Result<Value, String> {
    let index = m.projects.iter().position(|p| p["id"] == id).ok_or("工程不存在")?;
    if m.tasks.values().any(|t| t["projectId"] == id && task_active(t)) { return Err("工程有操作正在执行，请等待任务结束后再移除".into()); }
    let removed = m.projects.remove(index);
    // 占用记录只用于显示，随卡片一起移除。
    m.sessions.remove(id);
    Ok(removed)
}
pub(crate) fn copy_name(value: &Value) -> Result<&str, String> {
    value.as_str().filter(|s| !s.is_empty() && s.trim() == *s && s.chars().count() <= 64 && !s.chars().any(char::is_control))
        .ok_or_else(|| "显示名称需要 1 到 64 个字符，不含控制字符和首尾空白".into())
}

pub(crate) fn same_named_copy(p: &Value, target: &Value) -> bool {
    is_pooled(p) && !card_copy_id(p).is_empty()
        && p["name"] == target["name"] && p["branch"] == target["branch"]
        && root_key(p["poolRoot"].as_str().unwrap_or_default()) == root_key(target["poolRoot"].as_str().unwrap_or_default())
}

fn copy_target(settings: &Value, body: &Value, action: &str, source: &str) -> Result<Value, String> {
    let pool_id = body["poolId"].as_str().ok_or("缺少 poolId")?;
    let pool = settings["pools"].as_array().into_iter().flatten().find(|p| p["id"] == pool_id).ok_or("工程池未配置")?;
    let root = normalize_root(pool["root"].as_str().ok_or("缺少池路径")?);
    let branch = if action == "copy-candidates" { "" } else {
        let b = body["branch"].as_str().ok_or("缺少分支")?;
        if b.trim() != b || b.len() > 480 || !b.split('/').all(|p| p != "." && valid_branch(p)) { return Err("分支名称不合法".into()); }
        b
    };
    if action != "copy-create" {
        return Ok(json!({"id":identifier(&root, &format!("{action}\n{branch}")),"poolId":pool_id,
            "poolRoot":root,"branch":branch,"name":pool["label"],"origin":"pool"}));
    }
    let name = copy_name(&body["name"])?;
    let explicit_link = body["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let link_name = if let Some(ln) = explicit_link {
        if !valid_link_name(ln) { return Err(LINK_NAME_ERR.into()); }
        ln.to_owned()
    } else if valid_link_name(name) {
        name.to_owned()
    } else {
        return Err("入口目录名仅支持 ASCII 字母、数字、_、-、.，请通过 linkName 指定独立英文入口名（如 trunk-verify）".into());
    };
    let note = body["note"].as_str().unwrap_or("");
    if note.chars().count() > 2000 { return Err("卡片备注须不超过 2000 字".into()); }
    let pinned_slot = body.get("pinnedSlot").and_then(Value::as_bool).unwrap_or(true);
    let claimable = match body.get("claimable") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err("claimable 须为布尔值".into()),
    };
    let copy_id = new_copy_id();
    let id = new_card_id();
    Ok(json!({
        "id": id,
        "poolId": pool_id,
        "poolRoot": root,
        "branch": branch,
        "origin": "pool",
        "pinnedSlot": pinned_slot,
        "claimable": claimable,
        "claim": Value::Null,
        "copyId": copy_id,
        "linkName": link_name,
        "customName": name != branch,
        "note": note,
        "meta": {},
        "source": source,
        "createdAt": now(),
        "copyPending": true,
        "issue": null,
        "name": name,
        "tags": [],
        "pinned": false,
        "buttons": buttons_for_settings(settings)
    }))
}

/// pool.toml 的 `[storage].roots`（字符串或 `{ path, minFreeGiB }`）。读不到返回空：只用作本地工程的护栏。
fn pool_storage_roots(root: &str) -> Vec<String> {
    let Ok(text) = fs::read_to_string(Path::new(root).join("pool.toml")) else { return vec![] };
    let Ok(table) = text.trim_start_matches('\u{feff}').parse::<toml::Table>() else { return vec![] };
    table.get("storage").and_then(|s| s.get("roots")).and_then(toml::Value::as_array).map(|items| items.iter()
        .filter_map(|item| item.as_str().or_else(|| item.get("path").and_then(toml::Value::as_str)).map(normalize_root)).collect())
        .unwrap_or_default()
}
/// 本地工程不能落在工程池里：池定义目录（含 `work/<入口名>` 入口）和槽位存储都归池管，槽位随时可能被换成别的分支。
/// `roots` 是待登记目录的写法与真实路径；池根与存储目录同样比较写法和真实路径。
fn local_conflict(settings: &Value, roots: &[String], storage: &dyn Fn(&str) -> Vec<String>) -> Option<String> {
    let hit = |base: &str| roots.iter().any(|r| within(r, base) || canonical(base).is_some_and(|real| within(r, &real)));
    for pool in settings["pools"].as_array().into_iter().flatten() {
        let label = pool["label"].as_str().filter(|s| !s.is_empty()).unwrap_or("工程池");
        let pool_root = pool["root"].as_str().unwrap_or("");
        if hit(pool_root) { return Some(format!("这个目录在「{label}」里，归工程池管理；要用池里的分支，请写进 pool.toml 的 projects")); }
        if storage(pool_root).iter().any(|s| hit(s)) { return Some(format!("这个目录是「{label}」的槽位存储，槽位随时可能被换成别的分支，不能当本地工程")); }
    }
    None
}
/// 直连目录工程：用户自己管理的磁盘目录（SVN / Git / 普通目录通用，零项目结构硬编码），不经过工程池。
fn direct_input(settings: &Value, projects: &[Value], body: &Value, storage: &dyn Fn(&str) -> Vec<String>) -> Result<Value, String> {
    let raw = strip_verbatim(body["root"].as_str().unwrap_or(""));
    if raw.is_empty() { return Err("请填写工程目录".into()); }
    if !absolute_root(&raw) { return Err("请填写工程目录的绝对路径，例如 D:/workspace/MyProject".into()); }
    let root = normalize_root(&raw);
    let dir = Path::new(&root);
    if !dir.is_dir() { return Err(format!("目录不存在或不可访问：{root}")); }
    let mut roots = vec![root.clone()];
    if let Some(real) = canonical(&root).filter(|real| root_key(real) != root_key(&root)) { roots.push(real); }
    if let Some(reason) = local_conflict(settings, &roots, storage) { return Err(reason); }
    let same = |p: &Value| {
        let other = p["root"].as_str().unwrap_or("");
        let real = canonical(other);
        roots.iter().any(|r| root_key(r) == root_key(other) || real.as_deref().is_some_and(|x| root_key(r) == root_key(x)))
    };
    if let Some(existing) = projects.iter().find(|p| is_self_managed(p) && same(p)) {
        return Err(format!("这个目录已经添加过（{}）", existing["name"].as_str().unwrap_or(&root)));
    }
    let custom = body["name"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let name = custom.map(str::to_owned)
        .unwrap_or_else(|| root.rsplit('/').find(|s| !s.is_empty()).unwrap_or(&root).to_owned());
    if name.len() > 200 { return Err("显示名称过长".into()); }

    // 建卡瞬间即可零子进程探测 Git 或识别 .svn，避免初始空窗。
    let mut branch = String::new();
    let inspection = if dir.join(".svn").is_dir() {
        json!({"state":"unchecked","reason":"等待读取 SVN 状态","vcs":"svn","path":root,"physicalPath":root})
    } else if let Some(g) = probe_git_dir(dir) {
        branch = if g.branch.is_empty() { g.commit.clone() } else { g.branch.clone() };
        let mut insp = json!({"state":"ready","vcs":"git","path":root,"physicalPath":root,"held":false,"branch":branch});
        if !g.commit.is_empty() { insp["commit"] = json!(g.commit); }
        if !g.git_url.is_empty() { insp["gitUrl"] = json!(g.git_url); }
        if !g.git_host.is_empty() { insp["gitHost"] = json!(g.git_host); }
        if !g.git_owner.is_empty() { insp["gitOwner"] = json!(g.git_owner); }
        if !g.git_repo.is_empty() { insp["gitRepo"] = json!(g.git_repo); }
        insp
    } else {
        json!({"state":"ready","vcs":"plain","path":root,"physicalPath":root,"held":false})
    };
    let claimable = match body.get("claimable") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err("claimable 须为布尔值".into()),
    };
    Ok(json!({"id":new_card_id(),"origin":"direct","root":root,"branch":branch,"name":name,
        "customName":custom.is_some(),"claimable":claimable,"claim":Value::Null,"note":"","meta":{},"issue":null,
        "tags":[],"buttons":json!(buttons_for_settings(settings)),"pinned":false,"inspection":inspection}))
}
/// 从唯一池快照 `pool_views` 实时派生单张工程池卡片的 `inspection`（表现由数据派生，零双写）。
/// `verify_fs == true` 时做微秒级目录/链接完整性检查（线上路径）；单测可用 `false` 纯数据验证派生逻辑。
pub fn derive_pool_inspection_with(project: &Value, pool_views: &PoolViews, dirty_cache: &DirtyCache, verify_fs: bool) -> Value {
    let legacy_copy = project["origin"] == "copy";
    let copy_id = card_copy_id(project);
    let pinned_slot = is_pinned_slot(project);
    if let Some(issue) = project["issue"].as_str().filter(|s| !s.is_empty()) {
        return json!({"state": "blocked", "reason": issue});
    }
    let key = root_key(project["poolRoot"].as_str().unwrap_or(""));
    let Some(view) = pool_views.get(&key) else {
        let reason = if project["copyPending"] == true { "独立槽位尚未就绪" } else { "正在同步工程池状态" };
        return json!({"state": "unchecked", "reason": reason});
    };
    let slots = match view {
        Ok(slots) => slots,
        Err(err) => return json!({"state": "blocked", "reason": err}),
    };
    let branch = project["branch"].as_str().unwrap_or("");
    let matched: Vec<&crate::occupancy::SlotInfo> = slots.iter()
        .filter(|s| s.branch == branch && s.copy == copy_id)
        .collect();
    if matched.len() > 1 {
        return json!({"state": "blocked", "reason": "分支在池中映射不唯一，请先在工程池里处理"});
    }
    let Some(slot) = matched.first().copied() else {
        if project["copyPending"] == true {
            return json!({"state": "unchecked", "reason": "独立槽位尚未就绪"});
        }
        let reason = if pinned_slot { "分支未挂槽，点击任意工具或挂槽时自动分配独占槽位" } else { "分支未挂槽，维护时补齐；也可按需分配" };
        return json!({"state": "unmounted", "reason": reason, "held": false, "vcs": "svn"});
    };
    if legacy_copy {
        let expected_task = format!("filauncher-task:{copy_id}");
        let expected_pin = format!("filauncher-pin:{}", project["id"].as_str().unwrap_or(""));
        if !slot.holds.iter().any(|h| h == &expected_task || h == &expected_pin) {
            return json!({"state": "blocked", "reason": "任务副本无保护，未开放使用"});
        }
    }
    if slot.phase != "ready" || !slot.target.is_empty() {
        let reason = if !slot.target.is_empty() { "切换中" } else if !slot.phase.is_empty() { &slot.phase } else { "未知" };
        return json!({"state": "blocked", "reason": format!("工作副本未就绪：{reason}")});
    }
    let has_link = !slot.link.is_empty();
    if slot.path.is_empty() || (copy_id.is_empty() && !has_link) {
        return json!({"state": "blocked", "reason": "池视图缺少槽位目录或分支入口，请更新池引擎"});
    }
    let (logical_str, physical_str) = if verify_fs {
        let Ok(phys_canon) = fs::canonicalize(&slot.path) else {
            return json!({"state": "blocked", "reason": "槽位目录不存在或不可访问，请刷新对账"});
        };
        if has_link {
            let Ok(link_canon) = fs::canonicalize(&slot.link) else {
                return json!({"state": "blocked", "reason": "稳定入口缺失或损坏，请刷新对账"});
            };
            if link_canon != phys_canon {
                return json!({"state": "blocked", "reason": "稳定入口与池槽位不一致，请刷新对账"});
            }
        }
        if !phys_canon.join(".svn").exists() {
            return json!({"state": "blocked", "reason": "不是可用的 SVN 工作副本"});
        }
        let phys_plain = strip_verbatim(&phys_canon.to_string_lossy());
        let logi_plain = if has_link { strip_verbatim(&slot.link) } else { phys_plain.clone() };
        (logi_plain, phys_plain)
    } else {
        let phys_plain = strip_verbatim(&slot.path);
        let logi_plain = if has_link { strip_verbatim(&slot.link) } else { phys_plain.clone() };
        (logi_plain, phys_plain)
    };
    let mut holds_map = serde_json::Map::new();
    for h in &slot.hold_details {
        let mut item = serde_json::Map::new();
        if !h.at.is_empty() { item.insert("at".into(), json!(h.at)); }
        if !h.path.is_empty() { item.insert("path".into(), json!(h.path)); }
        if !h.label.is_empty() { item.insert("label".into(), json!(h.label)); }
        if let Some(pid) = h.pid { item.insert("pid".into(), json!(pid)); }
        if !h.expires_at.is_empty() { item.insert("expiresAt".into(), json!(h.expires_at)); }
        if !h.mode.is_empty() { item.insert("mode".into(), json!(h.mode)); }
        holds_map.insert(h.id.clone(), Value::Object(item));
    }
    let held = !holds_map.is_empty() || slot.lease.is_some();
    let mut out = serde_json::Map::new();
    out.insert("state".into(), json!("ready"));
    out.insert("vcs".into(), json!("svn"));
    out.insert("branch".into(), json!(branch));
    out.insert("path".into(), json!(logical_str));
    out.insert("physicalPath".into(), json!(physical_str));
    out.insert("held".into(), json!(held));
    out.insert("holds".into(), Value::Object(holds_map));
    out.insert("lease".into(), slot.lease.clone().unwrap_or(Value::Null));
    out.insert("svnUrl".into(), json!(slot.url.trim_end_matches('/')));
    out.insert("slotId".into(), json!(slot.id));
    if !slot.link_name.is_empty() { out.insert("linkName".into(), json!(slot.link_name)); }
    let expected_link = effective_link_name(project);
    let actual_link = if !slot.link_name.is_empty() { slot.link_name.as_str() } else { slot.branch.as_str() };
    let link_under_legacy_branch = has_link && slot.link.replace('\\', "/").to_lowercase().contains("/branch/");
    let drifted = (!expected_link.is_empty()
        && branch_dir_name(&expected_link).to_lowercase() != branch_dir_name(actual_link).to_lowercase())
        || link_under_legacy_branch;
    if drifted {
        out.insert("linkDrift".into(), json!(true));
        if !expected_link.is_empty() {
            out.insert("expectedLinkName".into(), json!(expected_link));
        }
    }
    if let Some(ref v) = slot.vhdx {
        out.insert("vhdx".into(), v.clone());
    }
    if let Some(rev) = slot.revision { out.insert("revision".into(), json!(rev)); }
    if let Some(dirty) = dirty_cache.get(&(key, slot.id.clone(), slot.branch.clone())) {
        out.insert("dirty".into(), match dirty { Some(b) => json!(b), None => Value::Null });
    }
    Value::Object(out)
}

pub fn derive_pool_inspection(project: &Value, pool_views: &PoolViews, dirty_cache: &DirtyCache) -> Value {
    derive_pool_inspection_with(project, pool_views, dirty_cache, true)
}

/// 读取 pool.toml 中的 tags（支持顶层 `tags = [...]` 或 `[pool].tags`）。
fn pool_toml_tags(root: &str) -> Vec<String> {
    if root.trim().is_empty() { return vec![]; }
    let Ok(text) = fs::read_to_string(Path::new(root).join("pool.toml")) else { return vec![] };
    let Ok(table) = text.trim_start_matches('\u{feff}').parse::<toml::Table>() else { return vec![] };
    let raw = table.get("tags")
        .or_else(|| table.get("pool").and_then(|p| p.get("tags")))
        .and_then(toml::Value::as_array);
    raw.map(|items| items.iter()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
        .collect())
        .unwrap_or_default()
}

#[derive(Debug, Clone)]
pub(crate) struct PoolAutoExpandLimits {
    pub max_slots: Option<usize>,
    pub max_per_branch: Option<usize>,
    pub default_keep: usize,
    pub keep_by_branch: BTreeMap<String, usize>,
    pub min_base_free_gib: u64,
}

impl Default for PoolAutoExpandLimits {
    fn default() -> Self {
        Self {
            max_slots: None,
            max_per_branch: None,
            default_keep: 1,
            keep_by_branch: BTreeMap::new(),
            min_base_free_gib: 100,
        }
    }
}

impl PoolAutoExpandLimits {
    pub fn keep_for_branch(&self, branch: &str) -> usize {
        self.keep_by_branch.get(branch).copied().unwrap_or(self.default_keep)
    }
}

/// 读取 `<root>/pool.toml` 的硬上限与 `[autoExpand]` 缩容水位配置；文件缺失或字段未填时使用安全缺省值。
pub(crate) fn pool_toml_limits(root: &str) -> PoolAutoExpandLimits {
    let mut out = PoolAutoExpandLimits::default();
    if root.trim().is_empty() {
        return out;
    }
    let Ok(text) = fs::read_to_string(Path::new(root).join("pool.toml")) else {
        return out;
    };
    let Ok(table) = text.trim_start_matches('\u{feff}').parse::<toml::Table>() else {
        return out;
    };
    if let Some(n) = table.get("maxSlots").and_then(toml::Value::as_integer) {
        if (1..=99).contains(&n) {
            out.max_slots = Some(n as usize);
        }
    }
    if let Some(ae) = table.get("autoExpand").and_then(toml::Value::as_table) {
        if let Some(n) = ae.get("maxPerBranch").and_then(toml::Value::as_integer) {
            if (1..=99).contains(&n) {
                out.max_per_branch = Some(n as usize);
            }
        }
        if let Some(n) = ae.get("defaultKeep").and_then(toml::Value::as_integer) {
            if (0..=99).contains(&n) {
                out.default_keep = n as usize;
            }
        }
        if let Some(kb) = ae.get("keepByBranch").and_then(toml::Value::as_table) {
            for (branch, val) in kb {
                if let Some(n) = val.as_integer() {
                    if (0..=99).contains(&n) {
                        out.keep_by_branch.insert(branch.clone(), n as usize);
                    }
                }
            }
        }
        if let Some(n) = ae.get("minBaseFreeGiB").and_then(toml::Value::as_integer) {
            if (0..=10000).contains(&n) {
                out.min_base_free_gib = n as u64;
            }
        }
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolLifecycleConfig {
    pub cache_policy: String,
    pub before_use: Vec<String>,
    pub after_use: Vec<String>,
    pub notes: Vec<String>,
}

impl Default for PoolLifecycleConfig {
    fn default() -> Self {
        Self {
            cache_policy: "preserve".to_owned(),
            before_use: Vec::new(),
            after_use: Vec::new(),
            notes: Vec::new(),
        }
    }
}

fn toml_string_list(val: Option<&toml::Value>) -> Vec<String> {
    match val {
        Some(toml::Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() { Vec::new() } else { vec![trimmed.to_owned()] }
        }
        Some(toml::Value::Array(arr)) => arr
            .iter()
            .filter_map(toml::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

/// 读取 `<root>/pool.toml` 中可选的 `[lifecycle]` 配置，允许工程池按自身规范补充/覆盖生命周期说明。
pub fn read_pool_lifecycle_config(pool_root: &str) -> PoolLifecycleConfig {
    let mut out = PoolLifecycleConfig::default();
    if pool_root.trim().is_empty() {
        return out;
    }
    let Ok(text) = fs::read_to_string(Path::new(pool_root).join("pool.toml")) else {
        return out;
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(doc) = text.parse::<toml::Value>() else {
        return out;
    };
    if let Some(lc) = doc.get("lifecycle").and_then(toml::Value::as_table) {
        if let Some(raw_policy) = lc.get("cachePolicy").and_then(toml::Value::as_str) {
            let norm = raw_policy.trim().to_ascii_lowercase();
            if matches!(norm.as_str(), "preserve" | "reset-on-release") {
                out.cache_policy = norm;
            }
        }
        out.before_use = toml_string_list(lc.get("beforeUse"));
        out.after_use = toml_string_list(lc.get("afterUse"));
        out.notes = toml_string_list(lc.get("notes"));
    }
    out
}

/// 生成纯通用的工作区生命周期自描述（当前状态 + 使用前注意事项 + 用后收尾/缓存策略）。
fn build_workspace_lifecycle(card: &Value, active_hold_id: Option<&str>) -> Value {
    let pooled = is_pooled(card);
    let pinned = is_pinned_slot(card);
    let slot_mode = if !pooled {
        "direct"
    } else if pinned {
        "pinned-pool"
    } else {
        "shared-pool"
    };
    let pool_cfg = if pooled {
        read_pool_lifecycle_config(card["poolRoot"].as_str().unwrap_or(""))
    } else {
        PoolLifecycleConfig::default()
    };
    let cache_policy = if !pooled {
        "user-managed"
    } else {
        pool_cfg.cache_policy.as_str()
    };
    let state = card["inspection"]["state"].as_str().unwrap_or("unchecked");
    let branch = card["branch"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| card["inspection"]["branch"].as_str())
        .unwrap_or("");
    let revision = card["inspection"].get("revision").and_then(Value::as_u64);
    let dirty = card["inspection"].get("dirty").and_then(Value::as_bool);
    let slot_id = card["inspection"]["slotId"].as_str().unwrap_or("");
    let link_name = card_workspace_link_name(card);
    let project_id = card["id"].as_str().unwrap_or("");
    let is_vhdx = card["inspection"].get("vhdx").is_some_and(Value::is_object);
    let agent_holds = active_agent_holds(card);

    let effective_hold_id = active_hold_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| agent_holds.first().and_then(|v| v["holdId"].as_str()));

    let unhold_hint = effective_hold_id.map(|hid| {
        let holder = hid.strip_prefix("filauncher-agent:").unwrap_or(hid);
        if !link_name.is_empty() {
            format!("launcher-ctl unhold --link {link_name} --holder {holder}")
        } else {
            format!("launcher-ctl unhold --id {project_id} --holder {holder}")
        }
    });

    let mode_label = match slot_mode {
        "direct" => "直连目录".to_owned(),
        "pinned-pool" => {
            if slot_id.is_empty() { "固定独占槽位".to_owned() } else { format!("固定独占槽位 {slot_id}") }
        }
        _ => {
            if slot_id.is_empty() { "共享池槽位".to_owned() } else { format!("共享池槽位 {slot_id}") }
        }
    };
    let mut details: Vec<String> = Vec::new();
    if is_vhdx {
        details.push("VHDX 差分盘".to_owned());
    }
    if !branch.is_empty() {
        details.push(format!("分支 {branch}"));
    }
    if let Some(rev) = revision {
        details.push(format!("r{rev}"));
    }
    match dirty {
        Some(true) => details.push("dirty".to_owned()),
        Some(false) => details.push("clean".to_owned()),
        None => {}
    }
    if effective_hold_id.is_some() {
        details.push("已加 Agent 锁".to_owned());
    }
    let state_summary = if details.is_empty() {
        mode_label
    } else {
        format!("{mode_label}（{}）", details.join(" · "))
    };

    let mut before_use: Vec<String> = Vec::new();
    if state == "unmounted" {
        before_use.push("当前工程尚未挂槽（unmounted），执行前请先 prepare 挂槽。".to_owned());
    }
    if dirty == Some(true) {
        before_use.push("当前工作副本存在未提交改动（dirty=true），请先核实改动归属，切勿盲目覆盖或清理。".to_owned());
    }
    if slot_mode == "shared-pool" {
        before_use.push("这是共享复用槽位，可能保留了前序任务的构建/工具缓存或版本偏移；执行前请按需同步版本或清理工作区，并优先查看 workspace.tools 中已配置的工具。".to_owned());
    }
    before_use.extend(pool_cfg.before_use);

    let mut after_use: Vec<String> = Vec::new();
    if effective_hold_id.is_some() {
        if let Some(ref hint) = unhold_hint {
            after_use.push(format!("任务结束后（无论成败）必须释放 Agent 保护锁：{hint}"));
        } else {
            after_use.push("任务结束后（无论成败）必须使用同一 holder 调用 unhold 释放 Agent 保护锁。".to_owned());
        }
    }
    if pooled {
        if cache_policy == "preserve" {
            if is_vhdx {
                after_use.push("默认保留当前槽位工作副本与构建/工具缓存供后续按相近版本复用，切勿默认执行 vhdx reset 或清空缓存（仅在槽位损坏、空间异常或用户明确要求时重置）。".to_owned());
            } else {
                after_use.push("默认保留当前槽位工作副本与构建/工具缓存供后续按相近版本复用，切勿随意清空缓存目录。".to_owned());
            }
        } else {
            after_use.push("该工程池配置了用后重置策略（reset-on-release），任务完成并拷出产物后请按池规范清理或重置槽位。".to_owned());
        }
    }
    match slot_mode {
        "shared-pool" => {
            after_use.push("共享池槽位后续可能被其他任务切换分支或更新，需要留存的产物/日志请及时拷出到调用方目录。".to_owned());
        }
        "pinned-pool" => {
            after_use.push("这是固定独占槽位（pinnedSlot=true），不会自动收工或被池抢槽，请勿擅自解除固定独占锁。".to_owned());
        }
        _ => {
            after_use.push("这是用户自管直连目录（origin=direct），FiLauncher 不管理其槽位生命周期，使用后保持目录状态可控即可。".to_owned());
        }
    }
    after_use.extend(pool_cfg.after_use);

    json!({
        "slotMode": slot_mode,
        "cachePolicy": cache_policy,
        "isVhdx": is_vhdx,
        "stateSummary": state_summary,
        "beforeUse": before_use,
        "afterUse": after_use,
        "unholdHint": unhold_hint,
        "poolNotes": pool_cfg.notes,
    })
}

/// 推断工作副本类型标签（纯通用：仅依据 `pool.toml` tags 与池/卡名称提示，不做特定项目目录探测）。
fn infer_workcopy_type(card: &Value, pool_tags: &[String]) -> &'static str {
    let lower_tags: Vec<String> = pool_tags.iter().map(|t| t.to_lowercase()).collect();
    if lower_tags.iter().any(|t| matches!(t.as_str(), "lite" | "tiny" | "精简") || t.contains("lite") || t.contains("tiny")) {
        return "tiny";
    }
    if lower_tags.iter().any(|t| matches!(t.as_str(), "full" | "全量") || t.contains("full")) {
        return "full";
    }
    let hint = format!(
        "{} {} {}",
        card["poolRoot"].as_str().unwrap_or(""),
        card["poolId"].as_str().unwrap_or(""),
        card["name"].as_str().unwrap_or("")
    ).to_lowercase();
    if hint.contains("lite") || hint.contains("tiny") || hint.contains("精简") {
        return "tiny";
    }
    if hint.contains("full") || hint.contains("全量") {
        return "full";
    }
    ""
}

/// 生成带实时 `inspection`、`poolTags`、`workcopyType`、根 VCS 与项目集声明式 `subRepos` 的工程卡片视图。
pub fn hydrate_project_with(m: &Model, project: &Value, verify_fs: bool) -> Value {
    let mut card = project.clone();
    if is_pooled(&card) {
        card["inspection"] = if verify_fs {
            derive_pool_inspection(&card, &m.pool_views, &m.dirty_cache)
        } else {
            derive_pool_inspection_with(&card, &m.pool_views, &m.dirty_cache, false)
        };
    } else {
        if !card["inspection"].is_object() {
            card["inspection"] = json!({"state": "unchecked", "reason": "尚未检查"});
        }
        let root_str = card["root"].as_str().unwrap_or("").to_owned();
        if !root_str.is_empty() {
            let dir = Path::new(&root_str);
            if dir.is_dir() {
                // 直连目录若存在 .git 且非 .svn，零子进程实时刷新 Git 分支/commit/remote；
                // 若存在 .svn，补齐 vcs="svn"；若两者皆无则标为 plain。
                let has_svn = dir.join(".svn").is_dir();
                if !has_svn {
                    if let Some(g) = probe_git_dir(dir) {
                        let branch = if g.branch.is_empty() { g.commit.clone() } else { g.branch.clone() };
                        if card["inspection"].is_object() {
                            card["inspection"]["state"] = json!("ready");
                            card["inspection"]["vcs"] = json!("git");
                            card["inspection"]["path"] = json!(root_str);
                            card["inspection"]["physicalPath"] = json!(root_str);
                            card["inspection"]["held"] = json!(false);
                            card["inspection"]["branch"] = json!(branch);
                            if !g.commit.is_empty() { card["inspection"]["commit"] = json!(g.commit); }
                            if !g.git_url.is_empty() { card["inspection"]["gitUrl"] = json!(g.git_url); }
                            if !g.git_host.is_empty() { card["inspection"]["gitHost"] = json!(g.git_host); }
                            if !g.git_owner.is_empty() { card["inspection"]["gitOwner"] = json!(g.git_owner); }
                            if !g.git_repo.is_empty() { card["inspection"]["gitRepo"] = json!(g.git_repo); }
                        }
                        if !branch.is_empty() { card["branch"] = json!(branch); }
                    } else if card["inspection"]["vcs"].as_str().unwrap_or("").is_empty() {
                        card["inspection"]["vcs"] = json!("plain");
                        if card["inspection"]["state"].as_str() == Some("unchecked") {
                            card["inspection"]["state"] = json!("ready");
                            card["inspection"]["path"] = json!(root_str);
                            card["inspection"]["physicalPath"] = json!(root_str);
                            card["inspection"]["held"] = json!(false);
                        }
                    }
                } else if card["inspection"]["vcs"].as_str().unwrap_or("").is_empty() {
                    card["inspection"]["vcs"] = json!("svn");
                }
            }
        }
    }

    // 项目集声明式子仓库探针（完全通用）：
    // 对属于配置了 subRepos 的项目集的卡片，只要存在有效物理目录，立即实时探测子仓状态。
    let sub_specs = set_sub_repos_for(&m.settings, &card);
    if !sub_specs.is_empty() {
        let phys = card["inspection"]["physicalPath"].as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| card["inspection"]["path"].as_str().filter(|s| !s.is_empty()))
            .or_else(|| if is_self_managed(&card) { card["root"].as_str().filter(|s| !s.is_empty()) } else { None })
            .unwrap_or("");
        if !phys.is_empty() && Path::new(phys).is_dir() {
            let prev = card["inspection"]["subRepos"].as_array().cloned();
            let probed = probe_sub_repos(Path::new(phys), &sub_specs, prev.as_ref());
            if card["inspection"].is_object() {
                card["inspection"]["subRepos"] = json!(probed);
            }
        }
    }

    let pool_tags = if is_pooled(&card) {
        pool_toml_tags(card["poolRoot"].as_str().unwrap_or(""))
    } else {
        vec![]
    };
    card["poolTags"] = json!(pool_tags);
    let root_vcs = card["inspection"]["vcs"].as_str().unwrap_or("");
    card["workcopyType"] = if card["origin"].as_str() == Some("git") || root_vcs == "git" || root_vcs == "plain" {
        json!("")
    } else {
        json!(infer_workcopy_type(&card, &pool_tags))
    };
    if !card["note"].is_string() { card["note"] = json!(""); }
    if !card["meta"].is_object() { card["meta"] = json!({}); }
    card["claimable"] = json!(card["claimable"] == true);
    card["claim"] = normalize_claim_value(card.get("claim"));
    card
}

pub fn hydrate_project(m: &Model, project: &Value) -> Value {
    hydrate_project_with(m, project, true)
}

pub const AGENT_HOLD_PREFIX: &str = "filauncher-agent:";
const AGENT_PATH_NOTE: &str = "构建或对路径做严格比对的进程建议直接使用 physicalPath（规避 junction 别名差异）；报告与人类可读引用可用 workPath";

pub fn valid_agent_holder(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 120
        && raw.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn with_error_code(code: &str, err: String) -> String {
    if err.starts_with('[') {
        let (parsed, _) = crate::http::parse_error(&err);
        if parsed != "request_rejected" && parsed != "inspection_busy" {
            return err;
        }
    }
    format!("[{code}] {err}")
}

pub fn is_agent_exposed(app: &Value) -> bool {
    app["exposeToAgent"] == true && !crate::chains::is_provider(app) && app["internal"] != true
}

fn check_external_tool_allowed(source: &str, body: &Value, profile: &Value, label: &str) -> Result<(), String> {
    if source != "api" {
        return Ok(());
    }
    if body["caller"].as_str() == Some("agent") {
        if !is_agent_exposed(profile) {
            return Err(format!("[TOOL_NOT_EXPOSED] 「{label}」未对外部/Agent 开放，请在设置 → 工具中勾选「允许外部 / Agent 调用」"));
        }
    } else if profile["exposeToAgent"] == false {
        return Err(format!("[TOOL_NOT_EXPOSED] 「{label}」未对外部/Agent 开放，请在设置 → 工具中勾选「允许外部 / Agent 调用」"));
    }
    Ok(())
}

fn parse_agent_ttl(raw: Option<&Value>) -> Result<String, String> {
    let text = match raw {
        None | Some(Value::Null) => return Ok("30m".into()),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { return Ok("30m".into()); }
            t.to_owned()
        }
        _ => return Err("[INVALID_PARAMS] ttl 须为字符串（示例：30m、2h）".into()),
    };
    if text.len() < 2 {
        return Err("[INVALID_PARAMS] ttl 格式不合法（仅支持分钟 m 或小时 h，例如 30m、2h，最长 8h）".into());
    }
    let (num_str, unit) = text.split_at(text.len() - 1);
    if !matches!(unit, "m" | "h") || !num_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err("[INVALID_PARAMS] ttl 格式不合法（仅支持分钟 m 或小时 h，例如 30m、2h，最长 8h）".into());
    }
    let num: u64 = num_str.parse().map_err(|_| "[INVALID_PARAMS] ttl 数值不合法")?;
    let minutes = if unit == "h" { num.saturating_mul(60) } else { num };
    if !(1..=480).contains(&minutes) {
        return Err("[INVALID_PARAMS] ttl 须在 1 分钟到 8 小时（480m）之间".into());
    }
    Ok(text)
}

fn parse_agent_mode(raw: Option<&Value>) -> Result<String, String> {
    match raw {
        None | Some(Value::Null) => Ok("exclusive".into()),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { return Ok("exclusive".into()); }
            if t == "exclusive" || t == "attach" {
                Ok(t.to_owned())
            } else {
                Err("[INVALID_PARAMS] mode 仅支持 exclusive 或 attach".into())
            }
        }
        _ => Err("[INVALID_PARAMS] mode 须为字符串（exclusive 或 attach）".into()),
    }
}

fn parse_agent_hold_params(body: &Value) -> Result<(String, Option<u32>, String, String, String), String> {
    let holder = body["holder"].as_str().unwrap_or("");
    if !valid_agent_holder(holder) {
        return Err("[INVALID_PARAMS] holder 不合法（仅支持 1-120 位 ASCII 字母、数字及 ._:-）".into());
    }
    let owner_pid = match body.get("ownerPid") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_u64()
                .filter(|&n| n > 0 && n <= u32::MAX as u64)
                .ok_or_else(|| "[INVALID_PARAMS] ownerPid 必须为正整数".to_owned())?;
            Some(n as u32)
        }
    };
    let ttl = parse_agent_ttl(body.get("ttl"))?;
    let mode = parse_agent_mode(body.get("mode"))?;
    let label = match body.get("label") {
        None | Some(Value::Null) => format!("Agent {holder}"),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control) {
                return Err("[INVALID_PARAMS] label 须为不超过 200 字符且不含控制字符的文本".into());
            }
            if trimmed.is_empty() { format!("Agent {holder}") } else { trimmed.to_owned() }
        }
        _ => return Err("[INVALID_PARAMS] label 须为字符串".into()),
    };
    Ok((format!("{AGENT_HOLD_PREFIX}{holder}"), owner_pid, ttl, mode, label))
}

fn parse_agent_unhold_params(body: &Value) -> Result<String, String> {
    let raw_hold_id = match body.get("holdId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) => {
            let Some(suffix) = s.strip_prefix(AGENT_HOLD_PREFIX) else {
                return Err("[INVALID_PARAMS] holdId 必须以 filauncher-agent: 开头".into());
            };
            if !valid_agent_holder(suffix) {
                return Err("[INVALID_PARAMS] holdId 中的 holder 标识不合法".into());
            }
            Some(s.clone())
        }
        _ => return Err("[INVALID_PARAMS] holdId 须为字符串".into()),
    };
    let raw_holder = match body.get("holder") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) => {
            if !valid_agent_holder(s) {
                return Err("[INVALID_PARAMS] holder 不合法（仅支持 1-120 位 ASCII 字母、数字及 ._:-）".into());
            }
            Some(format!("{AGENT_HOLD_PREFIX}{s}"))
        }
        _ => return Err("[INVALID_PARAMS] holder 须为字符串".into()),
    };
    match (raw_hold_id, raw_holder) {
        (Some(hid), Some(from_holder)) if hid != from_holder => {
            Err("[INVALID_PARAMS] 同时传入的 holdId 与 holder 不一致".into())
        }
        (Some(hid), _) => Ok(hid),
        (None, Some(from_holder)) => Ok(from_holder),
        (None, None) => Err("[INVALID_PARAMS] 缺少 holder 或 holdId".into()),
    }
}

fn full_hydrated_card_with(m: &Model, p: &Value, verify_fs: bool) -> Value {
    let grace = crate::occupancy::grace_ms(&m.settings);
    let mut card = hydrate_project_with(m, p, verify_fs);
    let occ = p["id"].as_str()
        .and_then(|id| m.sessions.get(id))
        .map(|e| crate::occupancy::view(e, grace))
        .unwrap_or(Value::Null);
    card["occupancy"] = occ.clone();
    card["activity"] = crate::activity::derive_activity(m, &card, &occ);
    card["capabilities"] = crate::activity::derive_capabilities(&card, &occ);
    let (set_ids, buttons) = project_set_view(&m.settings, &card);
    card["setIds"] = json!(set_ids);
    card["effectiveButtons"] = json!(buttons);
    card
}

fn is_hold_expired_iso(expires_at: &str) -> bool {
    if expires_at.is_empty() { return false; }
    let Ok(dt) = chrono::DateTime::parse_from_rfc3339(expires_at) else { return false; };
    dt.timestamp_millis() <= (now_ms() as i64)
}

fn active_agent_holds(card: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(holds) = card["inspection"]["holds"].as_object() else { return out; };
    for (id, val) in holds {
        let Some(holder) = id.strip_prefix(AGENT_HOLD_PREFIX) else { continue; };
        let expires_at = val["expiresAt"].as_str().unwrap_or("");
        if is_hold_expired_iso(expires_at) { continue; }
        out.push(json!({
            "holdId": id,
            "holder": holder,
            "label": val["label"].as_str().unwrap_or(""),
            "mode": val["mode"].as_str().filter(|s| !s.is_empty()).unwrap_or("exclusive"),
            "expiresAt": if expires_at.is_empty() { Value::Null } else { json!(expires_at) },
            "pid": val.get("pid").cloned().unwrap_or(Value::Null),
            "at": val["at"].as_str().unwrap_or(""),
        }));
    }
    out
}

/// 卡片是否被占用或正在执行任务：
/// - `mode == "exclusive"`（默认）：活跃 GUI 会话、运行/排队中任务，或池槽位存在非 pin/task 且非 self_holder 的有效保护锁均视为忙；
/// - `mode == "attach"`（协作附着）：忽略人工 GUI 会话占用与 `filauncher:<card>` 长期会话锁，仅被运行中任务或其他 Agent 的 exclusive 锁阻塞。
fn is_card_occupied_for(card: &Value, mode: &str, self_holder: Option<&str>) -> bool {
    if card["copyPending"] == true {
        return true;
    }
    if card["activity"]["busy"] == true {
        return true;
    }
    let self_hold_id = self_holder.map(|h| format!("{AGENT_HOLD_PREFIX}{h}"));
    if mode == "attach" {
        if is_pooled(card) {
            if let Some(holds) = card["inspection"]["holds"].as_object() {
                for (k, v) in holds {
                    if !k.starts_with(AGENT_HOLD_PREFIX) { continue; }
                    if self_hold_id.as_deref() == Some(k.as_str()) { continue; }
                    if is_hold_expired_iso(v["expiresAt"].as_str().unwrap_or("")) { continue; }
                    let hmode = v["mode"].as_str().unwrap_or("exclusive");
                    if hmode != "attach" {
                        return true;
                    }
                }
            }
        }
        return false;
    }
    if card["occupancy"]["state"].as_str() == Some("active") {
        return true;
    }
    if is_pooled(card) {
        if let Some(holds) = card["inspection"]["holds"].as_object() {
            for (k, v) in holds {
                if k.starts_with("filauncher-pin:") || k.starts_with("filauncher-task:") {
                    continue;
                }
                if self_hold_id.as_deref() == Some(k.as_str()) {
                    continue;
                }
                if is_hold_expired_iso(v["expiresAt"].as_str().unwrap_or("")) {
                    continue;
                }
                return true;
            }
        }
    }
    false
}

fn is_card_occupied(card: &Value) -> bool {
    is_card_occupied_for(card, "exclusive", None)
}

fn tool_summary_text(app: &Value, id: &str) -> String {
    app["agentDesc"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .or_else(|| app["label"].as_str().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(id)
        .to_owned()
}

/// 将卡片的 `effectiveButtons` 投影为面向 Agent 的工具描述符。
/// `include_all == false` 时仅返回 `is_agent_exposed` 白名单工具（L1 精简摘要）。
fn project_tool_descriptors_with(settings: &Value, card: &Value, include_all: bool, compact: bool) -> Vec<Value> {
    let (_, buttons) = project_set_view(settings, card);
    let apps = settings["apps"].as_array();
    let mut seen: Vec<String> = vec![];
    let mut out: Vec<Value> = vec![];
    for btn in buttons {
        let Some(id) = btn.as_str().map(str::trim).filter(|s| !s.is_empty()) else { continue };
        if seen.iter().any(|x| x == id) { continue; }
        let Some(app) = apps.into_iter().flatten().find(|a| a["id"].as_str() == Some(id)) else { continue };
        if crate::chains::is_provider(app) || app["internal"] == true { continue; }
        let exposed = is_agent_exposed(app);
        if !include_all && !exposed { continue; }
        seen.push(id.to_owned());
        let label = app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        let kind = crate::chains::tool_kind(app);
        let category = app["category"].as_str().unwrap_or("");
        let summary = tool_summary_text(app, id);
        if compact {
            out.push(json!({
                "id": id,
                "label": label,
                "kind": kind,
                "category": category,
                "summary": summary,
            }));
        } else {
            let run_mode = effective_run_mode(app);
            let mutex = if crate::chains::is_chain(app) {
                crate::chains::aggregate_tool(settings, id).mutex
            } else {
                crate::tasks::mutex_keys(&app["mutex"])
            };
            let param_defs = app["paramDefs"].as_array().cloned().unwrap_or_default();
            let project_target = effective_project_target_in(settings, app);
            out.push(json!({
                "id": id,
                "label": label,
                "kind": kind,
                "category": category,
                "summary": summary,
                "exposeToAgent": exposed,
                "runMode": run_mode,
                "mutex": mutex,
                "paramDefs": param_defs,
                "projectTarget": project_target,
            }));
        }
    }
    out
}

fn project_tool_descriptors(settings: &Value, card: &Value) -> Vec<Value> {
    project_tool_descriptors_with(settings, card, false, true)
}

fn parse_query_params(query: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() { continue; }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let dk = percent_decode(k);
        let dv = percent_decode(v);
        if !dk.is_empty() {
            map.insert(dk, dv);
        }
    }
    map
}

fn percent_decode(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'+' {
            bytes.push(b' ');
            i += 1;
        } else if raw[i] == b'%' && i + 2 < raw.len() {
            let hex = std::str::from_utf8(&raw[i + 1..i + 3]).ok()
                .and_then(|s| u8::from_str_radix(s, 16).ok());
            if let Some(b) = hex {
                bytes.push(b);
                i += 3;
                continue;
            }
            bytes.push(raw[i]);
            i += 1;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn engine_catalog_specs() -> Vec<Value> {
    vec![
        json!({"id":"resolve","kind":"engine","label":"解析工程工作区","category":"engine","summary":"按意图或 linkName 查找工程，返回 workPath/physicalPath/revision/tools/lifecycle，可选自动挂槽与加租约锁"}),
        json!({"id":"inspect","kind":"engine","label":"刷新工程状态","category":"engine","summary":"刷新工程目录、SVN/Git 分支、revision、dirty 与 subRepos 子仓状态"}),
        json!({"id":"prepare","kind":"engine","label":"提前挂槽准备","category":"engine","summary":"为未挂槽的池化工程分配槽位并准备就绪工作副本"}),
        json!({"id":"update","kind":"engine","label":"更新工作副本","category":"engine","summary":"从 SVN 更新空闲或固定独占的池化工程工作副本"}),
        json!({"id":"switch-branch","kind":"engine","label":"切换工程分支","category":"engine","summary":"切换工程卡片的目标 SVN 分支并同步软链入口"}),
        json!({"id":"hold","kind":"engine","label":"建立 Agent 保护锁","category":"engine","summary":"按 TTL 租约（默认 30m）或可选 ownerPid 锁定工程，支持 exclusive/attach 模式"}),
        json!({"id":"unhold","kind":"engine","label":"解除 Agent 保护锁","category":"engine","summary":"幂等释放指定 filauncher-agent:* 保护锁，不影响 GUI 会话或固定独占锁"}),
        json!({"id":"claim","kind":"engine","label":"占位认领席位","category":"engine","summary":"为工作区登记通用占位描述（summary/detail/ref/owner/tone），支持防重占与 VCS 脏检查"}),
        json!({"id":"unclaim","kind":"engine","label":"释放席位占位","category":"engine","summary":"清除工作区当前占位描述（默认检查 VCS 干净，幂等释放）"}),
        json!({"id":"vhdx","kind":"engine","label":"管理差分 VHDX 子盘","category":"engine","summary":"查询池内 VHDX 母盘/子盘状态、秒级重置子盘回干净母盘、或审计子盘空间占用"}),
        json!({"id":"pool-shrink","kind":"engine","label":"工程池缩容与子盘维护","category":"engine","summary":"按 pool.toml [autoExpand] 默认保留数量回收超限的空闲自动扩容槽位，并可选 Reset 保留的空闲 VHDX 子盘"}),
        json!({"id":"tool-source","kind":"engine","label":"外部工具源管理","category":"engine","summary":"查看或同步外部工具源 git 仓库到本地缓存（GET/POST /api/tool-source[/sync]）"}),
        json!({"id":"exec","kind":"engine","label":"作用域执行命令","category":"engine","summary":"CLI 包装：resolve → hold(PID+TTL) → 注入路径/版本环境变量执行命令 → finally unhold"}),
        json!({"id":"catalog","kind":"engine","label":"简要能力目录（L1）","category":"engine","summary":"列出引擎原语与允许外部调用的工具简要摘要，支持 ?q= 关键词筛选"}),
        json!({"id":"describe","kind":"engine","label":"详细用法说明（L2）","category":"engine","summary":"查看单个引擎原语或工具的完整参数 Schema、前置条件、示例与错误码"}),
    ]
}

fn build_agent_catalog(m: &Model, project_id: Option<&str>, q: Option<&str>, kind_filter: Option<&str>) -> Result<Value, String> {
    let mut items: Vec<Value> = Vec::new();
    let want_engine = kind_filter.is_none() || kind_filter == Some("engine");
    let want_tool = kind_filter.is_none() || kind_filter == Some("tool");
    if want_engine {
        items.extend(engine_catalog_specs());
    }
    if want_tool {
        if let Some(pid) = project_id.filter(|s| !s.is_empty()) {
            let card = m.projects.iter().find(|p| p["id"].as_str() == Some(pid))
                .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
            let hydrated = hydrate_project(m, card);
            for t in project_tool_descriptors_with(&m.settings, &hydrated, false, true) {
                items.push(json!({
                    "id": t["id"],
                    "kind": "tool",
                    "toolKind": t["kind"],
                    "label": t["label"],
                    "category": t["category"],
                    "summary": t["summary"],
                }));
            }
        } else if let Some(apps) = m.settings["apps"].as_array() {
            for app in apps {
                if !is_agent_exposed(app) { continue; }
                let id = app["id"].as_str().unwrap_or("").trim();
                if id.is_empty() { continue; }
                items.push(json!({
                    "id": id,
                    "kind": "tool",
                    "toolKind": crate::chains::tool_kind(app),
                    "label": app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id),
                    "category": app["category"].as_str().unwrap_or(""),
                    "summary": tool_summary_text(app, id),
                }));
            }
        }
    }
    if let Some(needle) = q.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        items.retain(|it| {
            ["id", "label", "category", "summary", "toolKind"].iter().any(|k| {
                it[*k].as_str().is_some_and(|s| s.to_lowercase().contains(&needle))
            })
        });
    }
    Ok(json!({
        "ok": true,
        "count": items.len(),
        "items": items,
        "hint": "调用 GET /api/agent/describe/{id}（或 launcher-ctl describe <id>）查看详细参数与示例",
    }))
}

fn build_agent_describe(m: &Model, target_id: &str, project_id: Option<&str>) -> Result<Value, String> {
    let link_hint = project_id
        .and_then(|pid| m.projects.iter().find(|p| p["id"].as_str() == Some(pid)))
        .map(card_workspace_link_name)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "trunk-verify".into());
    let engine_doc = match target_id {
        "resolve" => Some(json!({
            "ok": true, "kind": "engine", "id": "resolve", "label": "解析工程工作区",
            "summary": "按意图或 linkName 查找工程卡片，返回双路径、版本、占用状态与 L1 工具摘要。",
            "preconditions": ["FiLauncher 正在运行"],
            "http": {"method": "POST", "path": "/api/projects/resolve", "bodySchema": {
                "id": "string?", "linkName": "string?", "branch": "string?", "workcopyType": "tiny|full?",
                "tags": "string[]?", "poolId": "string?", "name": "string?", "origin": "pool|direct?",
                "idleOnly": "bool (default false)", "claimable": "bool (default false)", "unclaimedOnly": "bool (default false)",
                "targetRevision": "uint64? (优先选 SVN revision 最接近的空闲槽位)",
                "holder": "string? (配合 idleOnly 忽略自身锁)",
                "mode": "exclusive|attach (default exclusive)", "requireClean": "bool (default false)",
                "allowUnmounted": "bool?", "autoPrepare": "bool?",
                "autoExpand": "bool (default false, 无空闲槽时自动派生新槽/VHDX差分盘)",
                "maxBranchSlots": "uint32 (default 4, max 16, 同池同分支最大槽位数)",
                "hold": "bool?", "ttl": "string (default 30m, max 8h)",
                "ownerPid": "uint32? (可选)", "label": "string?", "all": "bool?"
            }},
            "cliExamples": [
                format!("launcher-ctl resolve --link {link_hint} --json"),
                "launcher-ctl resolve --claimable --unclaimed-only --idle-only --json",
                "launcher-ctl resolve --branch trunk --type full --target-revision 891263 --idle-only --hold --holder agent-ci:run1 --ttl 30m --json",
                "launcher-ctl resolve --pool full --branch trunk --target-revision 891806 --idle-only --auto-expand --max-branch-slots 4 --hold --holder agent-ci:run1 --ttl 30m --json",
                format!("launcher-ctl resolve --link {link_hint} --print-physical-path")
            ],
            "errorCodes": ["NO_MATCHING_WORKSPACE", "WORKSPACE_BUSY", "SLOT_LIMIT_REACHED", "EXPAND_FAILED", "SEAT_OCCUPIED", "WORKSPACE_UNMOUNTED", "WORKSPACE_DIRTY", "INVALID_PARAMS"]
        })),
        "inspect" => Some(json!({
            "ok": true, "kind": "engine", "id": "inspect", "label": "刷新工程状态",
            "summary": "触发异步核验，刷新目录、SVN/Git 分支、revision、dirty 与 subRepos 状态。",
            "preconditions": ["目标工程卡片存在"],
            "http": {"method": "POST", "path": "/api/projects/{id}/inspect", "bodySchema": {}},
            "cliExamples": [format!("launcher-ctl inspect --link {link_hint} --json")],
            "errorCodes": ["PROJECT_NOT_FOUND", "INSPECTION_BUSY", "WAIT_TIMEOUT", "TOOL_FAILED"]
        })),
        "prepare" => Some(json!({
            "ok": true, "kind": "engine", "id": "prepare", "label": "提前挂槽准备",
            "summary": "为未挂槽的池化工程分配槽位并准备就绪工作副本。",
            "preconditions": ["目标为池化工程卡", "存在可用槽位"],
            "http": {"method": "POST", "path": "/api/projects/{id}/prepare", "bodySchema": {}},
            "cliExamples": [format!("launcher-ctl resolve --link {link_hint} --prepare --json")],
            "errorCodes": ["PROJECT_NOT_FOUND", "WORKSPACE_UNMOUNTED", "REQUEST_REJECTED"]
        })),
        "update" => Some(json!({
            "ok": true, "kind": "engine", "id": "update", "label": "更新工作副本",
            "summary": "从 SVN 更新目标池化工作副本（空闲或固定独占且无活跃占用时允许）。",
            "preconditions": ["目标为已挂槽池化工程", "无活跃占用进程"],
            "http": {"method": "POST", "path": "/api/projects/{id}/update", "bodySchema": {}},
            "cliExamples": ["POST /api/projects/{id}/update"],
            "errorCodes": ["PROJECT_NOT_FOUND", "WORKSPACE_BUSY", "REQUEST_REJECTED"]
        })),
        "switch-branch" => Some(json!({
            "ok": true, "kind": "engine", "id": "switch-branch", "label": "切换工程分支",
            "summary": "切换工程卡片的目标 SVN 分支并同步 work/ 入口链接。",
            "preconditions": ["目标工程无活跃任务或冲突占用"],
            "http": {"method": "POST", "path": "/api/projects/{id}/switch-branch", "bodySchema": {"branch": "string", "revision": "uint32?", "rename": "auto|always|never?"}},
            "cliExamples": ["POST /api/projects/{id}/switch-branch {\"branch\":\"trunk\"}"],
            "errorCodes": ["PROJECT_NOT_FOUND", "WORKSPACE_BUSY", "INVALID_PARAMS"]
        })),
        "hold" => Some(json!({
            "ok": true, "kind": "engine", "id": "hold", "label": "建立 Agent 保护锁",
            "summary": "在池化槽位建立 filauncher-agent:<holder> 保护。默认纯 TTL 租约（30m，上限 8h），适配无状态多轮 Agent；传 ownerPid 可叠加进程退出自动回收。",
            "preconditions": ["池化工程已挂槽就绪", "holder 为 1-120 位 ASCII 字母数字及 ._:-"],
            "http": {"method": "POST", "path": "/api/projects/{id}/hold", "bodySchema": {
                "holder": "string (required)", "ttl": "string (default 30m, 1m..8h)",
                "mode": "exclusive|attach (default exclusive)", "ownerPid": "uint32? (可选)", "label": "string?"
            }},
            "cliExamples": [
                format!("launcher-ctl hold --link {link_hint} --holder agent-ci:run1 --ttl 30m --mode exclusive --json"),
                format!("launcher-ctl hold --link {link_hint} --holder agent-ci:pair --ttl 15m --mode attach --json")
            ],
            "errorCodes": ["INVALID_PARAMS", "PROJECT_NOT_FOUND", "WORKSPACE_UNMOUNTED", "HOLD_FAILED"]
        })),
        "unhold" => Some(json!({
            "ok": true, "kind": "engine", "id": "unhold", "label": "解除 Agent 保护锁",
            "summary": "幂等解除指定 filauncher-agent:* 保护锁，绝不影响 GUI 会话锁、pin 锁、租约或软链。",
            "preconditions": ["holdId 须以 filauncher-agent: 开头"],
            "http": {"method": "POST", "path": "/api/projects/{id}/unhold", "bodySchema": {"holder": "string?", "holdId": "string?"}},
            "cliExamples": [format!("launcher-ctl unhold --link {link_hint} --holder agent-ci:run1 --json")],
            "errorCodes": ["INVALID_PARAMS", "PROJECT_NOT_FOUND", "HOLD_FAILED"]
        })),
        "claim" => Some(json!({
            "ok": true, "kind": "engine", "id": "claim", "label": "占位认领席位",
            "summary": "在工程卡片上写入通用占位描述（summary/detail/ref/owner/tone），默认检查未占位与 VCS 工作副本干净。",
            "preconditions": ["目标工程卡片存在"],
            "http": {"method": "POST", "path": "/api/projects/{id}/claim", "bodySchema": {
                "summary": "string (required, 1..200)", "detail": "string? (<=2000)", "ref": "string? (<=500)",
                "owner": "string? (<=120)", "tone": "warn|info|ok|error (default warn)",
                "force": "bool (default false)", "checkDirty": "bool (default true)"
            }},
            "cliExamples": [
                format!("launcher-ctl seat claim --link {link_hint} --summary \"调试分支回归\" --json"),
                "launcher-ctl seat claim --auto --summary \"临时验证任务\" --json"
            ],
            "errorCodes": ["INVALID_PARAMS", "PROJECT_NOT_FOUND", "SEAT_OCCUPIED", "WORKSPACE_DIRTY"]
        })),
        "unclaim" => Some(json!({
            "ok": true, "kind": "engine", "id": "unclaim", "label": "释放席位占位",
            "summary": "幂等清除工程卡片上的占位描述，默认检查 VCS 工作副本干净（保留槽位、持久锁与永久备注）。",
            "preconditions": ["目标工程卡片存在"],
            "http": {"method": "POST", "path": "/api/projects/{id}/unclaim", "bodySchema": {
                "force": "bool (default false)", "checkDirty": "bool (default true)"
            }},
            "cliExamples": [format!("launcher-ctl seat release --link {link_hint} --json")],
            "errorCodes": ["INVALID_PARAMS", "PROJECT_NOT_FOUND", "WORKSPACE_DIRTY"]
        })),
        "vhdx" => Some(json!({
            "ok": true, "kind": "engine", "id": "vhdx", "label": "管理差分 VHDX 子盘",
            "summary": "查询工程池隐藏母盘与差分 VHDX 子盘状态，秒级重置子盘回干净母盘，审计子盘空间占用，以及查看 VHDX 事件审计日志。",
            "preconditions": ["目标工程池已启用 [vhdx]", "重置前子盘须无占用且无外部保护锁（可传 holder 忽略自身 agent 锁或配合 --unhold）"],
            "http": {"method": "GET/POST", "path": "/api/pools/{poolId}/slots-admin | GET /api/vhdx/events", "bodySchema": {
                "action": "vhdx-reset|vhdx-audit",
                "slot": "string (e.g. s05)",
                "holder": "string? (vhdx-reset 可选，仅忽略匹配 filauncher-agent:<holder>)",
                "blockSizeMB": "uint64? (vhdx-reset 可选)",
                "skipFileMap": "bool? (vhdx-audit 可选，默认 true)",
                "eventsQuery": "limit, action, poolId, slot, baseKey, errorsOnly, q"
            }},
            "cliExamples": [
                format!("launcher-ctl vhdx status --link {link_hint} --json"),
                format!("launcher-ctl vhdx reset --link {link_hint} --unhold --holder agent-video --json"),
                format!("launcher-ctl vhdx audit --link {link_hint} --json"),
                "launcher-ctl vhdx events --limit 20 --json"
            ],
            "errorCodes": ["INVALID_PARAMS", "NO_MATCHING_WORKSPACE", "WORKSPACE_UNMOUNTED", "REQUEST_REJECTED"]
        })),
        "pool-shrink" => Some(json!({
            "ok": true, "kind": "engine", "id": "pool-shrink", "label": "工程池缩容与子盘维护",
            "summary": "按 pool.toml [autoExpand] 默认保留数量回收超限的空闲自动扩容槽位，并可选 Reset 保留的空闲 VHDX 子盘（POST /api/pools/{poolId}/shrink）。",
            "preconditions": ["FiLauncher 正在运行", "仅回收空闲、无占用/无保护且非固定独占的自动扩容槽位"],
            "http": {
                "method": "POST",
                "path": "/api/pools/{poolId}/shrink",
                "bodySchema": {
                    "branch": "string? (仅处理指定分支)",
                    "defaultKeep": "uint32? (0..=99，覆盖 pool.toml defaultKeep)",
                    "keepByBranch": "object? ({ branch: count }，覆盖 pool.toml keepByBranch)",
                    "resetIdle": "bool? (默认 false，Reset 保留的空闲 VHDX 子盘)",
                    "resetOverGb": "number? (可选 GiB 阈值，仅 Reset 超过该体积的保留空闲 VHDX 子盘)",
                    "dryRun": "bool? (默认 false，仅预览计划)"
                }
            },
            "cliExamples": [
                "launcher-ctl pool shrink --pool full --dry-run --json",
                "launcher-ctl pool shrink --pool full --reset-over-gb 120 --json"
            ],
            "errorCodes": ["INVALID_PARAMS", "POOL_NOT_FOUND", "REQUEST_REJECTED"]
        })),
        "tool-source" => Some(json!({
            "ok": true, "kind": "engine", "id": "tool-source", "label": "外部工具源管理",
            "summary": "查看或同步工具源到本地缓存，并自动更新未手工修改的已导入工具（POST /api/tool-source/sync）。",
            "preconditions": ["FiLauncher 正在运行"],
            "http": {
                "method": "GET/POST",
                "path": "/api/tool-source[/sync]",
                "bodySchema": {
                    "apply": "boolean（默认 true，自动更新未手改的已导入工具并补齐缺失依赖）",
                    "force": "boolean（默认 false，为 true 时同时覆盖已手改或未追踪基准的已导入工具）"
                }
            },
            "cliExamples": [
                "launcher-ctl tool-source status --json",
                "launcher-ctl tool-source sync --json",
                "launcher-ctl tool-source sync --force --json"
            ],
            "errorCodes": ["INVALID_PARAMS", "REQUEST_REJECTED"]
        })),
        "exec" => Some(json!({
            "ok": true, "kind": "engine", "id": "exec", "label": "作用域执行命令",
            "summary": "单进程作用域包装：resolve → hold(ownerPid=自身 + ttl) → 注入 FI_* 环境变量跑命令 → finally unhold。",
            "preconditions": ["通过 launcher-ctl CLI 调用"],
            "http": {"method": "CLI", "path": "launcher-ctl exec", "bodySchema": {}},
            "cliExamples": [format!("launcher-ctl exec --link {link_hint} --ttl 30m -- python verify.py")],
            "errorCodes": ["NO_MATCHING_WORKSPACE", "WORKSPACE_BUSY", "WORKSPACE_DIRTY", "HOLD_FAILED"]
        })),
        "catalog" => Some(json!({
            "ok": true, "kind": "engine", "id": "catalog", "label": "简要能力目录（L1）",
            "summary": "返回引擎原语和已开放给 Agent 的工具简要摘要列表，支持关键词筛选。",
            "preconditions": [],
            "http": {"method": "GET", "path": "/api/agent/catalog?projectId=&q=&kind=engine|tool", "bodySchema": {}},
            "cliExamples": [format!("launcher-ctl catalog --link {link_hint} --q build --json")],
            "errorCodes": ["PROJECT_NOT_FOUND"]
        })),
        "describe" => Some(json!({
            "ok": true, "kind": "engine", "id": "describe", "label": "详细用法说明（L2）",
            "summary": "返回指定引擎原语或已开放工具的完整参数 Schema、示例与错误码。",
            "preconditions": [],
            "http": {"method": "GET", "path": "/api/agent/describe/{id}?projectId=", "bodySchema": {}},
            "cliExamples": [format!("launcher-ctl describe resolve --link {link_hint} --json")],
            "errorCodes": ["TOOL_NOT_FOUND", "TOOL_NOT_EXPOSED"]
        })),
        _ => None,
    };
    if let Some(doc) = engine_doc {
        return Ok(doc);
    }
    let app = m.settings["apps"].as_array()
        .and_then(|arr| arr.iter().find(|a| a["id"].as_str() == Some(target_id)))
        .ok_or_else(|| format!("[TOOL_NOT_FOUND] 未找到工具或引擎原语：{target_id}"))?;
    if !is_agent_exposed(app) {
        return Err(format!("[TOOL_NOT_EXPOSED] 「{target_id}」未对外部/Agent 开放，请在设置 → 工具中勾选「允许外部 / Agent 调用」"));
    }
    let label = app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(target_id);
    let kind = crate::chains::tool_kind(app);
    let run_mode = effective_run_mode(app);
    let mutex = if crate::chains::is_chain(app) {
        crate::chains::aggregate_tool(&m.settings, target_id).mutex
    } else {
        crate::tasks::mutex_keys(&app["mutex"])
    };
    let param_defs = app["paramDefs"].as_array().cloned().unwrap_or_default();
    let supports_dynamic = param_defs.iter().any(|d| d["provider"].as_str().is_some_and(|s| !s.trim().is_empty()));
    let project_target = effective_project_target_in(&m.settings, app);
    Ok(json!({
        "ok": true,
        "kind": "tool",
        "id": target_id,
        "toolKind": kind,
        "label": label,
        "category": app["category"].as_str().unwrap_or(""),
        "summary": tool_summary_text(app, target_id),
        "runMode": run_mode,
        "mutex": mutex,
        "projectTarget": project_target,
        "paramDefs": param_defs,
        "supportsDynamicOptions": supports_dynamic,
        "preconditions": [
            "工具已勾选「允许外部 / Agent 调用」",
            if project_target == "required" { "需指定目标工程卡片" } else { "支持指定工程或独立运行" }
        ],
        "http": {
            "method": "POST",
            "path": "/api/projects/{id}/open",
            "standalonePath": format!("/api/apps/{target_id}/run"),
            "bodySchema": {"appId": target_id, "caller": "agent", "paramValues": "object?"},
        },
        "cliExamples": [
            format!("launcher-ctl run --link {link_hint} --tool {target_id} --preview --json"),
            format!("launcher-ctl run --link {link_hint} --tool {target_id} --wait --json"),
        ],
        "errorCodes": ["TOOL_NOT_EXPOSED", "TOOL_NOT_ALLOWED", "WORKSPACE_BUSY", "TOOL_FAILED", "WAIT_TIMEOUT"],
    }))
}

fn card_workspace_link_name(card: &Value) -> String {
    if !is_pooled(card) {
        return String::new();
    }
    card["inspection"]["linkName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| effective_link_name(card))
}

fn build_workspace_view(settings: &Value, card: &Value) -> Value {
    build_workspace_view_with_hold(settings, card, None)
}

fn build_workspace_view_with_hold(settings: &Value, card: &Value, active_hold_id: Option<&str>) -> Value {
    let pooled = is_pooled(card);
    let origin = if pooled { "pool" } else { "direct" };
    let branch = card["branch"].as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| card["inspection"]["branch"].as_str())
        .unwrap_or("");
    let state = card["inspection"]["state"].as_str().unwrap_or("unchecked");
    let (work_path, physical_path, recommended_path) = if pooled {
        let wp = normalize_root(card["inspection"]["path"].as_str().unwrap_or(""));
        let pp = normalize_root(card["inspection"]["physicalPath"].as_str().unwrap_or(""));
        let rec = if !pp.is_empty() { pp.clone() } else { wp.clone() };
        (wp, pp, rec)
    } else {
        let root = normalize_root(
            card["root"].as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| card["inspection"]["path"].as_str())
                .unwrap_or("")
        );
        (root.clone(), root.clone(), root)
    };
    let holds = card["inspection"]["holds"].as_object()
        .map(|m| Value::Object(m.clone()))
        .unwrap_or_else(|| json!({}));
    let sub_repos = card["inspection"]["subRepos"].as_array().cloned().unwrap_or_default();
    let revision = card["inspection"].get("revision").cloned().unwrap_or(Value::Null);
    let dirty = card["inspection"].get("dirty").cloned().unwrap_or(Value::Null);
    let tools = project_tool_descriptors(settings, card);
    let agent_holds = active_agent_holds(card);
    let occupied = is_card_occupied(card);
    let clean = match dirty.as_bool() {
        Some(d) => json!(!d),
        None => Value::Null,
    };
    let claimable = card["claimable"] == true;
    let claim = normalize_claim_value(card.get("claim"));
    let claimed = claim.is_object();
    let vhdx = card["inspection"].get("vhdx").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null);
    json!({
        "projectId": card["id"].as_str().unwrap_or(""),
        "name": card["name"].as_str().unwrap_or(""),
        "origin": origin,
        "poolId": if pooled { card["poolId"].as_str().unwrap_or("") } else { "" },
        "branch": branch,
        "workcopyType": card["workcopyType"].as_str().unwrap_or(""),
        "linkName": card_workspace_link_name(card),
        "state": state,
        "workPath": work_path,
        "physicalPath": physical_path,
        "recommendedProcessPath": recommended_path,
        "pathNote": AGENT_PATH_NOTE,
        "revision": revision,
        "dirty": dirty,
        "svnUrl": card["inspection"]["svnUrl"].as_str().unwrap_or(""),
        "slotId": card["inspection"]["slotId"].as_str().unwrap_or(""),
        "vhdx": vhdx.clone(),
        "subRepos": sub_repos,
        "occupied": occupied,
        "claimable": claimable,
        "claimed": claimed,
        "claim": claim,
        "holds": holds,
        "activeAgentHolds": agent_holds.clone(),
        "readiness": {
            "mounted": state == "ready",
            "clean": clean,
            "occupied": occupied,
            "claimed": claimed,
            "agentHeld": !agent_holds.is_empty(),
            "isVhdx": vhdx.is_object(),
        },
        "lifecycle": build_workspace_lifecycle(card, active_hold_id),
        "tools": tools,
    })
}

fn build_candidate_summary(card: &Value) -> Value {
    let branch = card["branch"].as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| card["inspection"]["branch"].as_str())
        .unwrap_or("");
    let claim = normalize_claim_value(card.get("claim"));
    let claimed = claim.is_object();
    let claim_summary = claim["summary"].as_str().unwrap_or("");
    json!({
        "projectId": card["id"].as_str().unwrap_or(""),
        "name": card["name"].as_str().unwrap_or(""),
        "branch": branch,
        "revision": card["inspection"]["revision"].clone(),
        "linkName": card_workspace_link_name(card),
        "workcopyType": card["workcopyType"].as_str().unwrap_or(""),
        "state": card["inspection"]["state"].as_str().unwrap_or("unchecked"),
        "occupied": is_card_occupied(card),
        "claimable": card["claimable"] == true,
        "claimed": claimed,
        "claimSummary": if claim_summary.is_empty() { Value::Null } else { json!(claim_summary) },
    })
}

const DEFAULT_AUTO_EXPAND_MAX_BRANCH_SLOTS: u32 = 4;
const MAX_AUTO_EXPAND_BRANCH_SLOTS: u32 = 16;

struct ResolveQuery {
    id: Option<String>,
    link_name: Option<String>,
    branch: Option<String>,
    workcopy_type: Option<String>,
    tags: Vec<String>,
    pool_id: Option<String>,
    name: Option<String>,
    origin: Option<String>,
    holder: Option<String>,
    mode: String,
    idle_only: bool,
    claimable: bool,
    unclaimed_only: bool,
    require_clean: bool,
    allow_unmounted: bool,
    auto_prepare: bool,
    auto_expand: bool,
    max_branch_slots: u32,
    max_branch_slots_explicit: bool,
    hold: bool,
    all: bool,
    target_revision: Option<u64>,
}

fn opt_u64(body: &Value, key: &str) -> Result<Option<u64>, String> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            if let Some(u) = n.as_u64() {
                if u == 0 {
                    return Err(format!("[INVALID_PARAMS] 字段 {key} 须为正整数"));
                }
                Ok(Some(u))
            } else {
                Err(format!("[INVALID_PARAMS] 字段 {key} 须为正整数"))
            }
        }
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                return Ok(None);
            }
            let u = t.parse::<u64>().map_err(|_| format!("[INVALID_PARAMS] 字段 {key} 须为正整数"))?;
            if u == 0 {
                return Err(format!("[INVALID_PARAMS] 字段 {key} 须为正整数"));
            }
            Ok(Some(u))
        }
        _ => Err(format!("[INVALID_PARAMS] 字段 {key} 须为正整数")),
    }
}

fn opt_trimmed_str(body: &Value, key: &str) -> Result<Option<String>, String> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            Ok(if t.is_empty() { None } else { Some(t.to_owned()) })
        }
        _ => Err(format!("[INVALID_PARAMS] 字段 {key} 须为字符串")),
    }
}

fn opt_bool(body: &Value, key: &str) -> Result<bool, String> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err(format!("[INVALID_PARAMS] 字段 {key} 须为布尔值")),
    }
}

fn parse_resolve_query(body: &Value) -> Result<ResolveQuery, String> {
    let origin = match opt_trimmed_str(body, "origin")? {
        None => None,
        Some(s) => {
            let lower = s.to_ascii_lowercase();
            if lower != "pool" && lower != "direct" {
                return Err("[INVALID_PARAMS] origin 仅支持 pool 或 direct".into());
            }
            Some(lower)
        }
    };
    let tags = match body.get("tags") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err("[INVALID_PARAMS] tags 须为字符串数组".into());
                };
                let t = s.trim();
                if !t.is_empty() {
                    out.push(t.to_owned());
                }
            }
            out
        }
        _ => return Err("[INVALID_PARAMS] tags 须为字符串数组".into()),
    };
    let holder = match opt_trimmed_str(body, "holder")? {
        None => None,
        Some(h) => {
            if !valid_agent_holder(&h) {
                return Err("[INVALID_PARAMS] holder 不合法（仅支持 1-120 位 ASCII 字母、数字及 ._:-）".into());
            }
            Some(h)
        }
    };
    let mode = parse_agent_mode(body.get("mode"))?;
    let auto_expand = opt_bool(body, "autoExpand")?;
    let raw_max_branch_slots = opt_u64(body, "maxBranchSlots")?;
    let max_branch_slots_explicit = raw_max_branch_slots.is_some();
    let max_branch_slots = match raw_max_branch_slots {
        None => DEFAULT_AUTO_EXPAND_MAX_BRANCH_SLOTS,
        Some(n) if n >= 1 && n <= MAX_AUTO_EXPAND_BRANCH_SLOTS as u64 => n as u32,
        Some(_) => return Err(format!("[INVALID_PARAMS] maxBranchSlots 须为 1..={MAX_AUTO_EXPAND_BRANCH_SLOTS} 之间的整数")),
    };
    let query = ResolveQuery {
        id: opt_trimmed_str(body, "id")?,
        link_name: opt_trimmed_str(body, "linkName")?,
        branch: opt_trimmed_str(body, "branch")?,
        workcopy_type: opt_trimmed_str(body, "workcopyType")?,
        tags,
        pool_id: opt_trimmed_str(body, "poolId")?,
        name: opt_trimmed_str(body, "name")?,
        origin,
        holder,
        mode,
        idle_only: opt_bool(body, "idleOnly")?,
        claimable: opt_bool(body, "claimable")?,
        unclaimed_only: opt_bool(body, "unclaimedOnly")?,
        require_clean: opt_bool(body, "requireClean")?,
        allow_unmounted: opt_bool(body, "allowUnmounted")?,
        auto_prepare: opt_bool(body, "autoPrepare")?,
        auto_expand,
        max_branch_slots,
        max_branch_slots_explicit,
        hold: opt_bool(body, "hold")?,
        all: opt_bool(body, "all")?,
        target_revision: opt_u64(body, "targetRevision")?,
    };
    if query.auto_expand {
        if query.all {
            return Err("[INVALID_PARAMS] autoExpand 不能与 all 同时使用".into());
        }
        if query.id.is_some() || query.link_name.is_some() {
            return Err("[INVALID_PARAMS] autoExpand 不能与指定 id/linkName 同时使用".into());
        }
        if query.origin.as_deref() == Some("direct") {
            return Err("[INVALID_PARAMS] 直连目录不支持 autoExpand".into());
        }
        if query.claimable || query.unclaimed_only {
            return Err("[INVALID_PARAMS] 可认领开发席位不支持 autoExpand，请手动管理".into());
        }
        let Some(ref branch) = query.branch else {
            return Err("[INVALID_PARAMS] autoExpand 必须指定 branch".into());
        };
        if !valid_branch(branch) {
            return Err("[INVALID_PARAMS] 分支名称不合法".into());
        }
        if query.pool_id.is_none() && query.workcopy_type.is_none() {
            return Err("[INVALID_PARAMS] autoExpand 必须指定 poolId 或可唯一确定工程池的 workcopyType".into());
        }
    }
    Ok(query)
}

fn resolve_pool_for_auto_expand(m: &Model, query: &ResolveQuery) -> Result<(String, String), String> {
    let pools = m.settings["pools"].as_array().into_iter().flatten();
    if let Some(ref pid) = query.pool_id {
        for p in pools {
            if p["id"].as_str() == Some(pid.as_str()) {
                let root = normalize_root(p["root"].as_str().unwrap_or(""));
                if root.is_empty() {
                    return Err(format!("[NO_MATCHING_WORKSPACE] 工程池「{pid}」缺少路径配置"));
                }
                return Ok((pid.clone(), root));
            }
        }
        return Err(format!("[NO_MATCHING_WORKSPACE] 未找到工程池：{pid}"));
    }
    let Some(ref wct) = query.workcopy_type else {
        return Err("[INVALID_PARAMS] autoExpand 必须指定 poolId 或可唯一确定工程池的 workcopyType".into());
    };
    let wct_lower = wct.to_ascii_lowercase();
    let mut hits: Vec<(String, String)> = Vec::new();
    for p in pools {
        let Some(pid) = p["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else { continue; };
        let root = normalize_root(p["root"].as_str().unwrap_or(""));
        if root.is_empty() { continue; }
        let p_key = root_key(&root);
        let id_match = pid.eq_ignore_ascii_case(&wct_lower);
        let tag_match = {
            let tags = pool_toml_tags(&root);
            let inferred = infer_workcopy_type(&json!({"poolId": pid, "poolRoot": &root}), &tags);
            inferred.eq_ignore_ascii_case(&wct_lower)
                || tags.iter().any(|t| t.eq_ignore_ascii_case(&wct_lower))
        };
        let card_match = m.projects.iter().any(|c| {
            is_pooled(c)
                && root_key(c["poolRoot"].as_str().unwrap_or("")) == p_key
                && c["workcopyType"].as_str().is_some_and(|t| t.eq_ignore_ascii_case(&wct_lower))
        });
        if (id_match || tag_match || card_match) && !hits.iter().any(|(_, r)| root_key(r) == p_key) {
            hits.push((pid.to_owned(), root));
        }
    }
    match hits.len() {
        0 => Err(format!("[NO_MATCHING_WORKSPACE] 未找到匹配 workcopyType=「{wct}」的工程池")),
        1 => Ok(hits.remove(0)),
        _ => Err("[INVALID_PARAMS] autoExpand 无法唯一确定目标工程池，请显式指定 poolId".into()),
    }
}

fn count_total_slots_in_pool(m: &Model, pool_root: &str) -> usize {
    let p_key = root_key(pool_root);
    let cards = m.projects.iter().filter(|p| {
        is_pooled(p) && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_key
    }).count();
    let slots = m.pool_views.get(&p_key)
        .and_then(|res| res.as_ref().ok())
        .map(|list| list.len())
        .unwrap_or(0);
    cards.max(slots)
}

fn count_branch_slots_in_pool(m: &Model, pool_root: &str, branch: &str) -> usize {
    let p_key = root_key(pool_root);
    let cards = m.projects.iter().filter(|p| {
        is_pooled(p)
            && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_key
            && p["branch"].as_str() == Some(branch)
    }).count();
    let slots = m.pool_views.get(&p_key)
        .and_then(|res| res.as_ref().ok())
        .map(|list| list.iter().filter(|s| s.branch == branch).count())
        .unwrap_or(0);
    cards.max(slots)
}

fn auto_expand_branch_slug(branch: &str) -> String {
    let mut out = String::with_capacity(branch.len());
    let mut prev_dash = false;
    for ch in branch.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches(|c| c == '.' || c == '_' || c == '-');
    let slug = if trimmed.is_empty() { "slot" } else { trimmed };
    slug.chars().take(40).collect::<String>().trim_end_matches(|c| c == '.' || c == '_' || c == '-').to_owned()
}

fn next_auto_expand_link_name(m: &Model, pool_root: &str, branch: &str) -> String {
    let p_key = root_key(pool_root);
    let raw_slug = auto_expand_branch_slug(branch);
    let slug = if raw_slug.is_empty() { "slot".to_owned() } else { raw_slug };
    for n in 1..=999u32 {
        let candidate = format!("{slug}-auto-{n}");
        let cand_key = branch_dir_name(&candidate).to_lowercase();
        let card_clash = m.projects.iter().any(|p| {
            is_pooled(p)
                && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_key
                && link_name_key(p) == cand_key
        });
        let slot_clash = m.pool_views.get(&p_key)
            .and_then(|res| res.as_ref().ok())
            .is_some_and(|slots| slots.iter().any(|s| {
                !s.link_name.is_empty() && branch_dir_name(&s.link_name).to_lowercase() == cand_key
            }));
        if !card_clash && !slot_clash {
            return candidate;
        }
    }
    format!("{slug}-auto-{}", &new_copy_id()[..6])
}

fn build_auto_expand_card(
    m: &Model,
    pool_id: &str,
    pool_root: &str,
    branch: &str,
    query: &ResolveQuery,
) -> Result<Value, String> {
    let limits = pool_toml_limits(pool_root);
    if let Some(max_total) = limits.max_slots {
        let total_existing = count_total_slots_in_pool(m, pool_root);
        if total_existing >= max_total {
            return Err(format!(
                "[SLOT_LIMIT_REACHED] 工程池「{pool_id}」已有 {total_existing} 个槽位，已达全池硬上限（maxSlots={max_total}）"
            ));
        }
    }
    let effective_branch_cap = match limits.max_per_branch {
        Some(cfg_cap) if query.max_branch_slots_explicit => (query.max_branch_slots as usize).min(cfg_cap),
        Some(cfg_cap) => cfg_cap,
        None => query.max_branch_slots as usize,
    };
    let existing = count_branch_slots_in_pool(m, pool_root, branch);
    if existing >= effective_branch_cap {
        return Err(format!(
            "[SLOT_LIMIT_REACHED] 分支「{branch}」在工程池「{pool_id}」中已有 {existing} 个槽位，已达自动扩容上限（maxBranchSlots={effective_branch_cap}）"
        ));
    }
    let link_name = next_auto_expand_link_name(m, pool_root, branch);
    let copy_id = new_copy_id();
    let id = new_card_id();
    Ok(json!({
        "id": id,
        "origin": "pool",
        "poolId": pool_id,
        "poolRoot": pool_root,
        "branch": branch,
        "copyId": copy_id,
        "linkName": link_name,
        "name": link_name,
        "customName": true,
        "pinnedSlot": false,
        "claimable": false,
        "claim": Value::Null,
        "copyPending": true,
        "source": "api",
        "createdAt": now(),
        "note": "自动扩容槽位",
        "meta": {},
        "tags": query.tags,
        "buttons": json!(buttons_for_settings(&m.settings)),
        "pinned": false,
        "issue": null
    }))
}

fn resolve_matches_card(query: &ResolveQuery, card: &Value) -> bool {
    if let Some(ref id) = query.id {
        if card["id"].as_str() != Some(id.as_str()) {
            return false;
        }
    }
    if let Some(ref ln) = query.link_name {
        let ln_lower = ln.to_lowercase();
        let eff_match = effective_link_name(card).to_lowercase() == ln_lower;
        let insp_match = card["inspection"]["linkName"].as_str()
            .is_some_and(|s| s.to_lowercase() == ln_lower);
        if !eff_match && !insp_match {
            return false;
        }
    }
    if let Some(ref branch) = query.branch {
        let card_match = card["branch"].as_str() == Some(branch.as_str());
        let insp_match = card["inspection"]["branch"].as_str() == Some(branch.as_str());
        if !card_match && !insp_match {
            return false;
        }
    }
    if let Some(ref wct) = query.workcopy_type {
        let card_wct = card["workcopyType"].as_str().unwrap_or("");
        if !card_wct.eq_ignore_ascii_case(wct) {
            return false;
        }
    }
    if !query.tags.is_empty() {
        let card_tags: Vec<String> = card["tags"].as_array().into_iter().flatten()
            .chain(card["poolTags"].as_array().into_iter().flatten())
            .filter_map(Value::as_str)
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        for req_tag in &query.tags {
            let needle = req_tag.to_lowercase();
            if !card_tags.iter().any(|t| t == &needle) {
                return false;
            }
        }
    }
    if let Some(ref pid) = query.pool_id {
        if card["poolId"].as_str() != Some(pid.as_str()) {
            return false;
        }
    }
    if let Some(ref name) = query.name {
        let card_name = card["name"].as_str().unwrap_or("");
        if card_name.to_lowercase() != name.to_lowercase() {
            return false;
        }
    }
    if let Some(ref origin) = query.origin {
        if origin == "pool" && !is_pooled(card) {
            return false;
        }
        if origin == "direct" && !is_self_managed(card) {
            return false;
        }
    }
    if query.claimable && card["claimable"] != true {
        return false;
    }
    true
}

fn resolve_candidates_in_model(m: &Model, query: &ResolveQuery, verify_fs: bool) -> Result<Vec<Value>, String> {
    let mut matched: Vec<(usize, Value)> = m.projects.iter().enumerate()
        .map(|(idx, p)| (idx, full_hydrated_card_with(m, p, verify_fs)))
        .filter(|(_, card)| resolve_matches_card(query, card))
        .collect();
    if matched.is_empty() {
        return Err("[NO_MATCHING_WORKSPACE] 未找到符合条件的工程卡片".into());
    }
    if query.idle_only {
        matched.retain(|(_, card)| !is_card_occupied_for(card, &query.mode, query.holder.as_deref()));
        if matched.is_empty() {
            return Err("[WORKSPACE_BUSY] 匹配的工程当前均被占用或正在执行任务".into());
        }
    }
    if query.unclaimed_only {
        matched.retain(|(_, card)| !normalize_claim_value(card.get("claim")).is_object());
        if matched.is_empty() {
            return Err("[SEAT_OCCUPIED] 匹配的席位当前均已被占位".into());
        }
    }
    matched.sort_by_key(|(idx, card)| {
        let state_rank: u8 = match card["inspection"]["state"].as_str().unwrap_or("") {
            "ready" => 0,
            "unmounted" => 1,
            _ => 2,
        };
        let busy_rank: u8 = if is_card_occupied_for(card, &query.mode, query.holder.as_deref()) { 1 } else { 0 };
        let claimed_rank: u8 = if normalize_claim_value(card.get("claim")).is_object() { 1 } else { 0 };
        let has_explicit_link = card["linkName"].as_str().map(str::trim).is_some_and(|s| !s.is_empty());
        let link_rank: u8 = if let Some(ref q) = query.link_name {
            let exact = effective_link_name(card) == *q
                || card["inspection"]["linkName"].as_str() == Some(q.as_str());
            if exact { 0 } else if has_explicit_link { 1 } else { 2 }
        } else if has_explicit_link {
            0
        } else {
            1
        };
        let (rev_missing_rank, rev_distance): (u8, u64) = match query.target_revision {
            Some(target) => match card["inspection"]["revision"].as_u64() {
                Some(rev) => (0, rev.abs_diff(target)),
                None => (1, u64::MAX),
            },
            None => (0, 0),
        };
        let pinned_rank: u8 = if card["pinned"] == true { 0 } else { 1 };
        (state_rank, busy_rank, claimed_rank, rev_missing_rank, rev_distance, link_rank, pinned_rank, *idx)
    });
    Ok(matched.into_iter().map(|(_, card)| card).collect())
}

fn apply_inline_pool_snapshot(m: &mut Model, pool_root_str: &str, res: &Value) {
    if pool_root_str.is_empty() { return; }
    let inline_pool = if res["pool"].is_object() {
        Some(&res["pool"])
    } else if res["inspection"]["pool"].is_object() {
        Some(&res["inspection"]["pool"])
    } else if res["acquire"]["pool"].is_object() {
        Some(&res["acquire"]["pool"])
    } else {
        None
    };
    if let Some(pool_val) = inline_pool {
        if let Ok(slots) = crate::occupancy::parse_slots_value(pool_val) {
            crate::occupancy::apply_single_pool_slots(m, pool_root_str, Ok(slots));
        }
    }
}

fn execute_project_hold(state: &Shared, card_id: &str, body: &Value) -> Result<Value, String> {
    let (hold_id, owner_pid, ttl, mode, effective_label) = parse_agent_hold_params(body)?;
    let (settings_snap, card_snap, pool_root_str, hydrated_phys) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let card = m.projects.iter().find(|p| p["id"].as_str() == Some(card_id))
            .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
        if is_self_managed(card) {
            let root = normalize_root(card["root"].as_str().unwrap_or(""));
            if root.is_empty() || !Path::new(&root).is_dir() {
                return Err("[HOLD_FAILED] 直连工程目录不存在或不可访问".into());
            }
            let hydrated_direct = hydrate_project(&m, card);
            let lifecycle = build_workspace_lifecycle(&hydrated_direct, Some(&hold_id));
            return Ok(json!({
                "ok": true,
                "holdId": hold_id,
                "direct": true,
                "physicalPath": root,
                "ownerPid": owner_pid,
                "ttl": ttl,
                "mode": mode,
                "label": effective_label,
                "summary": format!("直连目录已登记 Agent 占用标识（{hold_id}，mode={mode}）"),
                "lifecycle": lifecycle,
            }));
        }
        let hydrated = hydrate_project(&m, card);
        if hydrated["inspection"]["state"].as_str() != Some("ready") {
            return Err("[WORKSPACE_UNMOUNTED] 工程尚未挂槽或未就绪，无法建立 Agent 保护".into());
        }
        let phys = hydrated["inspection"]["physicalPath"].as_str().unwrap_or("").to_owned();
        (
            m.settings.clone(),
            card.clone(),
            card["poolRoot"].as_str().unwrap_or("").to_owned(),
            phys,
        )
    };
    let req = json!({
        "action": "agent-hold",
        "holdId": hold_id,
        "ownerPid": owner_pid,
        "ttl": ttl,
        "mode": mode,
        "label": effective_label,
        "settings": settings_snap,
        "project": card_snap,
    });
    let res = crate::tasks::run_sync_action(state, req, 60)
        .map_err(|e| with_error_code("HOLD_FAILED", e))?;
    if let Ok(mut m) = state.model.lock() {
        apply_inline_pool_snapshot(&mut m, &pool_root_str, &res);
    }
    let phys = normalize_root(
        res["physicalPath"].as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&hydrated_phys)
    );
    let lifecycle = state.model.lock().ok()
        .and_then(|m| m.projects.iter().find(|p| p["id"].as_str() == Some(card_id)).map(|c| hydrate_project(&m, c)))
        .map(|hydrated| build_workspace_lifecycle(&hydrated, Some(&hold_id)))
        .unwrap_or(Value::Null);
    Ok(json!({
        "ok": true,
        "holdId": hold_id,
        "slot": res["slot"],
        "physicalPath": phys,
        "ownerPid": owner_pid,
        "ttl": res["ttl"].as_str().unwrap_or(&ttl),
        "expiresAt": res.get("expiresAt").cloned().unwrap_or(Value::Null),
        "mode": res["mode"].as_str().unwrap_or(&mode),
        "label": effective_label,
        "summary": res["summary"].as_str().unwrap_or("已建立 Agent 保护"),
        "lifecycle": lifecycle,
    }))
}

fn execute_project_unhold(state: &Shared, card_id: &str, body: &Value) -> Result<Value, String> {
    let hold_id = parse_agent_unhold_params(body)?;
    let (settings_snap, card_snap, pool_root_str) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let card = m.projects.iter().find(|p| p["id"].as_str() == Some(card_id))
            .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
        if is_self_managed(card) {
            return Ok(json!({
                "ok": true,
                "holdId": hold_id,
                "direct": true,
                "removed": false,
                "summary": format!("直连目录无需解除池保护（{hold_id}）"),
            }));
        }
        (
            m.settings.clone(),
            card.clone(),
            card["poolRoot"].as_str().unwrap_or("").to_owned(),
        )
    };
    let req = json!({
        "action": "agent-unhold",
        "holdId": hold_id,
        "settings": settings_snap,
        "project": card_snap,
    });
    let res = crate::tasks::run_sync_action(state, req, 60)
        .map_err(|e| with_error_code("HOLD_FAILED", e))?;
    if let Ok(mut m) = state.model.lock() {
        apply_inline_pool_snapshot(&mut m, &pool_root_str, &res);
    }
    Ok(json!({
        "ok": true,
        "holdId": hold_id,
        "removed": res["removed"] == true,
        "holders": res["holders"].as_array().cloned().unwrap_or_default(),
        "summary": res["summary"].as_str().unwrap_or("已解除 Agent 保护"),
    }))
}

pub fn normalize_claim_value(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return Value::Null;
    };
    let summary = obj.get("summary").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if summary.is_empty() {
        return Value::Null;
    }
    let ts = now();
    let claimed_at = obj.get("claimedAt").and_then(Value::as_u64).unwrap_or(ts);
    let updated_at = obj.get("updatedAt").and_then(Value::as_u64).unwrap_or(claimed_at);
    let tone = match obj.get("tone").and_then(Value::as_str).unwrap_or("warn").trim() {
        "info" | "ok" | "warn" | "error" => obj.get("tone").and_then(Value::as_str).unwrap().trim(),
        _ => "warn",
    };
    let mut out = serde_json::Map::new();
    out.insert("summary".into(), json!(summary));
    for key in ["detail", "ref", "owner"] {
        if let Some(val) = obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            out.insert(key.into(), json!(val));
        }
    }
    out.insert("tone".into(), json!(tone));
    out.insert("claimedAt".into(), json!(claimed_at));
    out.insert("updatedAt".into(), json!(updated_at));
    Value::Object(out)
}

/// 识别 `svn status -q` 输出中的 changelist 分组头（兼容英文及中/日/德等本地化输出），
/// 如 `--- Changelist 'ignore':`、`--- 修改列表 'ignore':`、`--- 变更列表 'ignore':`。
fn parse_svn_changelist_header(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix("--- ")?;
    let without_colon = rest.strip_suffix(':').or_else(|| rest.strip_suffix('：'))?;
    let without_closing_quote = without_colon.strip_suffix('\'')?;
    let open_quote = without_closing_quote.find('\'')?;
    let label = without_closing_quote[..open_quote].trim();
    if label.is_empty() {
        return None;
    }
    Some(without_closing_quote[open_quote + 1..].trim())
}

/// 解析 `svn status -q` 输出，忽略 `ignore` / `ignore-on-commit` changelist 区块中的条目。
pub fn parse_svn_dirty_lines(stdout: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut in_ignored_changelist = false;
    for raw in stdout.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(name) = parse_svn_changelist_header(trimmed) {
            in_ignored_changelist = name.eq_ignore_ascii_case("ignore")
                || name.eq_ignore_ascii_case("ignore-on-commit");
            continue;
        }
        if in_ignored_changelist {
            continue;
        }
        lines.push(trimmed.to_owned());
    }
    lines
}

fn resolve_vcs_bins(m: &Model) -> (String, String) {
    let pick = |id: &str, fallback: &str| -> String {
        m.deps.checked.get(id)
            .filter(|v| v["state"].as_str() == Some("ok"))
            .and_then(|v| v["path"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| fallback.to_owned())
    };
    (pick("svn", "svn"), pick("git", "git"))
}

fn check_workspace_vcs_dirty(physical_path: &str, svn_bin: &str, git_bin: &str) -> (Option<bool>, Vec<String>) {
    let trimmed = physical_path.trim();
    if trimmed.is_empty() {
        return (None, Vec::new());
    }
    let dir = Path::new(trimmed);
    if !dir.is_dir() {
        return (None, Vec::new());
    }
    if dir.join(".svn").is_dir() {
        let mut cmd = std::process::Command::new(svn_bin);
        cmd.env("LC_ALL", "C").env("LANG", "C").env("LANGUAGE", "en");
        cmd.args(["status", "-q", trimmed]);
        match crate::deps::run(cmd, std::time::Duration::from_secs(30), &|| false, &mut || {}) {
            Ok(done) if done.success => {
                let dirty_lines = parse_svn_dirty_lines(&done.stdout);
                let is_dirty = !dirty_lines.is_empty();
                return (Some(is_dirty), dirty_lines.into_iter().take(20).collect());
            }
            _ => return (None, Vec::new()),
        }
    }
    if dir.join(".git").exists() {
        let mut cmd = std::process::Command::new(git_bin);
        cmd.args(["-C", trimmed, "status", "--porcelain"]);
        match crate::deps::run(cmd, std::time::Duration::from_secs(30), &|| false, &mut || {}) {
            Ok(done) if done.success => {
                let dirty_lines: Vec<String> = done.stdout.lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                let is_dirty = !dirty_lines.is_empty();
                return (Some(is_dirty), dirty_lines.into_iter().take(20).collect());
            }
            _ => return (None, Vec::new()),
        }
    }
    (None, Vec::new())
}

#[derive(Default)]
struct ClaimPatch {
    summary: Option<String>,
    detail: Option<Option<String>>,
    reference: Option<Option<String>>,
    owner: Option<Option<String>>,
    tone: Option<String>,
}

impl ClaimPatch {
    fn is_empty(&self) -> bool {
        self.summary.is_none()
            && self.detail.is_none()
            && self.reference.is_none()
            && self.owner.is_none()
            && self.tone.is_none()
    }
}

fn parse_claim_optional_line(body: &Value, key: &str, max_chars: usize) -> Result<Option<Option<String>>, String> {
    let Some(val) = body.get(key) else { return Ok(None); };
    if val.is_null() {
        return Ok(Some(None));
    }
    let Some(s) = val.as_str() else {
        return Err(format!("[INVALID_PARAMS] 字段 {key} 须为字符串或 null"));
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(Some(None));
    }
    if trimmed.chars().count() > max_chars || trimmed.chars().any(char::is_control) {
        return Err(format!("[INVALID_PARAMS] 字段 {key} 须为不超过 {max_chars} 字符且不含控制字符的文本"));
    }
    Ok(Some(Some(trimmed.to_owned())))
}

fn parse_claim_fields(body: &Value, require_summary: bool) -> Result<ClaimPatch, String> {
    let mut patch = ClaimPatch::default();
    match body.get("summary") {
        None | Some(Value::Null) => {
            if require_summary {
                return Err("[INVALID_PARAMS] 缺少占位说明 summary".into());
            }
        }
        Some(v) => {
            let Some(s) = v.as_str() else {
                return Err("[INVALID_PARAMS] 字段 summary 须为字符串".into());
            };
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control) {
                return Err("[INVALID_PARAMS] 字段 summary 须为 1..=200 字符且不含控制字符的文本".into());
            }
            patch.summary = Some(trimmed.to_owned());
        }
    }
    if let Some(val) = body.get("detail") {
        if val.is_null() {
            patch.detail = Some(None);
        } else {
            let Some(s) = val.as_str() else {
                return Err("[INVALID_PARAMS] 字段 detail 须为字符串或 null".into());
            };
            let trimmed = s.trim();
            if trimmed.is_empty() {
                patch.detail = Some(None);
            } else if trimmed.chars().count() > 2000 || trimmed.contains('\0') {
                return Err("[INVALID_PARAMS] 字段 detail 须不超过 2000 字符且不含空字符".into());
            } else {
                patch.detail = Some(Some(trimmed.to_owned()));
            }
        }
    }
    patch.reference = parse_claim_optional_line(body, "ref", 500)?;
    patch.owner = parse_claim_optional_line(body, "owner", 120)?;
    if let Some(val) = body.get("tone") {
        if val.is_null() {
            if require_summary {
                patch.tone = Some("warn".into());
            }
        } else {
            let Some(s) = val.as_str() else {
                return Err("[INVALID_PARAMS] 字段 tone 须为字符串".into());
            };
            let trimmed = s.trim();
            if trimmed.is_empty() {
                if require_summary {
                    patch.tone = Some("warn".into());
                }
            } else if matches!(trimmed, "warn" | "info" | "ok" | "error") {
                patch.tone = Some(trimmed.to_owned());
            } else {
                return Err("[INVALID_PARAMS] 字段 tone 仅支持 warn/info/ok/error".into());
            }
        }
    } else if require_summary {
        patch.tone = Some("warn".into());
    }
    Ok(patch)
}

fn opt_bool_default(body: &Value, key: &str, default: bool) -> Result<bool, String> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err(format!("[INVALID_PARAMS] 字段 {key} 须为布尔值")),
    }
}

fn card_physical_path_for_dirty_check(card: &Value) -> String {
    card["inspection"]["physicalPath"].as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| card["inspection"]["path"].as_str().filter(|s| !s.trim().is_empty()))
        .or_else(|| if is_self_managed(card) { card["root"].as_str().filter(|s| !s.trim().is_empty()) } else { None })
        .unwrap_or("")
        .to_owned()
}

fn format_dirty_error(label: &str, phys: &str, sample: &[String]) -> String {
    let preview = sample.iter().take(10).cloned().collect::<Vec<_>>().join("\n  ");
    if preview.is_empty() {
        format!("[WORKSPACE_DIRTY] 席位「{label}」（{phys}）存在未提交改动，请确认后传 force=true")
    } else {
        format!("[WORKSPACE_DIRTY] 席位「{label}」（{phys}）存在未提交改动：\n  {preview}\n请先处理改动，或确认后传 force=true")
    }
}

fn execute_project_claim(state: &Shared, card_id: &str, body: &Value) -> Result<Value, String> {
    let patch = parse_claim_fields(body, true)?;
    let force = opt_bool_default(body, "force", false)?;
    let check_dirty = opt_bool_default(body, "checkDirty", true)?;

    let (label, phys, svn_bin, git_bin) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let raw_card = m.projects.iter().find(|p| p["id"].as_str() == Some(card_id))
            .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
        let hydrated = hydrate_project(&m, raw_card);
        let existing_claim = normalize_claim_value(raw_card.get("claim"));
        let label = raw_card["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(card_id).to_owned();
        if !force && existing_claim.is_object() {
            let cur_summary = existing_claim["summary"].as_str().unwrap_or("");
            return Err(format!("[SEAT_OCCUPIED] 席位「{label}」当前已被占位：「{cur_summary}」。如需强制接管请确认后传 force=true"));
        }
        let phys = card_physical_path_for_dirty_check(&hydrated);
        let (svn_bin, git_bin) = resolve_vcs_bins(&m);
        (label, phys, svn_bin, git_bin)
    };

    if check_dirty && !force && !phys.is_empty() {
        let (dirty, sample) = check_workspace_vcs_dirty(&phys, &svn_bin, &git_bin);
        if dirty == Some(true) {
            return Err(format_dirty_error(&label, &phys, &sample));
        }
    }

    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
    let Some(idx) = m.projects.iter().position(|p| p["id"].as_str() == Some(card_id)) else {
        return Err("[PROJECT_NOT_FOUND] 工程不存在".into());
    };
    let existing_claim = normalize_claim_value(m.projects[idx].get("claim"));
    if !force && existing_claim.is_object() {
        let cur_summary = existing_claim["summary"].as_str().unwrap_or("");
        return Err(format!("[SEAT_OCCUPIED] 席位「{label}」当前已被占位：「{cur_summary}」。如需强制接管请确认后传 force=true"));
    }
    let ts = now();
    let mut claim_obj = serde_json::Map::new();
    claim_obj.insert("summary".into(), json!(patch.summary.unwrap()));
    if let Some(Some(v)) = patch.detail { claim_obj.insert("detail".into(), json!(v)); }
    if let Some(Some(v)) = patch.reference { claim_obj.insert("ref".into(), json!(v)); }
    if let Some(Some(v)) = patch.owner { claim_obj.insert("owner".into(), json!(v)); }
    claim_obj.insert("tone".into(), json!(patch.tone.unwrap_or_else(|| "warn".into())));
    claim_obj.insert("claimedAt".into(), json!(ts));
    claim_obj.insert("updatedAt".into(), json!(ts));
    let claim = Value::Object(claim_obj);
    m.projects[idx]["claim"] = claim.clone();
    persist(state, &m)?;
    let project = hydrate_project(&m, &m.projects[idx]);
    Ok(json!({
        "ok": true,
        "action": "claim",
        "projectId": card_id,
        "claim": claim,
        "project": project,
    }))
}

fn execute_project_claim_update(state: &Shared, card_id: &str, body: &Value) -> Result<Value, String> {
    let patch = parse_claim_fields(body, false)?;
    if patch.is_empty() {
        return Err("[INVALID_PARAMS] 至少提供一个待更新字段（summary/detail/ref/owner/tone）".into());
    }
    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
    let Some(idx) = m.projects.iter().position(|p| p["id"].as_str() == Some(card_id)) else {
        return Err("[PROJECT_NOT_FOUND] 工程不存在".into());
    };
    let mut claim = normalize_claim_value(m.projects[idx].get("claim"));
    let Some(obj) = claim.as_object_mut() else {
        return Err("[NOT_CLAIMED] 该席位当前没有占位描述，请先执行 claim".into());
    };
    if let Some(s) = patch.summary {
        obj.insert("summary".into(), json!(s));
    }
    if let Some(detail) = patch.detail {
        match detail {
            Some(v) => { obj.insert("detail".into(), json!(v)); }
            None => { obj.remove("detail"); }
        }
    }
    if let Some(reference) = patch.reference {
        match reference {
            Some(v) => { obj.insert("ref".into(), json!(v)); }
            None => { obj.remove("ref"); }
        }
    }
    if let Some(owner) = patch.owner {
        match owner {
            Some(v) => { obj.insert("owner".into(), json!(v)); }
            None => { obj.remove("owner"); }
        }
    }
    if let Some(tone) = patch.tone {
        obj.insert("tone".into(), json!(tone));
    }
    obj.insert("updatedAt".into(), json!(now()));
    m.projects[idx]["claim"] = claim.clone();
    persist(state, &m)?;
    let project = hydrate_project(&m, &m.projects[idx]);
    Ok(json!({
        "ok": true,
        "action": "update",
        "projectId": card_id,
        "claim": claim,
        "project": project,
    }))
}

fn execute_project_unclaim(state: &Shared, card_id: &str, body: &Value) -> Result<Value, String> {
    let force = opt_bool_default(body, "force", false)?;
    let check_dirty = opt_bool_default(body, "checkDirty", true)?;

    let (label, phys, svn_bin, git_bin) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let raw_card = m.projects.iter().find(|p| p["id"].as_str() == Some(card_id))
            .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
        let hydrated = hydrate_project(&m, raw_card);
        let label = raw_card["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(card_id).to_owned();
        let phys = card_physical_path_for_dirty_check(&hydrated);
        let (svn_bin, git_bin) = resolve_vcs_bins(&m);
        (label, phys, svn_bin, git_bin)
    };

    if check_dirty && !force && !phys.is_empty() {
        let (dirty, sample) = check_workspace_vcs_dirty(&phys, &svn_bin, &git_bin);
        if dirty == Some(true) {
            return Err(format_dirty_error(&label, &phys, &sample));
        }
    }

    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
    let Some(idx) = m.projects.iter().position(|p| p["id"].as_str() == Some(card_id)) else {
        return Err("[PROJECT_NOT_FOUND] 工程不存在".into());
    };
    let was_claimed = normalize_claim_value(m.projects[idx].get("claim")).is_object();
    m.projects[idx]["claim"] = Value::Null;
    persist(state, &m)?;
    let project = hydrate_project(&m, &m.projects[idx]);
    Ok(json!({
        "ok": true,
        "action": "unclaim",
        "projectId": card_id,
        "wasClaimed": was_claimed,
        "project": project,
    }))
}

/// 卡片规范化（不增删）：历史 local/git 卡平滑升级为统一的直连绑定 origin="direct"（保留原 id 与 inspection，补齐 vcs）；
/// 池化与任务副本卡按池根重新绑定 poolId、清掉过时的 issue 与持久化 inspection；同时清理已断代的 kind 字段。
pub fn sync_projects(settings: &Value, projects: &[Value]) -> Vec<Value> {
    let pools = settings["pools"].as_array().cloned().unwrap_or_default();
    let mut next: Vec<Value> = vec![];
    for project in projects {
        let mut p = project.clone();
        if let Some(map) = p.as_object_mut() { map.remove("kind"); }
        if next.iter().any(|x| x["id"] == p["id"]) { continue; }
        if is_self_managed(&p) {
            let old_origin = p["origin"].as_str().unwrap_or("").to_owned();
            p["origin"] = json!("direct");
            if !p["inspection"].is_object() {
                p["inspection"] = json!({"state": "unchecked", "reason": "尚未检查"});
            }
            if p["inspection"]["vcs"].as_str().unwrap_or("").is_empty() {
                if old_origin == "git" { p["inspection"]["vcs"] = json!("git"); }
                else if old_origin == "local" { p["inspection"]["vcs"] = json!("svn"); }
            }
            let root = normalize_root(p["root"].as_str().unwrap_or(""));
            p["issue"] = if Path::new(&root).is_dir() { Value::Null } else { json!("目录不存在或不可访问（盘未挂载或已移走）；不再需要的话可以移除") };
            p["root"] = json!(root);
            if !p["note"].is_string() { p["note"] = json!(""); }
            if !p["meta"].is_object() { p["meta"] = json!({}); }
            p["claimable"] = json!(p["claimable"] == true);
            p["claim"] = normalize_claim_value(p.get("claim"));
            next.push(p);
            continue;
        }
        if let Some(map) = p.as_object_mut() { map.remove("inspection"); }
        let root = normalize_root(p["poolRoot"].as_str().unwrap_or(""));
        p["poolRoot"] = json!(root);
        let was_copy = p["origin"] == "copy";
        p["origin"] = json!("pool");
        if was_copy {
            if !p["pinnedSlot"].is_boolean() { p["pinnedSlot"] = json!(true); }
            if !p["customName"].is_boolean() { p["customName"] = json!(true); }
            if p["linkName"].as_str().map(str::trim).unwrap_or("").is_empty() {
                let n = p["name"].as_str().map(str::trim).unwrap_or("");
                let br = p["branch"].as_str().unwrap_or("");
                let cid = card_copy_id(&p);
                let ln = if !n.is_empty() && valid_link_name(n) { n.to_owned() } else { fallback_copy_link_name(br, &cid) };
                p["linkName"] = json!(ln);
            }
        } else if !p["pinnedSlot"].is_boolean() {
            p["pinnedSlot"] = json!(false);
        }
        // 清理或修复历史非 ASCII linkName，确保硬限制规则一致。
        if let Some(existing_ln) = p["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned) {
            if !valid_link_name(&existing_ln) {
                let cid = card_copy_id(&p);
                if !cid.is_empty() {
                    let br = p["branch"].as_str().unwrap_or("");
                    p["linkName"] = json!(fallback_copy_link_name(br, &cid));
                } else if let Some(map) = p.as_object_mut() {
                    map.remove("linkName");
                }
            }
        }
        let same_root = |pool: &Value| root_key(pool["root"].as_str().unwrap_or("")) == root_key(&root);
        // 先按 poolId 找；池被删除后又以相同根目录重新登记时，按根目录重新绑定。
        let pool = pools.iter().find(|pool| pool["id"] == p["poolId"] && same_root(pool))
            .or_else(|| pools.iter().find(|pool| same_root(pool)));
        if let Some(pool) = pool { p["poolId"] = pool["id"].clone(); }
        p["issue"] = if pool.is_none() && !was_copy { json!("所属工程池已从设置中移除或改了根目录") } else { Value::Null };
        if !p["note"].is_string() { p["note"] = json!(""); }
        if !p["meta"].is_object() { p["meta"] = json!({}); }
        p["claimable"] = json!(p["claimable"] == true);
        p["claim"] = normalize_claim_value(p.get("claim"));
        next.push(p);
    }
    next
}

pub(crate) fn sync_model(m: &mut Model) -> Vec<String> {
    m.projects = sync_projects(&m.settings, &m.projects);
    vec![]
}
pub fn persist(state: &State, model: &Model) -> Result<(), String> {
    // 池化卡 / 任务副本卡状态由池引擎快照实时派生，projects.json 仅保存身份与用户配置，杜绝双写漂移。
    let stored_projects: Vec<Value> = model.projects.iter().map(|p| {
        let mut item = p.clone();
        if is_pooled(&item) {
            if let Some(map) = item.as_object_mut() { map.remove("inspection"); }
        }
        item
    }).collect();
    atomic_json(&state.home.join("projects.json"), &json!(stored_projects))?;
    atomic_json(&state.home.join("tasks.json"), &json!(model.tasks))?;
    atomic_json(&state.home.join("sessions.json"), &json!(model.sessions))
}
pub fn show(state: &State) {
    state.host.show_window();
}

fn current_hostname() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    #[cfg(not(windows))]
    if let Ok(val) = fs::read_to_string("/etc/hostname") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    "unknown".to_owned()
}

pub fn health_payload(state: &State) -> Value {
    let mode = state.host.mode();
    let is_desktop = mode == crate::host::HostMode::Desktop;
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    json!({
        "ok": true,
        "name": "FiLauncher",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": platform,
        "mode": mode.as_str(),
        "hostname": current_hostname(),
        "capabilities": {
            "desktop": is_desktop,
            "guiLaunch": is_desktop,
            "openDirectory": is_desktop,
            "palette": is_desktop,
            "updater": is_desktop,
            "depsInstall": crate::deps::install_supported(),
            "occupancy": is_desktop && cfg!(windows),
        }
    })
}

/// 级联删除一个应用：从应用配置、其他工具链步骤、参数提供器引用、项目集挂接、每个工程卡片的按钮中清掉该 ID。
/// 返回是否原本存在这个应用。调用方落盘前先确认 ID 合法且未被定时任务直接引用。
fn remove_app(model: &mut Model, app_id: &str) -> bool {
    let settings = &mut model.settings;
    let existed = settings["apps"].as_array().is_some_and(|apps| apps.iter().any(|a| a["id"]==app_id));
    if let Some(apps)=settings["apps"].as_array_mut() {
        apps.retain(|a| a["id"]!=app_id);
        for app in apps.iter_mut() {
            if let Some(defs) = app["paramDefs"].as_array_mut() {
                for def in defs.iter_mut() {
                    if def["provider"].as_str() == Some(app_id) {
                        if let Some(map) = def.as_object_mut() { map.remove("provider"); }
                    }
                }
            }
            if let Some(steps) = app["steps"].as_array_mut() {
                steps.retain(|step| crate::chains::step_id(step).ok() != Some(app_id));
            }
        }
    }
    if let Some(v) = model.param_history["values"].as_object_mut() { v.remove(app_id); }
    if let Some(v) = model.param_history["lastRun"].as_object_mut() { v.remove(app_id); }
    if let Some(by_proj) = model.param_history["lastRunByProject"].as_object_mut() {
        for proj_map in by_proj.values_mut().filter_map(Value::as_object_mut) {
            proj_map.remove(app_id);
        }
    }
    if let Some(sets)=settings["sets"].as_array_mut() {
        for set in sets.iter_mut().filter(|s| s.is_object()) {
            if let Some(buttons)=set["buttons"].as_array_mut() { buttons.retain(|b| b.as_str()!=Some(app_id)); }
        }
    }
    if let Some(schedules)=settings["schedules"].as_array_mut() {
        schedules.retain(|sched| sched["toolId"].as_str() != Some(app_id));
    }
    if let Some(pools)=settings["pools"].as_array_mut() {
        for pool in pools.iter_mut().filter(|p| p.is_object()) {
            if pool["prepareTool"].as_str() == Some(app_id) {
                if let Some(map) = pool.as_object_mut() { map.remove("prepareTool"); }
            }
            if let Some(hooks) = pool["postMountTools"].as_array_mut() {
                hooks.retain(|h| h.as_str() != Some(app_id));
            }
        }
    }
    for project in &mut model.projects {
        if let Some(buttons)=project["buttons"].as_array_mut() { buttons.retain(|b| b.as_str()!=Some(app_id)); }
    }
    existed
}
pub fn dispatch(state: &Shared, method: &str, route: &str, body: Value, source: &str) -> Result<Value, String> {
    let (route_path, route_query) = route.split_once('?').unwrap_or((route, ""));
    let query_params = if route_query.is_empty() { std::collections::HashMap::new() } else { parse_query_params(route_query) };
    if route_path == "/api/health" && method == "GET" { return Ok(health_payload(state)); }
    if route_path == "/api/agent/catalog" && method == "GET" {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let pid = query_params.get("projectId").map(String::as_str);
        let q = query_params.get("q").map(String::as_str);
        let kind_f = query_params.get("kind").map(String::as_str).filter(|s| !s.is_empty());
        if let Some(k) = kind_f {
            if k != "engine" && k != "tool" {
                return Err("[INVALID_PARAMS] kind 仅支持 engine 或 tool".into());
            }
        }
        return build_agent_catalog(&m, pid, q, kind_f);
    }
    if let Some(target_id) = route_path.strip_prefix("/api/agent/describe/").filter(|_| method == "GET") {
        let decoded = percent_decode(target_id).trim().to_owned();
        if decoded.is_empty() {
            return Err("[INVALID_PARAMS] 缺少工具或引擎原语 ID".into());
        }
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let pid = query_params.get("projectId").map(String::as_str);
        return build_agent_describe(&m, &decoded, pid);
    }
    let handled = crate::tool_source::dispatch(state, method, route, body.clone())?;
    if !handled.is_null() { return Ok(handled); }
    let handled_skills = crate::skills::dispatch(state, method, route_path, body.clone())?;
    if !handled_skills.is_null() { return Ok(handled_skills); }
    if route == "/api/show" && method == "POST" { show(state); return Ok(json!({"ok":true})); }
    if route == "/api/settings" {
        if method=="GET" { return Ok(state.model.lock().map_err(|_|"状态锁异常")?.settings.clone()); }
        if method=="PUT" {
            let mut body=body; normalize_settings(&mut body); validate_settings(&body)?;
            let (previous, prev_skill_targets) = {
                let m = state.model.lock().map_err(|_|"状态锁异常")?;
                (m.settings["palette"].clone(), crate::skills::target_ids(&m.settings))
            };
            let next_skill_targets = crate::skills::target_ids(&body);
            // 注册快捷键要回到主线程执行，这里不能持有状态锁：主线程上的其他命令也要拿这把锁，会互等。
            state.host.palette_on_save(&previous,&body["palette"])?;
            let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
            if let Err(error)=atomic_json(&state.home.join("settings.json"),&body) {
                drop(m); let _=state.host.palette_apply(&previous);
                return Err(error);
            }
            m.settings=body;
            let problems=sync_model(&mut m);
            persist(state,&m)?;
            drop(m);
            state.gate.notify_limits_changed();
            crate::deps::start_check(state);
            crate::skills::reconcile_target_diff(state, &prev_skill_targets, &next_skill_targets);
            return Ok(json!({"ok":true,"problems":problems}));
        }
    }
    if route=="/api/concurrency" && method=="GET" {
        let settings=state.model.lock().map_err(|_|"状态锁异常")?.settings.clone();
        return Ok(state.gate.view(&settings));
    }
    // 删除应用：同时清理设置里的应用本身、项目集挂接、其他工具链步骤、以及每个工程卡片上的按钮。
    if let Some(app_id)=route.strip_prefix("/api/settings/apps/").filter(|_| method=="DELETE") {
        if !app_id.chars().all(|c| c.is_ascii_lowercase()||c.is_ascii_digit()||c=='-') || app_id.is_empty() {
            return Err("应用 ID 不合法".into());
        }
        let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
        if let Some(sched) = m.settings["schedules"].as_array().into_iter().flatten()
            .find(|s| s["toolId"].as_str() == Some(app_id))
        {
            let sname = sched["label"].as_str().filter(|s| !s.is_empty())
                .or_else(|| sched["id"].as_str()).unwrap_or("定时任务");
            return Err(format!("该工具正被定时任务「{sname}」使用，请先在定时任务中更换执行工具后再删除"));
        }
        // 设置与工程卡片（projects.json）一起清理，删掉后各处都不再有这个应用的引用。
        if !remove_app(&mut m,app_id) { return Err("应用不存在".into()); }
        atomic_json(&state.home.join("settings.json"),&m.settings)?;
        let _ = atomic_json(&state.home.join("param-history.json"), &m.param_history);
        persist(state,&m)?;
        return Ok(json!({"ok":true,"id":app_id}));
    }
    if route=="/api/palette" && method=="GET" {
        let settings=state.model.lock().map_err(|_|"状态锁异常")?.settings.clone();
        return Ok(state.host.palette_status(&settings));
    }
    if let Some(rest) = route.strip_prefix("/api/pools/") {
        if let Some(id) = rest.strip_suffix("/slots-admin") {
            return crate::slots_admin::dispatch(state, method, id, body);
        }
        if method == "POST" {
            if let Some(id) = rest.strip_suffix("/shrink") {
                return crate::slots_admin::shrink_pool(state, id, body);
            }
        }
        if method == "GET" {
            if let Some(id) = rest.strip_suffix("/slots") {
                let (root, engine) = {
                    let m = state.model.lock().map_err(|_| "状态锁异常")?;
                    let pool = m.settings["pools"].as_array().and_then(|a| a.iter().find(|p| p["id"] == id));
                    let root = pool.and_then(|p| p["root"].as_str()).unwrap_or("").to_owned();
                    if root.is_empty() { return Err("工程池不存在".into()); }
                    (root, crate::occupancy::Engine::from_model(&m.settings, &m.deps.checked))
                };
                let slots = crate::occupancy::slot_list(&engine, &root)?;
                if let Ok(mut m) = state.model.lock() {
                    if crate::occupancy::apply_single_pool_slots(&mut m, &root, Ok(slots.clone())) {
                        let _ = persist(state, &m);
                    }
                }
                return Ok(json!(slots.iter().map(|s| json!({"id":s.id,"branch":s.branch,"copy":s.copy,"path":s.path,"holds":s.holds,
                    "linkName": s.link_name})).collect::<Vec<_>>()));
            }
        }
    }
    if route=="/api/schedules" && method=="GET" { return crate::scheduler::view(state); }
    if let Some(id) = route.strip_prefix("/api/schedules/").and_then(|r| r.strip_suffix("/run")).filter(|_| method == "POST") {
        return crate::scheduler::manual(state, id);
    }
    if route == "/api/param-history" {
        if method == "GET" {
            return Ok(state.model.lock().map_err(|_| "状态锁异常")?.param_history.clone());
        }
        if method == "POST" {
            let tool_id = body["toolId"].as_str().unwrap_or("").trim();
            let project_id = body["projectId"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let values = body["values"].as_object().ok_or("缺少参数值对象 values")?;
            if tool_id.is_empty() || tool_id.len() > 64 { return Err("toolId 不合法".into()); }
            let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
            if record_param_history(&mut m.param_history, tool_id, project_id, values, now_ms()) {
                atomic_json(&state.home.join("param-history.json"), &m.param_history)?;
            }
            return Ok(m.param_history.clone());
        }
    }
    if route == "/api/param-options" && method == "POST" {
        let provider_id = body["providerId"].as_str().unwrap_or("").trim().to_owned();
        if provider_id.is_empty() { return Err("缺少 providerId".into()); }
        let provider_params = body["providerParams"].as_str().unwrap_or("").to_owned();
        let project_root = body["projectRoot"].as_str().unwrap_or("").trim().to_owned();
        let force = body["force"] == true;
        let (settings, project) = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            let exists = m.settings["apps"].as_array().is_some_and(|a| a.iter().any(|x| x["id"] == provider_id));
            if !exists { return Err(format!("动态参数提供器「{provider_id}」不存在")); }
            let project = body["projectId"].as_str()
                .and_then(|pid| m.projects.iter().find(|p| p["id"] == pid).cloned())
                .unwrap_or(Value::Null);
            (m.settings.clone(), project)
        };
        let req = json!({
            "action": "param-options",
            "settings": settings,
            "project": project,
            "projectRoot": project_root,
            "providerId": provider_id,
            "providerParams": provider_params,
        });
        return crate::tasks::run_param_options(state, req, force);
    }
    // 脱离工程卡片独立运行工具（或运行时动态指定工程/目录）：不再受项目集卡片按钮挂接约束。
    if let Some(rest) = route.strip_prefix("/api/apps/") {
        let parts = rest.split('/').collect::<Vec<_>>();
        if parts.len() == 2 && method == "POST" && matches!(parts[1], "run" | "preview") {
            let app_id = parts[0];
            let preview = parts[1] == "preview";
            let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
            let profile = m.settings["apps"].as_array()
                .and_then(|a| a.iter().find(|x| x["id"] == app_id).cloned())
                .ok_or("[TOOL_NOT_ALLOWED] 工具不存在或未配置")?;
            if crate::chains::is_provider(&profile) {
                return Err("[TOOL_NOT_ALLOWED] 参数提供器仅用于动态参数候选，不能直接执行".into());
            }
            let label = profile["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(app_id).to_owned();
            check_external_tool_allowed(source, &body, &profile, &label)?;
            let is_chain = crate::chains::is_chain(&profile);
            let project_id = body["projectId"].as_str().unwrap_or("").trim().to_owned();
            let project_root = body["projectRoot"].as_str().unwrap_or("").trim().to_owned();
            let target_project = if !project_id.is_empty() {
                let proj = m.projects.iter().find(|p| p["id"] == project_id).cloned().ok_or("[PROJECT_NOT_FOUND] 指定的目标工程不存在")?;
                if crate::domain::is_pooled(&proj) && proj["copyPending"] == true {
                    return Err("独立槽位尚未就绪，请等待分配完成、点挂槽或移除卡片".into());
                }
                Some(proj)
            } else {
                None
            };
            if target_project.is_none() {
                if !project_root.is_empty() {
                    if !absolute_root(&project_root) {
                        return Err("目标目录必须是绝对路径".into());
                    }
                } else if effective_project_target_in(&m.settings, &profile) == "required" {
                    return Err(format!("「{label}」需要指定目标工程或目录才能运行"));
                }
            }
            let req_lock_policy = body["lockPolicy"].as_str().map(str::trim).filter(|s| !s.is_empty());
            if let Some(lp) = req_lock_policy {
                crate::lock_guard::validate_policy_field(&label, Some(&json!(lp)))?;
            }
            let pv_obj = if let Some(pv) = body.get("paramValues").filter(|v| !v.is_null()) {
                let obj = pv.as_object().ok_or("paramValues 必须是键值对象")?;
                if obj.len() > 64 || !obj.values().all(|v| v.is_string()) {
                    return Err("paramValues 的键值必须全部为字符串".into());
                }
                Some(obj.clone())
            } else {
                None
            };
            let expanded_chain_steps = if is_chain {
                Some(crate::chains::flatten_chain_steps(&m.settings, app_id, pv_obj.as_ref(), req_lock_policy, true)?)
            } else {
                None
            };
            let virtual_project = json!({
                "id": format!("tool:{app_id}"),
                "origin": "tool",
                "name": label,
                "branch": "",
                "root": if project_root.is_empty() { Value::Null } else { json!(normalize_root(&project_root)) },
            });
            let project_val = target_project.clone().unwrap_or(virtual_project);
            let mut request = json!({
                "action": if preview { "preview-app" } else { "run-app" },
                "settings": m.settings,
                "project": project_val,
                "profile": profile,
                "projectRoot": if target_project.is_some() || project_root.is_empty() { String::new() } else { normalize_root(&project_root) },
                "approvedSlot": body["approvedSlot"].as_str().filter(|s| !s.is_empty() && s.len() <= 32),
                "approvedPath": body["approvedPath"].as_str().filter(|s| !s.is_empty() && s.len() <= 1024),
                "force": body["force"] == true,
                "recoverLock": body["recoverLock"] == true,
                "recoverLockOnly": body["recoverLockOnly"] == true,
            });
            if let Some(steps) = expanded_chain_steps {
                let steps_val = Value::Array(steps);
                let agg_mutex = crate::chains::aggregated_mutex_for_steps(&m.settings, &steps_val);
                request["steps"] = steps_val;
                request["mutex"] = json!(agg_mutex);
                if preview {
                    request["pipelinePreview"] = json!(true);
                } else {
                    request["pipeline"] = json!(true);
                    request["failFast"] = json!(true);
                }
            }
            if let Some(lp) = req_lock_policy {
                request["lockPolicy"] = json!(lp);
            }
            if let Some(resume_idx) = body["resumeFromStep"].as_u64() {
                request["resumeFromStep"] = json!(resume_idx);
            }
            if let Some(proj) = &target_project {
                if proj["origin"] != "copy" {
                    request["retryBody"] = json!({"projectId": project_id, "paramValues": body["paramValues"]});
                }
            }
            if let Some(obj) = pv_obj {
                request["paramValues"] = Value::Object(obj.clone());
                let pid_opt = if !project_id.is_empty() { Some(project_id.as_str()) } else { None };
                if !preview && record_param_history(&mut m.param_history, app_id, pid_opt, &obj, now_ms()) {
                    let _ = atomic_json(&state.home.join("param-history.json"), &m.param_history);
                }
            }
            if !preview {
                let mut rerun_body = serde_json::Map::new();
                if !project_id.is_empty() { rerun_body.insert("projectId".into(), json!(project_id)); }
                else if !project_root.is_empty() { rerun_body.insert("projectRoot".into(), json!(normalize_root(&project_root))); }
                if let Some(pv) = body.get("paramValues").filter(|v| v.is_object()) {
                    rerun_body.insert("paramValues".into(), pv.clone());
                }
                request["rerun"] = json!({"route": format!("/api/apps/{app_id}/run"), "body": Value::Object(rerun_body)});
            }
            drop(m);
            return crate::tasks::start(state, request);
        }
    }
    if method == "POST" && matches!(route, "/api/copies" | "/api/copies/plan" | "/api/copies/candidates") {
        let action = match route { "/api/copies" => "copy-create", "/api/copies/plan" => "copy-plan", _ => "copy-candidates" };
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let mut project = copy_target(&m.settings, &body, action, source)?;
        let retry_card = body.get("retryCardId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        if action == "copy-create" {
            let p_root = root_key(project["poolRoot"].as_str().unwrap_or(""));
            let p_link = link_name_key(&project);
            if !p_link.is_empty() {
                if let Some(dup) = m.projects.iter().find(|p| is_pooled(p)
                    && !same_named_copy(p, &project)
                    && retry_card != p["id"].as_str()
                    && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
                    && link_name_key(p) == p_link)
                {
                    let dname = dup["name"].as_str().unwrap_or("");
                    let eln = effective_link_name(&project);
                    return Err(format!("该工程池里已经存在入口名「{eln}」的卡片（{dname}），请修改显示名称以区分独立入口"));
                }
            }
            // 「立即分配槽位」失败后的 copyPending 卡可能还没有 copyId：重试时直接复用这张卡，
            // 保留卡片身份/顺序/备注，仅补齐本次目标的名称、独立入口、槽位策略与新 copyId，不再新建卡。
            if let Some(card_id) = retry_card {
                if let Some(pending) = m.projects.iter().find(|p| p["id"] == card_id
                    && p["copyPending"] == true && is_pooled(p)
                    && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
                    && p["branch"] == project["branch"]).cloned() {
                    let mut reused = pending;
                    for key in ["name", "linkName", "customName", "pinnedSlot", "copyId", "origin", "note"] {
                        if !project[key].is_null() { reused[key] = project[key].clone(); }
                    }
                    project = reused;
                }
            }
        }
        let revision = match body.get("revision") {
            None | Some(Value::Null) => None,
            Some(Value::Number(n)) => n.as_u64().filter(|n| *n > 0 && *n <= u32::MAX as u64),
            Some(Value::String(s)) => s.trim().parse::<u64>().ok().filter(|n| *n > 0 && *n <= u32::MAX as u64),
            _ => None,
        };
        let mut request = json!({"action":action,"project":project,"settings":m.settings,"forCopy":body["purpose"] != "open","revision":revision,
            "approvedSlot":body["approvedSlot"].as_str().filter(|s| !s.is_empty() && s.len()<=32),
            "approvedPath":body["approvedPath"].as_str().filter(|s| !s.is_empty() && s.len()<=1024)});
        if action == "copy-plan" {
            if let Some(copy) = body.get("planCopy").and_then(Value::as_str).map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 32 && valid_branch(s)) {
                request["planCopy"] = json!(copy);
            }
            if request["forCopy"] == true && body["name"].is_string() && !request["planCopy"].is_string() {
                let mut target = project.clone();
                target["name"] = json!(copy_name(&body["name"])?);
                if let Some(existing) = m.projects.iter().find(|p| same_named_copy(p, &target)) { request["planCopy"] = existing["copyId"].clone(); }
            }
        }
        drop(m);
        return crate::tasks::start(state, request);
    }
    if route=="/api/projects" {
        let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
        if method=="GET" {
            let grace=crate::occupancy::grace_ms(&m.settings);
            return Ok(json!(m.projects.iter().map(|p| {
                let mut card=hydrate_project(&m, p);
                let occ = p["id"].as_str().and_then(|id| m.sessions.get(id)).map(|e| crate::occupancy::view(e,grace)).unwrap_or(Value::Null);
                card["occupancy"]=occ.clone();
                card["activity"]=crate::activity::derive_activity(&m, &card, &occ);
                card["capabilities"]=crate::activity::derive_capabilities(&card, &occ);
                let (set_ids,buttons)=project_set_view(&m.settings,&card);
                card["setIds"]=json!(set_ids);
                card["effectiveButtons"]=json!(buttons);
                card
            }).collect::<Vec<_>>()));
        }
        if method=="POST" {
            let p=if body["poolId"].is_string() { project_input(&m.settings,&m.projects,&body)? }
                  else { direct_input(&m.settings,&m.projects,&body,&pool_storage_roots)? };
            let revision = match body.get("revision") {
                None | Some(Value::Null) => None,
                Some(Value::Number(n)) => n.as_u64().filter(|n| *n > 0 && *n <= u32::MAX as u64),
                Some(Value::String(s)) => s.trim().parse::<u64>().ok().filter(|n| *n > 0 && *n <= u32::MAX as u64),
                _ => None,
            };
            let approved_slot = body["approvedSlot"].as_str().filter(|s| !s.is_empty() && s.len()<=32).map(str::to_owned);
            let approved_path = body["approvedPath"].as_str().filter(|s| !s.is_empty() && s.len()<=1024).map(str::to_owned);
            let place_now = is_pooled(&p) && (body["placeNow"] == true || approved_slot.is_some() || revision.is_some());
            if place_now {
                let mut pending = p;
                pending["copyPending"] = json!(true);
                pending["source"] = json!(source);
                pending["createdAt"] = json!(now());
                let added = add_project(&mut m, pending)?;
                persist(state, &m)?;
                let req = json!({
                    "action": "copy-create",
                    "project": added,
                    "settings": m.settings,
                    "revision": revision,
                    "approvedSlot": approved_slot,
                    "approvedPath": approved_path,
                });
                drop(m);
                return crate::tasks::start(state, req);
            }
            let p=add_project(&mut m,p)?; persist(state,&m)?;
            let hydrated = hydrate_project(&m, &p);
            // 建卡时若已带显式 linkName 且立即命中一个空闲但入口名漂移的就绪槽位，尽力立即对齐软链。
            let has_explicit_link = p["linkName"].as_str().is_some_and(|s| !s.trim().is_empty());
            let slot_drifted = is_pooled(&p)
                && has_explicit_link
                && hydrated["inspection"]["state"].as_str() == Some("ready")
                && hydrated["inspection"]["linkDrift"] == true;
            let has_active_hold = hydrated["inspection"]["holds"].as_object().is_some_and(|holds| {
                holds.keys().any(|k| !k.starts_with("filauncher-pin:") && !k.starts_with("filauncher-task:"))
            });
            if slot_drifted && !has_active_hold {
                let settings_snap = m.settings.clone();
                let card_snap = p.clone();
                let card_id = p["id"].as_str().unwrap_or("").to_owned();
                let pool_root_str = p["poolRoot"].as_str().unwrap_or("").to_owned();
                let target_link = p["linkName"].as_str().unwrap_or("").to_owned();
                drop(m);
                let req = json!({
                    "action": "set-link",
                    "linkName": target_link,
                    "settings": settings_snap,
                    "project": card_snap,
                });
                if let Ok(res) = crate::tasks::run_sync_action(state, req, 30) {
                    if let Ok(mut guard) = state.model.lock() {
                        if !pool_root_str.is_empty() && res["pool"].is_object() {
                            if let Ok(slots) = crate::occupancy::parse_slots_value(&res["pool"]) {
                                crate::occupancy::apply_single_pool_slots(&mut guard, &pool_root_str, Ok(slots));
                            }
                        }
                        if let Some(cur) = guard.projects.iter().find(|c| c["id"] == card_id) {
                            return Ok(hydrate_project(&guard, cur));
                        }
                    }
                }
                return Ok(hydrated);
            }
            return Ok(hydrated);
        }
    }
    if (route=="/api/sync" || route=="/api/import") && method=="POST" {
        let problems = {
            let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
            let problems=sync_model(&mut m);
            persist(state,&m)?;
            problems
        };
        let do_reconcile = body["reconcile"] == true;
        if let Err(err) = crate::occupancy::refresh_all_pool_views(state, do_reconcile) {
            eprintln!("同步工程池快照失败: {err}");
        }
        crate::occupancy::trigger_scan();
        return Ok(json!({"ok":true,"problems":problems}));
    }
    if route=="/api/tasks" && method=="GET" { return Ok(json!(state.model.lock().unwrap().tasks.values().rev().collect::<Vec<_>>())); }
    if route=="/api/occupancy" && method=="GET" {
        let m=state.model.lock().map_err(|_|"状态锁异常")?;
        let grace=crate::occupancy::grace_ms(&m.settings);
        return Ok(json!(m.sessions.iter().map(|(id,e)| json!({"id":id,"project":e.project,"holdIds":e.hold_ids,"paths":e.paths,
            "sessionList":e.sessions,"updatedAt":e.updated_at,"taskId":e.task_id,"rawState":e.state,"view":crate::occupancy::view(e,grace)})).collect::<Vec<_>>()));
    }
    if let Some(id)=route.strip_prefix("/api/tasks/") {
        if let Some(tid)=id.strip_suffix("/resolve-lock").filter(|_| method=="POST") {
            let (task, entry, card, paths, settings_snap) = {
                let m = state.model.lock().map_err(|_| "状态锁异常")?;
                let task = m.tasks.get(tid).cloned().ok_or("任务不存在")?;
                let pid_str = task["projectId"].as_str().unwrap_or("");
                let entry = m.sessions.get(pid_str).cloned();
                let card = m.projects.iter()
                    .find(|p| p["id"].as_str() == Some(pid_str))
                    .map(|p| hydrate_project(&m, p))
                    .unwrap_or(Value::Null);
                let paths = crate::activity::project_paths(&card);
                (task, entry, card, paths, m.settings.clone())
            };
            let retry = body["retry"] == true;
            let req_pids: Vec<u32> = body["pids"].as_array().into_iter().flatten()
                .filter_map(|v| v.as_u64().and_then(|n| u32::try_from(n).ok()))
                .collect();
            if req_pids.len() > 256 { return Err("pids 最多 256 个进程号".into()); }
            if req_pids.is_empty() && !retry { return Err("请勾选要结束的占锁进程，或选择直接重试".into()); }

            let locked_files: Vec<String> = task["result"]["result"]["lockConflict"]["lockedFiles"]
                .as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            let mut allowed_items: Vec<Value> = task["result"]["result"]["lockConflict"]["lockedProcesses"]
                .as_array().cloned().unwrap_or_default();
            let rm_hits = crate::lock_guard::query_restart_manager_pids(&locked_files);
            if let Ok(extra) = crate::occupancy::collect_project_processes(&settings_snap, &card, entry.as_ref(), &paths, &rm_hits) {
                for item in extra {
                    let pid = item["pid"].as_u64().unwrap_or(0);
                    if pid != 0 && !allowed_items.iter().any(|x| x["pid"].as_u64() == Some(pid)) {
                        allowed_items.push(item);
                    }
                }
            }
            for pid in &req_pids {
                let Some(item) = allowed_items.iter().find(|x| x["pid"].as_u64() == Some(*pid as u64)) else {
                    return Err(format!("只能结束当前锁冲突或工程关联进程（拒绝 PID {pid}）"));
                };
                if crate::lock_guard::is_protected_process(item) {
                    return Err(format!("拒绝结束受保护的系统或宿主进程（PID {pid}）"));
                }
            }
            let killed = if req_pids.is_empty() { vec![] } else { crate::lock_guard::kill_and_wait_exit(&req_pids, 5000) };
            if !killed.is_empty() { crate::occupancy::trigger_scan(); }
            let mut resp = json!({"ok": true, "killed": killed});
            if retry {
                let rerun = task.get("rerun").filter(|v| v.is_object()).ok_or("该任务不支持自动重试")?;
                let rerun_route = rerun["route"].as_str().filter(|s| !s.is_empty()).ok_or("重试路由缺失")?;
                let mut rerun_body = rerun["body"].clone();
                if !rerun_body.is_object() { rerun_body = json!({}); }
                let failed_step_index = task["result"]["result"]["failedStepIndex"].as_u64()
                    .or_else(|| task["result"]["failedStepIndex"].as_u64());
                let from_start = body["fromStart"] == true;
                if let Some(obj) = rerun_body.as_object_mut() {
                    obj.insert("recoverLock".into(), json!(true));
                    if !from_start {
                        if let Some(idx) = failed_step_index {
                            obj.insert("resumeFromStep".into(), json!(idx));
                        }
                    }
                }
                let receipt = dispatch(state, "POST", rerun_route, rerun_body, source)?;
                resp["retriedTaskId"] = receipt["taskId"].clone();
                if !from_start {
                    if let Some(idx) = failed_step_index {
                        resp["resumeFromStep"] = json!(idx);
                    }
                }
                resp["receipt"] = receipt;
            }
            return Ok(resp);
        }
        let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
        if let Some(id)=id.strip_suffix("/cancel").filter(|_|method=="POST") {
            let task=m.tasks.get(id).ok_or("任务不存在")?;
            if !matches!(task["state"].as_str(),Some("queued"|"working")) { return Err("任务已经结束".into()); }
            let action = task["action"].as_str().unwrap_or("");
            let is_queued = task["state"].as_str() == Some("queued");
            let cancelable = is_queued || task["cancelable"] == true
                || ["prepare","tool","inspect","copy-create","copy-plan","copy-candidates","update"].contains(&action);
            if !cancelable { return Err("启动和收工操作不可中途取消".into()); }
            if !m.canceled.iter().any(|x| x == id) { m.canceled.push(id.into()); }
            drop(m);
            state.gate.notify_limits_changed();
            return Ok(json!({"ok":true}));
        }
        if method=="GET" { return m.tasks.get(id).cloned().ok_or("任务不存在".into()); }
    }
    if route == "/api/projects/resolve" && method == "POST" {
        let query = parse_resolve_query(&body)?;
        if query.hold && !query.all {
            let _ = parse_agent_hold_params(&body)?;
        }
        let mut expanded = false;
        let resolved_res = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            resolve_candidates_in_model(&m, &query, true)
        };
        let mut matched = match resolved_res {
            Ok(list) => list,
            Err(err) if query.auto_expand && (err.starts_with("[WORKSPACE_BUSY]") || err.starts_with("[NO_MATCHING_WORKSPACE]")) => {
                let branch = query.branch.clone().ok_or("[INVALID_PARAMS] autoExpand 必须指定 branch")?;
                let (settings_snap, card, pool_id, pool_root_str, new_card_id) = {
                    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
                    m.ensure_work_allowed()?;
                    let (pid, proot) = resolve_pool_for_auto_expand(&m, &query)?;
                    let c = build_auto_expand_card(&m, &pid, &proot, &branch, &query)?;
                    let cid = c["id"].as_str().unwrap_or("").to_owned();
                    add_project(&mut m, c.clone())?;
                    persist(state, &m)?;
                    (m.settings.clone(), c, pid, proot, cid)
                };
                let req = json!({
                    "action": "copy-create",
                    "settings": settings_snap,
                    "project": card,
                    "revision": query.target_revision,
                    "auditSource": "auto-expand",
                });
                let started_ms = now_ms();
                let res = match crate::tasks::run_sync_action(state, req, 1800) {
                    Ok(v) => v,
                    Err(e) => {
                        if let Ok(mut m) = state.model.lock() {
                            m.projects.retain(|p| p["id"] != new_card_id);
                            let _ = persist(state, &m);
                        }
                        return Err(with_error_code("EXPAND_FAILED", e));
                    }
                };
                let dur_ms = now_ms().saturating_sub(started_ms);
                if let Some(vc) = res.get("vhdxCreated").filter(|v| v.is_object()) {
                    crate::logs::record_vhdx_event(state, json!({
                        "source": "auto-expand",
                        "action": "vhdx-create-child",
                        "parentAction": "auto-expand",
                        "poolId": pool_id,
                        "poolRoot": pool_root_str,
                        "slot": vc["slot"].as_str().unwrap_or(""),
                        "baseKey": vc["baseKey"].as_str().unwrap_or(""),
                        "child": vc["child"].as_str().unwrap_or(""),
                        "vhdxPath": vc["vhdxPath"].as_str().unwrap_or(""),
                        "sizeAfterGB": vc.get("sizeAfterGB").cloned().unwrap_or(Value::Null),
                        "createMethod": vc.get("createMethod").cloned().unwrap_or(Value::Null),
                        "degraded": vc.get("degraded").cloned().unwrap_or(Value::Null),
                        "durationMs": vc["elapsedMs"].as_f64().map(|f| f as u64).unwrap_or(dur_ms),
                        "ok": true,
                        "summary": res["summary"].as_str().unwrap_or("自动扩容创建 VHDX 子盘完成"),
                    }));
                }
                let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
                if let Some(p) = m.projects.iter_mut().find(|p| p["id"] == new_card_id) {
                    p["copyPending"] = json!(false);
                }
                persist(state, &m)?;
                apply_inline_pool_snapshot(&mut m, &pool_root_str, &res);
                let raw_card = m.projects.iter().find(|p| p["id"] == new_card_id)
                    .ok_or("[PROJECT_NOT_FOUND] 自动扩容卡片丢失")?;
                expanded = true;
                vec![full_hydrated_card_with(&m, raw_card, true)]
            }
            Err(err) => return Err(err),
        };
        if query.all {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            let best = matched[0].clone();
            let workspace = build_workspace_view(&m.settings, &best);
            let candidates: Vec<Value> = matched.iter().map(build_candidate_summary).collect();
            return Ok(json!({
                "ok": true,
                "expanded": expanded,
                "project": best,
                "workspace": workspace,
                "hold": Value::Null,
                "candidates": candidates,
            }));
        }
        let best_id = matched[0]["id"].as_str().unwrap_or("").to_owned();
        let best_state = matched[0]["inspection"]["state"].as_str().unwrap_or("").to_owned();
        if best_state == "unmounted" {
            if !query.allow_unmounted && !query.auto_prepare {
                return Err("[WORKSPACE_UNMOUNTED] 匹配的工程尚未挂槽，请传 autoPrepare=true 或先准备槽位".into());
            }
            if query.auto_prepare && is_pooled(&matched[0]) {
                let (settings_snap, raw_card_snap, pool_root_str) = {
                    let m = state.model.lock().map_err(|_| "状态锁异常")?;
                    let raw_card = m.projects.iter().find(|p| p["id"] == best_id).cloned()
                        .ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
                    (
                        m.settings.clone(),
                        raw_card.clone(),
                        raw_card["poolRoot"].as_str().unwrap_or("").to_owned(),
                    )
                };
                let req = json!({
                    "action": "prepare",
                    "settings": settings_snap,
                    "project": raw_card_snap,
                });
                let res = crate::tasks::run_sync_action(state, req, 1800)?;
                let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
                apply_inline_pool_snapshot(&mut m, &pool_root_str, &res);
                if let Some(raw_card) = m.projects.iter().find(|p| p["id"] == best_id) {
                    matched[0] = full_hydrated_card_with(&m, raw_card, true);
                }
                if matched[0]["inspection"]["state"].as_str() == Some("unmounted") && !query.allow_unmounted {
                    return Err("[WORKSPACE_UNMOUNTED] 匹配的工程尚未挂槽，请传 autoPrepare=true 或先准备槽位".into());
                }
            }
        }
        if query.require_clean && matched[0]["inspection"]["dirty"] == true {
            return Err("[WORKSPACE_DIRTY] 工作副本存在未提交改动（dirty=true），不满足 clean 基线要求".into());
        }
        let hold_result = if query.hold {
            let hold_res = execute_project_hold(state, &best_id, &body)?;
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            if let Some(raw_card) = m.projects.iter().find(|p| p["id"] == best_id) {
                matched[0] = full_hydrated_card_with(&m, raw_card, true);
            }
            hold_res
        } else {
            Value::Null
        };
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let best = matched[0].clone();
        let active_hold_id = hold_result.get("holdId").and_then(Value::as_str);
        let workspace = build_workspace_view_with_hold(&m.settings, &best, active_hold_id);
        let candidates: Vec<Value> = matched.iter().map(build_candidate_summary).collect();
        return Ok(json!({
            "ok": true,
            "expanded": expanded,
            "project": best,
            "workspace": workspace,
            "hold": hold_result,
            "candidates": candidates,
        }));
    }
    if let Some(rest)=route_path.strip_prefix("/api/projects/") {
        let parts=rest.split('/').collect::<Vec<_>>();
        let mut m=state.model.lock().map_err(|_|"状态锁异常")?;
        let index=m.projects.iter().position(|p| p["id"]==parts[0]).ok_or("[PROJECT_NOT_FOUND] 工程不存在")?;
        if parts.len()==2 && parts[1]=="tools" && method=="GET" {
            let include_all = query_params.get("all").is_some_and(|v| v == "true" || v == "1");
            let hydrated = full_hydrated_card_with(&m, &m.projects[index], true);
            let tools = project_tool_descriptors_with(&m.settings, &hydrated, include_all, false);
            return Ok(json!({
                "ok": true,
                "projectId": parts[0],
                "tools": tools,
            }));
        }
        if parts.len()==2 && parts[1]=="hold" && method=="POST" {
            let card_id = parts[0].to_owned();
            drop(m);
            return execute_project_hold(state, &card_id, &body);
        }
        if parts.len()==2 && parts[1]=="unhold" && method=="POST" {
            let card_id = parts[0].to_owned();
            drop(m);
            return execute_project_unhold(state, &card_id, &body);
        }
        if parts.len()==2 && parts[1]=="claim" && method=="POST" {
            let card_id = parts[0].to_owned();
            drop(m);
            return execute_project_claim(state, &card_id, &body);
        }
        if parts.len()==2 && parts[1]=="claim" && method=="PATCH" {
            let card_id = parts[0].to_owned();
            drop(m);
            return execute_project_claim_update(state, &card_id, &body);
        }
        if parts.len()==2 && ((parts[1]=="claim" && method=="DELETE") || (parts[1]=="unclaim" && method=="POST")) {
            let card_id = parts[0].to_owned();
            drop(m);
            return execute_project_unclaim(state, &card_id, &body);
        }
        if parts.len()==1 && method=="DELETE" {
            if m.tasks.values().any(|t| t["projectId"] == parts[0] && task_active(t)) {
                return Err("工程有操作正在执行，请等待任务结束后再移除".into());
            }
            let card_id = parts[0].to_owned();
            let card_snapshot = m.projects[index].clone();
            let hydrated = hydrate_project(&m, &card_snapshot);
            let is_mounted = hydrated["inspection"]["state"].as_str() == Some("ready");
            let active_occ = m.sessions.get(&card_id).is_some_and(|e| e.state == "active");
            if is_pooled(&card_snapshot) && is_mounted && (is_pinned_slot(&card_snapshot) || !card_copy_id(&card_snapshot).is_empty() || card_snapshot["linkName"].as_str().is_some_and(|s| !s.trim().is_empty())) {
                if active_occ {
                    return Err("工程仍有正在运行的应用占用，请先关闭后再移除卡片".into());
                }
                let pool_root_str = card_snapshot["poolRoot"].as_str().unwrap_or("").to_owned();
                let req = json!({
                    "action": "release-card",
                    "clearLink": true,
                    "settings": m.settings,
                    "project": card_snapshot,
                });
                drop(m);
                let res = crate::tasks::run_sync_action(state, req, 60)?;
                let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
                if !pool_root_str.is_empty() && res["pool"].is_object() {
                    if let Ok(slots) = crate::occupancy::parse_slots_value(&res["pool"]) {
                        crate::occupancy::apply_single_pool_slots(&mut m, &pool_root_str, Ok(slots));
                    }
                }
                let removed = remove_project(&mut m, &card_id)?;
                persist(state, &m)?;
                return Ok(json!({"ok":true,"id":removed["id"]}));
            }
            let removed=remove_project(&mut m,parts[0])?;
            persist(state,&m)?;
            return Ok(json!({"ok":true,"id":removed["id"]}));
        }
        if parts.len()==1 && method=="PATCH" {
            let parent_tid = body["parentTaskId"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let card_id = parts[0].to_owned();
            validate_card_patch_fields(&body)?;
            if let Some(note_val) = body.get("note") {
                if !note_val.is_string() || note_val.as_str().unwrap_or("").chars().count() > 2000 {
                    return Err("卡片备注须为不超过 2000 字的字符串".into());
                }
            }
            if let Some(cn) = body.get("customName") {
                if !cn.is_boolean() { return Err("customName 须为布尔值".into()); }
            }
            if let Some(ps) = body.get("pinnedSlot") {
                if !ps.is_boolean() { return Err("pinnedSlot 须为布尔值".into()); }
                if !is_pooled(&m.projects[index]) { return Err("仅工程池卡片支持设置固定独占槽位".into()); }
            }
            if let Some(ln) = body.get("linkName") {
                if !ln.is_null() {
                    let Some(s) = ln.as_str() else { return Err("linkName 须为字符串或 null".into()); };
                    if !s.trim().is_empty() && !valid_link_name(s) {
                        return Err(LINK_NAME_ERR.into());
                    }
                }
            }
            if let Some(meta_patch) = body.get("meta") {
                let Some(obj) = meta_patch.as_object() else { return Err("meta 须为键值对象".into()); };
                if obj.len() > 32 { return Err("单次最多更新 32 个状态徽章键".into()); }
                for (k, v) in obj {
                    if k.is_empty() || k.len() > 64 || !k.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
                        return Err(format!("状态键不合法：{k}"));
                    }
                    if v.is_null() { continue; }
                    if let Some(s) = v.as_str() {
                        if s.chars().count() > 200 { return Err(format!("状态「{k}」的值过长")); }
                    } else if let Some(entry) = v.as_object() {
                        let val_str = entry.get("value").and_then(Value::as_str).unwrap_or("");
                        if val_str.is_empty() || val_str.chars().count() > 200 {
                            return Err(format!("状态「{k}」缺少有效的 value"));
                        }
                        if let Some(lbl) = entry.get("label") {
                            if !lbl.is_string() || lbl.as_str().unwrap_or("").chars().count() > 40 {
                                return Err(format!("状态「{k}」的 label 不合法"));
                            }
                        }
                        if let Some(tone) = entry.get("tone").and_then(Value::as_str) {
                            if !matches!(tone, "" | "info" | "ok" | "warn" | "error") {
                                return Err(format!("状态「{k}」的 tone 仅支持 info/ok/warn/error"));
                            }
                        }
                    } else {
                        return Err(format!("状态「{k}」须为字符串、对象或 null"));
                    }
                }
            }

            // 预演更新后的卡片，核验同池入口链接唯一性以及是否需要同步池引擎（改软链 / 切换持久锁）。
            let before_card = m.projects[index].clone();
            let before_link_name = effective_link_name(&before_card);
            let before_pinned_slot = is_pinned_slot(&before_card);
            let mut candidate = before_card.clone();
            for key in ["name","tags","buttons","pinned","note","claimable"] {
                if let Some(value)=body.get(key) { candidate[key]=value.clone(); }
            }
            if let Some(cn) = body.get("customName") {
                candidate["customName"] = cn.clone();
            } else if let Some(new_name) = body.get("name").and_then(Value::as_str) {
                let branch_now = candidate["branch"].as_str().unwrap_or("");
                let trimmed = new_name.trim();
                candidate["customName"] = json!(!trimmed.is_empty() && trimmed != branch_now);
            }
            if let Some(ln) = body.get("linkName") {
                if ln.is_null() || ln.as_str().map(str::trim).unwrap_or("").is_empty() {
                    if !card_copy_id(&candidate).is_empty() {
                        return Err("独立槽位副本须保留英文入口目录名".into());
                    }
                    if let Some(map) = candidate.as_object_mut() { map.remove("linkName"); }
                } else {
                    candidate["linkName"] = json!(ln.as_str().unwrap().trim());
                }
            } else if body.get("name").is_some() && is_pooled(&candidate) {
                // 展示名与入口名解耦：仅当卡片未独立指定入口名且新展示名本身是合法 ASCII 时，才自动跟随。
                let old_name = before_card["name"].as_str().unwrap_or("").trim();
                let old_explicit_link = before_card["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty());
                let has_independent_link = old_explicit_link.is_some_and(|ln| ln != old_name);
                let new_name = candidate["name"].as_str().unwrap_or("").trim().to_owned();
                let branch_now = candidate["branch"].as_str().unwrap_or("");
                if !has_independent_link && valid_link_name(&new_name) {
                    if new_name != branch_now || !card_copy_id(&candidate).is_empty() {
                        candidate["linkName"] = json!(new_name);
                    } else if let Some(map) = candidate.as_object_mut() {
                        map.remove("linkName");
                    }
                }
            }
            if let Some(ps) = body.get("pinnedSlot") {
                candidate["pinnedSlot"] = ps.clone();
            }

            let hydrated_before = hydrate_project(&m, &before_card);
            let is_mounted = hydrated_before["inspection"]["state"].as_str() == Some("ready");
            let actual_slot_link = hydrated_before["inspection"]["linkName"].as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| before_card["branch"].as_str().unwrap_or(""));
            let after_link_name = effective_link_name(&candidate);
            let after_pinned_slot = is_pinned_slot(&candidate);
            let slot_link_differs = is_mounted && (
                branch_dir_name(actual_slot_link).to_lowercase() != branch_dir_name(&after_link_name).to_lowercase()
                || hydrated_before["inspection"]["linkDrift"] == true
            );
            let link_changed = is_pooled(&candidate)
                && (branch_dir_name(&before_link_name).to_lowercase() != branch_dir_name(&after_link_name).to_lowercase()
                    || slot_link_differs);
            let pin_changed = is_pooled(&candidate) && before_pinned_slot != after_pinned_slot;

            if is_pooled(&candidate) && (link_changed || body.get("name").is_some() || body.get("linkName").is_some()) {
                let p_root = root_key(candidate["poolRoot"].as_str().unwrap_or(""));
                let after_key = link_name_key(&candidate);
                if !after_key.is_empty() {
                    if let Some(dup) = m.projects.iter().find(|p| p["id"] != card_id
                        && is_pooled(p)
                        && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
                        && link_name_key(p) == after_key)
                    {
                        let dname = dup["name"].as_str().unwrap_or("");
                        return Err(format!("同工程池里已经存在入口名「{after_link_name}」的卡片（{dname}），请换一个名称"));
                    }
                }
            }

            if (link_changed || pin_changed)
                && m.tasks.iter().any(|(tid, t)| t["projectId"] == card_id && task_active(t) && Some(tid.as_str()) != parent_tid)
            {
                return Err("工程有操作正在执行，请等待任务完成后再修改入口名或独占状态".into());
            }

            if link_changed && is_mounted {
                if m.sessions.get(&card_id).is_some_and(|e| e.state == "active") {
                    return Err("工程当前有打开的应用正在使用旧入口路径，请先关闭应用后再改名".into());
                }
            }

            // 先对已挂槽卡片同步池引擎（改软链 / 切换持久锁），成功后再写回 model。
            let pool_root_str = before_card["poolRoot"].as_str().unwrap_or("").to_owned();
            let mut latest_pool: Option<Value> = None;
            if is_mounted && (link_changed || pin_changed) {
                let settings_snap = m.settings.clone();
                drop(m);
                if link_changed {
                    let req = json!({
                        "action": "set-link",
                        "linkName": candidate["linkName"].as_str().unwrap_or(""),
                        "settings": settings_snap,
                        "project": before_card,
                    });
                    let res = crate::tasks::run_sync_action(state, req, 60)?;
                    if res["pool"].is_object() { latest_pool = Some(res["pool"].clone()); }
                }
                if pin_changed {
                    let req = json!({
                        "action": "set-pin",
                        "pinned": after_pinned_slot,
                        "settings": settings_snap,
                        "project": candidate,
                    });
                    let res = crate::tasks::run_sync_action(state, req, 60)?;
                    if res["pool"].is_object() { latest_pool = Some(res["pool"].clone()); }
                }
                m = state.model.lock().map_err(|_| "状态锁异常")?;
                if !pool_root_str.is_empty() {
                    if let Some(pool_val) = &latest_pool {
                        if let Ok(slots) = crate::occupancy::parse_slots_value(pool_val) {
                            crate::occupancy::apply_single_pool_slots(&mut m, &pool_root_str, Ok(slots));
                        }
                    }
                }
            }

            let Some(cur_idx) = m.projects.iter().position(|p| p["id"] == card_id) else {
                return Err("工程卡片在操作期间已被移除".into());
            };
            for key in ["name","tags","buttons","pinned","note","customName","pinnedSlot","claimable"] {
                if let Some(val) = candidate.get(key) {
                    m.projects[cur_idx][key] = val.clone();
                }
            }
            if let Some(ln) = candidate.get("linkName") {
                m.projects[cur_idx]["linkName"] = ln.clone();
            } else if let Some(map) = m.projects[cur_idx].as_object_mut() {
                map.remove("linkName");
            }
            let next_pinned_slot = m.projects[cur_idx]["pinnedSlot"].clone();
            let next_link_name = m.projects[cur_idx]["linkName"].clone();
            if let Some(entry) = m.sessions.get_mut(&card_id) {
                entry.project["pinnedSlot"] = next_pinned_slot;
                entry.project["linkName"] = next_link_name;
            }
            if let Some(meta_patch) = body.get("meta").and_then(Value::as_object) {
                if !m.projects[cur_idx]["meta"].is_object() { m.projects[cur_idx]["meta"] = json!({}); }
                let meta_map = m.projects[cur_idx]["meta"].as_object_mut().unwrap();
                let ts = now();
                for (k, v) in meta_patch {
                    if v.is_null() {
                        meta_map.remove(k);
                    } else if let Some(s) = v.as_str() {
                        meta_map.insert(k.clone(), json!({"label": k, "value": s, "tone": "info", "updatedAt": ts}));
                    } else if let Some(obj) = v.as_object() {
                        let lbl = obj.get("label").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(k);
                        let val_s = obj.get("value").and_then(Value::as_str).unwrap_or("");
                        let tone = obj.get("tone").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("info");
                        meta_map.insert(k.clone(), json!({"label": lbl, "value": val_s, "tone": tone, "updatedAt": ts}));
                    }
                }
                if meta_map.len() > 16 { return Err("单张卡片最多保存 16 个工具状态徽章".into()); }
            }
            persist(state,&m)?; return Ok(hydrate_project(&m, &m.projects[cur_idx]));
        }
        if parts.len()==2 && matches!(parts[1], "switch-branch" | "sync-branch") && method=="POST" {
            let is_sync = parts[1] == "sync-branch";
            let mode = if is_sync {
                "sync"
            } else {
                match body["mode"].as_str().unwrap_or("switch").trim() {
                    "prepare-target" => "prepare-target",
                    "sync" => "sync",
                    "switch" | "" => "switch",
                    other => return Err(format!("不支持的切分支模式：{other}")),
                }
            };
            let rename_mode = match body["rename"].as_str().unwrap_or("auto").trim() {
                "auto" | "" => "auto",
                "always" => "always",
                "never" => "never",
                other => return Err(format!("不支持的 rename 策略：{other}")),
            };
            let target_branch = body["branch"].as_str().unwrap_or("").trim().to_owned();
            if !is_sync && target_branch.is_empty() {
                return Err("缺少目标分支 branch".into());
            }
            if !target_branch.is_empty() && !valid_branch(&target_branch) {
                return Err("目标分支名称不合法".into());
            }
            let parent_tid = body["parentTaskId"].as_str().map(str::trim).filter(|s| !s.is_empty());
            if m.tasks.iter().any(|(tid, t)| t["projectId"] == parts[0] && task_active(t) && Some(tid.as_str()) != parent_tid) {
                return Err("该卡片有其他任务正在执行，请等待完成后再切换或同步分支".into());
            }
            let card_snapshot = m.projects[index].clone();
            let card_id = parts[0].to_owned();
            let is_pool_card = is_pooled(&card_snapshot);
            let old_branch = card_snapshot["branch"].as_str().unwrap_or("").to_owned();
            let old_name = card_snapshot["name"].as_str().unwrap_or("").trim().to_owned();
            let is_custom_before = card_snapshot["customName"].as_bool().unwrap_or_else(|| {
                !old_name.is_empty() && !old_branch.is_empty() && old_name != old_branch
            });
            let will_follow_branch = match rename_mode {
                "always" => true,
                "auto" => !is_custom_before || old_name.is_empty() || old_name == old_branch,
                _ => false,
            };
            let explicit_link_before = card_snapshot["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty() && valid_link_name(s));
            let has_custom_link = explicit_link_before.is_some_and(|ln| {
                branch_dir_name(ln).to_lowercase() != branch_dir_name(&old_branch).to_lowercase()
            });
            let link_will_follow = rename_mode == "always" || !has_custom_link;
            let next_link_name = if !is_pool_card || target_branch.is_empty() {
                None
            } else if link_will_follow {
                Some(if card_copy_id(&card_snapshot).is_empty() { String::new() } else { branch_dir_name(&target_branch) })
            } else {
                Some(explicit_link_before.unwrap().to_owned())
            };
            if is_pool_card && !target_branch.is_empty() && target_branch != old_branch {
                let p_root = root_key(card_snapshot["poolRoot"].as_str().unwrap_or(""));
                let mut probe = card_snapshot.clone();
                probe["branch"] = json!(target_branch);
                if link_will_follow {
                    if card_copy_id(&probe).is_empty() {
                        if let Some(map) = probe.as_object_mut() { map.remove("linkName"); }
                    } else {
                        probe["linkName"] = json!(branch_dir_name(&target_branch));
                    }
                }
                if will_follow_branch {
                    probe["name"] = json!(target_branch);
                    probe["customName"] = json!(false);
                }
                let desired_key = link_name_key(&probe);
                if let Some(dup) = m.projects.iter().find(|p| p["id"] != card_id
                    && is_pooled(p)
                    && root_key(p["poolRoot"].as_str().unwrap_or("")) == p_root
                    && link_name_key(p) == desired_key)
                {
                    let dname = dup["name"].as_str().unwrap_or(&target_branch);
                    let eln = effective_link_name(&probe);
                    return Err(format!("同工程池里已经存在入口名「{eln}」的卡片（{dname}），请先给当前卡片改一个自定义名称再切换分支"));
                }
            }
            let revision = match body.get("revision") {
                None | Some(Value::Null) => None,
                Some(Value::Number(n)) => n.as_u64().filter(|n| *n > 0 && *n <= u32::MAX as u64),
                Some(Value::String(s)) => s.trim().parse::<u64>().ok().filter(|n| *n > 0 && *n <= u32::MAX as u64),
                _ => None,
            };
            let wc_type = body["workcopyType"].as_str()
                .or_else(|| body["type"].as_str())
                .unwrap_or("")
                .trim()
                .to_owned();
            let hydrated_before = hydrate_project(&m, &card_snapshot);
            let effective_wc_type = if wc_type.is_empty() {
                hydrated_before["workcopyType"].as_str().unwrap_or("").to_owned()
            } else {
                wc_type
            };
            let mut req = json!({
                "action": if is_sync || mode == "sync" { "sync-branch" } else { "switch-branch" },
                "mode": mode,
                "branch": target_branch,
                "revision": revision,
                "workcopyType": effective_wc_type,
                "settings": m.settings,
                "project": card_snapshot,
            });
            if let Some(ln) = next_link_name {
                req["linkName"] = json!(ln);
            }
            drop(m);
            let timeout = if is_sync || mode == "sync" { 120 } else { 1800 };
            let res = crate::tasks::run_sync_action(state, req, timeout)?;
            let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
            let Some(idx) = m.projects.iter().position(|p| p["id"] == card_id) else {
                return Err("工程卡片在操作期间已被移除".into());
            };
            let pool_root_str = m.projects[idx]["poolRoot"].as_str().unwrap_or("").to_owned();
            let inline_pool = if res["pool"].is_object() {
                Some(&res["pool"])
            } else if res["inspection"]["pool"].is_object() {
                Some(&res["inspection"]["pool"])
            } else if res["acquire"]["pool"].is_object() {
                Some(&res["acquire"]["pool"])
            } else {
                None
            };
            if !pool_root_str.is_empty() {
                if let Some(pool_val) = inline_pool {
                    if let Ok(slots) = crate::occupancy::parse_slots_value(pool_val) {
                        crate::occupancy::apply_single_pool_slots(&mut m, &pool_root_str, Ok(slots));
                    }
                }
            }
            let skipped = res["skipped"] == true;
            let new_branch = res["branch"].as_str().map(str::trim).filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| if !target_branch.is_empty() && !skipped { Some(target_branch.clone()) } else { None })
                .unwrap_or_else(|| m.projects[idx]["branch"].as_str().unwrap_or("").to_owned());
            if !skipped {
                let prev_branch = m.projects[idx]["branch"].as_str().unwrap_or("").to_owned();
                if !new_branch.is_empty() {
                    m.projects[idx]["branch"] = json!(new_branch);
                    if let Some(entry) = m.sessions.get_mut(&card_id) {
                        entry.project["branch"] = json!(new_branch);
                    }
                    let old_name = m.projects[idx]["name"].as_str().unwrap_or("").trim().to_owned();
                    let is_custom = m.projects[idx]["customName"].as_bool().unwrap_or_else(|| {
                        !old_name.is_empty() && !prev_branch.is_empty() && old_name != prev_branch
                    });
                    let has_copy_id = !card_copy_id(&m.projects[idx]).is_empty();
                    let link_should_follow = rename_mode == "always" || !has_custom_link;
                    match rename_mode {
                        "always" => {
                            m.projects[idx]["name"] = json!(new_branch);
                            m.projects[idx]["customName"] = json!(false);
                        }
                        "auto" => {
                            if !is_custom || old_name.is_empty() || old_name == prev_branch {
                                m.projects[idx]["name"] = json!(new_branch);
                                m.projects[idx]["customName"] = json!(false);
                            }
                        }
                        _ => {}
                    }
                    if link_should_follow {
                        if has_copy_id { m.projects[idx]["linkName"] = json!(branch_dir_name(&new_branch)); }
                        else if let Some(map) = m.projects[idx].as_object_mut() { map.remove("linkName"); }
                    }
                    if m.sessions.contains_key(&card_id) {
                        let sync_name = m.projects[idx]["name"].clone();
                        let sync_custom = m.projects[idx]["customName"].clone();
                        let sync_link = m.projects[idx]["linkName"].clone();
                        if let Some(entry) = m.sessions.get_mut(&card_id) {
                            entry.project["name"] = sync_name;
                            entry.project["customName"] = sync_custom;
                            if sync_link.is_string() {
                                entry.project["linkName"] = sync_link;
                            } else if let Some(map) = entry.project.as_object_mut() {
                                map.remove("linkName");
                            }
                        }
                    }
                }
                if is_self_managed(&m.projects[idx]) && res["inspection"].is_object() {
                    m.projects[idx]["inspection"] = res["inspection"].clone();
                }
            }
            persist(state, &m)?;
            let updated = hydrate_project(&m, &m.projects[idx]);
            return Ok(json!({
                "ok": true,
                "skipped": skipped,
                "summary": res["summary"].as_str().unwrap_or("分支状态已同步"),
                "branch": updated["branch"],
                "project": updated,
            }));
        }
        if parts.len()==2 && parts[1]=="processes" && (method=="GET" || method=="POST") {
            let entry=m.sessions.get(parts[0]).cloned();
            let hydrated=hydrate_project(&m, &m.projects[index]);
            let paths=crate::activity::project_paths(&hydrated);
            let settings_snap = m.settings.clone();
            let latest_conflict = m.tasks.values().rev()
                .find(|t| t["projectId"].as_str() == Some(parts[0]))
                .and_then(|t| t["result"]["result"]["lockConflict"].as_object());
            let locked_files: Vec<String> = latest_conflict
                .and_then(|lc| lc.get("lockedFiles"))
                .and_then(Value::as_array)
                .into_iter().flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let conflict_file_handle_pids: std::collections::HashSet<u64> = latest_conflict
                .and_then(|lc| lc.get("lockedProcesses"))
                .and_then(Value::as_array)
                .into_iter().flatten()
                .filter(|p| p["source"].as_str() == Some("file-handle"))
                .filter_map(|p| p["pid"].as_u64())
                .filter(|pid| *pid != 0)
                .collect();
            drop(m);
            let rm_hits = crate::lock_guard::query_restart_manager_pids(&locked_files);
            let mut list = crate::occupancy::collect_project_processes(&settings_snap, &hydrated, entry.as_ref(), &paths, &rm_hits)?;
            // 仅对当前仍存活的进程保留历史 file-handle 标记，绝不把已退出的历史僵尸 PID 混入实时列表。
            for existing in &mut list {
                let pid = existing["pid"].as_u64().unwrap_or(0);
                if conflict_file_handle_pids.contains(&pid) && existing["source"].as_str() != Some("file-handle") {
                    let prev_reason = existing["reason"].as_str().unwrap_or("").to_owned();
                    existing["source"] = json!("file-handle");
                    existing["reason"] = if prev_reason.is_empty() {
                        json!("持有被锁文件句柄")
                    } else {
                        json!(format!("持有被锁文件句柄（{prev_reason}）"))
                    };
                }
            }
            if method=="GET" { return Ok(json!({"processes":list})); }
            let pids: Vec<u32>=body["pids"].as_array().ok_or("缺少 pids")?.iter()
                .filter_map(|v| v.as_u64().and_then(|n| u32::try_from(n).ok())).collect();
            if pids.is_empty() || pids.len()>256 { return Err("pids 必须是 1~256 个进程号".into()); }
            for pid in &pids {
                let Some(item) = list.iter().find(|v| v["pid"].as_u64() == Some(*pid as u64)) else {
                    return Err("只能结束当前列出的关联进程".into());
                };
                if crate::lock_guard::is_protected_process(item) {
                    return Err(format!("拒绝结束受保护的系统或宿主进程（PID {pid}）"));
                }
            }
            let killed=crate::lock_guard::kill_and_wait_exit(&pids, 5000);
            if !killed.is_empty() { crate::occupancy::trigger_scan(); }
            return Ok(json!({"ok":true,"killed":killed}));
        }
        if parts.len()==2 && method=="POST" {
            let action=parts[1];
            let pinned_slot = is_pinned_slot(&m.projects[index]);
            if !["inspect","prepare","open","release","directory","preview","update","finish"].contains(&action) { return Err("未知工程操作".into()); }
            if is_self_managed(&m.projects[index]) && matches!(action,"prepare"|"update"|"release") {
                return Err("直连目录由你自己管理：Launcher 不挂槽、不更新、不收工".into());
            }
            if action == "finish" && (!pinned_slot || body["confirmedClosed"] != true) { return Err("请先关闭相关应用并确认归还槽位".into()); }
            if pinned_slot && action == "release" { return Err("固定独占卡片不走临时收工，可在卡片设置中切回弹性共享或直接移除".into()); }
            if !matches!(action, "inspect" | "finish" | "prepare") && m.projects[index]["copyPending"] == true {
                return Err("独立槽位尚未就绪，请等待分配完成、点挂槽或移除卡片".into());
            }
            let mut request=json!({"action":action,"settings":m.settings,"project":m.projects[index],
                "approvedSlot":body["approvedSlot"].as_str().filter(|s| !s.is_empty() && s.len()<=32),
                "approvedPath":body["approvedPath"].as_str().filter(|s| !s.is_empty() && s.len()<=1024),
                "force":body["force"] == true,
                "recoverLock":body["recoverLock"] == true,
                "recoverLockOnly":body["recoverLockOnly"] == true});
            if let Some(lp) = body["lockPolicy"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                crate::lock_guard::validate_policy_field(action, Some(&json!(lp)))?;
                request["lockPolicy"] = json!(lp);
            }
            if action == "finish" { request["confirmedClosed"] = json!(true); }
            if matches!(action, "open" | "directory" | "prepare") {
                request["retryBody"] = json!({"appId":body["appId"],"paramValues":body["paramValues"]});
            }
            if action=="open" || action=="preview" {
                let app_id=body["appId"].as_str().ok_or("缺少应用 ID")?;
                let hydrated=hydrate_project(&m,&m.projects[index]);
                if !app_available(&m.settings,&hydrated,app_id) {
                    return Err(format!("[TOOL_NOT_ALLOWED] 「{app_id}」未挂接到这个工程的项目集，不能打开"));
                }
                let profile=m.settings["apps"].as_array().ok_or("[TOOL_NOT_ALLOWED] 应用未配置")?.iter().find(|a|a["id"]==app_id).cloned().ok_or("[TOOL_NOT_ALLOWED] 应用未配置")?;
                let app_label = profile["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(app_id);
                check_external_tool_allowed(source, &body, &profile, app_label)?;
                let pv_obj = if let Some(pv) = body.get("paramValues").filter(|v| !v.is_null()) {
                    let obj = pv.as_object().ok_or("paramValues 必须是键值对象")?;
                    if obj.len() > 64 || !obj.values().all(|v| v.is_string()) {
                        return Err("paramValues 的键值必须全部为字符串".into());
                    }
                    Some(obj.clone())
                } else {
                    None
                };
                if crate::chains::is_chain(&profile) {
                    let req_lp = body["lockPolicy"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    let steps = crate::chains::flatten_chain_steps(&m.settings, app_id, pv_obj.as_ref(), req_lp, true)?;
                    let steps_val = Value::Array(steps);
                    let agg_mutex = crate::chains::aggregated_mutex_for_steps(&m.settings, &steps_val);
                    request["steps"] = steps_val;
                    request["mutex"] = json!(agg_mutex);
                    if action == "preview" {
                        request["pipelinePreview"] = json!(true);
                    } else {
                        request["pipeline"] = json!(true);
                        request["failFast"] = json!(true);
                    }
                }
                if let Some(resume_idx) = body["resumeFromStep"].as_u64() {
                    request["resumeFromStep"] = json!(resume_idx);
                }
                request["profile"] = profile;
                if let Some(obj) = pv_obj {
                    request["paramValues"] = Value::Object(obj.clone());
                    if action == "open" && record_param_history(&mut m.param_history, app_id, Some(parts[0]), &obj, now_ms()) {
                        let _ = atomic_json(&state.home.join("param-history.json"), &m.param_history);
                    }
                }
                if action == "open" {
                    let mut rb = serde_json::Map::new();
                    rb.insert("appId".into(), json!(app_id));
                    if let Some(pv) = body.get("paramValues").filter(|v| v.is_object()) {
                        rb.insert("paramValues".into(), pv.clone());
                    }
                    request["rerun"] = json!({"route": format!("/api/projects/{}/open", parts[0]), "body": Value::Object(rb)});
                }
            }
            if action=="release" {
                request["confirmedClosed"]=body["confirmedClosed"].clone();
                request["holdIds"]=json!(m.sessions.get(parts[0]).map(|e| e.hold_ids.clone()).unwrap_or_default());
            }
            drop(m); return crate::tasks::start(state,request);
        }
    }
    if let Some(rest)=route.strip_prefix("/api/vhdx/events") {
        if method != "GET" { return Err("接口或方法不存在".into()); }
        let query_str = rest.split_once('?').map(|(_, q)| q).unwrap_or("");
        let query = parse_query_params(query_str);
        return crate::logs::query_vhdx_events(state, &query);
    }
    if let Some(rest)=route.strip_prefix("/api/logs") { return crate::logs::route(state,method,rest,&body); }
    if let Some(rest)=route.strip_prefix("/api/deps") { return crate::deps::route(state,method,rest,&body); }
    Err("接口或方法不存在".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn manual_update_only_skips_the_active_application_gate() {
        use UpdateMode::{Automatic, Manual};
        let mut model = Model { settings: Value::Null, projects: vec![], tasks: BTreeMap::new(),
            canceled: vec![], deps: Default::default(), sessions: Default::default(),
            schedules: Value::Null, param_history: json!({"values":{},"lastRun":{}}),
            pool_views: HashMap::new(), dirty_cache: HashMap::new(), update_handoff: false };
        for state in ["queued", "working"] {
            model.tasks.insert("task".into(), json!({"action":"maintain","state":state}));
            for mode in [Automatic, Manual] { assert!(model.begin_update(mode).is_err()); }
            assert!(model.ensure_work_allowed().is_ok());
        }
        model.tasks.get_mut("task").unwrap()["state"] = json!("succeeded");
        model.deps.queue.push_back("svn".into());
        for mode in [Automatic, Manual] { assert!(model.begin_update(mode).is_err()); }
        model.deps.current = model.deps.queue.pop_front();
        for mode in [Automatic, Manual] { assert!(model.begin_update(mode).is_err()); }
        model.deps.current = None;

        let entry = crate::occupancy::Entry { state:"active".into(), hold_ids:vec!["filauncher:project".into()], ..Default::default() };
        model.sessions.insert("project".into(), entry.clone());
        assert!(model.begin_update(Automatic).unwrap_err().contains("仍在使用工程"));
        assert!(model.begin_update(Manual).is_ok());
        assert_eq!(model.sessions["project"], entry);
        assert!(model.ensure_work_allowed().is_err());
        for mode in [Automatic, Manual] { assert!(model.begin_update(mode).is_err()); }
        model.end_update();
        assert!(model.ensure_work_allowed().is_ok());

        model.sessions.get_mut("project").unwrap().state = "idle".into();
        assert!(model.begin_update(Automatic).is_ok());
    }

    #[test] fn branch_identity_is_pool_specific() { assert_ne!(identifier("D:/lite","trunk"),identifier("E:/full","trunk")); }
    #[test] fn health_payload_reports_mode_platform_and_capabilities() {
        let dir = std::env::temp_dir().join(format!("fi-health-test-{}", uuid::Uuid::new_v4().simple()));
        let host = Arc::new(crate::host::HeadlessHost::new());
        let state = initialize(dir.clone(), host, dir.clone()).unwrap();
        let health = dispatch(&state, "GET", "/api/health", json!({}), "api").unwrap();
        assert_eq!(health["ok"], json!(true));
        assert_eq!(health["name"], json!("FiLauncher"));
        assert_eq!(health["version"], json!(env!("CARGO_PKG_VERSION")));
        assert_eq!(health["mode"], json!("headless"));
        assert!(matches!(health["platform"].as_str(), Some("windows" | "linux" | "macos")));
        assert!(health["hostname"].as_str().is_some_and(|s| !s.is_empty()));
        let caps = &health["capabilities"];
        assert_eq!(caps["desktop"], json!(false));
        assert_eq!(caps["guiLaunch"], json!(false));
        assert_eq!(caps["openDirectory"], json!(false));
        assert_eq!(caps["palette"], json!(false));
        assert_eq!(caps["updater"], json!(false));
        assert_eq!(caps["depsInstall"], json!(crate::deps::install_supported()));
        assert_eq!(caps["occupancy"], json!(false));
        let _ = fs::remove_dir_all(&dir);
    }
    #[test] fn pool_case_and_separator_normalized() { assert_eq!(identifier("D:\\Lite\\","a"),identifier("d:/lite","a")); }
    #[test] fn no_arbitrary_app_or_script() { let mut s=settings(json!([])); s["apps"][0]["id"]=json!("../shell"); assert!(validate_settings(&s).is_err()); }
    #[test] fn defaults_carry_update_channel() {
        let s = defaults(Path::new("D:/tools"));
        assert!(matches!(s["update"]["channel"].as_str(), Some("dev" | "stable")));
        assert_eq!(s["apps"], json!([]), "首次启动不再预置旧硬编码内置应用，统一由工具源管理");
        assert!(validate_settings(&s).is_ok());
    }

    #[test] fn normalize_settings_migrates_legacy_or_missing_update_channel() {
        let mut legacy = defaults(Path::new("D:/tools"));
        legacy["update"] = json!({"channel": "local"});
        assert!(validate_settings(&legacy).is_err());
        normalize_settings(&mut legacy);
        assert!(matches!(legacy["update"]["channel"].as_str(), Some("dev" | "stable")));
        assert!(validate_settings(&legacy).is_ok());

        let mut missing = defaults(Path::new("D:/tools"));
        missing.as_object_mut().unwrap().remove("update");
        normalize_settings(&mut missing);
        assert!(matches!(missing["update"]["channel"].as_str(), Some("dev" | "stable")));
        assert!(validate_settings(&missing).is_ok());
    }

    #[test] fn roots_normalized_across_platforms() {
        assert_eq!(normalize_root("d:\\workspace\\Demo-Pool-Full\\"), "D:/workspace/Demo-Pool-Full");
        assert_eq!(normalize_root("D://workspace//x//"), "D:/workspace/x");
        assert_eq!(normalize_root("e:"), "E:/");
        assert_eq!(normalize_root("E:\\"), "E:/");
        assert_eq!(normalize_root("\\\\server\\share\\pool\\"), "//server/share/pool");
        assert_eq!(normalize_root("/Users/a//pool/"), "/Users/a/pool");
        assert_eq!(normalize_root(r"\\?\E:\demo-pool-full\slots\s01\Project\Logs"), "E:/demo-pool-full/slots/s01/Project/Logs");
        assert_eq!(normalize_root("//?/E:/demo-pool-full/slots/s01/Project/Logs"), "E:/demo-pool-full/slots/s01/Project/Logs");
        assert_eq!(normalize_root(r"\\?\UNC\nas\share\pool\"), "//nas/share/pool");
        assert_eq!(normalize_root("//?/UNC/nas/share/pool/"), "//nas/share/pool");
        assert_eq!(identifier("d:\\workspace\\Demo-Pool-Full\\","trunk"), identifier("D:/workspace/demo-pool-full","trunk"));
    }
    #[test] fn verbatim_paths_lose_their_prefix_only() {
        assert_eq!(strip_verbatim(r"\\?\D:\workspace\FiLauncher"), r"D:\workspace\FiLauncher");
        assert_eq!(strip_verbatim("//?/E:/demo-pool-full/slots/s01/Project/Logs"), "E:/demo-pool-full/slots/s01/Project/Logs");
        assert_eq!(strip_verbatim(r"\\?\UNC\nas\share\pool"), r"\\nas\share\pool");
        assert_eq!(strip_verbatim("//?/UNC/nas/share/pool"), "//nas/share/pool");
        assert_eq!(strip_verbatim(r"\\?\unc\nas\share"), r"\\nas\share");
        assert_eq!(strip_verbatim("//?/unc/nas/share"), "//nas/share");
        assert_eq!(strip_verbatim("  D:/tools  "), "D:/tools");
        assert_eq!(strip_verbatim(r"\\nas\share"), r"\\nas\share");
        assert_eq!(strip_verbatim(""), "");
    }
    #[test] fn settings_runtime_paths_are_stored_plain() {
        let mut s = defaults(Path::new(r"\\?\D:\workspace\FiLauncher"));
        s["runtime"]["poolEntry"] = json!(r"\\?\D:\tools\workingCopyPool\dist\pack.mjs");
        s["runtime"]["python"] = json!("C:/Python313/python.exe");
        normalize_settings(&mut s);
        assert_eq!(s["runtime"]["toolsetRoot"], json!(r"D:\workspace\FiLauncher"));
        assert_eq!(s["runtime"]["poolEntry"], json!(r"D:\tools\workingCopyPool\dist\pack.mjs"));
        assert_eq!(s["runtime"]["python"], json!("C:/Python313/python.exe"), "普通路径保持原样");
    }
    fn sample_apps() -> Value {
        json!([
            {"id":"rider","label":"Rider","category":"general","command":"rider64.exe {projectRoot}","track":"","console":false,"runMode":"detach","cwd":"{projectRoot}"},
            {"id":"cursor","label":"Cursor","category":"general","command":"cursor.exe {projectRoot}","track":"","console":false,"runMode":"detach","cwd":"{projectRoot}"},
            {"id":"unity","label":"Unity","category":"project","command":"","track":"","console":false,"runMode":"detach","cwd":"{projectRoot}"},
            {"id":"builder","label":"Builder","category":"project","command":"","track":"","console":false,"runMode":"detach","cwd":"{projectRoot}"}
        ])
    }
    fn settings(pools: Value) -> Value { let mut s=defaults(Path::new("D:/tools")); s["pools"]=pools; s["apps"]=sample_apps(); s }
    fn model(s: Value) -> Model { Model { settings: s, projects: vec![], tasks: BTreeMap::new(), canceled: vec![], deps: Default::default(), sessions: Default::default(), schedules: json!({}), param_history: json!({"values":{},"lastRun":{}}), pool_views: HashMap::new(), dirty_cache: HashMap::new(), update_handoff: false } }
    fn pool_s() -> Value { settings(json!([{"id":"lite","label":"工程池A","root":"D:/Pool"}])) }
    #[test] fn empty_pools_yield_no_cards() {
        assert!(sync_projects(&settings(json!([])), &[]).is_empty());
    }
    #[test] fn sync_projects_only_normalizes_never_adds_or_removes() {
        let s = pool_s();
        let mut legacy = project_input(&s, &[], &json!({"poolId":"lite","branch":"feature"})).unwrap();
        legacy["origin"] = json!("manual"); legacy["name"] = json!("我的分支");
        let kept = sync_projects(&s, &[legacy.clone()]);
        assert_eq!((kept.len(), kept[0]["origin"].as_str(), kept[0]["name"].as_str()), (1, Some("pool"), Some("我的分支")), "规范化保留手建偏好");
        let still = sync_projects(&settings(json!([])), &[legacy]);
        assert_eq!(still.len(), 1, "规范化不删卡，池被移除只写 issue");
        assert!(still[0]["issue"].as_str().unwrap().contains("所属工程池"));
    }
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("filauncher-{name}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    fn working_copy(base: &Path, name: &str, unity: bool) -> String {
        let root = base.join(name);
        for sub in [".svn", "AppCore"] { fs::create_dir_all(root.join(sub)).unwrap(); }
        if unity { fs::create_dir_all(root.join("UnityEngine")).unwrap(); }
        normalize_root(&root.to_string_lossy())
    }
    fn no_storage(_: &str) -> Vec<String> { vec![] }
    #[test] fn local_identity_and_path_containment() {
        assert_ne!(local_identifier("D:/workspace/Demo_Trunk1"), identifier("D:/workspace/Demo_Trunk1", ""));
        assert_eq!(local_identifier("d:\\workspace\\demo_trunk1\\"), local_identifier("D:/workspace/Demo_Trunk1"));
        assert!(within("D:/Pool/work/trunk", "d:\\pool\\"));
        assert!(within("D:/Pool", "D:/Pool"));
        assert!(!within("D:/Pool2/x", "D:/Pool"));
        assert!(within("E:/slots/s01", "E:/"));
        assert!(!within("D:/x", ""));
    }
    #[test] fn direct_input_accepts_any_non_pool_dir_and_probes_vcs() {
        let base = temp_dir("local");
        let full = working_copy(&base, "Demo_Trunk1", true);
        let lite = working_copy(&base, "DemoCoreOnly1", false);
        let s = settings(json!([]));
        let card = direct_input(&s, &[], &json!({"root":full.replace('/', "\\") + "\\"}), &no_storage).unwrap();
        assert_eq!((card["origin"].as_str(), card["name"].as_str(), card["root"].as_str()), (Some("direct"), Some("Demo_Trunk1"), Some(full.as_str())));
        assert_eq!(card["inspection"]["vcs"].as_str(), Some("svn"));
        assert!(card.get("kind").is_none(), "卡片不再包含 kind 字段");
        assert!(card["buttons"].as_array().unwrap().iter().any(|b| b == "unity"));
        let core = direct_input(&s, &[], &json!({"root":lite,"name":"  仅 AppCore  "}), &no_storage).unwrap();
        assert_eq!(core["name"].as_str(), Some("仅 AppCore"));
        assert_eq!(core["customName"].as_bool(), Some(true));
        assert!(core.get("kind").is_none());
        assert!(core["buttons"].as_array().unwrap().iter().any(|b| b == "unity"), "默认按钮不再按工程类型过滤");
        assert!(direct_input(&s, &[card.clone()], &json!({"root":full.to_lowercase()}), &no_storage).unwrap_err().contains("已经添加过"));
        assert!(direct_input(&s, &[], &json!({"root":"workspace/Demo_Trunk1"}), &no_storage).unwrap_err().contains("绝对路径"));
        assert!(direct_input(&s, &[], &json!({"root":""}), &no_storage).is_err());
        let plain = base.join("plain"); fs::create_dir_all(&plain).unwrap();
        let plain_card = direct_input(&s, &[], &json!({"root":plain.to_string_lossy()}), &no_storage).unwrap();
        assert_eq!(plain_card["inspection"]["vcs"].as_str(), Some("plain"), "普通目录也可作为直连卡登记，不再硬编码 .svn / AppCore");
        assert!(direct_input(&s, &[], &json!({"root":base.join("gone").to_string_lossy()}), &no_storage).unwrap_err().contains("不存在"));
        let _ = fs::remove_dir_all(base);
    }
    #[test] fn direct_input_refuses_pool_directories() {
        let base = temp_dir("pool-guard");
        let entry = working_copy(&base, "pool/work/trunk", false);
        let slot = working_copy(&base, "slots/s01", false);
        let pool_root = normalize_root(&base.join("pool").to_string_lossy());
        let slots = normalize_root(&base.join("slots").to_string_lossy());
        let s = settings(json!([{"id":"lite","label":"工程池A","root":pool_root}]));
        let storage = move |root: &str| if root_key(root) == root_key(&pool_root) { vec![slots.clone()] } else { vec![] };
        assert!(direct_input(&s, &[], &json!({"root":entry}), &storage).unwrap_err().contains("「工程池A」里"));
        assert!(direct_input(&s, &[], &json!({"root":slot}), &storage).unwrap_err().contains("槽位存储"));
        let outside = working_copy(&base, "Demo_Trunk1", false);
        assert!(direct_input(&s, &[], &json!({"root":outside}), &storage).is_ok(), "池外目录可以添加");
        let _ = fs::remove_dir_all(base);
    }
    #[test] fn storage_roots_are_read_from_pool_toml() {
        let base = temp_dir("storage");
        fs::write(base.join("pool.toml"), "\u{feff}projects = [\"trunk\"]\n[storage]\nroots = [\"E:\\\\Slots\\\\\", { path = \"F:/slots\", minFreeGiB = 150 }]\n").unwrap();
        assert_eq!(pool_storage_roots(&base.to_string_lossy()), vec!["E:/Slots", "F:/slots"]);
        assert!(pool_storage_roots("Z:/definitely/missing").is_empty());
        let _ = fs::remove_dir_all(base);
    }
    #[test] fn direct_cards_are_never_removed_by_sync_and_migrate_legacy_origins() {
        let base = temp_dir("local-sync");
        let root = working_copy(&base, "Demo_Trunk1", true);
        let s = settings(json!([{"id":"lite","label":"工程池A","root":"D:/Pool"}]));
        let mut card = direct_input(&s, &[], &json!({"root":root}), &no_storage).unwrap();
        card["origin"] = json!("local");
        let kept = sync_projects(&settings(json!([])), &[card.clone()]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["origin"].as_str(), Some("direct"), "历史 local 卡无损升级为 direct");
        assert_eq!(kept[0]["id"], card["id"], "升级保留原卡片 ID");
        assert!(kept[0]["issue"].is_null(), "与池无关，池被移除也不受影响");
        let _ = fs::remove_dir_all(&base);
        let missing = sync_projects(&s, &[card]);
        let direct = missing.iter().find(|p| p["origin"] == "direct").unwrap();
        assert!(direct["issue"].as_str().unwrap().contains("目录不存在"), "目录没了只提示，不删卡");
    }
    #[test] fn remove_project_respects_busy_and_clears_session() {
        let s = settings(json!([{"id":"lite","label":"工程池A","root":"D:/Pool"}]));
        let mut m = model(s);
        let card = project_input(&m.settings, &m.projects, &json!({"poolId":"lite","branch":"trunk"})).unwrap();
        add_project(&mut m, card.clone()).unwrap();
        let id = card["id"].as_str().unwrap();
        m.tasks.insert("t1".into(), json!({"projectId":id,"state":"working"}));
        assert!(remove_project(&mut m, id).unwrap_err().contains("操作正在执行"), "busy 时不删");
        m.tasks.clear();
        assert!(remove_project(&mut m, id).is_ok());
        assert!(m.projects.is_empty());
    }
    #[test] fn palette_settings_default_for_old_files() {
        let mut s = defaults(Path::new("D:/tools"));
        assert_eq!(s["palette"], json!({"enabled":true,"hotkey":"Alt+Shift+Space"}));
        s.as_object_mut().unwrap().remove("palette");
        normalize_settings(&mut s);
        assert!(validate_settings(&s).is_ok());
        assert_eq!(s["palette"]["hotkey"], json!("Alt+Shift+Space"), "旧设置补默认值");
        s["palette"]["hotkey"] = json!("shift+k");
        normalize_settings(&mut s);
        assert!(validate_settings(&s).unwrap_err().contains("Ctrl、Alt 或 Win"));
    }
    #[test] fn normalization_rebinds_pool_and_strips_legacy_kind() {
        let s = settings(json!([{"id":"pool-a","label":"池A","root":"E:/demo-pool"}]));
        let mut card = project_input(&s, &[], &json!({"poolId":"pool-a","branch":"trunk"})).unwrap();
        card["kind"] = json!("full");
        let after = sync_projects(&s, &[card]);
        assert_eq!(after.len(), 1);
        assert!(after[0].get("kind").is_none(), "sync_projects 断代清理旧卡片 kind 字段");
        assert_eq!(after[0]["poolId"], json!("pool-a"));
    }
    #[test] fn normalize_strips_kind_rules_and_validate_rejects_kind_field() {
        let mut s = defaults(Path::new("D:/tools"));
        s["sets"] = json!([{
            "id": "s1", "label": "集合", "projects": ["legacy-p1"], "pools": [], "buttons": ["rider"],
            "rules": [
                {"field": "kind", "op": "equals", "value": "full"},
                {"field": "branch", "op": "contains", "value": "trunk"}
            ]
        }]);
        assert!(validate_settings(&s).unwrap_err().contains("规则字段不合法"), "不再接受 kind 规则");
        normalize_settings(&mut s);
        assert!(s["sets"][0].get("projects").is_none(), "旧手动勾选工程字段应被剥离");
        assert_eq!(s["sets"][0]["rules"].as_array().unwrap().len(), 1);
        assert_eq!(s["sets"][0]["rules"][0]["field"], "branch");
        assert!(validate_settings(&s).is_ok());
    }
    #[test] fn duplicate_pool_roots_rejected() {
        let s = settings(json!([{"id":"a","label":"A","root":"E:/demo-pool-full"},{"id":"b","label":"B","root":"e:\\DEMO-POOL-FULL\\"}]));
        let mut s = s; normalize_settings(&mut s); assert!(validate_settings(&s).is_err());
    }
    #[test] fn app_command_must_be_one_balanced_line() {
        let mut s = settings(json!([]));
        assert_eq!(s["apps"][2]["command"], json!(""), "入口未知的应用允许留空");
        let rider = s["apps"][0]["command"].as_str().unwrap().to_owned();
        assert!(rider.contains("rider64.exe") && rider.ends_with(" {projectRoot}"), "{rider}");
        s["apps"][0]["command"] = json!("run.cmd {projectRoot}"); assert!(validate_settings(&s).is_ok(), "脚本入口可以保存");
        s["apps"][0]["command"] = json!("\"C:/x.exe {projectRoot}"); assert!(validate_settings(&s).unwrap_err().contains("双引号"));
        s["apps"][0]["command"] = json!("a.exe\nb.exe"); assert!(validate_settings(&s).unwrap_err().contains("一行"));
        s["apps"][0]["command"] = json!("a.exe"); s["apps"][0]["console"] = json!("yes"); assert!(validate_settings(&s).is_err());
        s["apps"][0]["console"] = json!(true); s["apps"][0]["track"] = json!(null); assert!(validate_settings(&s).is_err());
        s["apps"][0]["track"] = json!("rider64.exe");
        s["apps"][0]["trackWindow"] = json!("{path}"); assert!(validate_settings(&s).is_ok());
        s["apps"][0]["trackWindow"] = json!("bad\nline"); assert!(validate_settings(&s).unwrap_err().contains("trackWindow"));
        s["apps"][0]["trackWindow"] = json!(123); assert!(validate_settings(&s).is_err());
        s["apps"][0]["trackWindow"] = json!(null);
        s["apps"][0]["trackMode"] = json!("jetbrains-ide"); assert!(validate_settings(&s).is_ok());
        s["apps"][0]["trackMode"] = json!("bad-mode"); assert!(validate_settings(&s).unwrap_err().contains("trackMode"));
        s["apps"][0]["trackMode"] = json!(null);
        s["apps"][0]["trackExcludeArgs"] = json!(["-batchmode"]); assert!(validate_settings(&s).is_ok());
        s["apps"][0]["trackExcludeArgs"] = json!([""]); assert!(validate_settings(&s).unwrap_err().contains("trackExcludeArgs"));
        s["apps"][0]["trackExcludeArgs"] = json!("-batchmode"); assert!(validate_settings(&s).is_err());
    }
    #[test] fn normalize_migrates_legacy_target_placeholder_and_strips_field() {
        let mut s = defaults(Path::new("D:/tools"));
        s["apps"] = json!([
            {"id":"rider","label":"Rider","command":"\"rider.exe\" {target}","track":"","console":false,"target":"solution","cwd":"{projectRoot}"},
            {"id":"cursor","label":"Cursor","command":"\"cursor.exe\" {target}","track":"","console":false,"target":"root","cwd":"{projectRoot}"},
            {"id":"unity","label":"Unity","command":"run.bat","params":"-projectPath {target}","track":"","console":false,"target":"unity","cwd":"{projectRoot}"},
            {"id":"cmake-build","label":"CMake 构建","command":"cmake --build","params":"--target {target}","track":"","console":false,"cwd":"{projectRoot}","paramDefs":[{"name":"target","label":"构建目标"}]}
        ]);
        normalize_settings(&mut s);
        let apps = s["apps"].as_array().unwrap();
        assert_eq!(apps[0]["command"], json!("\"rider.exe\" {projectRoot}"));
        assert_eq!(apps[1]["command"], json!("\"cursor.exe\" {projectRoot}"));
        assert_eq!(apps[2]["params"], json!("-projectPath {projectRoot}"));
        assert_eq!(apps[3]["params"], json!("--target {target}"), "paramDefs 声明了 target 参数时不得把 {{target}} 改写为工程路径");
        assert!(apps.iter().all(|a| a.get("target").is_none()), "旧 target 字段应全部剥离");
        assert!(validate_settings(&s).is_ok());
    }
    #[test] fn app_mutex_accepts_single_or_multiple_keys() {
        let mut s = settings(json!([]));
        s["apps"][0]["mutex"] = json!("build-editor"); assert!(validate_settings(&s).is_ok(), "单个字符串兼容旧配置");
        s["apps"][0]["mutex"] = json!(["build-editor", "unity-editor"]); assert!(validate_settings(&s).is_ok(), "多个 key 用数组");
        s["apps"][0]["mutex"] = json!(["build-editor", 3]); assert!(validate_settings(&s).unwrap_err().contains("互斥组"));
        s["apps"][0]["mutex"] = json!(null); assert!(validate_settings(&s).is_ok(), "null 视作未设置");
    }
    #[test] fn set_rules_and_button_union() {
        let s = json!({"sets":[
            {"id":"s1","label":"池集","pools":["lite"],"rules":[],"buttons":["rider","builder"]},
            {"id":"s2","label":"规则集","pools":[],"rules":[{"field":"svnUrl","op":"contains","value":"RELPUB"}],"buttons":["builder","cursor"]},
            {"id":"s3","label":"精确路径集","pools":[],"rules":[{"field":"root","op":"equals","value":"D:\\workspace\\Demo_Trunk1\\"}],"buttons":["cursor"]}
        ]});
        let p = json!({"id":"p1","poolId":"lite","branch":"App_Daily","name":"Daily","tags":[],
            "buttons":["rider","cursor","cursor","builder"],
            "inspection":{"state":"ready","svnUrl":"http://svn/proj/branches/RelPub_S2_20261106"}});
        let (ids,buttons) = project_set_view(&s,&p);
        assert_eq!(json!(ids), json!(["s1","s2"]));
        assert_eq!(buttons, vec![json!("rider"),json!("builder"),json!("cursor")], "两个集合按钮取并集且去重");
        // 精确路径匹配自动兼容反斜杠与末尾斜杠
        let local = json!({"id":"p3","origin":"local","root":"D:/workspace/Demo_Trunk1","branch":"trunk","name":"Demo_Trunk1","tags":[],"buttons":["rider"],"inspection":{"state":"ready"}});
        let (ids3,buttons3) = project_set_view(&s,&local);
        assert_eq!(json!(ids3), json!(["s3"]));
        assert_eq!(buttons3, vec![json!("cursor")]);
        // 不属于任何集合时回退到卡片自身按钮
        let other = json!({"id":"p2","branch":"trunk","name":"trunk","tags":[],"buttons":["rider"],"inspection":{"state":"ready","svnUrl":"http://svn/trunk"}});
        let (ids2,buttons2) = project_set_view(&s,&other);
        assert!(ids2.is_empty());
        assert_eq!(buttons2, vec![json!("rider")]);
    }
    #[test] fn removing_an_app_clears_every_reference() {
        let mut s = settings(json!([]));
        s["apps"].as_array_mut().unwrap().push(json!({"id":"mytool","label":"我的工具","kind":"tool","command":"mytool.exe {projectRoot}","track":"","console":false,"cwd":"{projectRoot}"}));
        s["apps"].as_array_mut().unwrap().push(json!({"id":"mychain","label":"我的链","kind":"chain","command":"","track":"","console":false,"cwd":"","steps":["rider",{"id":"mytool","params":"--x"}]}));
        s["sets"] = json!([{"id":"set1","label":"集合","pools":[],"rules":[],"buttons":["rider","mytool","mychain"]}]);
        s["schedules"] = json!([
            {"id":"sched1","label":"定时链","enabled":true,"time":"03:00","toolId":"mychain"},
            {"id":"sched2","label":"定时工具","enabled":true,"time":"04:00","toolId":"mytool"}
        ]);
        let mut model = Model { settings: s, projects: vec![json!({"id":"p1","buttons":["rider","mytool","cursor"]}),
                                json!({"id":"p2","buttons":["mytool"]})], tasks: BTreeMap::new(), canceled: vec![], deps: Default::default(), sessions: Default::default(), schedules: json!({}), param_history: json!({"values":{"mytool":{"mode":[{"value":"a","usedAt":1}]}},"lastRun":{"mytool":{"mode":"a"}}}), pool_views: HashMap::new(), dirty_cache: HashMap::new(), update_handoff: false };
        assert!(remove_app(&mut model,"mytool"));
        assert!(model.settings["apps"].as_array().unwrap().iter().all(|a| a["id"]!="mytool"), "应用配置被删除");
        let chain = model.settings["apps"].as_array().unwrap().iter().find(|a| a["id"]=="mychain").unwrap();
        assert_eq!(chain["steps"], json!(["rider"]), "工具链内步骤引用被级联清理");
        assert!(model.param_history["values"].get("mytool").is_none(), "应用参数历史被清理");
        assert!(model.param_history["lastRun"].get("mytool").is_none(), "应用最近参数组合被清理");
        assert_eq!(model.settings["sets"][0]["buttons"], json!(["rider","mychain"]), "项目集挂接被清理");
        assert_eq!(model.settings["schedules"].as_array().unwrap().len(), 1, "直连被删工具的定时任务一并清理");
        assert_eq!(model.projects[0]["buttons"], json!(["rider","cursor"]), "工程按钮被清理且保留其它按钮");
        assert_eq!(model.projects[1]["buttons"], json!([]), "只挂了该应用的工程按钮清空");
        assert!(!remove_app(&mut model,"mytool"), "重复删除返回不存在");
    }
    #[test] fn param_defs_helper_validation_and_mru_history() {
        let mut s = settings(json!([]));
        s["apps"].as_array_mut().unwrap().push(json!({
            "id":"list-targets","label":"列出目标","command":"list.py","track":"","console":false,"cwd":"{projectRoot}","helper":true
        }));
        s["apps"].as_array_mut().unwrap().push(json!({
            "id":"task-runner","label":"构建","command":"build.bat {mode}","track":"","console":false,"cwd":"{projectRoot}",
            "paramDefs":[
                {"name":"mode","label":"模式","required":true,"allowCustom":false,"options":[{"value":"quick build","label":"QuickBuild"},{"value":"full verify"}],"provider":"list-targets"}
            ]
        }));
        assert!(validate_settings(&s).is_ok());
        assert!(!buttons_for_settings(&s).contains(&json!("list-targets")), "辅助工具不进入默认卡片按钮");
        let proj = json!({"id":"p1","buttons":["task-runner","list-targets"]});
        assert!(app_available(&s, &proj, "task-runner"));
        assert!(!app_available(&s, &proj, "list-targets"), "辅助工具不允许作为常规卡片应用打开");

        // 非法 provider 或重复参数名被拒绝
        let mut bad = s.clone();
        bad["apps"][5]["paramDefs"][0]["provider"] = json!("missing-tool");
        assert!(validate_settings(&bad).unwrap_err().contains("不存在"));
        let mut self_ref = s.clone();
        self_ref["apps"][5]["paramDefs"][0]["provider"] = json!("task-runner");
        assert!(validate_settings(&self_ref).unwrap_err().contains("不能引用自身"));

        // MRU 参数历史排序、按工程隔离与截断
        let mut hist = json!({"values":{},"lastRun":{},"lastRunByProject":{}});
        let mut m1 = serde_json::Map::new(); m1.insert("mode".into(), json!("aaa"));
        let mut m2 = serde_json::Map::new(); m2.insert("mode".into(), json!("bbb"));
        let mut m3 = serde_json::Map::new(); m3.insert("mode".into(), json!("aaa"));
        record_param_history(&mut hist, "builder", Some("proj-1"), &m1, 100);
        record_param_history(&mut hist, "builder", Some("proj-2"), &m2, 200);
        record_param_history(&mut hist, "builder", Some("proj-1"), &m3, 300);
        let items = hist["values"]["builder"]["mode"].as_array().unwrap();
        assert_eq!(items.len(), 2, "重复值去重后置顶");
        assert_eq!(items[0]["value"], json!("aaa"));
        assert_eq!(items[1]["value"], json!("bbb"));
        assert_eq!(hist["lastRun"]["builder"]["mode"], json!("aaa"));
        assert_eq!(hist["lastRunByProject"]["proj-1"]["builder"]["mode"], json!("aaa"));
        assert_eq!(hist["lastRunByProject"]["proj-2"]["builder"]["mode"], json!("bbb"));

        // workcopyType 推断：优先 pool.toml tags，其次目录结构，最后池名
        assert_eq!(infer_workcopy_type(&json!({"poolRoot":"D:/Pool-Full"}), &["lite".into()]), "tiny");
        assert_eq!(infer_workcopy_type(&json!({"poolRoot":"D:/Demo-Pool-Lite"}), &[]), "tiny");
        assert_eq!(infer_workcopy_type(&json!({"poolRoot":"D:/Demo-Pool-Full"}), &[]), "full");
    }
    #[test] fn app_category_and_project_target_validation_and_inference() {
        let mut s = settings(json!([]));
        s["apps"].as_array_mut().unwrap().push(json!({
            "id": "ping-tool", "label": "网络诊断", "category": "general", "projectTarget": "none",
            "command": "ping 127.0.0.1", "track": "", "console": true, "cwd": ""
        }));
        s["apps"].as_array_mut().unwrap().push(json!({
            "id": "app-build", "label": "应用构建", "category": "project",
            "command": "{python} {toolsetRoot}/toolset.py app-build --project-root {projectRoot}",
            "track": "Unity.exe", "console": true, "cwd": "{projectRoot}"
        }));
        assert!(validate_settings(&s).is_ok());
        assert_eq!(effective_project_target(&s["apps"][4]), "none");
        assert_eq!(effective_project_target(&s["apps"][5]), "required");
        assert_eq!(effective_project_target(&json!({"command":"echo hi","cwd":""})), "none");
        assert_eq!(effective_project_target(&json!({"command":"echo hi","cwd":"","projectTarget":"optional"})), "optional");

        let mut bad_pt = s.clone();
        bad_pt["apps"][4]["projectTarget"] = json!("always");
        assert!(validate_settings(&bad_pt).unwrap_err().contains("工程绑定模式"));

        let mut bad_cat = s.clone();
        bad_cat["apps"][4]["category"] = json!("a".repeat(40));
        assert!(validate_settings(&bad_cat).unwrap_err().contains("工具分类"));
    }
    #[test] fn default_apps_can_be_removed_cleanly() {
        let mut s = settings(json!([{"id":"lite","label":"工程池A","root":"D:/Pool"}]));
        s["sets"] = json!([{"id":"s1","label":"集","pools":[],"rules":[],"buttons":["rider","cursor","unity","builder"]}]);
        let mut model = Model {
            settings: s,
            projects: vec![json!({"id":"p1","buttons":["rider","cursor","unity","builder"]})],
            tasks: BTreeMap::new(),
            canceled: vec![],
            deps: crate::deps::Board::default(),
            sessions: crate::occupancy::Board::default(),
            schedules: json!({}),
            param_history: json!({"values":{"cursor":{"k":["v"]}},"lastRun":{"cursor":{"k":"v"}},"lastRunByProject":{"p1":{"cursor":{"k":"v"}}}}),
            pool_views: HashMap::new(),
            dirty_cache: HashMap::new(),
            update_handoff: false,
        };
        assert!(remove_app(&mut model, "cursor"), "默认应用 cursor 应可直接删除");
        assert!(model.settings["apps"].as_array().unwrap().iter().all(|a| a["id"] != "cursor"));
        assert_eq!(model.settings["sets"][0]["buttons"], json!(["rider","unity","builder"]));
        assert_eq!(model.projects[0]["buttons"], json!(["rider","unity","builder"]));
        assert!(model.param_history["values"].get("cursor").is_none());
        assert!(model.param_history["lastRun"].get("cursor").is_none());
        assert!(model.param_history["lastRunByProject"]["p1"].get("cursor").is_none());
    }
    #[test] fn new_cards_exclude_removed_apps() {
        let mut s = settings(json!([{"id":"lite","label":"工程池A","root":"D:/Pool"}]));
        s["apps"].as_array_mut().unwrap().retain(|a| a["id"]!="cursor");
        let default = buttons_for_settings(&s);
        assert!(default.iter().all(|b| b.as_str()!=Some("cursor")), "已删除的应用不会出现在新卡片默认按钮里");
        assert!(default.iter().any(|b| b.as_str()==Some("rider")));
    }
    #[test] fn app_available_follows_set_buttons() {
        let s = json!({"sets":[
            {"id":"s1","label":"集","pools":[],"rules":[{"field":"branch","op":"equals","value":"App_Daily"}],"buttons":["rider","builder"]}
        ]});
        let p = json!({"id":"p1","branch":"App_Daily","name":"Daily","tags":[],
            "buttons":["rider","cursor","builder"],"inspection":{"state":"ready","svnUrl":""}});
        assert!(app_available(&s,&p,"rider"), "集合挂接的按钮可用");
        assert!(app_available(&s,&p,"builder"));
        assert!(!app_available(&s,&p,"cursor"), "卡片自带但集合未挂接的按钮被拒绝");
        // 不属于任何集合时回退到卡片自身按钮
        let other = json!({"id":"p2","branch":"trunk","name":"trunk","tags":[],"buttons":["rider"],"inspection":{"state":"ready","svnUrl":""}});
        assert!(app_available(&s,&other,"rider"));
        assert!(!app_available(&s,&other,"builder"));
    }
    #[test] fn git_rules_match_owner_host_repo_and_url() {
        let s = json!({"sets":[
            {"id":"demo-owner","label":"example-org 的工具","pools":[],"rules":[
                {"field":"gitHost","op":"equals","value":"github"},
                {"field":"gitOwner","op":"equals","value":"example-org"}],"buttons":["cursor"]},
            {"id":"reader","label":"阅读器","pools":[],"rules":[
                {"field":"gitRepo","op":"contains","value":"reader"}],"buttons":["builder"]},
            {"id":"byurl","label":"远端","pools":[],"rules":[
                {"field":"gitUrl","op":"contains","value":"github.com/example-org"}],"buttons":["rider"]}
        ]});
        let p = json!({"id":"g1","origin":"git","branch":"master","name":"SampleReader","tags":[],"buttons":[],
            "inspection":{"state":"ready","gitHost":"github","gitOwner":"example-org","gitRepo":"sample-reader","gitUrl":"https://github.com/example-org/sample-reader.git"}});
        let (ids,buttons) = project_set_view(&s,&p);
        assert_eq!(ids, vec!["demo-owner","reader","byurl"]);
        assert_eq!(buttons, vec![json!("cursor"),json!("builder"),json!("rider")]);
        // 作者不匹配时该集合不命中。
        let other = json!({"id":"g2","origin":"git","branch":"main","name":"Other","tags":[],"buttons":[],
            "inspection":{"state":"ready","gitHost":"github","gitOwner":"someone","gitRepo":"notes","gitUrl":"https://github.com/someone/notes.git"}});
        let (ids2,_) = project_set_view(&s,&other);
        assert!(ids2.is_empty(), "没有任何 git 规则命中");
    }
    #[test] fn direct_input_probes_git_repo_and_sub_repos() {
        let base = temp_dir("git-input");
        let repo = base.join("SampleReader");
        fs::create_dir_all(repo.join(".git/refs/heads")).unwrap();
        fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(repo.join(".git/refs/heads/main"), "1234567890abcdef\n").unwrap();
        fs::write(repo.join(".git/config"), "[remote \"origin\"]\n\turl = https://github.com/example-org/sample-reader.git\n").unwrap();
        let proto = repo.join("SchemaRepo");
        fs::create_dir_all(proto.join(".git/refs/heads")).unwrap();
        fs::write(proto.join(".git/HEAD"), "ref: refs/heads/RelQA_S2_20261116\n").unwrap();
        let mut s = defaults(Path::new("D:/tools"));
        s["sets"] = json!([{
            "id": "with-sub",
            "label": "带子仓",
            "pools": [],
            "rules": [{"field": "vcs", "op": "equals", "value": "git"}],
            "buttons": ["cursor"],
            "subRepos": [{"label": "SchemaRepo", "path": "SchemaRepo", "vcs": "git"}]
        }]);
        assert!(validate_settings(&s).is_ok());
        let card = direct_input(&s, &[], &json!({"root":repo.to_string_lossy()}), &no_storage).unwrap();
        assert_eq!(card["origin"], "direct");
        assert_eq!(card["name"], "SampleReader");
        assert_eq!(card["branch"], "main");
        assert_eq!(card["inspection"]["vcs"], "git");
        assert_eq!(card["inspection"]["gitOwner"], "example-org");
        let mut m = model(s);
        add_project(&mut m, card.clone()).unwrap();
        let hydrated = hydrate_project(&m, &card);
        let subs = hydrated["inspection"]["subRepos"].as_array().unwrap();
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0]["label"], "SchemaRepo");
        assert_eq!(subs[0]["vcs"], "git");
        assert_eq!(subs[0]["branch"], "RelQA_S2_20261116");
        assert_eq!(subs[0]["state"], "ready");
        // 同池同入口名判重，同分支改用不同入口名允许共存：
        m.settings["pools"] = json!([{"id":"lite","label":"池","root":"D:/Pool"}]);
        let p1 = project_input(&m.settings, &[], &json!({"poolId":"lite","branch":"trunk"})).unwrap();
        let p2 = project_input(&m.settings, &[], &json!({"poolId":"lite","branch":"trunk"})).unwrap();
        assert_ne!(p1["id"], p2["id"], "每张卡拥有独立稳定 UUID");
        add_project(&mut m, p1).unwrap();
        assert!(add_project(&mut m, p2).unwrap_err().contains("入口名"));
        let p3 = project_input(&m.settings, &m.projects, &json!({"poolId":"lite","branch":"trunk","name":"trunk_feat2","pinnedSlot":true})).unwrap();
        assert_eq!(p3["origin"], json!("pool"));
        assert_eq!(p3["pinnedSlot"], json!(true));
        assert_eq!(p3["linkName"], json!("trunk_feat2"));
        assert!(!card_copy_id(&p3).is_empty(), "同池同分支第二张卡自动分配独立 copyId");
        add_project(&mut m, p3).unwrap();
        // 规则兼容：origin=direct + vcs=git 同时命中旧的 origin=git 规则。
        let legacy_set = json!({"pools":[],"rules":[{"field":"origin","op":"equals","value":"git"}]});
        assert!(set_matches(&legacy_set, &hydrated));
        let _ = fs::remove_dir_all(base);
    }
    #[test] fn normalize_strips_legacy_app_scope() {
        let mut s = settings(json!([]));
        s["apps"][0]["scope"] = json!("pool");
        s["apps"][0]["kinds"] = json!(["full"]);
        normalize_settings(&mut s);
        assert!(s["apps"][0].get("scope").is_none(), "工具 scope 已断代删除");
        assert!(s["apps"][0].get("kinds").is_none(), "工具 kinds 已断代删除");
    }
    #[test] fn app_deps_validation_and_normalization() {
        let mut s = settings(json!([]));
        s["apps"][0]["deps"] = json!([" SVN ", "git", "svn"]);
        normalize_settings(&mut s);
        assert_eq!(s["apps"][0]["deps"], json!(["svn", "git"]));
        assert!(validate_settings(&s).is_ok());
        let mut bad = s.clone();
        bad["apps"][0]["deps"] = json!(["unknown-dep"]);
        assert!(validate_settings(&bad).unwrap_err().contains("未知的运行依赖"));
        let mut empty = s.clone();
        empty["apps"][0]["deps"] = json!([]);
        normalize_settings(&mut empty);
        assert!(empty["apps"][0].get("deps").is_none());
    }
    #[test] fn concurrency_settings_validation_and_normalization() {
        let mut s = settings(json!([]));
        s["concurrency"] = json!({"unity-warmup": 3, "svn-io": 2});
        s["apps"][0]["concurrency"] = json!("unity-warmup, svn-io  unity-warmup");
        normalize_settings(&mut s);
        assert_eq!(s["apps"][0]["concurrency"], json!(["unity-warmup", "svn-io"]));
        assert!(validate_settings(&s).is_ok());

        let mut bad_limit = s.clone();
        bad_limit["concurrency"] = json!({"unity-warmup": 0});
        assert!(validate_settings(&bad_limit).unwrap_err().contains("上限"));

        let mut bad_key = s.clone();
        bad_key["apps"][0]["concurrency"] = json!(["bad/key"]);
        assert!(validate_settings(&bad_key).unwrap_err().contains("不合法"));
    }

    #[test] fn pool_cards_derive_inspection_from_single_pool_snapshot() {
        let s = pool_s();
        let card_a = project_input(&s, &[], &json!({"poolId":"lite","branch":"RelPub_S2_20261106"})).unwrap();
        let card_b = project_input(&s, &[], &json!({"poolId":"lite","branch":"AppDev_HotFix_20261130"})).unwrap();
        assert!(card_a.get("inspection").is_none(), "池化卡不持久化 inspection");

        let mut legacy = card_a.clone();
        legacy["inspection"] = json!({"state":"ready","slotId":"s03"});
        let synced = sync_projects(&s, &[legacy]);
        assert!(synced[0].get("inspection").is_none(), "sync_projects 剥离旧持久化 inspection");

        let mut m = model(s);
        m.projects = vec![card_a.clone(), card_b.clone()];
        // 未拉取快照前为 unchecked
        let before = derive_pool_inspection_with(&card_a, &m.pool_views, &m.dirty_cache, false);
        assert_eq!(before["state"], json!("unchecked"));

        // 初始快照：s03 挂着 RelPub_S2_20261106
        let slot_a = crate::occupancy::SlotInfo {
            id: "s03".into(), branch: "RelPub_S2_20261106".into(), copy: String::new(), link_name: String::new(),
            url: "http://svn/branches/RelPub_S2_20261106/".into(), revision: Some(880100),
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: "E:/Slots/s03".into(), link: "D:/Pool/work/RelPub_S2_20261106".into(),
            lease: None, vhdx: None, holds: vec![], hold_details: vec![],
        };
        crate::occupancy::apply_single_pool_slots(&mut m, "D:/Pool", Ok(vec![slot_a]));
        m.dirty_cache.insert((root_key("D:/Pool"), "s03".into(), "RelPub_S2_20261106".into()), Some(true));

        let view_a = derive_pool_inspection_with(&card_a, &m.pool_views, &m.dirty_cache, false);
        let view_b = derive_pool_inspection_with(&card_b, &m.pool_views, &m.dirty_cache, false);
        assert_eq!(view_a["state"], json!("ready"));
        assert_eq!(view_a["slotId"], json!("s03"));
        assert_eq!(view_a["svnUrl"], json!("http://svn/branches/RelPub_S2_20261106"));
        assert_eq!(view_a["dirty"], json!(true));
        assert_eq!(view_b["state"], json!("unmounted"));

        // 模拟槽 s03 被池外或任务副本切到 AppDev_HotFix_20261130：仅更新唯一快照，两张卡立刻同步派生
        let slot_b = crate::occupancy::SlotInfo {
            id: "s03".into(), branch: "AppDev_HotFix_20261130".into(), copy: String::new(), link_name: String::new(),
            url: "http://svn/branches/AppDev_HotFix_20261130".into(), revision: Some(880200),
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: "E:/Slots/s03".into(), link: "D:/Pool/work/AppDev_HotFix_20261130".into(),
            lease: None, vhdx: None, holds: vec![], hold_details: vec![],
        };
        crate::occupancy::apply_single_pool_slots(&mut m, "D:/Pool", Ok(vec![slot_b]));
        assert!(m.dirty_cache.is_empty(), "换分支后旧 dirty 观测自动淘汰");

        let view_a2 = derive_pool_inspection_with(&card_a, &m.pool_views, &m.dirty_cache, false);
        let view_b2 = derive_pool_inspection_with(&card_b, &m.pool_views, &m.dirty_cache, false);
        assert_eq!(view_a2["state"], json!("unmounted"), "被顶走的卡片立即派生为未挂槽，绝不残留旧 ready");
        assert_eq!(view_b2["state"], json!("ready"));
        assert_eq!(view_b2["slotId"], json!("s03"));
        assert!(view_b2.get("dirty").is_none());
    }

    #[test] fn derive_pool_inspection_verifies_slot_directory_on_disk() {
        let base = temp_dir("derive-fs");
        let wc = working_copy(&base, "s01", false);
        let s = settings(json!([{"id":"lite","label":"池","root": base.to_string_lossy()}]));
        let card = project_input(&s, &[], &json!({"poolId":"lite","branch":"trunk"})).unwrap();
        let slot = crate::occupancy::SlotInfo {
            id: "s01".into(), branch: "trunk".into(), copy: String::new(), link_name: String::new(),
            url: "http://svn/trunk".into(), revision: None,
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: wc.clone(), link: wc.clone(),
            lease: None, vhdx: None, holds: vec![], hold_details: vec![],
        };
        let mut views = PoolViews::new();
        views.insert(root_key(&base.to_string_lossy()), Ok(vec![slot]));
        let ok = derive_pool_inspection(&card, &views, &DirtyCache::new());
        assert_eq!(ok["state"], json!("ready"));

        // 删除 .svn 后立即派生为 blocked
        fs::remove_dir_all(Path::new(&wc).join(".svn")).unwrap();
        let bad = derive_pool_inspection(&card, &views, &DirtyCache::new());
        assert_eq!(bad["state"], json!("blocked"));
        assert!(bad["reason"].as_str().unwrap().contains("SVN"));
    }

    #[test] fn app_lock_policy_normalizes_and_validates() {
        let mut s = settings(json!([]));
        s["apps"][0]["lockPolicy"] = json!("kill-and-retry");
        normalize_settings(&mut s);
        assert_eq!(s["apps"][0]["lockPolicy"], json!("kill-and-retry"));
        assert!(validate_settings(&s).is_ok());

        let mut bad = settings(json!([]));
        bad["apps"][0]["lockPolicy"] = json!("force-nuke");
        assert!(validate_settings(&bad).unwrap_err().contains("lockPolicy"));
    }

    #[test] fn app_timeout_sec_normalizes_and_validates() {
        let mut s = settings(json!([]));
        s["apps"][0]["timeoutSec"] = json!(7200);
        normalize_settings(&mut s);
        assert_eq!(s["apps"][0]["timeoutSec"], json!(7200));
        assert!(validate_settings(&s).is_ok());

        // 0 或 null 视为沿用默认并清理
        s["apps"][0]["timeoutSec"] = json!(0);
        normalize_settings(&mut s);
        assert!(s["apps"][0].get("timeoutSec").is_none());
        assert!(validate_settings(&s).is_ok());

        let mut too_small = settings(json!([]));
        too_small["apps"][0]["timeoutSec"] = json!(10);
        assert!(validate_settings(&too_small).unwrap_err().contains("timeoutSec"));

        let mut too_large = settings(json!([]));
        too_large["apps"][0]["timeoutSec"] = json!(30000);
        assert!(validate_settings(&too_large).unwrap_err().contains("timeoutSec"));
    }

    #[test] fn unified_pool_card_multi_instance_and_legacy_copy_migration() {
        let s = pool_s();
        // 旧 origin=copy 卡片无损迁移为 origin=pool + pinnedSlot=true + linkName
        let legacy_copy = json!({
            "id": "copy-legacy-1",
            "origin": "copy",
            "poolId": "lite",
            "poolRoot": "D:/Pool",
            "branch": "trunk",
            "copyId": "c1a2b3c4",
            "name": "Feature2",
            "buttons": ["rider"]
        });
        let migrated = sync_projects(&s, &[legacy_copy]);
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0]["id"], json!("copy-legacy-1"));
        assert_eq!(migrated[0]["origin"], json!("pool"));
        assert_eq!(migrated[0]["pinnedSlot"], json!(true));
        assert_eq!(migrated[0]["copyId"], json!("c1a2b3c4"));
        assert_eq!(migrated[0]["linkName"], json!("Feature2"));
        assert_eq!(migrated[0]["customName"], json!(true));

        // 同一分支主卡 + 多开独占卡在快照中按 copyId 精确隔离，各自读取独立 link
        let main_card = project_input(&s, &[], &json!({"poolId":"lite","branch":"trunk"})).unwrap();
        let feat_card = migrated[0].clone();
        let slot_main = crate::occupancy::SlotInfo {
            id: "s01".into(), branch: "trunk".into(), copy: String::new(), link_name: "trunk".into(),
            url: "http://svn/trunk".into(), revision: Some(100),
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: "E:/Slots/s01".into(), link: "D:/Pool/work/trunk".into(),
            lease: None, vhdx: None, holds: vec![], hold_details: vec![],
        };
        let slot_feat = crate::occupancy::SlotInfo {
            id: "s02".into(), branch: "trunk".into(), copy: "c1a2b3c4".into(), link_name: "Feature2".into(),
            url: "http://svn/trunk".into(), revision: Some(101),
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: "E:/Slots/s02".into(), link: "D:/Pool/work/Feature2".into(),
            lease: None, vhdx: None, holds: vec!["filauncher-pin:copy-legacy-1".into()], hold_details: vec![],
        };
        let mut views = PoolViews::new();
        views.insert(root_key("D:/Pool"), Ok(vec![slot_main, slot_feat]));
        let view_main = derive_pool_inspection_with(&main_card, &views, &DirtyCache::new(), false);
        let view_feat = derive_pool_inspection_with(&feat_card, &views, &DirtyCache::new(), false);
        assert_eq!(view_main["slotId"], json!("s01"));
        assert_eq!(view_main["path"], json!("D:/Pool/work/trunk"));
        assert_eq!(view_feat["slotId"], json!("s02"));
        assert_eq!(view_feat["path"], json!("D:/Pool/work/Feature2"));
        assert_eq!(view_feat["linkName"], json!("Feature2"));

        // 能力派生：固定独占卡不显示收工，可移除，可原地更新与就地切分支
        let mut feat_hydrated = feat_card.clone();
        feat_hydrated["inspection"] = view_feat.clone();
        let caps_feat = crate::activity::derive_capabilities(&feat_hydrated, &json!({}));
        assert_eq!(caps_feat["canRemove"], json!(true));
        assert_eq!(caps_feat["canRelease"], json!(false));
        assert_eq!(caps_feat["canBorrow"], json!(false));
        assert_eq!(caps_feat["canUpdate"], json!(true));
    }

    #[test] fn pending_place_now_card_is_reusable_and_pool_helpers_are_consistent() {
        // 「立即分配槽位」首次失败：copyPending=true 但没有 copyId，不能被 same_named_copy 误判为已有独立副本，
        // 重试时通过 retryCardId 复用本卡即可补齐 copyId，不产生新卡片也不触发入口名判重误报。
        let pending = json!({
            "id": "pending-1", "origin": "pool", "poolId": "lite", "poolRoot": "D:/Pool",
            "branch": "AppDev_HotFix", "name": "AppDev_HotFix", "linkName": "AppDev_HotFix",
            "customName": false, "pinnedSlot": true, "copyPending": true,
            "buttons": [], "tags": [], "pinned": false
        });
        let target = copy_target(&pool_s(), &json!({"poolId":"lite","branch":"AppDev_HotFix","name":"AppDev_HotFix"}), "copy-create", "api").unwrap();
        assert!(card_copy_id(&pending).is_empty());
        assert!(!same_named_copy(&pending, &target), "无 copyId 的待分配卡不应被当成已存在的同名副本");
        assert!(is_pooled(&pending) && is_pinned_slot(&pending));
        assert_eq!(effective_link_name(&pending), "AppDev_HotFix");
        assert_eq!(link_name_key(&pending), "appdev_hotfix");

        // 重试复用时补上 copyId 后，同名副本判定才成立（后续重试直接走 existing 复用链路）。
        let mut reused = pending.clone();
        reused["copyId"] = target["copyId"].clone();
        assert!(same_named_copy(&reused, &target));
        assert_eq!(effective_link_name(&reused), "AppDev_HotFix");

        // 非法入口名字符按池引擎 branchDirName 规则归一化，避免拼出错误的稳定入口路径。
        assert_eq!(branch_dir_name("S2/Season:2026"), "S2_Season_2026");
        assert_eq!(branch_dir_name("trunk"), "trunk");
        assert!(valid_link_name("AppDev_HotFix"));
        assert!(valid_link_name("trunk-verify.1"));
        for bad in ["Trunk验收", "结算排查", "a b", "a/b", "abc.", "-abc", "..", ""] {
            assert!(!valid_link_name(bad), "should reject {bad:?}");
        }

        // 中文显示名与 ASCII linkName 解耦，且 drift 检测正确触发
        let decoupled = json!({
            "id": "p-dec", "origin": "pool", "poolId": "lite", "poolRoot": "D:/Pool",
            "branch": "trunk", "name": "Trunk验收", "customName": true, "linkName": "trunk-verify",
            "buttons": [], "tags": [], "pinned": false
        });
        assert_eq!(effective_link_name(&decoupled), "trunk-verify");
        let slot_drifted = crate::occupancy::SlotInfo {
            id: "s05".into(), branch: "trunk".into(), copy: String::new(), link_name: String::new(),
            url: "http://svn/trunk".into(), revision: Some(200),
            state: "idle".into(), phase: "ready".into(), target: String::new(),
            path: "G:/Slots/s05".into(), link: "D:/Pool/branch/trunk".into(),
            lease: None, vhdx: None, holds: vec![], hold_details: vec![],
        };
        let mut views = PoolViews::new();
        views.insert(root_key("D:/Pool"), Ok(vec![slot_drifted]));
        let insp = derive_pool_inspection_with(&decoupled, &views, &DirtyCache::new(), false);
        assert_eq!(insp["linkDrift"], json!(true));
        assert_eq!(insp["expectedLinkName"], json!("trunk-verify"));

        // sync_projects 会清理/修复历史非 ASCII linkName
        let dirty_non_copy = json!({
            "id": "p-bad1", "origin": "pool", "poolId": "lite", "poolRoot": "D:/Pool",
            "branch": "trunk", "name": "Trunk验收", "customName": true, "linkName": "Trunk验收"
        });
        let dirty_copy = json!({
            "id": "p-bad2", "origin": "pool", "poolId": "lite", "poolRoot": "D:/Pool",
            "branch": "trunk", "copyId": "abcdef12", "name": "结算排查", "customName": true, "linkName": "结算排查"
        });
        let sanitized = sync_projects(&pool_s(), &[dirty_non_copy, dirty_copy]);
        assert!(sanitized[0].get("linkName").is_none());
        assert_eq!(sanitized[1]["linkName"], json!("trunk_abcdef"));
        assert_eq!(effective_link_name(&sanitized[0]), "trunk");
        assert!(valid_link_name(sanitized[1]["linkName"].as_str().unwrap()));

        // copy_target 与 project_input 接受中文展示名 + ASCII linkName，拒绝非 ASCII linkName
        let ok_copy = copy_target(&pool_s(), &json!({"poolId":"lite","branch":"trunk","name":"结算排查","linkName":"settle-check"}), "copy-create", "api").unwrap();
        assert_eq!(ok_copy["name"], json!("结算排查"));
        assert_eq!(ok_copy["linkName"], json!("settle-check"));
        assert!(copy_target(&pool_s(), &json!({"poolId":"lite","branch":"trunk","name":"结算排查"}), "copy-create", "api").unwrap_err().contains("ASCII"));
        assert!(project_input(&pool_s(), &[], &json!({"poolId":"lite","branch":"trunk","name":"Trunk验收","linkName":"Trunk验收"})).unwrap_err().contains("ASCII"));
        let ok_pool = project_input(&pool_s(), &[], &json!({"poolId":"lite","branch":"trunk","name":"Trunk验收","linkName":"trunk-verify"})).unwrap();
        assert_eq!(ok_pool["name"], json!("Trunk验收"));
        assert_eq!(ok_pool["linkName"], json!("trunk-verify"));
    }

    #[test] fn patch_card_field_validation_allows_up_to_200_buttons_and_reports_specific_errors() {
        let buttons_26: Vec<Value> = (0..26).map(|i| json!(format!("tool-{i}"))).collect();
        assert!(validate_card_patch_fields(&json!({"name": "Trunk验收", "buttons": buttons_26, "tags": [], "pinned": false})).is_ok());

        let buttons_201: Vec<Value> = (0..201).map(|i| json!(format!("tool-{i}"))).collect();
        assert!(validate_card_patch_fields(&json!({"buttons": buttons_201})).unwrap_err().contains("buttons"));

        let tags_51: Vec<Value> = (0..51).map(|i| json!(format!("t{i}"))).collect();
        assert!(validate_card_patch_fields(&json!({"tags": tags_51})).unwrap_err().contains("tags"));
        assert!(validate_card_patch_fields(&json!({"name": "   "})).unwrap_err().contains("显示名称"));
        assert!(validate_card_patch_fields(&json!({"pinned": "yes"})).unwrap_err().contains("pinned"));
    }

    #[test] fn agent_hold_and_unhold_param_validation() {
        assert!(valid_agent_holder("agent-ci-run.1:worker_a"));
        assert!(!valid_agent_holder(""));
        assert!(!valid_agent_holder(&"a".repeat(121)));
        assert!(!valid_agent_holder("bad holder"));
        assert!(!valid_agent_holder("bad/holder"));
        assert!(!valid_agent_holder("中文"));

        let (hid, pid, ttl, mode, lbl) = parse_agent_hold_params(&json!({"holder":"lv-1","ownerPid":4242})).unwrap();
        assert_eq!((hid.as_str(), pid, ttl.as_str(), mode.as_str(), lbl.as_str()), ("filauncher-agent:lv-1", Some(4242), "30m", "exclusive", "Agent lv-1"));
        let (_, pid_none, ttl_custom, mode_attach, custom_lbl) = parse_agent_hold_params(&json!({"holder":"lv-1","ttl":"2h","mode":"attach","label":"  AgentCI 验收  "})).unwrap();
        assert_eq!((pid_none, ttl_custom.as_str(), mode_attach.as_str(), custom_lbl.as_str()), (None, "2h", "attach", "AgentCI 验收"));

        for bad in [
            json!({"ownerPid": 123}),
            json!({"holder": "bad id", "ownerPid": 123}),
            json!({"holder": "lv-1", "ownerPid": 0}),
            json!({"holder": "lv-1", "ownerPid": -5}),
            json!({"holder": "lv-1", "ownerPid": "123"}),
            json!({"holder": "lv-1", "ttl": "forever"}),
            json!({"holder": "lv-1", "ttl": "0m"}),
            json!({"holder": "lv-1", "ttl": "9h"}),
            json!({"holder": "lv-1", "mode": "shared"}),
            json!({"holder": "lv-1", "ownerPid": 10, "label": "line1\nline2"}),
        ] {
            assert!(parse_agent_hold_params(&bad).unwrap_err().starts_with("[INVALID_PARAMS]"), "should reject {bad}");
        }

        assert_eq!(parse_agent_unhold_params(&json!({"holder":"lv-1"})).unwrap(), "filauncher-agent:lv-1");
        assert_eq!(parse_agent_unhold_params(&json!({"holdId":"filauncher-agent:lv-1"})).unwrap(), "filauncher-agent:lv-1");
        assert_eq!(parse_agent_unhold_params(&json!({"holder":"lv-1","holdId":"filauncher-agent:lv-1"})).unwrap(), "filauncher-agent:lv-1");
        for bad in [
            json!({}),
            json!({"holdId": "filauncher:p1"}),
            json!({"holdId": "filauncher-pin:p1"}),
            json!({"holdId": "filauncher-task:c1"}),
            json!({"holdId": "filauncher-agent:"}),
            json!({"holdId": "filauncher-agent:bad id"}),
            json!({"holder": "lv-1", "holdId": "filauncher-agent:lv-2"}),
        ] {
            assert!(parse_agent_unhold_params(&bad).unwrap_err().starts_with("[INVALID_PARAMS]"), "should reject {bad}");
        }
    }

    #[test] fn agent_tools_descriptor_projection_filters_providers_and_internals() {
        let mut s = settings(json!([{"id":"full","label":"全量池","root":"D:/PoolFull"}]));
        s["apps"] = json!([
            {
                "id": "unity", "label": "Unity 编辑器", "kind": "tool", "category": "project", "exposeToAgent": true, "agentDesc": "启动 Unity 编辑器",
                "command": "unity.exe {projectRoot}", "track": "", "console": false, "runMode": "detach", "cwd": "{projectRoot}",
                "mutex": "unity-editor", "projectTarget": "required",
                "paramDefs": [{"name": "scene", "label": "场景", "default": "Main"}]
            },
            {
                "id": "hidden-gui", "label": "私有 GUI 工具", "kind": "tool", "category": "project",
                "command": "gui.exe {projectRoot}", "track": "", "console": false, "runMode": "detach", "cwd": "{projectRoot}"
            },
            {
                "id": "list-branches", "label": "分支列表", "kind": "provider", "helper": true,
                "command": "list.py", "track": "", "console": false, "cwd": ""
            },
            {
                "id": "internal-step", "label": "内部构建步", "kind": "tool", "internal": true, "category": "project",
                "command": "build.py {projectRoot}", "track": "", "console": true, "runMode": "captured", "cwd": "{projectRoot}",
                "mutex": ["build-lock"]
            },
            {
                "id": "full-verify", "label": "完整验收链", "kind": "chain", "category": "verify", "exposeToAgent": true,
                "steps": [{"id": "internal-step"}, {"id": "unity"}],
                "paramDefs": [{"name": "rev", "label": "版本"}]
            }
        ]);
        s["sets"] = json!([{
            "id": "demo-set", "label": "Demo", "pools": ["full"], "rules": [],
            "buttons": ["unity", "hidden-gui", "list-branches", "internal-step", "full-verify", "missing-tool"]
        }]);
        let card = json!({
            "id": "card-1", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
            "branch": "trunk", "name": "Trunk", "tags": [], "buttons": []
        });
        let compact_tools = project_tool_descriptors(&s, &card);
        let ids: Vec<&str> = compact_tools.iter().filter_map(|t| t["id"].as_str()).collect();
        assert_eq!(ids, vec!["unity", "full-verify"], "provider、internal、未开放与不存在的工具均被过滤");
        assert_eq!(compact_tools[0]["summary"], json!("启动 Unity 编辑器"));
        assert!(compact_tools[0].get("paramDefs").is_none(), "L1 精简摘要不含完整 paramDefs");

        let tools = project_tool_descriptors_with(&s, &card, false, false);
        assert_eq!(tools[0]["label"], json!("Unity 编辑器"));
        assert_eq!(tools[0]["kind"], json!("tool"));
        assert_eq!(tools[0]["category"], json!("project"));
        assert_eq!(tools[0]["runMode"], json!("detach"));
        assert_eq!(tools[0]["mutex"], json!(["unity-editor"]));
        assert_eq!(tools[0]["projectTarget"], json!("required"));
        assert_eq!(tools[0]["paramDefs"].as_array().unwrap().len(), 1);
        assert_eq!(tools[1]["kind"], json!("chain"));
        assert_eq!(tools[1]["runMode"], json!("captured"));
        assert_eq!(tools[1]["mutex"], json!(["build-lock", "unity-editor"]));
        assert_eq!(tools[1]["projectTarget"], json!("required"));

        // include_all=true 会返回未开放工具并标记 exposeToAgent=false
        let all_tools = project_tool_descriptors_with(&s, &card, true, false);
        assert_eq!(all_tools.len(), 3);
        assert_eq!(all_tools[1]["id"], json!("hidden-gui"));
        assert_eq!(all_tools[1]["exposeToAgent"], json!(false));

        // Agent 门禁与 L1/L2 渐进暴露
        assert!(check_external_tool_allowed("api", &json!({"caller":"agent"}), &s["apps"][1], "私有 GUI 工具").unwrap_err().starts_with("[TOOL_NOT_EXPOSED]"));
        assert!(check_external_tool_allowed("ui", &json!({"caller":"agent"}), &s["apps"][1], "私有 GUI 工具").is_ok());
        let mut m = model(s);
        m.projects = vec![card];
        let cat = build_agent_catalog(&m, Some("card-1"), Some("unity"), None).unwrap();
        assert_eq!(cat["count"], json!(1));
        assert_eq!(cat["items"][0]["id"], json!("unity"));
        let cat_engine = build_agent_catalog(&m, None, None, Some("engine")).unwrap();
        assert!(cat_engine["count"].as_u64().unwrap() >= 8);
        let d_eng = build_agent_describe(&m, "hold", Some("card-1")).unwrap();
        assert_eq!(d_eng["kind"], json!("engine"));
        assert_eq!(d_eng["http"]["path"], json!("/api/projects/{id}/hold"));
        let d_tool = build_agent_describe(&m, "unity", Some("card-1")).unwrap();
        assert_eq!(d_tool["kind"], json!("tool"));
        assert_eq!(d_tool["paramDefs"].as_array().unwrap().len(), 1);
        assert!(build_agent_describe(&m, "hidden-gui", None).unwrap_err().starts_with("[TOOL_NOT_EXPOSED]"));
        assert!(build_agent_describe(&m, "non-existent", None).unwrap_err().starts_with("[TOOL_NOT_FOUND]"));
    }

    #[test] fn agent_resolve_matches_ranks_idle_only_and_projects_workspace() {
        let s = settings(json!([
            {"id":"full","label":"全量池","root":"D:/PoolFull"},
            {"id":"lite","label":"精简池","root":"D:/PoolLite"}
        ]));
        let mut m = model(s);
        let c_unmounted = json!({
            "id": "c-unmounted", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
            "branch": "trunk", "name": "Trunk未挂", "linkName": "trunk-unmounted", "tags": ["verify"],
            "buttons": ["rider"], "pinned": true
        });
        let c_busy_agent = json!({
            "id": "c-busy-agent", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
            "branch": "trunk", "copyId": "cp1", "name": "Trunk忙Agent", "linkName": "trunk-busy", "tags": ["verify"],
            "buttons": ["rider"], "pinned": true
        });
        let c_idle_default = json!({
            "id": "c-idle-default", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
            "branch": "trunk", "copyId": "cp2", "name": "trunk", "tags": ["verify"],
            "buttons": ["rider"], "pinned": false
        });
        let c_idle_custom_pinned = json!({
            "id": "c-idle-custom", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
            "branch": "trunk", "copyId": "cp3", "name": "Trunk验收", "customName": true, "linkName": "trunk-verify",
            "tags": ["verify", "QA"], "buttons": ["rider", "unity"], "pinned": false
        });
        let c_busy_task = json!({
            "id": "c-busy-task", "origin": "pool", "poolId": "lite", "poolRoot": "D:/PoolLite",
            "branch": "App_Dev", "name": "DevTask", "linkName": "dev-task", "tags": ["dev"],
            "buttons": ["rider"], "pinned": false
        });
        let c_direct = json!({
            "id": "c-direct", "origin": "direct", "root": "E:/Work/MyRepo", "branch": "main",
            "name": "MyDirectRepo", "tags": ["local-tag"], "buttons": ["cursor"], "pinned": false,
            "inspection": {"state": "ready", "vcs": "git", "path": "E:/Work/MyRepo", "physicalPath": "E:/Work/MyRepo"}
        });
        m.projects = vec![
            c_unmounted.clone(), c_busy_agent.clone(), c_idle_default.clone(),
            c_idle_custom_pinned.clone(), c_busy_task.clone(), c_direct.clone(),
        ];
        m.pool_views.insert(root_key("D:/PoolFull"), Ok(vec![
            crate::occupancy::SlotInfo {
                id: "s01".into(), branch: "trunk".into(), copy: "cp1".into(), link_name: "trunk-busy".into(),
                url: "http://svn/trunk".into(), revision: Some(867900),
                state: "held".into(), phase: "ready".into(), target: String::new(),
                path: "G:/Slots/s01".into(), link: "D:/PoolFull/work/trunk-busy".into(),
                lease: None, vhdx: None, holds: vec!["filauncher-agent:other-agent".into()],
                hold_details: vec![crate::occupancy::SlotHold {
                    id: "filauncher-agent:other-agent".into(), at: "2026-01-01".into(),
                    path: "G:/Slots/s01".into(), label: "Other".into(),
                    pid: None, expires_at: String::new(), mode: "exclusive".into(),
                }],
            },
            crate::occupancy::SlotInfo {
                id: "s02".into(), branch: "trunk".into(), copy: "cp2".into(), link_name: "trunk".into(),
                url: "http://svn/trunk".into(), revision: Some(867910),
                state: "idle".into(), phase: "ready".into(), target: String::new(),
                path: "G:/Slots/s02".into(), link: "D:/PoolFull/work/trunk".into(),
                lease: None, vhdx: None, holds: vec![], hold_details: vec![],
            },
            crate::occupancy::SlotInfo {
                id: "s03".into(), branch: "trunk".into(), copy: "cp3".into(), link_name: "trunk-verify".into(),
                url: "http://svn/trunk".into(), revision: Some(867933),
                state: "idle".into(), phase: "ready".into(), target: String::new(),
                path: "G:/Slots/s03".into(), link: "D:/PoolFull/work/trunk-verify".into(),
                lease: None, vhdx: None, holds: vec!["filauncher-pin:c-idle-custom".into()],
                hold_details: vec![crate::occupancy::SlotHold {
                    id: "filauncher-pin:c-idle-custom".into(), at: "2026-01-01".into(),
                    path: "G:/Slots/s03".into(), label: "固定独占".into(),
                    pid: None, expires_at: String::new(), mode: String::new(),
                }],
            },
        ]));
        m.pool_views.insert(root_key("D:/PoolLite"), Ok(vec![
            crate::occupancy::SlotInfo {
                id: "s09".into(), branch: "App_Dev".into(), copy: String::new(), link_name: "dev-task".into(),
                url: "http://svn/branches/App_Dev".into(), revision: Some(900001),
                state: "idle".into(), phase: "ready".into(), target: String::new(),
                path: "G:/Lite/s09".into(), link: "D:/PoolLite/work/dev-task".into(),
                lease: None, vhdx: None, holds: vec![], hold_details: vec![],
            },
        ]));
        m.dirty_cache.insert((root_key("D:/PoolFull"), "s03".into(), "trunk".into()), Some(false));
        m.tasks.insert("t-running".into(), json!({"id":"t-running","projectId":"c-busy-task","state":"working","action":"open"}));

        // 1) 综合排序：ready + idle + custom linkName (含 pin hold 不算忙) > ready + idle + default > ready + busy(agent hold) > unmounted
        let q = parse_resolve_query(&json!({"branch": "trunk", "tags": ["VERIFY"], "workcopyType": "FULL"})).unwrap();
        let ranked = resolve_candidates_in_model(&m, &q, false).unwrap();
        let order: Vec<&str> = ranked.iter().filter_map(|c| c["id"].as_str()).collect();
        assert_eq!(order, vec!["c-idle-custom", "c-idle-default", "c-busy-agent", "c-unmounted"]);

        // 2) workspace 投影校验：区分 workPath 与 physicalPath，推荐进程路径为 physicalPath
        let ws = build_workspace_view(&m.settings, &ranked[0]);
        assert_eq!(ws["projectId"], json!("c-idle-custom"));
        assert_eq!(ws["origin"], json!("pool"));
        assert_eq!(ws["workPath"], json!("D:/PoolFull/work/trunk-verify"));
        assert_eq!(ws["physicalPath"], json!("G:/Slots/s03"));
        assert_eq!(ws["recommendedProcessPath"], json!("G:/Slots/s03"));
        assert_eq!(ws["revision"], json!(867933));
        assert_eq!(ws["dirty"], json!(false));
        assert_eq!(ws["slotId"], json!("s03"));
        assert_eq!(ws["occupied"], json!(false), "仅 pin 锁不视为 occupied");
        assert!(ws["pathNote"].as_str().unwrap().contains("physicalPath"));
        assert_eq!(ws["tools"].as_array().unwrap().len(), 0, "未标记 exposeToAgent 的默认示例工具不暴露");
        assert_eq!(ws["readiness"]["mounted"], json!(true));
        assert_eq!(ws["readiness"]["clean"], json!(true));
        assert_eq!(ws["readiness"]["agentHeld"], json!(false));

        // 3) idleOnly 排除 agent hold、活跃任务与活跃 GUI 会话；但传 self holder 不自锁
        let q_idle = parse_resolve_query(&json!({"branch": "trunk", "idleOnly": true})).unwrap();
        let idle_list = resolve_candidates_in_model(&m, &q_idle, false).unwrap();
        assert!(!idle_list.iter().any(|c| c["id"] == "c-busy-agent"), "带 filauncher-agent: 锁的槽位应被 idleOnly 排除");

        let q_self = parse_resolve_query(&json!({"linkName": "TRUNK-BUSY", "idleOnly": true, "holder": "other-agent"})).unwrap();
        assert_eq!(resolve_candidates_in_model(&m, &q_self, false).unwrap()[0]["id"], json!("c-busy-agent"), "自身 holder 不把自己挡在外面");

        let q_busy_only = parse_resolve_query(&json!({"linkName": "TRUNK-BUSY", "idleOnly": true})).unwrap();
        assert!(resolve_candidates_in_model(&m, &q_busy_only, false).unwrap_err().starts_with("[WORKSPACE_BUSY]"));

        let q_task_busy = parse_resolve_query(&json!({"poolId": "lite", "idleOnly": true})).unwrap();
        assert!(resolve_candidates_in_model(&m, &q_task_busy, false).unwrap_err().starts_with("[WORKSPACE_BUSY]"));

        // 4) 活跃 GUI 会话在 exclusive 下触发 WORKSPACE_BUSY，在 attach 模式下允许协作附着
        m.sessions.insert("c-direct".into(), crate::occupancy::Entry { state: "active".into(), ..Default::default() });
        let q_direct_idle = parse_resolve_query(&json!({"origin": "direct", "idleOnly": true})).unwrap();
        assert!(resolve_candidates_in_model(&m, &q_direct_idle, false).unwrap_err().starts_with("[WORKSPACE_BUSY]"));
        let q_direct_attach = parse_resolve_query(&json!({"origin": "direct", "idleOnly": true, "mode": "attach"})).unwrap();
        assert_eq!(resolve_candidates_in_model(&m, &q_direct_attach, false).unwrap()[0]["id"], json!("c-direct"));
        m.sessions.clear();

        // 5) 直连卡投影：workPath == physicalPath == recommendedProcessPath == root
        let q_direct = parse_resolve_query(&json!({"origin": "direct", "name": "mydirectrepo", "tags": ["LOCAL-TAG"]})).unwrap();
        let direct_res = resolve_candidates_in_model(&m, &q_direct, false).unwrap();
        assert_eq!(direct_res.len(), 1);
        let dws = build_workspace_view(&m.settings, &direct_res[0]);
        assert_eq!(dws["origin"], json!("direct"));
        assert_eq!(dws["workPath"], json!("E:/Work/MyRepo"));
        assert_eq!(dws["physicalPath"], json!("E:/Work/MyRepo"));
        assert_eq!(dws["recommendedProcessPath"], json!("E:/Work/MyRepo"));

        // 6) 无匹配与非法参数错误码
        let q_none = parse_resolve_query(&json!({"branch": "no-such-branch"})).unwrap();
        assert!(resolve_candidates_in_model(&m, &q_none, false).unwrap_err().starts_with("[NO_MATCHING_WORKSPACE]"));
        assert!(parse_resolve_query(&json!({"origin": "invalid"})).err().unwrap().starts_with("[INVALID_PARAMS]"));
        assert!(parse_resolve_query(&json!({"tags": "not-array"})).err().unwrap().starts_with("[INVALID_PARAMS]"));
        assert!(parse_resolve_query(&json!({"targetRevision": -1})).err().unwrap().starts_with("[INVALID_PARAMS]"));
        assert!(parse_resolve_query(&json!({"targetRevision": 0})).err().unwrap().starts_with("[INVALID_PARAMS]"));
        assert!(parse_resolve_query(&json!({"targetRevision": "abc"})).err().unwrap().starts_with("[INVALID_PARAMS]"));

        // 7) candidate summary 透出 revision，targetRevision 优先选最接近的空闲槽位（且不突破 state/busy/claimed）
        let q_rev = parse_resolve_query(&json!({"branch": "trunk", "idleOnly": true, "targetRevision": 867912})).unwrap();
        let rev_ranked = resolve_candidates_in_model(&m, &q_rev, false).unwrap();
        let rev_order: Vec<&str> = rev_ranked.iter().filter_map(|c| c["id"].as_str()).collect();
        assert_eq!(rev_order[0], "c-idle-default", "867910 距 867912 最近，应排在 867933 之前");
        assert_eq!(rev_order[1], "c-idle-custom");
        assert_eq!(build_candidate_summary(&rev_ranked[0])["revision"], json!(867910));
        assert_eq!(build_candidate_summary(&rev_ranked[1])["revision"], json!(867933));
        assert_eq!(build_candidate_summary(&rev_ranked[2])["revision"], Value::Null);
    }

    #[test] fn parse_svn_dirty_lines_ignores_ignore_changelists() {
        let sample = "\n\
M       F:\\slots\\s03\\AppCore\\Foo.cpp\n\
\n\
--- Changelist 'ignore':\n\
M       F:\\slots\\s03\\Project\\Assets\\Plugins\\X86_64\\AppCore.stable\n\
\n\
--- Changelist 'IGNORE-ON-COMMIT':\n\
M       F:\\slots\\s03\\Local.cfg\n\
\n\
--- Changelist 'feature-work':\n\
A       F:\\slots\\s03\\AppCore\\Bar.h\n";
        let lines = parse_svn_dirty_lines(sample);
        assert_eq!(lines, vec![
            "M       F:\\slots\\s03\\AppCore\\Foo.cpp",
            "A       F:\\slots\\s03\\AppCore\\Bar.h",
        ]);
        let only_ignored = "\n--- Changelist 'ignore':\nM       foo/AppCore.stable\n";
        assert!(parse_svn_dirty_lines(only_ignored).is_empty());

        let localized = "\n\
M       F:\\slots\\s05\\AppCore\\Foo.cpp\n\
\n\
--- 修改列表 'ignore':\n\
M       F:\\slots\\s05\\Project\\Assets\\Plugins\\X86_64\\GameCore.stable\n\
\n\
--- 修改列表 'IGNORE-ON-COMMIT':\n\
M       F:\\slots\\s05\\Local.cfg\n\
\n\
--- 修改列表 'feature-work':\n\
A       F:\\slots\\s05\\AppCore\\Bar.h\n";
        assert_eq!(parse_svn_dirty_lines(localized), vec![
            "M       F:\\slots\\s05\\AppCore\\Foo.cpp",
            "A       F:\\slots\\s05\\AppCore\\Bar.h",
        ]);

        let localized_full_colon = "\n--- 修改列表 'ignore'：\nM       foo/GameCore.stable\n";
        assert!(parse_svn_dirty_lines(localized_full_colon).is_empty());
        let localized_only_ignored = "\n--- 修改列表 'ignore':\nM       foo/GameCore.stable\n";
        assert!(parse_svn_dirty_lines(localized_only_ignored).is_empty());
    }

    #[test] fn seat_claim_lifecycle_resolve_and_sync() {
        let dir = std::env::temp_dir().join(format!("filauncher-seat-test-{}", uuid::Uuid::new_v4().simple()));
        let host = Arc::new(crate::host::HeadlessHost::new());
        let s = settings(json!([{"id":"lite","label":"精简池","root":"D:/PoolLite"}]));
        let state = initialize(dir.clone(), host, dir.clone()).unwrap();
        {
            let mut m = state.model.lock().unwrap();
            m.settings = s.clone();
            m.projects = vec![
                json!({
                    "id": "seat-1", "origin": "pool", "poolId": "lite", "poolRoot": "D:/PoolLite",
                    "branch": "trunk", "name": "seat1", "linkName": "seat1", "tags": ["dev"],
                    "buttons": [], "pinned": false, "claimable": true
                }),
                json!({
                    "id": "seat-2", "origin": "pool", "poolId": "lite", "poolRoot": "D:/PoolLite",
                    "branch": "trunk", "name": "seat2", "linkName": "seat2", "tags": ["dev"],
                    "buttons": [], "pinned": false, "claimable": false
                }),
            ];
            persist(&state, &m).unwrap();
        }

        // sync_projects 保留并归一化 claimable 与 claim
        {
            let m = state.model.lock().unwrap();
            let synced = sync_projects(&m.settings, &[
                json!({"id":"x1","origin":"pool","poolId":"lite","poolRoot":"D:/PoolLite","branch":"trunk","claimable":true,"claim":{"summary":"任务A","tone":"bad"}}),
                json!({"id":"x2","origin":"direct","root":dir.to_string_lossy(),"claim":{"summary":""}}),
            ]);
            assert_eq!(synced[0]["claimable"], json!(true));
            assert_eq!(synced[0]["claim"]["summary"], json!("任务A"));
            assert_eq!(synced[0]["claim"]["tone"], json!("warn"));
            assert_eq!(synced[1]["claimable"], json!(false));
            assert_eq!(synced[1]["claim"], Value::Null);
        }

        // 未占位时 PATCH 返回 NOT_CLAIMED
        let err = dispatch(&state, "PATCH", "/api/projects/seat-1/claim", json!({"detail":"x"}), "api").unwrap_err();
        assert!(err.starts_with("[NOT_CLAIMED]"), "{err}");

        // claim 成功
        let res = dispatch(&state, "POST", "/api/projects/seat-1/claim", json!({
            "summary": "调试协议", "detail": "第 1 阶段", "ref": "https://example.com/1",
            "owner": "alice", "tone": "warn", "checkDirty": false
        }), "api").unwrap();
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["claim"]["summary"], json!("调试协议"));
        assert_eq!(res["claim"]["owner"], json!("alice"));
        assert_eq!(res["claim"]["tone"], json!("warn"));

        // 重复 claim 返回 SEAT_OCCUPIED
        let err = dispatch(&state, "POST", "/api/projects/seat-1/claim", json!({
            "summary": "抢占", "checkDirty": false
        }), "api").unwrap_err();
        assert!(err.starts_with("[SEAT_OCCUPIED]"), "{err}");

        // PATCH claim 更新字段与清空可选字段
        let upd = dispatch(&state, "PATCH", "/api/projects/seat-1/claim", json!({
            "detail": null, "ref": "https://example.com/2", "tone": "info"
        }), "api").unwrap();
        assert_eq!(upd["claim"]["summary"], json!("调试协议"));
        assert!(upd["claim"].get("detail").is_none());
        assert_eq!(upd["claim"]["ref"], json!("https://example.com/2"));
        assert_eq!(upd["claim"]["tone"], json!("info"));

        // resolve --claimable / --unclaimedOnly
        {
            let m = state.model.lock().unwrap();
            let q_claimable = parse_resolve_query(&json!({"claimable": true})).unwrap();
            let matched = resolve_candidates_in_model(&m, &q_claimable, false).unwrap();
            assert_eq!(matched.len(), 1);
            assert_eq!(matched[0]["id"], json!("seat-1"));
            let ws = build_workspace_view(&m.settings, &matched[0]);
            assert_eq!(ws["claimable"], json!(true));
            assert_eq!(ws["claimed"], json!(true));
            assert_eq!(ws["readiness"]["claimed"], json!(true));

            let q_unclaimed = parse_resolve_query(&json!({"claimable": true, "unclaimedOnly": true})).unwrap();
            assert!(resolve_candidates_in_model(&m, &q_unclaimed, false).unwrap_err().starts_with("[SEAT_OCCUPIED]"));

            // catalog & describe 包含 claim / unclaim
            let cat = build_agent_catalog(&m, None, None, Some("engine")).unwrap();
            let ids: Vec<&str> = cat["items"].as_array().unwrap().iter().filter_map(|i| i["id"].as_str()).collect();
            assert!(ids.contains(&"claim") && ids.contains(&"unclaim"));
            assert_eq!(build_agent_describe(&m, "claim", None).unwrap()["kind"], json!("engine"));
            assert_eq!(build_agent_describe(&m, "unclaim", None).unwrap()["kind"], json!("engine"));
        }

        // PATCH 开关 claimable
        let patched = dispatch(&state, "PATCH", "/api/projects/seat-2", json!({"claimable": true}), "api").unwrap();
        assert_eq!(patched["claimable"], json!(true));

        // force 接管
        let taken = dispatch(&state, "POST", "/api/projects/seat-1/claim", json!({
            "summary": "强制接管", "force": true, "checkDirty": false
        }), "api").unwrap();
        assert_eq!(taken["claim"]["summary"], json!("强制接管"));

        // unclaim 与 DELETE /claim 幂等释放
        let rel = dispatch(&state, "POST", "/api/projects/seat-1/unclaim", json!({"checkDirty": false}), "api").unwrap();
        assert_eq!(rel["wasClaimed"], json!(true));
        assert_eq!(rel["project"]["claim"], Value::Null);
        let rel2 = dispatch(&state, "DELETE", "/api/projects/seat-1/claim", json!({"checkDirty": false}), "api").unwrap();
        assert_eq!(rel2["wasClaimed"], json!(false));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test] fn vhdx_metadata_flows_from_slot_to_inspection_workspace_and_catalog() {
        let pool_json = json!({
            "slots": [{
                "id": "s05",
                "branch": "trunk",
                "phase": "ready",
                "path": "G:\\workspace\\Full-Slots\\s05",
                "link": "D:\\workspace\\Full\\work\\trunk-verify",
                "linkName": "trunk-verify",
                "url": "http://svn.example.com/proj/trunk",
                "revision": 12345,
                "vhdx": {
                    "base": "b01",
                    "child": "s05",
                    "vhdxPath": "G:\\workspace\\Full-VHDX\\b01\\verify-s05.vhdx",
                    "blockSizeMB": 1
                },
                "holds": []
            }]
        });
        let parsed = crate::occupancy::parse_slots_value(&pool_json).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].vhdx.as_ref().unwrap()["base"], json!("b01"));

        let mut views = PoolViews::new();
        views.insert(root_key("D:/workspace/Full"), Ok(parsed));
        let card = json!({
            "id": "full-1",
            "name": "Trunk验收",
            "origin": "pool",
            "poolId": "full",
            "poolRoot": "D:/workspace/Full",
            "branch": "trunk",
            "linkName": "trunk-verify",
        });
        let insp = derive_pool_inspection_with(&card, &views, &DirtyCache::new(), false);
        assert_eq!(insp["vhdx"]["base"], json!("b01"));
        assert_eq!(insp["vhdx"]["child"], json!("s05"));
        assert_eq!(insp["vhdx"]["blockSizeMB"], json!(1));

        let mut hydrated = card.clone();
        hydrated["inspection"] = insp;
        let ws = build_workspace_view(&json!({"apps": []}), &hydrated);
        assert_eq!(ws["vhdx"]["vhdxPath"], json!("G:\\workspace\\Full-VHDX\\b01\\verify-s05.vhdx"));
        assert_eq!(ws["readiness"]["isVhdx"], json!(true));

        let dir = std::env::temp_dir().join(format!("filauncher-vhdx-test-{}", uuid::Uuid::new_v4().simple()));
        let host = Arc::new(crate::host::HeadlessHost::new());
        let state = initialize(dir.clone(), host, dir.clone()).unwrap();
        let m = state.model.lock().unwrap();
        let cat = build_agent_catalog(&m, None, None, Some("engine")).unwrap();
        let ids: Vec<&str> = cat["items"].as_array().unwrap().iter().filter_map(|i| i["id"].as_str()).collect();
        assert!(ids.contains(&"vhdx"));
        assert_eq!(build_agent_describe(&m, "vhdx", None).unwrap()["id"], json!("vhdx"));
        drop(m);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test] fn auto_expand_validation_naming_limit_and_copy_pending_busy() {
        // 1) 参数校验
        let ok_q = parse_resolve_query(&json!({
            "poolId": "full", "branch": "trunk", "idleOnly": true, "autoExpand": true
        })).unwrap();
        assert!(ok_q.auto_expand);
        assert_eq!(ok_q.max_branch_slots, 4);

        let ok_bound = parse_resolve_query(&json!({
            "poolId": "full", "branch": "trunk", "autoExpand": true, "maxBranchSlots": 16
        })).unwrap();
        assert_eq!(ok_bound.max_branch_slots, 16);

        for bad_body in [
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "maxBranchSlots": 0}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "maxBranchSlots": 17}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "all": true}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "id": "c1"}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "linkName": "trunk-verify"}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "origin": "direct"}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "claimable": true}),
            json!({"poolId": "full", "branch": "trunk", "autoExpand": true, "unclaimedOnly": true}),
            json!({"poolId": "full", "autoExpand": true}),
            json!({"branch": "trunk", "autoExpand": true}),
        ] {
            let err = parse_resolve_query(&bad_body).err().unwrap_or_default();
            assert!(err.starts_with("[INVALID_PARAMS]"), "expected INVALID_PARAMS for {bad_body}, got {err}");
        }

        // 2) 工程池解析、唯一入口命名、上限检查与 copyPending 互斥
        let mut m = model(settings(json!([
            {"id": "full", "label": "全量池", "root": "D:/PoolFull"},
            {"id": "lite", "label": "精简池", "root": "D:/PoolLite"}
        ])));
        m.projects = vec![
            json!({
                "id": "c1", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
                "branch": "trunk", "linkName": "trunk-auto-1", "name": "trunk-auto-1",
                "workcopyType": "full", "copyPending": true
            }),
            json!({
                "id": "c2", "origin": "pool", "poolId": "full", "poolRoot": "D:/PoolFull",
                "branch": "features/a", "linkName": "features-a-auto-1", "name": "features-a-auto-1",
                "workcopyType": "full"
            }),
        ];
        // copyPending 视作 busy
        assert!(is_card_occupied_for(&m.projects[0], "exclusive", None));
        assert!(is_card_occupied_for(&m.projects[0], "attach", None));

        let q_by_type = parse_resolve_query(&json!({"workcopyType": "full", "branch": "trunk", "autoExpand": true, "maxBranchSlots": 2})).unwrap();
        assert_eq!(resolve_pool_for_auto_expand(&m, &q_by_type).unwrap(), ("full".into(), "D:/PoolFull".into()));

        // pool_views 中也已占 trunk-auto-2 时，应跳过并生成 trunk-auto-3
        let slots_json = json!({"slots": [{
            "id": "s02", "branch": "trunk", "phase": "ready", "path": "D:/Slots/s02",
            "linkName": "trunk-auto-2", "holds": []
        }]});
        m.pool_views.insert(root_key("D:/PoolFull"), Ok(crate::occupancy::parse_slots_value(&slots_json).unwrap()));
        assert_eq!(next_auto_expand_link_name(&m, "D:/PoolFull", "trunk"), "trunk-auto-3");
        assert_eq!(next_auto_expand_link_name(&m, "D:/PoolFull", "features/a"), "features-a-auto-2");

        let card = build_auto_expand_card(&m, "full", "D:/PoolFull", "trunk", &q_by_type).unwrap();
        assert_eq!(card["linkName"], json!("trunk-auto-3"));
        assert_eq!(card["pinnedSlot"], json!(false));
        assert_eq!(card["claimable"], json!(false));
        assert_eq!(card["copyPending"], json!(true));
        m.projects.push(card);

        // 达到 maxBranchSlots=2 后拒绝扩容
        let limit_err = build_auto_expand_card(&m, "full", "D:/PoolFull", "trunk", &q_by_type).unwrap_err();
        assert!(limit_err.starts_with("[SLOT_LIMIT_REACHED]"), "{limit_err}");
    }

    #[test] fn pool_toml_limits_enforce_max_slots_and_max_per_branch() {
        let pool_dir = std::env::temp_dir().join(format!("fi-pool-limits-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&pool_dir).unwrap();
        fs::write(
            pool_dir.join("pool.toml"),
            "maxSlots = 3\n[autoExpand]\nmaxPerBranch = 2\ndefaultKeep = 1\nkeepByBranch = { trunk = 4 }\nminBaseFreeGiB = 120\n",
        ).unwrap();
        let pool_str = normalize_root(&pool_dir.to_string_lossy());
        let limits = pool_toml_limits(&pool_str);
        assert_eq!(limits.max_slots, Some(3));
        assert_eq!(limits.max_per_branch, Some(2));
        assert_eq!(limits.default_keep, 1);
        assert_eq!(limits.keep_for_branch("trunk"), 4);
        assert_eq!(limits.keep_for_branch("feat"), 1);
        assert_eq!(limits.min_base_free_gib, 120);

        let mut m = model(settings(json!([
            {"id": "full", "label": "全量池", "root": pool_str}
        ])));
        m.projects = vec![
            json!({"id": "c1", "origin": "pool", "poolId": "full", "poolRoot": pool_str, "branch": "trunk", "linkName": "trunk-auto-1"}),
            json!({"id": "c2", "origin": "pool", "poolId": "full", "poolRoot": pool_str, "branch": "trunk", "linkName": "trunk-auto-2"}),
        ];

        // 调用方尝试把 maxBranchSlots 拉到 16，仍应被服务端 maxPerBranch=2 截断
        let q_high = parse_resolve_query(&json!({
            "poolId": "full", "branch": "trunk", "autoExpand": true, "maxBranchSlots": 16
        })).unwrap();
        let branch_err = build_auto_expand_card(&m, "full", &pool_str, "trunk", &q_high).unwrap_err();
        assert!(branch_err.contains("maxBranchSlots=2"), "{branch_err}");

        // 其他分支再加 1 个后，全池达到 maxSlots=3，继续扩新分支应被全池上限拦截
        m.projects.push(json!({"id": "c3", "origin": "pool", "poolId": "full", "poolRoot": pool_str, "branch": "feat-a", "linkName": "feat-a-auto-1"}));
        let q_other = parse_resolve_query(&json!({
            "poolId": "full", "branch": "feat-b", "autoExpand": true
        })).unwrap();
        let total_err = build_auto_expand_card(&m, "full", &pool_str, "feat-b", &q_other).unwrap_err();
        assert!(total_err.contains("maxSlots=3"), "{total_err}");

        fs::remove_dir_all(&pool_dir).ok();
    }

    #[test]
    fn workspace_lifecycle_describes_shared_vhdx_pinned_direct_and_pool_toml_overrides() {
        let pool_dir = std::env::temp_dir().join(format!("filauncher-lc-test-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&pool_dir).unwrap();
        let pool_str = normalize_root(&pool_dir.to_string_lossy());

        // 1) Shared VHDX pool slot with active Agent hold and dirty=true
        let shared_card = json!({
            "id": "c-shared",
            "origin": "pool",
            "poolId": "full",
            "poolRoot": pool_str,
            "branch": "trunk",
            "linkName": "trunk-s03",
            "inspection": {
                "state": "ready",
                "slotId": "s03",
                "branch": "trunk",
                "revision": 189120,
                "dirty": true,
                "vhdx": {"baseKey": "trunk"}
            }
        });
        let lc_shared = build_workspace_lifecycle(&shared_card, Some("filauncher-agent:job-1"));
        assert_eq!(lc_shared["slotMode"], json!("shared-pool"));
        assert_eq!(lc_shared["cachePolicy"], json!("preserve"));
        assert_eq!(lc_shared["isVhdx"], json!(true));
        assert_eq!(lc_shared["unholdHint"], json!("launcher-ctl unhold --link trunk-s03 --holder job-1"));
        assert!(lc_shared["stateSummary"].as_str().unwrap().contains("VHDX 差分盘"));
        assert!(lc_shared["beforeUse"].as_array().unwrap().iter().any(|v| v.as_str().unwrap().contains("dirty=true")));
        assert!(lc_shared["afterUse"].as_array().unwrap().iter().any(|v| v.as_str().unwrap().contains("vhdx reset")));
        assert!(lc_shared["afterUse"].as_array().unwrap().iter().any(|v| v.as_str().unwrap().contains("拷出")));

        // 2) Pinned pool slot
        let pinned_card = json!({
            "id": "c-pinned",
            "origin": "pool",
            "pinnedSlot": true,
            "poolId": "lite",
            "poolRoot": pool_str,
            "branch": "main",
            "inspection": {"state": "ready", "slotId": "s01", "dirty": false}
        });
        let lc_pinned = build_workspace_lifecycle(&pinned_card, None);
        assert_eq!(lc_pinned["slotMode"], json!("pinned-pool"));
        assert!(lc_pinned["afterUse"].as_array().unwrap().iter().any(|v| v.as_str().unwrap().contains("固定独占")));

        // 3) Direct directory
        let direct_card = json!({
            "id": "c-direct",
            "origin": "direct",
            "root": "D:/work/MyRepo",
            "branch": "main",
            "inspection": {"state": "ready", "dirty": false}
        });
        let lc_direct = build_workspace_lifecycle(&direct_card, None);
        assert_eq!(lc_direct["slotMode"], json!("direct"));
        assert_eq!(lc_direct["cachePolicy"], json!("user-managed"));

        // 4) pool.toml [lifecycle] override
        fs::write(
            pool_dir.join("pool.toml"),
            r#"
[lifecycle]
cachePolicy = "reset-on-release"
beforeUse = ["检查自定义前置条件"]
afterUse = "按池规范重置"
notes = ["热缓存说明"]
"#,
        ).unwrap();
        let lc_override = build_workspace_lifecycle(&shared_card, None);
        assert_eq!(lc_override["cachePolicy"], json!("reset-on-release"));
        assert!(lc_override["beforeUse"].as_array().unwrap().iter().any(|v| v.as_str() == Some("检查自定义前置条件")));
        assert!(lc_override["afterUse"].as_array().unwrap().iter().any(|v| v.as_str() == Some("按池规范重置")));
        assert_eq!(lc_override["poolNotes"], json!(["热缓存说明"]));

        fs::remove_dir_all(&pool_dir).ok();
    }
}
