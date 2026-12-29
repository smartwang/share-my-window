use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub id: String,
    pub name: String,
    pub path: String,
    pub supported: bool,
    pub note: String,
}

fn candidate(path: PathBuf) -> Option<Candidate> {
    if !path.is_file() {
        return None;
    }
    let file = path.file_name()?.to_str()?.to_ascii_lowercase();
    let (name, supported) = match file.as_str() {
        "msedge.exe" | "microsoft-edge" | "microsoft-edge-stable" => ("Microsoft Edge", true),
        "chrome.exe" | "google-chrome" | "google-chrome-stable" => ("Google Chrome", true),
        "chromium.exe" | "chromium" | "chromium-browser" => ("Chromium", true),
        "brave.exe" | "brave-browser" => ("Brave", true),
        "firefox.exe" | "firefox" => ("Mozilla Firefox", false),
        _ => return None,
    };
    let path = path.to_string_lossy().into_owned();
    let mut hash = DefaultHasher::new();
    path.to_lowercase().replace('\\', "/").hash(&mut hash);
    Some(Candidate {
        id: format!("browser-{:016x}", hash.finish()),
        name: name.into(),
        path,
        supported,
        note: if supported {
            "注册后自动配置扩展，使用独立目录保存网站登录状态"
        } else {
            "已检测到；当前托管扩展不支持此浏览器"
        }
        .into(),
    })
}

pub(crate) fn discover() -> Vec<Candidate> {
    let mut paths = Vec::new();
    #[cfg(windows)]
    {
        for root in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(std::env::var_os)
        {
            for relative in [
                r"Microsoft\Edge\Application\msedge.exe",
                r"Google\Chrome\Application\chrome.exe",
                r"Chromium\Application\chrome.exe",
                r"BraveSoftware\Brave-Browser\Application\brave.exe",
                r"Mozilla Firefox\firefox.exe",
            ] {
                paths.push(PathBuf::from(&root).join(relative));
            }
        }
        // App Paths also covers custom install locations. The fixed script does
        // not inspect browser profiles or interpolate any request parameters.
        use std::os::windows::process::CommandExt;
        let script = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = @()
foreach ($root in @('Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\App Paths', 'Registry::HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\App Paths', 'Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths')) {
  foreach ($exe in @('msedge.exe','chrome.exe','chromium.exe','brave.exe','firefox.exe')) {
    $key = Get-Item -LiteralPath "$root\$exe" -ErrorAction SilentlyContinue
    if ($null -ne $key) { $value = $key.GetValue(''); if ($value) { $result += [string]$value } }
  }
}
ConvertTo-Json -InputObject $result -Compress
"#;
        if let Ok(output) = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000)
            .output()
        {
            if let Ok(values) = serde_json::from_slice::<Vec<String>>(&output.stdout) {
                paths.extend(
                    values
                        .into_iter()
                        .map(|s| PathBuf::from(s.trim_matches('"'))),
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        for root in ["/usr/bin", "/usr/local/bin", "/opt/google/chrome"] {
            for name in [
                "microsoft-edge",
                "google-chrome",
                "google-chrome-stable",
                "chromium",
                "chromium-browser",
                "brave-browser",
                "firefox",
            ] {
                paths.push(PathBuf::from(root).join(name));
            }
        }
    }
    let mut seen = HashSet::new();
    paths
        .into_iter()
        .filter_map(candidate)
        .filter(|v| seen.insert(v.id.clone()))
        .collect()
}

async fn browser_command(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    browser_session_command(socket, id, method, params, None).await
}

async fn browser_session_command(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    id: u64,
    method: &str,
    params: Value,
    session_id: Option<&str>,
) -> Result<Value, String> {
    let mut message = json!({"id":id,"method":method,"params":params});
    if let Some(session_id) = session_id {
        message["sessionId"] = json!(session_id);
    }
    socket
        .send(tokio_tungstenite::tungstenite::Message::Text(
            message.to_string().into(),
        ))
        .await
        .map_err(|e| e.to_string())?;
    while let Some(message) = socket.next().await {
        let message = message.map_err(|e| e.to_string())?;
        if !message.is_text() {
            continue;
        }
        let reply: Value = serde_json::from_str(message.to_text().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        if reply["id"] != id {
            continue;
        }
        if let Some(error) = reply["error"]["message"].as_str() {
            return Err(error.into());
        }
        return Ok(reply["result"].clone());
    }
    Err("浏览器调试连接已关闭".into())
}

async fn create_extensions_target(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    id: u64,
) -> Result<String, String> {
    let target = match browser_command(
        socket,
        id,
        "Target.createTarget",
        json!({"url":"chrome://extensions/","hidden":true,"background":true}),
    )
    .await
    {
        Ok(value) => value,
        Err(_) => {
            browser_command(
                socket,
                id + 1000,
                "Target.createTarget",
                json!({"url":"chrome://extensions/","background":true}),
            )
            .await?
        }
    };
    target["targetId"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "无法初始化浏览器扩展设置".into())
}

async fn enable_managed_extension(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    extension_id: &str,
) -> Result<(), String> {
    let target_id = create_extensions_target(socket, 10).await?;
    let attached = browser_command(
        socket,
        11,
        "Target.attachToTarget",
        json!({"targetId":target_id,"flatten":true}),
    )
    .await?;
    let session_id = attached["sessionId"]
        .as_str()
        .ok_or("无法连接浏览器扩展设置")?;
    // Use the browser's own settings API so its signed preferences stay intact.
    // Only the extension loaded from this dedicated host's directory is enabled.
    let expression = format!(
        "(async()=>{{if(typeof chrome==='undefined'||!chrome.developerPrivate?.updateProfileConfiguration)return false;\
        await chrome.developerPrivate.updateProfileConfiguration({{inDeveloperMode:true}});\
        await chrome.management.setEnabled({},true);return true;}})()",
        serde_json::to_string(extension_id).unwrap()
    );
    for id in 12..42 {
        let result = browser_session_command(
            socket,
            id,
            "Runtime.evaluate",
            json!({
                "expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true
            }),
            Some(session_id),
        )
        .await?;
        if result.get("exceptionDetails").is_some() {
            let _ = browser_command(
                socket,
                42,
                "Target.closeTarget",
                json!({"targetId":target_id}),
            )
            .await;
            return Err("浏览器拒绝启用托管扩展，请检查浏览器管理策略".into());
        }
        if result["result"]["value"] == true {
            browser_command(
                socket,
                42,
                "Target.closeTarget",
                json!({"targetId":target_id}),
            )
            .await?;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let _ = browser_command(
        socket,
        42,
        "Target.closeTarget",
        json!({"targetId":target_id}),
    )
    .await;
    Err("浏览器扩展设置未就绪".into())
}

pub(crate) async fn enable_persistent_extension_at(
    port: u16,
    path: &str,
    extension: PathBuf,
) -> Result<(), String> {
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| e.to_string())?;
    let (mut socket, _) =
        tokio_tungstenite::client_async(format!("ws://127.0.0.1:{port}{path}"), stream)
            .await
            .map_err(|e| e.to_string())?;
    let manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(extension.join("manifest.json"))
            .map_err(|_| "托管扩展 manifest 不可读".to_string())?,
    )
    .map_err(|_| "托管扩展 manifest 无效".to_string())?;
    let name = manifest["name"].as_str().unwrap_or_default();
    let version = manifest["version"].as_str().unwrap_or_default();
    let description = manifest["description"].as_str().unwrap_or_default();
    let host_permissions = manifest["host_permissions"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let expression = format!(
        "(async()=>{{if(typeof chrome==='undefined'||!chrome.management?.getAll)return {{ready:false}};\
        const all=await chrome.management.getAll();\
        const exact=all.find(x=>x.type==='extension'&&x.name=== {}&&x.version=== {}\
        &&(!{}.length||x.description=== {})\
        &&{}.every(p=>(x.hostPermissions||[]).includes(p)));\
        const legacy=all.find(x=>x.type==='extension'&&x.name=== {}\
        &&x.description?.startsWith('Share existing tabs independently (host ')\
        &&{}.every(p=>(x.hostPermissions||[]).includes(p)));\
        const item=exact||legacy;\
        if(!item)return {{ready:true,found:false}};\
        if(!item.enabled&&item.mayEnable)await chrome.management.setEnabled(item.id,true);\
        const current=await chrome.management.get(item.id);\
        return {{ready:true,found:true,enabled:current.enabled,id:item.id,stale:current.version!=={}}};}})()",
        serde_json::to_string(name).unwrap(),
        serde_json::to_string(version).unwrap(),
        serde_json::to_string(description).unwrap(),
        serde_json::to_string(description).unwrap(),
        serde_json::to_string(&host_permissions).unwrap(),
        serde_json::to_string(name).unwrap(),
        serde_json::to_string(&host_permissions).unwrap(),
        serde_json::to_string(version).unwrap(),
    );
    let target_id = create_extensions_target(&mut socket, 10).await?;
    let attached = browser_command(
        &mut socket,
        11,
        "Target.attachToTarget",
        json!({"targetId":target_id,"flatten":true}),
    )
    .await;
    let session_id = match attached {
        Ok(value) => match value["sessionId"].as_str() {
            Some(id) => id.to_owned(),
            None => {
                let _ = browser_command(
                    &mut socket,
                    106,
                    "Target.closeTarget",
                    json!({"targetId":target_id}),
                )
                .await;
                return Err("无法连接浏览器扩展设置".into());
            }
        },
        Err(error) => {
            let _ = browser_command(
                &mut socket,
                106,
                "Target.closeTarget",
                json!({"targetId":target_id}),
            )
            .await;
            return Err(error);
        }
    };
    let mut value = json!({"ready":false,"found":false});
    for id in 12..42 {
        let result = match browser_session_command(
            &mut socket,
            id,
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": true,
                "userGesture": true
            }),
            Some(&session_id),
        )
        .await
        {
            Ok(value) => value,
            Err(error) => {
                let _ = browser_command(
                    &mut socket,
                    106,
                    "Target.closeTarget",
                    json!({"targetId":target_id}),
                )
                .await;
                return Err(error);
            }
        };
        if result.get("exceptionDetails").is_none() && result["result"]["value"]["ready"] == true {
            value = result["result"]["value"].clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if value["found"] == true && value["stale"] == true {
        if browser_command(
            &mut socket,
            101,
            "Extensions.uninstall",
            json!({"id":value["id"]}),
        )
        .await
        .is_err()
        {
            let _ = browser_command(
                &mut socket,
                106,
                "Target.closeTarget",
                json!({"targetId":target_id}),
            )
            .await;
            return Err("浏览器无法更新托管扩展，请重试".into());
        }
        value = json!({"ready":true,"found":false});
    }
    if value["found"] != true {
        // If chrome.management was unavailable, inspect CDP extensions first so
        // an already-loaded matching unpacked extension is not reloaded.
        let mut already_loaded = None;
        if value["ready"] != true
            && let Ok(existing) =
                browser_command(&mut socket, 102, "Extensions.getExtensions", json!({})).await
        {
            let expected = extension.canonicalize().ok();
            already_loaded = existing["extensions"].as_array().and_then(|items| {
                items
                    .iter()
                    .find(|item| {
                        item["path"].as_str().is_some_and(|path| {
                            expected.is_some() && Path::new(path).canonicalize().ok() == expected
                        })
                    })
                    .and_then(|item| {
                        Some((item["id"].as_str()?.to_owned(), item["enabled"] == true))
                    })
            });
        }
        if let Some((extension_id, enabled)) = already_loaded {
            if !enabled
                && let Err(error) = enable_managed_extension(&mut socket, &extension_id).await
            {
                let _ = browser_command(
                    &mut socket,
                    106,
                    "Target.closeTarget",
                    json!({"targetId":target_id}),
                )
                .await;
                return Err(error);
            }
            value = json!({"found":true,"enabled":true});
        } else {
            // A profile that was already running before registration or running
            // on a platform without persistent CRX auto-install needs the
            // unpacked extension loaded via CDP.
            let loaded = match browser_command(
                &mut socket,
                103,
                "Extensions.loadUnpacked",
                json!({"path":extension.to_string_lossy()}),
            )
            .await
            {
                Ok(value) => value,
                Err(error) => {
                    let _ = browser_command(
                        &mut socket,
                        106,
                        "Target.closeTarget",
                        json!({"targetId":target_id}),
                    )
                    .await;
                    return Err(error);
                }
            };
            let Some(extension_id) = loaded["id"].as_str() else {
                let _ = browser_command(
                    &mut socket,
                    106,
                    "Target.closeTarget",
                    json!({"targetId":target_id}),
                )
                .await;
                return Err("浏览器未能加载托管扩展".into());
            };
            let loaded_state = match browser_command(
                &mut socket,
                104,
                "Extensions.getExtensions",
                json!({}),
            )
            .await
            {
                Ok(value) => value,
                Err(error) => {
                    let _ = browser_command(
                        &mut socket,
                        106,
                        "Target.closeTarget",
                        json!({"targetId":target_id}),
                    )
                    .await;
                    return Err(error);
                }
            };
            let enabled = loaded_state["extensions"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item["id"] == extension_id && item["enabled"] == true)
            });
            if !enabled
                && let Err(error) = enable_managed_extension(&mut socket, extension_id).await
            {
                let _ = browser_command(
                    &mut socket,
                    106,
                    "Target.closeTarget",
                    json!({"targetId":target_id}),
                )
                .await;
                return Err(error);
            }
            value = json!({"found":true,"enabled":true});
        }
    } else if value["enabled"] != true {
        let _ = browser_command(
            &mut socket,
            106,
            "Target.closeTarget",
            json!({"targetId":target_id}),
        )
        .await;
        return Err("托管扩展已安装，但浏览器拒绝启用".into());
    }
    let _ = browser_command(
        &mut socket,
        106,
        "Target.closeTarget",
        json!({"targetId":target_id}),
    )
    .await;
    let _ = socket.close(None).await;
    if value["found"] == true && value["enabled"] == true {
        Ok(())
    } else {
        Err("托管扩展未随浏览器启动".into())
    }
}

pub(crate) async fn install_extension_at(
    port: u16,
    path: &str,
    extension: PathBuf,
) -> Result<(), String> {
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| e.to_string())?;
    let (mut socket, _) =
        tokio_tungstenite::client_async(format!("ws://127.0.0.1:{port}{path}"), stream)
            .await
            .map_err(|e| e.to_string())?;
    let extensions = browser_command(&mut socket, 1, "Extensions.getExtensions", json!({}))
        .await
        .unwrap_or(Value::Null);
    // Reloading an enabled extension loses its managed-tab session state.
    let expected = extension.canonicalize().ok();
    let installed = extensions["extensions"].as_array().and_then(|extensions| {
        extensions
            .iter()
            .find(|extension| {
                extension["path"].as_str().is_some_and(|path| {
                    expected.is_some() && Path::new(path).canonicalize().ok() == expected
                })
            })
            .and_then(|extension| {
                Some((
                    extension["id"].as_str()?.to_owned(),
                    extension["enabled"] == true,
                ))
            })
    });
    if let Some((extension_id, enabled)) = installed {
        if !enabled {
            enable_managed_extension(&mut socket, &extension_id).await?;
        }
    } else {
        let loaded = browser_command(
            &mut socket,
            2,
            "Extensions.loadUnpacked",
            json!({"path":extension.to_string_lossy()}),
        )
        .await?;
        let extension_id = loaded["id"].as_str().ok_or("浏览器未能加载托管扩展")?;
        let loaded_state =
            browser_command(&mut socket, 3, "Extensions.getExtensions", json!({})).await?;
        let enabled = loaded_state["extensions"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|item| item["id"] == extension_id && item["enabled"] == true)
        });
        if !enabled {
            enable_managed_extension(&mut socket, extension_id).await?;
            let checked =
                browser_command(&mut socket, 43, "Extensions.getExtensions", json!({})).await?;
            if !checked["extensions"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item["id"] == extension_id && item["enabled"] == true)
            }) {
                return Err("托管扩展仍被浏览器禁用".into());
            }
        }
    }
    let _ = socket.close(None).await;
    Ok(())
}

pub(crate) async fn install_extension(root: PathBuf) -> Result<(), String> {
    let operation = async {
        let mut last_error = "浏览器调试端口尚未就绪".to_string();
        for _ in 0..100 {
            let attempt = async {
                let endpoint = std::fs::read_to_string(root.join("profile/DevToolsActivePort"))
                    .map_err(|e| e.to_string())?;
                let mut lines = endpoint.lines();
                let port: u16 = lines
                    .next()
                    .unwrap_or("")
                    .parse()
                    .map_err(|_| "无效端口".to_string())?;
                let path = lines.next().unwrap_or("");
                if !path.starts_with("/devtools/browser/") || path.chars().any(char::is_whitespace)
                {
                    return Err("无效的浏览器调试端点".into());
                }
                install_extension_at(port, path, root.join("extension")).await
            };
            match tokio::time::timeout(Duration::from_secs(10), attempt).await {
                Ok(Ok(())) => return Ok(()),
                Ok(Err(error)) => last_error = error,
                Err(_) => last_error = "浏览器加载扩展超时".into(),
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Err(last_error)
    };
    tokio::time::timeout(Duration::from_secs(25), operation)
        .await
        .unwrap_or_else(|_| Err("浏览器初始化超时，请检查浏览器版本或扩展策略".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn bootstrap_preserves_or_enables_existing_extension_and_installs_missing_copy() {
        let root = std::env::temp_dir().join(format!("swm-bootstrap-{}", crate::random_token()));
        std::fs::create_dir_all(root.join("profile")).unwrap();
        std::fs::create_dir_all(root.join("extension")).unwrap();
        std::fs::create_dir_all(root.join("other-extension")).unwrap();
        for (directory, enabled, action) in [
            ("extension", true, "keep"),
            ("extension", false, "enable"),
            ("other-extension", true, "install"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            std::fs::write(
                root.join("profile/DevToolsActivePort"),
                format!(
                    "{}\n/devtools/browser/fixture",
                    listener.local_addr().unwrap().port()
                ),
            )
            .unwrap();
            let path = root.join(directory);
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let request = socket.next().await.unwrap().unwrap();
                let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
                assert_eq!(request["method"], "Extensions.getExtensions");
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        json!({"id":1,"result":{"extensions":[{"id":"fixture","path":path,"enabled":enabled}]}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                if action == "enable" {
                    for (method, result) in [
                        ("Target.createTarget", json!({"targetId":"settings"})),
                        (
                            "Target.attachToTarget",
                            json!({"sessionId":"settings-session"}),
                        ),
                        ("Runtime.evaluate", json!({"result":{"value":true}})),
                        ("Target.closeTarget", json!({"success":true})),
                    ] {
                        let request = socket.next().await.unwrap().unwrap();
                        let request: Value =
                            serde_json::from_str(request.to_text().unwrap()).unwrap();
                        assert_eq!(request["method"], method);
                        if method == "Target.createTarget" {
                            assert_eq!(request["params"]["hidden"], true);
                        }
                        if method == "Runtime.evaluate" {
                            assert_eq!(request["sessionId"], "settings-session");
                            assert!(
                                request["params"]["expression"]
                                    .as_str()
                                    .unwrap()
                                    .contains("setEnabled(\"fixture\",true)")
                            );
                        }
                        socket
                            .send(tokio_tungstenite::tungstenite::Message::Text(
                                json!({"id":request["id"],"result":result})
                                    .to_string()
                                    .into(),
                            ))
                            .await
                            .unwrap();
                    }
                } else if action == "install" {
                    let request = socket.next().await.unwrap().unwrap();
                    let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
                    assert_eq!(request["method"], "Extensions.loadUnpacked");
                    socket
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            json!({"id":2,"result":{"id":"fixture"}}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                    let request = socket.next().await.unwrap().unwrap();
                    let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
                    assert_eq!(request["method"], "Extensions.getExtensions");
                    socket.send(tokio_tungstenite::tungstenite::Message::Text(
                        json!({"id":3,"result":{"extensions":[{"id":"fixture","enabled":enabled}]}}).to_string().into()
                    )).await.unwrap();
                }
                let closing = socket.next().await.unwrap().unwrap();
                assert!(
                    closing.is_close(),
                    "bootstrap must not reload an enabled matching extension"
                );
            });
            tokio::time::timeout(Duration::from_secs(5), install_extension(root.clone()))
                .await
                .unwrap()
                .unwrap();
            server.await.unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn create_extensions_target_falls_back_when_hidden_targets_are_rejected() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let first: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(first["method"], "Target.createTarget");
            assert_eq!(first["params"]["hidden"], true);
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    json!({"id": first["id"], "error": {"code": -32602, "message": "Hidden target can be created only when remote debugging is enabled"}})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            let second: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(second["method"], "Target.createTarget");
            assert!(second["params"].get("hidden").is_none());
            assert_eq!(second["params"]["background"], true);
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    json!({"id": second["id"], "result": {"targetId": "bg-ext-target"}})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
        });
        let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let (mut socket, _) = tokio_tungstenite::client_async(
            format!("ws://127.0.0.1:{port}/devtools/browser"),
            stream,
        )
        .await
        .unwrap();
        let target_id = create_extensions_target(&mut socket, 10).await.unwrap();
        assert_eq!(target_id, "bg-ext-target");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn enable_persistent_extension_waits_for_management_api_then_loads_unpacked() {
        let root = std::env::temp_dir().join(format!("swm-persist-cdp-{}", crate::random_token()));
        let extension = root.join("extension");
        std::fs::create_dir_all(&extension).unwrap();
        std::fs::write(
            extension.join("manifest.json"),
            r#"{"name":"Share My Window","version":"0.4.6","description":"managed","host_permissions":["http://127.0.0.1/*"]}"#,
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let responses = [
                ("Target.createTarget", json!({"targetId":"ext-page"})),
                ("Target.attachToTarget", json!({"sessionId":"ext-session"})),
                (
                    "Runtime.evaluate",
                    json!({"result":{"value":{"ready":false}}}),
                ),
                (
                    "Runtime.evaluate",
                    json!({"result":{"value":{"ready":true,"found":false}}}),
                ),
                ("Extensions.loadUnpacked", json!({"id":"loaded-ext"})),
                (
                    "Extensions.getExtensions",
                    json!({"extensions":[{"id":"loaded-ext","enabled":true}]}),
                ),
                ("Target.closeTarget", json!({"success":true})),
            ];
            for (expected_method, result) in responses {
                let req: Value =
                    serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                        .unwrap();
                assert_eq!(req["method"], expected_method);
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        json!({"id": req["id"], "result": result})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            }
        });
        tokio::time::timeout(
            Duration::from_secs(5),
            enable_persistent_extension_at(port, "/devtools/browser/test", extension),
        )
        .await
        .unwrap()
        .unwrap();
        server.await.unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_recognized_existing_programs_are_candidates() {
        let root = std::env::temp_dir().join(format!("swm-discovery-{}", crate::random_token()));
        std::fs::create_dir(&root).unwrap();
        for name in ["chrome.exe", "msedge.exe", "firefox.exe", "random.exe"] {
            std::fs::write(root.join(name), []).unwrap();
        }
        assert!(candidate(root.join("missing.exe")).is_none());
        assert!(candidate(root.join("random.exe")).is_none());
        let chrome = candidate(root.join("chrome.exe")).unwrap();
        assert!(chrome.supported);
        assert_eq!(chrome.id, candidate(root.join("chrome.exe")).unwrap().id);
        assert!(!candidate(root.join("firefox.exe")).unwrap().supported);
        std::fs::remove_dir_all(root).unwrap();
    }
}
