//! 内置 Skill 托管与多 IDE 用户级目录同步。
//!
//! 职责：
//! - 扫描随安装包分发的 `<toolsetRoot>/skills/<skillName>/` 目录（当前内置 `filauncher`）。
//! - 管理 5 个用户级 IDE 目标（With、Antigravity、CodeBuddy、Cursor、Codex）的检测、勾选配置与状态视图。
//! - 按目录级原子替换方式安装/更新 Skill（先写同级暂存目录，再删除旧目录，最后重命名就位）。
//! - 取消勾选某个 IDE 时立即整目录删除对应 Skill 目录（不影响同级其他 Skill）。
//! - 启动自动同步仅更新缺失、旧版/外部托管、版本更低或同版摘要变更的目标，绝不自动降级更高版本。

use crate::domain::{atomic_json, now, strip_verbatim, Shared};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    thread,
    time::Duration,
};

pub const MARKER_FILE: &str = ".filauncher-skill.json";
pub const MARKER_SCHEMA: &str = "filauncher.skill-marker/1";
pub const MANAGED_BY: &str = "filauncher";
pub const EVENT_UPDATED: &str = "skills-updated";

static SYNC_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn sync_lock() -> &'static Mutex<()> {
    SYNC_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Copy, Debug)]
struct IdeSpec {
    id: &'static str,
    label: &'static str,
    skills_rel: &'static str,
}

const SUPPORTED_IDES: &[IdeSpec] = &[
    IdeSpec {
        id: "with",
        label: "With",
        skills_rel: ".bg-agent/config-with-app/skills",
    },
    IdeSpec {
        id: "antigravity",
        label: "Antigravity",
        skills_rel: ".gemini/config/skills",
    },
    IdeSpec {
        id: "codebuddy",
        label: "CodeBuddy",
        skills_rel: ".codebuddy/skills",
    },
    IdeSpec {
        id: "cursor",
        label: "Cursor",
        skills_rel: ".cursor/skills",
    },
    IdeSpec {
        id: "codex",
        label: "Codex",
        skills_rel: ".codex/skills",
    },
];

fn find_ide(id: &str) -> Option<&'static IdeSpec> {
    SUPPORTED_IDES.iter().find(|s| s.id == id)
}

#[derive(Clone, Debug)]
struct EnvPaths {
    user_home: PathBuf,
    local_appdata: Option<PathBuf>,
    appdata: Option<PathBuf>,
}

impl EnvPaths {
    fn current() -> Self {
        if let Some(override_home) = std::env::var_os("FILAUNCHER_SKILLS_HOME").filter(|s| !s.is_empty()) {
            return Self {
                user_home: PathBuf::from(override_home),
                local_appdata: None,
                appdata: None,
            };
        }
        let user_home = {
            #[cfg(windows)]
            {
                std::env::var_os("USERPROFILE")
                    .or_else(|| std::env::var_os("HOME"))
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_default()
            }
            #[cfg(not(windows))]
            {
                std::env::var_os("HOME")
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_default()
            }
        };
        let local_appdata = std::env::var_os("LOCALAPPDATA")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let appdata = std::env::var_os("APPDATA")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        Self {
            user_home,
            local_appdata,
            appdata,
        }
    }

    fn skills_root(&self, spec: &IdeSpec) -> PathBuf {
        let mut p = self.user_home.clone();
        for seg in spec.skills_rel.split('/') {
            p.push(seg);
        }
        p
    }
}

fn current_app_version() -> &'static str {
    option_env!("FILAUNCHER_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn current_release_code() -> u64 {
    option_env!("FILAUNCHER_RELEASE_CODE")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
}

fn current_flavor() -> &'static str {
    if cfg!(dev_flavor) {
        "dev"
    } else {
        "stable"
    }
}

fn format_display_path(path: &Path) -> String {
    let raw = strip_verbatim(&path.to_string_lossy());
    if cfg!(windows) {
        raw.replace('/', "\\")
    } else {
        raw.replace('\\', "/")
    }
}

fn detect_ide(ide_id: &str, env: &EnvPaths) -> bool {
    let h = &env.user_home;
    let has_home_dir = |rel: &str| {
        let mut p = h.clone();
        for seg in rel.split('/') {
            p.push(seg);
        }
        p.exists()
    };
    let has_local = |rel: &str| {
        env.local_appdata.as_ref().is_some_and(|base| {
            let mut p = base.clone();
            for seg in rel.split('/') {
                p.push(seg);
            }
            p.exists()
        })
    };
    let has_appdata = |rel: &str| {
        env.appdata.as_ref().is_some_and(|base| {
            let mut p = base.clone();
            for seg in rel.split('/') {
                p.push(seg);
            }
            p.exists()
        })
    };

    match ide_id {
        "with" => {
            has_home_dir(".bg-agent/config-with-app")
                || has_local("Programs/with")
                || has_local("com.tencent.with")
                || has_appdata("com.tencent.with")
                || (cfg!(target_os = "macos")
                    && (has_home_dir("Library/Application Support/com.tencent.with")
                        || Path::new("/Applications/With.app").exists()))
        }
        "antigravity" => {
            has_home_dir(".gemini/config")
                || has_home_dir(".gemini/antigravity")
                || has_local("antigravity")
        }
        "codebuddy" => {
            has_home_dir(".codebuddy")
                || has_home_dir(".codebuddycn")
                || has_local("CodeBuddyExtension")
        }
        "cursor" => {
            has_home_dir(".cursor")
                || has_local("Cursor")
                || (cfg!(target_os = "macos") && Path::new("/Applications/Cursor.app").exists())
        }
        "codex" => has_home_dir(".codex") || has_local("OpenAI/Codex"),
        _ => false,
    }
}

fn detect_installed_ide_ids(env: &EnvPaths) -> Vec<String> {
    if env.user_home.as_os_str().is_empty() {
        return Vec::new();
    }
    SUPPORTED_IDES
        .iter()
        .filter(|spec| detect_ide(spec.id, env))
        .map(|spec| spec.id.to_owned())
        .collect()
}

pub fn defaults() -> Value {
    let env = EnvPaths::current();
    json!({
        "autoUpdate": true,
        "targets": detect_installed_ide_ids(&env),
    })
}

fn canonicalize_targets(raw: &[Value]) -> Vec<String> {
    let selected: HashSet<&str> = raw
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .collect();
    SUPPORTED_IDES
        .iter()
        .filter(|spec| selected.contains(spec.id))
        .map(|spec| spec.id.to_owned())
        .collect()
}

pub fn normalize(value: &mut Value) {
    if !value.is_object() {
        *value = defaults();
        return;
    }
    if !value["autoUpdate"].is_boolean() {
        value["autoUpdate"] = json!(true);
    }
    match value.get("targets") {
        None | Some(Value::Null) => {
            let env = EnvPaths::current();
            value["targets"] = json!(detect_installed_ide_ids(&env));
        }
        Some(Value::Array(arr)) => {
            // 保留显式空数组 []，避免用户全部取消勾选后被自动重新勾上。
            value["targets"] = json!(canonicalize_targets(arr));
        }
        _ => {}
    }
}

pub fn validate(value: &Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("Skill 同步配置必须为对象".into());
    }
    if !value["autoUpdate"].is_boolean() {
        return Err("Skill 自动更新开关 autoUpdate 必须为布尔值".into());
    }
    let arr = value["targets"]
        .as_array()
        .ok_or("Skill 同步目标 targets 必须为数组")?;
    for item in arr {
        let id = item
            .as_str()
            .map(str::trim)
            .ok_or("Skill 同步目标 ID 必须为字符串")?;
        if find_ide(id).is_none() {
            return Err(format!("不支持的 IDE 同步目标：{id}"));
        }
    }
    Ok(())
}

pub fn target_ids(settings: &Value) -> Vec<String> {
    settings["skills"]["targets"]
        .as_array()
        .map(|arr| canonicalize_targets(arr))
        .unwrap_or_default()
}

fn valid_skill_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Clone, Debug)]
struct BundledSkill {
    name: String,
    description: String,
    files: BTreeMap<String, Vec<u8>>,
    source_digest: String,
}

fn parse_frontmatter_description(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return String::new();
    };
    let Some((front, _)) = rest.split_once("\n---\n") else {
        return String::new();
    };
    for line in front.lines() {
        if let Some(val) = line.strip_prefix("description:") {
            return val.trim().trim_matches('"').trim_matches('\'').to_owned();
        }
    }
    String::new()
}

fn collect_dir_files(root: &Path, current: &Path, out: &mut BTreeMap<String, Vec<u8>>) -> Result<(), String> {
    let entries = fs::read_dir(current).map_err(|e| format!("读取 Skill 目录失败 {}：{e}", current.display()))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if matches!(name, "__pycache__" | ".DS_Store" | "Thumbs.db" | MARKER_FILE) {
            continue;
        }
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            collect_dir_files(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&path).map_err(|e| format!("读取 Skill 文件失败 {}：{e}", path.display()))?;
            out.insert(rel, bytes);
        }
    }
    Ok(())
}

fn digest_files(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut hasher = Sha256::new();
    for (rel, bytes) in files {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(b"\0");
        hasher.update(bytes);
        hasher.update(b"\0");
    }
    format!("sha256:{:x}", hasher.finalize())
}

fn resolve_source_dir(state: &Shared, settings: &Value) -> PathBuf {
    let primary = state.toolset.join("skills");
    if primary.is_dir() {
        return primary;
    }
    if let Some(root) = settings["runtime"]["toolsetRoot"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let fallback = PathBuf::from(strip_verbatim(root)).join("skills");
        if fallback.is_dir() {
            return fallback;
        }
    }
    primary
}

fn resolve_toolset_py(state: &Shared, settings: &Value) -> PathBuf {
    if let Some(root) = settings["runtime"]["toolsetRoot"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let candidate = PathBuf::from(strip_verbatim(root)).join("toolset.py");
        if candidate.is_file() {
            return candidate;
        }
    }
    state.toolset.join("toolset.py")
}

fn load_bundled_skills(source_dir: &Path) -> Vec<BundledSkill> {
    let Ok(entries) = fs::read_dir(source_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !valid_skill_name(name) || !dir.join("SKILL.md").is_file() {
            continue;
        }
        let mut files = BTreeMap::new();
        if collect_dir_files(&dir, &dir, &mut files).is_err() || files.is_empty() {
            continue;
        }
        let desc = files
            .get("SKILL.md")
            .and_then(|b| std::str::from_utf8(b).ok())
            .map(parse_frontmatter_description)
            .unwrap_or_default();
        let source_digest = digest_files(&files);
        out.push(BundledSkill {
            name: name.to_owned(),
            description: desc,
            files,
            source_digest,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn render_skill_files(
    skill: &BundledSkill,
    toolset_py: &Path,
    target_dir: &Path,
    app_version: &str,
) -> (BTreeMap<String, Vec<u8>>, String) {
    let toolset_py_str = format_display_path(toolset_py);
    let skill_dir_str = format_display_path(target_dir);
    let story_seat_py_str = format_display_path(&target_dir.join("scripts").join("story_seat.py"));

    let mut rendered = BTreeMap::new();
    for (rel, bytes) in &skill.files {
        if rel.to_ascii_lowercase().ends_with(".md") {
            if let Ok(text) = std::str::from_utf8(bytes) {
                let updated = text
                    .replace("{{TOOLSET_PY}}", &toolset_py_str)
                    .replace("{{SKILL_DIR}}", &skill_dir_str)
                    .replace("{{STORY_SEAT_PY}}", &story_seat_py_str)
                    .replace("{{APP_VERSION}}", app_version);
                rendered.insert(rel.clone(), updated.into_bytes());
                continue;
            }
        }
        rendered.insert(rel.clone(), bytes.clone());
    }
    let rendered_digest = digest_files(&rendered);
    (rendered, rendered_digest)
}

fn parse_semver_core(raw: &str) -> (u64, u64, u64) {
    let clean = raw
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    let mut parts = clean.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

fn read_marker(target_dir: &Path) -> Option<Value> {
    let path = target_dir.join(MARKER_FILE);
    let text = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    if val["schema"].as_str() == Some(MARKER_SCHEMA) && val["managedBy"].as_str() == Some(MANAGED_BY) {
        Some(val)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SkillStatus {
    UpToDate,
    Outdated,
    Changed,
    Legacy,
    Missing,
    Newer,
    Disabled,
}

impl SkillStatus {
    fn as_str(self) -> &'static str {
        match self {
            SkillStatus::UpToDate => "up-to-date",
            SkillStatus::Outdated => "outdated",
            SkillStatus::Changed => "changed",
            SkillStatus::Legacy => "legacy",
            SkillStatus::Missing => "missing",
            SkillStatus::Newer => "newer",
            SkillStatus::Disabled => "disabled",
        }
    }

    fn needs_auto_update(self) -> bool {
        matches!(
            self,
            SkillStatus::Missing | SkillStatus::Legacy | SkillStatus::Outdated | SkillStatus::Changed
        )
    }
}

fn compare_version_status(
    installed_ver: &str,
    installed_code: u64,
    installed_digest: &str,
    current_ver: &str,
    current_code: u64,
    current_digest: &str,
) -> SkillStatus {
    let inst_key = (parse_semver_core(installed_ver), installed_code);
    let curr_key = (parse_semver_core(current_ver), current_code);
    if inst_key < curr_key {
        SkillStatus::Outdated
    } else if inst_key > curr_key {
        SkillStatus::Newer
    } else if installed_digest != current_digest {
        SkillStatus::Changed
    } else {
        SkillStatus::UpToDate
    }
}

struct IdeEval {
    spec: &'static IdeSpec,
    skills_root: PathBuf,
    display_target_dir: PathBuf,
    detected: bool,
    enabled: bool,
    installed: bool,
    status: SkillStatus,
    installed_version: Option<String>,
    installed_release_code: Option<u64>,
    managed_by: Option<String>,
    updated_at: Option<u64>,
}

fn eval_ide(
    spec: &'static IdeSpec,
    env: &EnvPaths,
    enabled_set: &HashSet<String>,
    bundled: &[BundledSkill],
    toolset_py: &Path,
    app_version: &str,
    release_code: u64,
) -> IdeEval {
    let skills_root = env.skills_root(spec);
    let primary_name = bundled.first().map(|s| s.name.as_str()).unwrap_or("filauncher");
    let display_target_dir = skills_root.join(primary_name);
    let detected = detect_ide(spec.id, env);
    let enabled = enabled_set.contains(spec.id);

    let mut installed_any = false;
    let mut installed_version: Option<String> = None;
    let mut installed_release_code: Option<u64> = None;
    let mut managed_by: Option<String> = None;
    let mut updated_at: Option<u64> = None;
    let mut worst = SkillStatus::UpToDate;

    if bundled.is_empty() {
        worst = SkillStatus::Missing;
    } else {
        for skill in bundled {
            let target_dir = skills_root.join(&skill.name);
            let exists = fs::symlink_metadata(&target_dir).is_ok();
            if !exists {
                if worst == SkillStatus::UpToDate || worst == SkillStatus::Newer {
                    worst = SkillStatus::Missing;
                }
                continue;
            }
            installed_any = true;
            let Some(marker) = read_marker(&target_dir) else {
                worst = SkillStatus::Legacy;
                continue;
            };
            let inst_ver = marker["appVersion"].as_str().unwrap_or("").to_owned();
            let inst_code = marker["releaseCode"].as_u64().unwrap_or(0);
            let inst_digest = marker["renderedDigest"].as_str().unwrap_or("");
            if installed_version.is_none() && !inst_ver.is_empty() {
                installed_version = Some(inst_ver.clone());
                installed_release_code = Some(inst_code);
                managed_by = marker["managedBy"].as_str().map(str::to_owned);
                updated_at = marker["updatedAt"].as_u64();
            }
            let (_, rendered_digest) = render_skill_files(skill, toolset_py, &target_dir, app_version);
            let st = compare_version_status(
                &inst_ver,
                inst_code,
                inst_digest,
                app_version,
                release_code,
                &rendered_digest,
            );
            worst = match (worst, st) {
                (SkillStatus::Legacy, _) | (_, SkillStatus::Legacy) => SkillStatus::Legacy,
                (SkillStatus::Missing, _) | (_, SkillStatus::Missing) => SkillStatus::Missing,
                (SkillStatus::Outdated, _) | (_, SkillStatus::Outdated) => SkillStatus::Outdated,
                (SkillStatus::Changed, _) | (_, SkillStatus::Changed) => SkillStatus::Changed,
                (SkillStatus::Newer, _) | (_, SkillStatus::Newer) => SkillStatus::Newer,
                _ => SkillStatus::UpToDate,
            };
        }
    }

    let final_status = if enabled { worst } else { SkillStatus::Disabled };
    IdeEval {
        spec,
        skills_root,
        display_target_dir,
        detected,
        enabled,
        installed: installed_any,
        status: final_status,
        installed_version,
        installed_release_code,
        managed_by,
        updated_at,
    }
}

fn build_view_with_env(
    state: &Shared,
    env: &EnvPaths,
    app_version: &str,
    release_code: u64,
    error_map: &BTreeMap<String, String>,
) -> Value {
    let settings = state
        .model
        .lock()
        .map(|m| m.settings.clone())
        .unwrap_or_else(|_| json!({}));
    let source_dir = resolve_source_dir(state, &settings);
    let toolset_py = resolve_toolset_py(state, &settings);
    let bundled = load_bundled_skills(&source_dir);
    let targets = target_ids(&settings);
    let enabled_set: HashSet<String> = targets.iter().cloned().collect();
    let auto_update = settings["skills"]["autoUpdate"].as_bool().unwrap_or(true);

    let mut ides = Vec::new();
    let mut outdated_count = 0usize;
    for spec in SUPPORTED_IDES {
        let ev = eval_ide(
            spec,
            env,
            &enabled_set,
            &bundled,
            &toolset_py,
            app_version,
            release_code,
        );
        if ev.enabled && ev.status.needs_auto_update() {
            outdated_count += 1;
        }
        ides.push(json!({
            "id": ev.spec.id,
            "label": ev.spec.label,
            "skillsRoot": format_display_path(&ev.skills_root),
            "targetDir": format_display_path(&ev.display_target_dir),
            "detected": ev.detected,
            "enabled": ev.enabled,
            "installed": ev.installed,
            "status": ev.status.as_str(),
            "installedVersion": ev.installed_version,
            "installedReleaseCode": ev.installed_release_code,
            "managedBy": ev.managed_by,
            "updatedAt": ev.updated_at,
            "error": error_map.get(ev.spec.id),
        }));
    }

    let skills_json: Vec<Value> = bundled
        .iter()
        .map(|s| {
            json!({
                "name": s.name,
                "description": s.description,
                "fileCount": s.files.len(),
                "sourceDigest": s.source_digest,
            })
        })
        .collect();

    json!({
        "appVersion": app_version,
        "releaseCode": release_code,
        "flavor": current_flavor(),
        "autoUpdate": auto_update,
        "targets": targets,
        "sourceDir": format_display_path(&source_dir),
        "sourceAvailable": !bundled.is_empty(),
        "skills": skills_json,
        "needsUpdate": outdated_count > 0,
        "outdatedCount": outdated_count,
        "ides": ides,
    })
}

pub fn view(state: &Shared) -> Value {
    let env = EnvPaths::current();
    build_view_with_env(
        state,
        &env,
        current_app_version(),
        current_release_code(),
        &BTreeMap::new(),
    )
}

fn remove_skill_dir(target_dir: &Path) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(target_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("无法检查目录 {}：{e}", target_dir.display())),
    };

    if meta.file_type().is_symlink() {
        // 不跟随符号链接/junction 递归删除外部目标，仅移除入口本身。
        let res = fs::remove_file(target_dir).or_else(|_| fs::remove_dir(target_dir));
        return res
            .map(|_| true)
            .map_err(|e| format!("无法移除符号链接 {}：{e}", target_dir.display()));
    }

    if meta.is_file() {
        return fs::remove_file(target_dir)
            .map(|_| true)
            .map_err(|e| format!("无法移除文件 {}：{e}", target_dir.display()));
    }

    let mut last_err = None;
    for attempt in 0..3 {
        match fs::remove_dir_all(target_dir) {
            Ok(()) => return Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => {
                last_err = Some(e);
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(150));
                }
            }
        }
    }
    Err(format!(
        "无法删除旧 Skill 目录 {}：{}",
        target_dir.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

fn install_skill_dir_atomic(
    skills_root: &Path,
    skill: &BundledSkill,
    toolset_py: &Path,
    app_version: &str,
    release_code: u64,
    toolset_root_display: &str,
) -> Result<(), String> {
    if !valid_skill_name(&skill.name) {
        return Err(format!("非法 Skill 名称：{}", skill.name));
    }
    fs::create_dir_all(skills_root)
        .map_err(|e| format!("无法创建目标目录 {}：{e}", skills_root.display()))?;

    let target_dir = skills_root.join(&skill.name);
    let stage_dir = skills_root.join(format!(".{}-stage-{}", skill.name, uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&stage_dir)
        .map_err(|e| format!("无法创建暂存目录 {}：{e}", stage_dir.display()))?;

    let (rendered, rendered_digest) = render_skill_files(skill, toolset_py, &target_dir, app_version);

    let write_res: Result<(), String> = (|| {
        for (rel, bytes) in &rendered {
            let mut dest = stage_dir.clone();
            for part in rel.split('/') {
                if part.is_empty() || part == "." || part == ".." {
                    return Err(format!("Skill 文件相对路径非法：{rel}"));
                }
                dest.push(part);
            }
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目录失败 {}：{e}", parent.display()))?;
            }
            fs::write(&dest, bytes).map_err(|e| format!("写入文件失败 {}：{e}", dest.display()))?;
        }

        let marker = json!({
            "schema": MARKER_SCHEMA,
            "managedBy": MANAGED_BY,
            "skill": skill.name,
            "appVersion": app_version,
            "releaseCode": release_code,
            "flavor": current_flavor(),
            "sourceDigest": skill.source_digest,
            "renderedDigest": rendered_digest,
            "toolsetRoot": toolset_root_display,
            "updatedAt": now(),
        });
        let marker_bytes = serde_json::to_vec_pretty(&marker).map_err(|e| e.to_string())?;
        fs::write(stage_dir.join(MARKER_FILE), marker_bytes)
            .map_err(|e| format!("写入 Skill 元数据失败：{e}"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    if let Err(err) = remove_skill_dir(&target_dir) {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    if let Err(e) = fs::rename(&stage_dir, &target_dir) {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(format!(
            "无法将暂存 Skill 替换到 {}：{e}",
            target_dir.display()
        ));
    }

    Ok(())
}

fn sync_with_env(
    state: &Shared,
    env: &EnvPaths,
    mode: &str,
    filter_ids: Option<&[String]>,
    app_version: &str,
    release_code: u64,
) -> Result<Value, String> {
    let _guard = sync_lock().lock().unwrap_or_else(|p| p.into_inner());
    let settings = state
        .model
        .lock()
        .map_err(|_| "状态锁异常")?
        .settings
        .clone();
    let source_dir = resolve_source_dir(state, &settings);
    let toolset_py = resolve_toolset_py(state, &settings);
    let toolset_root_display = toolset_py
        .parent()
        .map(format_display_path)
        .unwrap_or_default();
    let bundled = load_bundled_skills(&source_dir);
    if bundled.is_empty() {
        return Err(format!(
            "未找到内置 Skill 目录：{}",
            format_display_path(&source_dir)
        ));
    }

    let targets = target_ids(&settings);
    let enabled_set: HashSet<String> = targets.iter().cloned().collect();
    let filter_set: Option<HashSet<&str>> =
        filter_ids.map(|ids| ids.iter().map(String::as_str).collect());

    let mut updated = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();
    let mut error_map = BTreeMap::new();

    for spec in SUPPORTED_IDES {
        if !enabled_set.contains(spec.id) {
            continue;
        }
        if let Some(ref f) = filter_set {
            if !f.contains(spec.id) {
                continue;
            }
        }
        let ev = eval_ide(
            spec,
            env,
            &enabled_set,
            &bundled,
            &toolset_py,
            app_version,
            release_code,
        );
        if mode == "auto" && !ev.status.needs_auto_update() {
            skipped.push(spec.id.to_owned());
            continue;
        }

        let mut ide_err = None;
        for skill in &bundled {
            if let Err(err) = install_skill_dir_atomic(
                &ev.skills_root,
                skill,
                &toolset_py,
                app_version,
                release_code,
                &toolset_root_display,
            ) {
                ide_err = Some(err);
                break;
            }
        }
        if let Some(err) = ide_err {
            error_map.insert(spec.id.to_owned(), err.clone());
            errors.push(json!({"ideId": spec.id, "message": err}));
        } else {
            updated.push(spec.id.to_owned());
        }
    }

    let fresh_view = build_view_with_env(state, env, app_version, release_code, &error_map);
    Ok(json!({
        "ok": errors.is_empty(),
        "mode": mode,
        "updated": updated,
        "skipped": skipped,
        "removed": [],
        "errors": errors,
        "view": fresh_view,
    }))
}

fn apply_target_diff_with_env(
    state: &Shared,
    env: &EnvPaths,
    prev_targets: &[String],
    next_targets: &[String],
    app_version: &str,
    release_code: u64,
) -> (Vec<String>, Vec<String>, Vec<Value>, BTreeMap<String, String>) {
    let prev_set: HashSet<&str> = prev_targets.iter().map(String::as_str).collect();
    let next_set: HashSet<&str> = next_targets.iter().map(String::as_str).collect();

    let to_remove: Vec<&'static IdeSpec> = SUPPORTED_IDES
        .iter()
        .filter(|s| prev_set.contains(s.id) && !next_set.contains(s.id))
        .collect();
    let to_add: Vec<&'static IdeSpec> = SUPPORTED_IDES
        .iter()
        .filter(|s| !prev_set.contains(s.id) && next_set.contains(s.id))
        .collect();

    let mut updated = Vec::new();
    let mut removed = Vec::new();
    let mut errors = Vec::new();
    let mut error_map = BTreeMap::new();

    if to_remove.is_empty() && to_add.is_empty() {
        return (updated, removed, errors, error_map);
    }

    let _guard = sync_lock().lock().unwrap_or_else(|p| p.into_inner());
    let settings = state
        .model
        .lock()
        .map(|m| m.settings.clone())
        .unwrap_or_else(|_| json!({}));
    let source_dir = resolve_source_dir(state, &settings);
    let toolset_py = resolve_toolset_py(state, &settings);
    let toolset_root_display = toolset_py
        .parent()
        .map(format_display_path)
        .unwrap_or_default();
    let bundled = load_bundled_skills(&source_dir);
    let skill_names: Vec<String> = if bundled.is_empty() {
        vec!["filauncher".to_owned()]
    } else {
        bundled.iter().map(|s| s.name.clone()).collect()
    };

    for spec in to_remove {
        let root = env.skills_root(spec);
        let mut ide_err = None;
        for skill_name in &skill_names {
            if let Err(err) = remove_skill_dir(&root.join(skill_name)) {
                ide_err = Some(err);
                break;
            }
        }
        if let Some(err) = ide_err {
            error_map.insert(spec.id.to_owned(), err.clone());
            errors.push(json!({"ideId": spec.id, "message": err}));
        } else {
            removed.push(spec.id.to_owned());
        }
    }

    for spec in to_add {
        if bundled.is_empty() {
            let err = format!("未找到内置 Skill 目录：{}", format_display_path(&source_dir));
            error_map.insert(spec.id.to_owned(), err.clone());
            errors.push(json!({"ideId": spec.id, "message": err}));
            continue;
        }
        let root = env.skills_root(spec);
        let mut ide_err = None;
        for skill in &bundled {
            if let Err(err) = install_skill_dir_atomic(
                &root,
                skill,
                &toolset_py,
                app_version,
                release_code,
                &toolset_root_display,
            ) {
                ide_err = Some(err);
                break;
            }
        }
        if let Some(err) = ide_err {
            error_map.insert(spec.id.to_owned(), err.clone());
            errors.push(json!({"ideId": spec.id, "message": err}));
        } else {
            updated.push(spec.id.to_owned());
        }
    }

    (updated, removed, errors, error_map)
}

/// 当 PUT /api/settings 修改了 skills.targets 时，立即增删对应 IDE 目录。
/// 无变化时直接返回，避免无关设置保存触发磁盘操作。
pub fn reconcile_target_diff(state: &Shared, prev_targets: &[String], next_targets: &[String]) {
    if prev_targets == next_targets {
        return;
    }
    let env = EnvPaths::current();
    let app_version = current_app_version();
    let release_code = current_release_code();
    let (_, _, _, error_map) =
        apply_target_diff_with_env(state, &env, prev_targets, next_targets, app_version, release_code);
    let fresh = build_view_with_env(state, &env, app_version, release_code, &error_map);
    state.host.emit_event(EVENT_UPDATED, fresh);
}

/// 桌面端启动后后台检查并自动更新 Skill（仅升级缺失/旧版/外部托管/摘要变更目标，不降级更高版本）。
pub fn start_auto_sync(state: &Shared) {
    let state = state.clone();
    thread::spawn(move || {
        let auto_update = state
            .model
            .lock()
            .map(|m| m.settings["skills"]["autoUpdate"].as_bool().unwrap_or(true))
            .unwrap_or(false);
        if !auto_update {
            return;
        }
        let env = EnvPaths::current();
        let app_version = current_app_version();
        let release_code = current_release_code();
        match sync_with_env(&state, &env, "auto", None, app_version, release_code) {
            Ok(result) => {
                if let Some(v) = result.get("view").cloned() {
                    state.host.emit_event(EVENT_UPDATED, v);
                }
            }
            Err(err) => {
                eprintln!("启动自动检查 Skill 失败: {err}");
            }
        }
    });
}

pub fn dispatch(state: &Shared, method: &str, route_path: &str, body: Value) -> Result<Value, String> {
    if route_path != "/api/skills" && !route_path.starts_with("/api/skills/") {
        return Ok(Value::Null);
    }

    let env = EnvPaths::current();
    let app_version = current_app_version();
    let release_code = current_release_code();

    if route_path == "/api/skills" && method == "GET" {
        return Ok(build_view_with_env(
            state,
            &env,
            app_version,
            release_code,
            &BTreeMap::new(),
        ));
    }

    if route_path == "/api/skills/sync" && method == "POST" {
        let mode = match body.get("mode").and_then(Value::as_str).map(str::trim) {
            Some("auto") => "auto",
            Some("") | None | Some("manual") => "manual",
            Some(other) => return Err(format!("[INVALID_PARAMS] 不支持的同步模式：{other}")),
        };
        let filter_ids: Option<Vec<String>> = match body.get("ideIds") {
            None | Some(Value::Null) => None,
            Some(Value::Array(arr)) => {
                let mut ids = Vec::new();
                for item in arr {
                    let id = item
                        .as_str()
                        .map(str::trim)
                        .ok_or("[INVALID_PARAMS] ideIds 元素必须为字符串")?;
                    if find_ide(id).is_none() {
                        return Err(format!("[INVALID_PARAMS] 不支持的 IDE 同步目标：{id}"));
                    }
                    ids.push(id.to_owned());
                }
                Some(ids)
            }
            _ => return Err("[INVALID_PARAMS] ideIds 必须为数组".into()),
        };
        let result = sync_with_env(
            state,
            &env,
            mode,
            filter_ids.as_deref(),
            app_version,
            release_code,
        )?;
        if let Some(v) = result.get("view").cloned() {
            state.host.emit_event(EVENT_UPDATED, v);
        }
        return Ok(result);
    }

    if route_path == "/api/skills/config" && method == "PUT" {
        let (prev_targets, next_targets) = {
            let mut m = state.model.lock().map_err(|_| "状态锁异常")?;
            let prev = target_ids(&m.settings);
            let mut next_cfg = m.settings["skills"].clone();
            normalize(&mut next_cfg);
            if let Some(auto_val) = body.get("autoUpdate") {
                next_cfg["autoUpdate"] = auto_val.clone();
            }
            if let Some(targets_val) = body.get("targets") {
                if !targets_val.is_array() {
                    return Err("[INVALID_PARAMS] Skill 同步目标 targets 必须为数组".into());
                }
                next_cfg["targets"] = targets_val.clone();
            }
            validate(&next_cfg)?;
            normalize(&mut next_cfg);

            let mut next_settings = m.settings.clone();
            next_settings["skills"] = next_cfg.clone();
            atomic_json(&state.home.join("settings.json"), &next_settings)?;
            m.settings["skills"] = next_cfg;
            let next = target_ids(&m.settings);
            (prev, next)
        };

        let (updated, removed, errors, error_map) = apply_target_diff_with_env(
            state,
            &env,
            &prev_targets,
            &next_targets,
            app_version,
            release_code,
        );
        let fresh_view = build_view_with_env(state, &env, app_version, release_code, &error_map);
        state.host.emit_event(EVENT_UPDATED, fresh_view.clone());
        return Ok(json!({
            "ok": errors.is_empty(),
            "updated": updated,
            "removed": removed,
            "errors": errors,
            "view": fresh_view,
        }));
    }

    Err(format!("[NOT_FOUND] 不支持的 Skill 接口：{method} {route_path}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::initialize;
    use crate::host::HeadlessHost;
    use std::sync::Arc;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("filauncher-skills-test-{tag}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_toolset(root: &Path) {
        fs::create_dir_all(root).unwrap();
        fs::write(root.join("toolset.py"), "# stub toolset\n").unwrap();
        let skill_dir = root.join("skills").join("filauncher");
        let scripts_dir = skill_dir.join("scripts");
        fs::create_dir_all(&scripts_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: filauncher\ndescription: Test FiLauncher Skill\n---\n\nCLI: python \"{{TOOLSET_PY}}\" launcher-ctl\nSeat: python \"{{STORY_SEAT_PY}}\" status\nVer: {{APP_VERSION}}\n",
        )
        .unwrap();
        fs::write(scripts_dir.join("story_seat.py"), "print('seat')\n").unwrap();
    }

    fn make_test_state(home: &Path, toolset: &Path, targets: &[&str]) -> Shared {
        let host = Arc::new(HeadlessHost::new());
        let state = initialize(home.to_path_buf(), host, toolset.to_path_buf()).unwrap();
        {
            let mut m = state.model.lock().unwrap();
            m.settings["runtime"]["toolsetRoot"] = json!(toolset.to_string_lossy());
            m.settings["skills"] = json!({
                "autoUpdate": true,
                "targets": targets,
            });
            atomic_json(&home.join("settings.json"), &m.settings).unwrap();
        }
        state
    }

    fn fake_env(user_home: &Path) -> EnvPaths {
        EnvPaths {
            user_home: user_home.to_path_buf(),
            local_appdata: None,
            appdata: None,
        }
    }

    #[test]
    fn detects_installed_ides_in_isolated_home() {
        let user_home = temp_dir("detect");
        fs::create_dir_all(user_home.join(".bg-agent/config-with-app")).unwrap();
        fs::create_dir_all(user_home.join(".gemini/config")).unwrap();
        fs::create_dir_all(user_home.join(".cursor")).unwrap();

        let env = fake_env(&user_home);
        let detected = detect_installed_ide_ids(&env);
        assert_eq!(detected, vec!["with", "antigravity", "cursor"]);
        assert!(!detect_ide("codebuddy", &env));
        assert!(!detect_ide("codex", &env));

        let _ = fs::remove_dir_all(&user_home);
    }

    #[test]
    fn normalize_preserves_explicit_empty_targets_and_dedupes() {
        let mut cfg = json!({
            "autoUpdate": false,
            "targets": []
        });
        normalize(&mut cfg);
        assert_eq!(cfg["autoUpdate"], json!(false));
        assert_eq!(cfg["targets"], json!([]));

        let mut dup = json!({
            "autoUpdate": true,
            "targets": ["codex", "with", "unknown-ide", "codex", "cursor"]
        });
        normalize(&mut dup);
        assert_eq!(dup["targets"], json!(["with", "cursor", "codex"]));

        assert!(validate(&dup).is_ok());
        assert!(validate(&json!({"autoUpdate": true, "targets": ["bad-ide"]})).is_err());
    }

    #[test]
    fn directory_level_replacement_removes_stale_files_and_renders_placeholders() {
        let base = temp_dir("replace");
        let home = base.join("data");
        let toolset = base.join("toolset");
        let user_home = base.join("user");
        fs::create_dir_all(&home).unwrap();
        seed_toolset(&toolset);

        let env = fake_env(&user_home);
        let target = env.skills_root(find_ide("antigravity").unwrap()).join("filauncher");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("old_orphan.txt"), "stale").unwrap();
        fs::write(target.join("SKILL.md"), "legacy").unwrap();

        let state = make_test_state(&home, &toolset, &["antigravity"]);
        let res = sync_with_env(&state, &env, "manual", None, "0.3.0", 5).unwrap();
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["updated"], json!(["antigravity"]));

        assert!(!target.join("old_orphan.txt").exists());
        assert!(target.join("scripts/story_seat.py").is_file());
        assert!(target.join(MARKER_FILE).is_file());

        let md = fs::read_to_string(target.join("SKILL.md")).unwrap();
        assert!(!md.contains("{{TOOLSET_PY}}"));
        assert!(!md.contains("{{STORY_SEAT_PY}}"));
        assert!(!md.contains("{{APP_VERSION}}"));
        assert!(md.contains("toolset.py"));
        assert!(md.contains("story_seat.py"));
        assert!(md.contains("Ver: 0.3.0"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn auto_sync_updates_missing_legacy_outdated_changed_and_never_downgrades_newer() {
        let base = temp_dir("auto");
        let home = base.join("data");
        let toolset = base.join("toolset");
        let user_home = base.join("user");
        fs::create_dir_all(&home).unwrap();
        seed_toolset(&toolset);

        let env = fake_env(&user_home);
        let state = make_test_state(&home, &toolset, &["with", "antigravity", "codebuddy", "cursor", "codex"]);

        // 1) Initial manual sync at v0.3.0+5 populates all 5 IDEs
        let init = sync_with_env(&state, &env, "manual", None, "0.3.0", 5).unwrap();
        assert_eq!(init["updated"].as_array().unwrap().len(), 5);

        // 2) Mutate states:
        // - with: missing
        let with_dir = env.skills_root(find_ide("with").unwrap()).join("filauncher");
        fs::remove_dir_all(&with_dir).unwrap();
        // - antigravity: legacy (marker removed)
        let ag_dir = env.skills_root(find_ide("antigravity").unwrap()).join("filauncher");
        fs::remove_file(ag_dir.join(MARKER_FILE)).unwrap();
        // - codebuddy: outdated (0.2.0)
        let cb_marker_path = env.skills_root(find_ide("codebuddy").unwrap()).join("filauncher").join(MARKER_FILE);
        let mut cb_marker: Value = serde_json::from_str(&fs::read_to_string(&cb_marker_path).unwrap()).unwrap();
        cb_marker["appVersion"] = json!("0.2.0");
        cb_marker["releaseCode"] = json!(1);
        fs::write(&cb_marker_path, serde_json::to_vec_pretty(&cb_marker).unwrap()).unwrap();
        // - cursor: changed (same version/code, different digest)
        let cur_marker_path = env.skills_root(find_ide("cursor").unwrap()).join("filauncher").join(MARKER_FILE);
        let mut cur_marker: Value = serde_json::from_str(&fs::read_to_string(&cur_marker_path).unwrap()).unwrap();
        cur_marker["renderedDigest"] = json!("sha256:0000");
        fs::write(&cur_marker_path, serde_json::to_vec_pretty(&cur_marker).unwrap()).unwrap();
        // - codex: newer (99.0.0)
        let codex_marker_path = env.skills_root(find_ide("codex").unwrap()).join("filauncher").join(MARKER_FILE);
        let mut codex_marker: Value = serde_json::from_str(&fs::read_to_string(&codex_marker_path).unwrap()).unwrap();
        codex_marker["appVersion"] = json!("99.0.0");
        codex_marker["releaseCode"] = json!(999);
        fs::write(&codex_marker_path, serde_json::to_vec_pretty(&codex_marker).unwrap()).unwrap();

        let auto_res = sync_with_env(&state, &env, "auto", None, "0.3.0", 5).unwrap();
        assert_eq!(auto_res["updated"], json!(["with", "antigravity", "codebuddy", "cursor"]));
        assert_eq!(auto_res["skipped"], json!(["codex"]));

        // Second auto sync skips everything
        let auto_res2 = sync_with_env(&state, &env, "auto", None, "0.3.0", 5).unwrap();
        assert_eq!(auto_res2["updated"], json!([]));
        assert_eq!(auto_res2["skipped"].as_array().unwrap().len(), 5);

        // Manual sync explicitly overwrites even newer version
        let manual_res = sync_with_env(&state, &env, "manual", Some(&["codex".to_owned()]), "0.3.0", 5).unwrap();
        assert_eq!(manual_res["updated"], json!(["codex"]));
        let refreshed_codex: Value = serde_json::from_str(&fs::read_to_string(&codex_marker_path).unwrap()).unwrap();
        assert_eq!(refreshed_codex["appVersion"], json!("0.3.0"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unchecking_ide_deletes_only_filauncher_skill_dir() {
        let base = temp_dir("uncheck");
        let home = base.join("data");
        let toolset = base.join("toolset");
        let user_home = base.join("user");
        fs::create_dir_all(&home).unwrap();
        seed_toolset(&toolset);

        let env = fake_env(&user_home);
        let cursor_root = env.skills_root(find_ide("cursor").unwrap());
        let other_skill = cursor_root.join("other-skill");
        fs::create_dir_all(&other_skill).unwrap();
        fs::write(other_skill.join("SKILL.md"), "keep me").unwrap();

        let state = make_test_state(&home, &toolset, &["cursor"]);
        let _ = sync_with_env(&state, &env, "manual", None, "0.3.0", 0).unwrap();
        assert!(cursor_root.join("filauncher").is_dir());

        let (updated, removed, errors, _) =
            apply_target_diff_with_env(&state, &env, &["cursor".to_owned()], &[], "0.3.0", 0);
        assert!(updated.is_empty());
        assert_eq!(removed, vec!["cursor"]);
        assert!(errors.is_empty());
        assert!(!cursor_root.join("filauncher").exists());
        assert!(other_skill.join("SKILL.md").is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
