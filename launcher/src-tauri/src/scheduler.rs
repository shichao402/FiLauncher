//! 通用定时任务触发器：按设定时间触发指定的工具或工具链（`toolId` + 可选固定 `paramValues`），
//! 自身不再维护第二套步骤编排模型；旧配置中的内联 `steps` 由 `normalize_legacy` 自动迁移抽出为 `kind: "chain"` 工具链。
use crate::domain::{atomic_json, Model, Shared};
use chrono::{DateTime, Local, NaiveDate, NaiveTime, TimeZone};
use serde_json::{json, Value};
use std::{thread, time::Duration};

const STARTUP_DELAY: Duration = Duration::from_secs(120);
const POLL_INTERVAL: Duration = Duration::from_secs(30);
const RUNNER_TOOL: &str = "schedule-run";

pub fn defaults() -> Value { json!([]) }

pub fn step_id(item: &Value) -> Result<&str, String> { crate::chains::step_id(item) }

fn set_for_pool(sets: Option<&Vec<Value>>, pool_id: &str) -> String {
    if pool_id.is_empty() { return String::new(); }
    sets.into_iter().flatten()
        .find(|s| s["pools"].as_array().is_some_and(|a| a.iter().any(|v| v.as_str() == Some(pool_id))))
        .and_then(|s| s["id"].as_str())
        .unwrap_or("")
        .to_owned()
}

fn is_bare_single_step(step: &Value) -> Option<String> {
    if let Some(s) = step.as_str() {
        return (!s.is_empty()).then(|| s.to_owned());
    }
    let obj = step.as_object()?;
    let id = obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let has_params = obj.get("params").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    let has_use = obj.get("use").and_then(Value::as_object).is_some_and(|m| !m.is_empty());
    let has_lit = obj.get("literal").and_then(Value::as_object).is_some_and(|m| !m.is_empty());
    let has_ign = obj.get("ignore").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    let has_lp = obj.get("lockPolicy").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    if !has_params && !has_use && !has_lit && !has_ign && !has_lp {
        Some(id.to_owned())
    } else {
        None
    }
}

fn allocate_chain_id(existing_ids: &[String], sched_id: &str) -> String {
    let raw = format!("sched-{sched_id}");
    let sanitized: String = raw.chars()
        .map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' { c } else { '-' })
        .take(58)
        .collect();
    let base = if sanitized.is_empty() { "sched-chain".to_owned() } else { sanitized };
    if !existing_ids.iter().any(|x| x == &base) {
        return base;
    }
    for n in 2..=999 {
        let candidate = format!("{base}-{n}");
        if !existing_ids.iter().any(|x| x == &candidate) {
            return candidate;
        }
    }
    format!("sched-{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
}

/// 平滑迁移旧版设置：
/// 1. `settings.maintenance` / `pools[].steps` / `schedules[].poolId` → 基于 `setId` 的 `schedules`；
/// 2. 存量 `schedules[].steps` → 单步裸引用直填 `toolId`，其余自动抽出生成 `kind: "chain"` 工具链并回填 `toolId`。
pub fn normalize_legacy(value: &mut Value) {
    let Some(obj) = value.as_object_mut() else { return };
    let sets_snapshot = obj.get("sets").and_then(|s| s.as_array()).cloned();
    if !obj.contains_key("schedules") {
        let legacy_enabled = obj.get("maintenance").and_then(|m| m["enabled"].as_bool()).unwrap_or(false);
        let legacy_time = obj.get("maintenance").and_then(|m| m["time"].as_str())
            .filter(|t| parse_time(t).is_some()).unwrap_or("03:00").to_owned();
        let app_ids: Vec<String> = obj.get("apps").and_then(|a| a.as_array()).into_iter().flatten()
            .filter_map(|a| a["id"].as_str().map(str::to_owned)).collect();
        let mut migrated = Vec::new();
        if let Some(pools) = obj.get("pools").and_then(|p| p.as_array()) {
            for pool in pools {
                let Some(steps) = pool.get("steps").and_then(|s| s.as_array()) else { continue };
                let kept: Vec<Value> = steps.iter().filter(|s| {
                    step_id(s).ok().is_some_and(|id| app_ids.iter().any(|a| a == id))
                }).cloned().collect();
                if kept.is_empty() { continue; }
                let pool_id = pool["id"].as_str().unwrap_or("pool");
                let label = pool["label"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(pool_id);
                migrated.push(json!({
                    "id": format!("pool-{pool_id}"),
                    "label": format!("{label} 定时任务"),
                    "enabled": legacy_enabled,
                    "time": legacy_time,
                    "setId": set_for_pool(sets_snapshot.as_ref(), pool_id),
                    "steps": kept,
                }));
            }
        }
        obj.insert("schedules".into(), Value::Array(migrated));
    }

    let mut existing_app_ids: Vec<String> = obj.get("apps").and_then(|a| a.as_array()).into_iter().flatten()
        .filter_map(|a| a["id"].as_str().map(str::to_owned)).collect();
    let mut generated_chains: Vec<Value> = Vec::new();

    if let Some(schedules) = obj.get_mut("schedules").and_then(|s| s.as_array_mut()) {
        for sched in schedules {
            let Some(map) = sched.as_object_mut() else { continue };
            if let Some(old_pool) = map.remove("poolId") {
                let has_set = map.get("setId").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
                if !has_set {
                    let mapped = old_pool.as_str().map(|pid| set_for_pool(sets_snapshot.as_ref(), pid)).unwrap_or_default();
                    map.insert("setId".into(), json!(mapped));
                }
            }
            let has_tool_id = map.get("toolId").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
            if let Some(old_steps) = map.remove("steps") {
                if !has_tool_id {
                    let list = old_steps.as_array().cloned().unwrap_or_default();
                    if list.len() == 1 {
                        if let Some(bare_id) = is_bare_single_step(&list[0]) {
                            map.insert("toolId".into(), json!(bare_id));
                            continue;
                        }
                    }
                    let sched_id = map.get("id").and_then(Value::as_str).unwrap_or("task");
                    let sched_label = map.get("label").and_then(Value::as_str)
                        .map(str::trim).filter(|s| !s.is_empty()).unwrap_or(sched_id);
                    let chain_id = allocate_chain_id(&existing_app_ids, sched_id);
                    existing_app_ids.push(chain_id.clone());
                    generated_chains.push(json!({
                        "id": chain_id,
                        "label": sched_label,
                        "kind": "chain",
                        "category": "general",
                        "command": "",
                        "track": "",
                        "console": false,
                        "runMode": "captured",
                        "cwd": "",
                        "steps": list,
                    }));
                    map.insert("toolId".into(), json!(chain_id));
                }
            }
        }
    }

    if !generated_chains.is_empty() {
        if let Some(apps) = obj.get_mut("apps").and_then(Value::as_array_mut) {
            apps.extend(generated_chains);
        }
    }

    obj.remove("maintenance");
    if let Some(pools) = obj.get_mut("pools").and_then(|p| p.as_array_mut()) {
        for pool in pools {
            if let Some(map) = pool.as_object_mut() { map.remove("steps"); }
        }
    }
}

pub fn validate(settings: &Value) -> Result<(), String> {
    let Some(list) = settings["schedules"].as_array() else { return Err("缺少定时任务配置".into()) };
    if list.len() > 64 { return Err("定时任务最多 64 项".into()) }
    let set_ids: Vec<&str> = settings["sets"].as_array().into_iter().flatten()
        .filter_map(|s| s["id"].as_str()).collect();
    let apps = settings["apps"].as_array();
    let mut seen_ids = Vec::new();
    for item in list {
        let id = item["id"].as_str().unwrap_or("");
        if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') || seen_ids.contains(&id) {
            return Err("定时任务 ID 不合法或重复".into());
        }
        seen_ids.push(id);
        let label = item["label"].as_str().unwrap_or("").trim();
        if label.is_empty() || label.len() > 200 {
            return Err(format!("定时任务 {id} 的名称不能为空或过长"));
        }
        if !item["enabled"].is_boolean() {
            return Err(format!("定时任务「{label}」的启用状态必须是布尔值"));
        }
        if item["time"].as_str().and_then(parse_time).is_none() {
            return Err(format!("定时任务「{label}」的触发时间必须是 HH:MM，范围 00:00–23:59"));
        }
        if let Some(set_id) = item.get("setId").filter(|v| !v.is_null()) {
            let Some(sid) = set_id.as_str() else { return Err(format!("定时任务「{label}」的关联项目集须为字符串")) };
            if !sid.is_empty() && !set_ids.contains(&sid) {
                return Err(format!("定时任务「{label}」关联的项目集 {sid} 不存在"));
            }
        }
        let tool_id = item["toolId"].as_str().map(str::trim).unwrap_or("");
        if tool_id.is_empty() {
            return Err(format!("定时任务「{label}」缺少执行工具或工具链（toolId）"));
        }
        let Some(target_app) = apps.into_iter().flatten().find(|a| a["id"].as_str() == Some(tool_id)) else {
            return Err(format!("定时任务「{label}」指向的工具「{tool_id}」未在「工具」里配置"));
        };
        if crate::chains::is_provider(target_app) {
            return Err(format!("定时任务「{label}」不能执行参数提供器「{tool_id}」"));
        }
        if let Some(pv) = item.get("paramValues").filter(|v| !v.is_null()) {
            let Some(obj) = pv.as_object() else {
                return Err(format!("定时任务「{label}」的 paramValues 必须是键值对象"));
            };
            if obj.len() > 64 || !obj.values().all(Value::is_string) {
                return Err(format!("定时任务「{label}」的 paramValues 键值必须全部为字符串（最多 64 项）"));
            }
        }
    }
    Ok(())
}

fn parse_time(raw: &str) -> Option<NaiveTime> {
    let b = raw.as_bytes();
    if b.len() != 5 || b[2] != b':' || ![b[0], b[1], b[3], b[4]].iter().all(u8::is_ascii_digit) { return None; }
    NaiveTime::parse_from_str(raw, "%H:%M").ok()
}

/// 春季跳过的时刻移到当天第一个有效分钟；秋季重复的时刻只用第一次。
fn on_day<T: TimeZone>(zone: &T, day: NaiveDate, time: NaiveTime) -> Option<DateTime<T>> {
    let wall = day.and_time(time);
    (0..=180).find_map(|minutes| {
        let candidate = wall.checked_add_signed(chrono::Duration::minutes(minutes))?;
        if candidate.date() != day { return None; }
        zone.from_local_datetime(&candidate).earliest()
    })
}

fn occurrences<T: TimeZone>(at: DateTime<T>, time: NaiveTime) -> (Option<i64>, Option<i64>) {
    let zone = at.timezone();
    let day = at.date_naive();
    let slots = [day.pred_opt(), Some(day), day.succ_opt()].into_iter().flatten()
        .filter_map(|date| on_day(&zone, date, time)).map(|time| time.timestamp_millis());
    let (mut latest, mut next) = (None, None);
    let now = at.timestamp_millis();
    for t in slots {
        if t <= now { latest = Some(t); }
        else if next.is_none() { next = Some(t); }
    }
    (latest, next)
}

fn schedule_times(item: &Value) -> (Option<i64>, Option<i64>) {
    if item["enabled"] != true { return (None, None); }
    item["time"].as_str().and_then(parse_time).map(|time| occurrences(Local::now(), time)).unwrap_or_default()
}

fn due(scheduled: Option<i64>, last: &Value) -> bool {
    scheduled.is_some_and(|time| last["scheduledFor"].as_i64().map_or(true, |done| done < time))
}

/// 聚合步骤里所有工具声明的 mutex 标签；执行器本身不假设任何业务互斥组。
#[allow(dead_code)]
pub(crate) fn aggregated_mutex(settings: &Value, steps: &Value) -> Vec<String> {
    crate::chains::aggregated_mutex_for_steps(settings, steps)
}

fn project_id(schedule_id: &str) -> String { format!("schedule:{schedule_id}") }

fn belongs_to_schedule(task: &Value, schedule_id: &str) -> bool {
    task["scheduleId"].as_str() == Some(schedule_id)
        || task["projectId"].as_str() == Some(project_id(schedule_id).as_str())
}

fn schedule_running(m: &Model, schedule_id: &str) -> bool {
    m.tasks.values().any(|t| {
        belongs_to_schedule(t, schedule_id)
            && matches!(t["state"].as_str(), Some("queued" | "working"))
    })
}

fn dedup_pool_branch_projects(projects: Vec<Value>) -> Vec<Value> {
    use std::collections::HashMap;
    // 同池同分支下若存在自动扩容出来的临时副本卡（copyId 非空、pinnedSlot=false），
    // 定时维护（尤其 VHDX 隐藏母盘维护）只应针对同一 (poolRoot, branch) 派发 1 次，
    // 优先保留主卡（无 copyId），避免多卡并发抢同一母盘导致 DAILY_IN_PROGRESS / VHDX_EXISTS 冲突。
    let mut chosen_index: HashMap<(String, String), usize> = HashMap::new();
    let mut keep = vec![true; projects.len()];
    for (idx, p) in projects.iter().enumerate() {
        if p["origin"].as_str() != Some("pool") {
            continue;
        }
        let pool_root = crate::domain::normalize_root(p["poolRoot"].as_str().unwrap_or("")).to_ascii_lowercase();
        let branch = p["branch"].as_str().unwrap_or("").trim().to_ascii_lowercase();
        if pool_root.is_empty() || branch.is_empty() {
            continue;
        }
        let key = (pool_root, branch);
        let is_primary = p["copyId"].as_str().map(str::trim).unwrap_or("").is_empty();
        if let Some(&prev_idx) = chosen_index.get(&key) {
            let prev_primary = projects[prev_idx]["copyId"].as_str().map(str::trim).unwrap_or("").is_empty();
            if is_primary && !prev_primary {
                keep[prev_idx] = false;
                chosen_index.insert(key, idx);
            } else {
                keep[idx] = false;
            }
        } else {
            chosen_index.insert(key, idx);
        }
    }
    projects.into_iter().enumerate().filter_map(|(i, p)| keep[i].then_some(p)).collect()
}

/// 为单条定时任务构造本批次的全部流水线请求：
/// - 将 `toolId`（原子工具或嵌套工具链）展平为原子步骤列表；
/// - 绑定项目集且命中多个工程时，按工程拆分为独立的流水线子任务（共享 scheduleBatchId），各工程并行推进并竞争每步并发配额；
/// - 同池同分支的多张非固定副本卡（如自动扩容槽位）去重为 1 项，避免并发抢占同一 VHDX 隐藏母盘；
/// - 未绑定项目集或未命中任何工程时，生成 1 条任务以保留独立执行或跳过记录。
fn requests_for_schedule(settings: &Value, all_projects: &[Value], sched: &Value, scheduled: Option<i64>, automatic: bool, sessions: &crate::occupancy::Board) -> Result<Vec<Value>, String> {
    let id = sched["id"].as_str().unwrap_or_default();
    let label = sched["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
    let set_id = sched["setId"].as_str().unwrap_or("");
    let tool_id = sched["toolId"].as_str().map(str::trim).unwrap_or("");
    let pv_map = sched.get("paramValues").and_then(Value::as_object);
    let expanded_steps = crate::chains::flatten_chain_steps(settings, tool_id, pv_map, None, true)?;
    let steps = Value::Array(expanded_steps);
    let mutex = crate::chains::aggregated_mutex_for_steps(settings, &steps);
    let batch_id = uuid::Uuid::new_v4().to_string();

    let (set, matched_all): (Value, Vec<Value>) = if set_id.is_empty() {
        (Value::Null, vec![])
    } else {
        let target_set = settings["sets"].as_array().into_iter().flatten()
            .find(|s| s["id"] == set_id).cloned()
            .ok_or_else(|| format!("关联的项目集 {set_id} 不存在"))?;
        let matched: Vec<Value> = all_projects.iter()
            .filter(|p| p["origin"] != "copy" && p["pinnedSlot"] != true && crate::domain::set_matches(&target_set, p))
            .cloned().collect();
        (target_set, matched)
    };

    // 定时自动派发保护正在被使用的工程（含桌面手动打开观测到的占用）：逐个跳过活跃工程。
    let matched_any = !matched_all.is_empty();
    let filtered: Vec<Value> = if automatic {
        matched_all.into_iter().filter(|p| {
            let pid = p["id"].as_str().unwrap_or("");
            !sessions.get(pid).is_some_and(|e| e.state == "active")
        }).collect()
    } else {
        matched_all
    };
    let projects = dedup_pool_branch_projects(filtered);

    // 绑定项目集且命中的工程全部活跃：本批次不提交、不记为已执行，下一轮轮询再判定。
    if projects.is_empty() && !set_id.is_empty() && matched_any {
        return Ok(vec![]);
    }

    if projects.is_empty() {
        let project = json!({"id": project_id(id), "name": label, "branch": label, "origin": "schedule", "root": ""});
        return Ok(vec![json!({
            "action": "tool",
            "toolId": RUNNER_TOOL,
            "pipeline": true,
            "scheduleMode": true,
            "failFast": true,
            "emptySet": !set_id.is_empty(),
            "settings": settings,
            "scheduleId": id,
            "scheduleBatchId": batch_id,
            "scheduleToolId": tool_id,
            "scheduleParamValues": sched.get("paramValues").cloned().unwrap_or(Value::Null),
            "label": label,
            "scheduledFor": scheduled,
            "automatic": automatic,
            "set": set,
            "projects": [],
            "usesPool": false,
            "steps": steps,
            "params": {},
            "mutex": mutex,
            "project": project,
        })]);
    }

    Ok(projects.into_iter().map(|proj| {
        let uses_pool = proj["origin"] == "pool";
        json!({
            "action": "tool",
            "toolId": RUNNER_TOOL,
            "pipeline": true,
            "scheduleMode": true,
            "failFast": true,
            "emptySet": false,
            "settings": settings,
            "scheduleId": id,
            "scheduleBatchId": batch_id,
            "scheduleToolId": tool_id,
            "scheduleParamValues": sched.get("paramValues").cloned().unwrap_or(Value::Null),
            "label": label,
            "scheduledFor": scheduled,
            "automatic": automatic,
            "set": set,
            "projects": [proj.clone()],
            "usesPool": uses_pool,
            "steps": steps,
            "params": {},
            "mutex": mutex,
            "project": proj,
        })
    }).collect())
}

fn dispatch_batch(state: &Shared, requests: Vec<Value>) -> Result<Value, String> {
    let mut task_ids: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for req in requests {
        let target_name = req["project"]["name"].as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| req["project"]["branch"].as_str())
            .unwrap_or("工程")
            .to_owned();
        match crate::tasks::start(state, req) {
            Ok(receipt) => {
                if let Some(tid) = receipt["taskId"].as_str() {
                    task_ids.push(tid.to_owned());
                }
            }
            Err(err) => skipped.push(format!("{target_name}：{err}")),
        }
    }
    if task_ids.is_empty() {
        let reason = if skipped.is_empty() { "没有可提交的任务".into() } else { skipped.join("；") };
        return Err(reason);
    }
    let first = task_ids[0].clone();
    Ok(json!({
        "taskId": first,
        "logId": first,
        "state": "queued",
        "taskIds": task_ids,
        "count": task_ids.len(),
        "skipped": skipped,
    }))
}

pub fn manual(state: &Shared, id: &str) -> Result<Value, String> {
    let reqs = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        if schedule_running(&m, id) {
            return Err("该定时任务正在执行中，请等待当前批次结束".into());
        }
        let sched = m.settings["schedules"].as_array()
            .and_then(|list| list.iter().find(|s| s["id"] == id))
            .ok_or("定时任务不存在")?;
        let hydrated: Vec<Value> = m.projects.iter().map(|p| crate::domain::hydrate_project(&m, p)).collect();
        requests_for_schedule(&m.settings, &hydrated, sched, schedule_times(sched).0, false, &m.sessions)?
    };
    dispatch_batch(state, reqs)
}

pub fn view(state: &Shared) -> Result<Value, String> {
    let m = state.model.lock().map_err(|_| "状态锁异常")?;
    let items = m.settings["schedules"].as_array().into_iter().flatten().map(|s| {
        let id = s["id"].as_str().unwrap_or_default();
        let (latest, next) = schedule_times(s);
        let record = &m.schedules[id];
        let pending = due(latest, record);
        let related: Vec<&Value> = m.tasks.values().filter(|t| belongs_to_schedule(t, id)).collect();
        let active_tasks: Vec<&Value> = related.iter().copied()
            .filter(|t| matches!(t["state"].as_str(), Some("queued" | "working")))
            .collect();
        let working_count = active_tasks.iter().filter(|t| t["state"] == "working").count();
        let queued_count = active_tasks.iter().filter(|t| t["state"] == "queued").count();
        let running_task_id = active_tasks.iter()
            .find(|t| t["state"] == "working")
            .or_else(|| active_tasks.first())
            .map(|t| t["id"].clone());

        let done_tasks: Vec<&Value> = related.iter().copied()
            .filter(|t| !matches!(t["state"].as_str(), Some("queued" | "working")))
            .collect();
        let latest_done = done_tasks.iter().copied()
            .max_by_key(|t| t["finishedAt"].as_u64().or_else(|| t["startedAt"].as_u64()).unwrap_or(0));

        let last = match (record["scheduledFor"].as_i64(), latest_done) {
            (None, None) => Value::Null,
            (sf, None) => json!({
                "scheduledFor": sf, "taskId": Value::Null, "state": Value::Null,
                "finishedAt": Value::Null, "summary": Value::Null,
            }),
            (sf, Some(done)) => {
                if let Some(batch_id) = done["scheduleBatchId"].as_str().filter(|s| !s.is_empty()) {
                    let batch: Vec<&Value> = done_tasks.iter().copied()
                        .filter(|t| t["scheduleBatchId"].as_str() == Some(batch_id))
                        .collect();
                    let total = batch.len();
                    let ok_cnt = batch.iter().filter(|t| t["state"] == "succeeded").count();
                    let cancel_cnt = batch.iter().filter(|t| t["state"] == "canceled").count();
                    let fail_cnt = total.saturating_sub(ok_cnt + cancel_cnt);
                    let agg_state = if fail_cnt > 0 { "failed" }
                        else if cancel_cnt == total { "canceled" }
                        else if cancel_cnt > 0 { "failed" }
                        else { "succeeded" };
                    let pick_task = batch.iter().copied()
                        .find(|t| t["state"] != "succeeded")
                        .unwrap_or(done);
                    let summary = if total == 1 {
                        done["message"].as_str().unwrap_or("").to_owned()
                    } else {
                        let mut parts = vec![format!("成功 {ok_cnt}")];
                        if fail_cnt > 0 { parts.push(format!("失败 {fail_cnt}")); }
                        if cancel_cnt > 0 { parts.push(format!("取消 {cancel_cnt}")); }
                        format!("{total} 项工程：{}", parts.join("，"))
                    };
                    json!({
                        "scheduledFor": sf,
                        "taskId": pick_task["id"],
                        "state": agg_state,
                        "finishedAt": done["finishedAt"],
                        "summary": summary,
                        "totalCount": total,
                        "succeededCount": ok_cnt,
                        "failedCount": fail_cnt,
                    })
                } else {
                    json!({
                        "scheduledFor": sf,
                        "taskId": done["id"],
                        "state": done["state"],
                        "finishedAt": done["finishedAt"],
                        "summary": done["message"],
                    })
                }
            }
        };
        json!({
            "id": id,
            "pending": pending,
            "nextAt": if pending { latest } else { next },
            "last": last,
            "runningTaskId": running_task_id,
            "runningCount": active_tasks.len(),
            "workingCount": working_count,
            "queuedCount": queued_count,
        })
    }).collect::<Vec<_>>();
    Ok(json!({"schedules": items}))
}

/// 在提交任务的同一把锁下再校验一次；计划或运行时已被换掉时不执行旧请求。
fn request_fresh(m: &Model, req: &Value) -> bool {
    let id = req["scheduleId"].as_str().unwrap_or_default();
    let Some(sched) = m.settings["schedules"].as_array().into_iter().flatten().find(|s| s["id"] == id) else {
        return false;
    };
    if m.settings["runtime"] != req["settings"]["runtime"] { return false; }
    if sched["enabled"] != true { return false; }
    if sched["toolId"] != req["scheduleToolId"] { return false; }
    let sched_pv = sched.get("paramValues").cloned().unwrap_or(Value::Null);
    if sched_pv != req["scheduleParamValues"] { return false; }
    let set_id = sched["setId"].as_str().unwrap_or("");
    let set = if set_id.is_empty() {
        Value::Null
    } else {
        match m.settings["sets"].as_array().into_iter().flatten().find(|s| s["id"] == set_id) {
            Some(s) => s.clone(),
            None => return false,
        }
    };
    if set != req["set"] { return false; }
    if req["automatic"] == true {
        let planned = req["scheduledFor"].as_i64();
        if schedule_times(sched).0 != planned || !due(planned, &m.schedules[id]) { return false; }
    }
    true
}

/// 触发去重记录：任务一提交就记下本次计划已处理，不等任务结束；不记任务状态。
fn mark_done(state: &Shared, req: &Value) {
    let mut m = state.model.lock().unwrap();
    let id = req["scheduleId"].as_str().unwrap_or_default();
    if id.is_empty() { return; }
    let scheduled = m.schedules[id]["scheduledFor"].as_i64().into_iter()
        .chain(req["scheduledFor"].as_i64()).max();
    m.schedules[id] = json!({"scheduledFor": scheduled});
    if let Err(error) = atomic_json(&state.home.join("schedules.json"), &m.schedules) {
        eprintln!("无法保存定时任务触发记录: {error}");
    }
}

pub fn start(state: &Shared) {
    let state = state.clone();
    thread::spawn(move || {
        thread::sleep(STARTUP_DELAY);
        loop {
            let batches = match state.model.lock() {
                Ok(m) => {
                    m.settings["schedules"].as_array().into_iter().flatten().filter_map(|sched| {
                        let id = sched["id"].as_str()?;
                        if schedule_running(&m, id) { return None; }
                        let latest = schedule_times(sched).0;
                        if !due(latest, &m.schedules[id]) { return None; }
                        let hydrated: Vec<Value> = m.projects.iter().map(|p| crate::domain::hydrate_project(&m, p)).collect();
                        requests_for_schedule(&m.settings, &hydrated, sched, latest, true, &m.sessions).ok()
                    }).collect::<Vec<_>>()
                }
                Err(_) => return,
            };
            for batch in batches {
                let Some(first) = batch.first().cloned() else { continue; };
                if !request_fresh(&state.model.lock().unwrap(), &first) { continue; }
                if dispatch_batch(&state, batch).is_ok() {
                    mark_done(&state, &first);
                }
            }
            thread::sleep(POLL_INTERVAL);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    #[test]
    fn handles_local_time_and_latest_missed_run() {
        let zone = FixedOffset::east_opt(8 * 3600).unwrap();
        let at = |day, hour| zone.with_ymd_and_hms(2026, 12, day, hour, 0, 0).unwrap();
        let time = parse_time("03:00").unwrap();
        assert_eq!(occurrences(at(4, 2), time), (Some(at(3, 3).timestamp_millis()), Some(at(4, 3).timestamp_millis())));
        assert_eq!(occurrences(at(4, 3), time), (Some(at(4, 3).timestamp_millis()), Some(at(5, 3).timestamp_millis())));
        assert_eq!(occurrences(at(4, 20), time), occurrences(at(4, 3), time));
    }

    #[test]
    fn only_runs_once_per_occurrence_and_never_while_disabled() {
        assert!(due(Some(4), &json!({"scheduledFor":3})));
        assert!(!due(Some(3), &json!({"scheduledFor":3})));
        assert!(!due(Some(2), &json!({"scheduledFor":3})));
        assert!(!due(None, &Value::Null));
    }

    #[test]
    fn validates_trigger_schedules_and_rejects_provider_or_unknown_tool() {
        for invalid in ["3:00", "24:00", "03:60", "03:00 ", "３:00"] { assert!(parse_time(invalid).is_none()); }
        let base = json!({
            "sets": [{"id": "s-ok"}],
            "apps": [
                {"id": "a1", "kind": "tool"},
                {"id": "c1", "kind": "chain", "steps": ["a1"]},
                {"id": "p1", "kind": "provider"}
            ]
        });
        let check = |s: Value| {
            let mut v = base.clone();
            v["schedules"] = json!([s]);
            validate(&v)
        };
        assert!(check(json!({"id":"s1","label":"原子工具","enabled":true,"time":"03:00","toolId":"a1"})).is_ok());
        assert!(check(json!({"id":"s1","label":"工具链","enabled":true,"time":"03:00","setId":"s-ok","toolId":"c1","paramValues":{"rev":"123"}})).is_ok());
        assert!(check(json!({"id":"s1","label":"","enabled":true,"time":"03:00","toolId":"a1"})).is_err());
        assert!(check(json!({"id":"s1","label":"bad time","enabled":true,"time":"25:00","toolId":"a1"})).is_err());
        assert!(check(json!({"id":"s1","label":"bad set","enabled":true,"time":"03:00","setId":"missing","toolId":"a1"})).is_err());
        assert!(check(json!({"id":"s1","label":"missing tool","enabled":true,"time":"03:00","toolId":"missing"})).is_err());
        assert!(check(json!({"id":"s1","label":"provider","enabled":true,"time":"03:00","toolId":"p1"})).is_err());
        assert!(check(json!({"id":"s1","label":"bad pv","enabled":true,"time":"03:00","toolId":"a1","paramValues":{"k":1}})).is_err());
    }

    #[test]
    fn migrates_legacy_inline_steps_to_chain_and_bare_step_to_tool_id() {
        let mut legacy = json!({
            "apps": [{"id": "cleanup", "kind": "tool"}, {"id": "warmup", "kind": "tool"}],
            "sets": [{"id": "set-a", "label": "A工程集", "pools": ["p-a"], "rules": [], "buttons": []}],
            "schedules": [
                {
                    "id": "nightly", "label": "夜间清理与预热", "enabled": true, "time": "03:00", "poolId": "p-a",
                    "steps": ["cleanup", {"id": "warmup", "params": "--fast"}]
                },
                {
                    "id": "simple", "label": "单纯清理", "enabled": false, "time": "04:00", "setId": "",
                    "steps": ["cleanup"]
                }
            ]
        });
        normalize_legacy(&mut legacy);
        assert!(legacy["schedules"][0].get("steps").is_none());
        assert!(legacy["schedules"][0].get("poolId").is_none());
        assert_eq!(legacy["schedules"][0]["setId"], "set-a");
        assert_eq!(legacy["schedules"][0]["toolId"], "sched-nightly");
        // 单步裸引用直接指向原工具，不额外造空壳链
        assert_eq!(legacy["schedules"][1]["toolId"], "cleanup");
        // 抽出的工具链写入 apps
        let chain = legacy["apps"].as_array().unwrap().iter().find(|a| a["id"] == "sched-nightly").unwrap();
        assert_eq!(chain["kind"], "chain");
        assert_eq!(chain["steps"], json!(["cleanup", {"id": "warmup", "params": "--fast"}]));
        assert!(validate(&legacy).is_ok());
        assert!(crate::chains::validate_all_chains(&legacy).is_ok());
    }

    #[test]
    fn splits_schedule_into_per_project_pipeline_requests_sharing_batch_id() {
        let settings = json!({
            "pools": [{"id": "p-full", "root": "E:/demo-pool-full"}],
            "sets": [{"id": "set-full", "label": "全量池", "pools": ["p-full"], "rules": [], "buttons": []}],
            "apps": [
                {"id": "svn-tool", "kind": "tool", "mutex": "svn-write"},
                {"id": "unity-warmup", "kind": "tool", "concurrency": ["unity-warmup"]},
                {"id": "nightly-chain", "kind": "chain", "steps": [{"id": "svn-tool"}, {"id": "unity-warmup"}]}
            ],
            "schedules": [{
                "id": "nightly", "label": "每日预热", "enabled": true, "time": "03:00", "setId": "set-full",
                "toolId": "nightly-chain"
            }]
        });
        let projects = vec![
            json!({"id": "proj-1", "origin": "pool", "poolId": "p-full", "poolRoot": "E:/demo-pool-full", "branch": "trunk", "name": "trunk"}),
            json!({"id": "proj-2", "origin": "pool", "poolId": "p-full", "poolRoot": "E:/demo-pool-full", "branch": "App_Daily", "name": "App_Daily"}),
            json!({"id": "copy-1", "origin": "copy", "poolId": "p-full", "poolRoot": "E:/demo-pool-full", "branch": "trunk", "name": "借调副本"}),
        ];
        let reqs = requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), false, &Default::default()).unwrap();
        assert_eq!(reqs.len(), 2, "应排除借调副本，为 2 个工程生成独立流水线子任务");
        assert_eq!(reqs[0]["pipeline"], true);
        assert_eq!(reqs[1]["pipeline"], true);
        assert_eq!(reqs[0]["steps"].as_array().unwrap().len(), 2);
        assert_eq!(reqs[0]["mutex"], json!(["svn-write"]));
        assert_eq!(reqs[0]["scheduleBatchId"], reqs[1]["scheduleBatchId"], "同批次子任务共享 scheduleBatchId");
        assert_eq!(reqs[0]["project"]["id"], "proj-1");
        assert_eq!(reqs[1]["project"]["id"], "proj-2");

        // 自动派发跳过活跃占用工程（含桌面手动打开的观测占用）；手动触发仍可执行。
        let busy = crate::occupancy::Board::from([
            ("proj-1".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
        ]);
        let auto = requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), true, &busy).unwrap();
        assert_eq!(auto.len(), 1, "活跃工程应被定时自动派发跳过");
        assert_eq!(auto[0]["project"]["id"], "proj-2");
        let manual = requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), false, &busy).unwrap();
        assert_eq!(manual.len(), 2, "手动触发不强跳过");
        let all_busy = crate::occupancy::Board::from([
            ("proj-1".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
            ("proj-2".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
        ]);
        assert!(requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), true, &all_busy).unwrap().is_empty(),
            "全部命中工程活跃时本批次不提交，待下轮判定");
    }

    #[test]
    fn deduplicates_auto_expand_copies_sharing_pool_and_branch() {
        let settings = json!({
            "pools": [{"id": "p-full", "root": "D:/workspace/OSG-Pool-Full"}],
            "sets": [{"id": "set-full", "label": "全量池", "pools": ["p-full"], "rules": [], "buttons": []}],
            "apps": [{"id": "svn-tool", "kind": "tool"}],
            "schedules": [{
                "id": "nightly", "label": "每日预热", "enabled": true, "time": "01:00", "setId": "set-full",
                "toolId": "svn-tool"
            }]
        });
        let projects = vec![
            json!({"id": "auto-1", "origin": "pool", "poolId": "p-full", "poolRoot": "D:/workspace/OSG-Pool-Full", "branch": "trunk", "name": "trunk-auto-1", "copyId": "c1", "pinnedSlot": false}),
            json!({"id": "main-trunk", "origin": "pool", "poolId": "p-full", "poolRoot": "D:/workspace/OSG-Pool-Full", "branch": "trunk", "name": "Trunk验收", "pinnedSlot": false}),
            json!({"id": "auto-2", "origin": "pool", "poolId": "p-full", "poolRoot": "D:/workspace/OSG-Pool-Full", "branch": "trunk", "name": "trunk-auto-2", "copyId": "c2", "pinnedSlot": false}),
            json!({"id": "pub-s2", "origin": "pool", "poolId": "p-full", "poolRoot": "D:/workspace/OSG-Pool-Full", "branch": "OSPub_S2", "name": "OSPub_S2", "pinnedSlot": false}),
        ];
        // 同池同分支只派发 1 次且优先选主卡（无 copyId）
        let reqs = requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), true, &Default::default()).unwrap();
        let ids: Vec<&str> = reqs.iter().filter_map(|r| r["project"]["id"].as_str()).collect();
        assert_eq!(ids, vec!["main-trunk", "pub-s2"]);

        // 主卡被占用时，从空闲自动扩容副本中只选 1 张执行，绝不并发派发多张
        let busy_main = crate::occupancy::Board::from([
            ("main-trunk".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
        ]);
        let reqs_when_main_busy = requests_for_schedule(&settings, &projects, &settings["schedules"][0], Some(1000), true, &busy_main).unwrap();
        let ids_busy: Vec<&str> = reqs_when_main_busy.iter().filter_map(|r| r["project"]["id"].as_str()).collect();
        assert_eq!(ids_busy, vec!["auto-1", "pub-s2"]);
    }
}
