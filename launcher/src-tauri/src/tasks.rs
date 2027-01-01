use crate::domain::{atomic_json, now, persist, Shared};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, io::{BufRead, BufReader, Write}, path::Path, process::{Child, Command, Stdio}, thread, time::{Duration, Instant}};

fn active(task: &Value) -> bool {
    matches!(task["state"].as_str(), Some("queued" | "working"))
}
/// 任务记录与通知里显示的工程名：池化卡用分支，直连/本地/Git/副本/定时任务/独立工具用显示名称。
fn label(project: &Value) -> Value {
    if !matches!(project["origin"].as_str(), Some("direct" | "local" | "git" | "copy" | "schedule" | "tool")) { return project["branch"].clone(); }
    let pick = |key: &str| project[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    json!(pick("name").or_else(|| pick("branch")).unwrap_or_else(|| "本地工程".into()))
}

fn pool_key(request: &Value) -> String {
    crate::domain::root_key(request["project"]["poolRoot"].as_str().unwrap_or_default())
}

fn is_captured_app_request(request: &Value) -> bool {
    if request["pipeline"] == true { return true; }
    matches!(request["action"].as_str(), Some("open" | "run-app"))
        && request["profile"].is_object()
        && crate::domain::effective_run_mode(&request["profile"]) == "captured"
}

fn should_capture_log(request: &Value) -> bool {
    if request["pipeline"] == true { return true; }
    if is_captured_app_request(request) { return true; }
    matches!(
        request["action"].as_str(),
        Some("tool" | "update" | "prepare" | "copy-create" | "slot-purge" | "vhdx-convert" | "vhdx-detach" | "vhdx-base-compact")
    )
}

fn task_tool_meta(request: &Value) -> (String, String, String, String) {
    let action = request["action"].as_str().unwrap_or("");
    if request["profile"].is_object() {
        let id = request["profile"]["id"].as_str().unwrap_or("tool").to_owned();
        let label = request["profile"]["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(&id).to_owned();
        let cmd = request["profile"]["command"].as_str().unwrap_or("").to_owned();
        let cwd = request["profile"]["cwd"].as_str().unwrap_or("").to_owned();
        return (id, label, cmd, cwd);
    }
    let tool_id = request["toolId"].as_str().filter(|s| !s.is_empty()).unwrap_or(action).to_owned();
    let tool_label = request["label"].as_str().filter(|s| !s.is_empty())
        .or_else(|| match tool_id.as_str() {
            "schedule-run" => Some("定时任务"),
            "cmake-generate" => Some("生成工程"),
            "update" => Some("更新工作副本"),
            "prepare" => Some("挂槽准备"),
            "copy-create" => Some("借调任务副本"),
            "slot-purge" => Some("彻底删除退役槽位"),
            "vhdx-convert" => Some("转为 VHDX"),
            "vhdx-detach" => Some("VHDX 转回物理目录"),
            "vhdx-base-compact" => Some("合并 VHDX 增量链"),
            _ => None,
        })
        .unwrap_or(&tool_id)
        .to_owned();
    (tool_id, tool_label, String::new(), String::new())
}

const MAX_ACTIVE_TASKS: usize = 128;
const MAX_STORED_TASKS: usize = 200;

fn existing_receipt(tasks: &BTreeMap<String, Value>, request: &Value) -> Result<Option<Value>, String> {
    let key = pool_key(request);
    let writes_slot = request["action"] == "copy-create";
    let mutex = request_mutex(request);
    let resource = resource_key(request);
    let req_captured = is_captured_app_request(request);
    // 同互斥标签且同工程资源键：不允许并行；不同工程（即便同池不同槽位）放行并交由并发配额排队限流。
    for (id, task) in tasks.iter().filter(|(_, t)| active(t)) {
        if task["resourceKey"] != resource { continue; }
        let overlap: Vec<String> = mutex.iter().filter(|k| mutex_keys(&task["mutex"]).contains(k)).cloned().collect();
        if !overlap.is_empty() {
            return Err(format!("互斥组「{}」冲突：任务 {} 正在操作同一工程，请待其结束", overlap.join("、"), id));
        }
    }
    for task in tasks.values().filter(|t| active(t)) {
        if !key.is_empty() && task["poolKey"] == key && (writes_slot || matches!(task["action"].as_str(), Some("copy-create"))) {
            return Err("该池有操作正在执行，请稍后重试".into());
        }
    }
    if let Some((id, task)) = tasks.iter().find(|(_, t)| t["projectId"] == request["project"]["id"] && active(t)) {
        if request["action"] == "inspect" && task["action"] == "inspect" {
            return Ok(Some(json!({"taskId":id,"state":task["state"],"reused":true})));
        }
        // 受管命令工具（captured）在没有互斥标签冲突且对方也是独立命令工具时允许并行，避免一个长任务堵死无关工具。
        if req_captured && task["runMode"].as_str() == Some("captured") {
            return Ok(None);
        }
        if task["action"] == "inspect" { return Err("工程已有只读核验正在执行，请稍后重试".into()); }
        return Err("工程已有操作正在执行，请等待当前任务结束".into());
    }
    Ok(None)
}

pub(crate) fn cleanup_requests(home: &Path, keep: &BTreeMap<String, Value>) {
    let Ok(entries) = fs::read_dir(home.join("requests")) else { return; };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if uuid::Uuid::parse_str(&name).is_ok() && !keep.contains_key(&name)
            && entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink()) {
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                eprintln!("清理已过期任务目录失败: {error}");
            }
        }
    }
}

pub fn start(state: &Shared, mut request: Value) -> Result<Value, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let creating = request["action"] == "copy-create";
    let project_id;
    {
        let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
        m.ensure_work_allowed()?;
        if creating {
            let target = &request["project"];
            if !m.settings["pools"].as_array().into_iter().flatten().any(|p| p["id"] == target["poolId"]
                && crate::domain::root_key(p["root"].as_str().unwrap_or_default()) == pool_key(&request)) {
                return Err("工程池配置已变更，请刷新后重试".into());
            }
            if let Some(existing) = m.projects.iter().find(|p| crate::domain::same_named_copy(p, target)).cloned() {
                if let Some((id, task)) = m.tasks.iter().find(|(_, t)| active(t) && t["projectId"] == existing["id"]) {
                    if task["action"] != "copy-create" { return Err("该任务副本正在执行其他操作，请稍后重试".into()); }
                    return Ok(json!({"projectId":existing["id"],"taskId":id,"state":task["state"],"reused":true}));
                }
                if existing["copyPending"] != true { return Ok(json!({"projectId":existing["id"],"taskId":null,"state":"succeeded","reused":true})); }
                request["project"] = existing;
            }
        }
        project_id = request["project"]["id"].clone();
        if let Some(receipt) = existing_receipt(&m.tasks, &request)? { return Ok(receipt); }
        if m.tasks.values().filter(|t| active(t)).count() >= MAX_ACTIVE_TASKS {
            return Err("排队中的任务过多，请稍后重试".into());
        }
        let old = if m.tasks.len() >= MAX_STORED_TASKS {
            let oldest = m.tasks.iter().filter(|(_, t)| !active(t))
                .min_by_key(|(_, t)| t["startedAt"].as_u64().unwrap_or(0)).map(|(id, _)| id.clone());
            oldest.and_then(|id| m.tasks.remove(&id).map(|value| (id, value)))
        } else { None };
        let reserve = creating && !m.projects.iter().any(|p| p["id"] == project_id);
        if reserve { m.projects.push(request["project"].clone()); }
        let captured_log = should_capture_log(&request);
        let run_mode = if request["profile"].is_object() {
            crate::domain::effective_run_mode(&request["profile"])
        } else if captured_log {
            "captured"
        } else {
            ""
        };
        let (tool_id, tool_label, _, _) = task_tool_meta(&request);
        let mut task_obj = json!({"id":id,"projectId":request["project"]["id"],"branch":label(&request["project"]),
            "poolKey":pool_key(&request),"resourceKey":resource_key(&request),"mutex":request_mutex(&request),
            "concurrency":request_concurrency_keys(&request),
            "action":request["action"],"state":"queued","message":"请求已受理","startedAt":now(),"lines":[],
            "toolId":tool_id,"toolLabel":tool_label,"runMode":run_mode,
            "cancelable":captured_log,"logId": if captured_log { json!(id) } else { Value::Null }});
        if let Some(sid) = request["scheduleId"].as_str().filter(|s| !s.is_empty()) {
            task_obj["scheduleId"] = json!(sid);
        }
        if let Some(bid) = request["scheduleBatchId"].as_str().filter(|s| !s.is_empty()) {
            task_obj["scheduleBatchId"] = json!(bid);
        }
        if request["rerun"].is_object() {
            task_obj["rerun"] = request["rerun"].clone();
        }
        m.tasks.insert(id.clone(), task_obj);
        if let Err(error) = persist(state, &m) {
            m.tasks.remove(&id);
            if reserve { m.projects.retain(|p| p["id"] != project_id); }
            if let Some((id, value)) = old { m.tasks.insert(id, value); }
            return Err(error);
        }
        cleanup_requests(&state.home, &m.tasks);
    }
    let captured_log = should_capture_log(&request);
    let run_mode = if request["profile"].is_object() {
        crate::domain::effective_run_mode(&request["profile"])
    } else if captured_log {
        "captured"
    } else {
        ""
    };
    let cloned = state.clone();
    let task_id = id.clone();
    thread::spawn(move || {
        let result = execute(&cloned, &task_id, &request);
        let mut m = cloned.model.lock().unwrap();
        let canceled = m.canceled.contains(&task_id);
        m.canceled.retain(|x| x != &task_id);
        if let Some(task) = m.tasks.get_mut(&task_id) {
            let completed = result.as_ref().is_ok_and(|value| value["result"]["failed"] != true);
            task["state"] = json!(if canceled { "canceled" } else if completed { "succeeded" } else { "failed" });
            task["finishedAt"] = json!(now());
            task["pid"] = Value::Null;
            match result {
                Ok(value) => {
                    task["message"] = value.get("summary").cloned().unwrap_or(json!("操作完成"));
                    task["result"] = value;
                }
                Err(error) => task["message"] = json!(if canceled { "已取消".into() } else { error }),
            }
        }
        if let Some(task) = m.tasks.get_mut(&task_id).filter(|task| task["result"]["result"]["placement"].is_object()) {
            let placement = &task["result"]["result"]["placement"];
            let selected = &placement["selected"];
            if let Some(slot) = selected["slot"].as_str() {
                let path = selected["path"].as_str().unwrap_or("");
                if request["action"] == "copy-create" {
                    task["retry"] = json!({"route":"/api/copies","body":{"poolId":request["project"]["poolId"],"branch":request["project"]["branch"],"name":request["project"]["name"],
                        "revision":request["revision"],"approvedSlot":slot,"approvedPath":path}});
                } else if request["retryBody"].is_object() {
                    let mut retry_body = request["retryBody"].clone();
                    if let Some(obj) = retry_body.as_object_mut() {
                        obj.insert("approvedSlot".into(), json!(slot));
                        obj.insert("approvedPath".into(), json!(path));
                        obj.remove("revision");
                    }
                    let retry_route = if request["action"] == "run-app" {
                        format!("/api/apps/{}/run", request["profile"]["id"].as_str().unwrap_or(""))
                    } else {
                        format!("/api/projects/{}/{}", request["project"]["id"].as_str().unwrap_or(""), request["action"].as_str().unwrap_or(""))
                    };
                    task["retry"] = json!({"route": retry_route, "body": retry_body});
                }
            }
        }
        let task = m.tasks.get(&task_id).cloned().unwrap_or(json!({}));
        let action = request["action"].as_str().unwrap_or("");
        let succeeded = task["state"] == "succeeded";
        let result = &task["result"]["result"];
        let pool_root_str = request["poolRoot"].as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| request["project"]["poolRoot"].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_owned();

        // 记录异步 VHDX 操作或自动创建 VHDX 子盘的审计事件
        let vhdx_created = result.get("vhdxCreated").filter(|v| v.is_object());
        if matches!(action, "vhdx-convert" | "vhdx-detach" | "vhdx-base-compact") || vhdx_created.is_some() {
            let started_s = task["startedAt"].as_u64().or_else(|| task["createdAt"].as_u64());
            let finished_s = task["finishedAt"].as_u64();
            let dur_ms = match (started_s, finished_s) {
                (Some(s), Some(f)) if f >= s => (f - s) * 1000,
                _ => 0,
            };
            let ev_action = if vhdx_created.is_some() && !matches!(action, "vhdx-convert" | "vhdx-detach" | "vhdx-base-compact") {
                "vhdx-create-child"
            } else {
                action
            };
            let ev = json!({
                "source": "task",
                "action": ev_action,
                "parentAction": action,
                "poolId": request["project"]["poolId"].as_str().unwrap_or(""),
                "poolRoot": pool_root_str,
                "slot": vhdx_created.and_then(|c| c["slot"].as_str()).or_else(|| request["slot"].as_str()).unwrap_or(""),
                "baseKey": vhdx_created.and_then(|c| c["baseKey"].as_str()).or_else(|| request["baseKey"].as_str()).or_else(|| request["existingBaseKey"].as_str()).unwrap_or(""),
                "child": vhdx_created.and_then(|c| c["child"].as_str()).or_else(|| request["slot"].as_str()).unwrap_or(""),
                "vhdxPath": vhdx_created.and_then(|c| c["vhdxPath"].as_str()).unwrap_or(""),
                "sizeAfterGB": vhdx_created.and_then(|c| c.get("sizeAfterGB")).cloned().unwrap_or(Value::Null),
                "createMethod": vhdx_created.and_then(|c| c.get("createMethod")).cloned().unwrap_or(Value::Null),
                "degraded": vhdx_created.and_then(|c| c.get("degraded")).cloned().unwrap_or(Value::Null),
                "durationMs": vhdx_created.and_then(|c| c["elapsedMs"].as_f64()).map(|f| f as u64).unwrap_or(dur_ms),
                "ok": succeeded,
                "summary": task["message"].as_str().unwrap_or(""),
                "error": if succeeded { Value::Null } else { json!(task["message"].as_str().unwrap_or("")) },
                "taskId": task_id,
            });
            crate::logs::record_vhdx_event(&cloned, ev);
        }

        // 若任务已直接带回池引擎最新 pool 视图，直接写入唯一快照（零额外进程）。
        let mut pool_updated_inline = false;
        if succeeded && !pool_root_str.is_empty() {
            let inline_pool = if result["pool"].is_object() {
                Some(&result["pool"])
            } else if result["inspection"]["pool"].is_object() {
                Some(&result["inspection"]["pool"])
            } else if result["acquire"]["pool"].is_object() {
                Some(&result["acquire"]["pool"])
            } else {
                None
            };
            if let Some(pool_val) = inline_pool {
                if let Ok(slots) = crate::occupancy::parse_slots_value(pool_val) {
                    crate::occupancy::apply_single_pool_slots(&mut m, &pool_root_str, Ok(slots));
                    pool_updated_inline = true;
                }
            }
            if action == "inspect" {
                if let (Some(slot_id), Some(dirty_val)) = (result["slotId"].as_str().filter(|s| !s.is_empty()), result.get("dirty")) {
                    let branch = request["project"]["branch"].as_str().unwrap_or("").to_owned();
                    let dirty = dirty_val.as_bool();
                    m.dirty_cache.insert((crate::domain::root_key(&pool_root_str), slot_id.to_owned(), branch), dirty);
                }
            }
        }

        if action == "finish" && succeeded {
            m.projects.retain(|p| p["id"] != request["project"]["id"]);
            if let Some(id) = request["project"]["id"].as_str() { m.sessions.remove(id); }
        }
        if request["pipeline"] != true
            && (action == "open" || (action == "run-app" && result["session"].is_object()))
            && succeeded
        {
            crate::occupancy::register(&mut m.sessions, &request["project"], &result["session"]);
        }
        if action == "release" {
            let id = request["project"]["id"].as_str().unwrap_or("");
            crate::occupancy::release_finished(&mut m.sessions, id, succeeded, request["auto"] == true, task["message"].as_str().unwrap_or(""));
        }
        if matches!(action, "open" | "run-app" | "release" | "finish") {
            crate::occupancy::trigger_scan();
        }
        if let Some(index) = m.projects.iter().position(|p| p["id"] == request["project"]["id"]) {
            if !crate::domain::is_pooled(&m.projects[index]) {
                // 本地/Git 工程没有池引擎管辖，保持自管探测缓存。
                let fresh = if action == "inspect" { result.clone() } else { result["inspection"].clone() };
                if succeeded && fresh.is_object() {
                    if let Some(branch) = fresh["branch"].as_str() { m.projects[index]["branch"] = json!(branch); }
                    m.projects[index]["inspection"] = fresh;
                } else if !succeeded && !result["lockConflict"].is_object() && matches!(action, "tool" | "open" | "run-app" | "directory") {
                    m.projects[index]["inspection"] = json!({"state":"unchecked","reason":"操作未完成，请刷新核验"});
                }
            } else if succeeded && matches!(action, "copy-create" | "prepare") && crate::domain::is_pooled(&m.projects[index]) {
                m.projects[index]["copyPending"] = json!(false);
            }
        }
        if let Err(error) = persist(&cloned, &m) { eprintln!("持久化任务失败: {error}"); }
        let notify = m.settings["appearance"]["notifications"].as_bool().unwrap_or(true);
        drop(m);

        // 任何涉及工程池的操作（含失败、取消、定时任务、彻底删除槽位）若尚未内联更新快照，
        // 在通知前端前统一快速重拉最新池快照，保证同池所有卡片状态与池引擎零漂移。
        let touches_pool = matches!(
            action,
            "inspect" | "prepare" | "update" | "release" | "copy-create" | "finish"
                | "open" | "run-app" | "directory" | "slot-purge"
                | "vhdx-convert" | "vhdx-detach" | "vhdx-base-compact"
        );
        if !pool_updated_inline && !pool_root_str.is_empty() && touches_pool {
            let _ = crate::occupancy::refresh_pool_view(&cloned, &pool_root_str, false);
        } else if action == "tool" {
            let _ = crate::occupancy::refresh_all_pool_views(&cloned, false);
        }

        cloned.host.emit_event("task-finished", task.clone());
        if notify && should_notify(action) {
            let title = format!("FiLauncher · {}", label(&request["project"]).as_str().unwrap_or("工程"));
            cloned.host.notify(&title, task["message"].as_str().unwrap_or("操作已结束"));
        }
    });
    if creating { return Ok(json!({"projectId":project_id,"taskId":id,"state":"queued","logId":id,"runMode":"captured"})); }
    if captured_log {
        return Ok(json!({"taskId":id,"state":"queued","logId":id,"runMode":run_mode}));
    }
    Ok(json!({"taskId":id,"state":"queued","runMode":run_mode}))
}

fn configure_child_command(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(any(windows, unix)))]
    let _ = command;
}

/// 按 pid 终止整棵进程树（重启时已无 Child 句柄，只有持久化的根 pid）。
pub fn terminate_pid(pid: u32) {
    if pid == 0 || pid == std::process::id() { return; }
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(unix)] {
        let Ok(pgid) = i32::try_from(pid) else { return; };
        if pgid <= 1 { return; }
        unsafe {
            let target = if libc::kill(-pgid, libc::SIGTERM) == 0 {
                -pgid
            } else if libc::kill(pgid, libc::SIGTERM) == 0 {
                pgid
            } else {
                return;
            };
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if libc::kill(target, 0) != 0 {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
            let _ = libc::kill(target, libc::SIGKILL);
        }
    }
    #[cfg(not(any(windows, unix)))] { let _ = pid; }
}

fn terminate(child: &mut Child) {
    terminate_pid(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// mutex 归一化：字符串或字符串数组 → 去重后的 key 列表（与前端 mutexKeys 同义）。
pub(crate) fn mutex_keys(value: &Value) -> Vec<String> {
    let parts: Vec<String> = match value {
        Value::String(s) => s.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()).map(str::to_owned).collect(),
        Value::Array(a) => a.iter().filter_map(Value::as_str).flat_map(|s| s.split(|c: char| c == ',' || c.is_whitespace()))
            .filter(|s| !s.is_empty()).map(str::to_owned).collect(),
        _ => vec![],
    };
    let mut out = Vec::new();
    for key in parts { if !out.contains(&key) { out.push(key); } }
    out
}

/// 待启动任务的互斥标签：open/preview 带完整 profile，其余从 apps 里按 toolId/appId 找。
fn request_mutex(request: &Value) -> Vec<String> {
    let raw = if !request["mutex"].is_null() {
        request["mutex"].clone()
    } else if request["profile"].is_object() {
        request["profile"]["mutex"].clone()
    } else {
        let id = request["toolId"].as_str().or_else(|| request["appId"].as_str()).unwrap_or("");
        request["settings"]["apps"].as_array().into_iter().flatten()
            .find(|a| a["id"] == id).map(|a| a["mutex"].clone()).unwrap_or(Value::Null)
    };
    mutex_keys(&raw)
}

/// 待启动任务的并发配额 key：优先用请求显式指定的 concurrency，否则从 profile 或 apps[toolId] 取。
fn request_concurrency_keys(request: &Value) -> Vec<String> {
    if !request["concurrency"].is_null() {
        return crate::concurrency::normalize_keys(&request["concurrency"]);
    }
    if request["profile"].is_object() {
        return crate::concurrency::normalize_keys(&request["profile"]["concurrency"]);
    }
    let id = request["toolId"].as_str().or_else(|| request["appId"].as_str()).unwrap_or("");
    if id.is_empty() { return vec![]; }
    crate::concurrency::keys_for_app_id(&request["settings"], id)
}

/// 只读核验与槽位估算属于界面内静默查询，不弹系统桌面通知。
fn should_notify(action: &str) -> bool {
    !matches!(action, "inspect" | "copy-plan" | "copy-candidates")
}

/// 仅对工具执行与重操作走并发信号量排队；只读核验、预览、收工与打开目录直通。
fn should_throttle(action: &str) -> bool {
    matches!(action, "open" | "run-app" | "tool" | "update" | "prepare" | "copy-create" | "slot-purge")
}

/// 互斥的资源键：按工程粒度隔离（独立工具指定了目标目录时按归一化目录路径），同池不同分支槽位互不阻塞。
fn resource_key(request: &Value) -> String {
    if request["project"]["origin"].as_str() == Some("tool") {
        if let Some(root) = request["projectRoot"].as_str().filter(|s| !s.is_empty()) {
            return crate::domain::root_key(root);
        }
    }
    request["project"]["id"].as_str().unwrap_or("").to_owned()
}

fn is_task_canceled(state: &Shared, id: &str) -> bool {
    state.model.lock().map(|m| m.canceled.iter().any(|x| x == id)).unwrap_or(false)
}

fn set_task_status(state: &Shared, id: &str, state_name: &str, message: &str, log_session: Option<&crate::logs::LogSession>) -> Result<(), String> {
    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
    if m.canceled.iter().any(|task| task == id) {
        return Err("已取消".into());
    }
    let task = m.tasks.get_mut(id).ok_or("任务不存在")?;
    task["state"] = json!(state_name);
    task["message"] = json!(message);
    if let Some(session) = log_session {
        task["logId"] = json!(session.run_id);
        task["logPath"] = json!(session.rel_path);
    }
    persist(state, &m)
}

fn acquire_for_task(
    state: &Shared,
    id: &str,
    keys: &[String],
    step_prefix: Option<&str>,
    log_session: Option<&crate::logs::LogSession>,
) -> Result<crate::concurrency::PermitGuard, String> {
    state.gate.acquire(
        id,
        keys,
        || {
            state.model.lock()
                .map(|m| crate::concurrency::limits_from_settings(&m.settings))
                .unwrap_or_default()
        },
        |reason| {
            let full = match step_prefix {
                Some(prefix) => format!("{prefix} · {reason}"),
                None => reason.to_owned(),
            };
            if let Ok(mut m) = state.model.lock() {
                if let Some(task) = m.tasks.get_mut(id) {
                    task["state"] = json!("queued");
                    task["message"] = json!(full);
                }
            }
            if let Some(session) = log_session {
                session.write_note(&format!("[QUEUE] {full}"));
            }
        },
        || is_task_canceled(state, id),
    )
}

fn start_log_session(state: &Shared, id: &str, request: &Value) -> Option<crate::logs::LogSession> {
    if !should_capture_log(request) { return None; }
    let (tool_id, tool_label, cmd, cwd) = task_tool_meta(request);
    let target_label = label(&request["project"]).as_str().unwrap_or("").to_owned();
    let target_path = request["projectRoot"].as_str().filter(|s| !s.is_empty())
        .or_else(|| request["project"]["root"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| request["project"]["poolRoot"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
        .to_owned();
    let rerun = request.get("rerun").filter(|v| v.is_object()).cloned();
    match crate::logs::LogSession::start(state, crate::logs::StartMeta {
        task_id: id.to_owned(),
        tool_id,
        tool_label,
        action: request["action"].as_str().unwrap_or("").to_owned(),
        project_id: request["project"]["id"].as_str().unwrap_or("").to_owned(),
        target: target_label,
        target_path,
        command: cmd,
        cwd,
        rerun,
    }) {
        Ok(session) => Some(session),
        Err(e) => { eprintln!("初始化工具日志会话失败: {e}"); None }
    }
}

struct ToolProcess(Child, #[allow(dead_code)] Option<crate::logs::ProcessJob>);
impl Drop for ToolProcess {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) { terminate(&mut self.0); }
    }
}

const DEFAULT_TOOL_TIMEOUT_SECS: u64 = 1800;
const MIN_TOOL_TIMEOUT_SECS: u64 = 30;
const MAX_TOOL_TIMEOUT_SECS: u64 = 21600;

fn resolve_timeout_secs(primary: Option<u64>, fallback: Option<u64>, max_timeout: u64) -> u64 {
    primary
        .or(fallback)
        .unwrap_or(DEFAULT_TOOL_TIMEOUT_SECS)
        .clamp(MIN_TOOL_TIMEOUT_SECS, max_timeout)
}

fn format_timeout_msg(prefix: Option<&str>, timeout_secs: u64, force_killed: bool) -> String {
    let dur = if timeout_secs % 60 == 0 {
        format!("{} 分钟", timeout_secs / 60)
    } else {
        format!("{timeout_secs} 秒")
    };
    let suffix = if force_killed {
        "未响应取消已强杀，工程保护可能保留"
    } else {
        "已取消并释放资源"
    };
    match prefix {
        Some(p) => format!("{p}：执行超时（超过 {dur}，{suffix}）"),
        None => format!("工具执行超时（超过 {dur}，{suffix}）"),
    }
}

/// 启动单个 `toolset.py launcher-action` 子进程并流式消费输出，返回 `(exit_status, timed_out, force_killed, tail_lines)`。
fn run_python_process(
    state: &Shared,
    id: &str,
    runtime: &crate::deps::Runtime,
    root: &Path,
    input: &Path,
    output: &Path,
    timeout_secs: u64,
    log_session: Option<&crate::logs::LogSession>,
) -> Result<(std::process::ExitStatus, bool, bool, Vec<String>), String> {
    let mut command = Command::new(&runtime.python);
    command.args([
        std::ffi::OsStr::new("-X"), std::ffi::OsStr::new("utf8"),
        root.join("toolset.py").as_os_str(), std::ffi::OsStr::new("launcher-action"),
        std::ffi::OsStr::new("--project-root"), root.as_os_str(),
        std::ffi::OsStr::new("--request-file"), input.as_os_str(),
        std::ffi::OsStr::new("--result-json"), output.as_os_str(),
    ]);
    command.current_dir(root)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .env("FILAUNCHER_DATA_DIR", &state.home)
        .env("FILAUNCHER_TASK_ID", id)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(path) = runtime.path_env() { command.env("PATH", path); }
    configure_child_command(&mut command);
    let spawned = command.spawn().map_err(|e| format!("无法启动工具: {e}"))?;
    let job = crate::logs::ProcessJob::attach(spawned.id());
    let mut process = ToolProcess(spawned, job);
    let child = &mut process.0;
    // 进程归属：根 pid 落盘，Launcher 重启时才能认领并终止这棵进程树。
    {
        let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
        if let Some(task) = m.tasks.get_mut(id) {
            task["pid"] = json!(child.id());
            persist(state, &m)?;
        }
    }
    let stdout = child.stdout.take().ok_or("无法读取工具输出")?;
    let stderr = child.stderr.take().ok_or("无法读取工具错误输出")?;

    let (out_reader, err_reader) = if let Some(session) = log_session {
        let out_sink = session.stream_sink(crate::logs::StreamKind::Out);
        let err_sink = session.stream_sink(crate::logs::StreamKind::Err);
        (
            thread::spawn(move || out_sink.drain_reader(stdout)),
            thread::spawn(move || err_sink.drain_reader(stderr)),
        )
    } else {
        let stream = |reader: Box<dyn std::io::Read + Send>, state: Shared, id: String| thread::spawn(move || -> Vec<String> {
            let mut br = BufReader::with_capacity(16 * 1024, reader);
            let mut raw = Vec::with_capacity(512);
            let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::with_capacity(80);
            let mut last_sync = Instant::now();
            let mut pending_msg: Option<String> = None;
            loop {
                raw.clear();
                match br.read_until(b'\n', &mut raw) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                if raw.len() > 8192 { raw.truncate(8192); }
                if raw.ends_with(b"\n") { raw.pop(); }
                if raw.ends_with(b"\r") { raw.pop(); }
                let line = crate::logs::decode_line(&raw);
                let clean = crate::logs::collapse_cr(&line);
                if clean.starts_with('{') && clean.ends_with('}') {
                    if let Ok(frame) = serde_json::from_str::<Value>(clean) {
                        if frame["type"] == "progress" {
                            if let Some(msg) = frame["message"].as_str() { pending_msg = Some(msg.to_owned()); }
                        }
                    }
                }
                if tail.len() >= 80 { tail.pop_front(); }
                tail.push_back(clean.chars().take(1000).collect());
                if last_sync.elapsed() >= Duration::from_millis(200) {
                    if let Ok(mut m) = state.model.lock() {
                        if let Some(task) = m.tasks.get_mut(&id) {
                            if let Some(msg) = pending_msg.take() { task["message"] = json!(msg); }
                            let recent: Vec<String> = tail.iter().rev().take(30).rev().cloned().collect();
                            task["lines"] = json!(recent);
                        }
                    }
                    last_sync = Instant::now();
                }
            }
            if let Ok(mut m) = state.model.lock() {
                if let Some(task) = m.tasks.get_mut(&id) {
                    if let Some(msg) = pending_msg.take() { task["message"] = json!(msg); }
                    let recent: Vec<String> = tail.iter().rev().take(30).rev().cloned().collect();
                    task["lines"] = json!(recent);
                }
            }
            tail.into_iter().collect()
        });
        (
            stream(Box::new(stdout), state.clone(), id.into()),
            stream(Box::new(stderr), state.clone(), id.into()),
        )
    };

    let started = Instant::now();
    let mut cancel_at = None;
    let mut timed_out = false;
    let mut force_killed = false;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? { break status; }
        let canceled = is_task_canceled(state, id);
        timed_out |= started.elapsed() > Duration::from_secs(timeout_secs);
        if (canceled || timed_out) && cancel_at.is_none() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"{\"type\":\"cancel\"}\n");
                let _ = stdin.flush();
            }
            cancel_at = Some(Instant::now());
        }
        if cancel_at.is_some_and(|t: Instant| t.elapsed() > Duration::from_secs(12)) {
            force_killed = true;
            terminate(child);
            break child.wait().map_err(|e| e.to_string())?;
        }
        thread::sleep(Duration::from_millis(100));
    };
    let mut tail_lines = out_reader.join().unwrap_or_default();
    let err_lines = err_reader.join().unwrap_or_default();
    tail_lines.extend(err_lines);
    if tail_lines.len() > 120 {
        tail_lines.drain(0..tail_lines.len() - 120);
    }
    if let Ok(mut m) = state.model.lock() {
        if let Some(task) = m.tasks.get_mut(id) { task["pid"] = Value::Null; }
    }
    Ok((status, timed_out, force_killed, tail_lines))
}

struct GuardedStepSpec<'a> {
    guard_enabled: bool,
    tool_id: &'a str,
    tool_label: &'a str,
    conflicts: &'a [String],
    target_paths: &'a [String],
    policy: crate::lock_guard::LockPolicy,
    readonly: bool,
    force: bool,
    initial_recover_lock: bool,
    timeout_secs: u64,
    file_prefix: &'a str,
}

struct GuardedStepOutcome {
    value: Value,
    exit_code: Option<i32>,
    ok: bool,
    timed_out: bool,
    force_killed: bool,
    canceled: bool,
    lock_conflict: Option<Value>,
}

fn lock_conflict_value(conflict: &crate::lock_guard::LockConflict) -> Value {
    json!({
        "ok": false,
        "summary": conflict.summary,
        "detail": conflict.summary,
        "exitCode": 1,
        "result": {
            "failed": true,
            "lockConflict": conflict.to_json(),
        }
    })
}

/// 统一宿主级执行原语：所有单工具执行（open / run-app）与定时任务流水线步骤（schedule-run）
/// 共用这一条管线：Preflight 前置检查 → 子进程执行 → 事中 RmGetList 句柄归因 → 按 lockPolicy 自愈/清理/停止。
fn run_guarded_step(
    state: &Shared,
    id: &str,
    base_request: &Value,
    spec: &GuardedStepSpec<'_>,
    runtime: &crate::deps::Runtime,
    root: &Path,
    work: &Path,
    log_session: Option<&crate::logs::LogSession>,
) -> Result<GuardedStepOutcome, String> {
    use crate::lock_guard::{self, LockPolicy};

    // 1. Preflight（事前冲突检查）
    if spec.guard_enabled {
        if let Some(conflict) = lock_guard::check_preflight(
            spec.target_paths,
            spec.conflicts,
            spec.tool_id,
            spec.tool_label,
            spec.policy,
            spec.readonly,
            spec.force,
        ) {
            let safe_all = !conflict.locked_processes.is_empty()
                && conflict.locked_processes.iter().all(|p| lock_guard::is_safe_to_auto_kill(p, spec.target_paths, spec.conflicts));
            if spec.policy == LockPolicy::KillAndRetry && safe_all {
                let pids: Vec<u32> = conflict.locked_processes.iter()
                    .filter_map(|p| p["pid"].as_u64().and_then(|n| u32::try_from(n).ok()))
                    .collect();
                if let Some(session) = log_session {
                    session.write_note(&format!(
                        "[LOCK-GUARD] Preflight 检测到占锁进程（PID {:?}），按策略 kill-and-retry 自动结束并继续执行「{}」",
                        pids, spec.tool_label
                    ));
                }
                lock_guard::kill_and_wait_exit(&pids, 5000);
            } else {
                if let Some(session) = log_session {
                    session.write_note(&format!("[LOCK-GUARD] {}", conflict.summary));
                }
                let conflict_json = conflict.to_json();
                return Ok(GuardedStepOutcome {
                    value: lock_conflict_value(&conflict),
                    exit_code: Some(1),
                    ok: false,
                    timed_out: false,
                    force_killed: false,
                    canceled: false,
                    lock_conflict: Some(conflict_json),
                });
            }
        }
    }

    // 2. 执行 + Reactive 事中句柄归因与策略恢复（最多自动自愈 1 轮防死循环）
    let mut recover_lock = spec.initial_recover_lock;
    for attempt in 0..=1u32 {
        let mut req = base_request.clone();
        if recover_lock {
            req["recoverLock"] = json!(true);
        }
        let stem = if attempt == 0 {
            spec.file_prefix.to_owned()
        } else {
            format!("{}-retry-{attempt}", spec.file_prefix)
        };
        let input = work.join(format!("{stem}-request.json"));
        let output = work.join(format!("{stem}-result.json"));
        atomic_json(&input, &req)?;

        let (status, timed_out, force_killed, tail_lines) = run_python_process(
            state, id, runtime, root, &input, &output, spec.timeout_secs, log_session,
        )?;
        let canceled = is_task_canceled(state, id);
        if canceled {
            return Ok(GuardedStepOutcome {
                value: json!({"ok": false, "summary": "已取消", "detail": "已取消", "result": {"failed": true}}),
                exit_code: status.code(),
                ok: false,
                timed_out: false,
                force_killed,
                canceled: true,
                lock_conflict: None,
            });
        }
        if timed_out {
            let msg = format_timeout_msg(None, spec.timeout_secs, force_killed);
            return Ok(GuardedStepOutcome {
                value: json!({"ok": false, "summary": msg, "detail": msg, "result": {"failed": true}}),
                exit_code: status.code(),
                ok: false,
                timed_out: true,
                force_killed,
                canceled: false,
                lock_conflict: None,
            });
        }

        let mut value: Value = match fs::read(&output).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
            Some(v) => v,
            None => {
                let msg = format!("工具没有写回结果，exit={status}");
                json!({"ok": false, "summary": msg, "detail": msg, "tail": tail_lines, "result": {"failed": true}})
            }
        };
        let exit_code = value["exitCode"].as_i64().map(|c| c as i32).or_else(|| status.code());
        let ok = status.success() && value["ok"] == true && value["result"]["failed"] != true;
        if ok {
            if attempt > 0 {
                if let Some(session) = log_session {
                    session.write_note(&format!("[LOCK-GUARD] 「{}」文件锁已自动恢复并续传成功", spec.tool_label));
                }
                if let Some(res) = value["result"].as_object_mut() {
                    res.insert("lockRecovered".into(), json!(true));
                }
            }
            return Ok(GuardedStepOutcome {
                value,
                exit_code,
                ok: true,
                timed_out: false,
                force_killed: false,
                canceled: false,
                lock_conflict: None,
            });
        }

        if !spec.guard_enabled {
            return Ok(GuardedStepOutcome {
                value,
                exit_code,
                ok: false,
                timed_out: false,
                force_killed: false,
                canceled: false,
                lock_conflict: None,
            });
        }

        let entry = {
            let pid_str = base_request["project"]["id"].as_str().unwrap_or("");
            state.model.lock().ok().and_then(|m| m.sessions.get(pid_str).cloned())
        };
        let Some(mut conflict) = lock_guard::diagnose_runtime_conflict(
            &value,
            &tail_lines,
            spec.target_paths,
            spec.conflicts,
            spec.tool_id,
            spec.tool_label,
            spec.policy,
            attempt,
            &base_request["settings"],
            &base_request["project"],
            entry.as_ref(),
        ) else {
            return Ok(GuardedStepOutcome {
                value,
                exit_code,
                ok: false,
                timed_out: false,
                force_killed: false,
                canceled: false,
                lock_conflict: None,
            });
        };

        // 策略分支 1：kill-and-retry（首轮自动自愈）
        if spec.policy == LockPolicy::KillAndRetry && attempt == 0 {
            let safe_all = conflict.locked_processes.iter()
                .all(|p| lock_guard::is_safe_to_auto_kill(p, spec.target_paths, spec.conflicts));
            if safe_all {
                let pids: Vec<u32> = conflict.locked_processes.iter()
                    .filter_map(|p| p["pid"].as_u64().and_then(|n| u32::try_from(n).ok()))
                    .collect();
                if !pids.is_empty() {
                    if let Some(session) = log_session {
                        session.write_note(&format!(
                            "[LOCK-GUARD] 运行时检测到文件锁，按策略 kill-and-retry 结束占锁进程（PID {:?}）并自动解锁续传",
                            pids
                        ));
                    }
                    lock_guard::kill_and_wait_exit(&pids, 5000);
                } else if let Some(session) = log_session {
                    session.write_note("[LOCK-GUARD] 检测到瞬时文件锁（当前无活跃占锁进程），按策略 kill-and-retry 自动解锁续传");
                }
                recover_lock = true;
                continue;
            }
            if let Some(session) = log_session {
                session.write_note("[LOCK-GUARD] 存在未通过安全闸门的占锁进程，已自动降级为 stop");
            }
        }

        // 策略分支 2：cleanup-and-stop（仅当确认已无活跃占锁进程时才做幂等解锁清理）
        if spec.policy == LockPolicy::CleanupAndStop {
            if conflict.locked_processes.is_empty() && conflict.needs_recovery {
                if let Some(session) = log_session {
                    session.write_note("[LOCK-GUARD] 当前已无活跃占锁进程，按策略 cleanup-and-stop 执行解锁清理后停止");
                }
                let mut clean_req = base_request.clone();
                clean_req["recoverLock"] = json!(true);
                clean_req["recoverLockOnly"] = json!(true);
                let clean_in = work.join(format!("{}-cleanup-request.json", spec.file_prefix));
                let clean_out = work.join(format!("{}-cleanup-result.json", spec.file_prefix));
                if atomic_json(&clean_in, &clean_req).is_ok() {
                    let _ = run_python_process(
                        state, id, runtime, root, &clean_in, &clean_out,
                        spec.timeout_secs.min(300), log_session,
                    );
                }
                conflict.summary = format!("{}（已执行解锁清理并停止）", conflict.summary);
            } else if let Some(session) = log_session {
                session.write_note("[LOCK-GUARD] 句柄仍被进程占用，跳过 cleanup 以免二次失败，直接停止");
            }
        }

        // 策略分支 3：stop / 降级 / 重试后仍撞锁 → 返回统一 lockConflict
        if let Some(session) = log_session {
            session.write_note(&format!("[LOCK-GUARD] {}", conflict.summary));
        }
        let conflict_json = conflict.to_json();
        value["ok"] = json!(false);
        value["summary"] = json!(conflict.summary);
        value["detail"] = json!(conflict.summary);
        if !value["result"].is_object() {
            value["result"] = json!({});
        }
        if let Some(res) = value["result"].as_object_mut() {
            res.insert("failed".into(), json!(true));
            res.insert("lockConflict".into(), conflict_json.clone());
        }
        return Ok(GuardedStepOutcome {
            value,
            exit_code: exit_code.or(Some(1)),
            ok: false,
            timed_out: false,
            force_killed: false,
            canceled: false,
            lock_conflict: Some(conflict_json),
        });
    }

    Err("文件锁重试超出上限".into())
}

fn extract_step_error(outcome: &GuardedStepOutcome) -> Value {
    if let Some(err) = outcome.value["result"]["error"].as_object().or_else(|| outcome.value["error"].as_object()) {
        let mut out = err.clone();
        if outcome.lock_conflict.is_some() {
            out.insert("code".into(), json!("FILE_LOCK"));
        }
        return Value::Object(out);
    }
    if let Some(lc) = &outcome.lock_conflict {
        return json!({
            "code": "FILE_LOCK",
            "retryable": true,
            "recoverable": lc["needsRecovery"] == true,
            "detail": lc["summary"].as_str().unwrap_or("文件锁冲突"),
        });
    }
    let detail = outcome.value["summary"]
        .as_str()
        .or_else(|| outcome.value["detail"].as_str())
        .unwrap_or("执行失败");
    json!({
        "code": "EXEC_FAILED",
        "retryable": false,
        "recoverable": false,
        "detail": detail,
    })
}

fn match_on_error_rule<'a>(step: &'a Value, err_code: &str) -> Option<&'a Value> {
    let map = step["onError"].as_object()?;
    map.get(err_code).or_else(|| map.get("*"))
}

fn on_error_action(rule: &Value) -> &str {
    if let Some(s) = rule.as_str() {
        s
    } else {
        rule["action"].as_str().unwrap_or("throw")
    }
}

/// 通用单目标多步骤工具链流水线：工程卡片、快速启动与定时任务三路共用。
/// 每步独立申请/释放并发配额并统一走 `run_guarded_step`（乐观执行 / RmGetList 句柄归因 / lockPolicy 自愈），
/// 支持步骤级 `onError`（throw / ignore / retry / recover）与失败后 `resumeFromStep` 断点续跑。
fn active_occupied_slot_ids(
    projects: &[Value],
    sessions: &crate::occupancy::Board,
    pool_root: &str,
) -> Vec<String> {
    let target_root = crate::domain::normalize_root(pool_root).to_ascii_lowercase();
    let mut ids = Vec::new();
    for p in projects {
        if !target_root.is_empty() {
            let p_root = crate::domain::normalize_root(p["poolRoot"].as_str().unwrap_or("")).to_ascii_lowercase();
            if p_root != target_root {
                continue;
            }
        }
        let pid = p["id"].as_str().unwrap_or("");
        let is_active = sessions.get(pid).is_some_and(|e| e.state == "active");
        let is_claimed = p["claim"].is_object();
        let is_pinned = p["pinnedSlot"] == true;
        if is_active || is_claimed || is_pinned {
            let sid = p["inspection"]["slotId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| p["inspection"]["slot"].as_str().filter(|s| !s.is_empty()))
                .or_else(|| p["slotId"].as_str().filter(|s| !s.is_empty()));
            if let Some(s) = sid {
                if !ids.iter().any(|x| x == s) {
                    ids.push(s.to_owned());
                }
            }
        }
    }
    ids
}

struct VhdxMaintGuard {
    key: String,
}

static ACTIVE_VHDX_MAINT: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

impl Drop for VhdxMaintGuard {
    fn drop(&mut self) {
        if let Some(lock) = ACTIVE_VHDX_MAINT.get() {
            if let Ok(mut set) = lock.lock() {
                set.remove(&self.key);
            }
        }
    }
}

fn acquire_vhdx_maint_guard(
    state: &Shared,
    task_id: &str,
    pool_root: &str,
    branch: &str,
    log_session: Option<&crate::logs::LogSession>,
) -> Result<VhdxMaintGuard, String> {
    let key = format!(
        "{}|{}",
        crate::domain::normalize_root(pool_root).to_ascii_lowercase(),
        branch.trim().to_ascii_lowercase()
    );
    let set_lock = ACTIVE_VHDX_MAINT.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let mut logged_wait = false;
    loop {
        if is_task_canceled(state, task_id) {
            return Err("已取消".into());
        }
        {
            let mut set = set_lock.lock().map_err(|_| "VHDX 维护锁异常")?;
            if set.insert(key.clone()) {
                return Ok(VhdxMaintGuard { key });
            }
        }
        if !logged_wait {
            logged_wait = true;
            let msg = format!("VHDX 母盘维护 · 排队中：等待同分支（{branch}）隐藏母盘维护完成");
            let _ = set_task_status(state, task_id, "queued", &msg, log_session);
            if let Some(session) = log_session {
                session.write_note(&format!("[QUEUE] {msg}"));
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}

fn pool_has_vhdx_section(pool_root: &str) -> bool {
    fs::read_to_string(Path::new(pool_root).join("pool.toml"))
        .is_ok_and(|txt| txt.lines().any(|l| l.trim() == "[vhdx]"))
}

fn execute_pipeline(
    state: &Shared,
    id: &str,
    request: &Value,
    runtime: &crate::deps::Runtime,
    root: &Path,
    work: &Path,
) -> Result<Value, String> {
    let log_session = start_log_session(state, id, request);
    if let Some(session) = &log_session {
        if let Ok(mut m) = state.model.lock() {
            if let Some(task) = m.tasks.get_mut(id) {
                task["logId"] = json!(session.run_id);
                task["logPath"] = json!(session.rel_path);
            }
        }
    }
    if request["emptySet"] == true {
        let msg = "关联项目集未命中任何工程，已跳过";
        if let Some(session) = log_session {
            session.write_note(&format!("[SKIP] {msg}"));
            session.finish("succeeded", Some(0), msg, None, None);
        }
        return Ok(json!({"ok": true, "summary": msg, "result": {"steps": [], "failed": false}}));
    }
    let steps = request["steps"].as_array().cloned().unwrap_or_default();
    if steps.is_empty() {
        let msg = "工具链未配置任何执行步骤";
        if let Some(session) = log_session { session.finish("succeeded", Some(0), msg, None, None); }
        return Ok(json!({"ok": true, "summary": msg, "result": {"steps": [], "failed": false}}));
    }

    let fail_fast = request["failFast"].as_bool().unwrap_or(true);
    let schedule_mode = request["scheduleMode"] == true
        || (request["action"] == "tool" && request["toolId"] == "schedule-run");
    let chain_profile_timeout = request["profile"]["timeoutSec"]
        .as_u64()
        .or_else(|| {
            request["scheduleToolId"].as_str().and_then(|cid| {
                request["settings"]["apps"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|a| a["id"].as_str() == Some(cid))
                    .and_then(|a| a["timeoutSec"].as_u64())
            })
        });
    let chain_default_timeout = resolve_timeout_secs(
        request["timeoutSec"].as_u64(),
        chain_profile_timeout,
        MAX_TOOL_TIMEOUT_SECS,
    );
    let target_paths = state
        .model
        .lock()
        .map(|m| crate::lock_guard::request_target_paths(&m, request))
        .unwrap_or_default();
    let total = steps.len();
    let resume_from = request["resumeFromStep"]
        .as_u64()
        .map(|n| (n as usize).min(total.saturating_sub(1)))
        .unwrap_or(0);
    if resume_from > 0 {
        if let Some(session) = &log_session {
            session.write_note(&format!(
                "[CHAIN] 断点续跑：跳过已完成的前 {} 步，从步骤 {}/{} 继续执行",
                resume_from,
                resume_from + 1,
                total
            ));
        }
    }

    let mut summaries: Vec<String> = Vec::new();
    let mut step_results: Vec<Value> = Vec::new();
    let mut last_lock_conflict: Option<Value> = None;
    let mut last_error: Option<Value> = None;
    let mut failed_step_index: Option<usize> = None;
    let mut last_placement: Option<Value> = None;
    let mut last_inspection: Option<Value> = None;
    let mut all_ok = true;
    let mut canceled_midway = false;

    // 隐藏 VHDX 母盘维护：计划任务对池化工程执行时，自动切换为母盘/增量层维护并在收尾保证封锁 +R 与恢复跟随子盘。
    // `_vhdx_maint_guard` 持有至 `vhdx-base-maintain-end` 结束后再释放，彻底串行化同 (poolRoot, branch) 的母盘维护。
    let mut _vhdx_maint_guard: Option<VhdxMaintGuard> = None;
    let mut vhdx_maint: Option<Value> = None;
    if schedule_mode && request["usesPool"] == true {
        let pool_root_str = request["project"]["poolRoot"].as_str().unwrap_or("");
        let branch_str = request["project"]["branch"].as_str().unwrap_or("");
        let link_name_str = request["project"]["linkName"].as_str().unwrap_or("");
        if !pool_root_str.is_empty() && !branch_str.is_empty() && pool_has_vhdx_section(pool_root_str) {
            match acquire_vhdx_maint_guard(state, id, pool_root_str, branch_str, log_session.as_ref()) {
                Ok(g) => _vhdx_maint_guard = Some(g),
                Err(_) => canceled_midway = true,
            }
            let _maint_permit = if !canceled_midway {
                match acquire_for_task(
                    state,
                    id,
                    &["svn-io".to_owned()],
                    Some("VHDX 母盘维护准备"),
                    log_session.as_ref(),
                ) {
                    Ok(p) => Some(p),
                    Err(_) => {
                        canceled_midway = true;
                        None
                    }
                }
            } else {
                None
            };
            if !canceled_midway {
                let target_pool_norm = crate::domain::normalize_root(pool_root_str).to_ascii_lowercase();
                let occupied_slot_ids = state
                    .model
                    .lock()
                    .map(|m| {
                        let hydrated: Vec<Value> = m.projects
                            .iter()
                            .filter(|p| {
                                crate::domain::normalize_root(p["poolRoot"].as_str().unwrap_or(""))
                                    .to_ascii_lowercase() == target_pool_norm
                            })
                            .map(|p| crate::domain::hydrate_project_with(&m, p, false))
                            .collect();
                        active_occupied_slot_ids(&hydrated, &m.sessions, pool_root_str)
                    })
                    .unwrap_or_default();
                let begin_req = json!({
                    "action": "vhdx-base-maintain-begin",
                    "poolRoot": pool_root_str,
                    "branch": branch_str,
                    "linkName": link_name_str,
                    "occupiedSlotIds": occupied_slot_ids,
                    "ownerPid": std::process::id(),
                    "settings": request["settings"],
                    "project": {"id": format!("vhdx-maint:{id}"), "origin": "tool"},
                });
                match run_sync_action(state, begin_req, 600) {
                    Ok(res) => {
                        if res["useVhdxBase"] == true {
                            if let Some(session) = &log_session {
                                session.write_note(&format!(
                                    "[VHDX] 隐藏母盘维护模式（base={}, mode={}, mount={}）",
                                    res["baseKey"].as_str().unwrap_or(""),
                                    res["mode"].as_str().unwrap_or(""),
                                    res["mountPath"].as_str().unwrap_or(""),
                                ));
                                if let Some(skipped) = res["skippedFollowers"].as_array().filter(|a| !a.is_empty()) {
                                    let desc = skipped.iter()
                                        .map(|s| format!("{}({})", s["slotId"].as_str().unwrap_or("?"), s["reason"].as_str().unwrap_or("?")))
                                        .collect::<Vec<_>>()
                                        .join(", ");
                                    session.write_note(&format!("[VHDX] 跳过跟随子盘：{desc}"));
                                }
                            }
                            vhdx_maint = Some(res);
                        }
                    }
                    Err(err) => {
                        all_ok = false;
                        let msg = format!("VHDX 隐藏母盘维护准备失败：{err}");
                        if let Some(session) = &log_session {
                            session.write_note(&format!("[VHDX][ERR] {msg}"));
                        }
                        summaries.push(msg);
                    }
                }
            }
        }
    }
    let vhdx_override_root = vhdx_maint.as_ref().and_then(|v| v["mountPath"].as_str()).map(str::to_owned);

    if all_ok && !canceled_midway {
    for (idx, step) in steps.iter().enumerate() {
        if idx < resume_from {
            let sid = crate::chains::step_id(step).unwrap_or("");
            let slabel = request["settings"]["apps"].as_array().into_iter().flatten()
                .find(|a| a["id"].as_str() == Some(sid))
                .and_then(|a| a["label"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(sid);
            step_results.push(json!({"index": idx, "id": sid, "label": slabel, "ok": true, "skipped": true, "summary": "已跳过（断点续跑）"}));
            continue;
        }
        if is_task_canceled(state, id) {
            canceled_midway = true;
            break;
        }
        let step_tool_id = crate::chains::step_id(step).unwrap_or("");
        let step_profile = request["settings"]["apps"].as_array().into_iter().flatten()
            .find(|a| a["id"].as_str() == Some(step_tool_id));
        let step_label = step_profile
            .and_then(|a| a["label"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(step_tool_id)
            .to_owned();
        let step_keys = crate::concurrency::keys_for_app_id(&request["settings"], step_tool_id);
        let step_conflicts = crate::lock_guard::conflict_processes_of_profile(step_profile);
        let step_policy = crate::lock_guard::effective_policy(
            step_profile,
            step["lockPolicy"].as_str().or_else(|| request["lockPolicy"].as_str()),
        );
        let step_readonly = step_profile.is_some_and(|p| p["readonly"].as_bool() == Some(true))
            || crate::lock_guard::is_readonly_params(
                &step["literal"],
                step["params"].as_str().unwrap_or(""),
            );
        let step_timeout = resolve_timeout_secs(
            step["timeoutSec"]
                .as_u64()
                .or_else(|| step_profile.and_then(|p| p["timeoutSec"].as_u64())),
            Some(chain_default_timeout),
            MAX_TOOL_TIMEOUT_SECS,
        );
        let prefix = format!("步骤 {}/{} ({step_label})", idx + 1, total);

        let _permit = match acquire_for_task(state, id, &step_keys, Some(&prefix), log_session.as_ref()) {
            Ok(p) => p,
            Err(_) => {
                canceled_midway = true;
                break;
            }
        };

        let running_msg = format!("步骤 {}/{} · {}", idx + 1, total, step_label);
        if set_task_status(state, id, "working", &running_msg, log_session.as_ref()).is_err() {
            canceled_midway = true;
            break;
        }
        if let Some(session) = &log_session {
            let key_hint = if step_keys.is_empty() { String::new() } else { format!(" [配额: {}]", step_keys.join(", ")) };
            let chain_hint = step["chainPath"].as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" › "))
                .filter(|s| !s.is_empty())
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            session.write_note(&format!("─── 步骤 {}/{} · {}{}{} ───", idx + 1, total, step_label, chain_hint, key_hint));
        }

        let (live_project, live_target_paths) = state.model.lock().map(|m| {
                    let pid = request["project"]["id"].as_str().unwrap_or("");
            let proj = if !pid.is_empty() {
                m.projects.iter().find(|p| p["id"].as_str() == Some(pid)).cloned()
                    .unwrap_or_else(|| request["project"].clone())
            } else {
                request["project"].clone()
            };
            let paths = if let Some(ref mpath) = vhdx_override_root {
                vec![mpath.clone()]
            } else {
                let mut probe_req = request.clone();
                probe_req["project"] = proj.clone();
                let p = crate::lock_guard::request_target_paths(&m, &probe_req);
                if p.is_empty() { target_paths.clone() } else { p }
            };
            (proj, paths)
        }).unwrap_or_else(|_| {
            let paths = vhdx_override_root.as_ref().map(|p| vec![p.clone()]).unwrap_or_else(|| target_paths.clone());
            (request["project"].clone(), paths)
        });

        let mut step_req = json!({
            "action": "chain-step",
            "settings": request["settings"],
            "project": live_project,
            "projectRoot": vhdx_override_root.as_deref().map(|s| json!(s)).unwrap_or_else(|| request["projectRoot"].clone()),
            "step": step,
            "scheduleMode": schedule_mode,
            "approvedSlot": if idx == resume_from { request["approvedSlot"].clone() } else { Value::Null },
            "approvedPath": if idx == resume_from { request["approvedPath"].clone() } else { Value::Null },
            "force": request["force"] == true,
            "recoverLock": request["recoverLock"] == true && idx == resume_from,
            "recoverLockOnly": request["recoverLockOnly"] == true && idx == resume_from,
            "trackedPids": request["trackedPids"],
        });
        if request["set"].is_object() {
            step_req["set"] = request["set"].clone();
        }

        let mut retry_count: u64 = 0;
        let mut caught_ignored = false;
        let outcome = loop {
            let file_prefix = if retry_count == 0 {
                format!("step-{idx}")
            } else {
                format!("step-{idx}-oe-{retry_count}")
            };
            let spec = GuardedStepSpec {
                guard_enabled: true,
                tool_id: step_tool_id,
                tool_label: &step_label,
                conflicts: &step_conflicts,
                target_paths: &live_target_paths,
                policy: step_policy,
                readonly: step_readonly,
                force: request["force"] == true,
                initial_recover_lock: (request["recoverLock"] == true && idx == resume_from) || retry_count > 0,
                timeout_secs: step_timeout,
                file_prefix: &file_prefix,
            };

            let res = match run_guarded_step(
                state, id, &step_req, &spec, runtime, root, work, log_session.as_ref(),
            ) {
                Ok(o) => o,
                Err(e) => {
                    break Err(e);
                }
            };
            if res.ok || res.canceled || res.timed_out || res.value["result"]["placement"].is_object() {
                break Ok(res);
            }
            let err_obj = extract_step_error(&res);
            let err_code = err_obj["code"].as_str().unwrap_or("EXEC_FAILED");
            let Some(rule) = match_on_error_rule(step, err_code) else {
                break Ok(res);
            };
            let action = on_error_action(rule);
            let max_retries = rule["maxRetries"].as_u64().unwrap_or(1).clamp(1, 3);
            match action {
                "ignore" => {
                    if let Some(session) = &log_session {
                        session.write_note(&format!("[CHAIN-CATCH] 步骤「{step_label}」命中 onError[{err_code}]=ignore，已捕获并继续后续步骤"));
                    }
                    caught_ignored = true;
                    break Ok(res);
                }
                "retry" if retry_count < max_retries => {
                    retry_count += 1;
                    if let Some(session) = &log_session {
                        session.write_note(&format!("[CHAIN-CATCH] 步骤「{step_label}」命中 onError[{err_code}]=retry，第 {retry_count}/{max_retries} 次原地重试"));
                    }
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    continue;
                }
                "recover" if retry_count < max_retries => {
                    retry_count += 1;
                    let rec_id = rule["toolId"].as_str().unwrap_or("");
                    let rec_profile = request["settings"]["apps"].as_array().into_iter().flatten()
                        .find(|a| a["id"].as_str() == Some(rec_id));
                    let rec_label = rec_profile
                        .and_then(|a| a["label"].as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(rec_id);
                    if let Some(session) = &log_session {
                        session.write_note(&format!("[CHAIN-CATCH] 步骤「{step_label}」命中 onError[{err_code}]=recover，先执行补偿工具「{rec_label}」再第 {retry_count}/{max_retries} 次重试"));
                    }
                    let mut rec_step = json!({"id": rec_id});
                    if rule["literal"].is_object() {
                        rec_step["literal"] = rule["literal"].clone();
                    }
                    if let Some(p) = rule["params"].as_str().filter(|s| !s.is_empty()) {
                        rec_step["params"] = json!(p);
                    }
                    let mut rec_req = step_req.clone();
                    rec_req["step"] = rec_step;
                    rec_req["recoverLock"] = json!(false);
                    let rec_prefix = format!("step-{idx}-rec-{retry_count}");
                    let rec_spec = GuardedStepSpec {
                        guard_enabled: false,
                        tool_id: rec_id,
                        tool_label: rec_label,
                        conflicts: &[],
                        target_paths: &live_target_paths,
                        policy: crate::lock_guard::LockPolicy::Stop,
                        readonly: false,
                        force: true,
                        initial_recover_lock: false,
                        timeout_secs: step_timeout.min(600),
                        file_prefix: &rec_prefix,
                    };
                    let rec_out = run_guarded_step(
                        state, id, &rec_req, &rec_spec, runtime, root, work, log_session.as_ref(),
                    );
                    if let Ok(ro) = rec_out {
                        if ro.ok {
                            continue;
                        }
                    }
                    if let Some(session) = &log_session {
                        session.write_note(&format!("[CHAIN-CATCH] 补偿工具「{rec_label}」未成功，向上抛出原异常 {err_code}"));
                    }
                    break Ok(res);
                }
                _ => break Ok(res),
            }
        };

        let outcome = match outcome {
            Ok(o) => o,
            Err(e) => {
                all_ok = false;
                failed_step_index = Some(idx);
                let msg = format!("{step_label}：{e}");
                if let Some(session) = &log_session { session.write_note(&format!("[ERR] {msg}")); }
                summaries.push(msg);
                step_results.push(json!({"index": idx, "id": step_tool_id, "label": step_label, "ok": false, "summary": e}));
                if fail_fast {
                    if let Some(session) = &log_session {
                        session.write_note(&format!("[CHAIN] 步骤 {}/{} 失败，已停止后续步骤", idx + 1, total));
                    }
                    break;
                }
                continue;
            }
        };

        if outcome.canceled {
            canceled_midway = true;
            break;
        }
        if outcome.timed_out {
            all_ok = false;
            failed_step_index = Some(idx);
            let msg = format_timeout_msg(Some(&step_label), step_timeout, outcome.force_killed);
            if let Some(session) = &log_session { session.write_note(&format!("[ERR] {msg}")); }
            summaries.push(msg.clone());
            step_results.push(json!({"index": idx, "id": step_tool_id, "label": step_label, "ok": false, "summary": msg}));
            break;
        }

        let step_ok = outcome.ok || caught_ignored;
        let step_err = if outcome.ok { None } else { Some(extract_step_error(&outcome)) };
        let val = outcome.value;
        if val["result"]["placement"].is_object() {
            last_placement = Some(val["result"]["placement"].clone());
        }
        if val["result"]["inspection"].is_object() {
            last_inspection = Some(val["result"]["inspection"].clone());
        }

        let item_summary = if caught_ignored {
            format!("{}（已按 onError 忽略）", val["summary"].as_str().unwrap_or("执行失败"))
        } else if let Some(ref lc) = outcome.lock_conflict {
            last_lock_conflict = Some(lc.clone());
            lc["summary"].as_str().unwrap_or("文件锁冲突").to_owned()
        } else {
            val["summary"].as_str()
                .or_else(|| val["detail"].as_str())
                .unwrap_or(if step_ok { "完成" } else { "失败" })
                .to_owned()
        };
        if !step_ok {
            all_ok = false;
            failed_step_index = Some(idx);
            if let Some(e) = &step_err {
                last_error = Some(e.clone());
            }
        }
        summaries.push(format!("{step_label}：{item_summary}"));
        let mut entry = json!({
            "index": idx,
            "id": step_tool_id,
            "label": step_label,
            "ok": step_ok,
            "summary": item_summary,
        });
        if caught_ignored {
            entry["ignored"] = json!(true);
        }
        if let Some(lc) = outcome.lock_conflict {
            entry["lockConflict"] = lc;
        }
        if let Some(e) = step_err {
            entry["error"] = e;
        }
        step_results.push(entry);

        // 需要用户确认槽位放置或 failFast 下步骤失败时立即停止后续步骤。
        if last_placement.is_some() || (!step_ok && fail_fast) {
            if !step_ok && last_placement.is_none() && idx + 1 < total {
                if let Some(session) = &log_session {
                    session.write_note(&format!("[CHAIN] 步骤 {}/{} 失败，已停止后续步骤（重试时可从此步续跑）", idx + 1, total));
                }
            }
            break;
        }
        // `_permit` 在此处 drop：立即归还当前步骤占用的并发配额 key 并唤醒其他工程！
    }
    }

    if let Some(maint) = vhdx_maint.take() {
        let maint_ok = all_ok && !canceled_midway && !is_task_canceled(state, id);
        let end_req = json!({
            "action": "vhdx-base-maintain-end",
            "baseStore": maint["baseStore"],
            "ok": maint_ok,
            "detachedFollowers": maint["detachedFollowers"],
            "settings": request["settings"],
            "project": {"id": format!("vhdx-maint-end:{id}"), "origin": "tool"},
        });
        match run_sync_action(state, end_req, 300) {
            Ok(resp) => {
                if let Some(session) = &log_session {
                    session.write_note(&format!("[VHDX] {}", resp["summary"].as_str().unwrap_or("隐藏母盘维护已收尾")));
                }
            }
            Err(err) => {
                all_ok = false;
                if let Some(session) = &log_session {
                    session.write_note(&format!("[VHDX][ERR] 隐藏母盘维护收尾失败：{err}"));
                }
            }
        }
    }
    drop(_vhdx_maint_guard);

    if canceled_midway || is_task_canceled(state, id) {
        if let Some(session) = log_session { session.finish("canceled", None, "已取消", None, None); }
        return Err("已取消".into());
    }
    let summary = if all_ok {
        let (_, tool_label, _, _) = task_tool_meta(request);
        format!("{tool_label} 完成（共 {} 步）", step_results.len())
    } else if let Some(last_err) = summaries.last() {
        last_err.clone()
    } else {
        "工具链执行失败".into()
    };
    let fin_state = if all_ok { "succeeded" } else { "failed" };
    if let Some(session) = log_session {
        session.finish(fin_state, Some(if all_ok { 0 } else { 1 }), &summary, None, None);
    }
    let mut result_body = json!({
        "steps": step_results,
        "failed": !all_ok,
    });
    if let Some(lc) = last_lock_conflict {
        result_body["lockConflict"] = lc;
    }
    if let Some(err) = last_error {
        result_body["error"] = err;
    }
    if let Some(fidx) = failed_step_index {
        result_body["failedStepIndex"] = json!(fidx);
    }
    if let Some(pl) = last_placement {
        result_body["placement"] = pl;
    }
    if let Some(insp) = last_inspection {
        result_body["inspection"] = insp;
    }
    Ok(json!({
        "ok": true,
        "summary": summary,
        "result": result_body,
    }))
}

fn execute(state: &Shared, id: &str, request: &Value) -> Result<Value, String> {
    let mut request = request.clone();
    // 收工复核与占用跟踪同口径：用实时观测判断工程是否仍被使用；trackedPids 只带上已观测到的真实会话 pid。
    let (settings_snap, card, paths, entry, tracked) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let pid = request["project"]["id"].as_str().unwrap_or("");
        let entry = m.sessions.get(pid).cloned();
        let card = m.projects.iter().find(|p| p["id"].as_str() == Some(pid))
            .map(|p| crate::domain::hydrate_project(&m, p))
            .unwrap_or_else(|| request["project"].clone());
        let paths = crate::activity::project_paths(&card);
        let tracked: Vec<u32> = entry.as_ref().map(|e| e.sessions.iter()
            .filter(|s| s.pid > 0 && s.via != "launching")
            .map(|s| s.pid).collect()).unwrap_or_default();
        (m.settings.clone(), card, paths, entry, tracked)
    };
    if request["action"] == "finish" {
        crate::occupancy::assert_closed(&settings_snap, &card, &paths, entry)?;
    }
    let root = std::path::PathBuf::from(request["settings"]["runtime"]["toolsetRoot"].as_str().ok_or("未配置 FiLauncher")?);
    request["trackedPids"] = json!(tracked);
    if !root.join("toolset.py").is_file() {
        return Err("FiLauncher 目录不可用，请在设置中配置".into());
    }
    // 启动前现场检查依赖：缺失时不写请求、不启动 Python，也就不会建立工程保护。
    let needs = crate::deps::needs(&request);
    let (prepared, statuses) = crate::deps::prepare(&state.home, &request["settings"], &needs);
    if let Ok(mut m) = state.model.lock() { m.deps.checked.extend(statuses); }
    let runtime = prepared?;
    request["settings"]["runtime"]["python"] = json!(runtime.python.to_string_lossy());
    if let Some(node) = &runtime.node { request["settings"]["runtime"]["node"] = json!(node.to_string_lossy()); }
    // 设置留空时也写入实际使用的内置引擎路径，Python 与 Launcher 读写的始终是同一份池引擎。
    let (entry, _) = crate::deps::pool_entry(&request["settings"]);
    request["settings"]["runtime"]["poolEntry"] = json!(entry.to_string_lossy());
    // 工具目录随当前工具 id 注入：扫描本地工具源缓存，把清单随 settings 交给 Python，
    // 由 launch_plan 按 profile.id 取 path 填 {toolDir}，避免全局 settings.toolDir 为空。
    request["settings"]["toolSourceTools"] = json!(crate::tool_source::scan_merged(&state.home, &request["settings"]));
    let request = &request;
    let root = root.as_path();
    let work = state.home.join("requests").join(id);
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;

    // 工具链与定时任务统一走单目标多步骤流水线：每步独立申请/释放并发配额，并共用锁守卫原语。
    if request["pipeline"] == true {
        return execute_pipeline(state, id, request, &runtime, root, &work);
    }

    // 命令行工具与维护任务创建集中落盘的流式日志会话；GUI 启动与只读核验不产生日志文件。
    let log_session = start_log_session(state, id, request);
    if let Some(session) = &log_session {
        if let Ok(mut m) = state.model.lock() {
            if let Some(task) = m.tasks.get_mut(id) {
                task["logId"] = json!(session.run_id);
                task["logPath"] = json!(session.rel_path);
            }
        }
    }

    // 重任务与工具执行按并发配额排队（超额自动等待，排队期间随时可取消）。
    let _permit = if should_throttle(request["action"].as_str().unwrap_or("")) {
        let keys = request_concurrency_keys(request);
        match acquire_for_task(state, id, &keys, None, log_session.as_ref()) {
            Ok(p) => Some(p),
            Err(msg) => {
                if let Some(session) = log_session { session.finish("canceled", None, &msg, None, None); }
                return Err(msg);
            }
        }
    } else {
        None
    };

    // Persist before spawning: a storage failure must not orphan a tool process.
    if let Err(err) = set_task_status(state, id, "working", "正在执行", log_session.as_ref()) {
        if let Some(session) = log_session {
            let fin = if err == "已取消" { "canceled" } else { "failed" };
            session.finish(fin, None, &err, None, None);
        }
        return Err(err);
    }

    let max_timeout = if request["action"].as_str() == Some("slot-purge") { 86400 } else { MAX_TOOL_TIMEOUT_SECS };
    let guard_enabled = matches!(request["action"].as_str(), Some("open" | "run-app"));
    let profile = if request["profile"].is_object() { Some(&request["profile"]) } else { None };
    let timeout_secs = resolve_timeout_secs(
        request["timeoutSec"].as_u64(),
        profile.and_then(|p| p["timeoutSec"].as_u64()),
        max_timeout,
    );
    let (tool_id, tool_label, _, _) = task_tool_meta(request);
    let conflicts = if guard_enabled { crate::lock_guard::conflict_processes_of_profile(profile) } else { vec![] };
    let target_paths = if guard_enabled {
        state.model.lock().map(|m| crate::lock_guard::request_target_paths(&m, request)).unwrap_or_default()
    } else {
        vec![]
    };
    let policy = crate::lock_guard::effective_policy(profile, request["lockPolicy"].as_str());
    let readonly = crate::lock_guard::is_readonly_invocation(request);
    let spec = GuardedStepSpec {
        guard_enabled,
        tool_id: &tool_id,
        tool_label: &tool_label,
        conflicts: &conflicts,
        target_paths: &target_paths,
        policy,
        readonly,
        force: request["force"] == true,
        initial_recover_lock: request["recoverLock"] == true,
        timeout_secs,
        file_prefix: "run",
    };

    let outcome = match run_guarded_step(
        state, id, request, &spec, &runtime, root, &work, log_session.as_ref(),
    ) {
        Ok(o) => o,
        Err(msg) => {
            if let Some(session) = log_session { session.finish("failed", None, &msg, None, None); }
            return Err(msg);
        }
    };

    if outcome.canceled {
        if let Some(session) = log_session { session.finish("canceled", outcome.exit_code, "已取消", None, None); }
        return Err("已取消".into());
    }
    if outcome.timed_out {
        let msg = format_timeout_msg(None, timeout_secs, outcome.force_killed);
        if let Some(session) = log_session { session.finish("failed", outcome.exit_code, &msg, None, None); }
        return Err(msg);
    }

    let mut value = outcome.value;
    let cmd_ov = value["result"]["plan"]["commandLine"].as_str().map(str::to_owned);
    let cwd_ov = value["result"]["plan"]["cwd"].as_str().map(str::to_owned);
    let summary = value["summary"].as_str().or_else(|| value["detail"].as_str())
        .unwrap_or(if outcome.ok { "操作完成" } else { "工具执行失败" })
        .to_owned();
    if let Some(session) = log_session {
        let fin_state = if outcome.ok { "succeeded" } else { "failed" };
        session.finish(fin_state, outcome.exit_code, &summary, cmd_ov, cwd_ov);
    }
    if outcome.lock_conflict.is_some() {
        // 统一返回 Ok(value) 且 result.failed = true，让任务状态记为 failed 的同时完整保留 lockConflict 供前端交互。
        return Ok(value);
    }
    if !outcome.ok {
        return Err(value["detail"].as_str().or_else(|| value["summary"].as_str()).unwrap_or("工具执行失败").into());
    }

    // 脱离启动轨道（detach / terminal / directory）：
    // 此处 run_python_process 已完全退出且 ProcessJob 已释放，由 Rust 宿主直接零 Job Object 拉起目标进程。
    if value["result"]["deferredLaunch"] == true {
        let plan = value["result"]["plan"].clone();
        let spawned = crate::spawn::spawn_plan(&plan, runtime.path_env().as_deref())?;
        if let Some(res_obj) = value["result"].as_object_mut() {
            res_obj.remove("deferredLaunch");
            res_obj.insert("pid".into(), json!(spawned.pid));
            if let Some(meta) = res_obj.remove("sessionMeta").filter(|v| v.is_object()) {
                res_obj.insert("session".into(), json!({
                    "pid": spawned.pid,
                    "launchedAt": spawned.launched_at,
                    "executable": meta["executable"].as_str().unwrap_or(""),
                    "holdId": meta["holdId"].as_str().unwrap_or(""),
                    "paths": meta["paths"],
                    "appId": meta["appId"].as_str().unwrap_or(""),
                    "windowMatch": meta["windowMatch"].as_str().unwrap_or(""),
                }));
            }
        }
    }
    Ok(value)
}

/// 30 秒内存缓存：按 (providerId, providerParams, projectId) 缓存动态参数候选，避免重复拉起脚本。
fn options_cache() -> &'static std::sync::Mutex<BTreeMap<String, (Instant, Value)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, (Instant, Value)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(BTreeMap::new()))
}

fn read_capped_text(path: &std::path::Path, max_bytes: usize) -> String {
    let Ok(bytes) = fs::read(path) else { return String::new(); };
    if bytes.len() <= max_bytes {
        return crate::logs::decode_line(&bytes);
    }
    let slice = &bytes[bytes.len() - max_bytes..];
    crate::logs::decode_line(slice)
}

fn stderr_tail_lines(stderr: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = stderr.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}

/// 同步执行一次 Python launcher-action（不进入任务队列、不与父工具链互斥死锁），
/// 供 `/api/projects/{id}/switch-branch`、`/sync-branch` 等同步引擎原语调用。
pub fn run_sync_action(state: &Shared, mut request: Value, timeout_secs: u64) -> Result<Value, String> {
    let action = request["action"].as_str().unwrap_or("").to_owned();
    let is_vhdx = action.starts_with("vhdx-");
    let pool_id = request["poolId"].as_str().unwrap_or("").to_owned();
    let pool_root = request["poolRoot"].as_str().unwrap_or("").to_owned();
    let req_slot = request["slot"].as_str().unwrap_or("").to_owned();
    let req_base = request["baseKey"].as_str().unwrap_or("").to_owned();
    let req_child = request["child"].as_str().unwrap_or("").to_owned();
    let audit_source = request["auditSource"].as_str().unwrap_or("sync").to_owned();

    let root = std::path::PathBuf::from(request["settings"]["runtime"]["toolsetRoot"].as_str().ok_or("未配置 FiLauncher")?);
    if !root.join("toolset.py").is_file() {
        return Err("FiLauncher 目录不可用，请在设置中配置".into());
    }
    let needs = crate::deps::needs(&request);
    let (prepared, _) = crate::deps::prepare(&state.home, &request["settings"], &needs);
    let runtime = prepared?;
    request["settings"]["runtime"]["python"] = json!(runtime.python.to_string_lossy());
    if let Some(node) = &runtime.node { request["settings"]["runtime"]["node"] = json!(node.to_string_lossy()); }
    let (entry, _) = crate::deps::pool_entry(&request["settings"]);
    request["settings"]["runtime"]["poolEntry"] = json!(entry.to_string_lossy());
    request["settings"]["toolSourceTools"] = json!(crate::tool_source::scan_merged(&state.home, &request["settings"]));

    let work = state.home.join("requests").join(format!("sync-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let input = work.join("request.json");
    let output = work.join("result.json");
    let stdout_path = work.join("stdout.log");
    let stderr_path = work.join("stderr.log");
    let cleanup = || { let _ = fs::remove_dir_all(&work); };
    if let Err(e) = atomic_json(&input, &request) { cleanup(); return Err(e); }

    let stdout_file = fs::File::create(&stdout_path).ok();
    let stderr_file = fs::File::create(&stderr_path).ok();
    let mut command = Command::new(&runtime.python);
    command.args([
        std::ffi::OsStr::new("-X"), std::ffi::OsStr::new("utf8"),
        root.join("toolset.py").as_os_str(), std::ffi::OsStr::new("launcher-action"),
        std::ffi::OsStr::new("--project-root"), root.as_os_str(),
        std::ffi::OsStr::new("--request-file"), input.as_os_str(),
        std::ffi::OsStr::new("--result-json"), output.as_os_str(),
    ]);
    command.current_dir(&root)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("FILAUNCHER_DATA_DIR", &state.home)
        .stdin(Stdio::null())
        .stdout(stdout_file.map(Stdio::from).unwrap_or_else(Stdio::null))
        .stderr(stderr_file.map(Stdio::from).unwrap_or_else(Stdio::null));
    if let Some(path) = runtime.path_env() { command.env("PATH", path); }
    configure_child_command(&mut command);

    let mut process = match command.spawn() {
        Ok(child) => {
            let job = crate::logs::ProcessJob::attach(child.id());
            ToolProcess(child, job)
        }
        Err(e) => { cleanup(); return Err(format!("无法启动引擎动作：{e}")); }
    };
    let started = Instant::now();
    let timeout = Duration::from_secs(timeout_secs.max(10));
    let status = loop {
        match process.0.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() > timeout {
                    terminate(&mut process.0);
                    let duration_ms = started.elapsed().as_millis() as u64;
                    let stdout_text = read_capped_text(&stdout_path, 256 * 1024);
                    let stderr_text = read_capped_text(&stderr_path, 256 * 1024);
                    let err_msg = format!("引擎动作执行超时（超过 {timeout_secs} 秒）");
                    cleanup();
                    if is_vhdx {
                        let meta = crate::logs::StartMeta {
                            task_id: format!("sync-{}", uuid::Uuid::new_v4().simple()),
                            tool_id: action.clone(),
                            tool_label: action.clone(),
                            action: action.clone(),
                            project_id: request["project"]["id"].as_str().unwrap_or("").to_owned(),
                            target: if !req_slot.is_empty() { req_slot.clone() } else if !req_base.is_empty() { req_base.clone() } else { pool_id.clone() },
                            target_path: pool_root.clone(),
                            command: format!("toolset.py launcher-action ({action})"),
                            cwd: root.to_string_lossy().into_owned(),
                            rerun: None,
                        };
                        let log_ref = crate::logs::write_oneshot_log(state, &meta, "failed", None, &err_msg, duration_ms, &stdout_text, &stderr_text).ok();
                        crate::logs::record_vhdx_event(state, json!({
                            "source": audit_source,
                            "action": action,
                            "poolId": pool_id,
                            "poolRoot": pool_root,
                            "slot": req_slot,
                            "baseKey": req_base,
                            "child": req_child,
                            "durationMs": duration_ms,
                            "ok": false,
                            "summary": err_msg,
                            "error": err_msg,
                            "stderrTail": stderr_tail_lines(&stderr_text, 20),
                            "logId": log_ref.as_ref().map(|(id, _)| id.clone()),
                            "logRelPath": log_ref.as_ref().map(|(_, p)| p.clone()),
                        }));
                    }
                    return Err(err_msg);
                }
                thread::sleep(Duration::from_millis(80));
            }
            Err(e) => { cleanup(); return Err(e.to_string()); }
        }
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    let raw = fs::read(&output);
    let stdout_text = read_capped_text(&stdout_path, 256 * 1024);
    let stderr_text = read_capped_text(&stderr_path, 256 * 1024);
    let stderr_tail = stderr_tail_lines(&stderr_text, 20);
    cleanup();

    let parsed: Result<Value, String> = match raw {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(_) => {
            let mut msg = format!("引擎动作未返回结果，exit={status}");
            if !stderr_tail.is_empty() {
                msg.push_str(&format!("\n{stderr_tail}"));
            }
            Err(msg)
        }
    };

    let (ok, value_opt, err_opt) = match parsed {
        Ok(val) => {
            if !status.success() || val["ok"] != true {
                let err_msg = val["detail"].as_str().or_else(|| val["summary"].as_str()).unwrap_or("引擎动作执行失败").to_owned();
                (false, Some(val), Some(err_msg))
            } else {
                (true, Some(val), None)
            }
        }
        Err(e) => (false, None, Some(e)),
    };

    if is_vhdx && !(action == "vhdx-base-list" && ok) {
        let res_obj = value_opt.as_ref().map(|v| &v["result"]);
        let remounted_len = res_obj.and_then(|r| r["remounted"].as_array()).map(|a| a.len()).unwrap_or(0);
        let errors_len = res_obj.and_then(|r| r["errors"].as_array()).map(|a| a.len()).unwrap_or(0);
        let need_oneshot = !ok
            || (action == "vhdx-reconcile-mounts" && (remounted_len > 0 || errors_len > 0 || !stderr_tail.is_empty()))
            || matches!(action.as_str(), "vhdx-slot-reset" | "vhdx-base-delete" | "vhdx-child-destroy" | "vhdx-base-meta");
        let summary_text = err_opt.clone()
            .or_else(|| value_opt.as_ref().and_then(|v| v["summary"].as_str().or_else(|| v["result"]["summary"].as_str()).map(str::to_owned)))
            .unwrap_or_else(|| if ok { "完成".into() } else { "失败".into() });
        let slot_val = res_obj.and_then(|r| r["slot"].as_str()).filter(|s| !s.is_empty()).unwrap_or(&req_slot).to_owned();
        let base_val = res_obj.and_then(|r| r["baseKey"].as_str()).filter(|s| !s.is_empty()).unwrap_or(&req_base).to_owned();
        let child_val = res_obj.and_then(|r| r["child"].as_str()).filter(|s| !s.is_empty()).unwrap_or(&req_child).to_owned();
        let log_ref = if need_oneshot {
            let meta = crate::logs::StartMeta {
                task_id: format!("sync-{}", uuid::Uuid::new_v4().simple()),
                tool_id: action.clone(),
                tool_label: action.clone(),
                action: action.clone(),
                project_id: request["project"]["id"].as_str().unwrap_or("").to_owned(),
                target: if !slot_val.is_empty() { slot_val.clone() } else if !base_val.is_empty() { base_val.clone() } else { pool_id.clone() },
                target_path: pool_root.clone(),
                command: format!("toolset.py launcher-action ({action})"),
                cwd: root.to_string_lossy().into_owned(),
                rerun: None,
            };
            crate::logs::write_oneshot_log(
                state,
                &meta,
                if ok { "succeeded" } else { "failed" },
                status.code(),
                &summary_text,
                duration_ms,
                &stdout_text,
                &stderr_text,
            ).ok()
        } else {
            None
        };
        let mut ev = json!({
            "source": audit_source,
            "action": action,
            "poolId": pool_id,
            "poolRoot": pool_root,
            "slot": slot_val,
            "baseKey": base_val,
            "child": child_val,
            "vhdxPath": res_obj.and_then(|r| r["vhdxPath"].as_str()).unwrap_or(""),
            "sizeBeforeGB": res_obj.and_then(|r| r.get("sizeBeforeGB")).cloned().unwrap_or(Value::Null),
            "sizeAfterGB": res_obj.and_then(|r| r.get("sizeAfterGB")).cloned().unwrap_or(Value::Null),
            "createMethod": res_obj.and_then(|r| r.get("createMethod")).cloned().unwrap_or(Value::Null),
            "degraded": res_obj.and_then(|r| r.get("degraded")).cloned().unwrap_or(Value::Null),
            "durationMs": duration_ms,
            "ok": ok,
            "summary": summary_text,
            "error": err_opt.clone(),
            "stderrTail": if stderr_tail.is_empty() { Value::Null } else { json!(stderr_tail) },
            "logId": log_ref.as_ref().map(|(id, _)| id.clone()),
            "logRelPath": log_ref.as_ref().map(|(_, p)| p.clone()),
        });
        if action == "vhdx-reconcile-mounts" {
            ev["detail"] = json!({
                "checkedCount": res_obj.and_then(|r| r["checkedCount"].as_u64()).unwrap_or(0),
                "remounted": res_obj.and_then(|r| r.get("remounted")).cloned().unwrap_or(json!([])),
                "errors": res_obj.and_then(|r| r.get("errors")).cloned().unwrap_or(json!([])),
            });
        } else if matches!(action.as_str(), "vhdx-base-maintain-begin" | "vhdx-base-maintain-end") {
            ev["detail"] = res_obj.cloned().unwrap_or(Value::Null);
        }
        crate::logs::record_vhdx_event(state, ev);
    }

    if !ok {
        return Err(err_opt.unwrap_or_else(|| "引擎动作执行失败".into()));
    }
    Ok(value_opt.unwrap()["result"].clone())
}

/// 同步执行只读短时 launcher-action（不进入任务队列、不写 tasks.json、不影响并发限额），供动态参数候选拉取使用。
pub fn run_param_options(state: &Shared, mut request: Value, force: bool) -> Result<Value, String> {
    let cache_key = format!("{}|{}|{}",
        request["providerId"].as_str().unwrap_or(""),
        request["providerParams"].as_str().unwrap_or(""),
        request["project"]["id"].as_str().unwrap_or(""));
    if !force {
        if let Ok(cache) = options_cache().lock() {
            if let Some((at, value)) = cache.get(&cache_key) {
                if at.elapsed() < Duration::from_secs(30) {
                    return Ok(value.clone());
                }
            }
        }
    }
    let root = std::path::PathBuf::from(request["settings"]["runtime"]["toolsetRoot"].as_str().ok_or("未配置 FiLauncher")?);
    if !root.join("toolset.py").is_file() {
        return Err("FiLauncher 目录不可用，请在设置中配置".into());
    }
    let needs = crate::deps::needs(&request);
    let (prepared, _) = crate::deps::prepare(&state.home, &request["settings"], &needs);
    let runtime = prepared?;
    request["settings"]["runtime"]["python"] = json!(runtime.python.to_string_lossy());
    if let Some(node) = &runtime.node { request["settings"]["runtime"]["node"] = json!(node.to_string_lossy()); }
    let (entry, _) = crate::deps::pool_entry(&request["settings"]);
    request["settings"]["runtime"]["poolEntry"] = json!(entry.to_string_lossy());
    request["settings"]["toolSourceTools"] = json!(crate::tool_source::scan_merged(&state.home, &request["settings"]));

    let work = state.home.join("requests").join(format!("opt-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let input = work.join("request.json");
    let output = work.join("result.json");
    let cleanup = || { let _ = fs::remove_dir_all(&work); };
    if let Err(e) = atomic_json(&input, &request) { cleanup(); return Err(e); }

    let mut command = Command::new(&runtime.python);
    command.args([std::ffi::OsStr::new("-X"), std::ffi::OsStr::new("utf8"), root.join("toolset.py").as_os_str(),
        std::ffi::OsStr::new("launcher-action"),
        std::ffi::OsStr::new("--project-root"), root.as_os_str(),
        std::ffi::OsStr::new("--request-file"), input.as_os_str(),
        std::ffi::OsStr::new("--result-json"), output.as_os_str()]);
    command.current_dir(&root).env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8").env("FILAUNCHER_DATA_DIR", &state.home)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(path) = runtime.path_env() { command.env("PATH", path); }
    configure_child_command(&mut command);

    let mut process = match command.spawn() {
        Ok(child) => {
            let job = crate::logs::ProcessJob::attach(child.id());
            ToolProcess(child, job)
        }
        Err(e) => { cleanup(); return Err(format!("无法启动参数提供器：{e}")); }
    };
    let started = Instant::now();
    let status = loop {
        match process.0.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() > Duration::from_secs(8) {
                    terminate(&mut process.0);
                    cleanup();
                    return Err("获取动态参数候选超时（超过 8 秒）".into());
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => { cleanup(); return Err(e.to_string()); }
        }
    };
    let raw = fs::read(&output);
    cleanup();
    let value: Value = serde_json::from_slice(&raw.map_err(|_| format!("参数提供器未返回结果，exit={status}"))?)
        .map_err(|e| e.to_string())?;
    if !status.success() || value["ok"] != true {
        return Err(value["detail"].as_str().unwrap_or("获取动态参数候选失败").into());
    }
    let result = value["result"].clone();
    if let Ok(mut cache) = options_cache().lock() {
        cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(60));
        cache.insert(cache_key, (Instant::now(), result.clone()));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tasks(action: &str, state: &str) -> BTreeMap<String, Value> {
        BTreeMap::from([("current".into(), json!({"projectId":"p","action":action,"state":state}))])
    }
    fn request(action: &str) -> Value { json!({"project":{"id":"p"},"action":action}) }
    #[test] fn duplicate_inspection_reuses_receipt() {
        let receipt = existing_receipt(&tasks("inspect", "working"), &request("inspect")).unwrap().unwrap();
        assert_eq!(receipt["taskId"], "current");
        assert_eq!(receipt["reused"], true);
    }
    #[test] fn writes_never_overlap_inspection_or_other_writes() {
        assert!(existing_receipt(&tasks("inspect", "queued"), &request("open")).is_err());
        assert!(existing_receipt(&tasks("tool", "working"), &request("inspect")).is_err());
        assert!(existing_receipt(&tasks("open", "working"), &request("open")).is_err());
    }
    #[test] fn terminal_or_other_project_does_not_block() {
        assert!(existing_receipt(&tasks("inspect", "succeeded"), &request("inspect")).unwrap().is_none());
        let mut other = request("open"); other["project"]["id"] = json!("other");
        assert!(existing_receipt(&tasks("tool", "working"), &other).unwrap().is_none());
    }
    #[test] fn same_mutex_same_resource_blocks_other_tags_pass() {
        let running = BTreeMap::from([("t1".into(), json!({"projectId":"p","action":"tool","state":"working",
            "poolKey":"d:/lite","resourceKey":"p","mutex":["svn-write"]}))]);
        let mut cleanup = request("tool");
        cleanup["project"]["poolRoot"] = json!("D:/Lite");
        cleanup["settings"]["apps"] = json!([{"id":"svn-tool","mutex":"svn-write"}]);
        cleanup["toolId"] = json!("svn-tool");
        let err = existing_receipt(&running, &cleanup).unwrap_err();
        assert!(err.contains("svn-write"), "{err}");
        // 不同标签：即使同一工程也放行互斥校验（若同为 captured 工具）。
        let running_cap = BTreeMap::from([("t1".into(), json!({"projectId":"p","action":"open","state":"working",
            "runMode":"captured","poolKey":"d:/lite","resourceKey":"p","mutex":["svn-write"]}))]);
        let warmup = json!({"project":{"id":"p","poolRoot":"D:/Lite"},"action":"open",
            "profile":{"id":"unity-warmup","runMode":"captured","mutex":"unity-editor"}});
        assert!(existing_receipt(&running_cap, &warmup).unwrap().is_none());
        // 同池不同分支槽位（不同 projectId）：同 mutex 也放行，交由全局并发配额排队限流。
        let mut other_slot = cleanup.clone();
        other_slot["project"]["id"] = json!("p2");
        assert!(existing_receipt(&running, &other_slot).unwrap().is_none());
    }
    #[test] fn mutex_keys_normalize_string_and_array() {
        assert_eq!(mutex_keys(&json!("a, b c")), vec!["a", "b", "c"]);
        assert_eq!(mutex_keys(&json!(["a,b", " a "])), vec!["a", "b"]);
        assert!(mutex_keys(&Value::Null).is_empty());
    }
    #[test] fn task_label_uses_name_for_local_projects() {
        assert_eq!(label(&json!({"origin":"pool","branch":"trunk","name":"主干"})), json!("trunk"));
        assert_eq!(label(&json!({"origin":"local","branch":"trunk","name":"Demo_Trunk1"})), json!("Demo_Trunk1"));
        assert_eq!(label(&json!({"origin":"local","branch":"trunk","name":""})), json!("trunk"));
        assert_eq!(label(&json!({"origin":"local","branch":""})), json!("本地工程"));
    }
    #[test] fn captured_tools_with_distinct_mutex_run_in_parallel_on_same_project() {
        let running = BTreeMap::from([("t1".into(), json!({
            "projectId": "p", "action": "open", "state": "working", "runMode": "captured",
            "resourceKey": "p", "mutex": ["build-editor"]
        }))]);
        let mut req_ok = json!({
            "project": {"id": "p"}, "action": "open",
            "profile": {"id": "git-tool", "runMode": "captured", "mutex": ""}
        });
        assert!(existing_receipt(&running, &req_ok).unwrap().is_none());
        req_ok["profile"]["mutex"] = json!("build-editor");
        assert!(existing_receipt(&running, &req_ok).is_err());
    }
    #[test] fn process_guard_reaps_early_exit() {
        let mut command = Command::new("rustc"); command.arg("--version").stdout(Stdio::null()).stderr(Stdio::null());
        let child = command.spawn().unwrap();
        let mut process = ToolProcess(child, None);
        assert!(process.0.wait().unwrap().success());
    }
    #[test] fn terminate_pid_kills_a_live_process_tree() {
        // 用长驻子进程模拟重启时遗留的工具进程树根；initialize 走同一入口。
        #[cfg(windows)]
        let mut command = {
            let mut c = Command::new("ping");
            c.args(["-n", "60", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut c = Command::new("sleep");
            c.arg("60");
            configure_child_command(&mut c);
            c
        };
        let mut child = command.stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let pid = child.id();
        terminate_pid(pid);
        assert!(child.wait().is_ok(), "遗留进程树已被终止");
    }
    #[test] fn timeout_resolution_and_message_formatting() {
        assert_eq!(resolve_timeout_secs(None, None, MAX_TOOL_TIMEOUT_SECS), 1800);
        assert_eq!(resolve_timeout_secs(None, Some(7200), MAX_TOOL_TIMEOUT_SECS), 7200);
        assert_eq!(resolve_timeout_secs(Some(3600), Some(7200), MAX_TOOL_TIMEOUT_SECS), 3600);
        assert_eq!(resolve_timeout_secs(Some(5), None, MAX_TOOL_TIMEOUT_SECS), 30);
        assert_eq!(resolve_timeout_secs(Some(99999), None, MAX_TOOL_TIMEOUT_SECS), MAX_TOOL_TIMEOUT_SECS);

        let graceful = format_timeout_msg(Some("预热 Unity"), 7200, false);
        assert!(graceful.contains("预热 Unity") && graceful.contains("120 分钟") && graceful.contains("已取消并释放资源"));
        assert!(!graceful.contains("工程保护"));

        let killed = format_timeout_msg(Some("预热 Unity"), 1800, true);
        assert!(killed.contains("30 分钟") && killed.contains("已强杀") && killed.contains("工程保护可能保留"));

        let single = format_timeout_msg(None, 95, false);
        assert!(single.contains("95 秒") && single.contains("已取消并释放资源"));
    }
    #[test] fn should_notify_skips_readonly_planning_actions() {
        assert!(!should_notify("inspect"));
        assert!(!should_notify("copy-plan"));
        assert!(!should_notify("copy-candidates"));
        assert!(should_notify("copy-create"));
        assert!(should_notify("prepare"));
        assert!(should_notify("update"));
        assert!(should_notify("tool"));
    }
    #[test] fn active_occupied_slot_ids_reads_inspection_slot_id_scoped_to_pool() {
        let projects = vec![
            json!({"id": "p1", "poolRoot": "D:/workspace/OSG-Pool-Full", "inspection": {"slotId": "s01"}}),
            json!({"id": "p2", "poolRoot": "D:\\workspace\\OSG-Pool-Full\\", "inspection": {"slot": "s02"}}),
            json!({"id": "p3", "poolRoot": "D:/workspace/OSG-Pool-Full", "slotId": "s03"}),
            json!({"id": "p4", "poolRoot": "D:/workspace/OSG-Pool-Full", "inspection": {"slotId": "s04"}}),
            json!({"id": "p5", "poolRoot": "D:/workspace/OSG-Pool-Full", "inspection": {"slotId": "s01"}}),
            json!({"id": "p-claimed", "poolRoot": "D:/workspace/OSG-Pool-Full", "claim": {"summary": "busy"}, "inspection": {"slotId": "s08"}}),
            json!({"id": "p-pinned", "poolRoot": "D:/workspace/OSG-Pool-Full", "pinnedSlot": true, "inspection": {"slotId": "s09"}}),
            // 不同工程池的同名槽位（如 Lite 池的 s05/s06）绝不能污染 Full 池占用清单
            json!({"id": "lite-active", "poolRoot": "D:/workspace/OSG-Pool-Lite", "inspection": {"slotId": "s05"}}),
            json!({"id": "lite-pinned", "poolRoot": "D:/workspace/OSG-Pool-Lite", "pinnedSlot": true, "inspection": {"slotId": "s06"}}),
        ];
        let sessions = crate::occupancy::Board::from([
            ("p1".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
            ("p2".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
            ("p3".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
            ("p4".to_owned(), crate::occupancy::Entry { state: "idle".into(), ..Default::default() }),
            ("p5".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
            ("lite-active".to_owned(), crate::occupancy::Entry { state: "active".into(), ..Default::default() }),
        ]);
        assert_eq!(
            active_occupied_slot_ids(&projects, &sessions, "D:/workspace/OSG-Pool-Full"),
            vec!["s01", "s02", "s03", "s08", "s09"]
        );
        assert_eq!(
            active_occupied_slot_ids(&projects, &sessions, "D:/workspace/OSG-Pool-Lite"),
            vec!["s05", "s06"]
        );
    }
}
