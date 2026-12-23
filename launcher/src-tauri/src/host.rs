//! 宿主抽象：将桌面壳（Tauri）与无头常驻服务（filauncherd）从业务核心中解耦。

use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, SyncSender, TrySendError},
    Arc, Mutex,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostMode {
    Desktop,
    Headless,
}

impl HostMode {
    pub fn as_str(self) -> &'static str {
        match self {
            HostMode::Desktop => "desktop",
            HostMode::Headless => "headless",
        }
    }
}

/// 通过 SSE（`/api/events`）广播给外部/Web 客户端的单个事件帧。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventFrame {
    pub event: String,
    pub data: String,
}

pub type EventReceiver = Receiver<EventFrame>;

const SSE_CHANNEL_CAPACITY: usize = 256;

/// 多订阅者广播中心：非阻塞投递，慢客户端丢帧、断开客户端自动剔除。
#[derive(Default)]
pub struct EventHub {
    subscribers: Mutex<Vec<SyncSender<EventFrame>>>,
}

impl EventHub {
    pub fn new() -> Self {
        Self {
            subscribers: Mutex::new(Vec::new()),
        }
    }

    pub fn subscribe(&self) -> EventReceiver {
        let (tx, rx) = mpsc::sync_channel(SSE_CHANNEL_CAPACITY);
        if let Ok(mut list) = self.subscribers.lock() {
            list.push(tx);
        }
        rx
    }

    pub fn publish(&self, event: &str, payload: &Value) {
        let Ok(mut list) = self.subscribers.lock() else { return; };
        if list.is_empty() {
            return;
        }
        let frame = EventFrame {
            event: event.to_owned(),
            data: payload.to_string(),
        };
        list.retain(|tx| match tx.try_send(frame.clone()) {
            Ok(()) | Err(TrySendError::Full(_)) => true,
            Err(TrySendError::Disconnected(_)) => false,
        });
    }

    #[cfg(test)]
    pub fn subscriber_count(&self) -> usize {
        self.subscribers.lock().map(|l| l.len()).unwrap_or(0)
    }
}

/// 业务核心与宿主环境之间的最小契约。
pub trait HostSink: Send + Sync {
    fn mode(&self) -> HostMode;
    fn show_window(&self);
    fn emit_event(&self, name: &str, payload: Value);
    fn notify(&self, title: &str, body: &str);
    fn palette_on_save(&self, previous: &Value, next: &Value) -> Result<(), String>;
    fn palette_apply(&self, palette: &Value) -> Result<(), String>;
    fn palette_status(&self, settings: &Value) -> Value;
    fn exit(&self, code: i32);
    fn subscribe_events(&self) -> EventReceiver;
}

/// 无头守护进程宿主：无窗口、无系统托盘/快捷键/更新引擎，通过 EventHub 向 SSE 客户端广播事件。
pub struct HeadlessHost {
    hub: EventHub,
    exit_requested: Arc<AtomicBool>,
}

impl HeadlessHost {
    pub fn new() -> Self {
        Self::with_exit_flag(Arc::new(AtomicBool::new(false)))
    }

    pub fn with_exit_flag(exit_requested: Arc<AtomicBool>) -> Self {
        Self {
            hub: EventHub::new(),
            exit_requested,
        }
    }

    #[allow(dead_code)]
    pub fn exit_flag(&self) -> Arc<AtomicBool> {
        self.exit_requested.clone()
    }

    #[cfg(test)]
    pub fn subscriber_count(&self) -> usize {
        self.hub.subscriber_count()
    }
}

impl Default for HeadlessHost {
    fn default() -> Self {
        Self::new()
    }
}

impl HostSink for HeadlessHost {
    fn mode(&self) -> HostMode {
        HostMode::Headless
    }

    fn show_window(&self) {}

    fn emit_event(&self, name: &str, payload: Value) {
        self.hub.publish(name, &payload);
    }

    fn notify(&self, _title: &str, _body: &str) {}

    fn palette_on_save(&self, _previous: &Value, _next: &Value) -> Result<(), String> {
        Ok(())
    }

    fn palette_apply(&self, _palette: &Value) -> Result<(), String> {
        Ok(())
    }

    fn palette_status(&self, _settings: &Value) -> Value {
        json!({
            "enabled": false,
            "supported": false,
            "active": null,
            "error": null,
            "defaultHotkey": if cfg!(dev_flavor) { "Alt+Shift+D" } else { "Alt+Shift+Space" }
        })
    }

    fn exit(&self, _code: i32) {
        self.exit_requested.store(true, Ordering::SeqCst);
    }

    fn subscribe_events(&self) -> EventReceiver {
        self.hub.subscribe()
    }
}

/// 桌面宿主：委托给 Tauri AppHandle，同时镜像事件到 EventHub 以支持 HTTP SSE 订阅。
#[cfg(feature = "desktop")]
pub struct DesktopHost {
    app: tauri::AppHandle,
    hub: EventHub,
}

#[cfg(feature = "desktop")]
impl DesktopHost {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self {
            app,
            hub: EventHub::new(),
        }
    }
}

#[cfg(feature = "desktop")]
impl HostSink for DesktopHost {
    fn mode(&self) -> HostMode {
        HostMode::Desktop
    }

    fn show_window(&self) {
        use tauri::Manager;
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }

    fn emit_event(&self, name: &str, payload: Value) {
        use tauri::Emitter;
        let _ = self.app.emit(name, &payload);
        self.hub.publish(name, &payload);
    }

    fn notify(&self, title: &str, body: &str) {
        use tauri_plugin_notification::NotificationExt;
        let _ = self.app.notification().builder().title(title).body(body).show();
    }

    fn palette_on_save(&self, previous: &Value, next: &Value) -> Result<(), String> {
        crate::palette::on_save(&self.app, previous, next)
    }

    fn palette_apply(&self, palette: &Value) -> Result<(), String> {
        crate::palette::apply(&self.app, palette)
    }

    fn palette_status(&self, settings: &Value) -> Value {
        crate::palette::status(&self.app, settings)
    }

    fn exit(&self, code: i32) {
        self.app.exit(code);
    }

    fn subscribe_events(&self) -> EventReceiver {
        self.hub.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn headless_host_broadcasts_sse_and_prunes_disconnected() {
        let host = HeadlessHost::new();
        assert_eq!(host.mode(), HostMode::Headless);
        assert_eq!(host.mode().as_str(), "headless");

        let rx1 = host.subscribe_events();
        let rx2 = host.subscribe_events();
        assert_eq!(host.subscriber_count(), 2);

        host.emit_event("task-finished", json!({"id": "t1", "state": "succeeded"}));
        let e1 = rx1.recv_timeout(Duration::from_secs(1)).unwrap();
        let e2 = rx2.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(e1.event, "task-finished");
        assert_eq!(e2.event, "task-finished");
        assert_eq!(serde_json::from_str::<Value>(&e1.data).unwrap()["id"], "t1");

        drop(rx2);
        host.emit_event("tool-log-chunk", json!({"runId": "r1"}));
        let e3 = rx1.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(e3.event, "tool-log-chunk");
        assert_eq!(host.subscriber_count(), 1);
    }

    #[test]
    fn headless_host_exit_sets_flag() {
        let flag = Arc::new(AtomicBool::new(false));
        let host = HeadlessHost::with_exit_flag(flag.clone());
        assert!(!flag.load(Ordering::SeqCst));
        host.exit(0);
        assert!(flag.load(Ordering::SeqCst));
    }
}
