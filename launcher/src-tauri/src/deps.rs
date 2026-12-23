//! 运行依赖：启动时后台检查，任务执行前按动作复查；缺失项由用户触发，从内嵌清单的固定版本下载安装到 `<home>/deps`。
//!
//! 安装只写当前用户数据目录，不改系统 PATH、不提权：选中的依赖只通过任务子进程的 PATH 与请求里的 runtime 生效。
//! 下载用系统自带 curl / tar（Windows 10 1803+ 位于 System32），只从官方公网地址下载，落盘前校验大小与 sha256，
//! 解压到临时目录试运行通过后才改名为正式目录；任何失败都不留下半成品。
use crate::domain::{atomic_json, now, Shared};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, VecDeque}, fs, io::Read, path::{Component, Path, PathBuf}, process::{Child, Command, Stdio},
    sync::OnceLock, thread, time::{Duration, Instant}};

pub const POOL: &str = "pool";
const MARKER: &str = ".filauncher-dep.json";

#[derive(Deserialize, Clone, Debug)]
pub struct Package {
    pub id: String,
    pub label: String,
    pub purpose: String,
    pub min: String,
    pub version: String,
    #[serde(default)]
    pub setting: Option<String>,
    pub names: Vec<String>,
    pub probe: Vec<String>,
    pub size: u64,
    pub sha256: String,
    pub url: String,
    pub exe: String,
    /// 解压后删除的文件。嵌入版 Python 的 ._pth 会强制隔离模式，使 `python -m` 找不到工作目录里的模块。
    #[serde(default)]
    pub remove: Vec<String>,
}
#[derive(Deserialize, Debug)]
pub struct Manifest { pub packages: Vec<Package> }

pub fn manifest() -> &'static Manifest {
    static MANIFEST: OnceLock<Manifest> = OnceLock::new();
    MANIFEST.get_or_init(|| serde_json::from_str(include_str!("../deps.json")).expect("deps.json 内嵌清单损坏"))
}
/// 将外部传入的依赖 ID 映射为受支持的静态依赖标识；不在内嵌清单且非 pool 时返回 None。
pub fn known_dep_id(id: &str) -> Option<&'static str> {
    if id == POOL { return Some(POOL); }
    manifest().packages.iter().find(|p| p.id == id).map(|p| p.id.as_str())
}
fn package(id: &str) -> Option<&'static Package> { manifest().packages.iter().find(|p| p.id == id) }
fn label(id: &str) -> String { if id == POOL { "工作副本池入口".into() } else { package(id).map(|p| p.label.clone()).unwrap_or(id.into()) } }
/// 清单里的安装包都是 Windows x64 版本；其他平台只做检查。
pub fn install_supported() -> bool { cfg!(windows) }

/// 依赖面板状态，存放在 `Model` 里，与任务共用一把锁。
#[derive(Default)]
pub struct Board {
    pub checked: BTreeMap<String, Value>,
    pub checking: bool,
    /// 检查期间设置或安装有变化，需要再查一遍，避免写回旧状态。
    pub again: bool,
    pub checked_at: u64,
    pub queue: VecDeque<String>,
    pub current: Option<String>,
    pub phase: &'static str,
    pub received: u64,
    pub total: u64,
    pub cancel: bool,
    pub running: bool,
    pub errors: BTreeMap<String, String>,
}
impl Board {
    /// 排队或进行中的安装数；退出程序与应用更新都必须等它们结束。
    pub fn busy(&self) -> usize { self.queue.len() + usize::from(self.current.is_some()) }
}

// ---------- 版本 ----------

pub fn parse_version(text: &str) -> Option<String> {
    for word in text.split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')') {
        let word = word.trim_start_matches(['v', 'V']);
        let head: String = word.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let head = head.trim_end_matches('.');
        if head.starts_with(|c: char| c.is_ascii_digit()) && head.contains('.') { return Some(head.into()); }
    }
    None
}
fn numbers(version: &str) -> Vec<u64> { version.split('.').map(|part| part.parse().unwrap_or(0)).collect() }
pub fn at_least(version: &str, min: &str) -> bool {
    let (a, b) = (numbers(version), numbers(min));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y { return x > y; }
    }
    true
}

// ---------- 子进程 ----------

fn hidden(command: &mut Command) {
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    #[cfg(not(windows))] let _ = command;
}
fn system_tool(name: &str) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32").join(format!("{name}.exe"))
    } else { PathBuf::from("/usr/bin").join(name) }
}
fn kill(child: &mut Child) { let _ = child.kill(); let _ = child.wait(); }

pub(crate) struct Finished { pub success: bool, pub code: Option<i32>, pub stdout: String, pub stderr: String }

/// 运行到结束、超时或取消；输出由独立线程读取，避免管道写满卡住子进程。
pub(crate) fn run(mut command: Command, limit: Duration, canceled: &dyn Fn() -> bool, tick: &mut dyn FnMut()) -> Result<Finished, String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hidden(&mut command);
    let mut child = command.spawn().map_err(|e| format!("无法启动：{e}"))?;
    let collect = |reader: Option<Box<dyn Read + Send>>| thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(mut reader) = reader { let _ = reader.by_ref().take(256 * 1024).read_to_end(&mut text); }
        String::from_utf8_lossy(&text).into_owned()
    });
    let out = collect(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
    let err = collect(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? { break status; }
        if canceled() { kill(&mut child); return Err("已取消".into()); }
        if started.elapsed() > limit { kill(&mut child); return Err("执行超时".into()); }
        tick();
        thread::sleep(Duration::from_millis(50));
    };
    Ok(Finished { success: status.success(), code: status.code(), stdout: out.join().unwrap_or_default(), stderr: err.join().unwrap_or_default() })
}

/// 实际运行一次 `--version` 类命令，返回识别出的版本号。
pub fn probe(exe: &Path, args: &[String]) -> Result<String, String> {
    let mut command = Command::new(exe);
    command.args(args);
    let done = run(command, Duration::from_secs(15), &|| false, &mut || {})?;
    if !done.success { return Err(format!("运行失败（退出码 {}）", done.code.map_or("未知".into(), |c| c.to_string()))); }
    parse_version(&format!("{}\n{}", done.stdout, done.stderr)).ok_or_else(|| "无法识别版本".into())
}

// ---------- 查找 ----------

pub struct Found { pub path: PathBuf, pub version: String, pub source: &'static str }

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }
    #[cfg(not(unix))]
    true
}

fn search_path(names: &[String]) -> Vec<PathBuf> {
    #[cfg_attr(windows, allow(unused_mut))]
    let mut wanted: Vec<&str> = names
        .iter()
        .filter(|n| n.ends_with(".exe") == cfg!(windows))
        .map(String::as_str)
        .collect();
    #[cfg(not(windows))]
    if wanted.contains(&"python3") && !wanted.contains(&"python") {
        wanted.push("python");
    }
    let mut found = vec![];
    for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        for name in &wanted {
            let candidate = dir.join(name);
            if is_executable_file(&candidate) && !found.contains(&candidate) { found.push(candidate); }
        }
    }
    found
}
pub fn bundled_dir(home: &Path, pkg: &Package) -> PathBuf { home.join("deps").join(&pkg.id).join(&pkg.version) }
fn bundled_exe(home: &Path, pkg: &Package) -> Option<PathBuf> {
    let dir = bundled_dir(home, pkg);
    let exe = dir.join(&pkg.exe);
    (dir.join(MARKER).is_file() && exe.is_file()).then_some(exe)
}

/// 依次尝试：设置中配置的路径 → 内置安装 → 系统 PATH；返回第一个能运行且版本达标的。
pub fn locate(home: &Path, pkg: &Package, configured: &str) -> (Option<Found>, Vec<String>) {
    let mut candidates: Vec<(PathBuf, &'static str)> = vec![];
    if !configured.trim().is_empty() { candidates.push((PathBuf::from(configured.trim()), "settings")); }
    if let Some(exe) = bundled_exe(home, pkg) { candidates.push((exe, "bundled")); }
    for exe in search_path(&pkg.names) { candidates.push((exe, "system")); }
    let mut notes = vec![];
    let mut seen: Vec<PathBuf> = vec![];
    for (path, source) in candidates {
        if seen.contains(&path) { continue; }
        seen.push(path.clone());
        if !path.is_file() { notes.push(format!("{} 不存在", path.display())); continue; }
        match probe(&path, &pkg.probe) {
            Ok(version) if at_least(&version, &pkg.min) => return (Some(Found { path, version, source }), notes),
            Ok(version) => notes.push(format!("{} 版本 {version} 低于要求的 {}", path.display(), pkg.min)),
            Err(error) => notes.push(format!("{}：{error}", path.display())),
        }
    }
    (None, notes)
}
fn configured<'a>(settings: &'a Value, pkg: &Package) -> &'a str {
    pkg.setting.as_deref().and_then(|key| settings["runtime"][key].as_str()).unwrap_or("")
}
fn package_status(pkg: &Package, found: Option<&Found>, notes: &[String], settings: &Value) -> Value {
    let mut item = json!({"id":pkg.id,"label":pkg.label,"purpose":pkg.purpose,"min":pkg.min,"installVersion":pkg.version,"size":pkg.size});
    match found {
        Some(found) => {
            item["state"] = json!("ok");
            item["version"] = json!(found.version);
            item["path"] = json!(found.path);
            item["source"] = json!(found.source);
            item["installable"] = json!(false);
            if found.source != "settings" && !configured(settings, pkg).trim().is_empty() {
                item["message"] = json!(format!("设置中的路径不可用，已改用{}的 {}", if found.source == "bundled" { "内置安装" } else { "系统" }, pkg.label));
            }
        }
        None => {
            item["state"] = json!(if notes.iter().any(|n| n.contains("低于要求")) { "outdated" } else { "missing" });
            item["installable"] = json!(install_supported());
            let mut message = if notes.is_empty() { format!("未找到 {}", pkg.label) } else { notes.join("；") };
            if !install_supported() { message.push_str("；内置安装仅支持 Windows"); }
            item["message"] = json!(message);
        }
    }
    item
}

// ---------- 工作副本池入口 ----------

/// 与 fitoolset/launcher.py 的 pool_entry 相同的规则：入口上两级的 toolset.json 必须声明完整的 hold / unhold。
pub fn pool_supported(entry: &Path) -> Result<(), String> {
    if !entry.is_file() { return Err("工作副本池入口不存在".into()); }
    let manifest = entry.parent().and_then(Path::parent).map(|root| root.join("toolset.json")).ok_or("工作副本池入口路径不完整")?;
    let metadata: Value = fs::read(&manifest).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or("无法读取工作副本池 toolset.json")?;
    let params = |id: &str| -> Vec<String> {
        metadata["tools"].as_array().and_then(|tools| tools.iter().find(|t| t["id"] == id))
            .and_then(|tool| tool["params"].as_array())
            .map(|ps| ps.iter().filter_map(|p| p["name"].as_str().map(str::to_owned)).collect()).unwrap_or_default()
    };
    let has = |id: &str, names: &[&str]| { let got = params(id); names.iter().all(|n| got.iter().any(|g| g == n)) };
    if metadata["id"] == "workingCopyPool" && has("hold", &["branch", "holdId", "expectedPath"]) && has("unhold", &["branch", "holdId", "confirmClosed", "releaseLease"]) {
        Ok(())
    } else {
        Err("工作副本池版本过旧，不支持 hold / unhold；需要与其他调用方一起升级".into())
    }
}
fn toolset_root(settings: &Value) -> PathBuf {
    PathBuf::from(settings["runtime"]["toolsetRoot"].as_str().map(crate::domain::strip_verbatim).unwrap_or_default())
}
/// 与 fitoolset/launcher.py 的 pool_entry 一致：设置留空时使用随 FiLauncher 内置的 `pool-engine/dist/pack.mjs`。
pub fn pool_entry(settings: &Value) -> (PathBuf, &'static str) {
    let configured = settings["runtime"]["poolEntry"].as_str().map(crate::domain::strip_verbatim).unwrap_or_default();
    if configured.trim().is_empty() {
        (toolset_root(settings).join("pool-engine").join("dist").join("pack.mjs"), "bundled")
    } else {
        (PathBuf::from(configured.trim()), "settings")
    }
}
/// 缺什么（沿用 pool_supported 的原文）、影响哪些功能、怎么办；界面直接展示这段。
fn pool_advice(error: &str, source: &str) -> String {
    let impact = "查看工程状态、准备、打开、更新、执行工具和收工都会被拦下";
    let fix = if source == "settings" {
        "在设置 → 工具运行时里修正路径，或清空以使用随 FiLauncher 内置的工作副本池"
    } else {
        "内置工作副本池缺失或损坏，请重新安装 FiLauncher"
    };
    format!("{error}。影响：{impact}。怎么办：{fix}。")
}
pub fn pool_status(settings: &Value) -> Value {
    let (entry, source) = pool_entry(settings);
    let mut item = json!({"id":POOL,"label":label(POOL),"purpose":"查看、准备、打开、更新工程和收工都要用它","installable":false,"source":source});
    match pool_supported(&entry) {
        Ok(()) => { item["state"] = json!("ok"); item["path"] = json!(entry); }
        Err(error) => {
            item["state"] = json!(if error.contains("过旧") { "outdated" } else { "missing" });
            item["message"] = json!(pool_advice(&error, source));
        }
    }
    item
}

// ---------- 检查 ----------

pub fn check_all(home: &Path, settings: &Value) -> BTreeMap<String, Value> {
    let mut items = BTreeMap::new();
    for pkg in &manifest().packages {
        let (found, notes) = locate(home, pkg, configured(settings, pkg));
        items.insert(pkg.id.clone(), package_status(pkg, found.as_ref(), &notes, settings));
    }
    items.insert(POOL.into(), pool_status(settings));
    items
}
pub fn start_check(state: &Shared) {
    let settings = {
        let Ok(mut m) = state.model.lock() else { return; };
        if m.deps.checking { m.deps.again = true; return; }
        m.deps.checking = true;
        m.settings.clone()
    };
    let state = state.clone();
    thread::spawn(move || {
        let mut settings = settings;
        loop {
            let items = check_all(&state.home, &settings);
            let Ok(mut m) = state.model.lock() else { return; };
            if std::mem::take(&mut m.deps.again) { settings = m.settings.clone(); continue; }
            m.deps.checked = items;
            m.deps.checking = false;
            m.deps.checked_at = now();
            return;
        }
    });
}

/// 各动作在启动 Python 之前必须具备的依赖，与 fitoolset/launcher.py、tools.py 的实际调用对齐。
/// 池状态只经池引擎读取（`status --brief`），所以连查看也需要 Node 与池引擎；本地工程不经过池，不需要这两项。
fn push_unique(list: &mut Vec<&'static str>, dep: &'static str) {
    if !list.contains(&dep) { list.push(dep); }
}

/// 读取工具配置里声明的运行依赖（`profile.deps`），不再按工具名硬编码推断。
fn declared_profile_deps(profile: &Value, list: &mut Vec<&'static str>) {
    for item in profile["deps"].as_array().into_iter().flatten() {
        let Some(raw) = item.as_str() else { continue };
        if let Some(dep) = known_dep_id(raw.trim()) {
            push_unique(list, dep);
        }
    }
}

fn declared_steps_deps(settings: &Value, steps: &Value, list: &mut Vec<&'static str>) {
    let apps = settings["apps"].as_array();
    for step in steps.as_array().into_iter().flatten() {
        let id = step.as_str().or_else(|| step["id"].as_str()).unwrap_or("");
        if id.is_empty() { continue; }
        if let Some(app) = apps.into_iter().flatten().find(|a| a["id"].as_str() == Some(id)) {
            if crate::chains::is_chain(app) {
                for dep in crate::chains::aggregate_tool(settings, id).deps {
                    if let Some(known) = known_dep_id(&dep) { push_unique(list, known); }
                }
            } else {
                declared_profile_deps(app, list);
            }
        }
    }
}

pub fn needs(request: &Value) -> Vec<&'static str> {
    let mut list = vec!["python"];
    let action = request["action"].as_str().unwrap_or("");
    let origin = request["project"]["origin"].as_str().unwrap_or("");
    let vcs = request["project"]["inspection"]["vcs"].as_str().unwrap_or("");
    match action {
        "release" | "directory" | "slot-purge" => list.extend(["node", POOL]),
        "inspect" | "preview" | "prepare" | "open" | "update" | "copy-create" | "copy-plan" | "copy-candidates" | "finish"
        | "switch-branch" | "sync-branch" | "set-link" | "set-pin" | "release-card" | "agent-hold" | "agent-unhold" => list.extend(["node", "svn", POOL]),
        "run-app" | "preview-app" => {
            match origin {
                "pool" | "copy" => list.extend(["node", "svn", POOL]),
                "local" => list.push("svn"),
                "git" => list.push("git"),
                "direct" => {
                    if vcs == "git" { list.push("git"); }
                    else if vcs == "svn" { list.push("svn"); }
                }
                _ => {}
            }
        }
        "tool" => {
            if request["toolId"].as_str() == Some("schedule-run") {
                if request["usesPool"] == true { list.extend(["node", "svn", POOL]); }
                declared_steps_deps(&request["settings"], &request["steps"], &mut list);
            } else {
                list.extend(["node", "svn", POOL]);
            }
        }
        _ => {}
    }
    if matches!(origin, "direct" | "local" | "git") {
        list.retain(|id| *id != "node" && *id != POOL);
        if origin == "git" || (origin == "direct" && vcs == "git") {
            list.retain(|id| *id != "svn");
            push_unique(&mut list, "git");
        } else if origin == "direct" && vcs == "plain" {
            list.retain(|id| *id != "svn");
        }
    }
    if matches!(action, "open" | "preview" | "run-app" | "preview-app") {
        let profile = &request["profile"];
        if crate::chains::is_chain(profile) {
            if let Some(id) = profile["id"].as_str() {
                for dep in crate::chains::aggregate_tool(&request["settings"], id).deps {
                    if let Some(known) = known_dep_id(&dep) { push_unique(&mut list, known); }
                }
            }
        } else {
            declared_profile_deps(profile, &mut list);
        }
    }
    if request["steps"].is_array() {
        declared_steps_deps(&request["settings"], &request["steps"], &mut list);
    }
    list
}

/// 任务实际使用的运行时：Python / Node 路径写进请求，svn / cmake / git 等通过子进程 PATH 生效。
#[derive(Debug)]
pub struct Runtime { pub python: PathBuf, pub node: Option<PathBuf>, pub prepend: Vec<PathBuf>, pub append: Vec<PathBuf> }
impl Runtime {
    pub fn path_env(&self) -> Option<std::ffi::OsString> {
        if self.prepend.is_empty() && self.append.is_empty() { return None; }
        let current = std::env::var_os("PATH").unwrap_or_default();
        let dirs = self.prepend.iter().cloned().chain(std::env::split_paths(&current)).chain(self.append.iter().cloned());
        std::env::join_paths(dirs).ok()
    }
}

/// 重新检查所需依赖（不读缓存）；缺失时在启动任何工具、建立任何保护之前拒绝。
pub fn prepare(home: &Path, settings: &Value, needs: &[&str]) -> (Result<Runtime, String>, BTreeMap<String, Value>) {
    let mut statuses = BTreeMap::new();
    let mut runtime = Runtime { python: PathBuf::new(), node: None, prepend: vec![], append: vec![] };
    let mut missing = vec![];
    for pkg in &manifest().packages {
        let found = if needs.contains(&pkg.id.as_str()) {
            let (found, notes) = locate(home, pkg, configured(settings, pkg));
            statuses.insert(pkg.id.clone(), package_status(pkg, found.as_ref(), &notes, settings));
            if found.is_none() { missing.push(format!("{}（{}）", pkg.label, statuses[&pkg.id]["message"].as_str().unwrap_or("不可用"))); }
            found
        } else if search_path(&pkg.names).is_empty() {
            // 非必需项：系统里没有时也让内置安装的版本可见（例如工程脚本间接调用 svn），不额外试运行。
            bundled_exe(home, pkg).map(|path| Found { path, version: pkg.version.clone(), source: "bundled" })
        } else { None };
        let Some(found) = found else { continue; };
        let dir = found.path.parent().map(Path::to_path_buf);
        match pkg.id.as_str() {
            "python" => {
                // 内置 Python 只追加在 PATH 末尾：工程脚本若依赖带 pip 的系统 Python，仍优先用系统的。
                if found.source == "bundled" { runtime.append.extend(dir); }
                runtime.python = found.path;
            }
            "node" => { if found.source == "bundled" { runtime.prepend.extend(dir); } runtime.node = Some(found.path); }
            _ => if found.source == "bundled" { runtime.prepend.extend(dir); },
        }
    }
    if needs.contains(&POOL) {
        let status = pool_status(settings);
        if status["state"] != "ok" { missing.push(format!("{}（{}）", label(POOL), status["message"].as_str().unwrap_or("不可用"))); }
        statuses.insert(POOL.into(), status);
    }
    if !missing.is_empty() {
        return (Err(format!("缺少运行依赖：{}。未启动工具，也未建立工程保护；请在首页提示或设置 → 工具运行时安装后重试", missing.join("；"))), statuses);
    }
    (Ok(runtime), statuses)
}

// ---------- 下载安装 ----------

fn sha256_file(file: &Path) -> Result<String, String> {
    let mut reader = fs::File::open(file).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        let read = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}
fn host(url: &str) -> &str { url.split("://").nth(1).and_then(|rest| rest.split('/').next()).filter(|h| !h.is_empty()).unwrap_or(url) }

fn download(url: &str, dest: &Path, pkg: &Package, report: &dyn Fn(&'static str, u64), canceled: &dyn Fn() -> bool) -> Result<(), String> {
    let _ = fs::remove_file(dest);
    let mut command = Command::new(system_tool("curl"));
    command.args(["-fsSL", "--retry", "2", "--connect-timeout", "15", "--speed-limit", "1024", "--speed-time", "60",
        "--max-time", "1800", "--max-filesize", &(pkg.size + 1024).to_string(), "-o"]).arg(dest).arg(url);
    let done = run(command, Duration::from_secs(1900), canceled, &mut || report("downloading", fs::metadata(dest).map(|m| m.len()).unwrap_or(0)))?;
    if !done.success {
        let detail = done.stderr.trim().lines().last().unwrap_or("").to_owned();
        return Err(format!("下载失败（curl 退出码 {}）{}", done.code.unwrap_or(-1), if detail.is_empty() { String::new() } else { format!("：{detail}") }));
    }
    report("verifying", pkg.size);
    let size = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    if size != pkg.size { return Err(format!("文件大小不符（{size} ≠ {}）", pkg.size)); }
    let actual = sha256_file(dest)?;
    if !actual.eq_ignore_ascii_case(&pkg.sha256) { return Err(format!("sha256 校验失败（{actual}）")); }
    Ok(())
}

/// 下载、校验、解压、试运行、原子改名；成功返回可执行文件路径。失败或取消都会清理临时文件。
pub fn install(home: &Path, pkg: &Package, report: &dyn Fn(&'static str, u64), canceled: &dyn Fn() -> bool) -> Result<PathBuf, String> {
    if Path::new(&pkg.exe).components().any(|c| !matches!(c, Component::Normal(_))) { return Err("清单中的程序路径不合法".into()); }
    if let Some(exe) = bundled_exe(home, pkg) { return Ok(exe); }
    let base = home.join("deps").join(&pkg.id);
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let tag = uuid::Uuid::new_v4().simple().to_string()[..8].to_owned();
    let archive = base.join(format!(".download-{tag}"));
    let staging = base.join(format!(".s-{tag}"));
    let result = (|| {
        if canceled() { return Err("已取消".to_owned()); }
        report("downloading", 0);
        match download(&pkg.url, &archive, pkg, report, canceled) {
            Ok(()) => {}
            Err(error) if error == "已取消" => return Err(error),
            Err(error) => return Err(format!("{} 下载失败（{}）：{error}", pkg.label, host(&pkg.url))),
        }
        report("extracting", pkg.size);
        fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let mut command = Command::new(system_tool("tar"));
        command.arg("-xf").arg(&archive).arg("-C").arg(&staging);
        let done = run(command, Duration::from_secs(900), canceled, &mut || {})?;
        if !done.success { return Err(format!("解压失败：{}", done.stderr.trim().lines().last().unwrap_or("tar 返回错误"))); }
        for name in &pkg.remove {
            if Path::new(name).components().any(|c| !matches!(c, Component::Normal(_))) { return Err("清单中的清理路径不合法".into()); }
            let file = staging.join(name);
            if file.exists() { fs::remove_file(&file).map_err(|e| format!("无法清理 {name}：{e}"))?; }
        }
        let exe = staging.join(&pkg.exe);
        if !exe.is_file() { return Err(format!("安装包结构不符，缺少 {}", pkg.exe)); }
        let version = probe(&exe, &pkg.probe).map_err(|e| format!("试运行失败：{e}"))?;
        if !at_least(&version, &pkg.min) { return Err(format!("安装后的版本 {version} 低于要求的 {}", pkg.min)); }
        atomic_json(&staging.join(MARKER), &json!({"id":pkg.id,"version":pkg.version,"detected":version,"sha256":pkg.sha256,"installedAt":now()}))?;
        let target = bundled_dir(home, pkg);
        if target.exists() { fs::remove_dir_all(&target).map_err(|e| format!("无法替换不完整的旧安装（可能正被使用）：{e}"))?; }
        fs::rename(&staging, &target).map_err(|e| e.to_string())?;
        Ok(target.join(&pkg.exe))
    })();
    let _ = fs::remove_file(&archive);
    if staging.exists() { let _ = fs::remove_dir_all(&staging); }
    result
}

pub fn enqueue(state: &Shared, ids: &[String]) -> Result<(), String> {
    if !install_supported() { return Err("内置安装仅支持 Windows".into()); }
    for id in ids { if package(id).is_none() { return Err(format!("不支持安装 {id}")); } }
    let start_worker = {
        let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
        m.ensure_work_allowed()?;
        let board = &mut m.deps;
        for id in ids {
            if board.current.as_deref() == Some(id.as_str()) || board.queue.contains(id) { continue; }
            if board.checked.get(id).is_some_and(|item| item["state"] == "ok") { continue; }
            board.errors.remove(id);
            board.queue.push_back(id.clone());
        }
        let start = !board.running && !board.queue.is_empty();
        if start { board.running = true; }
        start
    };
    if start_worker { let state = state.clone(); thread::spawn(move || worker(&state)); }
    Ok(())
}
fn worker(state: &Shared) {
    loop {
        let (id, settings) = {
            let mut m = state.model.lock().unwrap();
            let Some(id) = m.deps.queue.pop_front() else { m.deps.running = false; return; };
            m.deps.current = Some(id.clone());
            m.deps.cancel = false;
            m.deps.phase = "downloading";
            m.deps.received = 0;
            m.deps.total = package(&id).map_or(0, |p| p.size);
            (id, m.settings.clone())
        };
        let Some(pkg) = package(&id) else { continue; };
        let report = |phase: &'static str, received: u64| if let Ok(mut m) = state.model.lock() { m.deps.phase = phase; m.deps.received = received; };
        let canceled = || state.model.lock().map(|m| m.deps.cancel).unwrap_or(true);
        let result = install(&state.home, pkg, &report, &canceled);
        let (found, notes) = locate(&state.home, pkg, configured(&settings, pkg));
        let status = package_status(pkg, found.as_ref(), &notes, &settings);
        let mut m = state.model.lock().unwrap();
        m.deps.current = None;
        m.deps.cancel = false;
        if let Err(error) = result { if error != "已取消" { m.deps.errors.insert(id.clone(), error); } }
        m.deps.checked.insert(id, status);
        m.deps.again |= m.deps.checking;
    }
}
pub fn cancel(state: &Shared, id: &str) -> Result<(), String> {
    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
    if let Some(index) = m.deps.queue.iter().position(|x| x == id) { m.deps.queue.remove(index); return Ok(()); }
    if m.deps.current.as_deref() == Some(id) { m.deps.cancel = true; return Ok(()); }
    Err("该依赖没有在安装".into())
}

pub fn view(board: &Board) -> Value {
    let ids = manifest().packages.iter().map(|p| p.id.clone()).chain([POOL.to_owned()]);
    let items: Vec<Value> = ids.map(|id| {
        let mut item = board.checked.get(&id).cloned().unwrap_or_else(|| json!({"id":id,"label":label(&id),"state":"unchecked","installable":false}));
        if board.current.as_deref() == Some(id.as_str()) {
            item["state"] = json!("installing");
            item["progress"] = json!({"phase":board.phase,"received":board.received,"total":board.total});
        } else if board.queue.contains(&id) {
            item["state"] = json!("queued");
        } else if let Some(error) = board.errors.get(&id).filter(|_| item["state"] != "ok") {
            item["lastError"] = json!(error);
        }
        item
    }).collect();
    json!({"checking":board.checking,"checkedAt":(board.checked_at > 0).then_some(board.checked_at),"installSupported":install_supported(),"items":items})
}

pub fn route(state: &Shared, method: &str, rest: &str, body: &Value) -> Result<Value, String> {
    let snapshot = |state: &Shared| -> Result<Value, String> { Ok(view(&state.model.lock().map_err(|_| "状态锁异常")?.deps)) };
    match (method, rest) {
        ("GET", "") => {}
        ("POST", "/check") => start_check(state),
        ("POST", "/install") => {
            let ids: Vec<String> = match body["ids"].as_array() {
                Some(ids) => ids.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect(),
                None => {
                    let m = state.model.lock().map_err(|_| "状态锁异常")?;
                    m.deps.checked.values().filter(|item| item["id"] != POOL && item["state"] != "ok" && item["installable"] == true)
                        .filter_map(|item| item["id"].as_str().map(str::to_owned)).collect()
                }
            };
            if ids.is_empty() { return Err("没有可自动安装的缺失项".into()); }
            enqueue(state, &ids)?;
        }
        _ => {
            let parts: Vec<&str> = rest.trim_start_matches('/').split('/').collect();
            match (method, parts.as_slice()) {
                ("POST", [POOL, "install"]) => return Err("工作副本池随 FiLauncher 内置，不需要单独安装".into()),
                ("POST", [id, "install"]) => enqueue(state, &[id.to_string()])?,
                ("POST", [id, "cancel"]) => cancel(state, id)?,
                _ => return Err("接口或方法不存在".into()),
            }
        }
    }
    snapshot(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fi-deps-{name}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test] fn versions_parse_from_tool_output() {
        assert_eq!(parse_version("Python 3.12.10").as_deref(), Some("3.12.10"));
        assert_eq!(parse_version("v26.5.0\n").as_deref(), Some("26.5.0"));
        assert_eq!(parse_version("cmake version 4.5.1\n\nCMake suite maintained").as_deref(), Some("4.5.1"));
        assert_eq!(parse_version("git version 2.56.1.windows.1").as_deref(), Some("2.56.1"));
        assert_eq!(parse_version("1.14.5\n").as_deref(), Some("1.14.5"));
        assert_eq!(parse_version("Python was not found; run without arguments"), None);
    }
    #[test] fn version_comparison_pads_missing_parts() {
        assert!(at_least("26.5.0", "20"));
        assert!(at_least("3.10", "3.10.0"));
        assert!(!at_least("3.9.6", "3.10"));
        assert!(!at_least("3.24", "3.24.1"));
        assert!(at_least("4.5.1", "3.24"));
    }
    #[test] fn manifest_is_pinned_and_safe() {
        let m = manifest();
        let mut ids = vec![];
        for p in &m.packages {
            assert!(!ids.contains(&p.id)); ids.push(p.id.clone());
            assert_eq!(p.sha256.len(), 64); assert!(p.sha256.chars().all(|c| c.is_ascii_hexdigit()));
            assert!(p.url.starts_with("https://") && p.url.ends_with(".zip"));
            assert!(p.size > 0 && at_least(&p.version, &p.min));
            assert!(Path::new(&p.exe).components().all(|c| matches!(c, Component::Normal(_))));
        }
        for id in ["python", "node", "svn", "cmake", "git"] { assert!(ids.iter().any(|x| x == id)); }
    }
    #[test] fn actions_need_matching_dependencies() {
        assert_eq!(needs(&json!({"action":"inspect"})), vec!["python", "node", "svn", POOL], "池状态经池引擎读取，核验用 SVN 检查本地改动");
        assert!(needs(&json!({"action":"preview"})).contains(&POOL));
        assert!(needs(&json!({"action":"prepare"})).contains(&"svn"));
        assert!(needs(&json!({"action":"update"})).contains(&"svn"));
        assert!(!needs(&json!({"action":"release"})).contains(&"svn"));
        let generate = needs(&json!({"action":"open","profile":{"command":"custom-gen","deps":["cmake"]}}));
        for id in ["python", "node", "svn", POOL, "cmake"] { assert!(generate.contains(&id)); }
        assert!(needs(&json!({"action":"run-app","profile":{"command":"any-cmd","deps":["git"]},"project":{"origin":"tool"}})).contains(&"git"));
        assert!(needs(&json!({"action":"run-app","profile":{"command":"any-cmd","deps":["svn"]},"project":{"origin":"tool"}})).contains(&"svn"));
        let wc = needs(&json!({"action":"run-app","profile":{"command":"any-cmd","deps":["node","svn","git"]},"project":{"origin":"tool"}}));
        for id in ["python", "node", "svn", "git"] { assert!(wc.contains(&id)); }
        assert!(!needs(&json!({"action":"run-app","profile":{"command":"toolset.py cmake-generate"},"project":{"origin":"tool"}})).contains(&"cmake"), "未声明 deps 时不再按命令名猜测");
        let local = |action: &str| needs(&json!({"action":action,"project":{"origin":"local"}}));
        assert_eq!(local("inspect"), vec!["python", "svn"], "本地工程核验不经过池");
        assert_eq!(local("directory"), vec!["python"]);
        assert!(!local("open").contains(&POOL) && !local("open").contains(&"node"));
        assert_eq!(needs(&json!({"action":"open","profile":{"command":"custom-gen","deps":["cmake"]},"project":{"origin":"local"}})), vec!["python", "svn", "cmake"]);
        assert_eq!(needs(&json!({"action":"agent-hold"})), vec!["python", "node", "svn", POOL]);
        assert_eq!(needs(&json!({"action":"agent-unhold"})), vec!["python", "node", "svn", POOL]);
        assert_eq!(needs(&json!({"action":"tool","toolId":"schedule-run","usesPool":false})), vec!["python"]);
        assert_eq!(needs(&json!({"action":"tool","toolId":"schedule-run","usesPool":true})), vec!["python", "node", "svn", POOL]);
        let sched_deps = needs(&json!({
            "action": "tool",
            "toolId": "schedule-run",
            "usesPool": true,
            "steps": [{"id": "svn-tool"}, {"id": "app-workcopy"}],
            "settings": {"apps": [
                {"id": "svn-tool", "deps": ["svn"]},
                {"id": "app-workcopy", "deps": ["node", "svn", "git"]}
            ]}
        }));
        for id in ["python", "node", "svn", POOL, "git"] { assert!(sched_deps.contains(&id), "missing {id} in {sched_deps:?}"); }
        let standalone_sched = needs(&json!({
            "action": "tool",
            "toolId": "schedule-run",
            "usesPool": false,
            "steps": ["git-tool"],
            "settings": {"apps": [{"id": "git-tool", "deps": ["git"]}]}
        }));
        assert_eq!(standalone_sched, vec!["python", "git"]);
    }
    fn pool_pack(root: &Path, hold: bool) -> PathBuf {
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("dist/pack.mjs"), "").unwrap();
        let mut tools = vec![json!({"id":"acquire","params":[{"name":"branch"}]})];
        if hold {
            tools.push(json!({"id":"hold","params":[{"name":"branch"},{"name":"holdId"},{"name":"expectedPath"},{"name":"label"}]}));
            tools.push(json!({"id":"unhold","params":[{"name":"branch"},{"name":"holdId"},{"name":"confirmClosed"},{"name":"releaseLease"}]}));
        }
        fs::write(root.join("toolset.json"), json!({"id":"workingCopyPool","tools":tools}).to_string()).unwrap();
        root.join("dist/pack.mjs")
    }
    #[test] fn pool_requires_hold_and_unhold() {
        let dir = temp("pool");
        assert!(pool_supported(&pool_pack(&dir.join("new"), true)).is_ok());
        assert!(pool_supported(&pool_pack(&dir.join("old"), false)).unwrap_err().contains("过旧"));
        assert!(pool_supported(&dir.join("missing/dist/pack.mjs")).is_err());
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn empty_setting_uses_engine_bundled_with_toolset() {
        let dir = temp("bundled");
        let entry = pool_pack(&dir.join("pool-engine"), true);
        let settings = json!({"runtime":{"toolsetRoot":dir,"poolEntry":"  "}});
        assert_eq!(pool_entry(&settings), (entry.clone(), "bundled"));
        let status = pool_status(&settings);
        assert_eq!((status["state"].clone(), status["source"].clone(), status["path"].as_str().map(PathBuf::from)), (json!("ok"), json!("bundled"), Some(entry)));
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn pool_status_explains_the_gap_its_impact_and_the_fix() {
        let dir = temp("pool-status");
        let broken = pool_status(&json!({"runtime":{"toolsetRoot":dir,"poolEntry":""}}));
        assert_eq!(broken["state"], json!("missing"));
        let message = broken["message"].as_str().unwrap().to_owned();
        assert!(message.contains("影响：") && message.contains("重新安装 FiLauncher"), "{message}");
        let old = pool_pack(&dir.join("old"), false);
        let outdated = pool_status(&json!({"runtime":{"toolsetRoot":dir,"poolEntry":old}}));
        assert_eq!((outdated["state"].clone(), outdated["source"].clone()), (json!("outdated"), json!("settings")));
        let message = outdated["message"].as_str().unwrap().to_owned();
        assert!(message.contains("过旧") && message.contains("清空以使用随 FiLauncher 内置"), "{message}");
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn pool_status_accepts_verbatim_setting_value() {
        let dir = temp("pool-verbatim");
        let entry = pool_pack(&dir.join("pool"), true);
        let verbatim = format!(r"\\?\{}", entry.display());
        let status = pool_status(&json!({"runtime":{"poolEntry":verbatim}}));
        assert_eq!(status["state"], json!("ok"));
        assert_eq!(status["path"], json!(entry));
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    mod install {
        use super::*;
        use std::os::unix::fs::PermissionsExt;
        /// 造一个含 `fake-1.2.3/bin/tool` 的 tar.gz，tool 打印版本号；返回 (包, 包文件)。
        fn fake_package(dir: &Path, version_line: &str) -> (Package, PathBuf) {
            let src = dir.join("src/fake-1.2.3/bin");
            fs::create_dir_all(&src).unwrap();
            let tool = src.join("tool");
            fs::write(&tool, format!("#!/bin/sh\necho '{version_line}'\n")).unwrap();
            fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
            fs::write(dir.join("src/fake-1.2.3/isolated._pth"), ".").unwrap();
            let archive = dir.join("fake.tar.gz");
            assert!(Command::new("/usr/bin/tar").arg("-czf").arg(&archive).arg("-C").arg(dir.join("src")).arg("fake-1.2.3").status().unwrap().success());
            let pkg = Package { id: "fake".into(), label: "Fake".into(), purpose: "测试".into(), min: "1.2".into(), version: "1.2.3".into(), setting: None,
                names: vec!["fi-fake-tool-not-on-path".into()], probe: vec!["--version".into()],
                size: fs::metadata(&archive).unwrap().len(), sha256: sha256_file(&archive).unwrap(),
                url: format!("file://{}", archive.display()), exe: "fake-1.2.3/bin/tool".into(), remove: vec![] };
            (pkg, archive)
        }
        fn leftovers(home: &Path) -> Vec<String> {
            fs::read_dir(home.join("deps/fake")).map(|entries| entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.starts_with('.')).collect()).unwrap_or_default()
        }

        #[test] fn downloads_official_url_verifies_and_installs_atomically() {
            let dir = temp("install");
            let (mut pkg, _) = fake_package(&dir, "tool version 1.2.3");
            pkg.remove = vec!["fake-1.2.3/isolated._pth".into(), "not-there".into()];
            let home = dir.join("home");
            let phases = std::cell::RefCell::new(vec![]);
            let exe = install(&home, &pkg, &|phase, _| phases.borrow_mut().push(phase), &|| false).unwrap();
            assert_eq!(exe, bundled_dir(&home, &pkg).join("fake-1.2.3/bin/tool"));
            assert!(bundled_dir(&home, &pkg).join(MARKER).is_file());
            assert!(!bundled_dir(&home, &pkg).join("fake-1.2.3/isolated._pth").exists());
            assert!(phases.borrow().contains(&"extracting"));
            assert!(leftovers(&home).is_empty());
            let (found, _) = locate(&home, &pkg, "");
            let found = found.unwrap();
            assert_eq!((found.source, found.version.as_str()), ("bundled", "1.2.3"));
            // 已安装时直接复用，不再下载。
            let mut broken = pkg.clone(); broken.url = "file:///nonexistent".into();
            assert_eq!(install(&home, &broken, &|_, _| {}, &|| false).unwrap(), exe);
            let _ = fs::remove_dir_all(dir);
        }
        #[test] fn rejects_tampered_download_without_leftovers() {
            let dir = temp("tamper");
            let (mut pkg, _) = fake_package(&dir, "tool version 1.2.3");
            pkg.sha256 = "0".repeat(64);
            let home = dir.join("home");
            let error = install(&home, &pkg, &|_, _| {}, &|| false).unwrap_err();
            assert!(error.contains("sha256"), "{error}");
            assert!(!bundled_dir(&home, &pkg).exists());
            assert!(leftovers(&home).is_empty());
            let _ = fs::remove_dir_all(dir);
        }
        #[test] fn rejects_package_whose_tool_is_too_old() {
            let dir = temp("old");
            let (pkg, _) = fake_package(&dir, "tool version 1.1.0");
            let home = dir.join("home");
            assert!(install(&home, &pkg, &|_, _| {}, &|| false).unwrap_err().contains("低于要求"));
            assert!(!bundled_dir(&home, &pkg).exists() && leftovers(&home).is_empty());
            let _ = fs::remove_dir_all(dir);
        }
        #[test] fn cancel_stops_before_anything_is_installed() {
            let dir = temp("cancel");
            let (pkg, _) = fake_package(&dir, "tool version 1.2.3");
            let home = dir.join("home");
            let calls = Cell::new(0);
            let canceled = || { calls.set(calls.get() + 1); calls.get() > 1 };
            assert_eq!(install(&home, &pkg, &|_, _| {}, &canceled).unwrap_err(), "已取消");
            assert!(!bundled_dir(&home, &pkg).exists() && leftovers(&home).is_empty());
            let _ = fs::remove_dir_all(dir);
        }
        #[test] fn broken_configured_path_falls_back_to_bundled() {
            let dir = temp("locate");
            let (pkg, _) = fake_package(&dir, "tool version 1.2.3");
            let home = dir.join("home");
            install(&home, &pkg, &|_, _| {}, &|| false).unwrap();
            let (found, notes) = locate(&home, &pkg, "/nonexistent/tool");
            assert_eq!(found.unwrap().source, "bundled");
            assert!(notes[0].contains("不存在"));
            let _ = fs::remove_dir_all(dir);
        }
    }
}
