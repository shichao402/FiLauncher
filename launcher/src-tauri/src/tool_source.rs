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
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}, process::{Command, Stdio}};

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

/// 合并内置通用工具与外部 git 源缓存（同名 ID 时外部工具源覆盖内置）。
pub fn scan_merged(home: &Path, settings: &Value) -> Vec<Value> {
    let toolset_root = settings["runtime"]["toolsetRoot"]
        .as_str()
        .map(crate::domain::strip_verbatim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut by_id = std::collections::BTreeMap::<String, Value>::new();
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
    by_id.into_values().collect()
}

pub fn dispatch(state: &Shared, method: &str, route: &str, body: Value) -> Result<Value, String> {
    let home = state.home.clone();
    if route == "/api/tool-source" && method == "GET" {
        let (source, toolset_root) = {
            let m = state.model.lock().map_err(|_| "状态锁异常")?;
            let root = m.settings["runtime"]["toolsetRoot"]
                .as_str()
                .map(crate::domain::strip_verbatim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            (m.settings["toolSource"].clone(), root)
        };
        let root = cache_dir(&home);
        let builtin_tools = toolset_root.as_deref().map(scan_builtin).unwrap_or_default();
        return Ok(json!({"source":{"url":source["url"],"keyPath":source["keyPath"],"username":source["username"],
            "hasPassword":source["passwordEnc"].as_str().is_some_and(|s| !s.is_empty())},
            "root":root.to_string_lossy(),"synced":root.join(".git").is_dir(),
            "builtinTools":builtin_tools,
            "tools":scan(&root)}));
    }
    if route == "/api/tool-source/sync" && method == "POST" {
        let source = state.model.lock().map_err(|_| "状态锁异常")?.settings["toolSource"].clone();
        let status = sync_remote(&source, &home)?;
        return Ok(json!({"ok":true,"status":status,"tools":scan(&cache_dir(&home))}));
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
}
