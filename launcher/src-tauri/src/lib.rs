mod activity;
mod chains;
mod concurrency;
pub mod deps;
pub mod domain;
pub mod host;
pub mod http;
mod lock_guard;
pub mod logs;
pub mod occupancy;
#[cfg(feature = "desktop")]
mod palette;
#[cfg(feature = "desktop")]
mod relkit_sidecar;
pub mod scheduler;
pub mod skills;
pub mod slots_admin;
mod spawn;
mod tasks;
mod tool_source;
#[cfg(feature = "desktop")]
mod updater;
#[cfg(all(feature = "desktop", windows))]
mod winspace;

use std::path::PathBuf;

/// 数据目录名在构建期按档位注入（正式档 FiLauncher，开发档 FiLauncher Dev）。
/// 未注入时（本地直接 cargo build）保持正式档，确保仓库默认身份是正式档。
const DATA_DIRNAME: &str = env!("FILAUNCHER_DATA_DIRNAME");

pub fn home() -> PathBuf {
    if let Some(dir) = std::env::var_os("FILAUNCHER_DATA_DIR").filter(|s| !s.is_empty()) {
        return PathBuf::from(dir);
    }
    #[cfg(windows)]
    {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join(DATA_DIRNAME)
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(xdg).join("filauncher");
        }
        if let Some(home) = std::env::var_os("HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(home).join(".local/share/filauncher");
        }
        PathBuf::from(".").join("filauncher-data")
    }
}

pub fn secure_home(home: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let who = Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| e.to_string())?;
        let output = String::from_utf8_lossy(&who.stdout);
        let sid = output
            .split([',', '"', '\r', '\n', ' '])
            .find(|s| s.starts_with("S-1-5-"))
            .ok_or("无法取得当前用户 SID")?;
        let grant = format!("*{sid}:(OI)(CI)F");
        let result = Command::new("icacls")
            .arg(home)
            .args(["/inheritance:r", "/grant:r", &grant, "*S-1-5-18:(OI)(CI)F"])
            .creation_flags(0x08000000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !result.success() {
            return Err("无法保护本机服务凭据目录，拒绝启动 HTTP 服务".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(home, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(feature = "desktop")]
mod desktop {
    use super::{deps, domain, home, host, http, logs, occupancy, palette, scheduler, secure_home, skills, slots_admin, updater};
    use domain::Shared;
    use serde_json::{json, Value};
    use std::{path::PathBuf, sync::Arc};
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
        Manager,
    };
    use tauri_plugin_global_shortcut::ShortcutState;

    #[tauri::command]
    fn api(
        state: tauri::State<'_, Shared>,
        method: String,
        route: String,
        body: Option<Value>,
    ) -> Result<Value, String> {
        domain::dispatch(&state, &method, &route, body.unwrap_or(json!({})), "manual")
    }

    /// 快速启动面板执行完或按 Esc 时收起自己。
    #[tauri::command]
    fn palette_hide(app: tauri::AppHandle) {
        palette::hide(&app);
    }

    #[tauri::command]
    fn quit(state: tauri::State<'_, Shared>) -> Result<(), String> {
        quit_if_idle(&state)
    }

    fn quit_if_idle(state: &Shared) -> Result<(), String> {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        m.ensure_work_allowed()?;
        if m.busy() > 0 {
            return Err("仍有工具任务或依赖安装正在执行，请先等待或取消；工程保护不会自动释放".into());
        }
        state.host.exit(0);
        Ok(())
    }

    pub fn run() {
        tauri::Builder::default()
            .plugin(tauri_plugin_single_instance::init(|app, args, _| {
                if args.iter().any(|a| a == "--background") {
                    return;
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }))
            .plugin(tauri_plugin_notification::init())
            .plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(|app, _, event| {
                        if event.state == ShortcutState::Pressed {
                            palette::toggle(app);
                        }
                    })
                    .build(),
            )
            .invoke_handler(tauri::generate_handler![
                api,
                quit,
                palette_hide,
                updater::update_status,
                updater::update_set_channel,
                updater::update_check,
                updater::update_apply
            ])
            .setup(|app| {
                // 更新引擎正在替换安装目录时，新启动的实例必须让路；问不到引擎一律放行。
                if updater::host_must_exit() {
                    std::process::exit(0);
                }
                let home = home();
                secure_home(&home).map_err(std::io::Error::other)?;
                let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
                let runtime = if cfg!(debug_assertions) {
                    source
                } else {
                    app.path().resource_dir()?.join("toolset-runtime")
                };
                let host = Arc::new(host::DesktopHost::new(app.handle().clone()));
                let state = domain::initialize(home, host, runtime).map_err(std::io::Error::other)?;
                // 命令状态必须在任何窗口/HTTP/后台线程可能触发 invoke('api') 之前托管：
                // Tauri 的 setup 返回前页面已可加载，若 manage 晚于首屏 useEffect，会偶发
                // "state not managed for field `state` on command `api`"。
                app.manage(state.clone());
                app.manage(palette::Hotkey::default());
                // UpdateState::new 依赖 Shared 读取渠道设置，故紧随其后托管。
                let updates = updater::UpdateState::new(app.handle());
                app.manage(updates.clone());
                deps::start_check(&state);
                http::start(&state).map_err(std::io::Error::other)?;
                occupancy::start(&state);
                scheduler::start(&state);
                logs::start_cleaner(&state);
                slots_admin::start_vhdx_reconcile(&state);
                skills::start_auto_sync(&state);
                // 呼出快捷键被占用不影响启动：原因记在状态里，设置页“快速启动”可见。
                let hotkey = state
                    .model
                    .lock()
                    .map(|m| m.settings["palette"].clone())
                    .unwrap_or_default();
                if let Err(error) = palette::apply(app.handle(), &hotkey) {
                    eprintln!("快速启动快捷键未生效: {error}");
                }
                let show = MenuItem::with_id(app, "show", "打开 FiLauncher", true, None::<&str>)?;
                let check = MenuItem::with_id(
                    app,
                    updater::MENU_ID,
                    updater::MENU_IDLE_TEXT,
                    true,
                    None::<&str>,
                )?;
                updates.attach_menu_item(check.clone());
                let quit = MenuItem::with_id(app, "quit", "退出（不释放工程）", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &check, &quit])?;
                TrayIconBuilder::new()
                    .tooltip("FiLauncher · 分支工作台")
                    .icon(tauri::image::Image::from_bytes(include_bytes!(
                        "../icons/tray.png"
                    ))?)
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| {
                        let state = app.state::<Shared>();
                        if event.id.as_ref() == "show" {
                            domain::show(&state);
                        }
                        if event.id.as_ref() == updater::MENU_ID {
                            domain::show(&state);
                            updater::on_menu(app);
                        }
                        if event.id.as_ref() == "quit" && quit_if_idle(&state).is_err() {
                            domain::show(&state);
                        }
                    })
                    .on_tray_icon_event(|tray, event| {
                        if matches!(
                            event,
                            TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            }
                        ) {
                            domain::show(&tray.app_handle().state::<Shared>());
                        }
                    })
                    .build(app)?;
                if !std::env::args().any(|a| a == "--background") {
                    domain::show(&state);
                }
                updater::start(app.handle());
                Ok(())
            })
            .on_window_event(|window, event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // 快速启动面板点到别处就收起，和常见启动器一致。
                tauri::WindowEvent::Focused(false) if window.label() == palette::LABEL => {
                    let _ = window.hide();
                }
                _ => {}
            })
            .run(tauri::generate_context!())
            .expect("FiLauncher 无法启动");
    }
}

#[cfg(feature = "desktop")]
pub fn run() {
    desktop::run();
}
