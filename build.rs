use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn main() {
    println!("cargo:rerun-if-changed=assets/share-my-window.ico");
    for file in [
        "extension/manifest.json",
        "extension/worker.js",
        "extension/managed-host.js",
        "extension/managed-tabs.js",
        "extension/core.js",
        "extension/page-control.js",
        "extension/offscreen.js",
        "extension/offscreen.html",
        "extension/capture.js",
        "extension/host-clipboard.js",
        "extension/clipboard-transfer.js",
        "extension/popup.js",
        "extension/popup.html",
        "extension/popup.css",
    ] {
        println!("cargo:rerun-if-changed={file}");
    }
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }

    let Some(rc) = find_resource_compiler() else {
        println!(
            "cargo:warning=Windows resource compiler not found; tray will use the sidecar ICO when available"
        );
        return;
    };
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set"));
    let resource_script = out_dir.join("share-my-window.rc");
    let resource_file = out_dir.join("share-my-window.res");
    let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/share-my-window.ico");
    let script = format!(
        "1 ICON \"{}\"\r\n",
        icon.display().to_string().replace('\\', "/")
    );
    fs::write(&resource_script, script).expect("write Windows resource script");

    let status = Command::new(rc)
        .args(["/nologo", "/fo"])
        .arg(&resource_file)
        .arg(&resource_script)
        .status()
        .expect("run Windows resource compiler");
    if !status.success() {
        panic!("Windows resource compiler failed with {status}");
    }
    println!("cargo:rustc-link-arg-bins={}", resource_file.display());
}

fn find_resource_compiler() -> Option<PathBuf> {
    if let Ok(output) = Command::new("where.exe").arg("rc.exe").output() {
        if output.status.success() {
            let path = String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(PathBuf::from)
                .find(|path| path.is_file());
            if path.is_some() {
                return path;
            }
        }
    }

    let root = Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let mut candidates = Vec::new();
    collect_named(root, "rc.exe", &mut candidates);
    candidates.sort();
    candidates.into_iter().find(|path| {
        path.parent()
            .and_then(Path::file_name)
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("x64"))
    })
}

fn collect_named(root: &Path, name: &str, found: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_named(&path, name, found);
        } else if path
            .file_name()
            .is_some_and(|value| value.eq_ignore_ascii_case(name))
        {
            found.push(path);
        }
    }
}
