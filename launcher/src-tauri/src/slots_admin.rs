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
        "storage": pool.get("storage").cloned().unwrap_or(json!({}))
    }))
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
            let v = view(&engine, &root)?;
            sync_view_to_model(state, &root, &v);
            Ok(v)
        }
        "POST" => {
            if body["action"].as_str() == Some("purge") {
                return start_purge(state, id, &label, &root, &engine, &body);
            }
            let res = apply(&engine, &root, &body)?;
            if res["view"].is_object() { sync_view_to_model(state, &root, &res["view"]); }
            Ok(res)
        }
        _ => Err("接口或方法不存在".into()),
    }
}
