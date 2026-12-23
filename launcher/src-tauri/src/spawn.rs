//! 脱离进程启动器：专门负责 `detach` / `terminal` GUI 应用与「打开目录」的原生进程拉起。
//!
//! 架构铁律：
//! 1. 本模块启动的目标进程绝不绑定 Windows Job Object（`ProcessJob`），且只在 Python 编排子进程
//!    完全退出、`ProcessJob` 释放之后调用，彻底根治 `KILL_ON_JOB_CLOSE` 误杀 GUI/目录窗口的问题。
//! 2. `ManagedRunner`（`tasks::run_python_process`）继续保持 100% 严格的 `ProcessJob` 隔离，
//!    不再需要 `BREAKAWAY` 后门。

use serde_json::Value;
use std::{
    path::Path,
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone)]
pub struct Spawned {
    pub pid: u32,
    pub launched_at: f64,
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

/// 从 `cmd /c ...` 完整命令行剥离首段可执行程序（保留其余原始参数尾部），供 Windows `raw_arg` 透传。
#[cfg(any(windows, test))]
fn strip_leading_executable(command_line: &str) -> &str {
    let trimmed = command_line.trim_start();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return rest[end + 1..].trim_start();
        }
    }
    match trimmed.find(char::is_whitespace) {
        Some(idx) => trimmed[idx..].trim_start(),
        None => "",
    }
}

/// 按 Python `launch_plan` 生成的计划原生拉起脱离进程（零 Job Object）。
///
/// 支持两种形态：
/// - `plan["argv"]`：`["exe", "arg1", ...]`（EXE / PowerShell / Python / explorer.exe）
/// - `plan["executable"]` + `plan["commandLine"]`：`batch` / `shell`（Windows `cmd.exe /d /v:off /s /c "..."`）
pub fn spawn_plan(plan: &Value, path_env: Option<&std::ffi::OsStr>) -> Result<Spawned, String> {
    let cwd = plan["cwd"].as_str().unwrap_or("").trim();
    if cwd.is_empty() || !Path::new(cwd).is_dir() {
        return Err(format!("启动目标失败：工作目录不存在（{cwd}）"));
    }
    let console = plan["console"] == true || plan["runMode"].as_str() == Some("terminal");

    let mut cmd = if let Some(argv) = plan["argv"].as_array().filter(|a| !a.is_empty()) {
        let program = argv[0].as_str().filter(|s| !s.is_empty()).ok_or("启动计划缺少可执行程序")?;
        let mut c = Command::new(program);
        for arg in &argv[1..] {
            c.arg(arg.as_str().unwrap_or(""));
        }
        c
    } else if let Some(cmdline) = plan["commandLine"].as_str().filter(|s| !s.trim().is_empty()) {
        let host = plan["executable"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("cmd.exe");
        let mut c = Command::new(host);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let tail = strip_leading_executable(cmdline);
            if !tail.is_empty() {
                c.raw_arg(tail);
            }
        }
        #[cfg(not(windows))]
        {
            c.args(["-c", cmdline]);
        }
        c
    } else {
        return Err("启动计划缺少 argv 或 commandLine".into());
    };

    cmd.current_dir(cwd)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(p) = path_env {
        cmd.env("PATH", p);
    }

    if !console {
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let flags = CREATE_NEW_PROCESS_GROUP | if console { CREATE_NEW_CONSOLE } else { CREATE_NO_WINDOW };
        cmd.creation_flags(flags);
    }

    let launched_at = now_secs();
    let child = cmd.spawn().map_err(|e| format!("无法启动目标程序：{e}"))?;
    let pid = child.id();
    // 明确释放 Child 句柄而不 wait/kill，让目标程序完全脱离 Launcher 生命周期。
    drop(child);
    Ok(Spawned { pid, launched_at })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strip_leading_executable_handles_quoted_and_unquoted_paths() {
        assert_eq!(
            strip_leading_executable(r#""C:\Windows\System32\cmd.exe" /d /v:off /s /c ""D:\a b\run.bat" foo""#),
            r#"/d /v:off /s /c ""D:\a b\run.bat" foo""#
        );
        assert_eq!(strip_leading_executable(r#"cmd.exe /c echo hi"#), "/c echo hi");
        assert_eq!(strip_leading_executable(r#""C:\app.exe""#), "");
    }

    /// 跨进程门禁 1：脱离启动的长驻进程在 `ProcessJob` 释放之后依然存活（根治 Issue #2）。
    #[cfg(windows)]
    #[test]
    fn detached_process_survives_after_managed_process_job_closes() {
        use std::{thread, time::Duration};
        use crate::logs::ProcessJob;

        fn pid_alive(pid: u32) -> bool {
            let out = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                .output()
                .ok();
            out.is_some_and(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
        }

        // 1. 模拟受管编排进程（在 ProcessJob 保护下运行并正常退出）
        {
            let mut helper = Command::new("cmd")
                .args(["/c", "exit 0"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn helper");
            let _job = ProcessJob::attach(helper.id());
            let _ = helper.wait();
            // 离开作用域：ProcessJob drop 并 CloseHandle
        }

        // 2. 在 ProcessJob 释放后，通过 spawn_plan 拉起一个长驻子进程（sleep 8 秒）
        let cwd = std::env::temp_dir();
        let plan = json!({
            "argv": ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 8"],
            "cwd": cwd.to_string_lossy(),
            "runMode": "detach",
            "console": false,
        });
        let spawned = spawn_plan(&plan, None).expect("spawn detached");
        assert!(spawned.pid > 0);

        // 等待 500ms 确认目标进程未被任何清理逻辑误杀
        thread::sleep(Duration::from_millis(500));
        let alive = pid_alive(spawned.pid);
        // 清理测试进程
        crate::tasks::terminate_pid(spawned.pid);
        assert!(alive, "脱离启动的目标进程在 500ms 后必须保持存活");
    }

    /// 跨进程门禁 2：受管任务（ProcessJob）关闭时，其派生的孙进程树必须被彻底清零，不留孤儿。
    #[cfg(windows)]
    #[test]
    fn managed_process_job_kills_grandchild_tree_on_drop() {
        use std::{fs, thread, time::Duration};
        use crate::logs::ProcessJob;

        fn pid_alive(pid: u32) -> bool {
            let out = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                .output()
                .ok();
            out.is_some_and(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
        }

        let marker = std::env::temp_dir().join(format!("fi-job-grandchild-{}.pid", uuid::Uuid::new_v4()));
        let ps = format!(
            "$c = Start-Process -FilePath ping.exe -ArgumentList '-n','30','127.0.0.1' -WindowStyle Hidden -PassThru; \
             Set-Content -Path '{}' -Value $c.Id; Start-Sleep -Seconds 30",
            marker.to_string_lossy().replace('\'', "''")
        );
        let grandchild_pid: u32;
        {
            let mut parent = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn managed parent");
            let _job = ProcessJob::attach(parent.id()).expect("attach ProcessJob");

            // 等待孙进程写出 PID（Windows CI 虚拟机冷启动 PowerShell 较慢，预留 20 秒）
            let mut found = None;
            for _ in 0..200 {
                if let Ok(text) = fs::read_to_string(&marker) {
                    if let Ok(pid) = text.trim().parse::<u32>() {
                        found = Some(pid);
                        break;
                    }
                }
                thread::sleep(Duration::from_millis(100));
            }
            grandchild_pid = found.expect("grandchild pid should be recorded");
            assert!(pid_alive(grandchild_pid), "孙进程在任务取消前应处于存活状态");
            let _ = parent.kill();
            let _ = parent.wait();
            // 离开作用域，_job Drop 触发 KILL_ON_JOB_CLOSE
        }
        let _ = fs::remove_file(&marker);

        // 等待 OS 回收完成
        let mut still_alive = true;
        for _ in 0..50 {
            if !pid_alive(grandchild_pid) {
                still_alive = false;
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        if still_alive {
            crate::tasks::terminate_pid(grandchild_pid);
        }
        assert!(!still_alive, "ProcessJob 释放后受管任务的孙进程必须全部终止");
    }
}
