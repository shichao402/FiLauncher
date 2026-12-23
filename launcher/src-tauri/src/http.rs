use crate::domain::{atomic_json, dispatch, Shared};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::RecvTimeoutError,
        Arc,
    },
    thread,
    time::Duration,
};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_PENDING_API: usize = 8;
const MAX_SSE_CLIENTS: usize = 32;
const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone, Debug)]
pub struct HttpConfig {
    pub bind: String,
    pub token: Option<String>,
    pub allowed_hosts: Vec<String>,
    pub strict_loopback_host: bool,
    pub cors_origins: Vec<String>,
    pub web_dir: Option<PathBuf>,
    pub mode: &'static str,
    pub write_discovery: bool,
}

impl HttpConfig {
    pub fn desktop_default() -> Self {
        Self {
            bind: "127.0.0.1:0".to_owned(),
            token: None,
            allowed_hosts: Vec::new(),
            strict_loopback_host: true,
            cors_origins: Vec::new(),
            web_dir: None,
            mode: "desktop",
            write_discovery: true,
        }
    }
}

pub struct HttpHandle {
    pub port: u16,
    pub host: String,
    pub bind: String,
}

fn header(request: &Request, name: &'static str) -> Option<String> {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.to_string())
}

fn equal(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |v, (a, b)| v | (a ^ b))
        == 0
}

fn strip_port(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        rest.split_once(']').map(|(ip, _)| ip).unwrap_or(host)
    } else if host.matches(':').count() == 1 {
        host.split_once(':').map(|(h, _)| h).unwrap_or(host)
    } else {
        host
    }
}

fn host_allowed(host_hdr: Option<&str>, bind_host: &str, port: u16, cfg: &HttpConfig) -> bool {
    let Some(host_val) = host_hdr.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if cfg.strict_loopback_host {
        let expected = format!("127.0.0.1:{port}");
        return host_val == expected;
    }
    if cfg.allowed_hosts.iter().any(|h| h == "*") {
        return true;
    }
    let lower = host_val.to_ascii_lowercase();
    let defaults = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
        format!("{bind_host}:{port}").to_ascii_lowercase(),
    ];
    if defaults.iter().any(|d| lower == *d) {
        return true;
    }
    let bare = strip_port(&lower);
    cfg.allowed_hosts.iter().any(|allowed| {
        let a = allowed.trim().to_ascii_lowercase();
        if a.is_empty() {
            return false;
        }
        lower == a || (!a.contains(':') && bare == a)
    })
}

fn cors_allow_origin(origin: &str, cors_origins: &[String]) -> Option<String> {
    if cors_origins.is_empty() {
        return None;
    }
    if cors_origins.iter().any(|o| o.trim() == "*") {
        return Some("*".to_owned());
    }
    let trimmed = origin.trim();
    cors_origins
        .iter()
        .find(|o| o.trim().eq_ignore_ascii_case(trimmed))
        .map(|o| o.trim().to_owned())
}

fn add_cors_headers<R: Read>(mut response: Response<R>, allow_origin: Option<&str>) -> Response<R> {
    if let Some(origin) = allow_origin {
        response = response
            .with_header(Header::from_bytes("Access-Control-Allow-Origin", origin).unwrap())
            .with_header(Header::from_bytes("Access-Control-Allow-Headers", "Authorization, Content-Type").unwrap())
            .with_header(Header::from_bytes("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS").unwrap())
            .with_header(Header::from_bytes("Vary", "Origin").unwrap());
    }
    response
}

fn respond_json(request: Request, code: u16, value: Value, allow_origin: Option<&str>) {
    let response = Response::from_string(value.to_string())
        .with_status_code(StatusCode(code))
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap());
    let _ = request.respond(add_cors_headers(response, allow_origin));
}

fn respond_empty(request: Request, code: u16, allow_origin: Option<&str>) {
    let response = Response::empty(StatusCode(code))
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
        .with_header(Header::from_bytes("Access-Control-Max-Age", "86400").unwrap());
    let _ = request.respond(add_cors_headers(response, allow_origin));
}

fn origin_allowed_for_api(
    origin_hdr: Option<&str>,
    port: u16,
    cfg: &HttpConfig,
) -> (bool, Option<String>) {
    let Some(origin) = origin_hdr.map(str::trim).filter(|s| !s.is_empty()) else {
        return (true, None);
    };
    if cfg.strict_loopback_host {
        let expected = format!("http://127.0.0.1:{port}");
        return (origin == expected, None);
    }
    if let Some(allowed) = cors_allow_origin(origin, &cfg.cors_origins) {
        return (true, Some(allowed));
    }
    let same_origin_ok = [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ]
    .iter()
    .any(|s| origin.eq_ignore_ascii_case(s));
    (same_origin_ok, None)
}

fn auth_ok(auth_hdr: Option<&str>, token: &str) -> bool {
    equal(auth_hdr.unwrap_or_default(), &format!("Bearer {token}"))
}

fn query_has_token(query: &str) -> bool {
    query.split('&').any(|pair| {
        let key = pair.split_once('=').map(|(k, _)| k).unwrap_or(pair);
        key.eq_ignore_ascii_case("token") || key.eq_ignore_ascii_case("access_token")
    })
}

fn is_error_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 64
        && code.as_bytes()[0].is_ascii_uppercase()
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// 解析 `domain::dispatch` 返回的错误文本：支持 `[CODE] message` 结构化前缀，
/// 同时保持既有 `inspection_busy` / `request_rejected` 默认错误码向后兼容。
pub(crate) fn parse_error(raw: &str) -> (&str, &str) {
    if let Some(rest) = raw.strip_prefix('[') {
        if let Some((code, tail)) = rest.split_once(']') {
            if is_error_code(code) {
                let message = tail.trim_start();
                return (code, if message.is_empty() { code } else { message });
            }
        }
    }
    let code = if raw == "工程已有只读核验正在执行，请稍后重试" {
        "inspection_busy"
    } else {
        "request_rejected"
    };
    (code, raw)
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(val) = u8::from_str_radix(&raw[i + 1..i + 3], 16) {
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("txt") => "text/plain; charset=utf-8",
        Some("map") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// 解析并校验静态文件路径，防止目录穿越与符号链接越界。
fn resolve_static_file(canon_root: &Path, raw_path: &str) -> Result<Option<PathBuf>, ()> {
    let decoded = percent_decode(raw_path);
    if decoded.contains('\0') || decoded.contains('\\') {
        return Err(());
    }
    let rel_str = decoded.trim_start_matches('/');
    let rel = Path::new(rel_str);
    for comp in rel.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err(()),
        }
    }
    if rel_str.is_empty() {
        let index = canon_root.join("index.html");
        if index.is_file() {
            let canon = fs::canonicalize(&index).map_err(|_| ())?;
            if canon.starts_with(canon_root) {
                return Ok(Some(canon));
            }
            return Err(());
        }
        return Ok(None);
    }
    let candidate = canon_root.join(rel);
    if candidate.is_file() {
        let canon = fs::canonicalize(&candidate).map_err(|_| ())?;
        if canon.starts_with(canon_root) {
            return Ok(Some(canon));
        }
        return Err(());
    }
    // 仅对无扩展名的前端路由（如 /settings、/logs）回退到 index.html。
    if rel.extension().is_none() {
        let index = canon_root.join("index.html");
        if index.is_file() {
            let canon = fs::canonicalize(&index).map_err(|_| ())?;
            if canon.starts_with(canon_root) {
                return Ok(Some(canon));
            }
            return Err(());
        }
    }
    Ok(None)
}

fn serve_static(request: Request, canon_root: &Path, path: &str) {
    if path == "/__filauncher_web.json" {
        respond_json(
            request,
            200,
            json!({"hosted": true, "name": "FiLauncher", "mode": "headless"}),
            None,
        );
        return;
    }
    let file_path = match resolve_static_file(canon_root, path) {
        Ok(Some(p)) => p,
        Ok(None) => {
            respond_json(request, 404, json!({"error": "Not Found"}), None);
            return;
        }
        Err(()) => {
            respond_json(request, 403, json!({"error": "Forbidden"}), None);
            return;
        }
    };
    let Ok(bytes) = fs::read(&file_path) else {
        respond_json(request, 500, json!({"error": "Failed to read file"}), None);
        return;
    };
    let content_type = mime_type(&file_path);
    let cache = if content_type.starts_with("text/html") {
        "no-cache"
    } else {
        "public, max-age=300"
    };
    let response = Response::from_data(bytes)
        .with_status_code(StatusCode(200))
        .with_header(Header::from_bytes("Content-Type", content_type).unwrap())
        .with_header(Header::from_bytes("Cache-Control", cache).unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap());
    let _ = request.respond(response);
}

fn write_sse_chunk(writer: &mut dyn io::Write, payload: &[u8]) -> io::Result<()> {
    if payload.is_empty() {
        return Ok(());
    }
    write!(writer, "{:x}\r\n", payload.len())?;
    writer.write_all(payload)?;
    writer.write_all(b"\r\n")?;
    writer.flush()
}

struct SseGuard(Arc<AtomicUsize>);
impl Drop for SseGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn serve_sse(
    request: Request,
    state: Shared,
    allow_origin: Option<String>,
    sse_active: Arc<AtomicUsize>,
) {
    if sse_active.fetch_add(1, Ordering::SeqCst) >= MAX_SSE_CLIENTS {
        sse_active.fetch_sub(1, Ordering::SeqCst);
        respond_json(
            request,
            429,
            json!({"error": "事件订阅连接过多"}),
            allow_origin.as_deref(),
        );
        return;
    }
    thread::spawn(move || {
        let _guard = SseGuard(sse_active);
        let rx = state.host.subscribe_events();
        let mut writer = request.into_writer();
        let mut head = String::from(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: text/event-stream; charset=utf-8\r\n\
             Cache-Control: no-cache\r\n\
             Connection: keep-alive\r\n\
             X-Accel-Buffering: no\r\n\
             X-Content-Type-Options: nosniff\r\n\
             Transfer-Encoding: chunked\r\n",
        );
        if let Some(origin) = allow_origin.as_deref() {
            head.push_str(&format!(
                "Access-Control-Allow-Origin: {origin}\r\n\
                 Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
                 Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS\r\n\
                 Vary: Origin\r\n"
            ));
        }
        head.push_str("\r\n");
        if writer.write_all(head.as_bytes()).is_err() || writer.flush().is_err() {
            return;
        }
        if write_sse_chunk(writer.as_mut(), b": connected\n\n").is_err() {
            return;
        }
        loop {
            match rx.recv_timeout(SSE_KEEPALIVE_INTERVAL) {
                Ok(frame) => {
                    let event_name = frame.event.replace(['\r', '\n'], "");
                    let mut body = Vec::with_capacity(event_name.len() + frame.data.len() + 18);
                    body.extend_from_slice(b"event: ");
                    body.extend_from_slice(event_name.as_bytes());
                    body.extend_from_slice(b"\ndata: ");
                    body.extend_from_slice(frame.data.as_bytes());
                    body.extend_from_slice(b"\n\n");
                    if write_sse_chunk(writer.as_mut(), &body).is_err() {
                        break;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if write_sse_chunk(writer.as_mut(), b": keep-alive\n\n").is_err() {
                        break;
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let _ = writer.write_all(b"0\r\n\r\n");
                    let _ = writer.flush();
                    break;
                }
            }
        }
    });
}

pub fn start(state: &Shared) -> Result<(), String> {
    start_with_config(state, HttpConfig::desktop_default())?;
    Ok(())
}

pub fn start_with_config(state: &Shared, config: HttpConfig) -> Result<HttpHandle, String> {
    let server = Server::http(&config.bind).map_err(|e| format!("无法绑定 HTTP 服务 {}：{e}", config.bind))?;
    let addr = server.server_addr().to_ip().ok_or("无法获取监听地址")?;
    let port = addr.port();
    let bind_host = addr.ip().to_string();
    let bind_str = addr.to_string();
    let token = config
        .token
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4()));

    let canon_web_dir = match &config.web_dir {
        Some(dir) => Some(fs::canonicalize(dir).map_err(|e| format!("无法解析 --web-dir {}：{e}", dir.display()))?),
        None => None,
    };

    if config.write_discovery {
        let payload = if config.mode == "headless" {
            json!({
                "port": port,
                "host": bind_host,
                "bind": bind_str,
                "token": token,
                "pid": std::process::id(),
                "mode": "headless",
                "version": 1,
            })
        } else {
            json!({
                "port": port,
                "token": token,
                "pid": std::process::id(),
                "version": 1,
            })
        };
        atomic_json(&state.home.join("discovery.json"), &payload)?;
    }

    let state = state.clone();
    let cfg = Arc::new(config);
    let server_bind_host = bind_host.clone();
    thread::spawn(move || {
        let pending = Arc::new(AtomicUsize::new(0));
        let sse_active = Arc::new(AtomicUsize::new(0));
        for mut request in server.incoming_requests() {
            let host_hdr = header(&request, "Host");
            if !host_allowed(host_hdr.as_deref(), &server_bind_host, port, &cfg) {
                respond_json(
                    request,
                    403,
                    json!({"error": "本机访问校验失败", "errorCode": "AUTH_FAILED"}),
                    None,
                );
                continue;
            }

            let raw_url = request.url().to_owned();
            let (path, query) = raw_url.split_once('?').unwrap_or((&raw_url, ""));
            let is_api = path == "/api" || path.starts_with("/api/");

            // 托管静态 Web UI（仅当启用 --web-dir 且非 /api/* 路由时）。
            if !is_api {
                if let Some(web_root) = &canon_web_dir {
                    if *request.method() == Method::Get {
                        serve_static(request, web_root, path);
                        continue;
                    }
                    if *request.method() == Method::Options {
                        respond_json(request, 405, json!({"error": "不提供跨域接口"}), None);
                        continue;
                    }
                }
            }

            let origin_hdr = header(&request, "Origin");
            // CORS 预检（仅在显式配置 cors_origins 时放行，且校验 Origin 命中）。
            if *request.method() == Method::Options {
                if !cfg.cors_origins.is_empty() {
                    if let Some(allowed_origin) = origin_hdr
                        .as_deref()
                        .and_then(|o| cors_allow_origin(o, &cfg.cors_origins))
                    {
                        respond_empty(request, 204, Some(&allowed_origin));
                        continue;
                    }
                }
                respond_json(request, 405, json!({"error": "不提供跨域接口"}), None);
                continue;
            }

            let (origin_ok, allow_origin) = origin_allowed_for_api(origin_hdr.as_deref(), port, &cfg);
            if !origin_ok {
                respond_json(
                    request,
                    403,
                    json!({"error": "本机访问校验失败", "errorCode": "AUTH_FAILED"}),
                    None,
                );
                continue;
            }

            // 严禁通过 query string 传递 token。
            if path == "/api/events" && query_has_token(query) {
                respond_json(
                    request,
                    401,
                    json!({"error": "禁止通过 query string 传递令牌，请使用 Authorization: Bearer 头", "errorCode": "AUTH_FAILED"}),
                    allow_origin.as_deref(),
                );
                continue;
            }

            if !auth_ok(header(&request, "Authorization").as_deref(), &token) {
                respond_json(
                    request,
                    403,
                    json!({"error": "本机访问校验失败", "errorCode": "AUTH_FAILED"}),
                    allow_origin.as_deref(),
                );
                continue;
            }

            // SSE 事件流独立线程与连接上限，不占用普通 API 并发槽位。
            if path == "/api/events" && *request.method() == Method::Get {
                serve_sse(request, state.clone(), allow_origin, sse_active.clone());
                continue;
            }

            if request.body_length().unwrap_or(0) > MAX_BODY_BYTES {
                respond_json(request, 413, json!({"error": "请求体过大"}), allow_origin.as_deref());
                continue;
            }
            if pending.fetch_add(1, Ordering::SeqCst) >= MAX_PENDING_API {
                pending.fetch_sub(1, Ordering::SeqCst);
                respond_json(request, 429, json!({"error": "请求过多"}), allow_origin.as_deref());
                continue;
            }
            let state = state.clone();
            let pending = pending.clone();
            thread::spawn(move || {
                let route = raw_url;
                let method = request.method().as_str().to_owned();
                let mut bytes = Vec::new();
                let result = request
                    .as_reader()
                    .take((MAX_BODY_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
                    .map_err(|e| e.to_string())
                    .and_then(|_| {
                        if bytes.len() > MAX_BODY_BYTES {
                            Err("请求体过大".into())
                        } else {
                            Ok(())
                        }
                    })
                    .and_then(|_| {
                        if bytes.is_empty() {
                            Ok(json!({}))
                        } else {
                            serde_json::from_slice(&bytes)
                                .map_err(|e| format!("[INVALID_PARAMS] 请求体 JSON 不合法：{e}"))
                        }
                    })
                    .and_then(|body| dispatch(&state, &method, &route, body, "api"));
                match result {
                    Ok(value) => respond_json(request, 200, value, allow_origin.as_deref()),
                    Err(error) => {
                        let (code, message) = parse_error(&error);
                        respond_json(
                            request,
                            400,
                            json!({"error": message, "errorCode": code}),
                            allow_origin.as_deref(),
                        );
                    }
                }
                pending.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });

    Ok(HttpHandle {
        port,
        host: bind_host,
        bind: bind_str,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpStream;

    #[test]
    fn credential_match() {
        assert!(equal("abc", "abc"));
        assert!(!equal("abc", "abd"));
        assert!(!equal("a", "abc"));
    }

    #[test]
    fn parse_error_extracts_structured_codes_and_preserves_defaults() {
        assert_eq!(
            parse_error("[NO_MATCHING_WORKSPACE] 未找到符合条件的工程卡片"),
            ("NO_MATCHING_WORKSPACE", "未找到符合条件的工程卡片")
        );
        assert_eq!(
            parse_error("[WORKSPACE_BUSY]   匹配的工程当前均被占用"),
            ("WORKSPACE_BUSY", "匹配的工程当前均被占用")
        );
        assert_eq!(
            parse_error("[PROJECT_NOT_FOUND] 工程不存在"),
            ("PROJECT_NOT_FOUND", "工程不存在")
        );
        assert_eq!(
            parse_error("[INVALID_PARAMS]"),
            ("INVALID_PARAMS", "INVALID_PARAMS")
        );
        assert_eq!(
            parse_error("工程已有只读核验正在执行，请稍后重试"),
            ("inspection_busy", "工程已有只读核验正在执行，请稍后重试")
        );
        assert_eq!(
            parse_error("未知工程操作"),
            ("request_rejected", "未知工程操作")
        );
        // 非机器码方括号前缀（如进度提示或小写文本）不得误解析为 errorCode
        assert_eq!(
            parse_error("[2/9] SVN 更新工作副本"),
            ("request_rejected", "[2/9] SVN 更新工作副本")
        );
        assert_eq!(
            parse_error("[lower_code] 普通提示"),
            ("request_rejected", "[lower_code] 普通提示")
        );
    }

    #[test]
    fn host_validation_desktop_vs_headless() {
        let desktop = HttpConfig::desktop_default();
        assert!(host_allowed(Some("127.0.0.1:17650"), "127.0.0.1", 17650, &desktop));
        assert!(!host_allowed(Some("localhost:17650"), "127.0.0.1", 17650, &desktop));
        assert!(!host_allowed(Some("evil.example:17650"), "127.0.0.1", 17650, &desktop));

        let headless = HttpConfig {
            bind: "0.0.0.0:17650".into(),
            token: Some("tok".into()),
            allowed_hosts: vec!["build-box.internal".into(), "10.0.0.5:17650".into()],
            strict_loopback_host: false,
            cors_origins: vec![],
            web_dir: None,
            mode: "headless",
            write_discovery: false,
        };
        assert!(host_allowed(Some("127.0.0.1:17650"), "0.0.0.0", 17650, &headless));
        assert!(host_allowed(Some("localhost:17650"), "0.0.0.0", 17650, &headless));
        assert!(host_allowed(Some("build-box.internal:17650"), "0.0.0.0", 17650, &headless));
        assert!(host_allowed(Some("10.0.0.5:17650"), "0.0.0.0", 17650, &headless));
        assert!(!host_allowed(Some("10.0.0.5:9999"), "0.0.0.0", 17650, &headless));
        assert!(!host_allowed(Some("evil.example:17650"), "0.0.0.0", 17650, &headless));
    }

    #[test]
    fn cors_policy_matching() {
        assert_eq!(cors_allow_origin("http://a.local", &[]), None);
        assert_eq!(
            cors_allow_origin("http://a.local", &["*".into()]),
            Some("*".into())
        );
        assert_eq!(
            cors_allow_origin("http://a.local", &["http://a.local".into()]),
            Some("http://a.local".into())
        );
        assert_eq!(
            cors_allow_origin("http://evil.local", &["http://a.local".into()]),
            None
        );
    }

    #[test]
    fn static_file_resolution_rejects_path_traversal() {
        let dir = std::env::temp_dir().join(format!("fi-web-test-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("index.html"), "<html>ok</html>").unwrap();
        fs::write(dir.join("assets/app.js"), "console.log(1)").unwrap();
        let canon = fs::canonicalize(&dir).unwrap();

        assert_eq!(resolve_static_file(&canon, "/").unwrap().unwrap(), canon.join("index.html"));
        assert_eq!(resolve_static_file(&canon, "/settings").unwrap().unwrap(), canon.join("index.html"));
        assert_eq!(resolve_static_file(&canon, "/assets/app.js").unwrap().unwrap(), canon.join("assets/app.js"));
        assert!(resolve_static_file(&canon, "/assets/missing.js").unwrap().is_none());
        assert!(resolve_static_file(&canon, "/../secret.txt").is_err());
        assert!(resolve_static_file(&canon, "/%2e%2e/secret.txt").is_err());
        assert!(resolve_static_file(&canon, "/assets\\..\\secret.txt").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    fn raw_http(port: u16, req: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        stream.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out);
        out
    }

    #[test]
    fn headless_server_supports_web_probe_cors_and_sse() {
        let dir = std::env::temp_dir().join(format!("fi-http-test-{}", uuid::Uuid::new_v4().simple()));
        let web_dir = dir.join("web");
        fs::create_dir_all(&web_dir).unwrap();
        fs::write(web_dir.join("index.html"), "<!doctype html><title>test</title>").unwrap();

        let host = Arc::new(crate::host::HeadlessHost::new());
        let state = crate::domain::initialize(dir.clone(), host, dir.clone()).unwrap();
        let token = "test-daemon-token-123";
        let handle = start_with_config(
            &state,
            HttpConfig {
                bind: "127.0.0.1:0".into(),
                token: Some(token.into()),
                allowed_hosts: vec![],
                strict_loopback_host: false,
                cors_origins: vec!["http://ui.local:5173".into()],
                web_dir: Some(web_dir),
                mode: "headless",
                write_discovery: true,
            },
        )
        .unwrap();
        let port = handle.port;

        // 1. discovery.json includes headless mode
        let discovery: Value = serde_json::from_slice(&fs::read(dir.join("discovery.json")).unwrap()).unwrap();
        assert_eq!(discovery["mode"], json!("headless"));
        assert_eq!(discovery["port"], json!(port));
        assert_eq!(discovery["token"], json!(token));

        // 2. Unauthenticated web probe endpoint
        let probe = raw_http(
            port,
            &format!("GET /__filauncher_web.json HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
        );
        assert!(probe.starts_with("HTTP/1.1 200"));
        assert!(probe.contains("\"hosted\":true"));
        assert!(probe.contains("\"mode\":\"headless\""));

        // 3. Path traversal blocked
        let traversal = raw_http(
            port,
            &format!("GET /%2e%2e/discovery.json HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
        );
        assert!(traversal.starts_with("HTTP/1.1 403"));

        // 4. CORS preflight
        let preflight = raw_http(
            port,
            &format!(
                "OPTIONS /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://ui.local:5173\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(preflight.starts_with("HTTP/1.1 204"));
        assert!(preflight.contains("Access-Control-Allow-Origin: http://ui.local:5173"));
        assert!(preflight.contains("Access-Control-Allow-Headers: Authorization, Content-Type"));

        // 5. SSE rejects query token
        let bad_sse = raw_http(
            port,
            &format!(
                "GET /api/events?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(bad_sse.starts_with("HTTP/1.1 401"));

        // 6. SSE streams Bearer-authenticated events
        let mut sse = TcpStream::connect(("127.0.0.1", port)).unwrap();
        sse.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        sse.write_all(
            format!(
                "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
        let mut reader = BufReader::new(sse);
        let mut header_block = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" || line.is_empty() {
                break;
            }
            header_block.push_str(&line);
        }
        assert!(header_block.starts_with("HTTP/1.1 200"));
        assert!(header_block.to_ascii_lowercase().contains("text/event-stream"));
        // Read initial ': connected' comment before publishing so subscriber is registered
        let mut init_buf = String::new();
        while !init_buf.contains(": connected") {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            init_buf.push_str(&line);
        }
        state.host.emit_event("task-finished", json!({"id": "sse-1", "state": "succeeded"}));
        let mut event_buf = String::new();
        while !event_buf.contains("sse-1") {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line.is_empty() {
                break;
            }
            event_buf.push_str(&line);
        }
        assert!(event_buf.contains("event: task-finished"), "{event_buf}");
        assert!(event_buf.contains("data: "), "{event_buf}");
        assert!(event_buf.contains("\"sse-1\""), "{event_buf}");

        // Normal API still responds immediately while SSE is open
        let health = raw_http(
            port,
            &format!(
                "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nOrigin: http://ui.local:5173\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(health.starts_with("HTTP/1.1 200"));
        assert!(health.contains("\"mode\":\"headless\""));
        assert!(health.contains("Access-Control-Allow-Origin: http://ui.local:5173"));

        drop(reader);
        let _ = fs::remove_dir_all(&dir);
    }
}
