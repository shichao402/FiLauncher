//! Win+Space 专用全局热键。
//!
//! Windows 把 Win+Space 保留给输入法/键盘布局切换，RegisterHotKey（也就是
//! tauri-plugin-global-shortcut 底层）注册不了它。用低级键盘钩子 WH_KEYBOARD_LL
//! 拦截：识别到 Win+Space 时吞掉按键（阻止切换输入法），注入一次 Ctrl 掩盖
//! Win 松开时弹出开始菜单（AutoHotkey 常用技巧），再触发绑定的回调。
//! 只对这一个组合生效，其他按键原样放行。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_RWIN, VK_SPACE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, PeekMessageW, SetWindowsHookExW, TranslateMessage,
    UnhookWindowsHookEx, HC_ACTION, HHOOK, KBDLLHOOKSTRUCT, MSG, PM_REMOVE, WH_KEYBOARD_LL,
    WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

const VK_SPACE_U: u32 = VK_SPACE.0 as u32;
const VK_CONTROL_U: u16 = VK_CONTROL.0 as u16;

/// Win 是否按下、这轮 Win+Space 是否已触发过（区分按下与松开、防自动重复）。
static WIN_DOWN: AtomicBool = AtomicBool::new(false);
static FIRED: AtomicBool = AtomicBool::new(false);
/// 钩子回调要触发的动作，由安装钩子的线程写入。
static CALLBACK: Mutex<Option<fn()>> = Mutex::new(None);
/// 钩子线程的停止信号与句柄，供 start/stop 管理生命周期。
static STOP: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
static THREAD: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);

unsafe fn vk_of(lparam: LPARAM) -> u32 {
    (*(lparam.0 as *const KBDLLHOOKSTRUCT)).vkCode
}

/// 由 C 回调调用的纯函数：返回是否吞掉该按键。
unsafe fn process(code: i32, wparam: WPARAM, lparam: LPARAM) -> bool {
    if code != HC_ACTION as i32 { return false; }
    let vk = vk_of(lparam);
    let down = wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN;
    let up = wparam.0 as u32 == WM_KEYUP || wparam.0 as u32 == WM_SYSKEYUP;
    let win = vk == VK_LWIN.0 as u32 || vk == VK_RWIN.0 as u32;

    if win {
        WIN_DOWN.store(down, Ordering::SeqCst);
        // Win 松开时若这轮触发过，注入一次 Ctrl 掩盖“松开 Win 弹出开始菜单”。
        if up && FIRED.swap(false, Ordering::SeqCst) { mask_with_ctrl(); }
        return false;
    }

    if vk == VK_SPACE_U && WIN_DOWN.load(Ordering::SeqCst) {
        if down && !FIRED.swap(true, Ordering::SeqCst) {
            if let Some(cb) = CALLBACK.lock().unwrap().as_ref() { cb(); }
        }
        // Win+Space 的按下与松开都吞掉，阻止系统切换输入法。
        return true;
    }
    false
}

/// 注入一次 Ctrl 按下+松开。
fn mask_with_ctrl() {
    unsafe {
        let down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 { ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(VK_CONTROL_U),
                wScan: 0,
                dwFlags: KEYBD_EVENT_FLAGS(0),
                time: 0,
                dwExtraInfo: 0,
            } },
        };
        let mut up = down;
        up.Anonymous.ki.dwFlags = KEYEVENTF_KEYUP;
        let inputs = [down, up];
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if process(code, wparam, lparam) { LRESULT(1) } else { CallNextHookEx(None, code, wparam, lparam) }
}

/// 钩子线程主体：安装钩子后进入消息循环，可响应 stop 退出。安装结果通过 installed 回报。
fn run(cb: fn(), stop: Arc<AtomicBool>, installed: mpsc::SyncSender<bool>) {
    *CALLBACK.lock().unwrap() = Some(cb);
    unsafe {
        let module = GetModuleHandleW(None).map(|m| HINSTANCE(m.0)).unwrap_or_default();
        let hook: HHOOK = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), Some(module), 0) {
            Ok(h) => { let _ = installed.send(true); h }
            Err(e) => { eprintln!("Win+Space 钩子安装失败: {e:?}"); let _ = installed.send(false); *CALLBACK.lock().unwrap() = None; return; }
        };
        let mut msg = MSG::default();
        loop {
            if stop.load(Ordering::SeqCst) { break; }
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                let _ = DispatchMessageW(&msg);
                if stop.load(Ordering::SeqCst) { break; }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = UnhookWindowsHookEx(hook);
    }
    WIN_DOWN.store(false, Ordering::SeqCst);
    FIRED.store(false, Ordering::SeqCst);
    *CALLBACK.lock().unwrap() = None;
}

/// 安装 Win+Space 钩子并返回是否成功；会先停掉已有钩子。
pub fn start(cb: fn()) -> bool {
    stop();
    let (tx, rx) = mpsc::sync_channel(1);
    let flag = Arc::new(AtomicBool::new(false));
    *STOP.lock().unwrap() = Some(flag.clone());
    let handle = std::thread::spawn(move || run(cb, flag, tx));
    let ok = rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false);
    *THREAD.lock().unwrap() = Some(handle);
    ok
}

/// 停止钩子并等待线程退出。
pub fn stop() {
    let flag = STOP.lock().unwrap().clone();
    if let Some(flag) = flag { flag.store(true, Ordering::SeqCst); }
    let handle = THREAD.lock().unwrap().take();
    if let Some(handle) = handle { let _ = handle.join(); }
    *STOP.lock().unwrap() = None;
}
