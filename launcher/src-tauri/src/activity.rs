//! 工程运行时单一真相源（ProjectActivity + Capabilities）。
//!
//! 职责：
//! 1. 将 `tasks`（运行中/排队中受管任务）与 `occupancy`（Launcher 跟踪的 GUI 会话）合成为单一的
//!    `activity` 视图，供前端纯渲染，彻底消除「正在执行 + 未占用 + 无按钮高亮」的状态分裂（Issue #1）。
//! 2. 由后端统一计算卡片操作权限 `capabilities`（`canRemove` / `canUpdate` / `canRelease` / `canBorrow`），
//!    避免前后端各写一套条件判断导致回归。
//! 3. 文件锁冲突守卫（Preflight + Reactive 句柄归因 + 策略恢复）已统一收敛到 `lock_guard.rs`。

use crate::domain::{is_pooled, normalize_root, root_key, Model};
use serde_json::{json, Value};

const STATE_NAMES: &[(&str, &str)] = &[
    ("ready", "就绪"),
    ("unmounted", "未挂槽"),
    ("unchecked", "待刷新"),
    ("missing", "目录丢失"),
    ("blocked", "无法使用"),
];

fn state_name(raw: &str) -> &str {
    STATE_NAMES
        .iter()
        .find(|(k, _)| *k == raw)
        .map(|(_, v)| *v)
        .unwrap_or("待刷新")
}

pub fn task_is_active(task: &Value) -> bool {
    matches!(task["state"].as_str(), Some("queued" | "working"))
}

/// 为单个水合后的工程卡片派生统一的 `activity` 运行时活动视图。
pub fn derive_activity(m: &Model, card: &Value, occupancy_view: &Value) -> Value {
    derive_activity_from_tasks(&m.tasks, card, occupancy_view)
}

pub fn derive_activity_from_tasks(
    tasks: &std::collections::BTreeMap<String, Value>,
    card: &Value,
    occupancy_view: &Value,
) -> Value {
    let project_id = card["id"].as_str().unwrap_or("");
    let origin = card["origin"].as_str().unwrap_or("");
    let self_managed = matches!(origin, "direct" | "local" | "git");

    // 找出本工程当前活跃的任务（queued / working），优先最新的一条。
    let active_task = tasks
        .values()
        .rev()
        .find(|t| t["projectId"].as_str() == Some(project_id) && task_is_active(t));

    let tracked_app_ids: Vec<String> = occupancy_view["appIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();

    let mut running_tool_ids = tracked_app_ids.clone();
    let task_summary = if let Some(t) = active_task {
        let tid = t["toolId"].as_str().unwrap_or("").trim().to_owned();
        if !tid.is_empty() && !running_tool_ids.iter().any(|x| x == &tid) {
            running_tool_ids.push(tid.clone());
        }
        let tlabel = t["toolLabel"].as_str().unwrap_or("").trim().to_owned();
        json!({
            "id": t["id"],
            "action": t["action"],
            "toolId": if tid.is_empty() { Value::Null } else { json!(tid) },
            "toolLabel": if tlabel.is_empty() { Value::Null } else { json!(tlabel) },
            "runMode": t["runMode"],
            "state": t["state"],
            "message": t["message"],
            "logId": t["logId"],
            "cancelable": t["cancelable"] == true,
        })
    } else {
        Value::Null
    };

    let busy = active_task.is_some();
    let occ_state = occupancy_view["state"].as_str().unwrap_or("");
    let occupied = matches!(occ_state, "active" | "idle" | "releasing") || card["inspection"]["held"] == true;
    let state = if busy {
        "working"
    } else if occupied {
        "occupied"
    } else {
        "idle"
    };

    let display_state = if let Some(t) = active_task {
        let msg = t["message"].as_str().unwrap_or("").trim();
        let tlabel = t["toolLabel"].as_str().unwrap_or("").trim();
        let is_queued = t["state"].as_str() == Some("queued");
        if is_queued && !msg.is_empty() {
            msg.to_owned()
        } else if !tlabel.is_empty() {
            if msg.is_empty() || msg == "正在执行" || msg == "等待执行" {
                format!("正在执行 · {tlabel}")
            } else if msg.contains(tlabel) {
                msg.to_owned()
            } else {
                format!("{tlabel} · {msg}")
            }
        } else if !msg.is_empty() {
            msg.to_owned()
        } else {
            "正在执行".to_owned()
        }
    } else {
        state_name(card["inspection"]["state"].as_str().unwrap_or("unchecked")).to_owned()
    };

    // 本地/Git 工程执行受管任务且没有长期占用会话时，不显示误导性的「未占用」徽章。
    let show_occupancy_badge = !(self_managed && busy && !occupied);

    json!({
        "state": state,
        "busy": busy,
        "task": task_summary,
        "runningToolIds": running_tool_ids,
        "trackedAppIds": tracked_app_ids,
        "displayState": display_state,
        "showOccupancyBadge": show_occupancy_badge,
    })
}

/// 为单个水合后的工程卡片派生统一的操作能力集合 `capabilities`。
pub fn derive_capabilities(card: &Value, occupancy_view: &Value) -> Value {
    let origin = card["origin"].as_str().unwrap_or("");
    let self_managed = matches!(origin, "direct" | "local" | "git");
    let pinned_slot = crate::domain::is_pinned_slot(card);
    let ready = card["inspection"]["state"].as_str() == Some("ready");
    let held = card["inspection"]["held"] == true;
    let occ_state = occupancy_view["state"].as_str().unwrap_or("");
    let locked = held || matches!(occ_state, "active" | "idle" | "releasing");
    let copy_pending = card["copyPending"] == true;

    json!({
        "canRemove": true,
        "canRelease": !self_managed && !pinned_slot,
        "canBorrow": false,
        "canUpdate": !self_managed && ready && if pinned_slot { !copy_pending && occ_state != "active" } else { !locked },
        "canPrepare": is_pooled(card) && !ready,
    })
}

/// 收集某个工程卡片所有用于匹配外部目录进程的根路径（去重）。
pub fn project_paths(card: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: Option<&str>| {
        let Some(s) = raw.map(normalize_root).filter(|s| !s.is_empty()) else { return };
        let key = root_key(&s);
        if !out.iter().any(|existing: &String| root_key(existing) == key) {
            out.push(s);
        }
    };
    push(card["root"].as_str());
    push(card["inspection"]["path"].as_str());
    push(card["inspection"]["physicalPath"].as_str());
    if is_pooled(card) {
        if let Some(pr) = card["poolRoot"].as_str().filter(|s| !s.is_empty()) {
            let ln = crate::domain::branch_dir_name(&crate::domain::effective_link_name(card));
            if !ln.is_empty() {
                push(Some(&format!("{pr}/work/{ln}")));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn captured_task_surfaces_in_activity_and_hides_contradictory_unoccupied_badge() {
        let mut tasks = BTreeMap::new();
        tasks.insert(
            "t1".into(),
            json!({
                "id": "t1",
                "projectId": "local-1",
                "action": "open",
                "toolId": "app-build",
                "toolLabel": "应用构建",
                "runMode": "captured",
                "state": "working",
                "message": "正在执行",
                "logId": "t1",
                "cancelable": true,
            }),
        );
        let card = json!({
            "id": "local-1",
            "origin": "local",
            "root": "D:/workspace/Demo_Trunk1",
            "inspection": { "state": "ready", "held": false }
        });
        let activity = derive_activity_from_tasks(&tasks, &card, &Value::Null);
        assert_eq!(activity["state"], "working");
        assert_eq!(activity["busy"], true);
        assert_eq!(activity["runningToolIds"], json!(["app-build"]));
        assert_eq!(activity["trackedAppIds"], json!([]));
        assert_eq!(activity["displayState"], "正在执行 · 应用构建");
        assert_eq!(activity["showOccupancyBadge"], false, "本地工程执行 captured 且无长期会话时不得显示未占用");
    }

    #[test]
    fn activity_merges_tracked_sessions_and_active_task_without_duplicates() {
        let mut tasks = BTreeMap::new();
        tasks.insert(
            "t1".into(),
            json!({
                "id": "t1",
                "projectId": "p1",
                "action": "open",
                "toolId": "app-build",
                "toolLabel": "应用构建",
                "runMode": "captured",
                "state": "working",
                "message": "[2/9] SVN 更新工作副本",
                "logId": "t1",
                "cancelable": true,
            }),
        );
        let card = json!({
            "id": "p1",
            "origin": "pool",
            "poolRoot": "D:/Pool",
            "branch": "trunk",
            "inspection": { "state": "ready", "held": true }
        });
        let occ = json!({ "state": "active", "appIds": ["rider"] });
        let activity = derive_activity_from_tasks(&tasks, &card, &occ);
        assert_eq!(activity["runningToolIds"], json!(["rider", "app-build"]));
        assert_eq!(activity["trackedAppIds"], json!(["rider"]));
        assert_eq!(activity["displayState"], "应用构建 · [2/9] SVN 更新工作副本");
        assert_eq!(activity["showOccupancyBadge"], true);

        let caps = derive_capabilities(&card, &occ);
        assert_eq!(caps["canRemove"], true);
        assert_eq!(caps["canRelease"], true);
        assert_eq!(caps["canBorrow"], false);
        assert_eq!(caps["canUpdate"], false, "受保护时不允许更新");
    }
}
