//! 工具三元模型（tool / provider / chain）与声明式工具链的核心逻辑：
//! - 工具类型判定与向后兼容（`helper: true` ↔ `kind: "provider"`）
//! - 链步骤结构校验、禁止引用参数提供器、嵌套链环检测与深度/展开步数护栏
//! - 嵌套链递归展平与外层 `paramValues` / `use` / `literal` / `ignore` / `lockPolicy` 逐层绑定传递
//! - 工具链宿主属性自动聚合（`deps`、`mutex`、`concurrency`、`conflictProcesses`、`projectTarget`）

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

pub const MAX_CHAIN_STEPS: usize = 32;
pub const MAX_CHAIN_DEPTH: usize = 8;
pub const MAX_EXPANDED_STEPS: usize = 64;

/// 统一读取工具三元类型：`tool`（原子工具，默认）、`provider`（参数提供器）、`chain`（声明式工具链）。
pub fn tool_kind(app: &Value) -> &'static str {
    match app["kind"].as_str().map(str::trim) {
        Some("provider") => "provider",
        Some("chain") => "chain",
        Some("tool") => "tool",
        _ => if app["helper"] == true { "provider" } else { "tool" },
    }
}

pub fn is_provider(app: &Value) -> bool { tool_kind(app) == "provider" }
pub fn is_chain(app: &Value) -> bool { tool_kind(app) == "chain" }

/// 归一化单条工具配置的 `kind` / `helper` / `steps` / `runMode`。
pub fn normalize_app(map: &mut Map<String, Value>) {
    let raw_kind = map.get("kind").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let helper_flag = map.get("helper").and_then(Value::as_bool) == Some(true);
    let kind = match raw_kind {
        "provider" => "provider",
        "chain" => "chain",
        "tool" => "tool",
        _ => if helper_flag { "provider" } else { "tool" },
    };
    map.insert("kind".into(), json!(kind));
    if kind == "provider" {
        map.insert("helper".into(), json!(true));
    } else {
        map.remove("helper");
    }
    if kind == "chain" {
        if !map.get("steps").is_some_and(Value::is_array) {
            map.insert("steps".into(), json!([]));
        }
        // 工具链始终以托管流水线方式执行；非空 command/cwd 不报错但统一确保字段类型合法。
        map.entry("command".to_owned()).or_insert_with(|| json!(""));
        map.entry("track".to_owned()).or_insert_with(|| json!(""));
        map.entry("cwd".to_owned()).or_insert_with(|| json!(""));
        map.insert("runMode".into(), json!("captured"));
        map.insert("console".into(), json!(false));
    } else {
        map.remove("steps");
        if map.get("track").is_none_or(Value::is_null) {
            map.insert("track".into(), json!(""));
        }
        if map.get("cwd").is_none_or(Value::is_null) {
            map.insert("cwd".into(), json!(""));
        }
    }
}

/// 步骤元素：字符串 ID，或 `{id, params?, use?, literal?, ignore?, lockPolicy?}`。
pub fn step_id(item: &Value) -> Result<&str, String> {
    let id = if let Some(s) = item.as_str() {
        s
    } else {
        item["id"].as_str().ok_or("步骤须为工具 ID 字符串或 {id, params}")?
    };
    if id.is_empty() || id.len() > 64 {
        return Err(format!("步骤 ID 不合法：{id}"));
    }
    Ok(id)
}

/// 变量名规则：字母开头，仅字母、数字、下划线和点，最长 64；用于 use/literal 的键与 ignore 的元素。
fn valid_var_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}

fn validate_var_map(id: &str, field: &str, value: &Value) -> Result<(), String> {
    let Some(map) = value.as_object() else {
        return Err(format!("步骤 {id} 的 {field} 须为对象"));
    };
    for (name, val) in map {
        if !valid_var_name(name) {
            return Err(format!("步骤 {id} 的 {field} 变量名不合法：{name}"));
        }
        let Some(text) = val.as_str() else {
            return Err(format!("步骤 {id} 的 {field} 的 {name} 须为字符串"));
        };
        if text.len() > 1024 {
            return Err(format!("步骤 {id} 的 {field} 的 {name} 过长"));
        }
    }
    Ok(())
}

fn validate_ignore(id: &str, value: &Value) -> Result<(), String> {
    let Some(list) = value.as_array() else {
        return Err(format!("步骤 {id} 的 ignore 须为数组"));
    };
    if list.len() > 32 {
        return Err(format!("步骤 {id} 的 ignore 最多 32 项"));
    }
    for item in list {
        let Some(name) = item.as_str() else {
            return Err(format!("步骤 {id} 的 ignore 须为变量名字符串"));
        };
        if !valid_var_name(name) {
            return Err(format!("步骤 {id} 的 ignore 变量名不合法：{name}"));
        }
    }
    Ok(())
}

fn validate_on_error(settings: &Value, id: &str, value: &Value) -> Result<(), String> {
    let Some(map) = value.as_object() else {
        return Err(format!("步骤 {id} 的 onError 须为对象（按错误码映射处理规则）"));
    };
    if map.len() > 16 {
        return Err(format!("步骤 {id} 的 onError 规则最多 16 条"));
    }
    let apps = settings["apps"].as_array();
    for (code, rule) in map {
        let code_ok = code == "*"
            || (!code.is_empty()
                && code.len() <= 48
                && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        if !code_ok {
            return Err(format!("步骤 {id} 的 onError 错误码不合法：{code}"));
        }
        let action = if let Some(s) = rule.as_str() {
            s
        } else if let Some(obj) = rule.as_object() {
            obj.get("action").and_then(Value::as_str).unwrap_or("")
        } else {
            return Err(format!("步骤 {id} 的 onError.{code} 须为字符串或规则对象"));
        };
        if !matches!(action, "throw" | "ignore" | "retry" | "recover") {
            return Err(format!("步骤 {id} 的 onError.{code}.action 只能是 throw、ignore、retry 或 recover"));
        }
        if let Some(obj) = rule.as_object() {
            if let Some(mr) = obj.get("maxRetries") {
                let valid = mr.as_u64().is_some_and(|n| (1..=3).contains(&n));
                if !valid {
                    return Err(format!("步骤 {id} 的 onError.{code}.maxRetries 须为 1~3 的整数"));
                }
            }
            if action == "recover" {
                let tid = obj.get("toolId").and_then(Value::as_str).unwrap_or("");
                if tid.is_empty() {
                    return Err(format!("步骤 {id} 的 onError.{code} 为 recover 时必须指定 toolId"));
                }
                let Some(target) = apps.into_iter().flatten().find(|a| a["id"].as_str() == Some(tid)) else {
                    return Err(format!("步骤 {id} 的 onError.{code}.toolId「{tid}」未在工具列表中配置"));
                };
                if is_provider(target) || is_chain(target) {
                    return Err(format!("步骤 {id} 的 onError.{code}.toolId「{tid}」必须是原子工具"));
                }
                if let Some(lit) = obj.get("literal") {
                    validate_var_map(tid, "onError.literal", lit)?;
                }
            }
        }
    }
    Ok(())
}

/// 校验步骤数组本身（每项指向已配置且非 `provider` 的工具/工具链，变量绑定、锁策略与 onError 合法）。
pub fn validate_steps(settings: &Value, list: &Value, owner_label: &str) -> Result<(), String> {
    let Some(items) = list.as_array() else {
        return Err(format!("「{owner_label}」的步骤必须是数组"));
    };
    if items.len() > MAX_CHAIN_STEPS {
        return Err(format!("「{owner_label}」的步骤最多 {MAX_CHAIN_STEPS} 项"));
    }
    let apps = settings["apps"].as_array();
    for item in items {
        let id = step_id(item)?;
        let Some(target) = apps.into_iter().flatten().find(|a| a["id"].as_str() == Some(id)) else {
            return Err(format!("「{owner_label}」的步骤 {id} 未在「工具」里配置"));
        };
        if is_provider(target) {
            return Err(format!("「{owner_label}」的步骤 {id} 是参数提供器，不能放入工具链"));
        }
        if let Some(params) = item.get("params") {
            if !params.is_string() {
                return Err(format!("步骤 {id} 的 params 须为字符串"));
            }
            if params.as_str().unwrap_or("").len() > 1024 {
                return Err(format!("步骤 {id} 的 params 过长"));
            }
        }
        for field in ["use", "literal"] {
            if let Some(value) = item.get(field) {
                validate_var_map(id, field, value)?;
            }
        }
        if let Some(ignore) = item.get("ignore") {
            validate_ignore(id, ignore)?;
        }
        if let Some(on_err) = item.get("onError").filter(|v| !v.is_null()) {
            validate_on_error(settings, id, on_err)?;
        }
        crate::lock_guard::validate_policy_field(&format!("步骤 {id}"), item.get("lockPolicy"))?;
    }
    Ok(())
}

/// 校验全部工具链：步骤语法、非 provider、无循环引用、嵌套深度与展平总步数不超限。
pub fn validate_all_chains(settings: &Value) -> Result<(), String> {
    let Some(apps) = settings["apps"].as_array() else { return Ok(()) };
    for app in apps {
        if !is_chain(app) { continue; }
        let id = app["id"].as_str().unwrap_or("");
        let label = app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        validate_steps(settings, &app["steps"], label)?;
        if let Some(on_err) = app.get("onError").filter(|v| !v.is_null()) {
            validate_on_error(settings, label, on_err)?;
        }
    }
    for app in apps {
        if !is_chain(app) { continue; }
        let id = app["id"].as_str().unwrap_or("");
        let _ = flatten_chain_steps(settings, id, None, None, false)?;
    }
    Ok(())
}

fn find_app<'a>(settings: &'a Value, id: &str) -> Option<&'a Value> {
    settings["apps"].as_array()?.iter().find(|a| a["id"].as_str() == Some(id))
}

fn step_object(item: &Value) -> Result<Map<String, Value>, String> {
    if let Some(id) = item.as_str() {
        let mut m = Map::new();
        m.insert("id".into(), json!(id));
        return Ok(m);
    }
    item.as_object().cloned().ok_or_else(|| "步骤须为字符串或对象".into())
}

fn str_map(val: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                out.insert(k.clone(), s.to_owned());
            }
        }
    }
    out
}

fn str_list(val: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = val.and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str() {
                if !out.iter().any(|x| x == s) { out.push(s.to_owned()); }
            }
        }
    }
    out
}

/// 将任意工具或嵌套工具链递归展平为线性原子步骤列表。
///
/// - `outer_params`：调用方传入的 `paramValues`（仅处理字符串值；空字符串表示该参数为空/忽略）。
/// - `outer_lock_policy`：外层覆盖的 `lockPolicy`（若子步骤自身未显式声明，则沿用外层）。
/// - `strict_params`：执行/预览时设为 `true`，检查链级 `paramDefs` 中的必填参数；配置校验时设为 `false`。
pub fn flatten_chain_steps(
    settings: &Value,
    target_id: &str,
    outer_params: Option<&Map<String, Value>>,
    outer_lock_policy: Option<&str>,
    strict_params: bool,
) -> Result<Vec<Value>, String> {
    let Some(app) = find_app(settings, target_id) else {
        return Err(format!("工具「{target_id}」不存在"));
    };
    if is_provider(app) {
        return Err(format!("「{target_id}」是参数提供器，不能直接执行"));
    }
    let mut initial_env: BTreeMap<String, String> = BTreeMap::new();
    if let Some(pv) = outer_params {
        for (k, v) in pv {
            if let Some(s) = v.as_str() {
                initial_env.insert(k.clone(), s.to_owned());
            }
        }
    }
    if !is_chain(app) {
        // 单个原子工具也可统一包装为 1 步，供定时任务直连原子工具复用流水线引擎。
        let mut step = Map::new();
        step.insert("id".into(), json!(target_id));
        if !initial_env.is_empty() {
            step.insert("outerParams".into(), json!(initial_env));
        }
        if let Some(lp) = outer_lock_policy.filter(|s| !s.is_empty()) {
            step.insert("lockPolicy".into(), json!(lp));
        }
        return Ok(vec![Value::Object(step)]);
    }

    let mut out = Vec::new();
    let mut stack = Vec::new();
    expand_chain_recursive(
        settings,
        app,
        &initial_env,
        &BTreeMap::new(),
        outer_lock_policy,
        None,
        strict_params,
        &mut stack,
        &mut out,
    )?;
    Ok(out)
}

fn merge_on_error(base: Option<&Map<String, Value>>, extra: Option<&Value>) -> Option<Map<String, Value>> {
    let mut merged = base.cloned().unwrap_or_default();
    if let Some(obj) = extra.and_then(Value::as_object) {
        for (k, v) in obj {
            merged.insert(k.clone(), v.clone());
        }
    }
    if merged.is_empty() { None } else { Some(merged) }
}

#[allow(clippy::too_many_arguments)]
fn expand_chain_recursive(
    settings: &Value,
    chain_app: &Value,
    incoming_env: &BTreeMap<String, String>,
    incoming_redirects: &BTreeMap<String, String>,
    inherited_lock_policy: Option<&str>,
    inherited_on_error: Option<&Map<String, Value>>,
    strict_params: bool,
    stack: &mut Vec<String>,
    out: &mut Vec<Value>,
) -> Result<(), String> {
    let chain_id = chain_app["id"].as_str().unwrap_or("");
    let chain_label = chain_app["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(chain_id);

    if let Some(pos) = stack.iter().position(|x| x == chain_id) {
        let mut cycle: Vec<&str> = stack[pos..].iter().map(String::as_str).collect();
        cycle.push(chain_id);
        return Err(format!("工具链存在循环引用：{}", cycle.join(" → ")));
    }
    if stack.len() >= MAX_CHAIN_DEPTH {
        return Err(format!("工具链「{chain_label}」嵌套深度超过上限（最多 {MAX_CHAIN_DEPTH} 层）"));
    }
    stack.push(chain_id.to_owned());

    // 合并本层链的 paramDefs 与 incoming_env：
    // - 显式传入的值优先；
    // - 未传时若声明了不含运行时占位符的静态 default，写入 chain_env；
    // - 仍为空且 required=true（且不在 incoming_redirects 中）：strict_params 时拒绝执行。
    let mut chain_env = incoming_env.clone();
    let chain_redirects = incoming_redirects.clone();
    if let Some(defs) = chain_app["paramDefs"].as_array() {
        for def in defs {
            let Some(name) = def["name"].as_str().filter(|s| !s.is_empty()) else { continue };
            if chain_redirects.contains_key(name) {
                continue;
            }
            if !chain_env.contains_key(name) {
                let default_raw = def["default"].as_str().unwrap_or("");
                if !default_raw.is_empty() && !default_raw.contains('{') {
                    chain_env.insert(name.to_owned(), default_raw.to_owned());
                } else if default_raw.is_empty() {
                    chain_env.insert(name.to_owned(), String::new());
                }
            }
            let current = chain_env.get(name).map(String::as_str).unwrap_or("");
            if strict_params && current.is_empty() && def["required"] == true {
                let default_raw = def["default"].as_str().unwrap_or("");
                if default_raw.is_empty() {
                    let plabel = def["label"].as_str().filter(|s| !s.is_empty()).unwrap_or(name);
                    stack.pop();
                    return Err(format!("「{chain_label}」缺少必填参数：{plabel}（{name}）"));
                }
            }
        }
    }

    let chain_lock_policy = chain_app["lockPolicy"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(inherited_lock_policy);
    let chain_on_error = merge_on_error(inherited_on_error, chain_app.get("onError"));

    let steps = chain_app["steps"].as_array().cloned().unwrap_or_default();
    for raw_step in &steps {
        let obj = step_object(raw_step)?;
        let sid = step_id(raw_step)?;
        let Some(target) = find_app(settings, sid) else {
            stack.pop();
            return Err(format!("工具链「{chain_label}」引用的步骤「{sid}」不存在"));
        };
        if is_provider(target) {
            stack.pop();
            return Err(format!("工具链「{chain_label}」的步骤「{sid}」是参数提供器，不能执行"));
        }

        let step_use = str_map(obj.get("use"));
        let step_lit = str_map(obj.get("literal"));
        let step_ignore = str_list(obj.get("ignore"));
        let step_lp = obj.get("lockPolicy")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(chain_lock_policy);
        let step_on_error = merge_on_error(chain_on_error.as_ref(), obj.get("onError"));

        if is_chain(target) {
            // 嵌套子链：从本层 chain_env 继承同名参数，再叠加 step 的 ignore / use / literal 映射。
            let mut child_env = chain_env.clone();
            let mut child_redirects = chain_redirects.clone();
            for ign in &step_ignore {
                child_env.insert(ign.clone(), String::new());
                child_redirects.remove(ign);
            }
            for (k, src) in &step_use {
                if step_ignore.iter().any(|x| x == k) { continue; }
                if let Some(val) = chain_env.get(src) {
                    child_env.insert(k.clone(), val.clone());
                    child_redirects.remove(k);
                } else {
                    let target_src = chain_redirects.get(src).cloned().unwrap_or_else(|| src.clone());
                    child_redirects.insert(k.clone(), target_src);
                    child_env.remove(k);
                }
            }
            for (k, val) in &step_lit {
                if step_ignore.iter().any(|x| x == k) { continue; }
                child_env.insert(k.clone(), val.clone());
                child_redirects.remove(k);
            }
            expand_chain_recursive(
                settings,
                target,
                &child_env,
                &child_redirects,
                step_lp,
                step_on_error.as_ref(),
                strict_params,
                stack,
                out,
            )?;
            continue;
        }

        // 原子工具步骤：落地绑定并产出展平条目。
        if out.len() >= MAX_EXPANDED_STEPS {
            stack.pop();
            return Err(format!("工具链「{chain_label}」展开后的总步骤数超过上限（最多 {MAX_EXPANDED_STEPS} 步）"));
        }
        let mut resolved_use = BTreeMap::new();
        let mut resolved_lit = step_lit.clone();
        let mut resolved_ignore = step_ignore.clone();

        for (k, src) in &step_use {
            if resolved_ignore.iter().any(|x| x == k) { continue; }
            if let Some(val) = chain_env.get(src) {
                if val.is_empty() {
                    if !resolved_ignore.iter().any(|x| x == k) {
                        resolved_ignore.push(k.clone());
                    }
                    resolved_lit.remove(k);
                } else if !resolved_lit.contains_key(k) {
                    resolved_lit.insert(k.clone(), val.clone());
                }
            } else {
                let mapped = chain_redirects.get(src).cloned().unwrap_or_else(|| src.clone());
                resolved_use.insert(k.clone(), mapped);
            }
        }

        // 同名链级参数透传：若目标原子工具声明了同名 paramDef，且本步未显式 ignore/use/literal，则自动绑定。
        let mut outer_for_step = BTreeMap::new();
        for (k, v) in &chain_env {
            if !v.is_empty() {
                outer_for_step.insert(k.clone(), v.clone());
            }
        }
        if let Some(tdefs) = target["paramDefs"].as_array() {
            for def in tdefs {
                let Some(name) = def["name"].as_str().filter(|s| !s.is_empty()) else { continue };
                if resolved_ignore.iter().any(|x| x == name)
                    || resolved_lit.contains_key(name)
                    || resolved_use.contains_key(name)
                {
                    continue;
                }
                if let Some(redirect) = chain_redirects.get(name) {
                    resolved_use.insert(name.to_owned(), redirect.clone());
                } else if let Some(val) = chain_env.get(name) {
                    if val.is_empty() {
                        // 仅当链级参数显式传入空且目标参数非必填且无默认时，留给子工具自身 default/auto_ignore 处理；
                        // 若传入了明确非空值则写入 literal。
                    } else {
                        resolved_lit.insert(name.to_owned(), val.clone());
                    }
                }
            }
        }

        let mut flat = Map::new();
        flat.insert("id".into(), json!(sid));
        if let Some(p) = obj.get("params").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            flat.insert("params".into(), json!(p));
        }
        if !resolved_use.is_empty() {
            flat.insert("use".into(), json!(resolved_use));
        }
        if !resolved_lit.is_empty() {
            flat.insert("literal".into(), json!(resolved_lit));
        }
        if !resolved_ignore.is_empty() {
            flat.insert("ignore".into(), json!(resolved_ignore));
        }
        if !outer_for_step.is_empty() {
            flat.insert("outerParams".into(), json!(outer_for_step));
        }
        if let Some(lp) = step_lp {
            flat.insert("lockPolicy".into(), json!(lp));
        }
        if let Some(oe) = step_on_error {
            flat.insert("onError".into(), Value::Object(oe));
        }
        flat.insert("chainPath".into(), json!(stack.clone()));
        out.push(Value::Object(flat));
    }

    stack.pop();
    Ok(())
}

/// 工具链的聚合宿主属性。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ChainAggregate {
    pub deps: Vec<String>,
    pub mutex: Vec<String>,
    pub concurrency: Vec<String>,
    pub conflict_processes: Vec<String>,
    pub project_target: &'static str,
}

/// 收集一条工具链（或单个原子工具）展平后的全部宿主属性并集。
pub fn aggregate_tool(settings: &Value, target_id: &str) -> ChainAggregate {
    let mut agg = ChainAggregate { project_target: "none", ..Default::default() };
    let Ok(steps) = flatten_chain_steps(settings, target_id, None, None, false) else {
        return agg;
    };
    let mut seen_apps = HashSet::new();
    let mut has_optional = false;
    let mut has_required = false;

    for step in &steps {
        let Some(sid) = step["id"].as_str() else { continue };
        if !seen_apps.insert(sid.to_owned()) { continue; }
        let Some(app) = find_app(settings, sid) else { continue };

        for dep in app["deps"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let norm = dep.trim().to_ascii_lowercase();
            if !norm.is_empty() && !agg.deps.contains(&norm) { agg.deps.push(norm); }
        }
        for key in crate::tasks::mutex_keys(&app["mutex"]) {
            if !agg.mutex.contains(&key) { agg.mutex.push(key); }
        }
        for key in crate::concurrency::normalize_keys(&app["concurrency"]) {
            if !agg.concurrency.contains(&key) { agg.concurrency.push(key); }
        }
        for proc in crate::lock_guard::conflict_processes_of_profile(Some(app)) {
            if !agg.conflict_processes.iter().any(|x| x.eq_ignore_ascii_case(&proc)) {
                agg.conflict_processes.push(proc);
            }
        }
        match crate::domain::effective_project_target(app) {
            "required" => has_required = true,
            "optional" => has_optional = true,
            _ => {}
        }
    }
    agg.project_target = if has_required { "required" } else if has_optional { "optional" } else { "none" };
    agg
}

/// 对任意原子步骤数组聚合 mutex 标签。
pub fn aggregated_mutex_for_steps(settings: &Value, steps: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    for item in steps.as_array().into_iter().flatten() {
        let Ok(id) = step_id(item) else { continue };
        let Some(app) = find_app(settings, id) else { continue };
        let sub_keys = if is_chain(app) {
            aggregate_tool(settings, id).mutex
        } else {
            crate::tasks::mutex_keys(&app["mutex"])
        };
        for key in sub_keys {
            if !keys.contains(&key) { keys.push(key); }
        }
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_settings() -> Value {
        json!({
            "apps": [
                {
                    "id": "list-revs", "label": "列出版本", "kind": "provider",
                    "command": "list.py", "track": "", "console": false, "cwd": ""
                },
                {
                    "id": "svn-tool", "label": "SVN 工具", "kind": "tool",
                    "deps": ["svn"], "mutex": "svn-write", "concurrency": ["svn-io"],
                    "conflictProcesses": ["Unity.exe"], "projectTarget": "required",
                    "command": "svn.py --action {action} --revision {revision}",
                    "track": "", "console": false, "cwd": "{projectRoot}",
                    "paramDefs": [
                        {"name": "action", "required": true},
                        {"name": "revision", "required": false}
                    ]
                },
                {
                    "id": "schema-sync", "label": "协议同步", "kind": "tool",
                    "deps": ["git", "svn"], "mutex": ["svn-write", "proto"],
                    "concurrency": ["git-io"], "conflictProcesses": ["rider64.exe"],
                    "command": "proto.py {projectRoot}", "track": "", "console": false, "cwd": "{projectRoot}"
                },
                {
                    "id": "cmake-build", "label": "CMake 构建", "kind": "tool",
                    "deps": ["cmake"], "mutex": "build-editor", "concurrency": ["cmake-build"],
                    "conflictProcesses": ["Unity.exe", "MSBuild.exe"],
                    "command": "build.py --target {target}", "track": "", "console": false, "cwd": "{projectRoot}"
                },
                {
                    "id": "app-sync", "label": "代码与协议同步", "kind": "chain",
                    "paramDefs": [{"name": "revision", "label": "SVN 版本", "required": false}],
                    "steps": [
                        {"id": "svn-tool", "literal": {"action": "update"}, "use": {"revision": "revision"}},
                        {"id": "schema-sync"}
                    ]
                },
                {
                    "id": "app-build-all", "label": "快速增量构建", "kind": "chain",
                    "paramDefs": [{"name": "revision", "label": "SVN 版本", "required": false}],
                    "steps": [
                        {"id": "app-sync", "use": {"revision": "revision"}},
                        {"id": "cmake-build", "literal": {"target": "CoreModule,GraphModule"}},
                        {"id": "cmake-build", "literal": {"target": "AppCore_Editor"}}
                    ]
                }
            ]
        })
    }

    #[test]
    fn flattens_nested_chain_and_propagates_params() {
        let s = sample_settings();
        assert!(validate_all_chains(&s).is_ok());

        // 传入 revision 时逐层展开并写入 svn-tool 的 literal
        let mut pv = Map::new();
        pv.insert("revision".into(), json!("889900"));
        let steps = flatten_chain_steps(&s, "app-build-all", Some(&pv), None, true).unwrap();
        assert_eq!(steps.len(), 4);
        assert_eq!(steps[0]["id"], "svn-tool");
        assert_eq!(steps[0]["literal"]["action"], "update");
        assert_eq!(steps[0]["literal"]["revision"], "889900");
        assert_eq!(steps[0]["chainPath"], json!(["app-build-all", "app-sync"]));
        assert_eq!(steps[1]["id"], "schema-sync");
        assert_eq!(steps[2]["literal"]["target"], "CoreModule,GraphModule");
        assert_eq!(steps[3]["literal"]["target"], "AppCore_Editor");

        // 不传 revision 时自动转为 ignore，便于 Python 连同 --revision 开关一并剥离
        let empty_steps = flatten_chain_steps(&s, "app-build-all", None, None, true).unwrap();
        assert_eq!(empty_steps[0]["ignore"], json!(["revision"]));
        assert!(empty_steps[0]["literal"].get("revision").is_none());
    }

    #[test]
    fn detects_direct_and_indirect_chain_cycles() {
        let mut s = sample_settings();
        s["apps"].as_array_mut().unwrap().push(json!({
            "id": "chain-a", "label": "链A", "kind": "chain", "steps": ["chain-b"]
        }));
        s["apps"].as_array_mut().unwrap().push(json!({
            "id": "chain-b", "label": "链B", "kind": "chain", "steps": ["chain-a"]
        }));
        let err = validate_all_chains(&s).unwrap_err();
        assert!(err.contains("循环引用") && err.contains("chain-a"), "{err}");

        // 自引用
        let mut self_loop = sample_settings();
        self_loop["apps"].as_array_mut().unwrap().push(json!({
            "id": "loop", "label": "自循环", "kind": "chain", "steps": ["loop"]
        }));
        assert!(validate_all_chains(&self_loop).unwrap_err().contains("循环引用"));
    }

    #[test]
    fn rejects_provider_inside_chain() {
        let mut s = sample_settings();
        s["apps"].as_array_mut().unwrap().push(json!({
            "id": "bad-chain", "label": "非法链", "kind": "chain", "steps": ["list-revs"]
        }));
        assert!(validate_all_chains(&s).unwrap_err().contains("参数提供器"));
    }

    #[test]
    fn aggregates_host_properties_across_nested_chain() {
        let s = sample_settings();
        let agg = aggregate_tool(&s, "app-build-all");
        assert_eq!(agg.deps, vec!["svn", "git", "cmake"]);
        assert_eq!(agg.mutex, vec!["svn-write", "proto", "build-editor"]);
        assert_eq!(agg.concurrency, vec!["svn-io", "git-io", "cmake-build"]);
        assert_eq!(agg.conflict_processes, vec!["Unity.exe", "rider64.exe", "MSBuild.exe"]);
        assert_eq!(agg.project_target, "required");
    }

    #[test]
    fn normalizes_legacy_helper_flag_to_provider_kind() {
        let mut legacy = json!({"id": "p1", "helper": true}).as_object().unwrap().clone();
        normalize_app(&mut legacy);
        assert_eq!(legacy["kind"], "provider");
        assert_eq!(legacy["helper"], true);

        let mut plain = json!({"id": "t1"}).as_object().unwrap().clone();
        normalize_app(&mut plain);
        assert_eq!(plain["kind"], "tool");
        assert!(plain.get("helper").is_none());
        assert_eq!(plain["track"], "");
        assert_eq!(plain["cwd"], "");

        let mut bad_track = json!({"id": "t2", "track": 123}).as_object().unwrap().clone();
        normalize_app(&mut bad_track);
        assert_eq!(bad_track["track"], 123);

        let mut chain = json!({"id": "c1", "kind": "chain"}).as_object().unwrap().clone();
        normalize_app(&mut chain);
        assert_eq!(chain["kind"], "chain");
        assert_eq!(chain["runMode"], "captured");
        assert_eq!(chain["steps"], json!([]));
    }

    #[test]
    fn flattens_three_level_nested_chain_with_outer_literal_override_and_ignore() {
        let s = json!({
            "apps": [
                {
                    "id": "svn-tool", "label": "SVN 工具", "kind": "tool",
                    "command": "svn.py --action {action} --revision {revision}",
                    "track": "", "console": false, "cwd": "{projectRoot}",
                    "paramDefs": [
                        {"name": "action", "required": true},
                        {"name": "revision", "required": false}
                    ]
                },
                {
                    "id": "app-cmake-generate", "label": "生成工程", "kind": "tool",
                    "command": "gen.py --preset {preset} --fresh {fresh}",
                    "track": "", "console": false, "cwd": "{projectRoot}",
                    "paramDefs": [
                        {"name": "preset", "required": true},
                        {"name": "fresh", "required": true, "default": "false"}
                    ]
                },
                {
                    "id": "app-sync", "label": "代码与协议同步", "kind": "chain",
                    "paramDefs": [{"name": "revision", "required": false}],
                    "steps": [
                        {"id": "svn-tool", "literal": {"action": "update"}, "use": {"revision": "revision"}}
                    ]
                },
                {
                    "id": "app-build-editor", "label": "代码生成与编辑器编译", "kind": "chain",
                    "paramDefs": [
                        {"name": "config", "required": true, "default": "Debug"},
                        {"name": "fresh", "required": true, "default": "false"}
                    ],
                    "steps": [
                        {"id": "app-cmake-generate", "literal": {"preset": "windows_visual_studio"}, "use": {"fresh": "fresh"}}
                    ]
                },
                {
                    "id": "app-build-all", "label": "快速增量更新并编译", "kind": "chain",
                    "paramDefs": [
                        {"name": "revision", "required": false},
                        {"name": "config", "required": true, "default": "Debug"},
                        {"name": "fresh", "required": true, "default": "false"}
                    ],
                    "steps": [
                        {"id": "app-sync", "use": {"revision": "revision"}},
                        {"id": "app-build-editor", "use": {"config": "config", "fresh": "fresh"}}
                    ]
                },
                {
                    "id": "app-clean-rebuild", "label": "深度清理并全量构建", "kind": "chain",
                    "paramDefs": [
                        {"name": "revision", "required": false},
                        {"name": "config", "required": true, "default": "Debug"}
                    ],
                    "steps": [
                        {"id": "svn-tool", "literal": {"action": "cleanup"}, "ignore": ["revision"]},
                        {"id": "app-build-all", "literal": {"fresh": "true"}, "use": {"revision": "revision", "config": "config"}}
                    ]
                }
            ]
        });
        assert!(validate_all_chains(&s).is_ok());

        // 3 层嵌套：app-clean-rebuild 传入 revision=42 且覆写 fresh=true
        let mut pv = Map::new();
        pv.insert("revision".into(), json!("42"));
        pv.insert("config".into(), json!("Release"));
        let rebuild_steps = flatten_chain_steps(&s, "app-clean-rebuild", Some(&pv), None, true).unwrap();
        assert_eq!(rebuild_steps.len(), 3);
        // cleanup 步骤必须 ignore revision，绝不泄漏外层 revision=42
        assert_eq!(rebuild_steps[0]["literal"]["action"], "cleanup");
        assert!(rebuild_steps[0]["literal"].get("revision").is_none());
        assert_eq!(rebuild_steps[0]["ignore"], json!(["revision"]));
        assert_eq!(rebuild_steps[0]["chainPath"], json!(["app-clean-rebuild"]));
        // update 步骤通过 3 层链路径收到 revision=42
        assert_eq!(rebuild_steps[1]["literal"]["action"], "update");
        assert_eq!(rebuild_steps[1]["literal"]["revision"], "42");
        assert_eq!(rebuild_steps[1]["chainPath"], json!(["app-clean-rebuild", "app-build-all", "app-sync"]));
        // generate 步骤被 app-clean-rebuild 的 literal fresh=true 覆写（覆盖 app-build-all 默认 false）
        assert_eq!(rebuild_steps[2]["literal"]["fresh"], "true");
        assert_eq!(rebuild_steps[2]["chainPath"], json!(["app-clean-rebuild", "app-build-all", "app-build-editor"]));

        // 单独执行 app-build-all 时仍使用自身默认 fresh=false
        let all_steps = flatten_chain_steps(&s, "app-build-all", None, None, true).unwrap();
        assert_eq!(all_steps.len(), 2);
        assert_eq!(all_steps[1]["literal"]["fresh"], "false");
        assert_eq!(all_steps[1]["chainPath"], json!(["app-build-all", "app-build-editor"]));
    }
}
