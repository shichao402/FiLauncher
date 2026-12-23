//! 全局并发配额信号量：按命名 key 限制同类型重任务的跨工程并发数，超额自动 FIFO 排队并支持随时取消。
//!
//! 与 `mutex`（同工程防踩踏，冲突直接拦截）正交：
//! - `mutex` 解决「同一工程不能同时跑两个写操作」；
//! - `concurrency` 解决「不同工程可以并行，但全机同类资源消耗（如 Unity 预热、SVN 同步、编译）总并发封顶，超额排队等待」。

use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

/// 工具引用了未在集中配额表 `settings.concurrency` 中登记的 key 时使用的保守默认上限。
pub const DEFAULT_LIMIT: usize = 1;
/// 单个 key 允许配置的最大并发上限。
pub const MAX_LIMIT: usize = 64;
/// 全局同时处于 `working` 状态的重任务软上限（超额自动排队，不再直接拒绝入队）。
pub const GLOBAL_MAX_WORKING: usize = 16;

/// 并发 key 名归一化：支持单个字符串或字符串数组，按逗号/空白切分、去空去重并保持首次出现顺序。
pub fn normalize_keys(value: &Value) -> Vec<String> {
    let parts: Vec<String> = match value {
        Value::String(s) => s
            .split(|c: char| c == ',' || c == '，' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        Value::Array(a) => a
            .iter()
            .filter_map(Value::as_str)
            .flat_map(|s| s.split(|c: char| c == ',' || c == '，' || c.is_whitespace()))
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => vec![],
    };
    let mut out = Vec::new();
    for key in parts {
        if !out.contains(&key) {
            out.push(key);
        }
    }
    out
}

/// 并发 key 命名规则：1–64 字符，仅允许 ASCII 字母、数字、`-`、`_`、`.`。
pub fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// 校验集中配额表 `settings.concurrency`（`Record<string, number>`）。
pub fn validate_map(value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Ok(());
    }
    let Some(map) = value.as_object() else {
        return Err("并发配额表 concurrency 必须是键值对象".into());
    };
    if map.len() > 64 {
        return Err("并发配额表最多配置 64 个 key".into());
    }
    for (k, v) in map {
        if !valid_key(k) {
            return Err(format!(
                "并发配额 key「{k}」不合法（1–64 字符，仅允许字母、数字、-、_、.）"
            ));
        }
        let Some(limit) = v.as_u64() else {
            return Err(format!("并发配额「{k}」的上限须为 1–{MAX_LIMIT} 的正整数"));
        };
        if !(1..=MAX_LIMIT as u64).contains(&limit) {
            return Err(format!("并发配额「{k}」的上限须为 1–{MAX_LIMIT} 的正整数"));
        }
    }
    Ok(())
}

/// 校验单个工具的 `concurrency` 字段（字符串或字符串数组，且切分后每个 key 合法）。
pub fn validate_app_keys(label: &str, value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Ok(());
    }
    let ok = value.as_str().is_some()
        || value
            .as_array()
            .is_some_and(|a| a.iter().all(|v| v.as_str().is_some()));
    if !ok {
        return Err(format!("「{label}」的并发配额 key 须为字符串或字符串数组"));
    }
    let keys = normalize_keys(value);
    if keys.len() > 16 {
        return Err(format!("「{label}」最多引用 16 个并发配额 key"));
    }
    for k in &keys {
        if !valid_key(k) {
            return Err(format!(
                "「{label}」的并发配额 key「{k}」不合法（仅允许字母、数字、-、_、.）"
            ));
        }
    }
    Ok(())
}

/// 从 `settings.concurrency` 提取配额表。
pub fn limits_from_settings(settings: &Value) -> BTreeMap<String, usize> {
    let mut out = BTreeMap::new();
    let Some(map) = settings["concurrency"].as_object() else {
        return out;
    };
    for (k, v) in map {
        if let Some(n) = v.as_u64().filter(|n| *n >= 1 && *n <= MAX_LIMIT as u64) {
            out.insert(k.clone(), n as usize);
        }
    }
    out
}

/// 查找某个工具 ID 在 `settings.apps` 上声明的并发配额 key 列表。
pub fn keys_for_app_id(settings: &Value, app_id: &str) -> Vec<String> {
    settings["apps"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["id"].as_str() == Some(app_id))
        .map(|a| normalize_keys(&a["concurrency"]))
        .unwrap_or_default()
}

struct Waiter {
    seq: u64,
    task_id: String,
    keys: Vec<String>,
}

struct GateState {
    active: BTreeMap<String, Vec<String>>,
    waiters: VecDeque<Waiter>,
    working_total: usize,
    next_seq: u64,
    max_working: usize,
}

struct GateInner {
    state: Mutex<GateState>,
    cv: Condvar,
}

/// 全局并发信号量门控，跨线程安全共享。
#[derive(Clone)]
pub struct ConcurrencyGate {
    inner: Arc<GateInner>,
}

impl Default for ConcurrencyGate {
    fn default() -> Self {
        Self::new(GLOBAL_MAX_WORKING)
    }
}

/// RAII 并发配额凭证；Drop 时自动归还所有已占用的 key 与全局槽位，并唤醒排队任务。
pub struct PermitGuard {
    inner: Arc<GateInner>,
    task_id: String,
    keys: Vec<String>,
}

impl Drop for PermitGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.inner.state.lock() {
            g.working_total = g.working_total.saturating_sub(1);
            for k in &self.keys {
                if let Some(holders) = g.active.get_mut(k) {
                    if let Some(pos) = holders.iter().position(|id| id == &self.task_id) {
                        holders.remove(pos);
                    }
                    if holders.is_empty() {
                        g.active.remove(k);
                    }
                }
            }
            self.inner.cv.notify_all();
        }
    }
}

impl ConcurrencyGate {
    pub fn new(max_working: usize) -> Self {
        Self {
            inner: Arc::new(GateInner {
                state: Mutex::new(GateState {
                    active: BTreeMap::new(),
                    waiters: VecDeque::new(),
                    working_total: 0,
                    next_seq: 1,
                    max_working: max_working.max(1),
                }),
                cv: Condvar::new(),
            }),
        }
    }

    /// 设置里的配额上限发生变更时调用，立即唤醒排队中的任务重新评估是否可放行。
    pub fn notify_limits_changed(&self) {
        if let Ok(_g) = self.inner.state.lock() {
            self.inner.cv.notify_all();
        }
    }

    /// 原子申请本任务所需的全部并发配额 key（以及 1 个全局 working 槽位）。
    ///
    /// - 任一 key 满额或前方已有同 key 排队者时保持等待，通过 `on_wait` 上报可读的排队原因；
    /// - 排队期间若 `is_canceled()` 返回 true，立刻退队并返回 `Err("已取消")`；
    /// - 拿到全部配额后返回 `PermitGuard`，释放时自动唤醒下一批排队者。
    pub fn acquire<L, W, C>(
        &self,
        task_id: &str,
        raw_keys: &[String],
        get_limits: L,
        mut on_wait: W,
        is_canceled: C,
    ) -> Result<PermitGuard, String>
    where
        L: Fn() -> BTreeMap<String, usize>,
        W: FnMut(&str),
        C: Fn() -> bool,
    {
        // 去重排序，确保多 key 判定与展示顺序稳定。
        let mut keys: Vec<String> = Vec::new();
        for k in raw_keys {
            let trimmed = k.trim();
            if !trimmed.is_empty() && !keys.iter().any(|x| x == trimmed) {
                keys.push(trimmed.to_owned());
            }
        }
        keys.sort();

        let seq = {
            let mut g = self.inner.state.lock().map_err(|_| "并发调度锁异常")?;
            let seq = g.next_seq;
            g.next_seq += 1;
            g.waiters.push_back(Waiter {
                seq,
                task_id: task_id.to_owned(),
                keys: keys.clone(),
            });
            seq
        };

        let mut last_reason = String::new();
        loop {
            if is_canceled() {
                if let Ok(mut g) = self.inner.state.lock() {
                    g.waiters.retain(|w| w.seq != seq);
                    self.inner.cv.notify_all();
                }
                return Err("已取消".into());
            }

            // 在不持有 gate 锁的情况下读取最新配额表，避免与 state.model 锁交叉死锁。
            let limits = get_limits();

            let wait_reason = {
                let mut g = self.inner.state.lock().map_err(|_| "并发调度锁异常")?;
                let mut blocked_keys: Vec<String> = Vec::new();
                for k in &keys {
                    let limit = limits.get(k).copied().unwrap_or(DEFAULT_LIMIT).max(1);
                    let used = g.active.get(k).map_or(0, Vec::len);
                    let ahead_same_key = g
                        .waiters
                        .iter()
                        .take_while(|w| w.seq != seq)
                        .any(|w| w.keys.iter().any(|wk| wk == k));
                    if used >= limit || ahead_same_key {
                        blocked_keys.push(format!("{k} ({used}/{limit})"));
                    }
                }
                let global_full = g.working_total >= g.max_working;
                // 若不带 key 的任务被全局上限挡住，也按 FIFO 让先到的先走。
                let ahead_global = global_full
                    || (keys.is_empty()
                        && g.working_total + 1 > g.max_working);

                if blocked_keys.is_empty() && !ahead_global {
                    g.waiters.retain(|w| w.seq != seq);
                    g.working_total += 1;
                    for k in &keys {
                        g.active
                            .entry(k.clone())
                            .or_default()
                            .push(task_id.to_owned());
                    }
                    return Ok(PermitGuard {
                        inner: self.inner.clone(),
                        task_id: task_id.to_owned(),
                        keys,
                    });
                }

                if !blocked_keys.is_empty() {
                    format!("排队中：等待 {}", blocked_keys.join("、"))
                } else {
                    format!("排队中：等待空闲执行槽位 ({}/{})", g.working_total, g.max_working)
                }
            };

            if wait_reason != last_reason {
                on_wait(&wait_reason);
                last_reason = wait_reason;
            }

            let g = self.inner.state.lock().map_err(|_| "并发调度锁异常")?;
            let _ = self
                .inner
                .cv
                .wait_timeout(g, Duration::from_millis(150))
                .map_err(|_| "并发调度等待异常")?;
        }
    }

    /// 输出实时并发配额占用视图，供 `GET /api/concurrency` 与界面观测。
    pub fn view(&self, settings: &Value) -> Value {
        let limits = limits_from_settings(settings);
        let g = match self.inner.state.lock() {
            Ok(g) => g,
            Err(_) => {
                return json!({
                    "limits": limits,
                    "keys": [],
                    "workingTotal": 0,
                    "maxWorking": GLOBAL_MAX_WORKING,
                    "waitingTotal": 0,
                });
            }
        };
        let mut all_keys: Vec<String> = limits.keys().cloned().collect();
        for k in g.active.keys() {
            if !all_keys.contains(k) {
                all_keys.push(k.clone());
            }
        }
        for w in &g.waiters {
            for k in &w.keys {
                if !all_keys.contains(k) {
                    all_keys.push(k.clone());
                }
            }
        }
        // 也把工具已引用但尚未在配额表配置的 key 纳入视图，方便界面一眼发现。
        if let Some(apps) = settings["apps"].as_array() {
            for app in apps {
                for k in normalize_keys(&app["concurrency"]) {
                    if !all_keys.contains(&k) {
                        all_keys.push(k);
                    }
                }
            }
        }
        all_keys.sort();

        let keys_view: Vec<Value> = all_keys
            .into_iter()
            .map(|k| {
                let configured = limits.contains_key(&k);
                let limit = limits.get(&k).copied().unwrap_or(DEFAULT_LIMIT);
                let active_tasks = g.active.get(&k).cloned().unwrap_or_default();
                let waiting_tasks: Vec<String> = g
                    .waiters
                    .iter()
                    .filter(|w| w.keys.iter().any(|wk| wk == &k))
                    .map(|w| w.task_id.clone())
                    .collect();
                json!({
                    "key": k,
                    "limit": limit,
                    "configured": configured,
                    "active": active_tasks.len(),
                    "waiting": waiting_tasks.len(),
                    "activeTasks": active_tasks,
                    "waitingTasks": waiting_tasks,
                })
            })
            .collect();

        json!({
            "limits": limits,
            "keys": keys_view,
            "workingTotal": g.working_total,
            "maxWorking": g.max_working,
            "waitingTotal": g.waiters.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::thread;

    #[test]
    fn normalize_and_validate_keys_and_map() {
        assert_eq!(normalize_keys(&json!("unity-warmup, svn-io  build")), vec!["unity-warmup", "svn-io", "build"]);
        assert_eq!(normalize_keys(&json!(["a,b", " a ", "c.1"])), vec!["a", "b", "c.1"]);
        assert!(validate_map(&json!({"unity-warmup": 3, "svn-io": 2})).is_ok());
        assert!(validate_map(&json!({"unity-warmup": 0})).is_err());
        assert!(validate_map(&json!({"unity-warmup": 65})).is_err());
        assert!(validate_map(&json!({"bad key": 2})).is_err());
        assert!(validate_app_keys("工具", &json!(["svn-io", "unity-warmup"])).is_ok());
        assert!(validate_app_keys("工具", &json!("bad/key")).is_err());
    }

    #[test]
    fn enforces_per_key_concurrency_limit_and_queues_overflow() {
        let gate = ConcurrencyGate::new(16);
        let limits = Arc::new(Mutex::new(BTreeMap::from([("unity-warmup".to_owned(), 3usize)])));
        let active_now = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let waited = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for i in 0..5 {
            let gate = gate.clone();
            let limits = limits.clone();
            let active_now = active_now.clone();
            let peak = peak.clone();
            let waited = waited.clone();
            handles.push(thread::spawn(move || {
                let _permit = gate
                    .acquire(
                        &format!("t{i}"),
                        &["unity-warmup".to_owned()],
                        || limits.lock().unwrap().clone(),
                        |msg| {
                            assert!(msg.contains("unity-warmup"), "unexpected wait msg: {msg}");
                            waited.fetch_add(1, Ordering::SeqCst);
                        },
                        || false,
                    )
                    .unwrap();
                let cur = active_now.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(cur, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(80));
                active_now.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 3, "峰值并发不应超过 3");
        assert!(waited.load(Ordering::SeqCst) >= 2, "至少有 2 个任务触发排队");
        let view = gate.view(&json!({"concurrency": {"unity-warmup": 3}}));
        assert_eq!(view["workingTotal"], 0);
        assert_eq!(view["waitingTotal"], 0);
    }

    #[test]
    fn cancel_while_queued_exits_promptly_without_leaking_permits() {
        let gate = ConcurrencyGate::new(16);
        let limits = BTreeMap::from([("svn-io".to_owned(), 1usize)]);
        let p1 = gate
            .acquire("t1", &["svn-io".into()], || limits.clone(), |_| {}, || false)
            .unwrap();

        let canceled = Arc::new(AtomicBool::new(false));
        let c_flag = canceled.clone();
        let g2 = gate.clone();
        let l2 = limits.clone();
        let h = thread::spawn(move || {
            g2.acquire("t2", &["svn-io".into()], || l2.clone(), |_| {}, || c_flag.load(Ordering::SeqCst))
        });

        thread::sleep(Duration::from_millis(40));
        canceled.store(true, Ordering::SeqCst);
        let res = h.join().unwrap();
        assert_eq!(res.err().as_deref(), Some("已取消"));

        drop(p1);
        let p3 = gate
            .acquire("t3", &["svn-io".into()], || limits.clone(), |_| {}, || false)
            .unwrap();
        drop(p3);
    }

    #[test]
    fn raising_limit_wakes_queued_waiters_immediately() {
        let gate = ConcurrencyGate::new(16);
        let limits = Arc::new(Mutex::new(BTreeMap::from([("build".to_owned(), 1usize)])));
        let l1 = limits.clone();
        let p1 = gate
            .acquire("t1", &["build".into()], || l1.lock().unwrap().clone(), |_| {}, || false)
            .unwrap();

        let acquired = Arc::new(AtomicBool::new(false));
        let a2 = acquired.clone();
        let g2 = gate.clone();
        let l2 = limits.clone();
        let h = thread::spawn(move || {
            let _p2 = g2
                .acquire("t2", &["build".into()], || l2.lock().unwrap().clone(), |_| {}, || false)
                .unwrap();
            a2.store(true, Ordering::SeqCst);
        });

        thread::sleep(Duration::from_millis(40));
        assert!(!acquired.load(Ordering::SeqCst), "上限为 1 时第二个任务应排队");

        limits.lock().unwrap().insert("build".into(), 2);
        gate.notify_limits_changed();
        h.join().unwrap();
        assert!(acquired.load(Ordering::SeqCst), "上限提高到 2 后排队任务应立即放行");
        drop(p1);
    }

    #[test]
    fn multi_key_atomic_acquire_prevents_deadlock() {
        let gate = ConcurrencyGate::new(16);
        let limits = BTreeMap::from([("a".to_owned(), 1usize), ("b".to_owned(), 1usize)]);
        let mut handles = Vec::new();
        for i in 0..4 {
            let g = gate.clone();
            let l = limits.clone();
            let keys = if i % 2 == 0 {
                vec!["a".into(), "b".into()]
            } else {
                vec!["b".into(), "a".into()]
            };
            handles.push(thread::spawn(move || {
                let _p = g
                    .acquire(&format!("m{i}"), &keys, || l.clone(), |_| {}, || false)
                    .unwrap();
                thread::sleep(Duration::from_millis(20));
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
    }
}
