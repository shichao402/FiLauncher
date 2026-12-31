//! 软件更新：relkit-updater 引擎的薄客户端。
//!
//! 宿主只做三件事：拼 ClientProfile / Runtime、把结果投影给设置页、在引擎要求时退出。
//! 协议解析、验签、版本比较、文件替换与重启全部由 relkit-updater 完成。
//! 只有构建期注入 bootstrap、releaseCode、版本与渠道（CI 发布号 > 0，本地部署构建 = 0）才启用；
//! 裸构建在设置页显示“此构建未接入更新”。
//!
//! CI 构建查到新版即下载，等 Launcher 空闲后自动交接安装并重启。
//! 本地部署构建（current_code == 0）默认不自动后台检查或覆盖，用户选好渠道后手动检查与安装。

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::domain::{Shared, UpdateMode};
use crate::relkit_sidecar::{
    proto::{self, apply_result, check_result, download_result, updater_event, ErrorCode, Placement, SessionPhase},
    Updater,
};
use serde::Serialize;
use serde_json::json;
use tauri::{menu::MenuItem, AppHandle, Emitter, Manager, Wry};

const PRODUCT: &str = "filauncher";
const DISPLAY_NAME: &str = if cfg!(dev_flavor) { "FiLauncher Dev" } else { "FiLauncher" };
const BOOTSTRAP: &str = include_str!(concat!(env!("OUT_DIR"), "/relkit-bootstrap.json"));
const RELEASE_CODE: Option<&str> = option_env!("FILAUNCHER_RELEASE_CODE");
const RELEASE_VERSION: Option<&str> = option_env!("FILAUNCHER_RELEASE_VERSION");
const RELEASE_CHANNEL: Option<&str> = option_env!("FILAUNCHER_RELEASE_CHANNEL");
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 3600);
const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(10);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(250);

pub const EVENT: &str = "update-status";
pub const MENU_ID: &str = "check-update";
pub const MENU_IDLE_TEXT: &str = "检查更新";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Disabled,
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Downloaded,
    Applying,
    Applied,
    Fallback,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    plan_id: String,
    version: String,
    code: i64,
    mandatory: bool,
    release_notes: String,
    release_notes_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressView {
    received: i64,
    total: i64,
    bytes_per_second: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    enabled: bool,
    channel: String,
    current_version: String,
    current_code: i64,
    phase: Phase,
    message: Option<String>,
    available: Option<Available>,
    progress: Option<ProgressView>,
    manual_url: Option<String>,
    checked_at: Option<u64>,
}

pub struct UpdateState {
    updater: Mutex<Option<Updater>>,
    channel: Mutex<String>,
    busy: AtomicBool,
    paused_after_rollback: AtomicBool,
    view: Mutex<UpdateView>,
    menu_item: Mutex<Option<MenuItem<Wry>>>,
}

impl UpdateState {
    pub fn new(app: &AppHandle) -> Arc<Self> {
        let disabled = disabled_reason();
        // 设置已在 setup 里托管：渠道来自用户设置，历史 "local" 或缺项回退到有效渠道（dev/stable）。
        let stored_channel = app.try_state::<Shared>()
            .and_then(|shared| shared.model.lock().ok().and_then(|m| m.settings["update"]["channel"].as_str().map(str::to_string)));
        let channel = normalize_channel(stored_channel.as_deref());
        let view = UpdateView {
            enabled: disabled.is_none(),
            channel: channel.clone(),
            current_version: current_version(app),
            current_code: build_release_code().unwrap_or(0),
            phase: if disabled.is_some() { Phase::Disabled } else { Phase::Idle },
            message: disabled,
            available: None,
            progress: None,
            manual_url: None,
            checked_at: None,
        };
        Arc::new(Self {
            updater: Mutex::new(None),
            channel: Mutex::new(channel),
            busy: AtomicBool::new(false),
            paused_after_rollback: AtomicBool::new(false),
            view: Mutex::new(view),
            menu_item: Mutex::new(None),
        })
    }

    pub fn attach_menu_item(&self, item: MenuItem<Wry>) {
        if let Ok(mut slot) = self.menu_item.lock() {
            *slot = Some(item);
        }
    }

    fn snapshot(&self) -> UpdateView {
        self.view.lock().map(|view| view.clone()).unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    fn update(&self, app: &AppHandle, change: impl FnOnce(&mut UpdateView)) -> UpdateView {
        let view = {
            let mut guard = self.view.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            change(&mut guard);
            guard.clone()
        };
        let _ = app.emit(EVENT, &view);
        self.refresh_menu(&view);
        view
    }

    fn refresh_menu(&self, view: &UpdateView) {
        let text = menu_text(view);
        if let Ok(slot) = self.menu_item.lock() {
            if let Some(item) = slot.as_ref() {
                let _ = item.set_text(text);
            }
        }
    }

    fn updater(&self) -> Result<Updater, String> {
        let channel = self.channel.lock().map_err(|_| "更新器状态已损坏")?.clone();
        let mut slot = self.updater.lock().map_err(|_| "更新器状态已损坏")?;
        if let Some(updater) = slot.as_ref() {
            return Ok(updater.clone());
        }
        let updater = open_updater(&channel)?;
        *slot = Some(updater.clone());
        Ok(updater)
    }

    /// 切换渠道：清掉按渠道缓存的引擎，后续 check/download/apply 用新渠道重建。
    fn switch_channel(&self, channel: &str) {
        if let Ok(mut current) = self.channel.lock() {
            if *current == channel { return; }
            *current = channel.to_string();
        }
        if let Ok(mut slot) = self.updater.lock() {
            *slot = None;
        }
    }
}

fn menu_text(view: &UpdateView) -> String {
    match (&view.phase, &view.available) {
        (Phase::Available, Some(next)) => format!("有可用更新 v{}", next.version),
        (Phase::Downloaded, Some(next)) if view.current_code == 0 => format!("v{} 已下载，点击安装更新", next.version),
        (Phase::Downloaded, Some(next)) => format!("v{} 已下载，空闲后自动安装", next.version),
        (Phase::Downloading, _) => "正在下载更新…".to_string(),
        (Phase::Applying, _) => "正在安装更新…".to_string(),
        _ => MENU_IDLE_TEXT.to_string(),
    }
}

fn current_version(app: &AppHandle) -> String {
    RELEASE_VERSION.map(str::to_string).unwrap_or_else(|| app.package_info().version.to_string())
}

fn build_release_code() -> Option<i64> {
    RELEASE_CODE.and_then(|code| code.parse::<i64>().ok()).filter(|code| *code >= 0)
}

fn auto_update_enabled() -> bool {
    build_release_code().is_some_and(|code| code > 0)
}

fn disabled_reason_for(bootstrap: &str, code: Option<i64>, channel: Option<&str>) -> Option<String> {
    if bootstrap.trim().is_empty() || code.is_none() || !matches!(channel, Some("dev" | "stable")) {
        return Some("此构建未接入更新（缺少 Relkit 更新引导配置）。".into());
    }
    if !cfg!(windows) {
        return Some("自动更新只支持 Windows 安装版。".into());
    }
    None
}

fn disabled_reason() -> Option<String> {
    if let Some(reason) = disabled_reason_for(BOOTSTRAP, build_release_code(), RELEASE_CHANNEL) {
        return Some(reason);
    }
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(error) => return Some(format!("无法定位当前程序：{error}")),
    };
    install_layout(&exe).err()
}

/// 当前平台在制品上声明的 `os-arch` 选择器，与 producer 的 target 同名。
pub fn platform_selector() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("windows-amd64"),
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-amd64"),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
struct InstallLayout {
    install_root: PathBuf,
    executable_relpath: String,
    sidecar_relpath: String,
}

/// IN_PLACE 安装根是主程序所在目录（NSIS currentUser 安装目录），引擎与主程序同目录。
fn install_layout(exe: &Path) -> Result<InstallLayout, String> {
    let name = exe
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("无法解析程序名：{}", exe.display()))?
        .to_string();
    let root = exe.parent().ok_or_else(|| format!("无法确定安装目录：{}", exe.display()))?;
    Ok(InstallLayout {
        install_root: root.to_path_buf(),
        executable_relpath: name,
        sidecar_relpath: "relkit-updater.exe".into(),
    })
}

/// 构建时渠道：优先取构建注入的 dev/stable，否则按档位返回 dev / stable（永不返回无效的 "local"）。
pub fn default_channel() -> String {
    if let Some(ch) = RELEASE_CHANNEL.filter(|c| *c == "dev" || *c == "stable") {
        return ch.to_string();
    }
    if cfg!(dev_flavor) { "dev".to_string() } else { "stable".to_string() }
}

fn normalize_channel(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some("dev") => "dev".to_string(),
        Some("stable") => "stable".to_string(),
        _ => default_channel(),
    }
}

fn open_updater(channel: &str) -> Result<Updater, String> {
    if let Some(reason) = disabled_reason() {
        return Err(reason);
    }
    let selector = platform_selector().ok_or("当前平台没有发布更新包")?;
    let exe = std::env::current_exe().map_err(|error| format!("无法定位当前程序：{error}"))?;
    let layout = install_layout(&exe)?;
    let data_dir = crate::home().join("relkit");
    std::fs::create_dir_all(&data_dir).map_err(|error| format!("无法创建更新数据目录 {}：{error}", data_dir.display()))?;
    let profile = proto::ClientProfile {
        bootstrap: BOOTSTRAP.to_string(),
        expected_product: PRODUCT.to_string(),
        ..Default::default()
    };
    let sidecar = layout.install_root.join(&layout.sidecar_relpath);
    let runtime = proto::Runtime {
        channel: channel.to_string(),
        current_code: build_release_code().unwrap_or(0),
        client_selectors: HashMap::from([("os-arch".to_string(), selector.to_string())]),
        data_dir: data_dir.to_string_lossy().into_owned(),
        install: Some(proto::InstallSpec {
            placement: Placement::InPlace as i32,
            install_root: layout.install_root.to_string_lossy().into_owned(),
            executable_relpath: layout.executable_relpath,
            sidecar_relpath: layout.sidecar_relpath,
            relaunch: true,
            display_name: DISPLAY_NAME.to_string(),
            ..Default::default()
        }),
    };
    Updater::open_at(sidecar, profile, runtime).map_err(|error| describe_error(Some(&error)))
}

/// 启动交接：引擎的 apply worker 仍占用安装目录时，新启动的宿主必须立刻退出。
/// 问不到引擎（未接入、缺组件、引擎异常）一律放行。
pub fn host_must_exit() -> bool {
    let Ok(updater) = open_updater(&default_channel()) else {
        return false;
    };
    match updater.status() {
        Ok(status) => status.host_must_exit,
        Err(error) => {
            eprintln!("启动时查询更新状态失败，放行：{}", describe_error(Some(&error)));
            false
        }
    }
}

fn describe_error(error: Option<&proto::Error>) -> String {
    let Some(error) = error else {
        return "更新失败（未知错误）".into();
    };
    let code = ErrorCode::try_from(error.code).unwrap_or(ErrorCode::Unspecified);
    let hint = match code {
        ErrorCode::Network => "网络不可用或更新服务器无响应",
        ErrorCode::Signature => "更新签名校验失败",
        ErrorCode::SelectorNoMatch => "没有适用于本机平台的更新包",
        ErrorCode::Disk => "磁盘写入失败",
        ErrorCode::PermissionDenied => "没有写入安装目录的权限",
        ErrorCode::Occupied => "安装目录中的文件正被占用",
        ErrorCode::PlanExpired | ErrorCode::PlanUnknown | ErrorCode::PlanTampered => "更新计划已失效，请重新检查更新",
        ErrorCode::PlanNotDownloaded => "更新包尚未下载",
        ErrorCode::SidecarNotFound => "安装目录中缺少更新组件 relkit-updater",
        ErrorCode::UpdaterTooOld | ErrorCode::UpdaterTooNew | ErrorCode::ProtocolMismatch => {
            "内置更新组件与本程序版本不一致，请下载完整安装包重新安装"
        }
        ErrorCode::LayoutUnsupported => "当前安装形态不支持自动更新",
        ErrorCode::InstallerFailed => "安装程序执行失败",
        ErrorCode::ChannelNotAllowed => "服务器未开放当前更新渠道",
        ErrorCode::ProfileInvalid => "内置的更新配置无效",
        ErrorCode::Canceled => "已取消",
        _ => "更新失败",
    };
    if error.message.is_empty() {
        hint.to_string()
    } else {
        format!("{hint}：{}", error.message)
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_millis() as u64).unwrap_or(0)
}

fn state(app: &AppHandle) -> Arc<UpdateState> {
    app.state::<Arc<UpdateState>>().inner().clone()
}

/// 独占检查到交接的整条流程，防止手动检查、后台重试与切换渠道相互覆盖。
struct BusyGuard(Arc<UpdateState>);

impl BusyGuard {
    fn acquire(state: &Arc<UpdateState>) -> Option<Self> {
        if state.busy.swap(true, Ordering::SeqCst) {
            None
        } else {
            Some(Self(state.clone()))
        }
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job).await.map_err(|error| format!("更新任务异常结束：{error}"))?
}

async fn check(app: &AppHandle, state: &Arc<UpdateState>) -> UpdateView {
    state.update(app, |view| {
        view.phase = Phase::Checking;
        view.message = None;
    });
    let worker = state.clone();
    let result = blocking(move || Ok(worker.updater()?.check(true, 0, None))).await;
    state.update(app, |view| {
        view.checked_at = Some(now_ms());
        view.progress = None;
        match result {
            Err(message) => {
                view.phase = Phase::Error;
                view.message = Some(message);
            }
            Ok(result) => apply_check_result(view, result.kind),
        }
    })
}

fn apply_check_result(view: &mut UpdateView, kind: Option<check_result::Kind>) {
    match kind {
        Some(check_result::Kind::UpToDate(_)) => {
            view.phase = Phase::UpToDate;
            view.available = None;
            view.manual_url = None;
            view.message = None;
        }
        Some(check_result::Kind::UpdateAvailable(next)) => {
            view.phase = Phase::Available;
            view.manual_url = None;
            view.message = None;
            view.available = Some(Available {
                plan_id: next.plan_id,
                version: next.version,
                code: next.code,
                mandatory: next.mandatory,
                release_notes: next.release_notes_markdown,
                release_notes_url: next.release_notes_url,
            });
        }
        Some(check_result::Kind::FallbackRequired(fallback)) => {
            view.phase = Phase::Fallback;
            view.available = None;
            view.manual_url = Some(fallback.manual_url).filter(|url| !url.is_empty());
            view.message = Some(if fallback.message.is_empty() {
                "当前版本无法自动升级，请下载完整安装包手动安装。".into()
            } else {
                fallback.message
            });
        }
        Some(check_result::Kind::Throttled(_)) => {
            // 引擎节流：保留上一次的结论，只把“检查中”退回。
            view.phase = if view.available.is_some() { Phase::Available } else { Phase::Idle };
        }
        Some(check_result::Kind::Failed(failed)) => {
            view.phase = Phase::Error;
            view.message = Some(describe_error(failed.error.as_ref()));
        }
        None => {
            view.phase = Phase::Error;
            view.message = Some("更新引擎没有返回检查结果".into());
        }
    }
}

async fn download(app: &AppHandle, state: &Arc<UpdateState>, plan: String) {
    state.update(app, |view| {
        view.phase = Phase::Downloading;
        view.message = None;
        view.progress = None;
    });
    let (worker, worker_app) = (state.clone(), app.clone());
    let result = blocking(move || {
        let updater = worker.updater()?;
        let mut last_emit = Instant::now() - PROGRESS_EMIT_INTERVAL;
        Ok(updater.download(plan, |event| {
            if let Some(updater_event::Kind::Progress(progress)) = &event.kind {
                if last_emit.elapsed() < PROGRESS_EMIT_INTERVAL {
                    return;
                }
                last_emit = Instant::now();
                worker.update(&worker_app, |view| {
                    view.progress = Some(ProgressView {
                        received: progress.bytes_received,
                        total: progress.bytes_total,
                        bytes_per_second: progress.bytes_per_second,
                    });
                });
            }
        }))
    })
    .await;
    state.update(app, |view| match result {
        Err(message) => {
            view.phase = Phase::Error;
            view.message = Some(message);
        }
        Ok(result) => match result.kind {
            Some(download_result::Kind::Downloaded(_)) => {
                view.phase = Phase::Downloaded;
                view.message = None;
            }
            Some(download_result::Kind::Failed(failed)) => {
                view.phase = Phase::Error;
                view.message = Some(describe_error(failed.error.as_ref()));
            }
            None => {
                view.phase = Phase::Error;
                view.message = Some("更新引擎没有返回下载结果".into());
            }
        },
    });
}

struct InstallGuard {
    shared: Shared,
    exiting: bool,
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        if !self.exiting {
            if let Ok(mut model) = self.shared.model.lock() { model.end_update(); }
        }
    }
}

/// 返回计划是否需要刷新。只有进入引擎前才暂停新任务，下载期间可正常工作。
async fn apply_downloaded(app: &AppHandle, state: &Arc<UpdateState>, mode: UpdateMode) -> bool {
    let snapshot = state.snapshot();
    let Some(next) = snapshot.available.filter(|_| snapshot.phase == Phase::Downloaded) else { return false; };
    let Some(shared) = app.try_state::<Shared>().map(|state| state.inner().clone()) else {
        state.update(app, |view| { view.phase = Phase::Error; view.message = Some("工程任务状态未就绪".into()); });
        return false;
    };
    let readiness = match shared.model.lock() {
        Ok(mut model) => model.begin_update(mode),
        Err(_) => {
            state.update(app, |view| { view.phase = Phase::Error; view.message = Some("无法核对工程任务状态".into()); });
            return false;
        }
    };
    if let Err(message) = readiness {
        if snapshot.message.as_deref() != Some(message.as_str()) {
            state.update(app, |view| view.message = Some(message));
        }
        return false;
    }
    let mut handoff = InstallGuard { shared, exiting: false };
    state.update(app, |view| {
        view.phase = Phase::Applying;
        view.message = Some("正在准备安装…".into());
    });
    let worker = state.clone();
    let result = blocking(move || Ok(worker.updater()?.apply(next.plan_id, |_| {}))).await;
    let (phase, message, refresh_plan, exiting) = match result {
        Err(message) => (Phase::Error, message, false, false),
        Ok(result) => match result.kind {
            Some(apply_result::Kind::Accepted(accepted)) if accepted.requires_host_exit => (
                Phase::Applying, "正在退出并安装更新，完成后会自动重新打开。".into(), false, true,
            ),
            Some(apply_result::Kind::Accepted(_)) => (
                Phase::Applied, "更新已交给安装器，重新打开 FiLauncher 后生效。".into(), false, false,
            ),
            Some(apply_result::Kind::Failed(failed)) => {
                let code = failed.error.as_ref().and_then(|error| ErrorCode::try_from(error.code).ok());
                let stale = matches!(code, Some(ErrorCode::PlanExpired | ErrorCode::PlanUnknown | ErrorCode::PlanNotDownloaded));
                (Phase::Error, describe_error(failed.error.as_ref()), stale, false)
            }
            None => (Phase::Error, "更新引擎没有返回安装结果".into(), false, false),
        },
    };
    handoff.exiting = exiting;
    drop(handoff);
    state.update(app, |view| {
        view.phase = phase;
        view.message = Some(message);
        if refresh_plan { view.available = None; }
    });
    if exiting { app.exit(0); }
    refresh_plan
}

#[derive(Clone, Copy)]
enum Trigger { Manual, Scheduled, IdlePoll }

#[derive(Debug, PartialEq, Eq)]
enum Step { Check, Install }

fn next_step(phase: Phase, trigger: Trigger, paused: bool, auto_update: bool) -> Option<Step> {
    match (phase, trigger) {
        (Phase::Disabled | Phase::Applying | Phase::Applied, _) => None,
        (Phase::Downloaded, _) if auto_update => Some(Step::Install),
        (_, Trigger::Manual) => Some(Step::Check),
        (_, Trigger::Scheduled) if auto_update && !paused => Some(Step::Check),
        _ => None,
    }
}

async fn check_and_download(app: &AppHandle, state: &Arc<UpdateState>) {
    let checked = check(app, state).await;
    if let Some(next) = checked.available.filter(|_| checked.phase == Phase::Available) {
        download(app, state, next.plan_id).await;
    }
}

async fn apply_with_plan_refresh(app: &AppHandle, state: &Arc<UpdateState>, mode: UpdateMode) {
    if apply_downloaded(app, state, mode).await {
        // 等待期间下载计划可能过期；刷新一次，不无限重试失败的安装。
        check_and_download(app, state).await;
        apply_downloaded(app, state, mode).await;
    }
}

async fn run_update(app: AppHandle, trigger: Trigger) -> UpdateView {
    let state = state(&app);
    let Some(_guard) = BusyGuard::acquire(&state) else { return state.snapshot(); };
    let phase = state.snapshot().phase;
    let paused = state.paused_after_rollback.load(Ordering::SeqCst);
    let auto_update = auto_update_enabled();
    let Some(step) = next_step(phase, trigger, paused, auto_update) else { return state.snapshot(); };
    if matches!(trigger, Trigger::Manual) { state.paused_after_rollback.store(false, Ordering::SeqCst); }
    if step == Step::Check { check_and_download(&app, &state).await; }
    if auto_update {
        apply_with_plan_refresh(&app, &state, UpdateMode::Automatic).await;
    }
    state.snapshot()
}

/// 托盘和设置页与后台走同一条自动更新流程。
pub fn on_menu(app: &AppHandle) {
    let _ = app.emit("open-settings", "update");
    let app = app.clone();
    tauri::async_runtime::spawn(run_update(app, Trigger::Manual));
}

/// 启动后先汇报上次更新会话结果；定期查版本，短间隔只尝试交接已下载的更新。
pub fn start(app: &AppHandle) {
    if !state(app).snapshot().enabled { return; }
    let app = app.clone();
    std::thread::spawn(move || {
        tauri::async_runtime::block_on(report_last_session(&app));
        let mut next_check = Instant::now() + FIRST_CHECK_DELAY;
        loop {
            let trigger = if Instant::now() >= next_check {
                next_check = Instant::now() + CHECK_INTERVAL;
                Trigger::Scheduled
            } else {
                Trigger::IdlePoll
            };
            tauri::async_runtime::block_on(run_update(app.clone(), trigger));
            std::thread::sleep(IDLE_POLL_INTERVAL);
        }
    });
}

async fn report_last_session(app: &AppHandle) {
    let state = state(app);
    let Some(_guard) = BusyGuard::acquire(&state) else { return; };
    let worker = state.clone();
    let Ok(status) = blocking(move || worker.updater()?.status().map_err(|error| describe_error(Some(&error)))).await else {
        return;
    };
    let Some(session) = status.active_session else {
        return;
    };
    let message = match SessionPhase::try_from(session.phase).unwrap_or(SessionPhase::Unspecified) {
        SessionPhase::RolledBack => "上次更新安装失败，已回滚到当前版本。请手动检查更新再试。",
        SessionPhase::NeedsAttention => "上次更新未能完成，请重新检查更新或手动安装完整包。",
        _ => return,
    };
    // 不要在引擎回滚并重启后自动重复安装同一个坏版本。
    state.paused_after_rollback.store(true, Ordering::SeqCst);
    let detail = session.error.as_ref().map(|error| describe_error(Some(error)));
    state.update(app, |view| {
        view.phase = Phase::Error;
        view.message = Some(match detail {
            Some(detail) => format!("{message}{detail}"),
            None => message.to_string(),
        });
    });
}

#[tauri::command]
pub fn update_status(state: tauri::State<'_, Arc<UpdateState>>) -> UpdateView {
    state.snapshot()
}

/// 切换更新渠道：写入设置（重启后仍生效）；已接入更新时重建引擎并丢弃上一渠道检查结果。
#[tauri::command]
pub fn update_set_channel(channel: String, app: AppHandle) -> Result<UpdateView, String> {
    if channel != "dev" && channel != "stable" {
        return Err("更新渠道只能是 dev 或 stable".into());
    }
    let updates = state(&app);
    let Some(_guard) = BusyGuard::acquire(&updates) else { return Err("正在处理更新，请稍后切换渠道".into()); };
    let snapshot = updates.snapshot();
    if matches!(snapshot.phase, Phase::Applying | Phase::Applied) {
        return Err("更新已交接给安装器，请重启后切换渠道".into());
    }
    let Some(shared) = app.try_state::<Shared>() else {
        return Err("设置状态未就绪".into());
    };
    {
        let mut m = shared.model.lock().map_err(|_| "状态锁异常")?;
        if !m.settings["update"].is_object() {
            m.settings["update"] = json!({});
        }
        m.settings["update"]["channel"] = json!(channel);
        crate::domain::atomic_json(&shared.home.join("settings.json"), &m.settings)?;
    }
    updates.switch_channel(&channel);
    updates.paused_after_rollback.store(false, Ordering::SeqCst);
    let was_enabled = snapshot.enabled;
    let view = updates.update(&app, |view| {
        view.channel = channel;
        if was_enabled {
            view.phase = Phase::Idle;
            view.available = None;
            view.progress = None;
            view.manual_url = None;
            view.message = None;
            view.checked_at = None;
        }
    });
    Ok(view)
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateView, String> {
    Ok(run_update(app, Trigger::Manual).await)
}

#[tauri::command]
pub async fn update_apply(app: AppHandle) -> Result<UpdateView, String> {
    let updates = state(&app);
    let guard = BusyGuard::acquire(&updates);
    let view = updates.snapshot();
    if matches!(view.phase, Phase::Applying | Phase::Applied) { return Ok(view); }
    let Some(_guard) = guard else { return Err("正在处理更新，请稍后再试".into()); };
    if !view.enabled || view.phase != Phase::Downloaded || view.available.is_none() {
        return Err("没有已下载的更新，请先检查更新".into());
    }
    apply_with_plan_refresh(&app, &updates, UpdateMode::Manual).await;
    Ok(updates.snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(phase: Phase) -> UpdateView {
        UpdateView {
            enabled: true,
            channel: "stable".into(),
            current_version: "0.1.1+1".into(),
            current_code: 1,
            phase,
            message: None,
            available: Some(Available {
                plan_id: "p".into(),
                version: "0.1.2+2".into(),
                code: 2,
                mandatory: false,
                release_notes: String::new(),
                release_notes_url: String::new(),
            }),
            progress: None,
            manual_url: None,
            checked_at: None,
        }
    }

    #[test]
    fn layout_uses_exe_directory() {
        let exe = Path::new("/Users/me/AppData/Local/FiLauncher/FiLauncher.exe");
        let layout = install_layout(exe).unwrap();
        assert_eq!(layout.install_root, PathBuf::from("/Users/me/AppData/Local/FiLauncher"));
        assert_eq!(layout.executable_relpath, "FiLauncher.exe");
        assert_eq!(layout.sidecar_relpath, "relkit-updater.exe");
    }

    #[test]
    fn local_builds_are_not_wired_to_updates() {
        if BOOTSTRAP.trim().is_empty() {
            assert!(disabled_reason().unwrap().contains("未接入更新"));
        }
    }

    #[test]
    fn disabled_reason_allows_local_build_with_code_zero() {
        assert!(disabled_reason_for("", None, None).unwrap().contains("未接入更新"));
        assert!(disabled_reason_for("{}", Some(0), Some("local")).unwrap().contains("未接入更新"));
        #[cfg(windows)]
        assert_eq!(disabled_reason_for("{\"schema\":\"relkit.runtime-bootstrap/2\"}", Some(0), Some("stable")), None);
    }

    #[test]
    fn automatic_follow_retries_only_a_downloaded_update_between_checks() {
        assert_eq!(next_step(Phase::Idle, Trigger::Scheduled, false, true), Some(Step::Check));
        assert_eq!(next_step(Phase::Idle, Trigger::Manual, false, true), Some(Step::Check));
        assert_eq!(next_step(Phase::Downloaded, Trigger::IdlePoll, false, true), Some(Step::Install));
        assert_eq!(next_step(Phase::Downloaded, Trigger::Manual, false, true), Some(Step::Install));
        assert_eq!(next_step(Phase::Error, Trigger::IdlePoll, false, true), None);
        for phase in [Phase::Disabled, Phase::Applying, Phase::Applied] {
            assert_eq!(next_step(phase, Trigger::Manual, false, true), None);
            assert_eq!(next_step(phase, Trigger::Scheduled, false, true), None);
        }
    }

    #[test]
    fn local_build_only_checks_on_manual_and_never_auto_installs() {
        assert_eq!(next_step(Phase::Idle, Trigger::Scheduled, false, false), None);
        assert_eq!(next_step(Phase::Idle, Trigger::IdlePoll, false, false), None);
        assert_eq!(next_step(Phase::Downloaded, Trigger::IdlePoll, false, false), None);
        assert_eq!(next_step(Phase::Downloaded, Trigger::Scheduled, false, false), None);
        assert_eq!(next_step(Phase::Idle, Trigger::Manual, false, false), Some(Step::Check));
        assert_eq!(next_step(Phase::Downloaded, Trigger::Manual, false, false), Some(Step::Check));
    }

    #[test]
    fn rollback_pauses_automatic_checks_without_blocking_manual_recovery() {
        assert_eq!(next_step(Phase::Error, Trigger::Scheduled, true, true), None);
        assert_eq!(next_step(Phase::Error, Trigger::Manual, true, true), Some(Step::Check));
    }

    #[test]
    fn throttled_check_keeps_previous_offer() {
        let mut v = view(Phase::Checking);
        apply_check_result(&mut v, Some(check_result::Kind::Throttled(proto::Throttled::default())));
        assert_eq!(v.phase, Phase::Available);
        apply_check_result(&mut v, Some(check_result::Kind::UpToDate(proto::UpToDate::default())));
        assert_eq!(v.phase, Phase::UpToDate);
        assert!(v.available.is_none());
    }

    #[test]
    fn failed_check_reports_chinese_hint() {
        let mut v = view(Phase::Checking);
        let error = crate::relkit_sidecar::error(ErrorCode::Network, "timeout", true);
        apply_check_result(&mut v, Some(check_result::Kind::Failed(proto::Failed { error: Some(error) })));
        assert_eq!(v.phase, Phase::Error);
        assert_eq!(v.message.as_deref(), Some("网络不可用或更新服务器无响应：timeout"));
    }

    #[test]
    fn normalize_channel_migrates_legacy_local_to_valid_channel() {
        assert_eq!(normalize_channel(Some("dev")), "dev");
        assert_eq!(normalize_channel(Some("stable")), "stable");
        assert_eq!(normalize_channel(Some("local")), default_channel());
        assert_eq!(normalize_channel(None), default_channel());
        assert!(matches!(default_channel().as_str(), "dev" | "stable"));
    }

    #[test]
    fn menu_text_follows_phase() {
        assert_eq!(menu_text(&view(Phase::Available)), "有可用更新 v0.1.2+2");
        assert_eq!(menu_text(&view(Phase::Downloaded)), "v0.1.2+2 已下载，空闲后自动安装");
        let mut local_downloaded = view(Phase::Downloaded);
        local_downloaded.current_code = 0;
        assert_eq!(menu_text(&local_downloaded), "v0.1.2+2 已下载，点击安装更新");
        assert_eq!(menu_text(&view(Phase::UpToDate)), MENU_IDLE_TEXT);
    }
}
