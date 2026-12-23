//! 快速启动面板：全局快捷键呼出一个小窗口，输入分支和应用的片段，回车打开。
//! 快捷键只在原生侧注册；面板窗口随启动建好并隐藏，呼出时只做定位、显示和聚焦。

use crate::winspace;
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

/// 钩子回调在钩子线程里触发，用它回调到主进程弹出面板。
static HOOK_APP: OnceLock<AppHandle> = OnceLock::new();

/// Win+Space 由低级钩子触发面板（RegisterHotKey 拿不到系统保留键）。
fn hook_toggle() { if let Some(app) = HOOK_APP.get() { toggle(app); } }

pub const LABEL: &str = "palette";
/// 默认呼出键：正式档 Alt+Shift+Space（本机实测无人注册、不抢 Alt+Space 菜单）；
/// Dev 档用 Alt+Shift+D，避免与同时运行的正式档抢同一个全局热键（独占资源按档隔离）。
/// Alt+Space 留给窗口系统菜单和 PowerToys Run / Flow Launcher，Ctrl(+Alt/+Shift)+Space 是 Rider 的补全。
pub const DEFAULT_HOTKEY: &str = if cfg!(dev_flavor) { "Alt+Shift+D" } else { "Alt+Shift+Space" };
/// 与 tauri.conf.json 里面板窗口的逻辑宽度一致，用来在鼠标所在屏幕上水平居中。
const WIDTH: f64 = 640.0;

const LETTERS: [Code; 26] = [Code::KeyA, Code::KeyB, Code::KeyC, Code::KeyD, Code::KeyE, Code::KeyF, Code::KeyG, Code::KeyH, Code::KeyI,
    Code::KeyJ, Code::KeyK, Code::KeyL, Code::KeyM, Code::KeyN, Code::KeyO, Code::KeyP, Code::KeyQ, Code::KeyR, Code::KeyS, Code::KeyT,
    Code::KeyU, Code::KeyV, Code::KeyW, Code::KeyX, Code::KeyY, Code::KeyZ];
const DIGITS: [Code; 10] = [Code::Digit0, Code::Digit1, Code::Digit2, Code::Digit3, Code::Digit4, Code::Digit5, Code::Digit6, Code::Digit7, Code::Digit8, Code::Digit9];
const FUNCTION_KEYS: [Code; 24] = [Code::F1, Code::F2, Code::F3, Code::F4, Code::F5, Code::F6, Code::F7, Code::F8, Code::F9, Code::F10, Code::F11, Code::F12,
    Code::F13, Code::F14, Code::F15, Code::F16, Code::F17, Code::F18, Code::F19, Code::F20, Code::F21, Code::F22, Code::F23, Code::F24];
/// 可用的非字母数字键，名称与浏览器 KeyboardEvent.code 一致（前端录入时直接用 code）。
const NAMED: [(&str, Code); 18] = [("Space", Code::Space), ("Backquote", Code::Backquote), ("Minus", Code::Minus), ("Equal", Code::Equal),
    ("BracketLeft", Code::BracketLeft), ("BracketRight", Code::BracketRight), ("Backslash", Code::Backslash), ("Semicolon", Code::Semicolon),
    ("Quote", Code::Quote), ("Comma", Code::Comma), ("Period", Code::Period), ("Slash", Code::Slash), ("Insert", Code::Insert),
    ("Home", Code::Home), ("End", Code::End), ("PageUp", Code::PageUp), ("PageDown", Code::PageDown), ("Pause", Code::Pause)];

fn key_code(key: &str) -> Option<(String, Code)> {
    let upper = key.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    if bytes.len() == 1 && bytes[0].is_ascii_uppercase() { return Some((upper.clone(), LETTERS[(bytes[0] - b'A') as usize])); }
    if bytes.len() == 1 && bytes[0].is_ascii_digit() { return Some((upper.clone(), DIGITS[(bytes[0] - b'0') as usize])); }
    if let Some(n) = upper.strip_prefix('F').and_then(|n| n.parse::<usize>().ok()).filter(|n| (1..=24).contains(n)) {
        if !upper[1..].starts_with('0') { return Some((format!("F{n}"), FUNCTION_KEYS[n - 1])); }
    }
    if key == "`" { return Some(("Backquote".into(), Code::Backquote)); }
    NAMED.iter().find(|(name, _)| name.eq_ignore_ascii_case(key)).map(|(name, code)| ((*name).to_owned(), *code))
}

/// 解析并规范化快捷键：修饰键固定按 Ctrl、Alt、Shift、Win 排序，键名统一写法。
/// 至少要带 Ctrl、Alt、Win 之一，只带 Shift 会吞掉普通输入。前端 `hotkeyFromEvent` 产出同一格式。
pub fn parse(text: &str) -> Result<(String, Shortcut), String> {
    let parts: Vec<&str> = text.split('+').map(str::trim).collect();
    let Some((key, mods)) = parts.split_last().filter(|(key, mods)| !key.is_empty() && !mods.is_empty()) else {
        return Err(format!("快捷键「{text}」格式不对，应写成 Alt+Shift+Space 这样：修饰键在前，最后一个是按键"));
    };
    let (mut ctrl, mut alt, mut shift, mut win) = (false, false, false, false);
    for m in mods {
        match m.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => ctrl = true,
            "alt" => alt = true,
            "shift" => shift = true,
            "win" | "super" | "meta" | "cmd" => win = true,
            _ => return Err(format!("快捷键「{text}」里有不认识的修饰键：{m}")),
        }
    }
    if !(ctrl || alt || win) { return Err(format!("快捷键「{text}」至少要带 Ctrl、Alt 或 Win 其中一个")); }
    let (name, code) = key_code(key).ok_or_else(|| format!("快捷键「{text}」的按键 {key} 不能用作呼出键"))?;
    let mut modifiers = Modifiers::empty();
    let mut words: Vec<String> = vec![];
    for (on, flag, word) in [(ctrl, Modifiers::CONTROL, "Ctrl"), (alt, Modifiers::ALT, "Alt"), (shift, Modifiers::SHIFT, "Shift"), (win, Modifiers::SUPER, "Win")] {
        if on { modifiers |= flag; words.push(word.into()); }
    }
    words.push(name);
    Ok((words.join("+"), Shortcut::new(Some(modifiers), code)))
}

/// 设置里的 `palette`：缺失或类型不对时补默认值，快捷键能解析就改成规范写法。
pub fn normalize(value: &mut Value) {
    if !value.is_object() { *value = json!({}); }
    if !value["enabled"].is_boolean() { value["enabled"] = json!(true); }
    match value["hotkey"].as_str().map(parse) {
        Some(Ok((text, _))) => value["hotkey"] = json!(text),
        Some(Err(_)) => {}
        None => value["hotkey"] = json!(DEFAULT_HOTKEY),
    }
}
pub fn validate(value: &Value) -> Result<(), String> {
    if !value["enabled"].is_boolean() { return Err("快速启动的开关必须为布尔值".into()); }
    parse(value["hotkey"].as_str().ok_or("缺少快速启动的呼出快捷键")?).map(|_| ())
}

/// 当前真正注册着的快捷键与最近一次注册失败的原因；只在原生侧持有，不写进设置。
#[derive(Default)]
pub struct Hotkey(Mutex<Status>);
#[derive(Default, Clone)]
struct Status { active: Option<(String, Shortcut)>, hook: bool, error: Option<String> }

/// 设置里的快捷键是不是 Win+Space（系统保留键，只能走低级钩子）。
fn is_win_space(text: &str) -> bool {
    let parts: Vec<&str> = text.split('+').map(str::trim).collect();
    parts.len() == 2 && parts[1].eq_ignore_ascii_case("space")
        && parts[0].eq_ignore_ascii_case("win")
}

/// 按设置注册或注销呼出快捷键。先注册新键、成功后才注销旧键，失败时旧键继续有效并记下原因。
/// Win+Space 是系统保留键，改由低级键盘钩子实现；其余组合走 global_shortcut 注册。
/// 注册要回到主线程执行，调用方不能持有工程状态锁（主线程上的其他命令也要拿这把锁）。
pub fn apply(app: &AppHandle, palette: &Value) -> Result<(), String> {
    let hotkey = app.state::<Hotkey>();
    let current = hotkey.0.lock().map_err(|_| "快捷键状态锁异常")?.active.clone();
    let current_hook = hotkey.0.lock().map_err(|_| "快捷键状态锁异常")?.hook;
    let wanted = palette["hotkey"].as_str().unwrap_or(DEFAULT_HOTKEY);
    if !palette["enabled"].as_bool().unwrap_or(true) {
        if !current_hook { if let Some((_, old)) = current { let _ = app.global_shortcut().unregister(old); } }
        if current_hook { winspace::stop(); }
        *hotkey.0.lock().map_err(|_| "快捷键状态锁异常")? = Status::default();
        return Ok(());
    }
    let (text, shortcut) = parse(wanted)?;
    let use_hook = is_win_space(wanted);
    if current.as_ref().is_some_and(|(active, _)| *active == text) && current_hook == use_hook {
        hotkey.0.lock().map_err(|_| "快捷键状态锁异常")?.error = None;
        return Ok(());
    }
    if use_hook {
        HOOK_APP.get_or_init(|| app.clone());
        if !winspace::start(hook_toggle) {
            let message = "Win+Space 钩子安装失败，快捷键未生效，请换一个组合";
            hotkey.0.lock().map_err(|_| "快捷键状态锁异常")?.error = Some(message.into());
            return Err(message.into());
        }
        if !current_hook { if let Some((_, old)) = current { let _ = app.global_shortcut().unregister(old); } }
        *hotkey.0.lock().map_err(|_| "快捷键状态锁异常")? = Status { active: Some((text, shortcut)), hook: true, error: None };
        return Ok(());
    }
    if current_hook { winspace::stop(); }
    if let Err(error) = app.global_shortcut().register(shortcut) {
        eprintln!("注册快速启动快捷键 {text} 失败: {error}");
        let message = format!("{text} 无法注册，已被其他程序占用或被系统保留，请换一个组合");
        hotkey.0.lock().map_err(|_| "快捷键状态锁异常")?.error = Some(message.clone());
        return Err(message);
    }
    if let Some((_, old)) = current { let _ = app.global_shortcut().unregister(old); }
    *hotkey.0.lock().map_err(|_| "快捷键状态锁异常")? = Status { active: Some((text, shortcut)), hook: false, error: None };
    Ok(())
}

/// 保存设置时调用：快捷键改了就必须注册成功，否则拒绝保存；没改时只补注册一次（启动时被占用、之后又空出来的情况），失败不影响保存。
pub fn on_save(app: &AppHandle, previous: &Value, next: &Value) -> Result<(), String> {
    if previous == next { let _ = apply(app, next); return Ok(()); }
    apply(app, next).map_err(|error| format!("快速启动快捷键没有生效：{error}；设置未保存"))
}

/// `GET /api/palette`：设置里的开关与快捷键，加上实际生效的快捷键和失败原因。
pub fn status(app: &AppHandle, settings: &Value) -> Value {
    let status = app.state::<Hotkey>().0.lock().map(|s| s.clone()).unwrap_or_default();
    json!({"enabled":settings["palette"]["enabled"],"hotkey":settings["palette"]["hotkey"],
        "active":status.active.map(|(text, _)| text),"error":status.error,"defaultHotkey":DEFAULT_HOTKEY})
}

/// 快捷键按下：面板在前台就收起，否则在鼠标所在屏幕上弹出并聚焦。
pub fn toggle(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else { return };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) { let _ = window.hide(); return; }
    place(app, &window);
    let _ = app.emit_to(LABEL, "palette-shown", ());
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}
pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) { let _ = window.hide(); }
}
/// 水平居中、离顶部约五分之一，和常见启动器的位置一致；按目标屏幕的缩放换算宽度，跨不同 DPI 的屏幕也居中。
fn place(app: &AppHandle, window: &WebviewWindow) {
    let monitor = app.cursor_position().ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let (origin, size) = (monitor.position(), monitor.size());
    let width = (WIDTH * monitor.scale_factor()).round() as i32;
    let x = origin.x + (size.width as i32 - width).max(0) / 2;
    let y = origin.y + size.height as i32 / 5;
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn hotkeys_are_normalized() {
        assert_eq!(parse("alt+shift+space").unwrap().0, "Alt+Shift+Space");
        assert_eq!(parse(" Shift + Control + k ").unwrap().0, "Ctrl+Shift+K");
        assert_eq!(parse("win+alt+o").unwrap().0, "Alt+Win+O");
        assert_eq!(parse("Ctrl+Alt+`").unwrap().0, "Ctrl+Alt+Backquote");
        assert_eq!(parse("Ctrl+f12").unwrap().0, "Ctrl+F12");
        assert_eq!(parse("Alt+7").unwrap().0, "Alt+7");
        assert_eq!(parse(DEFAULT_HOTKEY).unwrap().1, Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space));
    }
    #[test] fn win_space_is_detected_for_hook() {
        assert!(is_win_space("Win+Space"));
        assert!(is_win_space("win+space"));
        assert!(is_win_space(" Win + Space "));
        assert!(!is_win_space("Alt+Shift+Space"));
        assert!(!is_win_space("Ctrl+Space"));
        assert!(!is_win_space("Win+K"));
    }
    #[test] fn unusable_hotkeys_are_refused() {
        for bad in ["Space", "Shift+A", "Alt+", "+Space", "Alt+Enter", "Alt+Escape", "Alt+F25", "Alt+F0", "Alt+F01", "Hyper+K", "Alt+Shift", "Ctrl+Alt+Delete", ""] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
    #[test] fn settings_section_defaults_and_validates() {
        let mut value = Value::Null;
        normalize(&mut value);
        assert_eq!(value, json!({"enabled":true,"hotkey":DEFAULT_HOTKEY}));
        let mut value = json!({"enabled":false,"hotkey":"ctrl+alt+k"});
        normalize(&mut value);
        assert_eq!(value, json!({"enabled":false,"hotkey":"Ctrl+Alt+K"}));
        assert!(validate(&value).is_ok());
        let mut value = json!({"enabled":"yes","hotkey":"K"});
        normalize(&mut value);
        assert_eq!(value["enabled"], json!(true), "开关类型不对时回到默认开启");
        assert!(validate(&value).is_err(), "写错的快捷键保留原文，交给校验报错");
    }
}
