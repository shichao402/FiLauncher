//! 工具运行日志引擎：零反压流式捕获、批量大缓冲落盘、集中按天目录存储与双阈值自动清理。

use crate::domain::{atomic_json, normalize_root, now, Shared};
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, SyncSender, TrySendError},
        Arc, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_RETENTION_DAYS: u64 = 14;
pub const DEFAULT_MAX_TOTAL_MB: u64 = 500;
pub const DEFAULT_MAX_FILE_MB: u64 = 50;
pub const VHDX_EVENTS_FILE: &str = "vhdx-events.jsonl";
pub const VHDX_EVENTS_BACKUP: &str = "vhdx-events.1.jsonl";
pub const VHDX_EVENTS_MAX_BYTES: u64 = 5 * 1024 * 1024;

const WRITE_BUF_BYTES: usize = 256 * 1024;
const READ_BUF_BYTES: usize = 64 * 1024;
const FLUSH_THRESHOLD_BYTES: usize = 64 * 1024;
const FLUSH_INTERVAL: Duration = Duration::from_millis(200);
const UI_EMIT_INTERVAL: Duration = Duration::from_millis(100);
const UI_MAX_LINES_PER_BATCH: usize = 300;
const BATCH_MAX_LINES: usize = 64;
const BATCH_MAX_BYTES: usize = 16 * 1024;
const MAX_LINE_BYTES: usize = 16 * 1024;
const CHANNEL_CAPACITY: usize = 512;
const CLEANUP_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const LARGE_LOG_CLEANUP_TRIGGER: u64 = 10 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogsConfig {
    #[serde(default)]
    pub dir: String,
    #[serde(default = "default_retention_days")]
    pub retention_days: u64,
    #[serde(default = "default_max_total_mb")]
    pub max_total_mb: u64,
    #[serde(default = "default_max_file_mb")]
    pub max_file_mb: u64,
}

fn default_retention_days() -> u64 { DEFAULT_RETENTION_DAYS }
fn default_max_total_mb() -> u64 { DEFAULT_MAX_TOTAL_MB }
fn default_max_file_mb() -> u64 { DEFAULT_MAX_FILE_MB }

impl Default for LogsConfig {
    fn default() -> Self {
        Self {
            dir: String::new(),
            retention_days: DEFAULT_RETENTION_DAYS,
            max_total_mb: DEFAULT_MAX_TOTAL_MB,
            max_file_mb: DEFAULT_MAX_FILE_MB,
        }
    }
}

pub fn defaults() -> Value {
    json!({
        "dir": "",
        "retentionDays": DEFAULT_RETENTION_DAYS,
        "maxTotalMb": DEFAULT_MAX_TOTAL_MB,
        "maxFileMb": DEFAULT_MAX_FILE_MB,
    })
}

pub fn normalize(value: &mut Value) {
    if !value.is_object() {
        *value = defaults();
        return;
    }
    let obj = value.as_object_mut().unwrap();
    if let Some(dir) = obj.get("dir").and_then(Value::as_str) {
        let trimmed = dir.trim();
        let norm = if trimmed.is_empty() { String::new() } else { normalize_root(trimmed) };
        obj.insert("dir".into(), json!(norm));
    } else {
        obj.insert("dir".into(), json!(""));
    }
    if !obj.get("retentionDays").is_some_and(Value::is_u64) {
        obj.insert("retentionDays".into(), json!(DEFAULT_RETENTION_DAYS));
    }
    if !obj.get("maxTotalMb").is_some_and(Value::is_u64) {
        obj.insert("maxTotalMb".into(), json!(DEFAULT_MAX_TOTAL_MB));
    }
    if !obj.get("maxFileMb").is_some_and(Value::is_u64) {
        obj.insert("maxFileMb".into(), json!(DEFAULT_MAX_FILE_MB));
    }
}

pub fn validate(value: &Value) -> Result<(), String> {
    if !value.is_object() { return Err("日志配置不合法".into()); }
    let dir = value["dir"].as_str().ok_or("日志目录须为字符串")?.trim();
    if !dir.is_empty() {
        let p = Path::new(dir);
        if !p.is_absolute() {
            return Err("自定义日志目录必须是绝对路径，留空则使用默认数据目录".into());
        }
    }
    if !value["retentionDays"].as_u64().is_some_and(|d| (1..=365).contains(&d)) {
        return Err("日志保留天数需为 1–365 的整数".into());
    }
    if !value["maxTotalMb"].as_u64().is_some_and(|m| (20..=51200).contains(&m)) {
        return Err("日志总容量上限需为 20–51200 MB 的整数".into());
    }
    if !value["maxFileMb"].as_u64().is_some_and(|m| (1..=2048).contains(&m)) {
        return Err("单文件日志上限需为 1–2048 MB 的整数".into());
    }
    Ok(())
}

pub fn config_from_settings(settings: &Value) -> LogsConfig {
    let mut v = settings.get("logs").cloned().unwrap_or_else(defaults);
    normalize(&mut v);
    serde_json::from_value(v).unwrap_or_default()
}

pub fn logs_root(home: &Path, settings: &Value) -> PathBuf {
    let cfg = config_from_settings(settings);
    if cfg.dir.trim().is_empty() {
        home.join("logs")
    } else {
        PathBuf::from(cfg.dir.trim())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogArtifact {
    pub label: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRunMeta {
    pub id: String,
    pub task_id: String,
    pub tool_id: String,
    pub tool_label: String,
    pub action: String,
    pub project_id: String,
    pub target: String,
    pub target_path: String,
    pub command: String,
    pub cwd: String,
    pub state: String,
    pub exit_code: Option<i32>,
    pub message: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub duration_ms: Option<u64>,
    pub rel_path: String,
    pub bytes: u64,
    pub lines: u64,
    pub truncated: bool,
    pub dropped_disk_lines: u64,
    pub pinned: bool,
    #[serde(default)]
    pub artifacts: Vec<LogArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerun: Option<Value>,
}

fn index_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn vhdx_events_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn vhdx_events_path(dir: &Path) -> PathBuf { dir.join(VHDX_EVENTS_FILE) }
fn vhdx_events_backup_path(dir: &Path) -> PathBuf { dir.join(VHDX_EVENTS_BACKUP) }

pub fn record_vhdx_event_in_dir(dir: &Path, mut event: Value) {
    if !event.is_object() { return; }
    let local_now = Local::now();
    let obj = event.as_object_mut().unwrap();
    if !obj.contains_key("ts") {
        obj.insert("ts".into(), json!(local_now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
    }
    if !obj.contains_key("tsMs") {
        obj.insert("tsMs".into(), json!(now_ms()));
    }
    let Ok(line) = serde_json::to_string(&event) else { return; };
    let _guard = vhdx_events_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _ = fs::create_dir_all(dir);
    let path = vhdx_events_path(dir);
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= VHDX_EVENTS_MAX_BYTES {
            let backup = vhdx_events_backup_path(dir);
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

pub fn record_vhdx_event(state: &Shared, event: Value) {
    let Ok(m) = state.model.lock() else { return; };
    let dir = logs_root(&state.home, &m.settings);
    drop(m);
    record_vhdx_event_in_dir(&dir, event);
}

pub fn query_vhdx_events_in_dir(dir: &Path, query: &HashMap<String, String>) -> Result<Value, String> {
    let limit = query.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(50).clamp(1, 500);
    let actions: HashSet<String> = query.get("action")
        .map(|s| s.split(',').map(|x| x.trim().to_owned()).filter(|x| !x.is_empty()).collect())
        .unwrap_or_default();
    let pool_filter = query.get("poolId").map(|s| s.trim()).unwrap_or("");
    let slot_filter = query.get("slot").map(|s| s.trim()).unwrap_or("");
    let base_filter = query.get("baseKey").map(|s| s.trim()).unwrap_or("");
    let errors_only = query.get("errorsOnly").is_some_and(|s| s == "true" || s == "1");
    let kw = query.get("q").map(|s| s.trim().to_lowercase()).unwrap_or_default();

    let _guard = vhdx_events_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut items: Vec<Value> = Vec::new();
    let mut total_matched: usize = 0;

    let read_file_rev = |p: &Path, items: &mut Vec<Value>, total_matched: &mut usize| {
        let Ok(raw) = fs::read_to_string(p) else { return; };
        for line in raw.lines().rev() {
            let trimmed = line.trim();
            if trimmed.is_empty() { continue; }
            let Ok(v) = serde_json::from_str::<Value>(trimmed) else { continue; };
            if !actions.is_empty() {
                let act = v["action"].as_str().unwrap_or("");
                if !actions.contains(act) { continue; }
            }
            if !pool_filter.is_empty() && v["poolId"].as_str().unwrap_or("") != pool_filter { continue; }
            if !slot_filter.is_empty() && v["slot"].as_str().unwrap_or("") != slot_filter { continue; }
            if !base_filter.is_empty() && v["baseKey"].as_str().unwrap_or("") != base_filter { continue; }
            if errors_only && v["ok"].as_bool() == Some(true) { continue; }
            if !kw.is_empty() && !trimmed.to_lowercase().contains(&kw) { continue; }
            *total_matched += 1;
            if items.len() < limit {
                items.push(v);
            }
        }
    };

    let active_path = vhdx_events_path(dir);
    read_file_rev(&active_path, &mut items, &mut total_matched);
    let backup_path = vhdx_events_backup_path(dir);
    if backup_path.exists() {
        read_file_rev(&backup_path, &mut items, &mut total_matched);
    }

    Ok(json!({
        "ok": true,
        "items": items,
        "totalMatched": total_matched,
        "limit": limit,
        "file": normalize_root(&active_path.to_string_lossy()),
    }))
}

pub fn query_vhdx_events(state: &Shared, query: &HashMap<String, String>) -> Result<Value, String> {
    let dir = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        logs_root(&state.home, &m.settings)
    };
    query_vhdx_events_in_dir(&dir, query)
}

pub fn write_oneshot_log_in_dir(
    logs_dir: &Path,
    meta: &StartMeta,
    state_str: &str,
    exit_code: Option<i32>,
    message: &str,
    duration_ms: u64,
    stdout: &str,
    stderr: &str,
) -> Result<(String, String), String> {
    let local_now = Local::now();
    let date_dir = local_now.format("%Y-%m-%d").to_string();
    let time_prefix = local_now.format("%H%M%S").to_string();
    let run_id = meta.task_id.clone();
    let short_id: String = run_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(6).collect();
    let tool_slug = sanitize_slug(&meta.tool_id, 28);
    let target_slug = sanitize_slug(&meta.target, 28);
    let file_name = format!("{time_prefix}_{tool_slug}_{target_slug}_{short_id}.log");
    let rel_path = format!("{date_dir}/{file_name}");
    let full_path = logs_dir.join(&date_dir).join(&file_name);
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建日志目录：{e}"))?;
    }
    let now_ts = now_ms();
    let started_ts = now_ts.saturating_sub(duration_ms);
    let ts_str = local_now.format("%H:%M:%S%.3f").to_string();
    let mut body = format!(
        "=== Run Info ===\nrunId:     {run_id}\ntool:      {} ({})\ntarget:    {}{}\ncommand:   {}\ncwd:       {}\nstartedAt: {}\n================\n",
        meta.tool_id,
        meta.tool_label,
        meta.target,
        if meta.target_path.is_empty() { String::new() } else { format!(" ({})", meta.target_path) },
        if meta.command.is_empty() { "(sync)" } else { &meta.command },
        if meta.cwd.is_empty() { "-" } else { &meta.cwd },
        local_now.format("%Y-%m-%d %H:%M:%S%.3f"),
    );
    let mut line_count: u64 = 0;
    for line in stdout.lines() {
        body.push_str(&format!("[{ts_str}][OUT] {}\n", collapse_cr(line)));
        line_count += 1;
    }
    for line in stderr.lines() {
        body.push_str(&format!("[{ts_str}][ERR] {}\n", collapse_cr(line)));
        line_count += 1;
    }
    body.push_str(&format!(
        "=== Finished ===\nstate:      {state_str}\nexitCode:   {}\ndurationMs: {duration_ms}\nmessage:    {message}\n================\n",
        exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".into()),
    ));
    let bytes = body.as_bytes().len() as u64;
    fs::write(&full_path, body.as_bytes()).map_err(|e| format!("写入日志文件失败：{e}"))?;

    let entry = LogRunMeta {
        id: run_id.clone(),
        task_id: meta.task_id.clone(),
        tool_id: meta.tool_id.clone(),
        tool_label: meta.tool_label.clone(),
        action: meta.action.clone(),
        project_id: meta.project_id.clone(),
        target: meta.target.clone(),
        target_path: meta.target_path.clone(),
        command: meta.command.clone(),
        cwd: meta.cwd.clone(),
        state: state_str.to_owned(),
        exit_code,
        message: message.to_owned(),
        started_at: started_ts,
        finished_at: Some(now_ts),
        duration_ms: Some(duration_ms),
        rel_path: rel_path.clone(),
        bytes,
        lines: line_count,
        truncated: false,
        dropped_disk_lines: 0,
        pinned: false,
        artifacts: Vec::new(),
        rerun: meta.rerun.clone(),
    };
    let _guard = index_lock().lock().unwrap();
    let mut items = load_index_unlocked(logs_dir);
    items.retain(|it| it.id != run_id);
    items.insert(0, entry);
    save_index_unlocked(logs_dir, &items)?;
    Ok((run_id, rel_path))
}

pub fn write_oneshot_log(
    state: &Shared,
    meta: &StartMeta,
    state_str: &str,
    exit_code: Option<i32>,
    message: &str,
    duration_ms: u64,
    stdout: &str,
    stderr: &str,
) -> Result<(String, String), String> {
    let logs_dir = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        logs_root(&state.home, &m.settings)
    };
    write_oneshot_log_in_dir(&logs_dir, meta, state_str, exit_code, message, duration_ms, stdout, stderr)
}

fn index_file(root: &Path) -> PathBuf { root.join("index.json") }

fn load_index_unlocked(root: &Path) -> Vec<LogRunMeta> {
    let path = index_file(root);
    let Ok(raw) = fs::read(&path) else { return Vec::new(); };
    serde_json::from_slice(&raw).unwrap_or_default()
}

fn save_index_unlocked(root: &Path, items: &[LogRunMeta]) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let val = serde_json::to_value(items).map_err(|e| e.to_string())?;
    atomic_json(&index_file(root), &val)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn sanitize_slug(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        if out.len() >= max_len { break; }
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
            out.push(c);
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() { "run".into() } else { trimmed.to_owned() }
}

/// 高性能行解码：快速路径零拷贝 UTF-8，失败时在 Windows 上回退 CP_ACP（GBK/CP936 等系统代码页）。
pub fn decode_line(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_owned();
    }
    #[cfg(windows)]
    {
        if let Some(decoded) = decode_windows_acp(bytes) {
            return decoded;
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(windows)]
fn decode_windows_acp(bytes: &[u8]) -> Option<String> {
    use windows::Win32::Globalization::{MultiByteToWideChar, CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
    if bytes.is_empty() { return Some(String::new()); }
    unsafe {
        let needed = MultiByteToWideChar(CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, None);
        if needed <= 0 { return None; }
        let mut wide = vec![0u16; needed as usize];
        let written = MultiByteToWideChar(CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, Some(&mut wide));
        if written <= 0 { return None; }
        wide.truncate(written as usize);
        Some(String::from_utf16_lossy(&wide))
    }
}

/// 折叠包含 `\r` 的原地进度条刷新：保留最后一个非空覆盖段，避免几万次百分比刷爆日志。
pub fn collapse_cr(raw: &str) -> &str {
    let trimmed = raw.trim_end_matches('\r');
    if !trimmed.contains('\r') {
        return trimmed;
    }
    trimmed.rsplit('\r').find(|seg| !seg.is_empty()).unwrap_or("")
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum StreamKind { Out, Err }

impl StreamKind {
    pub fn tag(self) -> &'static str {
        match self { StreamKind::Out => "OUT", StreamKind::Err => "ERR" }
    }
}

struct LineItem {
    stream: StreamKind,
    text: String,
    ts: String,
}

enum WriterMsg {
    Batch(Vec<LineItem>),
    Progress(String),
    Artifact(LogArtifact),
    Finish {
        state: String,
        exit_code: Option<i32>,
        message: String,
        command_override: Option<String>,
        cwd_override: Option<String>,
    },
}

/// 单次运行的高性能流式日志会话。
pub struct LogSession {
    pub run_id: String,
    pub rel_path: String,
    #[allow(dead_code)]
    pub full_path: PathBuf,
    tx: Option<SyncSender<WriterMsg>>,
    handle: Option<JoinHandle<LogFinishStats>>,
    dropped_disk: Arc<AtomicU64>,
    truncated: Arc<AtomicBool>,
    total_lines: Arc<AtomicU64>,
}

#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
pub struct LogFinishStats {
    pub bytes: u64,
    pub lines: u64,
    pub truncated: bool,
    pub dropped_disk_lines: u64,
    pub artifacts: Vec<LogArtifact>,
    pub tail_lines: Vec<String>,
}

pub struct StartMeta {
    pub task_id: String,
    pub tool_id: String,
    pub tool_label: String,
    pub action: String,
    pub project_id: String,
    pub target: String,
    pub target_path: String,
    pub command: String,
    pub cwd: String,
    pub rerun: Option<Value>,
}

impl LogSession {
    pub fn start(state: &Shared, meta: StartMeta) -> Result<Self, String> {
        let (logs_dir, cfg) = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            (logs_root(&state.home, &m.settings), config_from_settings(&m.settings))
        };
        let local_now = Local::now();
        let date_dir = local_now.format("%Y-%m-%d").to_string();
        let time_prefix = local_now.format("%H%M%S").to_string();
        let run_id = meta.task_id.clone();
        let short_id: String = run_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(6).collect();
        let tool_slug = sanitize_slug(&meta.tool_id, 28);
        let target_slug = sanitize_slug(&meta.target, 28);
        let file_name = format!("{time_prefix}_{tool_slug}_{target_slug}_{short_id}.log");
        let rel_path = format!("{date_dir}/{file_name}");
        let full_path = logs_dir.join(&date_dir).join(&file_name);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建日志目录：{e}"))?;
        }
        let mut file = OpenOptions::new().create(true).write(true).truncate(true).open(&full_path)
            .map_err(|e| format!("无法创建日志文件：{e}"))?;
        let started_at_ms = now_ms();
        let header = format!(
            "=== Run Info ===\nrunId:     {run_id}\ntool:      {} ({})\ntarget:    {}{}\ncommand:   {}\ncwd:       {}\nstartedAt: {}\n================\n",
            meta.tool_id,
            meta.tool_label,
            meta.target,
            if meta.target_path.is_empty() { String::new() } else { format!(" ({})", meta.target_path) },
            if meta.command.is_empty() { "(待解析)" } else { &meta.command },
            if meta.cwd.is_empty() { "-" } else { &meta.cwd },
            local_now.format("%Y-%m-%d %H:%M:%S%.3f"),
        );
        let header_bytes = header.as_bytes().len() as u64;
        file.write_all(header.as_bytes()).map_err(|e| format!("写入日志头失败：{e}"))?;
        let _ = file.flush();

        let index_entry = LogRunMeta {
            id: run_id.clone(),
            task_id: meta.task_id.clone(),
            tool_id: meta.tool_id.clone(),
            tool_label: meta.tool_label.clone(),
            action: meta.action.clone(),
            project_id: meta.project_id.clone(),
            target: meta.target.clone(),
            target_path: meta.target_path.clone(),
            command: meta.command.clone(),
            cwd: meta.cwd.clone(),
            state: "working".into(),
            exit_code: None,
            message: "正在执行".into(),
            started_at: started_at_ms,
            finished_at: None,
            duration_ms: None,
            rel_path: rel_path.clone(),
            bytes: header_bytes,
            lines: 0,
            truncated: false,
            dropped_disk_lines: 0,
            pinned: false,
            artifacts: Vec::new(),
            rerun: meta.rerun.clone(),
        };
        {
            let _guard = index_lock().lock().unwrap();
            let mut items = load_index_unlocked(&logs_dir);
            items.retain(|it| it.id != run_id);
            items.insert(0, index_entry);
            let _ = save_index_unlocked(&logs_dir, &items);
        }

        let max_file_bytes = cfg.max_file_mb.max(1) * 1024 * 1024;
        let dropped_disk = Arc::new(AtomicU64::new(0));
        let truncated = Arc::new(AtomicBool::new(false));
        let total_lines = Arc::new(AtomicU64::new(0));
        let (tx, rx) = mpsc::sync_channel::<WriterMsg>(CHANNEL_CAPACITY);

        let writer_state = state.clone();
        let writer_logs_dir = logs_dir.clone();
        let writer_run_id = run_id.clone();
        let writer_dropped = dropped_disk.clone();
        let writer_truncated = truncated.clone();
        let writer_total_lines = total_lines.clone();

        let handle = thread::spawn(move || {
            let mut writer = BufWriter::with_capacity(WRITE_BUF_BYTES, file);
            let mut written_bytes = header_bytes;
            let mut pending_flush_bytes: usize = 0;
            let mut last_flush = Instant::now();
            let mut last_emit = Instant::now();
            let mut last_task_sync = Instant::now();
            let mut ui_buf: Vec<Value> = Vec::with_capacity(UI_MAX_LINES_PER_BATCH);
            let mut ui_dropped: u64 = 0;
            let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::with_capacity(40);
            let mut artifacts: Vec<LogArtifact> = Vec::new();
            let mut latest_progress: Option<String> = None;
            let mut file_capped = false;

            let emit_ui = |ui_buf: &mut Vec<Value>, ui_dropped: &mut u64, written_bytes: u64, lines: u64, capped: bool| {
                if ui_buf.is_empty() && *ui_dropped == 0 { return; }
                let payload = json!({
                    "runId": writer_run_id,
                    "lines": std::mem::take(ui_buf),
                    "dropped": *ui_dropped,
                    "totalLines": lines,
                    "bytes": written_bytes,
                    "truncated": capped,
                });
                *ui_dropped = 0;
                writer_state.host.emit_event("tool-log-chunk", payload);
            };

            let sync_task_tail = |tail: &std::collections::VecDeque<String>, progress: &mut Option<String>| {
                if let Ok(mut m) = writer_state.model.lock() {
                    if let Some(task) = m.tasks.get_mut(&writer_run_id) {
                        if let Some(msg) = progress.take() {
                            task["message"] = json!(msg);
                        }
                        task["lines"] = json!(tail.iter().cloned().collect::<Vec<_>>());
                    }
                }
            };

            let mut finish_info: Option<(String, Option<i32>, String, Option<String>, Option<String>)> = None;

            loop {
                match rx.recv_timeout(UI_EMIT_INTERVAL) {
                    Ok(WriterMsg::Batch(batch)) => {
                        for item in batch {
                            let line_num = writer_total_lines.fetch_add(1, Ordering::Relaxed) + 1;
                            let formatted = format!("[{}][{}] {}\n", item.ts, item.stream.tag(), item.text);
                            if !file_capped {
                                let len = formatted.as_bytes().len() as u64;
                                if written_bytes + len > max_file_bytes {
                                    file_capped = true;
                                    writer_truncated.store(true, Ordering::Relaxed);
                                    let notice = format!(
                                        "\n[FiLauncher] 日志已达单文件上限（{} MB），后续输出不再写入磁盘以保障工具性能。\n",
                                        cfg.max_file_mb
                                    );
                                    let _ = writer.write_all(notice.as_bytes());
                                    written_bytes += notice.as_bytes().len() as u64;
                                    pending_flush_bytes += notice.as_bytes().len();
                                } else if writer.write_all(formatted.as_bytes()).is_ok() {
                                    written_bytes += len;
                                    pending_flush_bytes += len as usize;
                                }
                            }
                            if tail.len() >= 30 { tail.pop_front(); }
                            tail.push_back(item.text.chars().take(1000).collect());

                            if ui_buf.len() < UI_MAX_LINES_PER_BATCH {
                                ui_buf.push(json!({"s": item.stream.tag(), "t": item.ts, "m": item.text}));
                            } else {
                                // 环形保留最新行，避免洪水输出撑爆前端，同时统计略过的实时行数。
                                ui_dropped += 1;
                                let idx = (line_num as usize) % UI_MAX_LINES_PER_BATCH;
                                ui_buf[idx] = json!({"s": item.stream.tag(), "t": item.ts, "m": item.text});
                            }
                        }
                        if pending_flush_bytes >= FLUSH_THRESHOLD_BYTES || last_flush.elapsed() >= FLUSH_INTERVAL {
                            let _ = writer.flush();
                            pending_flush_bytes = 0;
                            last_flush = Instant::now();
                        }
                        if last_emit.elapsed() >= UI_EMIT_INTERVAL {
                            emit_ui(&mut ui_buf, &mut ui_dropped, written_bytes, writer_total_lines.load(Ordering::Relaxed), file_capped);
                            last_emit = Instant::now();
                        }
                        if last_task_sync.elapsed() >= Duration::from_millis(250) {
                            sync_task_tail(&tail, &mut latest_progress);
                            last_task_sync = Instant::now();
                        }
                    }
                    Ok(WriterMsg::Progress(msg)) => {
                        latest_progress = Some(msg);
                        if last_task_sync.elapsed() >= Duration::from_millis(120) {
                            sync_task_tail(&tail, &mut latest_progress);
                            last_task_sync = Instant::now();
                        }
                    }
                    Ok(WriterMsg::Artifact(art)) => {
                        if !artifacts.iter().any(|a| a.path == art.path) && artifacts.len() < 16 {
                            artifacts.push(art);
                        }
                    }
                    Ok(WriterMsg::Finish { state: fin_state, exit_code, message, command_override, cwd_override }) => {
                        finish_info = Some((fin_state, exit_code, message, command_override, cwd_override));
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if pending_flush_bytes > 0 && last_flush.elapsed() >= FLUSH_INTERVAL {
                            let _ = writer.flush();
                            pending_flush_bytes = 0;
                            last_flush = Instant::now();
                        }
                        emit_ui(&mut ui_buf, &mut ui_dropped, written_bytes, writer_total_lines.load(Ordering::Relaxed), file_capped);
                        last_emit = Instant::now();
                        if latest_progress.is_some() {
                            sync_task_tail(&tail, &mut latest_progress);
                            last_task_sync = Instant::now();
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let lines = writer_total_lines.load(Ordering::Relaxed);
            let dropped = writer_dropped.load(Ordering::Relaxed);
            emit_ui(&mut ui_buf, &mut ui_dropped, written_bytes, lines, file_capped);
            sync_task_tail(&tail, &mut latest_progress);

            let finished_at_ms = now_ms();
            let duration_ms = finished_at_ms.saturating_sub(started_at_ms);
            let (fin_state, exit_code, fin_msg, cmd_ov, cwd_ov) = finish_info.unwrap_or_else(|| {
                ("failed".into(), None, "日志写入异常中止".into(), None, None)
            });

            let footer = format!(
                "================\nfinishedAt: {}\ndurationMs: {duration_ms}\nstate:      {fin_state}\nexitCode:   {}\nlines:      {lines}\ntruncated:  {file_capped}\nmessage:    {fin_msg}\n",
                Local::now().format("%Y-%m-%d %H:%M:%S%.3f"),
                exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".into()),
            );
            let _ = writer.write_all(footer.as_bytes());
            let _ = writer.flush();
            written_bytes += footer.as_bytes().len() as u64;

            {
                let _guard = index_lock().lock().unwrap();
                let mut items = load_index_unlocked(&writer_logs_dir);
                if let Some(entry) = items.iter_mut().find(|it| it.id == writer_run_id) {
                    entry.state = fin_state.clone();
                    entry.exit_code = exit_code;
                    entry.message = fin_msg.clone();
                    entry.finished_at = Some(finished_at_ms);
                    entry.duration_ms = Some(duration_ms);
                    entry.bytes = written_bytes;
                    entry.lines = lines;
                    entry.truncated = file_capped;
                    entry.dropped_disk_lines = dropped;
                    entry.artifacts = artifacts.clone();
                    if let Some(c) = cmd_ov.filter(|s| !s.is_empty()) { entry.command = c; }
                    if let Some(c) = cwd_ov.filter(|s| !s.is_empty()) { entry.cwd = c; }
                }
                let _ = save_index_unlocked(&writer_logs_dir, &items);
            }

            if written_bytes >= LARGE_LOG_CLEANUP_TRIGGER {
                let active_ids = active_task_ids(&writer_state);
                let _ = cleanup_dir(&writer_logs_dir, &cfg, &active_ids);
            }

            LogFinishStats {
                bytes: written_bytes,
                lines,
                truncated: file_capped,
                dropped_disk_lines: dropped,
                artifacts,
                tail_lines: tail.into_iter().collect(),
            }
        });

        Ok(Self {
            run_id,
            rel_path,
            full_path,
            tx: Some(tx),
            handle: Some(handle),
            dropped_disk,
            truncated,
            total_lines,
        })
    }

    /// 创建用于 stdout / stderr 读取线程的零反压高速推送句柄。
    pub fn stream_sink(&self, stream: StreamKind) -> StreamSink {
        StreamSink {
            stream,
            tx: self.tx.clone().unwrap(),
            dropped_disk: self.dropped_disk.clone(),
            truncated: self.truncated.clone(),
            total_lines: self.total_lines.clone(),
        }
    }

    /// 写入一条由调度器产生的分节或状态说明行（如步骤切换、并发配额排队提示）。
    pub fn write_note(&self, text: &str) {
        if let Some(tx) = &self.tx {
            let ts = Local::now().format("%H:%M:%S%.3f").to_string();
            let _ = tx.try_send(WriterMsg::Batch(vec![LineItem {
                stream: StreamKind::Out,
                text: text.to_owned(),
                ts,
            }]));
        }
    }

    /// 结束日志会话，冲刷缓冲区并更新索引文件。
    pub fn finish(
        mut self,
        state: &str,
        exit_code: Option<i32>,
        message: &str,
        command_override: Option<String>,
        cwd_override: Option<String>,
    ) -> LogFinishStats {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(WriterMsg::Finish {
                state: state.to_owned(),
                exit_code,
                message: message.to_owned(),
                command_override,
                cwd_override,
            });
        }
        self.handle.take().and_then(|h| h.join().ok()).unwrap_or_default()
    }
}

pub struct StreamSink {
    stream: StreamKind,
    tx: SyncSender<WriterMsg>,
    dropped_disk: Arc<AtomicU64>,
    truncated: Arc<AtomicBool>,
    total_lines: Arc<AtomicU64>,
}

impl StreamSink {
    /// 高速消费读取器直到 EOF：按大块批量打包发送；遇到管道写满时不阻塞，确保工具本身零反压。
    /// 返回最近最多 80 行文本，供宿主在失败时做文件锁归因，无需二次回读磁盘日志。
    pub fn drain_reader<R: Read>(self, reader: R) -> Vec<String> {
        let mut br = BufReader::with_capacity(READ_BUF_BYTES, reader);
        let mut raw = Vec::with_capacity(1024);
        let mut batch: Vec<LineItem> = Vec::with_capacity(BATCH_MAX_LINES);
        let mut batch_bytes: usize = 0;
        let mut last_send = Instant::now();
        let mut cached_ts_sec: u64 = 0;
        let mut cached_ts_str = String::new();
        let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::with_capacity(80);

        let flush_batch = |tx: &SyncSender<WriterMsg>, batch: &mut Vec<LineItem>, batch_bytes: &mut usize, dropped: &AtomicU64| {
            if batch.is_empty() { return; }
            let count = batch.len() as u64;
            let payload = std::mem::replace(batch, Vec::with_capacity(BATCH_MAX_LINES));
            *batch_bytes = 0;
            match tx.try_send(WriterMsg::Batch(payload)) {
                Ok(()) => {}
                Err(TrySendError::Full(_)) => {
                    // 绝不阻塞读取线程：避免反压拖慢 svn/msbuild 等子进程！
                    dropped.fetch_add(count, Ordering::Relaxed);
                }
                Err(TrySendError::Disconnected(_)) => {}
            }
        };

        loop {
            raw.clear();
            let n = match br.read_until(b'\n', &mut raw) {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => break,
            };
            // 若已达单文件上限且队列积压，仍保持极速排空管道但降低编码开销。
            if raw.len() > MAX_LINE_BYTES {
                raw.truncate(MAX_LINE_BYTES);
            }
            if raw.ends_with(b"\n") { raw.pop(); }
            if raw.ends_with(b"\r") { raw.pop(); }

            let decoded = decode_line(&raw);
            let clean = collapse_cr(&decoded);

            // L1 控制帧快速识别：仅首字节为 '{' 时解析，普通文本零 JSON 成本。
            if clean.starts_with('{') && clean.ends_with('}') {
                if let Ok(frame) = serde_json::from_str::<Value>(clean) {
                    match frame["type"].as_str() {
                        Some("progress" | "phase") => {
                            if let Some(msg) = frame["message"].as_str() {
                                let _ = self.tx.try_send(WriterMsg::Progress(msg.to_owned()));
                            }
                        }
                        Some("artifact") => {
                            if let Some(path) = frame["path"].as_str().filter(|s| !s.is_empty()) {
                                let label = frame["label"].as_str().filter(|s| !s.is_empty()).unwrap_or("关联日志");
                                let _ = self.tx.try_send(WriterMsg::Artifact(LogArtifact {
                                    label: label.to_owned(),
                                    path: path.to_owned(),
                                }));
                            }
                            continue;
                        }
                        _ => {}
                    }
                }
            }

            // 毫秒时间戳：同毫秒/同秒复用格式化以减少百万行下的时间格式化耗时。
            let now_epoch_ms = now_ms();
            let sec = now_epoch_ms / 1000;
            if sec != cached_ts_sec {
                cached_ts_sec = sec;
                cached_ts_str = Local::now().format("%H:%M:%S").to_string();
            }
            let ts = format!("{cached_ts_str}.{:03}", now_epoch_ms % 1000);

            if self.truncated.load(Ordering::Relaxed) && self.total_lines.load(Ordering::Relaxed) > 100_000 {
                // 文件已截断且海量输出中：按 1/64 抽样给 UI，彻底释放 CPU，同时继续统计总行数。
                let count = self.total_lines.fetch_add(1, Ordering::Relaxed);
                if count & 63 != 0 {
                    continue;
                }
            }

            let text = clean.to_owned();
            if tail.len() >= 80 {
                tail.pop_front();
            }
            tail.push_back(text.chars().take(1000).collect());
            batch_bytes += text.len() + n.min(32);
            batch.push(LineItem { stream: self.stream, text, ts });

            if batch.len() >= BATCH_MAX_LINES || batch_bytes >= BATCH_MAX_BYTES || last_send.elapsed() >= Duration::from_millis(40) {
                flush_batch(&self.tx, &mut batch, &mut batch_bytes, &self.dropped_disk);
                last_send = Instant::now();
            }
        }
        flush_batch(&self.tx, &mut batch, &mut batch_bytes, &self.dropped_disk);
        tail.into_iter().collect()
    }
}

fn active_task_ids(state: &Shared) -> HashSet<String> {
    let Ok(m) = state.model.lock() else { return HashSet::new(); };
    m.tasks.iter()
        .filter(|(_, t)| matches!(t["state"].as_str(), Some("queued" | "working")))
        .map(|(id, _)| id.clone())
        .collect()
}

/// 启动后台自动清理线程：启动后延迟 10 秒扫一次，此后每 6 小时扫一次。
pub fn start_cleaner(state: &Shared) {
    let cloned = state.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(10));
        loop {
            let (dir, cfg, active) = {
                let Ok(m) = cloned.model.lock() else { break; };
                let active: HashSet<String> = m.tasks.iter()
                    .filter(|(_, t)| matches!(t["state"].as_str(), Some("queued" | "working")))
                    .map(|(id, _)| id.clone())
                    .collect();
                (logs_root(&cloned.home, &m.settings), config_from_settings(&m.settings), active)
            };
            let _ = cleanup_dir(&dir, &cfg, &active);
            thread::sleep(CLEANUP_INTERVAL);
        }
    });
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupStats {
    pub removed_count: usize,
    pub freed_bytes: u64,
    pub total_count: usize,
    pub total_bytes: u64,
    pub pinned_count: usize,
}

/// 按保留天数 + 总容量双阈值清理日志（豁免正在运行与已标星记录），同时回收孤立过期日期目录。
pub fn cleanup_dir(root: &Path, cfg: &LogsConfig, active_ids: &HashSet<String>) -> Result<CleanupStats, String> {
    let _guard = index_lock().lock().unwrap();
    if !root.exists() {
        return Ok(CleanupStats::default());
    }
    let mut items = load_index_unlocked(root);
    let now_sec = now();
    let cutoff_ms = now_sec.saturating_sub(cfg.retention_days.max(1) * 86_400) * 1000;
    let max_bytes = cfg.max_total_mb.max(20) * 1024 * 1024;
    let target_bytes = (max_bytes as f64 * 0.8) as u64;

    let mut removed_count = 0usize;
    let mut freed_bytes = 0u64;

    // 同步实际文件大小，剔除磁盘文件已丢失的非运行记录，并将残留 working 修正为 interrupted。
    let mut valid = Vec::with_capacity(items.len());
    for mut item in items.drain(..) {
        let is_active = active_ids.contains(&item.id);
        if item.state == "working" && !is_active {
            item.state = "failed".into();
            if item.message == "正在执行" {
                item.message = "上次运行因应用退出中断".into();
            }
        }
        let path = root.join(&item.rel_path);
        if let Ok(md) = fs::metadata(&path) {
            item.bytes = md.len();
            valid.push(item);
        } else if is_active {
            valid.push(item);
        } else {
            removed_count += 1;
        }
    }

    // 1. 按保留天数清理（豁免运行中与标星）
    let mut kept = Vec::with_capacity(valid.len());
    for item in valid {
        let is_active = active_ids.contains(&item.id);
        let ts = item.finished_at.unwrap_or(item.started_at);
        if !is_active && !item.pinned && ts > 0 && ts < cutoff_ms {
            let path = root.join(&item.rel_path);
            if fs::remove_file(&path).is_ok() {
                freed_bytes += item.bytes;
                removed_count += 1;
                continue;
            }
        }
        kept.push(item);
    }

    // 2. 按总容量上限清理（超限时从最老的非豁免项删除至 80% 水位）
    let mut total_bytes: u64 = kept.iter().map(|i| i.bytes).sum();
    if total_bytes > max_bytes {
        // 按 started_at 从老到新排序索引
        let mut order: Vec<usize> = (0..kept.len()).collect();
        order.sort_by_key(|&i| kept[i].started_at);
        let mut to_remove = HashSet::new();
        for idx in order {
            if total_bytes <= target_bytes { break; }
            let item = &kept[idx];
            if active_ids.contains(&item.id) || item.pinned { continue; }
            let path = root.join(&item.rel_path);
            let _ = fs::remove_file(&path);
            total_bytes = total_bytes.saturating_sub(item.bytes);
            freed_bytes += item.bytes;
            removed_count += 1;
            to_remove.insert(idx);
        }
        if !to_remove.is_empty() {
            kept = kept.into_iter().enumerate().filter(|(i, _)| !to_remove.contains(i)).map(|(_, it)| it).collect();
        }
    }

    // 3. 清理已空的 YYYY-MM-DD 子目录
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && is_date_dir_name(&entry.file_name().to_string_lossy()) {
                if fs::read_dir(&path).map(|mut it| it.next().is_none()).unwrap_or(false) {
                    let _ = fs::remove_dir(&path);
                }
            }
        }
    }

    let _ = save_index_unlocked(root, &kept);
    let final_bytes: u64 = kept.iter().map(|i| i.bytes).sum();
    let pinned_count = kept.iter().filter(|i| i.pinned).count();
    Ok(CleanupStats {
        removed_count,
        freed_bytes,
        total_count: kept.len(),
        total_bytes: final_bytes,
        pinned_count,
    })
}

fn is_date_dir_name(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(val) = u8::from_str_radix(&raw[i + 1..i + 3], 16) {
                out.push(val);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 分段读取历史日志文件（默认从尾部读 tail_bytes，或按 offset+limit 往前/往后翻页），避免一次性加载数十 MB。
pub fn read_log_slice(path: &Path, offset: Option<u64>, limit: usize, tail_bytes: Option<u64>) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| format!("无法打开日志文件：{e}"))?;
    let total_bytes = file.metadata().map_err(|e| e.to_string())?.len();
    let limit = limit.clamp(4 * 1024, 2 * 1024 * 1024) as u64;

    let (start, to_read) = if let Some(off) = offset {
        let s = off.min(total_bytes);
        (s, (total_bytes - s).min(limit))
    } else {
        let tb = tail_bytes.unwrap_or(256 * 1024).clamp(4 * 1024, 2 * 1024 * 1024);
        let s = total_bytes.saturating_sub(tb);
        (s, total_bytes - s)
    };

    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; to_read as usize];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;

    // 如果不是从文件开头读起，跳过首段可能截断的半行，保持行对齐与 UTF-8 边界完整。
    let mut actual_start = start;
    let slice: &[u8] = if start > 0 {
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            actual_start = start + (pos as u64) + 1;
            &buf[pos + 1..]
        } else {
            &buf[..]
        }
    } else {
        &buf[..]
    };

    let next_offset = start + to_read;
    let text = String::from_utf8_lossy(slice).into_owned();
    Ok(json!({
        "text": text,
        "offset": actual_start,
        "nextOffset": next_offset,
        "totalBytes": total_bytes,
        "hasMoreBefore": actual_start > 0,
        "hasMoreAfter": next_offset < total_bytes,
    }))
}

/// 用系统默认方式打开日志文件或资源管理器定位。
fn shell_open(target: &Path, select_in_dir: bool) -> Result<(), String> {
    if !target.exists() {
        return Err(format!("路径不存在：{}", target.display()));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if select_in_dir && target.is_file() {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", target.display()))
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| format!("无法打开资源管理器：{e}"))?;
        } else {
            std::process::Command::new("explorer.exe")
                .arg(target)
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| format!("无法打开目标：{e}"))?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (target, select_in_dir);
        Err("当前平台暂不支持系统打开".into())
    }
}

/// 分发所有 `/api/logs` 相关路由（支持 query string）。
pub fn route(state: &Shared, method: &str, rest: &str, body: &Value) -> Result<Value, String> {
    let (path, query_str) = rest.split_once('?').unwrap_or((rest, ""));
    let query = parse_query(query_str);
    let (dir, cfg, active) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let active: HashSet<String> = m.tasks.iter()
            .filter(|(_, t)| matches!(t["state"].as_str(), Some("queued" | "working")))
            .map(|(id, _)| id.clone())
            .collect();
        (logs_root(&state.home, &m.settings), config_from_settings(&m.settings), active)
    };

    if (path.is_empty() || path == "/") && method == "GET" {
        let _guard = index_lock().lock().unwrap();
        let all = load_index_unlocked(&dir);
        let total_bytes: u64 = all.iter().map(|i| i.bytes).sum();
        let total_count = all.len();
        let pinned_count = all.iter().filter(|i| i.pinned).count();

        let state_filter = query.get("state").map(String::as_str).unwrap_or("");
        let tool_filter = query.get("toolId").map(String::as_str).unwrap_or("");
        let pinned_only = query.get("pinned").map(String::as_str) == Some("true");
        let kw = query.get("q").map(|s| s.trim().to_lowercase()).unwrap_or_default();
        let limit = query.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(200).clamp(1, 1000);

        let mut filtered: Vec<LogRunMeta> = all.into_iter().filter(|item| {
            if !state_filter.is_empty() && item.state != state_filter { return false; }
            if !tool_filter.is_empty() && item.tool_id != tool_filter { return false; }
            if pinned_only && !item.pinned { return false; }
            if !kw.is_empty() {
                let hay = format!("{} {} {} {} {}", item.tool_id, item.tool_label, item.target, item.message, item.command).to_lowercase();
                if !hay.contains(&kw) { return false; }
            }
            true
        }).collect();
        // 运行中置顶，其余按开始时间倒序
        filtered.sort_by(|a, b| {
            let a_live = a.state == "working" || a.state == "queued";
            let b_live = b.state == "working" || b.state == "queued";
            b_live.cmp(&a_live).then_with(|| b.started_at.cmp(&a.started_at))
        });
        filtered.truncate(limit);

        return Ok(json!({
            "items": filtered,
            "stats": {
                "dir": normalize_root(&dir.to_string_lossy()),
                "totalBytes": total_bytes,
                "totalCount": total_count,
                "pinnedCount": pinned_count,
                "retentionDays": cfg.retention_days,
                "maxTotalMb": cfg.max_total_mb,
                "maxFileMb": cfg.max_file_mb,
            }
        }));
    }

    if path == "/cleanup" && method == "POST" {
        let stats = cleanup_dir(&dir, &cfg, &active)?;
        return Ok(json!(stats));
    }

    if path == "/open-dir" && method == "POST" {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        shell_open(&dir, false)?;
        return Ok(json!({"ok": true, "dir": normalize_root(&dir.to_string_lossy())}));
    }

    let trimmed = path.trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err("日志接口不存在".into());
    }
    let id = parts[0];

    if parts.len() == 1 && method == "GET" {
        let _guard = index_lock().lock().unwrap();
        let all = load_index_unlocked(&dir);
        let item = all.into_iter().find(|i| i.id == id).ok_or("日志记录不存在")?;
        return Ok(json!(item));
    }

    if parts.len() == 1 && method == "DELETE" {
        if active.contains(id) {
            return Err("运行中的日志不能删除".into());
        }
        let _guard = index_lock().lock().unwrap();
        let mut all = load_index_unlocked(&dir);
        let pos = all.iter().position(|i| i.id == id).ok_or("日志记录不存在")?;
        if all[pos].pinned {
            return Err("已标星固定的日志不能直接删除，请先取消星标".into());
        }
        let removed = all.remove(pos);
        let _ = fs::remove_file(dir.join(&removed.rel_path));
        save_index_unlocked(&dir, &all)?;
        return Ok(json!({"ok": true, "id": id}));
    }

    if parts.len() == 2 && parts[1] == "content" && method == "GET" {
        let rel_path = {
            let _guard = index_lock().lock().unwrap();
            let all = load_index_unlocked(&dir);
            all.into_iter().find(|i| i.id == id).map(|i| i.rel_path).ok_or("日志记录不存在")?
        };
        let offset = query.get("offset").and_then(|s| s.parse::<u64>().ok());
        let limit = query.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(256 * 1024);
        let tail_bytes = query.get("tailBytes").and_then(|s| s.parse::<u64>().ok());
        return read_log_slice(&dir.join(rel_path), offset, limit, tail_bytes);
    }

    if parts.len() == 2 && parts[1] == "pin" && method == "POST" {
        let pinned = body["pinned"].as_bool().ok_or("缺少 pinned 布尔值")?;
        let _guard = index_lock().lock().unwrap();
        let mut all = load_index_unlocked(&dir);
        let item = all.iter_mut().find(|i| i.id == id).ok_or("日志记录不存在")?;
        item.pinned = pinned;
        let snapshot = item.clone();
        save_index_unlocked(&dir, &all)?;
        return Ok(json!(snapshot));
    }

    if parts.len() == 2 && parts[1] == "open" && method == "POST" {
        let mode = body["mode"].as_str().unwrap_or("file");
        let artifact_path = body["artifactPath"].as_str().unwrap_or("").trim();
        let entry = {
            let _guard = index_lock().lock().unwrap();
            let all = load_index_unlocked(&dir);
            all.into_iter().find(|i| i.id == id).ok_or("日志记录不存在")?
        };
        if !artifact_path.is_empty() {
            if !entry.artifacts.iter().any(|a| a.path == artifact_path) {
                return Err("只能打开该次运行声明的关联日志文件".into());
            }
            shell_open(Path::new(artifact_path), mode == "dir")?;
            return Ok(json!({"ok": true}));
        }
        let target = dir.join(&entry.rel_path);
        shell_open(&target, mode == "dir")?;
        return Ok(json!({"ok": true}));
    }

    Err("日志接口或方法不存在".into())
}

/// Windows Job Object：绑定子进程后，一旦句柄关闭（含进程异常退出）自动清掉整棵进程树。
#[cfg(windows)]
pub struct ProcessJob {
    handle: windows::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl ProcessJob {
    pub fn attach(pid: u32) -> Option<Self> {
        use std::ffi::c_void;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
        unsafe {
            let job = CreateJobObjectW(None, None).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set_ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION) as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ).is_ok();
            if !set_ok {
                let _ = CloseHandle(job);
                return None;
            }
            let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid).ok();
            let Some(proc) = proc else {
                let _ = CloseHandle(job);
                return None;
            };
            let assigned = AssignProcessToJobObject(job, proc).is_ok();
            let _ = CloseHandle(proc);
            if !assigned {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

#[cfg(unix)]
pub struct ProcessJob {
    pgid: libc::pid_t,
}

#[cfg(unix)]
impl ProcessJob {
    pub fn attach(pid: u32) -> Option<Self> {
        let pgid = i32::try_from(pid).ok()?;
        if pgid <= 1 || pid == std::process::id() {
            return None;
        }
        Some(Self { pgid })
    }
}

#[cfg(unix)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        if self.pgid > 1 {
            unsafe {
                let _ = libc::kill(-self.pgid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(not(any(windows, unix)))]
pub struct ProcessJob;

#[cfg(not(any(windows, unix)))]
impl ProcessJob {
    pub fn attach(_pid: u32) -> Option<Self> { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapse_cr_keeps_final_progress_frame() {
        assert_eq!(collapse_cr("plain line"), "plain line");
        assert_eq!(collapse_cr("10%\r25%\r100%\r"), "100%");
        assert_eq!(collapse_cr("a\rb\rc"), "c");
    }

    #[test]
    fn validate_logs_config_checks_bounds_and_absolute_dir() {
        let mut cfg = defaults();
        normalize(&mut cfg);
        assert!(validate(&cfg).is_ok());

        let mut bad_dir = cfg.clone();
        bad_dir["dir"] = json!("relative/logs");
        assert!(validate(&bad_dir).is_err());

        let mut bad_days = cfg.clone();
        bad_days["retentionDays"] = json!(0);
        assert!(validate(&bad_days).is_err());

        let mut bad_total = cfg.clone();
        bad_total["maxTotalMb"] = json!(5);
        assert!(validate(&bad_total).is_err());

        let mut bad_file = cfg.clone();
        bad_file["maxFileMb"] = json!(0);
        assert!(validate(&bad_file).is_err());
    }

    #[test]
    fn cleanup_respects_retention_quota_pinned_and_active() {
        let tmp = std::env::temp_dir().join(format!("fi-logs-test-{}", uuid::Uuid::new_v4().simple()));
        let d_old = tmp.join("2020-01-01");
        let d_now = tmp.join("2026-12-13");
        fs::create_dir_all(&d_old).unwrap();
        fs::create_dir_all(&d_now).unwrap();

        let mk = |id: &str, rel: &str, started_ms: u64, size: usize, pinned: bool| -> LogRunMeta {
            let full = tmp.join(rel);
            fs::write(&full, vec![b'x'; size]).unwrap();
            LogRunMeta {
                id: id.into(), task_id: id.into(), tool_id: "svn-tool".into(), tool_label: "SVN".into(),
                action: "run-app".into(), project_id: "".into(), target: "t".into(), target_path: "".into(),
                command: "cmd".into(), cwd: "".into(), state: "succeeded".into(), exit_code: Some(0),
                message: "ok".into(), started_at: started_ms, finished_at: Some(started_ms), duration_ms: Some(10),
                rel_path: rel.into(), bytes: size as u64, lines: 1, truncated: false, dropped_disk_lines: 0,
                pinned, artifacts: vec![], rerun: None,
            }
        };

        let now_ms_val = now() * 1000;
        let old_ms = now().saturating_sub(30 * 86_400) * 1000;
        let items = vec![
            mk("old-normal", "2020-01-01/old.log", old_ms, 1024, false),
            mk("old-pinned", "2020-01-01/pinned.log", old_ms, 1024, true),
            mk("recent-active", "2026-12-13/active.log", now_ms_val, 1024, false),
            mk("recent-done", "2026-12-13/done.log", now_ms_val - 1000, 1024, false),
        ];
        save_index_unlocked(&tmp, &items).unwrap();

        let mut active = HashSet::new();
        active.insert("recent-active".into());
        let cfg = LogsConfig { dir: String::new(), retention_days: 14, max_total_mb: 500, max_file_mb: 50 };
        let stats = cleanup_dir(&tmp, &cfg, &active).unwrap();
        assert_eq!(stats.removed_count, 1);
        assert!(!tmp.join("2020-01-01/old.log").exists());
        assert!(tmp.join("2020-01-01/pinned.log").exists());
        assert!(tmp.join("2026-12-13/active.log").exists());
        assert!(tmp.join("2026-12-13/done.log").exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_log_slice_supports_tail_and_offset_paging() {
        let tmp = std::env::temp_dir().join(format!("fi-logs-slice-{}.log", uuid::Uuid::new_v4().simple()));
        let mut content = String::new();
        for i in 0..500 {
            content.push_str(&format!("[12:00:00.000][OUT] line {i:04}\n"));
        }
        fs::write(&tmp, &content).unwrap();

        let tail = read_log_slice(&tmp, None, 4096, Some(4096)).unwrap();
        assert!(tail["hasMoreBefore"].as_bool().unwrap());
        assert!(!tail["hasMoreAfter"].as_bool().unwrap());
        assert!(tail["text"].as_str().unwrap().contains("line 0499"));

        let head = read_log_slice(&tmp, Some(0), 4096, None).unwrap();
        assert!(!head["hasMoreBefore"].as_bool().unwrap());
        assert!(head["hasMoreAfter"].as_bool().unwrap());
        assert!(head["text"].as_str().unwrap().starts_with("[12:00:00.000][OUT] line 0000"));
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn vhdx_events_record_query_filter_and_rotate() {
        let tmp = std::env::temp_dir().join(format!("fi-vhdx-ev-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();

        record_vhdx_event_in_dir(&tmp, json!({
            "source": "api",
            "action": "vhdx-slot-reset",
            "poolId": "pool-a",
            "slot": "s05",
            "baseKey": "b01",
            "sizeBeforeGB": 12.3,
            "sizeAfterGB": 0.05,
            "durationMs": 4200,
            "ok": true,
            "summary": "reset ok",
        }));
        record_vhdx_event_in_dir(&tmp, json!({
            "source": "startup",
            "action": "vhdx-reconcile-mounts",
            "poolId": "",
            "slot": "",
            "baseKey": "",
            "ok": false,
            "summary": "mount missing",
            "error": "VHDX missing",
        }));

        let all = query_vhdx_events_in_dir(&tmp, &HashMap::new()).unwrap();
        assert_eq!(all["totalMatched"].as_u64(), Some(2));
        assert_eq!(all["items"][0]["action"].as_str(), Some("vhdx-reconcile-mounts"));

        let mut f_err = HashMap::new();
        f_err.insert("errorsOnly".into(), "true".into());
        let errs = query_vhdx_events_in_dir(&tmp, &f_err).unwrap();
        assert_eq!(errs["totalMatched"].as_u64(), Some(1));
        assert_eq!(errs["items"][0]["ok"].as_bool(), Some(false));

        let mut f_slot = HashMap::new();
        f_slot.insert("slot".into(), "s05".into());
        f_slot.insert("action".into(), "vhdx-slot-reset,other".into());
        let by_slot = query_vhdx_events_in_dir(&tmp, &f_slot).unwrap();
        assert_eq!(by_slot["totalMatched"].as_u64(), Some(1));
        assert_eq!(by_slot["items"][0]["sizeBeforeGB"].as_f64(), Some(12.3));

        // 模拟达到轮转阈值后再次写入
        let active = vhdx_events_path(&tmp);
        let pad = "x".repeat(VHDX_EVENTS_MAX_BYTES as usize + 16);
        fs::write(&active, format!("{{\"action\":\"pad\",\"ok\":true,\"summary\":\"{pad}\"}}\n")).unwrap();
        record_vhdx_event_in_dir(&tmp, json!({
            "source": "api",
            "action": "vhdx-slot-audit",
            "slot": "s05",
            "ok": true,
            "summary": "after rotate",
        }));
        assert!(vhdx_events_backup_path(&tmp).exists());
        let mut f_audit = HashMap::new();
        f_audit.insert("action".into(), "vhdx-slot-audit".into());
        let after = query_vhdx_events_in_dir(&tmp, &f_audit).unwrap();
        assert_eq!(after["totalMatched"].as_u64(), Some(1));
        assert_eq!(after["items"][0]["summary"].as_str(), Some("after rotate"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn write_oneshot_log_writes_file_and_index() {
        let tmp = std::env::temp_dir().join(format!("fi-oneshot-{}", uuid::Uuid::new_v4().simple()));
        let meta = StartMeta {
            task_id: "sync-test01".into(),
            tool_id: "vhdx-slot-reset".into(),
            tool_label: "vhdx-slot-reset".into(),
            action: "vhdx-slot-reset".into(),
            project_id: "vhdx:pool-a".into(),
            target: "s05".into(),
            target_path: "D:/pool".into(),
            command: "toolset.py launcher-action (vhdx-slot-reset)".into(),
            cwd: "D:/toolset".into(),
            rerun: None,
        };
        let (run_id, rel_path) = write_oneshot_log_in_dir(
            &tmp, &meta, "failed", Some(1), "boom", 321, "out line", "err line",
        ).unwrap();
        assert_eq!(run_id, "sync-test01");
        let content = fs::read_to_string(tmp.join(&rel_path)).unwrap();
        assert!(content.contains("[OUT] out line"));
        assert!(content.contains("[ERR] err line"));
        assert!(content.contains("message:    boom"));
        let index = load_index_unlocked(&tmp);
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].id, "sync-test01");
        assert_eq!(index[0].state, "failed");
        let _ = fs::remove_dir_all(&tmp);
    }
}
