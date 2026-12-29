//! 工具源：客户端配置一个远程 git 仓库 URL，自动拉取到本地缓存并扫描一级子目录。
//!
//! 认证链：优先用系统 SSH 私钥（默认 ~/.ssh，或客户端指定的 key 路径），
//! 没有可用的私钥时才用客户端里配置的用户名密码（本地密钥加密存储），
//! 两者都没有就放弃拉取、不报错中断，只回退到本地已有的缓存。
//!
//! 扫描约定：git 源/目录里的一级子目录，每个都可能是一个工具目录；
//! 工具目录里必须有固定名字的配置文件 `tool.json`，没有就不是工具。

use crate::domain::Shared;
use chacha20poly1305::{aead::{Aead, KeyInit}, ChaCha20Poly1305, Nonce};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const CONFIG_NAME: &str = "tool.json";
const KEY_FILE: &str = "tool-source.key";
const CACHE_DIR: &str = "tool-source";

/// 本地密钥：32 字节随机密钥，只存在数据目录，不进 settings.json。
fn local_key(home: &Path) -> Result<[u8; 32], String> {
    let file = home.join(KEY_FILE);
    if file.exists() {
        let bytes = fs::read(&file).map_err(|e| format!("读取本地密钥失败：{e}"))?;
        let key: [u8; 32] = bytes.try_into().map_err(|_| "本地密钥长度不合法".to_string())?;
        return Ok(key);
    }
    let mut key = [0u8; 32];
    getrandom::getrandom(&mut key).map_err(|e| format!("生成随机密钥失败：{e}"))?;
    fs::write(&file, key).map_err(|e| format!("写入本地密钥失败：{e}"))?;
    Ok(key)
}

/// 用本地密钥加密一段凭据，返回 base64(nonce‖密文)；settings.json 只存这个密文。
pub fn encrypt_credential(home: &Path, plain: &str) -> Result<String, String> {
    use base64::Engine;
    let key = local_key(home)?;
    let cipher = ChaCha20Poly1305::new((&key).into());
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|e| format!("生成随机 nonce 失败：{e}"))?;
    let sealed = cipher.encrypt(Nonce::from_slice(&nonce), plain.as_bytes())
        .map_err(|_| "凭据加密失败".to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&sealed);
    Ok(base64::engine::general_purpose::STANDARD.encode(blob))
}

fn decrypt_credential(home: &Path, encoded: &str) -> Result<String, String> {
    use base64::Engine;
    let blob = base64::engine::general_purpose::STANDARD.decode(encoded)
        .map_err(|_| "凭据密文不合法".to_string())?;
    if blob.len() < 13 { return Err("凭据密文过短".into()); }
    let key = local_key(home)?;
    let cipher = ChaCha20Poly1305::new((&key).into());
    let plain = cipher.decrypt(Nonce::from_slice(&blob[..12]), &blob[12..])
        .map_err(|_| "凭据解密失败".to_string())?;
    String::from_utf8(plain).map_err(|_| "凭据明文不是 UTF-8".into())
}

fn ssh_dir() -> PathBuf {
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_default()).join(".ssh")
}

/// 系统 SSH 私钥：客户端指定了 keyPath 就用它，否则在 ~/.ssh 里找第一个可用私钥。
/// 返回私钥路径与要传给 git 的 GIT_SSH_COMMAND（含 IdentitiesOnly/StrictHostKeyChecking）。
fn system_key(source: &Value) -> Option<(PathBuf, String)> {
    let configured = source["keyPath"].as_str().unwrap_or("").trim();
    if !configured.is_empty() {
        let path = PathBuf::from(configured);
        if path.is_file() { return Some((path.clone(), ssh_command(&path))); }
        return None;
    }
    let dir = ssh_dir();
    let entries = fs::read_dir(&dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() { continue; }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains(".pub") || name == "config" || name == "known_hosts" || name.starts_with('.') { continue; }
        if fs::read_to_string(&path).ok().is_some_and(|t| t.contains("PRIVATE KEY")) {
            return Some((path.clone(), ssh_command(&path)));
        }
    }
    None
}

fn ssh_command(key: &Path) -> String {
    format!("ssh -i {} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new", quote(&key.to_string_lossy()))
}

fn quote(text: &str) -> String { format!("\"{}\"", text.replace('"', "\\\"")) }

/// 认证链：系统 SSH 私钥 → 加密的用户名密码（HTTPS URL 内嵌凭据） → 放弃。
fn authenticated_url(source: &Value, home: &Path) -> Option<(String, Option<String>)> {
    let url = source["url"].as_str().unwrap_or("").trim();
    if url.is_empty() { return None; }
    if let Some((_, ssh)) = system_key(source) {
        return Some((url.to_string(), Some(ssh)));
    }
    let user = source["username"].as_str().unwrap_or("").trim();
    let secret = source["passwordEnc"].as_str().unwrap_or("");
    if !user.is_empty() && !secret.is_empty() {
        if let Ok(password) = decrypt_credential(home, secret) {
            if let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")) {
                let quoted = format!("{}:{}", percent(user), percent(&password));
                return Some((format!("https://{}@{}", quoted, rest), None));
            }
        }
    }
    None
}

fn percent(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) { out.push(byte as char); }
        else { out.push_str(&format!("%{byte:02X}")); }
    }
    out
}

pub fn cache_dir(home: &Path) -> PathBuf { home.join(CACHE_DIR) }

fn git(args: &[&str], ssh: Option<&str>) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(command) = ssh { cmd.env("GIT_SSH_COMMAND", command); }
    #[cfg(windows)]
    if let Ok(askpass) = std::env::var("GIT_ASKPASS") {
        if askpass.starts_with('/') && !Path::new(&askpass).exists() {
            cmd.env_remove("GIT_ASKPASS");
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GCM_INTERACTIVE", "never");
    let output = cmd.output().map_err(|e| format!("无法执行 git：{e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// 拉取或更新远端仓库到缓存目录。没有可用认证就放弃，保留已有缓存。
fn sync_remote(source: &Value, home: &Path) -> Result<String, String> {
    let url = source["url"].as_str().unwrap_or("").trim();
    if url.is_empty() {
        return Ok("未配置外部工具源，已扫描内置工具".into());
    }
    let Some((url, ssh)) = authenticated_url(source, home) else { return Ok("未配置可用认证，放弃拉取".into()) };
    let dest = cache_dir(home);
    let exists = dest.join(".git").is_dir();
    if exists {
        match git(&["-C", &dest.to_string_lossy(), "pull", "--ff-only"], ssh.as_deref()) {
            Ok(out) => return Ok(format!("已更新：{}", out.lines().last().unwrap_or("pull"))),
            Err(e) => return Err(format!("拉取失败：{e}")),
        }
    }
    fs::create_dir_all(dest.parent().unwrap_or(home)).map_err(|e| e.to_string())?;
    if dest.exists() { fs::remove_dir_all(&dest).map_err(|e| e.to_string())?; }
    let args = ["clone", "--depth", "1", url.as_str(), dest.to_str().unwrap_or("")];
    match git(&args, ssh.as_deref()) {
        Ok(_) => Ok("已克隆".into()),
        Err(e) => Err(format!("克隆失败：{e}")),
    }
}

/// 扫描一级子目录：每个含 tool.json 的目录是一个工具，返回工具清单（含 id 与 path）。
pub fn scan(root: &Path) -> Vec<Value> {
    let mut tools = Vec::new();
    let Ok(entries) = fs::read_dir(root) else { return tools };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || dir.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.')) { continue; }
        let config = dir.join(CONFIG_NAME);
        let Ok(text) = fs::read_to_string(&config) else { continue };
        let Ok(mut tool) = serde_json::from_str::<Value>(&text) else { continue };
        if !tool.is_object() { continue; }
        tool["id"] = json!(dir.file_name().and_then(|n| n.to_str()).unwrap_or(""));
        tool["path"] = json!(dir.to_string_lossy());
        tools.push(tool);
    }
    tools.sort_by(|a, b| a["id"].as_str().unwrap_or("").cmp(b["id"].as_str().unwrap_or("")));
    tools
}

/// 扫描内置通用工具目录（`<toolsetRoot>/builtin-tools`），标记 `builtin: true`。
pub fn scan_builtin(toolset_root: &Path) -> Vec<Value> {
    let mut tools = scan(&toolset_root.join("builtin-tools"));
    for tool in &mut tools {
        if let Some(map) = tool.as_object_mut() {
            map.insert("builtin".into(), json!(true));
        }
    }
    tools
}

fn strip_nulls(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if !v.is_null() {
                    out.insert(k.clone(), strip_nulls(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(strip_nulls).collect()),
        _ => value.clone(),
    }
}

fn sorted_unique_tokens(value: Option<&Value>, split_whitespace: bool, lowercase: bool) -> Vec<String> {
    let mut set = std::collections::BTreeSet::<String>::new();
    let push_raw = |raw: &str, out: &mut std::collections::BTreeSet<String>| {
        let parts: Box<dyn Iterator<Item = &str>> = if split_whitespace {
            Box::new(raw.split(|c: char| c.is_whitespace() || c == ',' || c == '，'))
        } else {
            Box::new(raw.split(|c: char| c == ',' || c == '，' || c == ';' || c == '\r' || c == '\n'))
        };
        for part in parts {
            let s = part.trim();
            if !s.is_empty() {
                if lowercase {
                    out.insert(s.to_ascii_lowercase());
                } else {
                    out.insert(s.to_owned());
                }
            }
        }
    };
    match value {
        Some(Value::String(s)) => push_raw(s, &mut set),
        Some(Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    push_raw(s, &mut set);
                }
            }
        }
        _ => {}
    }
    set.into_iter().collect()
}

fn sorted_unique_strings(value: Option<&Value>) -> Vec<String> {
    let mut set = std::collections::BTreeSet::<String>::new();
    match value {
        Some(Value::String(s)) => {
            let t = s.trim();
            if !t.is_empty() {
                set.insert(t.to_owned());
            }
        }
        Some(Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        set.insert(t.to_owned());
                    }
                }
            }
        }
        _ => {}
    }
    set.into_iter().collect()
}

fn effective_run_mode(profile: &Value, is_chain: bool) -> &'static str {
    if is_chain {
        return "captured";
    }
    match profile["runMode"].as_str().map(str::trim) {
        Some("detach") => "detach",
        Some("captured") => "captured",
        Some("terminal") => "terminal",
        _ => {
            if profile["console"].as_bool() == Some(true) {
                "captured"
            } else {
                "detach"
            }
        }
    }
}

/// 构造用于摘要计算的规范 Profile（与前端 `canonicalProfileForCompare` 严格一致）。
/// 不包含 `sourceDigest` / `path` / `builtin` / `console` / `helper`。
pub fn canonical_profile_value(profile: &Value) -> Value {
    let kind = crate::chains::tool_kind(profile);
    let is_chain = kind == "chain";
    let is_provider = kind == "provider";
    let id = profile["id"].as_str().unwrap_or("").trim();
    let label = profile["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    let category = profile["category"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("general");
    let cwd = profile["cwd"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("{projectRoot}");
    let run_mode = effective_run_mode(profile, is_chain);

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("label".into(), json!(label));
    if let Some(desc) = profile["description"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("description".into(), json!(desc));
    }
    out.insert("kind".into(), json!(kind));
    if profile["internal"].as_bool() == Some(true) {
        out.insert("internal".into(), json!(true));
    }
    if profile["readonly"].as_bool() == Some(true) {
        out.insert("readonly".into(), json!(true));
    }
    if profile["exposeToAgent"].as_bool() == Some(true) {
        out.insert("exposeToAgent".into(), json!(true));
    }
    if let Some(desc) = profile["agentDesc"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("agentDesc".into(), json!(desc));
    }
    out.insert("category".into(), json!(category));
    if let Some(pt) = profile["projectTarget"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("projectTarget".into(), json!(pt));
    }
    let deps = sorted_unique_tokens(profile.get("deps"), true, true);
    if !deps.is_empty() {
        out.insert("deps".into(), json!(deps));
    }
    if is_chain {
        let steps: Vec<Value> = profile["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| {
                if let Some(s) = item.as_str() {
                    json!({ "id": s })
                } else {
                    strip_nulls(item)
                }
            })
            .collect();
        out.insert("steps".into(), Value::Array(steps));
    }
    if let Some(on_err) = profile.get("onError").and_then(Value::as_object) {
        if !on_err.is_empty() {
            out.insert("onError".into(), strip_nulls(&Value::Object(on_err.clone())));
        }
    }
    let command = if is_chain { "" } else { profile["command"].as_str().unwrap_or("").trim() };
    let params = if is_chain { "" } else { profile["params"].as_str().unwrap_or("").trim() };
    out.insert("command".into(), json!(command));
    out.insert("params".into(), json!(params));

    let vars = sorted_unique_strings(profile.get("vars"));
    if !vars.is_empty() {
        out.insert("vars".into(), json!(vars));
    }
    if let Some(defs) = profile.get("paramDefs").and_then(Value::as_array) {
        if !defs.is_empty() {
            out.insert(
                "paramDefs".into(),
                Value::Array(defs.iter().map(strip_nulls).collect()),
            );
        }
    }
    if profile["once"].as_bool() == Some(true) {
        out.insert("once".into(), json!(true));
    }
    let mutex = sorted_unique_tokens(profile.get("mutex"), true, false);
    if !mutex.is_empty() {
        out.insert("mutex".into(), json!(mutex));
    }
    let conc = sorted_unique_tokens(profile.get("concurrency"), true, false);
    if !conc.is_empty() {
        out.insert("concurrency".into(), json!(conc));
    }
    let conflict = sorted_unique_tokens(profile.get("conflictProcesses"), false, false);
    if !conflict.is_empty() {
        out.insert("conflictProcesses".into(), json!(conflict));
    }
    if let Some(lp) = profile["lockPolicy"]
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "stop")
    {
        out.insert("lockPolicy".into(), json!(lp));
    }
    if let Some(ts) = profile.get("timeoutSec").and_then(Value::as_u64).filter(|&n| n > 0) {
        out.insert("timeoutSec".into(), json!(ts));
    }
    let track = if is_chain { "" } else { profile["track"].as_str().unwrap_or("").trim() };
    out.insert("track".into(), json!(track));
    if !is_chain {
        if let Some(tw) = profile["trackWindow"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            out.insert("trackWindow".into(), json!(tw));
        }
        if !is_provider {
            if let Some(tm) = profile["trackMode"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "auto")
            {
                out.insert("trackMode".into(), json!(tm));
            }
        }
        let exclude = sorted_unique_tokens(profile.get("trackExcludeArgs"), false, false);
        if !exclude.is_empty() {
            out.insert("trackExcludeArgs".into(), json!(exclude));
        }
    }
    out.insert("runMode".into(), json!(run_mode));
    out.insert("cwd".into(), json!(cwd));
    Value::Object(out)
}

/// 计算 Profile 的规范化 SHA-256 摘要（64 位小写 hex）。
pub fn profile_digest(profile: &Value) -> String {
    let canonical = canonical_profile_value(profile);
    let serialized = serde_json::to_string(&canonical).unwrap_or_default();
    let hash = Sha256::digest(serialized.as_bytes());
    let mut hex = String::with_capacity(hash.len() * 2);
    for byte in hash {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// 将扫描得到的 `tool.json` 严格转换为 `settings.apps[]` Profile，并写入 `sourceDigest`。
/// 字段映射与前端 `toProfileFromScanned` 保持完全一致。
pub fn scanned_to_profile(scanned: &Value) -> Value {
    let kind = crate::chains::tool_kind(scanned);
    let is_chain = kind == "chain";
    let is_provider = kind == "provider";
    let id = scanned["id"].as_str().unwrap_or("").trim();
    let label = scanned["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    let run_mode = if is_chain {
        "captured"
    } else {
        match scanned["runMode"].as_str().map(str::trim) {
            Some("detach") => "detach",
            Some("captured") => "captured",
            Some("terminal") => "terminal",
            _ => "captured",
        }
    };
    let category = scanned["category"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("general");
    let cwd = scanned["cwd"].as_str().unwrap_or("{projectRoot}");

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("label".into(), json!(label));
    if let Some(desc) = scanned["description"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("description".into(), json!(desc));
    }
    out.insert("kind".into(), json!(kind));
    if scanned["internal"].as_bool() == Some(true) {
        out.insert("internal".into(), json!(true));
    }
    if scanned["readonly"].as_bool() == Some(true) {
        out.insert("readonly".into(), json!(true));
    }
    if let Some(expose) = scanned.get("exposeToAgent").and_then(Value::as_bool) {
        out.insert("exposeToAgent".into(), json!(expose));
    }
    if let Some(desc) = scanned["agentDesc"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("agentDesc".into(), json!(desc));
    }
    out.insert("category".into(), json!(category));
    if let Some(pt) = scanned["projectTarget"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("projectTarget".into(), json!(pt));
    }
    let deps = sorted_unique_tokens(scanned.get("deps"), true, true);
    if !deps.is_empty() {
        out.insert("deps".into(), json!(deps));
    }
    if is_chain {
        let steps = scanned
            .get("steps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        out.insert("steps".into(), Value::Array(steps));
    }
    if let Some(on_err) = scanned.get("onError").and_then(Value::as_object) {
        if !on_err.is_empty() {
            out.insert("onError".into(), Value::Object(on_err.clone()));
        }
    }
    out.insert(
        "command".into(),
        json!(if is_chain { "" } else { scanned["command"].as_str().unwrap_or("") }),
    );
    out.insert(
        "params".into(),
        json!(if is_chain { "" } else { scanned["params"].as_str().unwrap_or("") }),
    );
    if let Some(vars) = scanned.get("vars").and_then(Value::as_array) {
        let list: Vec<Value> = vars
            .iter()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(|s| json!(s)))
            .collect();
        if !list.is_empty() {
            out.insert("vars".into(), Value::Array(list));
        }
    }
    if let Some(defs) = scanned.get("paramDefs").and_then(Value::as_array) {
        if !defs.is_empty() {
            out.insert("paramDefs".into(), Value::Array(defs.clone()));
        }
    }
    if is_provider {
        out.insert("helper".into(), json!(true));
    }
    if scanned["once"].as_bool() == Some(true) {
        out.insert("once".into(), json!(true));
    }
    let mutex = sorted_unique_tokens(scanned.get("mutex"), true, false);
    if !mutex.is_empty() {
        out.insert("mutex".into(), json!(mutex));
    }
    let conc = sorted_unique_tokens(scanned.get("concurrency"), true, false);
    if !conc.is_empty() {
        out.insert("concurrency".into(), json!(conc));
    }
    let conflict = sorted_unique_tokens(scanned.get("conflictProcesses"), false, false);
    if !conflict.is_empty() {
        out.insert("conflictProcesses".into(), json!(conflict));
    }
    if let Some(lp) = scanned["lockPolicy"]
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    {
        out.insert("lockPolicy".into(), json!(lp));
    }
    if let Some(ts) = scanned.get("timeoutSec").and_then(Value::as_u64).filter(|&n| n > 0) {
        out.insert("timeoutSec".into(), json!(ts));
    }
    out.insert(
        "track".into(),
        json!(if is_chain { "" } else { scanned["track"].as_str().unwrap_or("") }),
    );
    if !is_chain {
        if let Some(tw) = scanned["trackWindow"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            out.insert("trackWindow".into(), json!(tw));
        }
        if !is_provider {
            if let Some(tm) = scanned["trackMode"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "auto")
            {
                out.insert("trackMode".into(), json!(tm));
            }
        }
        let exclude = sorted_unique_tokens(scanned.get("trackExcludeArgs"), false, false);
        if !exclude.is_empty() {
            out.insert("trackExcludeArgs".into(), json!(exclude));
        }
    }
    out.insert("runMode".into(), json!(run_mode));
    out.insert("console".into(), json!(run_mode == "terminal"));
    out.insert("cwd".into(), json!(cwd));

    let mut profile = Value::Object(out);
    let digest = profile_digest(&profile);
    profile["sourceDigest"] = json!(digest);
    profile
}

/// 递归收集工具及其依赖（`paramDefs[].provider`、`onError.*.toolId`、`steps[].id`、`steps[].onError.*.toolId`）。
pub fn collect_cascade_ids(root_ids: &[String], catalog: &BTreeMap<String, Value>) -> Vec<String> {
    fn visit_on_error(on_err: Option<&Value>, catalog: &BTreeMap<String, Value>, visited: &mut HashSet<String>, order: &mut Vec<String>) {
        let Some(map) = on_err.and_then(Value::as_object) else { return };
        for rule in map.values() {
            if rule["action"].as_str() == Some("recover") {
                if let Some(tid) = rule["toolId"].as_str().filter(|s| !s.is_empty()) {
                    visit(tid, catalog, visited, order);
                }
            }
        }
    }
    fn visit(id: &str, catalog: &BTreeMap<String, Value>, visited: &mut HashSet<String>, order: &mut Vec<String>) {
        if id.is_empty() || !visited.insert(id.to_owned()) {
            return;
        }
        let Some(tool) = catalog.get(id) else { return };
        if let Some(defs) = tool["paramDefs"].as_array() {
            for def in defs {
                if let Some(provider) = def["provider"].as_str().filter(|s| !s.is_empty()) {
                    visit(provider, catalog, visited, order);
                }
            }
        }
        visit_on_error(tool.get("onError"), catalog, visited, order);
        if crate::chains::is_chain(tool) {
            if let Some(steps) = tool["steps"].as_array() {
                for step in steps {
                    if let Some(sid) = step.as_str() {
                        visit(sid, catalog, visited, order);
                    } else if let Some(sid) = step["id"].as_str() {
                        visit(sid, catalog, visited, order);
                        visit_on_error(step.get("onError"), catalog, visited, order);
                    }
                }
            }
        }
        order.push(id.to_owned());
    }

    let mut order = Vec::new();
    let mut visited = HashSet::new();
    for id in root_ids {
        visit(id, catalog, &mut visited, &mut order);
    }
    order
}

/// 仅用于历史遗留（缺少 `sourceDigest`）且与当前源 HEAD 不一致的工具：
/// 检查缓存仓库最近 20 次提交中的 `<tool_id>/tool.json` 是否存在与本地摘要完全一致的版本。
pub fn matches_git_history(cache_root: &Path, tool_id: &str, target_digest: &str) -> bool {
    if !cache_root.join(".git").is_dir() || tool_id.is_empty() || target_digest.is_empty() {
        return false;
    }
    let root_str = cache_root.to_string_lossy().to_string();
    let rel_path = format!("{tool_id}/tool.json");
    let Ok(log_out) = git(&["-C", &root_str, "log", "-n", "20", "--format=%H", "--", &rel_path], None) else {
        return false;
    };
    for hash in log_out.lines().map(str::trim).filter(|s| !s.is_empty()) {
        let spec = format!("{hash}:{rel_path}");
        let Ok(raw) = git(&["-C", &root_str, "show", &spec], None) else { continue };
        let Ok(mut tool) = serde_json::from_str::<Value>(&raw) else { continue };
        if !tool.is_object() { continue; }
        tool["id"] = json!(tool_id);
        let profile = scanned_to_profile(&tool);
        if profile["sourceDigest"].as_str() == Some(target_digest) {
            return true;
        }
    }
    false
}

/// 扫描并按 ID 合并内置通用工具与外部工具源缓存（外部覆盖内置）。
pub fn scan_merged_catalog(home: &Path, settings: &Value) -> BTreeMap<String, Value> {
    let mut by_id = BTreeMap::<String, Value>::new();
    let toolset_root = settings["runtime"]["toolsetRoot"]
        .as_str()
        .map(crate::domain::strip_verbatim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if let Some(root) = toolset_root {
        for tool in scan_builtin(&root) {
            if let Some(id) = tool["id"].as_str().filter(|s| !s.is_empty()) {
                by_id.insert(id.to_owned(), tool);
            }
        }
    }
    for tool in scan(&cache_dir(home)) {
        if let Some(id) = tool["id"].as_str().filter(|s| !s.is_empty()) {
            by_id.insert(id.to_owned(), tool);
        }
    }
    by_id
}

/// 合并内置通用工具与外部 git 源缓存（同名 ID 时外部工具源覆盖内置）。
pub fn scan_merged(home: &Path, settings: &Value) -> Vec<Value> {
    scan_merged_catalog(home, settings).into_values().collect()
}

fn existing_apps_map(settings: &Value) -> BTreeMap<String, Value> {
    let mut map = BTreeMap::new();
    if let Some(apps) = settings["apps"].as_array() {
        for app in apps {
            if let Some(id) = app["id"].as_str().filter(|s| !s.is_empty()) {
                map.insert(id.to_owned(), app.clone());
            }
        }
    }
    map
}

/// 为扫描结果附加 `sourceDigest` / `syncStatus` / `upstreamChanged`。
pub fn enrich_scanned_tools(tools: Vec<Value>, existing_apps: &BTreeMap<String, Value>) -> Vec<Value> {
    tools
        .into_iter()
        .map(|mut tool| {
            let id = tool["id"].as_str().unwrap_or("").to_owned();
            let target_profile = scanned_to_profile(&tool);
            let target_digest = target_profile["sourceDigest"].as_str().unwrap_or("").to_owned();
            let (sync_status, upstream_changed) = match existing_apps.get(&id) {
                None => ("new", false),
                Some(existing) => {
                    let current_digest = profile_digest(existing);
                    let stored = existing["sourceDigest"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_ascii_lowercase());
                    let upstream = match &stored {
                        Some(s) => s != &target_digest,
                        None => current_digest != target_digest,
                    };
                    let status = if current_digest == target_digest {
                        "synced"
                    } else if stored.as_deref().is_some_and(|s| s != current_digest) {
                        "customized"
                    } else {
                        "changed"
                    };
                    (status, upstream)
                }
            };
            tool["sourceDigest"] = json!(target_digest);
            tool["syncStatus"] = json!(sync_status);
            tool["upstreamChanged"] = json!(upstream_changed);
            tool
        })
        .collect()
}

#[derive(Debug, Clone, Default)]
pub struct SyncReport {
    pub updated: Vec<String>,
    pub added: Vec<String>,
    pub adopted: Vec<String>,
    pub skipped: Vec<Value>,
}

impl SyncReport {
    pub fn has_changes(&self) -> bool {
        !self.updated.is_empty() || !self.added.is_empty() || !self.adopted.is_empty()
    }

    pub fn to_json(&self) -> Value {
        json!({
            "updated": self.updated,
            "added": self.added,
            "adopted": self.adopted,
            "skipped": self.skipped,
        })
    }
}

/// 将 `settings["apps"]` 与最新工具源目录对账：
/// - 语义一致且缺少/旧 `sourceDigest`：补写 `sourceDigest`（`adopted`）；
/// - `force == true` 或未手改（`sourceDigest == current_digest`）：覆盖更新（`updated`）；
/// - 已手改（`sourceDigest != current_digest`）：保留本地修改并记录 `skipped(reason="customized")`；
/// - 历史遗留无 `sourceDigest` 且与 HEAD 不同：尝试 git 历史证明未手改，否则记录 `skipped(reason="untracked")`；
/// - 对所有 `updated` 工具级联补齐缺失依赖（`added`）。
pub fn reconcile_settings_with_sources(
    settings: &mut Value,
    catalog: &BTreeMap<String, Value>,
    cache_root: &Path,
    force: bool,
) -> SyncReport {
    let mut report = SyncReport::default();
    let Some(apps) = settings["apps"].as_array_mut() else {
        return report;
    };

    for app in apps.iter_mut() {
        let Some(id) = app["id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned) else {
            continue;
        };
        let Some(scanned) = catalog.get(&id) else {
            continue;
        };
        let label = app["label"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| scanned["label"].as_str().filter(|s| !s.is_empty()))
            .unwrap_or(&id)
            .to_owned();
        let target_profile = scanned_to_profile(scanned);
        let target_digest = target_profile["sourceDigest"].as_str().unwrap_or("").to_owned();
        let current_digest = profile_digest(app);
        let stored_digest = app["sourceDigest"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase());

        if current_digest == target_digest {
            if stored_digest.as_deref() != Some(target_digest.as_str()) {
                app["sourceDigest"] = json!(target_digest);
                report.adopted.push(id);
            }
            continue;
        }
        if force {
            *app = target_profile;
            report.updated.push(id);
            continue;
        }
        match stored_digest.as_deref() {
            Some(stored) if stored == current_digest => {
                *app = target_profile;
                report.updated.push(id);
            }
            Some(_) => {
                report.skipped.push(json!({
                    "id": id,
                    "label": label,
                    "reason": "customized",
                }));
            }
            None => {
                if matches_git_history(cache_root, &id, &current_digest) {
                    *app = target_profile;
                    report.updated.push(id);
                } else {
                    report.skipped.push(json!({
                        "id": id,
                        "label": label,
                        "reason": "untracked",
                    }));
                }
            }
        }
    }

    if !report.updated.is_empty() {
        let mut present: HashSet<String> = apps
            .iter()
            .filter_map(|a| a["id"].as_str().map(str::to_owned))
            .collect();
        let cascade = collect_cascade_ids(&report.updated, catalog);
        for dep_id in cascade {
            if present.contains(&dep_id) {
                continue;
            }
            if let Some(scanned) = catalog.get(&dep_id) {
                apps.push(scanned_to_profile(scanned));
                present.insert(dep_id.clone());
                report.added.push(dep_id);
            }
        }
    }

    report
}

pub fn dispatch(state: &Shared, method: &str, route: &str, body: Value) -> Result<Value, String> {
    let home = state.home.clone();
    if route == "/api/tool-source" && method == "GET" {
        let (source, toolset_root, existing) = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            let root = m.settings["runtime"]["toolsetRoot"]
                .as_str()
                .map(crate::domain::strip_verbatim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            (m.settings["toolSource"].clone(), root, existing_apps_map(&m.settings))
        };
        let root = cache_dir(&home);
        let builtin_tools = enrich_scanned_tools(
            toolset_root.as_deref().map(scan_builtin).unwrap_or_default(),
            &existing,
        );
        let tools = enrich_scanned_tools(scan(&root), &existing);
        return Ok(json!({"source":{"url":source["url"],"keyPath":source["keyPath"],"username":source["username"],
            "hasPassword":source["passwordEnc"].as_str().is_some_and(|s| !s.is_empty())},
            "root":root.to_string_lossy(),"synced":root.join(".git").is_dir(),
            "builtinTools":builtin_tools,
            "tools":tools}));
    }
    if route == "/api/tool-source/sync" && method == "POST" {
        let apply = body.get("apply").and_then(Value::as_bool).unwrap_or(true);
        let force = body.get("force").and_then(Value::as_bool).unwrap_or(false);
        let (source, toolset_root, mut next_settings) = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            let root = m.settings["runtime"]["toolsetRoot"]
                .as_str()
                .map(crate::domain::strip_verbatim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            (m.settings["toolSource"].clone(), root, m.settings.clone())
        };
        let status = sync_remote(&source, &home)?;
        let root = cache_dir(&home);
        let mut report = SyncReport::default();
        let mut settings_changed = false;

        if apply {
            let catalog = scan_merged_catalog(&home, &next_settings);
            report = reconcile_settings_with_sources(&mut next_settings, &catalog, &root, force);
            if report.has_changes() {
                crate::domain::normalize_settings(&mut next_settings);
                crate::domain::validate_settings(&next_settings)
                    .map_err(|err| format!("工具源已拉取，但自动同步到设置失败（已回滚）：{err}"))?;
                {
                    let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
                    crate::domain::atomic_json(&home.join("settings.json"), &next_settings)?;
                    m.settings = next_settings.clone();
                    let _ = crate::domain::sync_model(&mut m);
                    crate::domain::persist(state, &m)?;
                }
                settings_changed = true;
                state.gate.notify_limits_changed();
                crate::deps::start_check(state);
            }
        }

        let existing = existing_apps_map(&next_settings);
        let builtin_tools = enrich_scanned_tools(
            toolset_root.as_deref().map(scan_builtin).unwrap_or_default(),
            &existing,
        );
        let tools = enrich_scanned_tools(scan(&root), &existing);
        return Ok(json!({
            "ok": true,
            "status": status,
            "builtinTools": builtin_tools,
            "tools": tools,
            "sync": report.to_json(),
            "settingsChanged": settings_changed,
        }));
    }
    if route == "/api/tool-source/credential" && method == "POST" {
        let password = body["password"].as_str().unwrap_or("").to_string();
        let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
        if password.is_empty() {
            m.settings["toolSource"]["passwordEnc"] = json!("");
        } else {
            let enc = encrypt_credential(&home, &password)?;
            m.settings["toolSource"]["passwordEnc"] = json!(enc);
        }
        let settings = m.settings.clone();
        crate::domain::atomic_json(&home.join("settings.json"), &settings)?;
        return Ok(json!({"ok":true}));
    }
    if route.starts_with("/api/tool-source") { return Err("接口或方法不存在".into()); }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn credential_round_trip() {
        let dir = std::env::temp_dir().join(format!("fi-tool-source-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let enc = encrypt_credential(&dir, "p@ss:word").unwrap();
        assert_ne!(enc, "p@ss:word");
        assert_eq!(decrypt_credential(&dir, &enc).unwrap(), "p@ss:word");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn only_dirs_with_tool_json_are_tools() {
        let dir = std::env::temp_dir().join(format!("fi-tool-scan-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("rider-config")).unwrap();
        fs::create_dir_all(dir.join("not-a-tool")).unwrap();
        fs::write(dir.join("rider-config/tool.json"), r#"{"label":"Rider 配置"}"#).unwrap();
        let tools = scan(&dir);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["id"], "rider-config");
        // 工具目录绝对路径随扫描结果交给 Python，供 {toolDir} 按 id 注入。
        assert_eq!(tools[0]["path"], json!(dir.join("rider-config").to_string_lossy()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn profile_digest_stable_across_normalize_and_roundtrip() {
        let tool = json!({
            "id": "demo-tool",
            "label": "Demo",
            "description": " run demo ",
            "kind": "tool",
            "category": "general",
            "command": "python run.py",
            "params": "--flag 1",
            "deps": ["SVN", "python", "svn"],
            "mutex": "build-a, build-b",
            "runMode": "captured",
            "targets": [{"name": "ignored"}],
            "path": "/cache/demo-tool",
            "builtin": false
        });
        let provider = json!({
            "id": "demo-provider",
            "label": "Provider",
            "kind": "provider",
            "command": "python prov.py",
            "runMode": "captured"
        });
        let chain = json!({
            "id": "demo-chain",
            "label": "Chain",
            "kind": "chain",
            "steps": ["demo-tool", {"id": "demo-tool", "params": ""}],
            "paramDefs": [{"name": "target", "provider": "demo-provider", "default": null}]
        });

        let mut settings = crate::domain::defaults(Path::new("C:/toolset"));
        let p_tool = scanned_to_profile(&tool);
        let p_prov = scanned_to_profile(&provider);
        let p_chain = scanned_to_profile(&chain);

        let d_tool = p_tool["sourceDigest"].as_str().unwrap().to_owned();
        let d_prov = p_prov["sourceDigest"].as_str().unwrap().to_owned();
        let d_chain = p_chain["sourceDigest"].as_str().unwrap().to_owned();

        assert!(p_tool.get("targets").is_none());
        assert!(p_tool.get("path").is_none());
        assert!(p_tool.get("builtin").is_none());

        settings["apps"] = json!([p_tool, p_prov, p_chain]);
        crate::domain::normalize_settings(&mut settings);
        crate::domain::validate_settings(&settings).unwrap();

        assert_eq!(profile_digest(&settings["apps"][0]), d_tool);
        assert_eq!(profile_digest(&settings["apps"][1]), d_prov);
        assert_eq!(profile_digest(&settings["apps"][2]), d_chain);
    }

    #[test]
    fn reconcile_auto_updates_unmodified_and_cascades_missing_deps() {
        let mut catalog = BTreeMap::new();
        let v1_chain = json!({
            "id": "my-chain",
            "label": "My Chain",
            "kind": "chain",
            "steps": []
        });
        let mut settings = crate::domain::defaults(Path::new("C:/toolset"));
        settings["apps"] = json!([scanned_to_profile(&v1_chain)]);

        // 上游新增依赖步骤和提供器
        catalog.insert("my-helper".into(), json!({
            "id": "my-helper",
            "label": "Helper",
            "kind": "provider",
            "command": "python helper.py",
            "runMode": "captured"
        }));
        catalog.insert("my-step".into(), json!({
            "id": "my-step",
            "label": "Step",
            "kind": "tool",
            "command": "python step.py",
            "runMode": "captured",
            "paramDefs": [{"name": "item", "provider": "my-helper"}]
        }));
        catalog.insert("my-chain".into(), json!({
            "id": "my-chain",
            "label": "My Chain v2",
            "kind": "chain",
            "steps": [{"id": "my-step"}]
        }));

        let dir = std::env::temp_dir().join(format!("fi-ts-reconcile-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let report = reconcile_settings_with_sources(&mut settings, &catalog, &dir, false);
        fs::remove_dir_all(&dir).ok();

        assert_eq!(report.updated, vec!["my-chain"]);
        assert!(report.added.contains(&"my-step".to_string()));
        assert!(report.added.contains(&"my-helper".to_string()));
        assert!(report.skipped.is_empty());
        assert_eq!(settings["apps"][0]["label"], "My Chain v2");
        crate::domain::validate_settings(&settings).unwrap();
    }

    #[test]
    fn reconcile_skips_customized_unless_forced() {
        let v1 = json!({
            "id": "my-tool",
            "label": "My Tool",
            "kind": "tool",
            "command": "python run.py",
            "runMode": "captured"
        });
        let v2 = json!({
            "id": "my-tool",
            "label": "My Tool v2",
            "kind": "tool",
            "command": "python run_v2.py",
            "runMode": "captured"
        });
        let mut local = scanned_to_profile(&v1);
        local["command"] = json!("python my_custom.py");

        let mut settings = crate::domain::defaults(Path::new("C:/toolset"));
        settings["apps"] = json!([local]);
        let mut catalog = BTreeMap::new();
        catalog.insert("my-tool".into(), v2.clone());

        let dir = std::env::temp_dir().join(format!("fi-ts-custom-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let report = reconcile_settings_with_sources(&mut settings, &catalog, &dir, false);
        assert!(report.updated.is_empty());
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0]["id"], "my-tool");
        assert_eq!(report.skipped[0]["reason"], "customized");
        assert_eq!(settings["apps"][0]["command"], "python my_custom.py");

        // force = true 覆盖恢复源默认并重置 sourceDigest
        let forced = reconcile_settings_with_sources(&mut settings, &catalog, &dir, true);
        fs::remove_dir_all(&dir).ok();
        assert_eq!(forced.updated, vec!["my-tool"]);
        assert_eq!(settings["apps"][0]["command"], "python run_v2.py");
        assert_eq!(
            settings["apps"][0]["sourceDigest"],
            scanned_to_profile(&v2)["sourceDigest"]
        );
    }

    #[test]
    fn reconcile_adopts_matching_legacy_and_handles_git_history_proof() {
        let dir = std::env::temp_dir().join(format!("fi-ts-legacy-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("hist-tool")).unwrap();
        fs::create_dir_all(dir.join("untracked-tool")).unwrap();
        fs::create_dir_all(dir.join("same-tool")).unwrap();

        let hist_v1 = json!({
            "label": "Hist Tool",
            "kind": "tool",
            "command": "python v1.py",
            "runMode": "captured"
        });
        let hist_v2 = json!({
            "label": "Hist Tool v2",
            "kind": "tool",
            "command": "python v2.py",
            "runMode": "captured"
        });
        let untracked_v2 = json!({
            "label": "Untracked v2",
            "kind": "tool",
            "command": "python uv2.py",
            "runMode": "captured"
        });
        let same_v1 = json!({
            "label": "Same Tool",
            "kind": "tool",
            "command": "python same.py",
            "runMode": "captured"
        });

        fs::write(dir.join("hist-tool/tool.json"), serde_json::to_string_pretty(&hist_v1).unwrap()).unwrap();
        fs::write(dir.join("untracked-tool/tool.json"), serde_json::to_string_pretty(&untracked_v2).unwrap()).unwrap();
        fs::write(dir.join("same-tool/tool.json"), serde_json::to_string_pretty(&same_v1).unwrap()).unwrap();

        let root_s = dir.to_string_lossy().to_string();
        git(&["-C", &root_s, "init"], None).unwrap();
        git(&["-C", &root_s, "config", "user.email", "test@example.com"], None).unwrap();
        git(&["-C", &root_s, "config", "user.name", "Test"], None).unwrap();
        git(&["-C", &root_s, "add", "."], None).unwrap();
        git(&["-C", &root_s, "commit", "-m", "v1"], None).unwrap();

        fs::write(dir.join("hist-tool/tool.json"), serde_json::to_string_pretty(&hist_v2).unwrap()).unwrap();
        git(&["-C", &root_s, "add", "hist-tool/tool.json"], None).unwrap();
        git(&["-C", &root_s, "commit", "-m", "v2"], None).unwrap();

        let mut catalog = BTreeMap::new();
        for tool in scan(&dir) {
            catalog.insert(tool["id"].as_str().unwrap().to_owned(), tool);
        }

        // 构造无 sourceDigest 的遗留本地配置
        let mut settings = crate::domain::defaults(Path::new("C:/toolset"));
        settings["apps"] = json!([
            {
                "id": "hist-tool",
                "label": "Hist Tool",
                "kind": "tool",
                "category": "general",
                "command": "python v1.py",
                "params": "",
                "track": "",
                "console": false,
                "runMode": "captured",
                "cwd": "{projectRoot}"
            },
            {
                "id": "untracked-tool",
                "label": "Untracked",
                "kind": "tool",
                "category": "general",
                "command": "python unknown_local.py",
                "params": "",
                "track": "",
                "console": false,
                "runMode": "captured",
                "cwd": "{projectRoot}"
            },
            {
                "id": "same-tool",
                "label": "Same Tool",
                "kind": "tool",
                "category": "general",
                "command": "python same.py",
                "params": "",
                "track": "",
                "console": false,
                "runMode": "captured",
                "cwd": "{projectRoot}"
            }
        ]);

        let report = reconcile_settings_with_sources(&mut settings, &catalog, &dir, false);
        fs::remove_dir_all(&dir).ok();

        assert_eq!(report.adopted, vec!["same-tool"]);
        assert_eq!(report.updated, vec!["hist-tool"]);
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0]["id"], "untracked-tool");
        assert_eq!(report.skipped[0]["reason"], "untracked");
        assert_eq!(settings["apps"][0]["command"], "python v2.py");
        assert_eq!(settings["apps"][1]["command"], "python unknown_local.py");
        assert!(settings["apps"][2]["sourceDigest"].as_str().is_some_and(|s| s.len() == 64));
    }
}
