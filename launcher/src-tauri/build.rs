#[cfg(feature = "desktop")]
use std::path::Path;
use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let _ = (&manifest_dir, &out_dir);
    flavor_identity();
    #[cfg(feature = "desktop")]
    {
        relkit_release(&out_dir);
        generate_updater_types(&manifest_dir, &out_dir);
        tauri_build::build();
    }
}

/// 档位身份：只接受 dev / stable（缺省 stable，仓库默认身份）。把该档的数据目录名
/// 编进二进制；显示名、identifier、图标由构建脚本生成的 tauri 配置覆盖层负责，不在
/// tauri.conf.json 里改动，避免开发档身份写回正式配置。
fn flavor_identity() {
    println!("cargo:rerun-if-env-changed=FILAUNCHER_FLAVOR");
    println!("cargo:rerun-if-env-changed=FILAUNCHER_DATA_DIRNAME");
    let dirname = std::env::var("FILAUNCHER_DATA_DIRNAME").unwrap_or_default();
    let dirname = if dirname.is_empty() { "FiLauncher".to_string() } else { dirname };
    println!("cargo:rustc-env=FILAUNCHER_DATA_DIRNAME={dirname}");
    println!("cargo:rustc-check-cfg=cfg(dev_flavor)");
    if std::env::var("FILAUNCHER_FLAVOR").unwrap_or_default() == "dev" { println!("cargo:rustc-cfg=dev_flavor"); }
}

/// 从仓内 proto 副本（`relkit-updater proto` 原样导出）生成 `relkit.updater.v2`
/// 的 prost 类型与严格 ProtoJSON。pbjson 不开 ignore_unknown_fields：未知字段即报错。
#[cfg(feature = "desktop")]
fn generate_updater_types(manifest_dir: &Path, out_dir: &Path) {
    let proto_root = manifest_dir.join("proto");
    let proto = proto_root.join("updater/v2/updater.proto");
    println!("cargo:rerun-if-changed={}", proto.display());
    std::env::set_var("PROTOC", protoc_bin_vendored::protoc_bin_path().expect("vendored protoc 不可用"));
    let well_known = protoc_bin_vendored::include_path().expect("vendored protoc include 不可用");
    let descriptor = out_dir.join("updater_descriptor.bin");
    prost_build::Config::new()
        .file_descriptor_set_path(&descriptor)
        .compile_well_known_types()
        .extern_path(".google.protobuf", "::pbjson_types")
        .compile_protos(&[&proto], &[&proto_root, &well_known])
        .expect("生成 relkit updater 类型失败");
    let descriptors = std::fs::read(&descriptor).expect("读取 updater descriptor 失败");
    pbjson_build::Builder::new()
        .register_descriptors(&descriptors)
        .expect("注册 updater descriptor 失败")
        .emit_fields()
        .build(&[".relkit.updater.v2"])
        .expect("生成 relkit updater ProtoJSON 失败");
}

/// CI producer 与本地部署脚本（install-flavor.mjs）都会给出 bootstrap、releaseCode、版本与渠道；
/// 四者齐备才把 bootstrap 嵌进二进制（code=0 表示本地部署构建，正整数表示 CI 发布号）。
/// 裸 cargo build / tauri dev 四者都不给，写空文件，运行期据此停用更新。
#[cfg(feature = "desktop")]
fn relkit_release(out_dir: &Path) {
    use std::fs;
    const KEYS: [&str; 4] = [
        "FILAUNCHER_RELKIT_BOOTSTRAP",
        "FILAUNCHER_RELEASE_CODE",
        "FILAUNCHER_RELEASE_VERSION",
        "FILAUNCHER_RELEASE_CHANNEL",
    ];
    for key in KEYS {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let values: Vec<String> = KEYS.iter().map(|key| std::env::var(key).unwrap_or_default()).collect();
    let target = out_dir.join("relkit-bootstrap.json");
    if values.iter().all(String::is_empty) {
        fs::write(&target, "").expect("写入空 bootstrap 失败");
        return;
    }
    if let Some(missing) = KEYS.iter().zip(&values).find(|(_, value)| value.is_empty()) {
        panic!("{} 未设置：{} 必须同时设置", missing.0, KEYS.join("、"));
    }
    let [bootstrap, code, version, channel] = [&values[0], &values[1], &values[2], &values[3]];
    let parsed: i64 = code.parse().unwrap_or(-1);
    if parsed < 0 {
        panic!("FILAUNCHER_RELEASE_CODE 必须是非负整数（0 表示本地部署构建，正整数表示 CI 发布号），当前是 {code}");
    }
    if channel != "dev" && channel != "stable" {
        panic!("FILAUNCHER_RELEASE_CHANNEL 只能是 dev 或 stable，当前是 {channel}");
    }
    println!("cargo:rerun-if-changed={bootstrap}");
    let text = fs::read_to_string(bootstrap).unwrap_or_else(|error| panic!("读取 relkit bootstrap 失败 {bootstrap}：{error}"));
    if text.trim().is_empty() {
        panic!("relkit bootstrap 文件为空：{bootstrap}");
    }
    fs::write(&target, text).expect("写入 relkit bootstrap 失败");
    println!("cargo:rustc-env=FILAUNCHER_RELEASE_CODE={parsed}");
    println!("cargo:rustc-env=FILAUNCHER_RELEASE_VERSION={version}");
    println!("cargo:rustc-env=FILAUNCHER_RELEASE_CHANNEL={channel}");
}
