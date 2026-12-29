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
        "autoExpand": pool.get("autoExpand").cloned().unwrap_or(json!(null)),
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

#[derive(Debug, Clone)]
pub(crate) struct ShrinkOptions {
    pub branch: Option<String>,
    pub default_keep: Option<usize>,
    pub keep_by_branch: std::collections::BTreeMap<String, usize>,
    pub reset_idle: bool,
    pub reset_over_gb: Option<f64>,
    pub dry_run: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ShrinkSlotItem {
    pub slot_id: String,
    pub branch: String,
    pub copy: Option<String>,
    pub card: Option<Value>,
    pub vhdx_size_gb: Option<f64>,
    pub is_vhdx: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ResetSlotItem {
    pub slot_id: String,
    pub branch: String,
    pub vhdx_size_gb: Option<f64>,
}

#[derive(Debug, Clone)]
pub(crate) struct ShrinkPlan {
    pub to_shrink: Vec<ShrinkSlotItem>,
    pub to_reset: Vec<ResetSlotItem>,
    pub skipped: Vec<Value>,
    pub kept: Vec<Value>,
}

pub(crate) fn is_auto_link_name(name: &str) -> bool {
    let trimmed = name.trim();
    let Some(idx) = trimmed.rfind("-auto-") else {
        return false;
    };
    let suffix = &trimmed[idx + "-auto-".len()..];
    idx > 0 && !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit())
}

pub(crate) fn is_auto_expand_slot(slot: &Value, card: Option<&Value>) -> bool {
    match card {
        Some(c) => {
            if c["pinnedSlot"] == true || c["claimable"] == true || !c["claim"].is_null() {
                return false;
            }
            if c["source"].as_str() != Some("api") {
                return false;
            }
            let has_copy = c["copyId"].as_str().is_some_and(|s| !s.trim().is_empty());
            if !has_copy {
                return false;
            }
            let link_name = c["linkName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| slot["linkName"].as_str())
                .unwrap_or("");
            is_auto_link_name(link_name) || c["note"].as_str() == Some("自动扩容槽位")
        }
        None => {
            let link_name = slot["linkName"].as_str().unwrap_or("");
            is_auto_link_name(link_name)
        }
    }
}

fn find_card_for_slot<'a>(slot: &Value, pool_root: &str, projects: &'a [Value]) -> Option<&'a Value> {
    let p_key = crate::domain::root_key(pool_root);
    let slot_branch = slot["branch"].as_str().unwrap_or("");
    let slot_copy = slot["copy"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let slot_link = slot["linkName"].as_str().map(str::trim).filter(|s| !s.is_empty());
    projects.iter().find(|p| {
        if !crate::domain::is_pooled(p)
            || crate::domain::root_key(p["poolRoot"].as_str().unwrap_or("")) != p_key
        {
            return false;
        }
        if let Some(copy) = slot_copy {
            return p["copyId"].as_str() == Some(copy);
        }
        if let Some(ln) = slot_link {
            if crate::domain::effective_link_name(p).eq_ignore_ascii_case(ln) {
                return true;
            }
        }
        p["branch"].as_str() == Some(slot_branch)
            && p["copyId"].as_str().map(str::trim).unwrap_or("").is_empty()
    })
}

fn slot_busy_reason(
    slot: &Value,
    card: Option<&Value>,
    active_task_project_ids: &std::collections::HashSet<String>,
    active_session_project_ids: &std::collections::HashSet<String>,
) -> Option<&'static str> {
    let state = slot["state"].as_str().unwrap_or("");
    let has_holds = slot["holds"].as_array().is_some_and(|a| !a.is_empty());
    let has_lease = !slot["lease"].is_null();
    if state != "idle" || has_holds || has_lease {
        return Some("busy");
    }
    if let Some(c) = card {
        if let Some(cid) = c["id"].as_str() {
            if active_task_project_ids.contains(cid) {
                return Some("task-running");
            }
            if active_session_project_ids.contains(cid) {
                return Some("occupied");
            }
        }
    }
    None
}

fn vhdx_file_size_gb(slot: &Value) -> Option<f64> {
    let path_str = slot["vhdx"]["vhdxPath"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
    let meta = fs::metadata(path_str).ok()?;
    Some((meta.len() as f64) / (1024.0 * 1024.0 * 1024.0))
}

pub(crate) fn plan_pool_shrink_with_sizes<F>(
    pool_root: &str,
    slots: &[Value],
    projects: &[Value],
    limits: &crate::domain::PoolAutoExpandLimits,
    opts: &ShrinkOptions,
    vhdx_enabled: bool,
    active_task_project_ids: &std::collections::HashSet<String>,
    active_session_project_ids: &std::collections::HashSet<String>,
    size_fn: F,
) -> ShrinkPlan
where
    F: Fn(&Value) -> Option<f64>,
{
    let mut by_branch: std::collections::BTreeMap<String, Vec<&Value>> = std::collections::BTreeMap::new();
    for slot in slots {
        let branch = slot["branch"].as_str().unwrap_or("").trim();
        if branch.is_empty() {
            continue;
        }
        if let Some(ref only_branch) = opts.branch {
            if branch != only_branch {
                continue;
            }
        }
        by_branch.entry(branch.to_owned()).or_default().push(slot);
    }

    let mut to_shrink = Vec::new();
    let mut to_reset = Vec::new();
    let mut skipped = Vec::new();
    let mut kept = Vec::new();

    for (branch, branch_slots) in by_branch {
        let keep = opts
            .keep_by_branch
            .get(&branch)
            .copied()
            .or_else(|| limits.keep_by_branch.get(&branch).copied())
            .or(opts.default_keep)
            .unwrap_or(limits.default_keep);

        let excess = branch_slots.len().saturating_sub(keep);
        let mut candidates: Vec<ShrinkSlotItem> = Vec::new();
        let mut non_candidates: Vec<(&Value, Option<&Value>, &'static str)> = Vec::new();
        let mut slot_last_used: std::collections::HashMap<String, String> = std::collections::HashMap::new();

        for slot in &branch_slots {
            let slot_id = slot["id"].as_str().unwrap_or("").to_owned();
            slot_last_used.insert(
                slot_id.clone(),
                slot["lastUsed"].as_str().unwrap_or("").to_owned(),
            );
            let card = find_card_for_slot(slot, pool_root, projects);
            let is_auto = is_auto_expand_slot(slot, card);
            if !is_auto {
                non_candidates.push((slot, card, "manual"));
                continue;
            }
            if let Some(reason) = slot_busy_reason(slot, card, active_task_project_ids, active_session_project_ids) {
                non_candidates.push((slot, card, reason));
                continue;
            }
            let is_vhdx = slot["vhdx"].is_object();
            let vhdx_size_gb = if is_vhdx { size_fn(slot) } else { None };
            let copy = slot["copy"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            candidates.push(ShrinkSlotItem {
                slot_id,
                branch: branch.clone(),
                copy,
                card: card.cloned(),
                vhdx_size_gb,
                is_vhdx,
            });
        }

        // 优先回收体积最大的 VHDX 子盘，其次最久未用，再其次槽位号较大的
        candidates.sort_by(|a, b| {
            let sa = a.vhdx_size_gb.unwrap_or(-1.0);
            let sb = b.vhdx_size_gb.unwrap_or(-1.0);
            sb.partial_cmp(&sa)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    let la = slot_last_used.get(&a.slot_id).map(String::as_str).unwrap_or("");
                    let lb = slot_last_used.get(&b.slot_id).map(String::as_str).unwrap_or("");
                    la.cmp(lb)
                })
                .then_with(|| b.slot_id.cmp(&a.slot_id))
        });

        let shrink_count = excess.min(candidates.len());
        let mut shrunk_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        for item in candidates.into_iter().take(shrink_count) {
            shrunk_ids.insert(item.slot_id.clone());
            to_shrink.push(item);
        }

        if excess > shrink_count {
            for (slot, _card, reason) in non_candidates {
                if reason != "manual" {
                    skipped.push(json!({
                        "slot": slot["id"].as_str().unwrap_or(""),
                        "branch": branch,
                        "reason": reason,
                        "action": "shrink",
                    }));
                }
            }
        }

        for slot in branch_slots {
            let slot_id = slot["id"].as_str().unwrap_or("").to_owned();
            if shrunk_ids.contains(&slot_id) {
                continue;
            }
            let card = find_card_for_slot(slot, pool_root, projects);
            let is_vhdx = slot["vhdx"].is_object();
            let size_gb = if is_vhdx { size_fn(slot) } else { None };
            kept.push(json!({
                "slot": slot_id,
                "branch": branch,
                "keep": keep,
                "vhdxSizeGB": size_gb.map(|g| (g * 100.0).round() / 100.0),
            }));

            if vhdx_enabled && is_vhdx && (opts.reset_idle || opts.reset_over_gb.is_some()) {
                let claimed_seat = card.is_some_and(|c| c["claimable"] == true && !c["claim"].is_null());
                if claimed_seat {
                    skipped.push(json!({
                        "slot": slot_id,
                        "branch": branch,
                        "reason": "claimed-seat",
                        "action": "reset",
                    }));
                    continue;
                }
                if let Some(reason) = slot_busy_reason(slot, card, active_task_project_ids, active_session_project_ids) {
                    skipped.push(json!({
                        "slot": slot_id,
                        "branch": branch,
                        "reason": reason,
                        "action": "reset",
                    }));
                    continue;
                }
                let should_reset = match opts.reset_over_gb {
                    Some(threshold) => size_gb.is_some_and(|g| g >= threshold),
                    None => opts.reset_idle,
                };
                if should_reset {
                    to_reset.push(ResetSlotItem {
                        slot_id,
                        branch: branch.clone(),
                        vhdx_size_gb: size_gb,
                    });
                }
            }
        }
    }

    ShrinkPlan {
        to_shrink,
        to_reset,
        skipped,
        kept,
    }
}

fn parse_shrink_options(body: &Value) -> Result<ShrinkOptions, String> {
    let branch = match body.get("branch") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { None } else { Some(t.to_owned()) }
        }
        Some(_) => return Err("[INVALID_PARAMS] branch 须为字符串".into()),
    };
    let default_keep = match body.get("defaultKeep") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => {
            let Some(u) = n.as_u64() else { return Err("[INVALID_PARAMS] defaultKeep 须为 0..=99 的整数".into()); };
            if u > 99 { return Err("[INVALID_PARAMS] defaultKeep 须为 0..=99 的整数".into()); }
            Some(u as usize)
        }
        Some(_) => return Err("[INVALID_PARAMS] defaultKeep 须为 0..=99 的整数".into()),
    };
    let mut keep_by_branch = std::collections::BTreeMap::new();
    if let Some(kb) = body.get("keepByBranch").filter(|v| !v.is_null()) {
        let Some(map) = kb.as_object() else {
            return Err("[INVALID_PARAMS] keepByBranch 须为对象（{ branch: count }）".into());
        };
        for (b, v) in map {
            let Some(u) = v.as_u64() else {
                return Err(format!("[INVALID_PARAMS] keepByBranch.{b} 须为 0..=99 的整数"));
            };
            if u > 99 {
                return Err(format!("[INVALID_PARAMS] keepByBranch.{b} 须为 0..=99 的整数"));
            }
            keep_by_branch.insert(b.clone(), u as usize);
        }
    }
    let reset_idle = body.get("resetIdle").and_then(Value::as_bool).unwrap_or(false);
    let reset_over_gb = match body.get("resetOverGb") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => {
            let Some(f) = n.as_f64() else { return Err("[INVALID_PARAMS] resetOverGb 须为正数".into()); };
            if !f.is_finite() || f <= 0.0 {
                return Err("[INVALID_PARAMS] resetOverGb 须为正数".into());
            }
            Some(f)
        }
        Some(_) => return Err("[INVALID_PARAMS] resetOverGb 须为正数".into()),
    };
    let dry_run = body.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
    Ok(ShrinkOptions {
        branch,
        default_keep,
        keep_by_branch,
        reset_idle,
        reset_over_gb,
        dry_run,
    })
}

/// `POST /api/pools/{id}/shrink`：按 `pool.toml [autoExpand]` 默认保留数量缩容超限空闲自动扩容槽，
/// 并可选对保留的空闲 VHDX 子盘执行 Reset。
pub fn shrink_pool(state: &Shared, pool_id: &str, body: Value) -> Result<Value, String> {
    let opts = parse_shrink_options(&body)?;
    let (pool_root, engine, settings, projects, active_tasks, active_sessions) = {
        let m = state.model.lock().map_err(|_| "状态锁异常")?;
        let Some(pool) = m.settings["pools"].as_array().and_then(|a| a.iter().find(|p| p["id"].as_str() == Some(pool_id))) else {
            return Err(format!("[POOL_NOT_FOUND] 工程池不存在：{pool_id}"));
        };
        let root = crate::domain::normalize_root(pool["root"].as_str().unwrap_or(""));
        if root.is_empty() {
            return Err(format!("[POOL_NOT_FOUND] 工程池「{pool_id}」未配置路径"));
        }
        let eng = Engine::from_model(&m.settings, &m.deps.checked);
        let mut t_ids = std::collections::HashSet::new();
        for task in m.tasks.values() {
            if matches!(task["state"].as_str(), Some("queued" | "working")) {
                if let Some(pid) = task["projectId"].as_str().filter(|s| !s.is_empty()) {
                    t_ids.insert(pid.to_owned());
                }
            }
        }
        let s_ids: std::collections::HashSet<String> = m.sessions.keys().cloned().collect();
        (root, eng, m.settings.clone(), m.projects.clone(), t_ids, s_ids)
    };

    let current_view = view(&engine, &pool_root)?;
    let slots = current_view["slots"].as_array().cloned().unwrap_or_default();
    let vhdx_enabled = current_view["vhdxConfig"].is_object();
    let limits = crate::domain::pool_toml_limits(&pool_root);

    let plan = plan_pool_shrink_with_sizes(
        &pool_root,
        &slots,
        &projects,
        &limits,
        &opts,
        vhdx_enabled,
        &active_tasks,
        &active_sessions,
        vhdx_file_size_gb,
    );

    let limits_json = json!({
        "maxSlots": limits.max_slots,
        "maxPerBranch": limits.max_per_branch,
        "defaultKeep": opts.default_keep.unwrap_or(limits.default_keep),
        "keepByBranch": if opts.keep_by_branch.is_empty() {
            json!(limits.keep_by_branch)
        } else {
            let mut merged = limits.keep_by_branch.clone();
            for (k, v) in &opts.keep_by_branch { merged.insert(k.clone(), *v); }
            json!(merged)
        },
        "minBaseFreeGiB": limits.min_base_free_gib,
    });

    if opts.dry_run {
        let shrunk_preview: Vec<Value> = plan.to_shrink.iter().map(|i| json!({
            "slot": i.slot_id, "branch": i.branch, "vhdx": i.is_vhdx,
            "sizeBeforeGB": i.vhdx_size_gb.map(|g| (g * 100.0).round() / 100.0),
        })).collect();
        let reset_preview: Vec<Value> = plan.to_reset.iter().map(|i| json!({
            "slot": i.slot_id, "branch": i.branch,
            "sizeBeforeGB": i.vhdx_size_gb.map(|g| (g * 100.0).round() / 100.0),
        })).collect();
        return Ok(json!({
            "ok": true,
            "poolId": pool_id,
            "dryRun": true,
            "limits": limits_json,
            "shrunk": shrunk_preview,
            "reset": reset_preview,
            "skipped": plan.skipped,
            "kept": plan.kept,
            "errors": [],
            "freedGB": 0.0,
            "summary": format!("预览：将缩容 {} 个槽位，重置 {} 个空闲 VHDX 子盘（跳过 {} 个）", plan.to_shrink.len(), plan.to_reset.len(), plan.skipped.len()),
        }));
    }

    let mut shrunk_out: Vec<Value> = Vec::new();
    let mut reset_out: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut freed_gb = 0.0f64;

    for item in &plan.to_shrink {
        let slot_id = &item.slot_id;
        let step_res: Result<(), String> = (|| {
            if let Some(ref card) = item.card {
                let rel_req = json!({
                    "action": "release-card",
                    "settings": settings,
                    "project": card,
                    "clearLink": true,
                });
                crate::tasks::run_sync_action(state, rel_req, 120)?;
                if let Some(card_id) = card["id"].as_str() {
                    if let Ok(mut m) = state.model.lock() {
                        m.projects.retain(|p| p["id"].as_str() != Some(card_id));
                        let _ = crate::domain::persist(state, &m);
                    }
                }
            } else if let Some(ref copy) = item.copy {
                let _ = engine_call(
                    &engine,
                    &pool_root,
                    "unhold",
                    &[
                        "--branch", &item.branch,
                        "--copy", copy,
                        "--hold-id", "filauncher:shrink-orphan",
                        "--confirm-closed",
                        "--release-lease",
                        "--clear-link",
                    ],
                )?;
            }
            apply(&engine, &pool_root, &json!({"action": "remove", "slot": slot_id}))?;
            let purge_req = json!({
                "action": "slot-purge",
                "auditSource": "pool-shrink",
                "poolRoot": pool_root,
                "slot": slot_id,
                "settings": settings,
                "project": {"id": format!("shrink:{pool_id}"), "origin": "tool"},
            });
            crate::tasks::run_sync_action(state, purge_req, 600)?;
            Ok(())
        })();

        match step_res {
            Ok(()) => {
                if item.is_vhdx {
                    if let Some(sz) = item.vhdx_size_gb {
                        freed_gb += sz;
                    }
                    crate::logs::record_vhdx_event(state, json!({
                        "source": "pool-shrink",
                        "action": "vhdx-slot-shrink",
                        "poolId": pool_id,
                        "poolRoot": pool_root,
                        "slot": slot_id,
                        "sizeBeforeGB": item.vhdx_size_gb.map(|g| (g * 100.0).round() / 100.0),
                        "sizeAfterGB": 0.0,
                        "ok": true,
                        "summary": format!("定时缩容回收自动扩容槽位 {slot_id}（{}）", item.branch),
                    }));
                }
                shrunk_out.push(json!({
                    "slot": slot_id,
                    "branch": item.branch,
                    "vhdx": item.is_vhdx,
                    "sizeBeforeGB": item.vhdx_size_gb.map(|g| (g * 100.0).round() / 100.0),
                }));
            }
            Err(err) => {
                errors.push(json!({"slot": slot_id, "action": "shrink", "error": err}));
            }
        }
    }

    for item in &plan.to_reset {
        let slot_id = &item.slot_id;
        let reset_req = json!({
            "action": "vhdx-slot-reset",
            "auditSource": "pool-shrink",
            "poolId": pool_id,
            "poolRoot": pool_root,
            "slot": slot_id,
            "settings": settings,
            "project": {"id": format!("vhdx:{pool_id}"), "origin": "tool"},
        });
        match crate::tasks::run_sync_action(state, reset_req, 120) {
            Ok(resp) => {
                let before = resp["sizeBeforeGB"].as_f64().or(item.vhdx_size_gb).unwrap_or(0.0);
                let after = resp["sizeAfterGB"].as_f64().unwrap_or(0.0);
                if before > after {
                    freed_gb += before - after;
                }
                crate::logs::record_vhdx_event(state, json!({
                    "source": "pool-shrink",
                    "action": "vhdx-slot-reset",
                    "poolId": pool_id,
                    "poolRoot": pool_root,
                    "slot": slot_id,
                    "sizeBeforeGB": resp.get("sizeBeforeGB").cloned().unwrap_or(Value::Null),
                    "sizeAfterGB": resp.get("sizeAfterGB").cloned().unwrap_or(Value::Null),
                    "ok": true,
                    "summary": resp["summary"].as_str().unwrap_or("定时维护重置空闲 VHDX 子盘"),
                }));
                reset_out.push(json!({
                    "slot": slot_id,
                    "branch": item.branch,
                    "sizeBeforeGB": (before * 100.0).round() / 100.0,
                    "sizeAfterGB": (after * 100.0).round() / 100.0,
                }));
            }
            Err(err) => {
                errors.push(json!({"slot": slot_id, "action": "reset", "error": err}));
            }
        }
    }

    if !shrunk_out.is_empty() || !reset_out.is_empty() {
        if let Ok(v) = view(&engine, &pool_root) {
            sync_view_to_model(state, &pool_root, &v);
        }
    }

    let freed_rounded = (freed_gb * 100.0).round() / 100.0;
    let summary = format!(
        "工程池「{pool_id}」缩容 {} 个槽位，重置 {} 个空闲 VHDX 子盘，释放约 {:.2} GiB{}",
        shrunk_out.len(),
        reset_out.len(),
        freed_rounded,
        if errors.is_empty() { String::new() } else { format!("，失败 {} 项", errors.len()) }
    );
    Ok(json!({
        "ok": errors.is_empty(),
        "poolId": pool_id,
        "dryRun": false,
        "limits": limits_json,
        "shrunk": shrunk_out,
        "reset": reset_out,
        "skipped": plan.skipped,
        "kept": plan.kept,
        "errors": errors,
        "freedGB": freed_rounded,
        "summary": summary,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_slot(id: &str, branch: &str, link: &str, state: &str, last_used: &str, vhdx: bool) -> Value {
        let mut s = json!({
            "id": id,
            "branch": branch,
            "linkName": link,
            "state": state,
            "holds": [],
            "lease": Value::Null,
            "lastUsed": last_used,
            "copy": format!("copy-{id}"),
        });
        if vhdx {
            s["vhdx"] = json!({"base": "b01", "child": id, "vhdxPath": format!("G:/vhdx/{id}.vhdx"), "blockSizeMB": 1});
        }
        s
    }

    fn mk_auto_card(id: &str, pool_root: &str, branch: &str, link: &str, copy: &str) -> Value {
        json!({
            "id": id,
            "origin": "pool",
            "poolId": "full",
            "poolRoot": pool_root,
            "branch": branch,
            "linkName": link,
            "copyId": copy,
            "source": "api",
            "pinnedSlot": false,
            "claimable": false,
            "claim": Value::Null,
            "note": "自动扩容槽位",
        })
    }

    #[test]
    fn plan_shrinks_only_idle_auto_expand_slots_and_resets_large_kept_vhdx() {
        let pool_root = "D:/PoolFull";
        let mut limits = crate::domain::PoolAutoExpandLimits::default();
        limits.default_keep = 1;
        limits.keep_by_branch.insert("trunk".into(), 4);

        let slots = vec![
            mk_slot("s01", "trunk", "trunk-verify", "idle", "2026-12-28T01:00:00Z", true),
            mk_slot("s02", "trunk", "trunk-auto-1", "idle", "2026-12-28T02:00:00Z", true),
            mk_slot("s03", "trunk", "trunk-auto-2", "idle", "2026-12-28T03:00:00Z", true),
            mk_slot("s04", "trunk", "trunk-auto-3", "occupied", "2026-12-28T04:00:00Z", true),
            mk_slot("s05", "trunk", "trunk-auto-4", "idle", "2026-12-28T05:00:00Z", true),
            mk_slot("s06", "trunk", "trunk-auto-5", "idle", "2026-12-28T06:00:00Z", true),
            mk_slot("s07", "feat", "feat-main", "idle", "2026-12-28T01:00:00Z", true),
            mk_slot("s08", "feat", "feat-auto-1", "idle", "2026-12-28T02:00:00Z", true),
            mk_slot("s09", "feat", "feat-auto-2", "idle", "2026-12-28T03:00:00Z", true),
            mk_slot("s10", "trunk", "story1", "idle", "2026-12-28T00:00:00Z", true),
        ];

        let projects = vec![
            json!({"id": "c-main", "origin": "pool", "poolRoot": pool_root, "branch": "trunk", "linkName": "trunk-verify", "source": "manual", "pinnedSlot": false, "claimable": false, "claim": Value::Null}),
            mk_auto_card("c-a1", pool_root, "trunk", "trunk-auto-1", "copy-s02"),
            mk_auto_card("c-a2", pool_root, "trunk", "trunk-auto-2", "copy-s03"),
            mk_auto_card("c-a3", pool_root, "trunk", "trunk-auto-3", "copy-s04"),
            mk_auto_card("c-a4", pool_root, "trunk", "trunk-auto-4", "copy-s05"),
            mk_auto_card("c-a5", pool_root, "trunk", "trunk-auto-5", "copy-s06"),
            json!({"id": "c-f0", "origin": "pool", "poolRoot": pool_root, "branch": "feat", "linkName": "feat-main", "source": "manual", "pinnedSlot": false, "claimable": false, "claim": Value::Null}),
            mk_auto_card("c-f1", pool_root, "feat", "feat-auto-1", "copy-s08"),
            mk_auto_card("c-f2", pool_root, "feat", "feat-auto-2", "copy-s09"),
            // 固定独占的 api 卡（如 story1）绝不能被缩容
            json!({"id": "c-story1", "origin": "pool", "poolRoot": pool_root, "branch": "trunk", "linkName": "story1", "copyId": "copy-s10", "source": "api", "pinnedSlot": true, "claimable": false, "claim": Value::Null}),
        ];

        let sizes: std::collections::HashMap<&str, f64> = [
            ("s01", 150.0), // manual, kept, >= 120 -> reset
            ("s02", 40.0),
            ("s03", 180.0), // largest auto -> shrink
            ("s04", 200.0), // busy -> skip
            ("s05", 60.0),  // 2nd auto -> shrink
            ("s06", 130.0), // 3rd auto -> shrink (excess=3 for trunk 7-4)
            ("s07", 240.0), // manual feat, kept, >= 120 -> reset
            ("s08", 50.0),  // shrink
            ("s09", 90.0),  // shrink
            ("s10", 160.0), // pinned story1, kept, >= 120 -> reset
        ].into_iter().collect();

        let opts = ShrinkOptions {
            branch: None,
            default_keep: None,
            keep_by_branch: std::collections::BTreeMap::new(),
            reset_idle: false,
            reset_over_gb: Some(120.0),
            dry_run: true,
        };
        let empty = std::collections::HashSet::new();
        let plan = plan_pool_shrink_with_sizes(
            pool_root,
            &slots,
            &projects,
            &limits,
            &opts,
            true,
            &empty,
            &empty,
            |s| sizes.get(s["id"].as_str().unwrap_or("")).copied(),
        );

        let shrunk_ids: Vec<&str> = plan.to_shrink.iter().map(|i| i.slot_id.as_str()).collect();
        // feat: 3-1=2 -> s09(90), s08(50)
        // trunk: 7-4=3 -> s03(180), s06(130), s05(60); s01/s10 manual/pinned, s04 busy
        assert!(shrunk_ids.contains(&"s03"));
        assert!(shrunk_ids.contains(&"s06"));
        assert!(shrunk_ids.contains(&"s05"));
        assert!(shrunk_ids.contains(&"s08"));
        assert!(shrunk_ids.contains(&"s09"));
        assert_eq!(shrunk_ids.len(), 5);
        assert!(!shrunk_ids.contains(&"s01"));
        assert!(!shrunk_ids.contains(&"s04"));
        assert!(!shrunk_ids.contains(&"s10"));

        let reset_ids: Vec<&str> = plan.to_reset.iter().map(|i| i.slot_id.as_str()).collect();
        assert!(reset_ids.contains(&"s01"));
        assert!(reset_ids.contains(&"s07"));
        assert!(reset_ids.contains(&"s10"));
        assert!(!reset_ids.contains(&"s04")); // busy
        assert!(!reset_ids.contains(&"s02")); // 40GB < 120GB
    }
}
