//! 无头常驻服务二进制（filauncherd）：在 Linux / macOS / Windows 无桌面环境下运行 FiLauncher 后端核心与 HTTP/SSE 服务。

use filauncher_lib::{deps, domain, home, host::HeadlessHost, http, logs, scheduler, secure_home, slots_admin};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

const DEFAULT_BIND: &str = "127.0.0.1:17650";

struct Options {
    data_dir: Option<PathBuf>,
    toolset_root: Option<PathBuf>,
    bind: String,
    token: Option<String>,
    token_file: Option<PathBuf>,
    ephemeral_token: bool,
    allow_hosts: Vec<String>,
    web_dir: Option<PathBuf>,
    cors_origins: Vec<String>,
}

fn split_csv(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn print_help() {
    println!(
        "\
filauncherd {} - FiLauncher headless daemon

USAGE:
    filauncherd [OPTIONS]

OPTIONS:
    --data-dir <PATH>       Data directory (env: FILAUNCHER_DATA_DIR)
    --toolset-root <PATH>   FiLauncher root containing toolset.py (env: FILAUNCHER_TOOLSET_ROOT)
    --bind <HOST:PORT>      Listen address (default: {DEFAULT_BIND}, env: FILAUNCHER_BIND)
    --token <TOKEN>         Static bearer token (env: FILAUNCHER_TOKEN)
    --token-file <PATH>     Persisted token file (default: <data-dir>/daemon-token)
    --ephemeral-token       Generate a one-time in-memory token without persisting
    --allow-host <HOST>     Allowed Host header (repeatable or comma-separated; env: FILAUNCHER_ALLOW_HOSTS)
    --web-dir <PATH>        Serve built static Web UI from directory (env: FILAUNCHER_WEB_DIR)
    --cors <ORIGIN>         Enable CORS for origin or '*' (repeatable or comma-separated; env: FILAUNCHER_CORS)
    -h, --help              Show this help message
    -V, --version           Show version",
        env!("CARGO_PKG_VERSION")
    );
}

fn parse_args() -> Result<Option<Options>, String> {
    let mut opts = Options {
        data_dir: std::env::var_os("FILAUNCHER_DATA_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from),
        toolset_root: std::env::var_os("FILAUNCHER_TOOLSET_ROOT")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from),
        bind: std::env::var("FILAUNCHER_BIND")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BIND.to_owned()),
        token: std::env::var("FILAUNCHER_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty()),
        token_file: None,
        ephemeral_token: false,
        allow_hosts: std::env::var("FILAUNCHER_ALLOW_HOSTS")
            .map(|s| split_csv(&s))
            .unwrap_or_default(),
        web_dir: std::env::var_os("FILAUNCHER_WEB_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from),
        cors_origins: std::env::var("FILAUNCHER_CORS")
            .map(|s| split_csv(&s))
            .unwrap_or_default(),
    };

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print_help();
                return Ok(None);
            }
            "-V" | "--version" => {
                println!("filauncherd {}", env!("CARGO_PKG_VERSION"));
                return Ok(None);
            }
            "--ephemeral-token" => opts.ephemeral_token = true,
            "--data-dir" => {
                let v = args.next().ok_or("--data-dir requires a path argument")?;
                opts.data_dir = Some(PathBuf::from(v));
            }
            "--toolset-root" => {
                let v = args.next().ok_or("--toolset-root requires a path argument")?;
                opts.toolset_root = Some(PathBuf::from(v));
            }
            "--bind" => {
                let v = args.next().ok_or("--bind requires a HOST:PORT argument")?;
                opts.bind = v;
            }
            "--token" => {
                let v = args.next().ok_or("--token requires a value")?;
                if v.trim().is_empty() {
                    return Err("--token must not be empty".into());
                }
                opts.token = Some(v);
            }
            "--token-file" => {
                let v = args.next().ok_or("--token-file requires a path argument")?;
                opts.token_file = Some(PathBuf::from(v));
            }
            "--allow-host" => {
                let v = args.next().ok_or("--allow-host requires a host argument")?;
                opts.allow_hosts.extend(split_csv(&v));
            }
            "--web-dir" => {
                let v = args.next().ok_or("--web-dir requires a path argument")?;
                opts.web_dir = Some(PathBuf::from(v));
            }
            "--cors" => {
                let v = args.next().ok_or("--cors requires an origin argument")?;
                opts.cors_origins.extend(split_csv(&v));
            }
            other => {
                if let Some(v) = other.strip_prefix("--data-dir=") {
                    opts.data_dir = Some(PathBuf::from(v));
                } else if let Some(v) = other.strip_prefix("--toolset-root=") {
                    opts.toolset_root = Some(PathBuf::from(v));
                } else if let Some(v) = other.strip_prefix("--bind=") {
                    opts.bind = v.to_owned();
                } else if let Some(v) = other.strip_prefix("--token=") {
                    if v.trim().is_empty() {
                        return Err("--token must not be empty".into());
                    }
                    opts.token = Some(v.to_owned());
                } else if let Some(v) = other.strip_prefix("--token-file=") {
                    opts.token_file = Some(PathBuf::from(v));
                } else if let Some(v) = other.strip_prefix("--allow-host=") {
                    opts.allow_hosts.extend(split_csv(v));
                } else if let Some(v) = other.strip_prefix("--web-dir=") {
                    opts.web_dir = Some(PathBuf::from(v));
                } else if let Some(v) = other.strip_prefix("--cors=") {
                    opts.cors_origins.extend(split_csv(v));
                } else {
                    return Err(format!("unknown argument: {other} (try --help)"));
                }
            }
        }
    }
    Ok(Some(opts))
}

fn default_toolset_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [
                dir.join("toolset-runtime"),
                dir.to_path_buf(),
                dir.join(".."),
                dir.join("../.."),
            ] {
                if candidate.join("toolset.py").is_file() {
                    return fs::canonicalize(&candidate).unwrap_or(candidate);
                }
            }
        }
    }
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    if source.join("toolset.py").is_file() {
        return fs::canonicalize(&source).unwrap_or(source);
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn generate_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn write_token_file(path: &Path, token: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建 token 目录：{e}"))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, format!("{token}\n")).map_err(|e| format!("无法写入 token 文件：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("无法设置 token 文件权限 0600：{e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("无法提交 token 文件：{e}"))?;
    Ok(())
}

fn resolve_token(opts: &Options, data_dir: &Path) -> Result<(String, String), String> {
    if let Some(token) = &opts.token {
        return Ok((token.trim().to_owned(), "cli/env".into()));
    }
    if opts.ephemeral_token {
        return Ok((generate_token(), "ephemeral".into()));
    }
    let token_path = opts
        .token_file
        .clone()
        .unwrap_or_else(|| data_dir.join("daemon-token"));
    if token_path.is_file() {
        let existing = fs::read_to_string(&token_path)
            .map_err(|e| format!("无法读取 token 文件 {}：{e}", token_path.display()))?;
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600));
            }
            return Ok((trimmed.to_owned(), format!("file: {}", token_path.display())));
        }
    }
    let generated = generate_token();
    write_token_file(&token_path, &generated)?;
    Ok((generated, format!("generated: {}", token_path.display())))
}

static SIGNAL_EXIT: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
fn install_signal_handlers() {
    extern "C" fn handle_signal(_sig: libc::c_int) {
        SIGNAL_EXIT.store(true, Ordering::SeqCst);
    }
    unsafe {
        libc::signal(libc::SIGINT, handle_signal as usize);
        libc::signal(libc::SIGTERM, handle_signal as usize);
    }
}

#[cfg(not(unix))]
fn install_signal_handlers() {}

fn run() -> Result<(), String> {
    let Some(opts) = parse_args()? else {
        return Ok(());
    };
    let data_dir = opts.data_dir.clone().unwrap_or_else(home);
    secure_home(&data_dir)?;
    let toolset_root = opts.toolset_root.clone().unwrap_or_else(default_toolset_root);
    let (token, token_source) = resolve_token(&opts, &data_dir)?;

    if let Some(web_dir) = &opts.web_dir {
        if !web_dir.is_dir() {
            return Err(format!("--web-dir 目录不存在：{}", web_dir.display()));
        }
    }

    let exit_flag = Arc::new(AtomicBool::new(false));
    let host = Arc::new(HeadlessHost::with_exit_flag(exit_flag.clone()));
    let state = domain::initialize(data_dir.clone(), host, toolset_root.clone())?;
    deps::start_check(&state);

    let config = http::HttpConfig {
        bind: opts.bind.clone(),
        token: Some(token),
        allowed_hosts: opts.allow_hosts.clone(),
        strict_loopback_host: false,
        cors_origins: opts.cors_origins.clone(),
        web_dir: opts.web_dir.clone(),
        mode: "headless",
        write_discovery: true,
    };
    let handle = http::start_with_config(&state, config)?;
    scheduler::start(&state);
    logs::start_cleaner(&state);
    slots_admin::start_vhdx_reconcile(&state);
    // 无头守护进程跳过桌面占用轮询（occupancy::start）。

    install_signal_handlers();

    println!(
        "FiLauncher daemon v{} (headless)\n  listen:       http://{}:{}\n  bind:         {}\n  data-dir:     {}\n  toolset-root: {}\n  token:        {}\n  allow-hosts:  {}\n  cors:         {}\n  web-dir:      {}",
        env!("CARGO_PKG_VERSION"),
        handle.host,
        handle.port,
        handle.bind,
        data_dir.display(),
        toolset_root.display(),
        token_source,
        if opts.allow_hosts.is_empty() {
            "(loopback + bind addr)".to_owned()
        } else {
            opts.allow_hosts.join(", ")
        },
        if opts.cors_origins.is_empty() {
            "(disabled)".to_owned()
        } else {
            opts.cors_origins.join(", ")
        },
        opts.web_dir
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "(disabled)".to_owned()),
    );

    while !exit_flag.load(Ordering::SeqCst) && !SIGNAL_EXIT.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(100));
    }
    println!("filauncherd shutting down");
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("filauncherd error: {err}");
        std::process::exit(1);
    }
}
