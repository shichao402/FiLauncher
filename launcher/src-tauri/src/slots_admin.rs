//! 槽位管理设置界面：读池状态/存储目录完整容量，增删(标记剔除)/恢复/遗忘/二次确认后台彻底删除槽位、编辑槽级变量。
//! 真源是池引擎的 state.json 与 pool.toml；这里只透传引擎工具，不解析私有状态文件。
use crate::domain::Shared;
use crate::occupancy::Engine;
use serde_json::{json, Value};
use std::{fs, time::Duration};

/// 调用池引擎的一个工具，返回 result-json 的结构化内容。
fn engine_call(engine: &Engine, root: &str, tool: &str, options: &[&str]) -> Result<Value, String> {
    if !std::path::Path::new(root).is_dir() { return Err("池根目录不存在或不可访问".into()); }
    let result = std::env::temp_dir().join(format!("filauncher-admin-{}.json", uuid::Uuid::new_v4().simple()));
    let mut command = std::process::Command::new(&engine.node);
    command.arg(&engine.entry).arg(tool).args(["--project-root", root, "--result-json"]).arg(&result);
    command.args(options);
    let done = crate::deps::run(command, Duration::from_secs(120), &|| false, &mut || {});
    let text = fs::read_to_string(&result).ok();
    let _ = fs::remove_file(&result);
    let payload = text.as_deref().and_then(|t| serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')).ok()).unwrap_or(json!({}));
    let done = done.map_err(|e| format!("池引擎 {e}"))?;
    if !done.success {
        let detail = payload["detail"].as_str().filter(|s| !s.is_empty())
            .map(str::to_owned).or_else(|| done.stderr.trim().lines().last().map(str::to_owned)).unwrap_or_default();
        return Err(format!("池引擎 {tool} 失败（exit={}）{detail}", done.code.unwrap_or(-1)));
    }
    Ok(payload)
}

fn validate_slot_id(slot: &str) -> Result<(), String> {
    if !slot.starts_with('s') || slot.len() < 3 || slot.len() > 4 || !slot[1..].chars().all(|c| c.is_ascii_digit()) {
        return Err("槽位 ID 不合法".into());
    }
    Ok(())
}

/// GET：池实况（活跃槽位、已剔除槽位清单）、存储目录完整容量（总大小/已用/剩余/下限/槽位数）、maxSlots。
pub fn view(engine: &Engine, root: &str) -> Result<Value, String> {
    let status = engine_call(engine, root, "status", &["--brief"])?;
    let disks = engine_call(engine, root, "disk-free", &[])?.get("disks").cloned().unwrap_or(json!([]));
    let pool = status.get("pool").cloned().unwrap_or(json!({}));
    let slots = pool["slots"].as_array().cloned().unwrap_or_default();
    let retired = pool["retired"].as_array().cloned().unwrap_or_default();
    Ok(json!({
        "slots": slots,
        "retired": retired,
        "disks": disks,
        "maxSlots": pool.get("maxSlots").cloned().unwrap_or(json!(null)),
        "storage": pool.get("storage").cloned().unwrap_or(json!({})),
        "vhdxConfig": pool.get("vhdx").cloned().unwrap_or(json!(null)),
    }))
}

/// 后台启动时触发一次 VHDX 自动重挂（Windows 重启后自动恢复已登记子盘挂载，不阻塞启动）。
pub fn start_vhdx_reconcile(state: &Shared) {
    let state = state.clone();
    std::thread::spawn(move || {
        let settings = match state.model.lock() {
            Ok(m) => m.settings.clone(),
            Err(_) => return,
        };
        let has_pools = settings["pools"].as_array().is_some_and(|a| !a.is_empty());
        if !has_pools { return; }
        let req = json!({
            "action": "vhdx-reconcile-mounts",
            "auditSource": "startup",
            "settings": settings,
            "project": {"id": "vhdx-reconcile", "origin": "tool"},
        });
        match crate::tasks::run_sync_action(&state, req, 120) {
            Ok(val) => {
                let res = &val;
                let remounted = res["remounted"].as_array().map(|a| a.len()).unwrap_or(0);
                let errors = res["errors"].as_array().map(|a| a.len()).unwrap_or(0);
                if remounted > 0 || errors > 0 {
                    eprintln!("[vhdx] reconcile-mounts: remounted={remounted} errors={errors}");
                }
            }
            Err(err) => {
                eprintln!("[vhdx] reconcile-mounts skipped/failed: {err}");
            }
        }
    });
}

/// POST：同步操作 add / remove(标记剔除) / restore / forget / edit / open-dir / storage-add / storage-update / storage-remove。
pub fn apply(engine: &Engine, root: &str, body: &Value) -> Result<Value, String> {
    let action = body["action"].as_str().unwrap_or("");
    let slot = body["slot"].as_str().unwrap_or("").trim();
    if action == "open-dir" {
        validate_slot_id(slot)?;
        let current = view(engine, root)?;
        let entry = current["retired"].as_array().into_iter().flatten()
            .find(|r| r["id"].as_str() == Some(slot))
            .ok_or("已剔除清单里找不到该槽位")?;
        let dir = entry["path"].as_str().filter(|s| !s.is_empty()).ok_or("槽位目录路径为空")?;
        if !std::path::Path::new(dir).exists() { return Err(format!("目录已不存在：{dir}")); }
        #[cfg(windows)]
        {
            std::process::Command::new("explorer.exe").arg(dir).spawn()
                .map_err(|e| format!("无法打开资源管理器：{e}"))?;
        }
        return Ok(json!({"ok":true,"summary":format!("已打开目录 {dir}"),"view":current}));
    }

    let mut options: Vec<String> = vec![];
    match action {
        "add" => {}
        "remove" | "restore" | "forget" | "edit" => {
            validate_slot_id(slot)?;
            options.push("--slot".into());
            options.push(slot.to_owned());
            if action == "edit" {
                let vars = &body["vars"];
                if !vars.is_object() { return Err("变量须为 JSON 对象".into()); }
                for (k, v) in vars.as_object().unwrap() {
                    if !k.chars().next().is_some_and(|c| c.is_ascii_lowercase()) || !k.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
                        return Err(format!("变量名不合法：{k}"));
                    }
                    let text = v.as_str().ok_or_else(|| format!("变量 {k} 的值须为字符串"))?;
                    if text.len() > 512 || text.chars().any(|c| (c as u32) < 32) { return Err(format!("变量 {k} 的值须为单行字符串，最长 512 字符")); }
                }
                options.push("--vars".into());
                options.push(serde_json::to_string(vars).unwrap_or_default());
            }
        }
        "storage-add" | "storage-update" | "storage-remove" => {
            let path_val = body["path"].as_str().unwrap_or("").trim();
            if path_val.is_empty() { return Err("存储目录路径不能为空".into()); }
            if path_val.chars().any(|c| (c as u32) < 32) { return Err("存储目录路径含非法控制字符".into()); }
            if action == "storage-update" {
                let old_path = body["oldPath"].as_str().unwrap_or("").trim();
                if old_path.is_empty() { return Err("缺少原存储目录路径".into()); }
                options.push("--old-path".into());
                options.push(old_path.to_owned());
            }
            options.push("--path".into());
            options.push(path_val.to_owned());
            if action != "storage-remove" {
                if !body["minFreeGiB"].is_null() {
                    let min_free = body["minFreeGiB"].as_u64()
                        .ok_or("安全下限（GiB）须为不小于 0 的整数")?;
                    options.push("--min-free-gib".into());
                    options.push(min_free.to_string());
                }
                if body["createDir"].as_bool() == Some(false) {
                    options.push("--create-dir=false".into());
                } else {
                    options.push("--create-dir".into());
                }
            }
        }
        _ => return Err("不支持的槽位操作".into()),
    }
    let refs: Vec<&str> = options.iter().map(String::as_str).collect();
    let tool = match action {
        "add" => "slot-add",
        "remove" => "slot-remove",
        "restore" => "slot-restore",
        "forget" => "slot-forget",
        "storage-add" => "storage-add",
        "storage-update" => "storage-update",
        "storage-remove" => "storage-remove",
        _ => "slot-edit",
    };
    let payload = engine_call(engine, root, tool, &refs)?;
    Ok(json!({"ok":true,"summary":payload.get("summary").and_then(|v| v.as_str()).unwrap_or("完成"),"view":view(engine, root)?}))
}

/// 阶段 2：彻底删除已剔除槽位。强制校验二次确认，不阻塞 HTTP，交由异步任务中心低优先级后台清理。
fn start_purge(state: &Shared, pool_id: &str, pool_label: &str, root: &str, engine: &Engine, body: &Value) -> Result<Value, String> {
    let slot = body["slot"].as_str().unwrap_or("").trim();
    validate_slot_id(slot)?;
    let confirm = body["confirmSlot"].as_str().unwrap_or("").trim();
    if confirm != slot {
        return Err(format!("二次确认未通过：请输入准确的槽位编号 {slot}"));
    }
    let current = view(engine, root)?;
    let entry = current["retired"].as_array().into_iter().flatten()
        .find(|r| r["id"].as_str() == Some(slot))
        .ok_or("该槽位不在已剔除清单里，请先执行「剔除出池」标记删除")?;
    if entry["status"].as_str() == Some("purging") {
        return Err(format!("槽位 {slot} 正在后台清理中，请在工具日志查看进度"));
    }
    let target_path = entry["path"].as_str().unwrap_or("").to_owned();
    let settings = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        m.settings.clone()
    };
    let request = json!({
        "action": "slot-purge",
        "poolRoot": root,
        "slot": slot,
        "projectRoot": target_path,
        "timeoutSec": 21600,
        "label": format!("彻底删除 {slot}"),
        "project": {
            "id": format!("pool-purge:{pool_id}:{slot}"),
            "origin": "tool",
            "name": format!("{pool_label} · 清理 {slot}"),
            "branch": entry["branch"].as_str().unwrap_or(""),
            "poolId": pool_id,
            "poolRoot": root
        },
        "settings": settings
    });
    let receipt = crate::tasks::start(state, request)?;
    let task_id = receipt["taskId"].as_str().unwrap_or("").to_owned();
    Ok(json!({
        "ok": true,
        "taskId": task_id,
        "summary": format!("已启动 {slot} 后台彻底删除任务（低优先级多线程，可在工具日志查看进度或随时取消）"),
        "view": current
    }))
}

fn sync_view_to_model(state: &Shared, root: &str, view_val: &Value) {
    if let Ok(slots) = crate::occupancy::parse_slots_value(view_val) {
        if let Ok(mut m) = state.model.lock() {
            if crate::occupancy::apply_single_pool_slots(&mut m, root, Ok(slots)) {
                let _ = crate::domain::persist(state, &m);
            }
        }
    }
}

fn active_vhdx_tasks(state: &Shared, root: &str) -> Vec<Value> {
    let key = crate::domain::root_key(root);
    let Ok(m) = state.model.lock() else { return vec![]; };
    m.tasks.values()
        .filter(|t| {
            matches!(t["state"].as_str(), Some("queued" | "working"))
                && t["poolKey"].as_str() == Some(key.as_str())
                && matches!(t["action"].as_str(), Some("vhdx-convert" | "vhdx-detach" | "vhdx-base-compact"))
        })
        .map(|t| json!({
            "id": t["id"],
            "action": t["action"],
            "toolLabel": t["toolLabel"],
            "branch": t["branch"],
            "state": t["state"],
            "message": t["message"],
            "logId": t["logId"],
        }))
        .collect()
}

fn attach_vhdx_view(state: &Shared, root: &str, v: &mut Value) {
    let has_cfg = v.get("vhdxConfig").is_some_and(|c| c.is_object());
    if !has_cfg { return; }
    let settings = match state.model.lock() {
        Ok(m) => m.settings.clone(),
        Err(_) => return,
    };
    let req = json!({
        "action": "vhdx-base-list",
        "poolRoot": root,
        "settings": settings,
        "project": {"id": "vhdx-base-list", "origin": "tool"},
    });
    let active_tasks = active_vhdx_tasks(state, root);
    if let Ok(resp) = crate::tasks::run_sync_action(state, req, 30) {
        let res = &resp;
        v["vhdx"] = json!({
            "config": res.get("config").cloned().unwrap_or_else(|| v["vhdxConfig"].clone()),
            "roots": res.get("roots").cloned().unwrap_or_else(|| json!([])),
            "bases": res.get("bases").cloned().unwrap_or_else(|| json!([])),
            "nextBaseKey": res.get("nextBaseKey").cloned().unwrap_or(Value::Null),
            "activeTasks": active_tasks,
        });
    } else {
        v["vhdx"] = json!({
            "config": v["vhdxConfig"].clone(),
            "roots": [],
            "bases": [],
            "nextBaseKey": Value::Null,
            "activeTasks": active_tasks,
        });
    }
}

fn start_vhdx_async_task(
    state: &Shared,
    pool_id: &str,
    pool_label: &str,
    root: &str,
    engine: &Engine,
    action: &str,
    body: &Value,
) -> Result<Value, String> {
    let settings = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        m.settings.clone()
    };
    let current = view(engine, root)?;
    let (py_action, label, project_id, branch, extra) = match action {
        "vhdx-convert" => {
            let slot = body["slot"].as_str().unwrap_or("").trim();
            validate_slot_id(slot)?;
            let mut ex = json!({"slot": slot});
            for k in ["existingBaseKey", "baseKey", "storeRoot", "storeDir", "branch", "matchPatterns", "label", "tags", "note", "sizeGB", "baseBlockSizeMB", "childBlockSizeMB", "allowDirty", "cleanupBackup"] {
                if let Some(val) = body.get(k) {
                    ex[k] = val.clone();
                }
            }
            let slot_branch = current["slots"].as_array().into_iter().flatten()
                .find(|s| s["id"].as_str() == Some(slot))
                .and_then(|s| s["branch"].as_str())
                .unwrap_or("")
                .to_owned();
            ("vhdx-convert", format!("转换 {slot} 为 VHDX"), format!("vhdx-convert:{pool_id}:{slot}"), slot_branch, ex)
        }
        "vhdx-detach" => {
            let slot = body["slot"].as_str().unwrap_or("").trim();
            validate_slot_id(slot)?;
            let confirm = body["confirmSlot"].as_str().unwrap_or("").trim();
            if confirm != slot {
                return Err(format!("二次确认未通过：请输入准确的槽位编号 {slot}"));
            }
            let slot_branch = current["slots"].as_array().into_iter().flatten()
                .find(|s| s["id"].as_str() == Some(slot))
                .and_then(|s| s["branch"].as_str())
                .unwrap_or("")
                .to_owned();
            ("vhdx-detach", format!("{slot} 转回物理目录"), format!("vhdx-detach:{pool_id}:{slot}"), slot_branch, json!({"slot": slot}))
        }
        "vhdx-compact" => {
            let base_key = body["baseKey"].as_str().unwrap_or("").trim();
            if base_key.is_empty() { return Err("缺少 baseKey".into()); }
            let mut ex = json!({"baseKey": base_key});
            if let Some(sd) = body.get("storeDir") { ex["storeDir"] = sd.clone(); }
            ("vhdx-base-compact", format!("合并母盘 {base_key} 增量链"), format!("vhdx-compact:{pool_id}:{base_key}"), base_key.to_owned(), ex)
        }
        _ => return Err("不支持的异步 VHDX 操作".into()),
    };
    let mut req = json!({
        "action": py_action,
        "poolRoot": root,
        "timeoutSec": 21600,
        "label": label,
        "project": {
            "id": project_id,
            "origin": "tool",
            "name": format!("{pool_label} · {label}"),
            "branch": branch,
            "poolId": pool_id,
            "poolRoot": root,
        },
        "settings": settings,
    });
    if let (Some(dst), Some(src)) = (req.as_object_mut(), extra.as_object()) {
        for (k, val) in src { dst.insert(k.clone(), val.clone()); }
    }
    let receipt = crate::tasks::start(state, req)?;
    let task_id = receipt["taskId"].as_str().unwrap_or("").to_owned();
    let mut v = current;
    attach_vhdx_view(state, root, &mut v);
    Ok(json!({
        "ok": true,
        "taskId": task_id,
        "summary": format!("已启动后台任务「{label}」，可在工具日志查看进度或随时取消"),
        "view": v,
    }))
}

pub fn dispatch(state: &Shared, method: &str, id: &str, body: Value) -> Result<Value, String> {
    let (root, label, engine) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let pool = m.settings["pools"].as_array().and_then(|a| a.iter().find(|p| p["id"] == id));
        let root = pool.and_then(|p| p["root"].as_str()).unwrap_or("").to_owned();
        if root.is_empty() { return Err("工程池不存在".into()); }
        let label = pool.and_then(|p| p["label"].as_str()).filter(|s| !s.is_empty()).unwrap_or(id).to_owned();
        (root, label, Engine::from_model(&m.settings, &m.deps.checked))
    };
    match method {
        "GET" => {
            let mut v = view(&engine, &root)?;
            sync_view_to_model(state, &root, &v);
            attach_vhdx_view(state, &root, &mut v);
            Ok(v)
        }
        "POST" => {
            let action = body["action"].as_str().unwrap_or("");
            if action == "purge" {
                return start_purge(state, id, &label, &root, &engine, &body);
            }
            if matches!(action, "vhdx-convert" | "vhdx-detach" | "vhdx-compact") {
                return start_vhdx_async_task(state, id, &label, &root, &engine, action, &body);
            }
            if matches!(action, "vhdx-config-set" | "vhdx-config-clear") {
                let mut opts: Vec<String> = Vec::new();
                if action == "vhdx-config-clear" {
                    opts.push("--clear".into());
                } else {
                    let roots = body["storeRoots"].as_array()
                        .ok_or("storeRoots 须为非空字符串数组")?;
                    let roots_str = serde_json::to_string(roots).map_err(|e| e.to_string())?;
                    opts.push("--store-roots".into());
                    opts.push(roots_str);
                    if let Some(n) = body["baseBlockSizeMB"].as_u64() {
                        opts.push("--base-block-size-mb".into());
                        opts.push(n.to_string());
                    }
                    if let Some(n) = body["childBlockSizeMB"].as_u64() {
                        opts.push("--child-block-size-mb".into());
                        opts.push(n.to_string());
                    }
                    if let Some(n) = body["defaultBaseSizeGB"].as_u64() {
                        opts.push("--default-base-size-gb".into());
                        opts.push(n.to_string());
                    }
                    if body["createDirs"].as_bool() == Some(false) {
                        opts.push("--create-dirs=false".into());
                    } else {
                        opts.push("--create-dirs".into());
                    }
                }
                let refs: Vec<&str> = opts.iter().map(String::as_str).collect();
                let payload = match engine_call(&engine, &root, "vhdx-config-set", &refs) {
                    Ok(p) => {
                        let summary = p.get("summary").and_then(|s| s.as_str()).unwrap_or("已更新 [vhdx] 配置");
                        crate::logs::record_vhdx_event(state, json!({
                            "source": "api",
                            "action": action,
                            "poolId": id,
                            "poolRoot": root,
                            "ok": true,
                            "summary": summary,
                            "detail": body,
                        }));
                        p
                    }
                    Err(err) => {
                        crate::logs::record_vhdx_event(state, json!({
                            "source": "api",
                            "action": action,
                            "poolId": id,
                            "poolRoot": root,
                            "ok": false,
                            "summary": err,
                            "error": err,
                            "detail": body,
                        }));
                        return Err(err);
                    }
                };
                let mut v = view(&engine, &root)?;
                sync_view_to_model(state, &root, &v);
                attach_vhdx_view(state, &root, &mut v);
                return Ok(json!({
                    "ok": true,
                    "summary": payload.get("summary").and_then(|s| s.as_str()).unwrap_or("已更新 [vhdx] 配置"),
                    "view": v,
                }));
            }
            if matches!(action, "vhdx-reset" | "vhdx-audit" | "vhdx-base-meta" | "vhdx-base-delete" | "vhdx-child-destroy") {
                let settings = {
                    let m = state.model.lock().map_err(|_| "状态锁异常")?;
                    m.settings.clone()
                };
                let (py_action, extra) = match action {
                    "vhdx-reset" => {
                        let slot = body["slot"].as_str().unwrap_or("").trim();
                        validate_slot_id(slot)?;
                        let mut ex = json!({"slot": slot});
                        if let Some(bs) = body.get("blockSizeMB").and_then(|v| v.as_u64()) {
                            ex["blockSizeMB"] = json!(bs);
                        }
                        if let Some(holder) = body.get("holder").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                            if !crate::domain::valid_agent_holder(holder) {
                                return Err("[INVALID_PARAMS] holder 不合法".into());
                            }
                            ex["ignoreHoldId"] = json!(format!("{}{holder}", crate::domain::AGENT_HOLD_PREFIX));
                        }
                        ("vhdx-slot-reset", ex)
                    }
                    "vhdx-audit" => {
                        let slot = body["slot"].as_str().unwrap_or("").trim();
                        validate_slot_id(slot)?;
                        let skip_file_map = body.get("skipFileMap").and_then(|v| v.as_bool()).unwrap_or(true);
                        ("vhdx-slot-audit", json!({"slot": slot, "top": 15, "skipFileMap": skip_file_map}))
                    }
                    "vhdx-base-meta" => {
                        let base_key = body["baseKey"].as_str().unwrap_or("").trim();
                        if base_key.is_empty() { return Err("缺少 baseKey".into()); }
                        let mut ex = json!({"baseKey": base_key});
                        for k in ["storeDir", "branch", "matchPatterns", "label", "tags", "note"] {
                            if let Some(val) = body.get(k) { ex[k] = val.clone(); }
                        }
                        ("vhdx-base-meta", ex)
                    }
                    "vhdx-base-delete" => {
                        let base_key = body["baseKey"].as_str().unwrap_or("").trim();
                        let confirm = body["confirmBaseKey"].as_str().unwrap_or("").trim();
                        if base_key.is_empty() || confirm != base_key {
                            return Err(format!("二次确认未通过：请输入准确的母盘名称 {base_key}"));
                        }
                        let mut ex = json!({"baseKey": base_key, "confirmBaseKey": confirm});
                        if let Some(sd) = body.get("storeDir") { ex["storeDir"] = sd.clone(); }
                        ("vhdx-base-delete", ex)
                    }
                    _ => {
                        let base_key = body["baseKey"].as_str().unwrap_or("").trim();
                        let child = body["child"].as_str().unwrap_or("").trim();
                        let confirm = body["confirmChild"].as_str().unwrap_or("").trim();
                        if base_key.is_empty() || child.is_empty() || confirm != child {
                            return Err(format!("二次确认未通过：请输入准确的子盘名称 {child}"));
                        }
                        let mut ex = json!({"baseKey": base_key, "child": child, "confirmChild": confirm});
                        if let Some(sd) = body.get("storeDir") { ex["storeDir"] = sd.clone(); }
                        ("vhdx-child-destroy", ex)
                    }
                };
                let mut req = json!({
                    "action": py_action,
                    "auditSource": "api",
                    "poolId": id,
                    "poolRoot": root,
                    "settings": settings,
                    "project": {"id": format!("vhdx:{id}"), "origin": "tool"},
                });
                if let (Some(dst), Some(src)) = (req.as_object_mut(), extra.as_object()) {
                    for (k, val) in src { dst.insert(k.clone(), val.clone()); }
                }
                let resp = crate::tasks::run_sync_action(state, req, 120)?;
                let mut v = view(&engine, &root)?;
                sync_view_to_model(state, &root, &v);
                attach_vhdx_view(state, &root, &mut v);
                let mut out = json!({
                    "ok": true,
                    "summary": resp["summary"].as_str().unwrap_or("完成"),
                    "view": v,
                });
                if let Some(audit) = resp.get("audit") {
                    out["audit"] = audit.clone();
                }
                return Ok(out);
            }
            let mut res = apply(&engine, &root, &body)?;
            if res["view"].is_object() {
                sync_view_to_model(state, &root, &res["view"]);
                let mut v = res["view"].clone();
                attach_vhdx_view(state, &root, &mut v);
                res["view"] = v;
            }
            Ok(res)
        }
        _ => Err("接口或方法不存在".into()),
    }
}
