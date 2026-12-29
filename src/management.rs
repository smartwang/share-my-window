use super::*;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, io, path::PathBuf, process::Command as ProcessCommand};

const ONLINE_SECONDS: u64 = 45;
const MAX_COMMANDS_PER_POLL: usize = 16;
const START_TIMEOUT_SECONDS: u64 = 90;
const HISTORY_RETENTION_SECONDS: u64 = 30 * 24 * 60 * 60;
const MAX_ASSIGNMENT_HISTORY: usize = 512;
const MAX_COMMAND_HISTORY: usize = 1024;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct AntAutomationRunSummary {
    #[serde(default)]
    run_id: String,
    script_id: String,
    #[serde(default)]
    script_name: String,
    status: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    finished_at: u64,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct AntAutomationBinding {
    script_id: String,
    #[serde(default)]
    script_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    params: Option<Value>,
    #[serde(default)]
    timeout_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_run: Option<AntAutomationRunSummary>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    id: String,
    name: String,
    token: String,
    #[serde(default)]
    last_seen: u64,
    #[serde(default)]
    launch_path: Option<String>,
    #[serde(default)]
    launch_args: Vec<String>,
    #[serde(default)]
    last_launch_at: u64,
    #[serde(default)]
    local_managed: bool,
    #[serde(default)]
    ant_profile: Option<crate::ant_browser::Profile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ant_automation: Option<AntAutomationBinding>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Resource {
    id: String,
    name: String,
    host_id: String,
    url: String,
    capacity: usize,
    #[serde(default = "default_enabled")]
    enabled: bool,
    #[serde(default)]
    allowed_user_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ant_automation: Option<AntAutomationBinding>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccessLink {
    resource_id: String,
    user_id: String,
    token: String,
    #[serde(default)]
    created_at: u64,
}

fn default_enabled() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assignment {
    id: String,
    user_id: String,
    resource_id: String,
    host_id: String,
    status: String,
    room_id: Option<String>,
    error: Option<String>,
    #[serde(default)]
    created_at: u64,
    #[serde(default)]
    updated_at: u64,
}

impl Assignment {
    fn occupied(&self) -> bool {
        matches!(
            self.status.as_str(),
            "queued" | "starting" | "ready" | "attention" | "releasing" | "orphaned"
        )
    }

    fn terminal(&self) -> bool {
        matches!(self.status.as_str(), "released" | "failed")
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    assignment_id: String,
    host_id: String,
    url: Option<String>,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    attention: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    created_at: u64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Data {
    #[serde(default)]
    ant_browser: crate::ant_browser::Settings,
    #[serde(default)]
    hosts: Vec<Identity>,
    #[serde(default)]
    users: Vec<Identity>,
    #[serde(default)]
    resources: Vec<Resource>,
    #[serde(default)]
    assignments: Vec<Assignment>,
    #[serde(default)]
    commands: Vec<Command>,
    #[serde(default)]
    access_links: Vec<AccessLink>,
}

fn assignment_timestamp(assignment: &Assignment) -> u64 {
    assignment.created_at.max(assignment.updated_at)
}

fn command_timestamp(command: &Command) -> u64 {
    command.created_at
}

// Keep active state and a bounded amount of recent history. This runs before
// durable commits so long-running hosts cannot grow management.json forever.
fn prune_history(data: &mut Data) {
    let cutoff = now().saturating_sub(HISTORY_RETENTION_SECONDS);
    data.assignments
        .retain(|assignment| !assignment.terminal() || assignment_timestamp(assignment) >= cutoff);

    if data.assignments.len() > MAX_ASSIGNMENT_HISTORY {
        let remove_count = data.assignments.len() - MAX_ASSIGNMENT_HISTORY;
        let mut candidates: Vec<_> = data
            .assignments
            .iter()
            .filter(|assignment| assignment.terminal())
            .map(|assignment| (assignment.id.clone(), assignment_timestamp(assignment)))
            .collect();
        candidates.sort_by_key(|(_, timestamp)| *timestamp);
        let remove_ids: HashSet<_> = candidates
            .into_iter()
            .take(remove_count)
            .map(|(id, _)| id)
            .collect();
        data.assignments
            .retain(|assignment| !remove_ids.contains(&assignment.id));
    }

    let assignment_ids: HashSet<_> = data
        .assignments
        .iter()
        .map(|assignment| assignment.id.clone())
        .collect();
    let active_assignment_ids: HashSet<_> = data
        .assignments
        .iter()
        .filter(|assignment| !assignment.terminal())
        .map(|assignment| assignment.id.clone())
        .collect();
    data.commands.retain(|command| {
        !command.done
            || (assignment_ids.contains(&command.assignment_id)
                && (active_assignment_ids.contains(&command.assignment_id)
                    || command_timestamp(command) >= cutoff))
    });

    if data.commands.len() > MAX_COMMAND_HISTORY {
        let remove_count = data.commands.len() - MAX_COMMAND_HISTORY;
        let mut candidates: Vec<_> = data
            .commands
            .iter()
            .filter(|command| {
                command.done && !active_assignment_ids.contains(&command.assignment_id)
            })
            .map(|command| (command.id.clone(), command_timestamp(command)))
            .collect();
        candidates.sort_by_key(|(_, timestamp)| *timestamp);
        let remove_ids: HashSet<_> = candidates
            .into_iter()
            .take(remove_count)
            .map(|(id, _)| id)
            .collect();
        data.commands
            .retain(|command| !remove_ids.contains(&command.id));
    }
}

#[derive(Default)]
pub struct Management {
    data: Data,
    path: Option<PathBuf>,
}

impl Management {
    pub fn open(path: PathBuf) -> io::Result<Self> {
        let mut data: Data = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Data::default(),
            Err(error) => return Err(error),
        };

        // A server restart invalidates in-memory rooms. Keep grants and ask
        // every host to clean up work that may still exist in its browser.
        for host in &mut data.hosts {
            host.last_seen = 0;
            host.last_launch_at = 0;
        }
        let timestamp = now();
        let mut releases = Vec::new();
        for assignment in &mut data.assignments {
            if assignment.occupied()
                || matches!(
                    assignment.status.as_str(),
                    "pending" | "active" | "needs_attention"
                )
            {
                assignment.status = "failed".into();
                assignment.room_id = None;
                assignment.error = Some("服务已重启，可使用原访问地址重新打开".into());
                assignment.updated_at = timestamp;
                releases.push(assignment.clone());
            }
        }
        for command in &mut data.commands {
            command.done = true;
        }
        for assignment in releases {
            queue_command(&mut data, &assignment, "release", None);
        }
        let valid_resources: std::collections::HashSet<_> = data
            .resources
            .iter()
            .map(|resource| resource.id.as_str())
            .collect();
        let valid_users: std::collections::HashSet<_> =
            data.users.iter().map(|user| user.id.as_str()).collect();
        data.access_links.retain(|link| {
            valid_resources.contains(link.resource_id.as_str())
                && valid_users.contains(link.user_id.as_str())
                && data.resources.iter().any(|resource| {
                    resource.id == link.resource_id
                        && resource
                            .allowed_user_ids
                            .iter()
                            .any(|id| id == &link.user_id)
                })
        });
        for resource in &data.resources {
            for user_id in &resource.allowed_user_ids {
                if !data
                    .access_links
                    .iter()
                    .any(|link| link.resource_id == resource.id && link.user_id == *user_id)
                {
                    data.access_links.push(AccessLink {
                        resource_id: resource.id.clone(),
                        user_id: user_id.clone(),
                        token: random_token(),
                        created_at: timestamp,
                    });
                }
            }
        }

        prune_history(&mut data);

        let store = Self {
            data,
            path: Some(path),
        };
        store.persist(&store.data)?;
        Ok(store)
    }

    pub fn active_session_count(&self) -> usize {
        self.data
            .assignments
            .iter()
            .filter(|assignment| assignment.occupied())
            .count()
    }

    fn persist(&self, data: &Data) -> io::Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent().filter(|path| !path.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(data).map_err(io::Error::other)?;
        let temporary = path.with_extension(format!("{}.tmp", random_token()));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        use std::io::Write;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        Ok(())
    }

    #[allow(clippy::result_large_err)]
    fn commit(&mut self, mut data: Data) -> Result<(), Response> {
        prune_history(&mut data);
        self.persist(&data).map_err(|error| {
            problem(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("管理数据保存失败：{error}"),
            )
        })?;
        self.data = data;
        Ok(())
    }

    pub(super) fn host_id(&self, token: &str) -> Option<String> {
        self.data
            .hosts
            .iter()
            .find(|host| matches_secret(token, &host.token))
            .map(|host| host.id.clone())
    }

    pub(super) fn request_host_id(&self, config: &Config, headers: &HeaderMap) -> Option<String> {
        if config.dev_no_auth {
            let id = headers.get("x-swm-host-id")?.to_str().ok()?;
            self.data
                .hosts
                .iter()
                .find(|host| host.id == id)
                .map(|host| host.id.clone())
        } else {
            self.host_id(bearer(headers))
        }
    }
}

fn problem(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error": message}))).into_response()
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 100 && !name.chars().any(char::is_control)
}

fn valid_launch_path(path: &str) -> bool {
    !path.trim().is_empty() && path.len() <= 2048 && !path.chars().any(char::is_control)
}

fn valid_launch_args(args: &[String]) -> bool {
    args.len() <= 32
        && args
            .iter()
            .all(|arg| arg.len() <= 2048 && !arg.chars().any(char::is_control))
}

fn default_browser_path() -> Option<String> {
    #[cfg(windows)]
    {
        let candidates = [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ];
        candidates
            .iter()
            .find(|path| PathBuf::from(path).is_file())
            .map(|path| (*path).to_string())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn launch_configured(host: &Identity) -> bool {
    host.ant_profile.is_some() || host.launch_path.as_deref().is_some_and(valid_launch_path)
}

fn prepare_extension(config: &Config, host: &Identity) -> Result<PathBuf, String> {
    let root = std::path::absolute(config.browser_data_dir.join(&host.id))
        .map_err(|error| error.to_string())?;
    let extension = root.join("extension");
    fs::create_dir_all(&extension).map_err(|error| error.to_string())?;
    // These files are bundled with the server, so the browser always loads
    // the matching capture implementation without a manual extension update.
    macro_rules! install {
        ($($name:literal),+ $(,)?) => { $(fs::write(extension.join($name), include_bytes!(concat!("../extension/", $name))).map_err(|error| error.to_string())?;)+ };
    }
    install!(
        "worker.js",
        "managed-host.js",
        "managed-tabs.js",
        "core.js",
        "page-control.js",
        "offscreen.js",
        "offscreen.html",
        "capture.js",
        "host-clipboard.js",
        "clipboard-transfer.js",
        "popup.js",
        "popup.html",
        "popup.css"
    );
    let mut manifest: Value = serde_json::from_str(include_str!("../extension/manifest.json"))
        .map_err(|error| error.to_string())?;
    let origin = url::Url::parse(&config.public_origin).map_err(|error| error.to_string())?;
    manifest["host_permissions"] = json!([format!(
        "{}://{}/*",
        origin.scheme(),
        origin.host_str().unwrap_or_default()
    )]);
    manifest["description"] = json!(format!(
        "Share existing tabs independently (host {})",
        &host.id[..8]
    ));
    manifest["optional_host_permissions"] = json!([]);
    fs::write(
        extension.join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .map_err(|error| error.to_string())?;
    let binding = json!({"server": config.public_origin, "hostId": host.id, "hostToken": host.token, "noAuth": config.dev_no_auth});
    fs::write(
        extension.join("managed-config.json"),
        serde_json::to_vec(&binding).unwrap(),
    )
    .map_err(|error| error.to_string())?;
    Ok(root)
}

fn launch_browser(config: &Config, host: &Identity) -> Result<std::process::Child, String> {
    let path = host
        .launch_path
        .as_deref()
        .filter(|path| valid_launch_path(path))
        .ok_or("浏览器没有配置启动路径")?;
    let mut args = host.launch_args.clone();
    if host.local_managed {
        if args.iter().any(|arg| {
            !arg.starts_with("--")
                || [
                    "--user-data-dir",
                    "--profile-directory",
                    "--load-extension",
                    "--disable-extensions",
                    "--remote-debugging-address",
                    "--remote-debugging-pipe",
                ]
                .iter()
                .any(|prefix| arg.starts_with(prefix))
        }) {
            return Err("本机托管使用专用浏览器目录，请移除覆盖目录或扩展的参数".into());
        }
        let root = prepare_extension(config, host)?;
        let extension = root.join("extension");
        // The extension reuses this owned startup tab for the assigned website.
        args.retain(|arg| !arg.starts_with("--remote-debugging-port"));
        args.extend([
            format!("--user-data-dir={}", root.join("profile").display()),
            format!("--load-extension={}", extension.display()),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--disable-sync".into(),
            "--disable-background-networking".into(),
            "--disable-background-mode".into(),
            "--disable-background-timer-throttling".into(),
            "--disable-renderer-backgrounding".into(),
            "--disable-backgrounding-occluded-windows".into(),
            format!("{}/managed-start#{}", config.public_origin, host.id),
            "--remote-debugging-port=0".into(),
            "--enable-unsafe-extension-debugging".into(),
        ]);
    }
    let mut command = ProcessCommand::new(path);
    command
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
        .spawn()
        .map_err(|error| format!("启动浏览器失败：{error}"))
}

fn wake_host(state: &AppState, data: &mut Data, host_id: &str, force: bool) -> Result<(), String> {
    if data
        .hosts
        .iter()
        .any(|host| host.id == host_id && host.ant_profile.is_some())
    {
        return wake_ant_host(state, data, host_id);
    }
    let host = data
        .hosts
        .iter_mut()
        .find(|host| host.id == host_id)
        .ok_or("资源浏览器不存在")?;
    let mut children = state
        .browser_children
        .lock()
        .map_err(|_| "浏览器状态不可用")?;
    if host.local_managed {
        if let Some(child) = children.get_mut(&host.id) {
            let running = child.try_wait().map_err(|e| e.to_string())?.is_none();
            if host.last_seen > 0 && now().saturating_sub(host.last_seen) < 6 {
                return Ok(());
            }
            if running && !should_launch(host) {
                return Ok(());
            }
            // Edge can keep its process alive after the last window closes,
            // while shutting down the profile and its extension worker.
            if !running {
                children.remove(&host.id);
            }
        }
    }
    if host_online(host) && !(force && host.local_managed) {
        return Ok(());
    }
    if !launch_configured(host) {
        return Err("浏览器离线，且没有可用的启动配置".into());
    }
    if should_launch(host) {
        let mut child = launch_browser(&state.config, host)?;
        if host.local_managed {
            {
                let root = std::path::absolute(state.config.browser_data_dir.join(&host.id))
                    .map_err(|error| error.to_string())?;
                let state = state.clone();
                let host_id = host.id.clone();
                let pid = child.id();
                tokio::spawn(async move {
                    if let Err(error) = crate::browsers::install_extension(root).await {
                        eprintln!("Managed browser initialization failed (pid {pid}): {error}");
                        let current = state.browser_children.lock().is_ok_and(|children| {
                            children
                                .get(&host_id)
                                .is_some_and(|child| child.id() == pid)
                        });
                        if !current {
                            return;
                        }
                        let mut store = state.management.lock().await;
                        let mut data = store.data.clone();
                        let failed: Vec<_> = data
                            .assignments
                            .iter()
                            .enumerate()
                            .filter(|(_, a)| {
                                a.host_id == host_id
                                    && matches!(a.status.as_str(), "queued" | "starting")
                            })
                            .map(|(index, _)| index)
                            .collect();
                        for index in failed {
                            retire_assignment(
                                &state,
                                &mut data,
                                index,
                                &format!("浏览器扩展初始化失败：{error}"),
                            )
                            .await;
                        }
                        let _ = store.commit(data);
                    }
                });
            }
            if let Some(mut previous) = children.insert(host.id.clone(), child) {
                std::thread::spawn(move || {
                    let _ = previous.wait();
                });
            }
        } else {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        host.last_launch_at = now();
    }
    Ok(())
}

fn wake_ant_host(state: &AppState, data: &mut Data, host_id: &str) -> Result<(), String> {
    let host = data
        .hosts
        .iter()
        .find(|host| host.id == host_id)
        .cloned()
        .ok_or("Ant 环境未接入")?;
    let extension_ready = state
        .ant_extension_ready
        .lock()
        .map_err(|_| "AntBrowser 扩展状态不可用")?
        .contains_key(host_id);
    if extension_ready && host.last_seen > 0 && now().saturating_sub(host.last_seen) < 6 {
        return Ok(());
    }
    {
        let tasks = state
            .ant_tasks
            .lock()
            .map_err(|_| "AntBrowser 启动状态不可用")?;
        if tasks.contains_key(host_id) {
            return Ok(());
        }
    }
    // Refresh the embedded extension before checking the heartbeat. A running
    // browser may still be using an older copy after the server was upgraded.
    let root = prepare_extension(&state.config, &host)?;
    let profile_id = host
        .ant_profile
        .as_ref()
        .ok_or("Ant 环境未接入")?
        .profile_id
        .clone();
    let settings = data.ant_browser.clone();
    let api = crate::ant_browser::Api::new(&settings)?;
    let generation = random_token();
    let mut tasks = state
        .ant_tasks
        .lock()
        .map_err(|_| "AntBrowser 启动状态不可用")?;
    if tasks.contains_key(host_id) {
        return Ok(());
    }
    tasks.insert(host_id.into(), generation.clone());
    if let Some(host) = data.hosts.iter_mut().find(|host| host.id == host_id) {
        host.last_launch_at = now();
    }
    let host_id = host_id.to_string();
    let state = state.clone();
    tokio::spawn(async move {
        let startup = format!("{}/managed-start#{}", state.config.public_origin, host_id);
        let result = tokio::time::timeout(
            Duration::from_secs(75),
            api.initialize(&profile_id, root.join("extension"), &startup),
        )
        .await
        .unwrap_or_else(|_| Err("AntBrowser 准备超时，请检查环境运行状态后重试".into()));
        let mut store = state.management.lock().await;
        let current = state
            .ant_tasks
            .lock()
            .is_ok_and(|tasks| tasks.get(&host_id) == Some(&generation));
        if !current {
            return;
        }
        if let Err(error) = result {
            if let Ok(mut ready) = state.ant_extension_ready.lock() {
                ready.remove(&host_id);
            }
            let mut data = store.data.clone();
            let connected = data
                .hosts
                .iter()
                .find(|h| h.id == host_id)
                .is_some_and(|h| h.last_seen > 0 && now().saturating_sub(h.last_seen) < 6);
            if !connected {
                let failed: Vec<_> = data
                    .assignments
                    .iter()
                    .enumerate()
                    .filter(|(_, a)| {
                        a.host_id == host_id && matches!(a.status.as_str(), "queued" | "starting")
                    })
                    .map(|(i, _)| i)
                    .collect();
                for index in failed {
                    retire_assignment(&state, &mut data, index, &error).await;
                }
                let _ = store.commit(data);
            }
        } else if let Ok(mut ready) = state.ant_extension_ready.lock() {
            ready.insert(host_id.clone(), env!("CARGO_PKG_VERSION").into());
        }
        if let Ok(mut tasks) = state.ant_tasks.lock() {
            tasks.remove(&host_id);
        }
    });
    Ok(())
}

fn should_launch(host: &Identity) -> bool {
    host.last_launch_at == 0 || now().saturating_sub(host.last_launch_at) >= 15
}

fn host_online(host: &Identity) -> bool {
    host.last_seen > 0 && now().saturating_sub(host.last_seen) <= ONLINE_SECONDS
}

fn selected_user<'a>(
    state: &AppState,
    headers: &HeaderMap,
    data: &'a Data,
) -> Option<&'a Identity> {
    data.users.iter().find(|user| {
        if state.config.dev_no_auth {
            headers
                .get("x-swm-user-id")
                .and_then(|header| header.to_str().ok())
                == Some(user.id.as_str())
                || matches_secret(bearer(headers), &user.token)
        } else {
            matches_secret(bearer(headers), &user.token)
        }
    })
}

fn is_admin(state: &AppState, headers: &HeaderMap) -> bool {
    if state.config.dev_no_auth {
        !headers.contains_key("x-swm-user-id")
    } else {
        matches_secret(bearer(headers), &state.config.admin_token)
    }
}

fn identity_view(identity: &Identity, include_online: bool) -> Value {
    if include_online {
        json!({
            "id": identity.id,
            "name": identity.name,
            "token": identity.token,
            "online": host_online(identity),
            "lastSeen": identity.last_seen,
            "localManaged": identity.local_managed,
            "provider": if identity.ant_profile.is_some() { "ant" } else if identity.local_managed { "local" } else { "manual" },
            "antProfile": identity.ant_profile,
            "antAutomation": identity.ant_automation,
            "launchPath": identity.launch_path,
            "launchArgs": identity.launch_args,
            "launchConfigured": launch_configured(identity),
            "lastLaunchAt": identity.last_launch_at,
        })
    } else {
        json!({
            "id": identity.id,
            "name": identity.name,
            "token": identity.token,
        })
    }
}

fn queue_command(data: &mut Data, assignment: &Assignment, kind: &str, url: Option<String>) {
    if data.commands.iter().any(|command| {
        command.assignment_id == assignment.id && command.kind == kind && !command.done
    }) {
        return;
    }
    data.commands.push(Command {
        id: random_token(),
        kind: kind.into(),
        assignment_id: assignment.id.clone(),
        host_id: assignment.host_id.clone(),
        url,
        done: false,
        attention: false,
        error: None,
        created_at: now(),
    });
}

fn resource_available(data: &Data, resource: &Resource) -> bool {
    data.hosts
        .iter()
        .find(|host| host.id == resource.host_id)
        .is_some_and(|host| host_online(host) || launch_configured(host))
        && resource.enabled
        && resource_capacity_available(data, resource)
}

fn resource_capacity_available(data: &Data, resource: &Resource) -> bool {
    data.assignments
        .iter()
        .filter(|assignment| assignment.resource_id == resource.id && assignment.occupied())
        .count()
        < resource.capacity
}

fn release_pending(data: &Data, assignment_id: &str) -> bool {
    data.commands.iter().any(|command| {
        command.assignment_id == assignment_id && command.kind == "release" && !command.done
    })
}

fn pending_cleanup<'a>(data: &'a Data, user_id: &str, resource_id: &str) -> Option<&'a Assignment> {
    data.assignments.iter().find(|assignment| {
        assignment.user_id == user_id
            && assignment.resource_id == resource_id
            && matches!(assignment.status.as_str(), "failed" | "releasing")
            && release_pending(data, &assignment.id)
    })
}

fn expire_stale_cleanup(data: &mut Data, user_id: &str, resource: &Resource) -> Vec<String> {
    let timestamp = now();
    let stale_ids: Vec<String> = data
        .assignments
        .iter()
        .filter(|assignment| {
            assignment.user_id == user_id
                && assignment.resource_id == resource.id
                && matches!(assignment.status.as_str(), "failed" | "releasing")
                && data.commands.iter().any(|command| {
                    command.assignment_id == assignment.id
                        && command.kind == "release"
                        && !command.done
                        && timestamp.saturating_sub(command.created_at) >= START_TIMEOUT_SECONDS
                })
        })
        .map(|assignment| assignment.id.clone())
        .collect();
    if stale_ids.is_empty() {
        return Vec::new();
    }
    let stale_rooms: Vec<String> = data
        .assignments
        .iter()
        .filter(|assignment| stale_ids.iter().any(|id| id == &assignment.id))
        .filter_map(|assignment| assignment.room_id.clone())
        .collect();
    for command in &mut data.commands {
        if stale_ids.iter().any(|id| id == &command.assignment_id) && command.kind == "release" {
            command.done = true;
        }
    }
    for assignment in &mut data.assignments {
        if stale_ids.iter().any(|id| id == &assignment.id) {
            assignment.status = "failed".into();
            assignment.room_id = None;
            assignment.error = Some("托管窗口关闭超时，请检查浏览器后重试".into());
            assignment.updated_at = timestamp;
        }
    }
    stale_rooms
}

fn access_link<'a>(data: &'a Data, resource_id: &str, user_id: &str) -> Option<&'a AccessLink> {
    data.access_links
        .iter()
        .find(|link| link.resource_id == resource_id && link.user_id == user_id)
}

fn ensure_access_link(data: &mut Data, resource_id: &str, user_id: &str) -> String {
    if let Some(link) = access_link(data, resource_id, user_id) {
        return link.token.clone();
    }
    let link = AccessLink {
        resource_id: resource_id.into(),
        user_id: user_id.into(),
        token: random_token(),
        created_at: now(),
    };
    let token = link.token.clone();
    data.access_links.push(link);
    token
}

fn access_url(config: &Config, token: &str) -> String {
    format!("{}/access/{token}", config.public_origin)
}

fn assignment_view(config: &Config, data: &Data, assignment: &Assignment) -> Value {
    let mut view = serde_json::to_value(assignment).unwrap_or_default();
    view["accessUrl"] = access_link(data, &assignment.resource_id, &assignment.user_id)
        .map(|link| json!(access_url(config, &link.token)))
        .unwrap_or(Value::Null);
    view
}

fn resource_view(
    config: &Config,
    data: &Data,
    resource: &Resource,
    user_id: Option<&str>,
) -> Value {
    let mut view = serde_json::to_value(resource).unwrap_or_default();
    view["accessLinks"] = json!(
        data.access_links
            .iter()
            .filter(|link| {
                link.resource_id == resource.id
                    && user_id.is_none_or(|id| link.user_id == id)
                    && resource
                        .allowed_user_ids
                        .iter()
                        .any(|id| id == &link.user_id)
            })
            .map(|link| {
                json!({
                    "userId": link.user_id,
                    "url": access_url(config, &link.token),
                })
            })
            .collect::<Vec<_>>()
    );
    if let Some(user_id) = user_id {
        if let Some(object) = view.as_object_mut() {
            object.remove("antAutomation");
        }
        view["accessUrl"] = access_link(data, &resource.id, user_id)
            .map(|link| json!(access_url(config, &link.token)))
            .unwrap_or(Value::Null);
    }
    view
}

fn owns_assignment(
    state: &AppState,
    headers: &HeaderMap,
    data: &Data,
    assignment: &Assignment,
) -> bool {
    is_admin(state, headers)
        || selected_user(state, headers, data).is_some_and(|user| user.id == assignment.user_id)
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/managed-start",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../web/managed-start.html"),
                )
            }),
        )
        .route("/api/manage/config", get(mode_config).options(preflight))
        .route(
            "/api/manage/local-auth",
            post(local_auth).options(preflight),
        )
        .route("/api/manage/register", post(register).options(preflight))
        .route("/api/manage/state", get(state_view).options(preflight))
        .route("/api/manage/me", get(me).options(preflight))
        .route("/api/manage/users", post(create_user).options(preflight))
        .route(
            "/api/manage/users/cleanup",
            post(cleanup_users).options(preflight),
        )
        .route(
            "/api/manage/users/{id}",
            patch(update_user).delete(delete_user).options(preflight),
        )
        .route("/api/manage/hosts", post(create_host).options(preflight))
        .route(
            "/api/manage/hosts/cleanup",
            post(cleanup_hosts).options(preflight),
        )
        .route(
            "/api/manage/ant/settings",
            get(ant_settings)
                .patch(update_ant_settings)
                .options(preflight),
        )
        .route(
            "/api/manage/ant/options",
            get(ant_options).options(preflight),
        )
        .route(
            "/api/manage/ant/automation/scripts",
            get(ant_automation_scripts).options(preflight),
        )
        .route(
            "/api/manage/ant/automation/runs",
            get(ant_automation_runs).options(preflight),
        )
        .route(
            "/api/manage/ant/profiles",
            get(ant_profiles)
                .post(create_ant_profile)
                .options(preflight),
        )
        .route(
            "/api/manage/ant/profiles/{profile_id}",
            delete(delete_ant_profile).options(preflight),
        )
        .route(
            "/api/manage/browsers/ant",
            post(register_ant).options(preflight),
        )
        .route(
            "/api/manage/browsers/discover",
            get(discover_browsers).options(preflight),
        )
        .route(
            "/api/manage/browsers",
            post(register_browser).options(preflight),
        )
        .route(
            "/api/manage/browsers/{id}/sites",
            post(create_site).options(preflight),
        )
        .route(
            "/api/manage/hosts/{id}",
            patch(update_host).delete(delete_host).options(preflight),
        )
        .route(
            "/api/manage/hosts/{id}/automation/run",
            post(run_host_automation).options(preflight),
        )
        .route(
            "/api/manage/resources",
            post(create_resource).options(preflight),
        )
        .route(
            "/api/manage/resources/cleanup",
            post(cleanup_resources).options(preflight),
        )
        .route(
            "/api/manage/resources/{id}",
            patch(update_resource)
                .delete(delete_resource)
                .options(preflight),
        )
        .route(
            "/api/manage/resources/{id}/automation/run",
            post(run_resource_automation).options(preflight),
        )
        .route("/api/manage/assignments", post(assign).options(preflight))
        .route(
            "/api/manage/assignments/release-all",
            post(release_all_assignments).options(preflight),
        )
        .route(
            "/api/manage/assignments/prune",
            post(prune_assignment_history).options(preflight),
        )
        .route(
            "/api/manage/assignments/{id}",
            delete(delete_assignment).options(preflight),
        )
        .route("/api/manage/grants", post(grant).options(preflight))
        .route(
            "/api/manage/grants/batch",
            post(batch_grant).options(preflight),
        )
        .route(
            "/api/manage/grants/cleanup",
            post(cleanup_grants).options(preflight),
        )
        .route(
            "/api/manage/grants/{site}/{user}",
            delete(revoke_grant).options(preflight),
        )
        .route(
            "/api/access/{token}/open",
            post(open_access).options(preflight),
        )
        .route(
            "/api/manage/assignments/{id}/release",
            post(release).options(preflight),
        )
        .route(
            "/api/manage/assignments/{id}/focus",
            post(focus).options(preflight),
        )
        .route(
            "/api/manage/assignments/{id}/reopen",
            post(reopen).options(preflight),
        )
        .route(
            "/api/manage/assignments/{id}/connect",
            get(connect).options(preflight),
        )
        .route(
            "/api/manage/hosts/poll",
            get(poll_get).post(poll_post).options(preflight),
        )
        .route("/api/manage/hosts/result", post(result).options(preflight))
        .route(
            "/manage",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../web/manage.html"),
                )
            }),
        )
        .route(
            "/manage.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/manage.js"),
                )
            }),
        )
        .route(
            "/manage.css",
            get(|| async { asset("text/css; charset=utf-8", include_str!("../web/manage.css")) }),
        )
}

async fn preflight() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn mode_config(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "noAuth": state.config.dev_no_auth,
        "heartbeatSeconds": ONLINE_SECONDS / 3,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    name: String,
    host_id: Option<String>,
}

#[derive(Deserialize)]
struct LocalAuth {
    code: String,
}

async fn local_auth(State(state): State<AppState>, Json(body): Json<LocalAuth>) -> Response {
    let mut code = state.local_auth_code.lock().await;
    if code.as_ref().is_some_and(|issued| {
        issued.expires_at > Instant::now() && crate::matches_secret(&body.code, &issued.value)
    }) {
        *code = None;
        return Json(json!({"token": state.config.admin_token})).into_response();
    }
    problem(
        StatusCode::UNAUTHORIZED,
        "本机管理会话已失效，请从系统托盘重新打开",
    )
}

async fn register(State(state): State<AppState>, Json(body): Json<Registration>) -> Response {
    if !state.config.dev_no_auth {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !valid_name(&body.name) {
        return problem(StatusCode::BAD_REQUEST, "主机名称无效");
    }
    let mut store = state.management.lock().await;
    if let Some(host) = store
        .data
        .hosts
        .iter()
        .find(|host| Some(&host.id) == body.host_id.as_ref())
    {
        return Json(json!({"id": host.id, "name": host.name})).into_response();
    }
    let host = Identity {
        id: random_token(),
        name: body.name.trim().into(),
        token: random_token(),
        last_seen: 0,
        launch_path: default_browser_path(),
        launch_args: Vec::new(),
        last_launch_at: 0,
        local_managed: false,
        ant_profile: None,
        ant_automation: None,
    };
    let mut data = store.data.clone();
    data.hosts.push(host.clone());
    if let Err(error) = store.commit(data) {
        return error;
    }
    (
        StatusCode::CREATED,
        Json(json!({"id": host.id, "name": host.name})),
    )
        .into_response()
}

async fn state_view(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let store = state.management.lock().await;
    let runtime_windows = state
        .managed_windows
        .lock()
        .ok()
        .map(|windows| windows.clone())
        .unwrap_or_default();
    let hosts: Vec<_> = store
        .data
        .hosts
        .iter()
        .map(|host| {
            let mut view = identity_view(host, true);
            let windows = runtime_windows
                .get(&host.id)
                .filter(|snapshot| snapshot.observed_at.saturating_add(ONLINE_SECONDS) >= now())
                .map(|snapshot| {
                    snapshot
                        .windows
                        .iter()
                        .map(|window| {
                            let assignment = window.assignment_id.as_ref().and_then(|id| {
                                store.data.assignments.iter().find(|item| &item.id == id)
                            });
                            let user = assignment.and_then(|item| {
                                store.data.users.iter().find(|user| user.id == item.user_id)
                            });
                            let resource = assignment.and_then(|item| {
                                store
                                    .data
                                    .resources
                                    .iter()
                                    .find(|resource| resource.id == item.resource_id)
                            });
                            json!({
                                "windowId": window.window_id,
                                "tabId": window.tab_id,
                                "assignmentId": window.assignment_id,
                                "title": window.title,
                                "url": window.url,
                                "state": window.state,
                                "tabCount": window.tab_count,
                                "userId": assignment.map(|item| item.user_id.clone()),
                                "userName": user.map(|item| item.name.clone()),
                                "resourceId": assignment.map(|item| item.resource_id.clone()),
                                "resourceName": resource.map(|item| item.name.clone()),
                                "assignmentStatus": assignment.map(|item| item.status.clone()),
                                "updatedAt": assignment.map(|item| item.updated_at),
                                "observedAt": snapshot.observed_at,
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            view["windows"] = json!(windows);
            view
        })
        .collect();
    let users: Vec<_> = store
        .data
        .users
        .iter()
        .map(|user| {
            let mut view = identity_view(user, false);
            view["manageUrl"] = json!(format!(
                "{}/manage#user={}",
                state.config.public_origin, user.token
            ));
            view
        })
        .collect();
    let resources: Vec<_> = store
        .data
        .resources
        .iter()
        .map(|resource| {
            let mut view = resource_view(&state.config, &store.data, resource, None);
            view["available"] = json!(resource_available(&store.data, resource));
            view["assignedUserCount"] = json!(resource.allowed_user_ids.len());
            view
        })
        .collect();
    let active = store
        .data
        .assignments
        .iter()
        .filter(|assignment| assignment.occupied())
        .count();
    Json(json!({
        "hosts": hosts,
        "users": users,
        "resources": resources,
        "assignments": store.data.assignments,
        "summary": {
            "hosts": store.data.hosts.len(),
            "onlineHosts": store.data.hosts.iter().filter(|host| host_online(host)).count(),
            "resources": store.data.resources.len(),
            "activeAssignments": active,
        },
    }))
    .into_response()
}

async fn me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = state.management.lock().await;
    let Some(user) = selected_user(&state, &headers, &store.data) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let resources: Vec<_> = store
        .data
        .resources
        .iter()
        .filter(|resource| resource.allowed_user_ids.iter().any(|id| id == &user.id))
        .map(|resource| {
            let mut view = resource_view(&state.config, &store.data, resource, Some(&user.id));
            let host = store
                .data
                .hosts
                .iter()
                .find(|host| host.id == resource.host_id);
            view["available"] = json!(resource_available(&store.data, resource));
            view["hostOnline"] = json!(host.is_some_and(host_online));
            view["hostLaunchConfigured"] = json!(host.is_some_and(launch_configured));
            view
        })
        .collect();
    let mut user_view = identity_view(user, false);
    user_view["manageUrl"] = json!(format!(
        "{}/manage#user={}",
        state.config.public_origin, user.token
    ));
    Json(json!({
        "user": user_view,
        "resources": resources,
        "assignments": store.data.assignments.iter().filter(|assignment| assignment.user_id == user.id).collect::<Vec<_>>(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct Name {
    name: String,
    #[serde(default, rename = "localManaged")]
    local_managed: bool,
}

async fn create_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Name>,
) -> Response {
    create_identity(state, headers, body, false).await
}

async fn update_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Name>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !valid_name(&body.name) {
        return problem(StatusCode::BAD_REQUEST, "用户名称无效");
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(index) = data.users.iter().position(|user| user.id == id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    data.users[index].name = body.name.trim().into();
    let user = data.users[index].clone();
    if let Err(error) = store.commit(data) {
        return error;
    }
    let mut view = identity_view(&user, false);
    view["manageUrl"] = json!(format!(
        "{}/manage#user={}",
        state.config.public_origin, user.token
    ));
    Json(view).into_response()
}

async fn create_host(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Name>,
) -> Response {
    create_identity(state, headers, body, true).await
}

async fn discover_browsers(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match tokio::task::spawn_blocking(crate::browsers::discover).await {
        Ok(browsers) => Json(json!({"browsers": browsers})).into_response(),
        Err(_) => problem(
            StatusCode::INTERNAL_SERVER_ERROR,
            "读取浏览器安装信息失败，请重新检测",
        ),
    }
}

async fn ant_settings(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let settings = state.management.lock().await.data.ant_browser.clone();
    let path = match settings.executable_path {
        Some(path) => Some(path),
        None => tokio::task::spawn_blocking(crate::ant_browser::discover_executable)
            .await
            .ok()
            .flatten(),
    };
    Json(json!({"port":settings.port,"apiKeyConfigured":!settings.api_key.is_empty(),"executablePath":path})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AntSettingsUpdate {
    port: u16,
    api_key: Option<String>,
    executable_path: Option<String>,
}

async fn update_ant_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AntSettingsUpdate>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if body.port == 0
        || body
            .api_key
            .as_ref()
            .is_some_and(|key| key.len() > 512 || key.chars().any(char::is_control))
        || body.executable_path.as_deref().is_some_and(|p| {
            !p.is_empty()
                && (!valid_launch_path(p) || !crate::ant_browser::valid_executable_path(p))
        })
    {
        return problem(
            StatusCode::BAD_REQUEST,
            "AntBrowser 端口、API 密钥或程序路径无效",
        );
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if data.ant_browser.port != body.port && data.hosts.iter().any(|h| h.ant_profile.is_some()) {
        return problem(
            StatusCode::CONFLICT,
            "已有 Ant 环境接入；请先移除这些接入，再切换 API 端口",
        );
    }
    data.ant_browser.port = body.port;
    if let Some(key) = body.api_key {
        data.ant_browser.api_key = key;
    }
    if let Some(path) = body.executable_path {
        data.ant_browser.executable_path = (!path.trim().is_empty()).then(|| path.trim().into());
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn ant_options(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let (settings, known_profiles) = {
        let store = state.management.lock().await;
        let known: Vec<_> = store
            .data
            .hosts
            .iter()
            .filter_map(|h| h.ant_profile.clone())
            .collect();
        (store.data.ant_browser.clone(), known)
    };
    let settings_copy = settings.clone();
    let mut catalog = tokio::task::spawn_blocking(move || {
        crate::ant_browser::read_catalog(&settings_copy, &known_profiles)
    })
    .await
    .unwrap_or_default();
    if !catalog.available
        && let Ok(api) = crate::ant_browser::Api::new(&settings)
        && let Ok(profiles) = api.profiles().await
        && !profiles.is_empty()
    {
        let settings_copy = settings.clone();
        catalog = tokio::task::spawn_blocking(move || {
            crate::ant_browser::read_catalog(&settings_copy, &profiles)
        })
        .await
        .unwrap_or_default();
    }
    Json(catalog).into_response()
}

fn sanitize_single_line(raw: &str) -> String {
    raw.chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>()
        .trim()
        .to_owned()
}

fn default_ant_register_name(profile_name: &str, hosts: &[Identity]) -> String {
    let base_prefix = "Ant · ";
    let mut base: String = format!("{base_prefix}{profile_name}")
        .chars()
        .take(90)
        .collect();
    base = base.trim().to_owned();
    if base.is_empty() {
        base = "Ant 实例".into();
    }
    if !hosts.iter().any(|h| h.name == base) {
        return base;
    }
    for index in 2usize..=1000 {
        let candidate = format!("{base} {index}");
        if !hosts.iter().any(|h| h.name == candidate) {
            return candidate;
        }
    }
    format!("Ant · {}", &random_token()[..8])
}

fn normalize_ant_terms(items: Vec<String>) -> Result<Vec<String>, &'static str> {
    let mut out = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > 64 || trimmed.chars().any(char::is_control) {
            return Err("标签或关键字格式无效（单项不超过 64 字符且不含控制字符）");
        }
        if !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    if out.len() > 32 {
        return Err("标签或关键字数量不能超过 32 项");
    }
    Ok(out)
}

fn normalize_ant_cli_args(items: Vec<String>, label: &str) -> Result<Vec<String>, String> {
    const FORBIDDEN_PREFIXES: &[&str] = &[
        "--user-data-dir",
        "--profile-directory",
        "--remote-debugging-port",
        "--remote-debugging-address",
        "--remote-debugging-pipe",
        "--load-extension",
        "--disable-extensions-except",
        "--disable-extensions",
        "--proxy-server",
    ];
    let mut out = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > 512
            || trimmed.chars().any(char::is_control)
            || !trimmed.starts_with("--")
        {
            return Err(format!("{label}必须以 -- 开头，且不包含控制字符"));
        }
        let lower = trimmed.to_ascii_lowercase();
        if FORBIDDEN_PREFIXES
            .iter()
            .any(|prefix| lower == *prefix || lower.starts_with(&format!("{prefix}=")))
        {
            return Err(format!("{label}不能覆盖托管或代理保留参数（{trimmed}）"));
        }
        out.push(trimmed.to_owned());
    }
    if out.len() > 32 {
        return Err(format!("{label}数量不能超过 32 项"));
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AntProfileCreateRequest {
    profile_name: String,
    #[serde(default = "default_enabled")]
    register: bool,
    #[serde(default)]
    register_name: Option<String>,
    #[serde(default)]
    proxy_id: String,
    #[serde(default)]
    proxy_config: String,
    #[serde(default)]
    group_id: String,
    #[serde(default)]
    core_id: String,
    #[serde(default)]
    restore_last_session: String,
    #[serde(default)]
    memory_limit_mb: u32,
    #[serde(default)]
    launch_code: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    keywords: Vec<String>,
    #[serde(default)]
    fingerprint_args: Vec<String>,
    #[serde(default)]
    launch_args: Vec<String>,
}

async fn create_ant_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AntProfileCreateRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let profile_name = sanitize_single_line(&body.profile_name);
    if !valid_name(&profile_name) {
        return problem(StatusCode::BAD_REQUEST, "请输入有效的 Ant 实例名称");
    }
    let explicit_register_name = body
        .register_name
        .as_deref()
        .map(sanitize_single_line)
        .filter(|value| !value.is_empty());
    if body.register
        && let Some(ref name) = explicit_register_name
        && !valid_name(name)
    {
        return problem(StatusCode::BAD_REQUEST, "控制台显示名称无效");
    }
    let proxy_id = body.proxy_id.trim().to_owned();
    let proxy_config = body.proxy_config.trim().to_owned();
    if proxy_id.len() > 128 || proxy_id.chars().any(char::is_control) {
        return problem(StatusCode::BAD_REQUEST, "Ant 代理池 ID 无效");
    }
    if proxy_config.len() > 2048 || proxy_config.chars().any(char::is_control) {
        return problem(StatusCode::BAD_REQUEST, "自定义代理地址无效");
    }
    if !proxy_id.is_empty() && !proxy_config.is_empty() {
        return problem(
            StatusCode::BAD_REQUEST,
            "请二选一：选择 Ant 代理池节点或填写自定义代理地址",
        );
    }
    let group_id = body.group_id.trim().to_owned();
    if group_id.len() > 128 || group_id.chars().any(char::is_control) {
        return problem(StatusCode::BAD_REQUEST, "实例分组 ID 无效");
    }
    let core_id = body.core_id.trim().to_owned();
    if core_id.len() > 128 || core_id.chars().any(char::is_control) {
        return problem(StatusCode::BAD_REQUEST, "浏览器内核 ID 无效");
    }
    let restore_last_session = body.restore_last_session.trim().to_ascii_lowercase();
    if !matches!(restore_last_session.as_str(), "" | "enabled" | "disabled") {
        return problem(StatusCode::BAD_REQUEST, "历史标签恢复选项无效");
    }
    if body.memory_limit_mb > 65_536 {
        return problem(StatusCode::BAD_REQUEST, "内存上限不能超过 65536 MB");
    }
    let launch_code = body.launch_code.trim().to_ascii_uppercase();
    if !launch_code.is_empty() && !crate::ant_browser::valid_launch_code(&launch_code) {
        return problem(
            StatusCode::BAD_REQUEST,
            "启动码需为 4–32 位字母、数字、下划线或连字符",
        );
    }
    let tags = match normalize_ant_terms(body.tags) {
        Ok(items) => items,
        Err(message) => return problem(StatusCode::BAD_REQUEST, message),
    };
    let keywords = match normalize_ant_terms(body.keywords) {
        Ok(items) => items,
        Err(message) => return problem(StatusCode::BAD_REQUEST, message),
    };
    let fingerprint_args = match normalize_ant_cli_args(body.fingerprint_args, "指纹参数") {
        Ok(items) => items,
        Err(message) => return problem(StatusCode::BAD_REQUEST, &message),
    };
    let launch_args = match normalize_ant_cli_args(body.launch_args, "启动参数") {
        Ok(items) => items,
        Err(message) => return problem(StatusCode::BAD_REQUEST, &message),
    };

    let (mut settings, original_port) = {
        let store = state.management.lock().await;
        if body.register
            && let Some(ref name) = explicit_register_name
            && store.data.hosts.iter().any(|h| h.name == *name)
        {
            return problem(StatusCode::CONFLICT, "该名称已注册，请使用不同名称");
        }
        (store.data.ant_browser.clone(), store.data.ant_browser.port)
    };

    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };
    let input = crate::ant_browser::ProfileCreateInput {
        profile_name: profile_name.clone(),
        core_id,
        restore_last_session,
        fingerprint_args,
        proxy_id,
        proxy_config,
        memory_limit_mb: body.memory_limit_mb,
        launch_args,
        tags,
        keywords,
        group_id,
        launch_code,
    };
    let created = match api.create_profile(&input).await {
        Ok(created) => created,
        Err(crate::ant_browser::CreateError::BadRequest(msg)) => {
            return problem(StatusCode::BAD_REQUEST, &msg);
        }
        Err(crate::ant_browser::CreateError::Conflict(msg)) => {
            return problem(StatusCode::CONFLICT, &msg);
        }
        Err(crate::ant_browser::CreateError::Upstream(msg)) => {
            return problem(StatusCode::BAD_GATEWAY, &msg);
        }
    };

    let profile_summary = json!({
        "profileId": created.profile.profile_id,
        "profileName": created.profile.profile_name,
        "running": created.profile.running,
    });

    if !body.register {
        return (
            StatusCode::CREATED,
            Json(json!({
                "created": true,
                "registered": false,
                "profile": profile_summary,
                "launchCode": created.launch_code,
                "host": Value::Null,
            })),
        )
            .into_response();
    }

    if settings.executable_path.is_none() {
        settings.executable_path =
            tokio::task::spawn_blocking(crate::ant_browser::discover_executable)
                .await
                .ok()
                .flatten();
    }

    let mut store = state.management.lock().await;
    if store.data.ant_browser.port != original_port {
        return (
            StatusCode::CREATED,
            Json(json!({
                "created": true,
                "registered": false,
                "profile": profile_summary,
                "launchCode": created.launch_code,
                "host": Value::Null,
                "warning": "Ant 实例已创建，但因连接端口发生变更未自动接入，请在环境列表中手动接入",
            })),
        )
            .into_response();
    }

    let mut data = store.data.clone();
    if data.hosts.iter().any(|h| {
        h.ant_profile
            .as_ref()
            .is_some_and(|p| p.profile_id == created.profile.profile_id)
    }) {
        return (
            StatusCode::CREATED,
            Json(json!({
                "created": true,
                "registered": false,
                "profile": profile_summary,
                "launchCode": created.launch_code,
                "host": Value::Null,
                "warning": "Ant 实例已创建，但该环境 ID 已存在接入记录",
            })),
        )
            .into_response();
    }
    let host_name = match explicit_register_name {
        Some(name) => {
            if data.hosts.iter().any(|h| h.name == name) {
                return (
                    StatusCode::CREATED,
                    Json(json!({
                        "created": true,
                        "registered": false,
                        "profile": profile_summary,
                        "launchCode": created.launch_code,
                        "host": Value::Null,
                        "warning": "Ant 实例已创建，但所选显示名称已被占用，请在环境列表中手动接入",
                    })),
                )
                    .into_response();
            }
            name
        }
        None => default_ant_register_name(&created.profile.profile_name, &data.hosts),
    };

    let host = Identity {
        id: random_token(),
        name: host_name,
        token: random_token(),
        last_seen: 0,
        launch_path: None,
        launch_args: Vec::new(),
        last_launch_at: 0,
        local_managed: false,
        ant_profile: Some(created.profile),
        ant_automation: None,
    };
    if data.ant_browser.executable_path.is_none() {
        data.ant_browser.executable_path = settings.executable_path;
    }
    data.hosts.push(host.clone());
    if let Err(error) = store.commit(data) {
        return error;
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "created": true,
            "registered": true,
            "profile": profile_summary,
            "launchCode": created.launch_code,
            "host": identity_view(&host, true),
        })),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DeleteAntProfileQuery {
    #[serde(default)]
    force: bool,
    #[serde(default)]
    stop_running: bool,
}

async fn delete_ant_profile(
    State(state): State<AppState>,
    Path(profile_id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<DeleteAntProfileQuery>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !crate::ant_browser::valid_profile_id(&profile_id) {
        return problem(StatusCode::BAD_REQUEST, "Ant 实例 ID 无效");
    }

    let settings = {
        let store = state.management.lock().await;
        let bound_ids: Vec<String> = store
            .data
            .hosts
            .iter()
            .filter(|h| {
                h.ant_profile
                    .as_ref()
                    .is_some_and(|p| p.profile_id == profile_id)
            })
            .map(|h| h.id.clone())
            .collect();
        if !bound_ids.is_empty()
            && !query.force
            && occupied_assignment(&store.data, |a| bound_ids.contains(&a.host_id))
        {
            return problem(
                StatusCode::CONFLICT,
                "该 Ant 实例仍有运行中的共享会话，请先关闭会话或确认强制删除",
            );
        }
        store.data.ant_browser.clone()
    };

    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };
    if let Err(error) = api.delete_profile(&profile_id, query.stop_running).await {
        return match error {
            crate::ant_browser::DeleteError::NotFound(msg) => problem(StatusCode::NOT_FOUND, &msg),
            crate::ant_browser::DeleteError::Conflict(msg) => problem(StatusCode::CONFLICT, &msg),
            crate::ant_browser::DeleteError::Upstream(msg) => {
                problem(StatusCode::BAD_GATEWAY, &msg)
            }
        };
    }

    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let removed_hosts: Vec<Identity> = data
        .hosts
        .iter()
        .filter(|h| {
            h.ant_profile
                .as_ref()
                .is_some_and(|p| p.profile_id == profile_id)
        })
        .cloned()
        .collect();
    if !removed_hosts.is_empty() {
        let remove_ids: HashSet<String> = removed_hosts.iter().map(|h| h.id.clone()).collect();
        let active_indices: Vec<_> = data
            .assignments
            .iter()
            .enumerate()
            .filter(|(_, a)| remove_ids.contains(&a.host_id) && a.occupied())
            .map(|(i, _)| i)
            .collect();
        for index in active_indices {
            retire_assignment(&state, &mut data, index, "Ant 实例已删除").await;
        }
        let resource_ids: HashSet<String> = data
            .resources
            .iter()
            .filter(|r| remove_ids.contains(&r.host_id))
            .map(|r| r.id.clone())
            .collect();
        data.hosts.retain(|h| !remove_ids.contains(&h.id));
        data.resources.retain(|r| !remove_ids.contains(&r.host_id));
        data.access_links
            .retain(|link| !resource_ids.contains(&link.resource_id));
        data.assignments
            .retain(|a| !remove_ids.contains(&a.host_id));
        data.commands.retain(|c| !remove_ids.contains(&c.host_id));
        if let Err(error) = store.commit(data) {
            return error;
        }
    }
    drop(store);

    for host in &removed_hosts {
        cleanup_host_runtime(&state, host, true);
    }

    Json(json!({
        "deleted": true,
        "profileId": profile_id,
        "unboundHosts": removed_hosts.len(),
    }))
    .into_response()
}

async fn ant_profiles(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let settings = state.management.lock().await.data.ant_browser.clone();
    let result = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api.profiles().await,
        Err(error) => Err(error),
    };
    match result {
        Ok(profiles) => {
            let store = state.management.lock().await;
            let profiles: Vec<_> = profiles.into_iter().map(|p| {
                let registered = store.data.hosts.iter().find(|h| h.ant_profile.as_ref().is_some_and(|a| a.profile_id == p.profile_id));
                json!({"profileId":p.profile_id,"profileName":p.profile_name,"running":p.running,
                    "registeredHostId":registered.map(|h| &h.id)})
            }).collect();
            Json(json!({"profiles":profiles})).into_response()
        }
        Err(error) => problem(StatusCode::BAD_GATEWAY, &error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AntRegistration {
    profile_id: String,
    name: String,
}

async fn register_ant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AntRegistration>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let name: String = body
        .name
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let name = name.trim();
    if !valid_name(name) || !crate::ant_browser::valid_profile_id(&body.profile_id) {
        return problem(StatusCode::BAD_REQUEST, "Ant 环境 ID 或注册名称无效");
    }
    let mut settings = state.management.lock().await.data.ant_browser.clone();
    let original = settings.clone();
    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };
    let profiles = match api.profiles().await {
        Ok(profiles) => profiles,
        Err(error) => return problem(StatusCode::BAD_GATEWAY, &error),
    };
    let Some(profile) = profiles
        .into_iter()
        .find(|p| p.profile_id == body.profile_id)
    else {
        return problem(StatusCode::NOT_FOUND, "Ant 环境已删除，请重新读取列表");
    };
    if settings.executable_path.is_none() {
        settings.executable_path =
            tokio::task::spawn_blocking(crate::ant_browser::discover_executable)
                .await
                .ok()
                .flatten();
    }
    let mut store = state.management.lock().await;
    if store.data.ant_browser != original {
        return problem(StatusCode::CONFLICT, "AntBrowser 连接设置已变更，请重试");
    }
    let mut data = store.data.clone();
    if data.hosts.iter().any(|h| {
        h.ant_profile
            .as_ref()
            .is_some_and(|p| p.profile_id == body.profile_id)
    }) {
        return problem(
            StatusCode::CONFLICT,
            "该 Ant 环境已接入，请在已注册列表中配置网址",
        );
    }
    if data.hosts.iter().any(|h| h.name == name) {
        return problem(StatusCode::CONFLICT, "该名称已注册，请使用不同名称");
    }
    let host = Identity {
        id: random_token(),
        name: name.into(),
        token: random_token(),
        last_seen: 0,
        launch_path: None,
        launch_args: Vec::new(),
        last_launch_at: 0,
        local_managed: false,
        ant_profile: Some(profile),
        ant_automation: None,
    };
    data.ant_browser = settings;
    data.hosts.push(host.clone());
    if let Err(error) = store.commit(data) {
        return error;
    }
    (StatusCode::CREATED, Json(identity_view(&host, true))).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserRegistration {
    candidate_id: String,
    name: String,
}

async fn register_browser(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BrowserRegistration>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !valid_name(&body.name) {
        return problem(StatusCode::BAD_REQUEST, "请输入有效的浏览器名称");
    }
    let candidates = match tokio::task::spawn_blocking(crate::browsers::discover).await {
        Ok(candidates) => candidates,
        Err(_) => return problem(StatusCode::INTERNAL_SERVER_ERROR, "浏览器检测失败"),
    };
    let Some(candidate) = candidates.into_iter().find(|c| c.id == body.candidate_id) else {
        return problem(
            StatusCode::NOT_FOUND,
            "浏览器已卸载或安装位置变化，请重新检测",
        );
    };
    if !candidate.supported {
        return problem(StatusCode::BAD_REQUEST, &candidate.note);
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if data.hosts.iter().any(|h| h.name == body.name.trim()) {
        return problem(StatusCode::CONFLICT, "该名称已注册，请使用不同名称");
    }
    let browser = Identity {
        id: random_token(),
        name: body.name.trim().into(),
        token: random_token(),
        last_seen: 0,
        launch_path: Some(candidate.path),
        launch_args: Vec::new(),
        last_launch_at: 0,
        local_managed: true,
        ant_profile: None,
        ant_automation: None,
    };
    data.hosts.push(browser.clone());
    if let Err(error) = store.commit(data) {
        return error;
    }
    (StatusCode::CREATED, Json(identity_view(&browser, true))).into_response()
}

#[derive(Deserialize)]
struct SiteRegistration {
    name: String,
    url: String,
    #[serde(default = "one")]
    capacity: usize,
}
fn one() -> usize {
    1
}

async fn create_site(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<SiteRegistration>,
) -> Response {
    create_resource(
        State(state),
        headers,
        Json(NewResource {
            name: body.name,
            host_id: id,
            url: body.url,
            capacity: body.capacity,
            allowed_user_ids: Vec::new(),
        }),
    )
    .await
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AntAutomationBindingInput {
    script_id: String,
    #[serde(default)]
    script_name: String,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    timeout_ms: u32,
}

fn validate_automation_params(params: Option<Value>) -> Result<Option<Value>, &'static str> {
    match params {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => {
            if map.is_empty() {
                return Ok(None);
            }
            let value = Value::Object(map);
            let encoded = serde_json::to_vec(&value).map_err(|_| "自动化脚本参数无效")?;
            if encoded.len() > 16 * 1024 {
                return Err("自动化脚本参数过大（不能超过 16 KB）");
            }
            Ok(Some(value))
        }
        Some(_) => Err("自动化脚本参数必须是 JSON 对象"),
    }
}

fn normalize_automation_binding(
    input: AntAutomationBindingInput,
    previous: Option<&AntAutomationBinding>,
) -> Result<AntAutomationBinding, &'static str> {
    let script_id = input.script_id.trim();
    if !crate::ant_browser::valid_script_id(script_id) {
        return Err("自动化脚本 ID 无效");
    }
    let script_name = sanitize_single_line(&input.script_name);
    if !script_name.is_empty() && script_name.chars().count() > 120 {
        return Err("自动化脚本名称过长");
    }
    if input.timeout_ms != 0 && !(1_000..=1_800_000).contains(&input.timeout_ms) {
        return Err("脚本超时时间需在 1 秒至 1800 秒之间");
    }
    let params = validate_automation_params(input.params)?;
    let last_run = previous
        .filter(|prev| prev.script_id == script_id)
        .and_then(|prev| prev.last_run.clone());
    Ok(AntAutomationBinding {
        script_id: script_id.to_owned(),
        script_name: if script_name.is_empty() {
            script_id.to_owned()
        } else {
            script_name
        },
        params,
        timeout_ms: input.timeout_ms,
        last_run,
    })
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct HostUpdate {
    name: Option<String>,
    launch_path: Option<String>,
    launch_args: Option<Vec<String>>,
    #[serde(default)]
    ant_automation: Option<AntAutomationBindingInput>,
    #[serde(default)]
    clear_ant_automation: bool,
}

async fn update_host(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<HostUpdate>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(index) = data.hosts.iter().position(|host| host.id == id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let current = data.hosts[index].clone();
    if current.ant_profile.is_some() && (body.launch_path.is_some() || body.launch_args.is_some()) {
        return problem(
            StatusCode::BAD_REQUEST,
            "Ant 环境的启动配置由 AntBrowser 管理",
        );
    }
    if current.ant_profile.is_none() && (body.ant_automation.is_some() || body.clear_ant_automation)
    {
        return problem(
            StatusCode::BAD_REQUEST,
            "仅 AntBrowser 实例支持绑定 Ant 自动化脚本",
        );
    }
    let ant_automation = if body.clear_ant_automation {
        None
    } else if let Some(binding_input) = body.ant_automation {
        match normalize_automation_binding(binding_input, current.ant_automation.as_ref()) {
            Ok(binding) => Some(binding),
            Err(message) => return problem(StatusCode::BAD_REQUEST, message),
        }
    } else {
        current.ant_automation.clone()
    };
    let name = body.name.unwrap_or_else(|| current.name.clone());
    let launch_path = body
        .launch_path
        .map(|path| (!path.trim().is_empty()).then(|| path.trim().to_string()))
        .unwrap_or(current.launch_path);
    let launch_args = body.launch_args.unwrap_or(current.launch_args);
    if !valid_name(&name)
        || launch_path
            .as_deref()
            .is_some_and(|path| !valid_launch_path(path))
        || !valid_launch_args(&launch_args)
    {
        return problem(StatusCode::BAD_REQUEST, "主机名称、启动路径或启动参数无效");
    }
    data.hosts[index].name = name.trim().into();
    data.hosts[index].launch_path = launch_path;
    data.hosts[index].launch_args = launch_args;
    data.hosts[index].ant_automation = ant_automation;
    let host = data.hosts[index].clone();
    if let Err(error) = store.commit(data) {
        return error;
    }
    identity_response(&host, true)
}

async fn ant_automation_scripts(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let settings = state.management.lock().await.data.ant_browser.clone();
    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };
    match api.automation_scripts().await {
        Ok(scripts) => Json(json!({ "scripts": scripts })).into_response(),
        Err(crate::ant_browser::AutomationError::BadRequest(msg)) => {
            problem(StatusCode::BAD_REQUEST, &msg)
        }
        Err(crate::ant_browser::AutomationError::Upstream(msg)) => {
            problem(StatusCode::BAD_GATEWAY, &msg)
        }
    }
}

#[derive(Deserialize, Default)]
struct AutomationRunsQuery {
    limit: Option<usize>,
}

async fn ant_automation_runs(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<AutomationRunsQuery>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let settings = state.management.lock().await.data.ant_browser.clone();
    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };
    let limit = query.limit.unwrap_or(20).clamp(1, 50);
    match api.automation_runs(limit).await {
        Ok(runs) => Json(json!({ "runs": runs })).into_response(),
        Err(crate::ant_browser::AutomationError::BadRequest(msg)) => {
            problem(StatusCode::BAD_REQUEST, &msg)
        }
        Err(crate::ant_browser::AutomationError::Upstream(msg)) => {
            problem(StatusCode::BAD_GATEWAY, &msg)
        }
    }
}

struct AutomationRunGuard {
    running: Arc<std::sync::Mutex<HashSet<String>>>,
    host_id: String,
}

impl Drop for AutomationRunGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.running.lock() {
            guard.remove(&self.host_id);
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RunAntAutomationRequest {
    #[serde(default)]
    script_id: Option<String>,
    #[serde(default)]
    script_name: Option<String>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    timeout_ms: Option<u32>,
}

async fn execute_ant_automation(
    state: AppState,
    host: Identity,
    resource_id: Option<String>,
    fallback_binding: Option<AntAutomationBinding>,
    body: RunAntAutomationRequest,
) -> Response {
    let Some(profile) = host.ant_profile.clone() else {
        return problem(
            StatusCode::BAD_REQUEST,
            "仅 AntBrowser 实例支持执行 Ant 自动化脚本",
        );
    };
    let (script_id, fallback_name, params, timeout_ms) = if let Some(raw_id) = body
        .script_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !crate::ant_browser::valid_script_id(raw_id) {
            return problem(StatusCode::BAD_REQUEST, "自动化脚本 ID 无效");
        }
        let same_binding = fallback_binding
            .as_ref()
            .filter(|binding| binding.script_id == raw_id);
        let params = match body.params {
            Some(raw) => match validate_automation_params(Some(raw)) {
                Ok(value) => value,
                Err(msg) => return problem(StatusCode::BAD_REQUEST, msg),
            },
            None => same_binding.and_then(|binding| binding.params.clone()),
        };
        let timeout_ms = body
            .timeout_ms
            .unwrap_or_else(|| same_binding.map_or(0, |binding| binding.timeout_ms));
        let name = body
            .script_name
            .as_deref()
            .map(sanitize_single_line)
            .filter(|s| !s.is_empty())
            .or_else(|| same_binding.map(|binding| binding.script_name.clone()))
            .unwrap_or_else(|| raw_id.to_owned());
        (raw_id.to_owned(), name, params, timeout_ms)
    } else if let Some(binding) = fallback_binding {
        let params = match body.params {
            Some(raw) => match validate_automation_params(Some(raw)) {
                Ok(value) => value,
                Err(msg) => return problem(StatusCode::BAD_REQUEST, msg),
            },
            None => binding.params,
        };
        let timeout_ms = body.timeout_ms.unwrap_or(binding.timeout_ms);
        (binding.script_id, binding.script_name, params, timeout_ms)
    } else {
        return problem(
            StatusCode::BAD_REQUEST,
            "当前尚未绑定 Ant 自动化脚本，请先选择并绑定脚本",
        );
    };
    if timeout_ms != 0 && !(1_000..=1_800_000).contains(&timeout_ms) {
        return problem(
            StatusCode::BAD_REQUEST,
            "脚本超时时间需在 1 秒至 1800 秒之间",
        );
    }

    {
        let Ok(mut running) = state.ant_automation_running.lock() else {
            return problem(StatusCode::INTERNAL_SERVER_ERROR, "自动化状态不可用");
        };
        if !running.insert(host.id.clone()) {
            return problem(
                StatusCode::CONFLICT,
                "该 Ant 实例已有自动化脚本正在执行，请等待本次运行完成",
            );
        }
    }
    let _guard = AutomationRunGuard {
        running: state.ant_automation_running.clone(),
        host_id: host.id.clone(),
    };

    let settings = state.management.lock().await.data.ant_browser.clone();
    let api = match crate::ant_browser::Api::new(&settings) {
        Ok(api) => api,
        Err(error) => return problem(StatusCode::BAD_REQUEST, &error),
    };

    // Best-effort extension pre-registration so if the script launches the profile,
    // Share My Window's managed extension loads right away without needing a restart.
    if let Ok(root) = prepare_extension(&state.config, &host) {
        api.try_register_persistent_extension(&profile, &root.join("extension"))
            .await;
    }

    let run = match api
        .run_automation_script(&profile.profile_id, &script_id, params.as_ref(), timeout_ms)
        .await
    {
        Ok(run) => run,
        Err(crate::ant_browser::AutomationError::BadRequest(msg)) => {
            return problem(StatusCode::BAD_REQUEST, &msg);
        }
        Err(crate::ant_browser::AutomationError::Upstream(msg)) => {
            return problem(StatusCode::BAD_GATEWAY, &msg);
        }
    };

    let summary = AntAutomationRunSummary {
        run_id: run.id.clone(),
        script_id: run.script_id.clone(),
        script_name: if run.script_name.is_empty() {
            fallback_name
        } else {
            run.script_name.clone()
        },
        status: run.status.clone(),
        summary: run.summary.clone(),
        error: run.error.clone(),
        duration_ms: run.duration_ms,
        finished_at: now(),
    };

    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let mut changed = false;
    if let Some(ref rid) = resource_id {
        if let Some(resource) = data.resources.iter_mut().find(|r| r.id == *rid)
            && let Some(ref mut binding) = resource.ant_automation
            && binding.script_id == summary.script_id
        {
            if !summary.script_name.is_empty() {
                binding.script_name = summary.script_name.clone();
            }
            binding.last_run = Some(summary.clone());
            changed = true;
        }
    }
    if !changed
        && let Some(target_host) = data.hosts.iter_mut().find(|h| h.id == host.id)
        && let Some(ref mut binding) = target_host.ant_automation
        && binding.script_id == summary.script_id
    {
        if !summary.script_name.is_empty() {
            binding.script_name = summary.script_name.clone();
        }
        binding.last_run = Some(summary.clone());
        changed = true;
    }
    if changed && let Err(error) = store.commit(data) {
        return error;
    }

    Json(json!({
        "ok": summary.status.eq_ignore_ascii_case("success"),
        "run": summary,
    }))
    .into_response()
}

async fn run_host_automation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<RunAntAutomationRequest>>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let host = {
        let store = state.management.lock().await;
        store.data.hosts.iter().find(|h| h.id == id).cloned()
    };
    let Some(host) = host else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let binding = host.ant_automation.clone();
    execute_ant_automation(
        state,
        host,
        None,
        binding,
        body.map(|Json(req)| req).unwrap_or_default(),
    )
    .await
}

async fn run_resource_automation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<RunAntAutomationRequest>>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let found = {
        let store = state.management.lock().await;
        store
            .data
            .resources
            .iter()
            .find(|r| r.id == id)
            .and_then(|r| {
                store
                    .data
                    .hosts
                    .iter()
                    .find(|h| h.id == r.host_id)
                    .map(|h| (r.clone(), h.clone()))
            })
    };
    let Some((resource, host)) = found else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let binding = resource
        .ant_automation
        .clone()
        .or_else(|| host.ant_automation.clone());
    execute_ant_automation(
        state,
        host,
        Some(resource.id),
        binding,
        body.map(|Json(req)| req).unwrap_or_default(),
    )
    .await
}

fn identity_response(identity: &Identity, include_online: bool) -> Response {
    Json(identity_view(identity, include_online)).into_response()
}

async fn create_identity(state: AppState, headers: HeaderMap, body: Name, host: bool) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !valid_name(&body.name) {
        return problem(StatusCode::BAD_REQUEST, "名称无效");
    }
    let item = Identity {
        id: random_token(),
        name: body.name.trim().into(),
        token: random_token(),
        last_seen: 0,
        launch_path: (host && body.local_managed)
            .then(default_browser_path)
            .flatten(),
        launch_args: Vec::new(),
        last_launch_at: 0,
        local_managed: false,
        ant_profile: None,
        ant_automation: None,
    };
    let mut item = item;
    item.local_managed = host && body.local_managed;
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if host {
        data.hosts.push(item.clone());
    } else {
        data.users.push(item.clone());
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    let mut view = identity_view(&item, host);
    view["token"] = json!(item.token);
    (StatusCode::CREATED, Json(view)).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewResource {
    name: String,
    #[serde(default)]
    host_id: String,
    url: String,
    capacity: usize,
    #[serde(default)]
    allowed_user_ids: Vec<String>,
}

fn valid_resource_fields(name: &str, url: &str, capacity: usize) -> bool {
    let valid_url = url::Url::parse(url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    });
    valid_name(name) && valid_url && url.len() <= 2048 && capacity > 0 && capacity <= MAX_ROOMS
}

fn valid_user_ids(data: &Data, user_ids: &[String]) -> bool {
    user_ids
        .iter()
        .all(|id| data.users.iter().any(|user| user.id == *id))
}

fn queued_assignment(data: &mut Data, user_id: String, resource: &Resource) -> Assignment {
    let timestamp = now();
    let assignment = Assignment {
        id: random_token(),
        user_id,
        resource_id: resource.id.clone(),
        host_id: resource.host_id.clone(),
        status: "queued".into(),
        room_id: None,
        error: None,
        created_at: timestamp,
        updated_at: timestamp,
    };
    queue_command(data, &assignment, "create", Some(resource.url.clone()));
    data.assignments.push(assignment.clone());
    assignment
}

async fn create_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<NewResource>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !valid_resource_fields(&body.name, &body.url, body.capacity) {
        return problem(StatusCode::BAD_REQUEST, "资源名称、HTTP(S) 地址或容量无效");
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let host_id = if body.host_id.is_empty() {
        data.hosts
            .iter()
            .find(|host| host.local_managed || host.ant_profile.is_some())
            .map(|host| host.id.clone())
            .unwrap_or_default()
    } else {
        body.host_id
    };
    if !data.hosts.iter().any(|host| host.id == host_id) {
        return problem(StatusCode::NOT_FOUND, "主机不存在");
    }
    if !valid_user_ids(&data, &body.allowed_user_ids) {
        return problem(StatusCode::BAD_REQUEST, "资源包含不存在的用户");
    }
    let resource = Resource {
        id: random_token(),
        name: body.name.trim().into(),
        host_id,
        url: body.url,
        capacity: body.capacity,
        enabled: true,
        allowed_user_ids: body.allowed_user_ids,
        ant_automation: None,
    };
    for user_id in &resource.allowed_user_ids {
        ensure_access_link(&mut data, &resource.id, user_id);
    }
    data.resources.push(resource.clone());
    if let Err(error) = store.commit(data) {
        return error;
    }
    (StatusCode::CREATED, Json(resource)).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ResourceUpdate {
    name: Option<String>,
    host_id: Option<String>,
    url: Option<String>,
    capacity: Option<usize>,
    allowed_user_ids: Option<Vec<String>>,
    enabled: Option<bool>,
    #[serde(default)]
    ant_automation: Option<AntAutomationBindingInput>,
    #[serde(default)]
    clear_ant_automation: bool,
}

async fn update_resource(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<ResourceUpdate>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(index) = data.resources.iter().position(|resource| resource.id == id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let current = data.resources[index].clone();
    let name = body.name.unwrap_or_else(|| current.name.clone());
    let host_id = body.host_id.unwrap_or_else(|| current.host_id.clone());
    let url = body.url.unwrap_or_else(|| current.url.clone());
    let capacity = body.capacity.unwrap_or(current.capacity);
    let allowed_user_ids = body
        .allowed_user_ids
        .unwrap_or_else(|| current.allowed_user_ids.clone());
    let enabled = body.enabled.unwrap_or(current.enabled);

    if !valid_resource_fields(&name, &url, capacity) {
        return problem(StatusCode::BAD_REQUEST, "资源名称、HTTP(S) 地址或容量无效");
    }
    let Some(target_host) = data.hosts.iter().find(|host| host.id == host_id) else {
        return problem(StatusCode::NOT_FOUND, "主机不存在");
    };
    let host_is_ant = target_host.ant_profile.is_some();
    if !host_is_ant && body.ant_automation.is_some() {
        return problem(
            StatusCode::BAD_REQUEST,
            "仅 AntBrowser 实例下的网址支持绑定 Ant 自动化脚本",
        );
    }
    let ant_automation = if body.clear_ant_automation || !host_is_ant {
        None
    } else if let Some(binding_input) = body.ant_automation {
        match normalize_automation_binding(binding_input, current.ant_automation.as_ref()) {
            Ok(binding) => Some(binding),
            Err(message) => return problem(StatusCode::BAD_REQUEST, message),
        }
    } else {
        current.ant_automation.clone()
    };
    if !valid_user_ids(&data, &allowed_user_ids) {
        return problem(StatusCode::BAD_REQUEST, "资源包含不存在的用户");
    }
    let occupied = data
        .assignments
        .iter()
        .filter(|assignment| assignment.resource_id == id && assignment.occupied())
        .count();
    if occupied > 0 && (host_id != current.host_id || capacity < occupied) {
        return problem(
            StatusCode::CONFLICT,
            "资源存在活跃会话，释放后才能修改主机或降低容量",
        );
    }
    let url_changed = url != current.url;
    data.resources[index] = Resource {
        id: current.id,
        name: name.trim().into(),
        host_id,
        url,
        capacity,
        enabled,
        allowed_user_ids,
        ant_automation,
    };
    let allowed = data.resources[index].allowed_user_ids.clone();
    let revoke: Vec<_> = data
        .assignments
        .iter()
        .enumerate()
        .filter(|(_, a)| {
            a.resource_id == id
                && a.occupied()
                && (url_changed || !enabled || !allowed.contains(&a.user_id))
        })
        .map(|(i, _)| i)
        .collect();
    for index in revoke {
        retire_assignment(&state, &mut data, index, "资源权限已被收回").await;
    }

    data.access_links.retain(|link| {
        link.resource_id != id || allowed.iter().any(|user_id| user_id == &link.user_id)
    });
    for user_id in &allowed {
        ensure_access_link(&mut data, &id, user_id);
    }
    let resource = data.resources[index].clone();
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(resource).into_response()
}

fn occupied_assignment(data: &Data, predicate: impl Fn(&Assignment) -> bool) -> bool {
    data.assignments
        .iter()
        .any(|assignment| assignment.occupied() && predicate(assignment))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DeleteQuery {
    #[serde(default)]
    force: bool,
    #[serde(default)]
    purge_data: Option<bool>,
}

fn cleanup_host_runtime(state: &AppState, host: &Identity, purge_data: bool) -> bool {
    if let Ok(mut windows) = state.managed_windows.lock() {
        windows.remove(&host.id);
    }
    if let Ok(mut tasks) = state.ant_tasks.lock() {
        tasks.remove(&host.id);
    }
    if let Ok(mut ready) = state.ant_extension_ready.lock() {
        ready.remove(&host.id);
    }
    let child = state
        .browser_children
        .lock()
        .ok()
        .and_then(|mut children| children.remove(&host.id));
    let safe_id = !host.id.is_empty() && host.id.bytes().all(|b| b.is_ascii_hexdigit());
    let dir = (purge_data && safe_id).then(|| state.config.browser_data_dir.join(&host.id));
    let had_dir = dir.as_ref().is_some_and(|path| path.exists());
    if child.is_some() || had_dir {
        std::thread::spawn(move || {
            if let Some(mut child) = child {
                let _ = child.kill();
                let _ = child.wait();
            }
            if let Some(path) = dir {
                for _ in 0..12 {
                    if !path.exists() || fs::remove_dir_all(&path).is_ok() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
            }
        });
    }
    had_dir
}

async fn delete_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<DeleteQuery>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if !data.users.iter().any(|user| user.id == id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if occupied_assignment(&data, |assignment| assignment.user_id == id) {
        if !query.force {
            return problem(StatusCode::CONFLICT, "用户仍有活跃会话，请先释放");
        }
        let indices: Vec<_> = data
            .assignments
            .iter()
            .enumerate()
            .filter(|(_, a)| a.user_id == id && a.occupied())
            .map(|(i, _)| i)
            .collect();
        for index in indices {
            retire_assignment(&state, &mut data, index, "用户已删除").await;
        }
    }
    data.users.retain(|user| user.id != id);
    for resource in &mut data.resources {
        resource.allowed_user_ids.retain(|user_id| user_id != &id);
    }
    data.access_links.retain(|link| link.user_id != id);
    data.assignments.retain(|a| a.user_id != id);
    if let Err(error) = store.commit(data) {
        return error;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn delete_host(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<DeleteQuery>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(host) = data.hosts.iter().find(|host| host.id == id).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if occupied_assignment(&data, |assignment| assignment.host_id == id) {
        if !query.force {
            return problem(
                StatusCode::CONFLICT,
                "浏览器或其网址仍有活跃会话，请先关闭后再删除",
            );
        }
        let indices: Vec<_> = data
            .assignments
            .iter()
            .enumerate()
            .filter(|(_, a)| a.host_id == id && a.occupied())
            .map(|(i, _)| i)
            .collect();
        for index in indices {
            retire_assignment(&state, &mut data, index, "浏览器已删除").await;
        }
    }
    let resource_ids: HashSet<_> = data
        .resources
        .iter()
        .filter(|resource| resource.host_id == id)
        .map(|resource| resource.id.clone())
        .collect();
    data.hosts.retain(|item| item.id != id);
    data.resources.retain(|resource| resource.host_id != id);
    data.access_links
        .retain(|link| !resource_ids.contains(&link.resource_id));
    data.assignments.retain(|a| a.host_id != id);
    data.commands.retain(|command| command.host_id != id);
    if let Err(error) = store.commit(data) {
        return error;
    }
    drop(store);

    let purge = query.purge_data.unwrap_or(host.ant_profile.is_none());
    cleanup_host_runtime(&state, &host, purge);
    StatusCode::NO_CONTENT.into_response()
}

async fn delete_resource(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<DeleteQuery>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if !data.resources.iter().any(|resource| resource.id == id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if occupied_assignment(&data, |assignment| assignment.resource_id == id) {
        if !query.force {
            return problem(StatusCode::CONFLICT, "资源仍有活跃会话，请先释放");
        }
        let indices: Vec<_> = data
            .assignments
            .iter()
            .enumerate()
            .filter(|(_, a)| a.resource_id == id && a.occupied())
            .map(|(i, _)| i)
            .collect();
        for index in indices {
            retire_assignment(&state, &mut data, index, "网址已删除").await;
        }
    }
    data.resources.retain(|resource| resource.id != id);
    data.access_links.retain(|link| link.resource_id != id);
    data.assignments.retain(|a| a.resource_id != id);
    if let Err(error) = store.commit(data) {
        return error;
    }
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CleanupHostsRequest {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    purge_data: Option<bool>,
}

async fn cleanup_hosts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CleanupHostsRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let scope = body.scope.as_deref().unwrap_or("selected");
    if !matches!(scope, "selected" | "idle" | "empty") {
        return problem(StatusCode::BAD_REQUEST, "清理范围无效");
    }
    let id_set: HashSet<String> = body.ids.into_iter().collect();
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let candidates: Vec<Identity> = data
        .hosts
        .iter()
        .filter(|host| match scope {
            "selected" => id_set.contains(&host.id),
            "idle" => !host_online(host) && !occupied_assignment(&data, |a| a.host_id == host.id),
            "empty" => !data.resources.iter().any(|r| r.host_id == host.id),
            _ => false,
        })
        .cloned()
        .collect();
    let mut to_remove = Vec::new();
    let mut skipped = 0usize;
    for host in candidates {
        let busy = occupied_assignment(&data, |a| a.host_id == host.id);
        if busy && !body.force {
            skipped += 1;
            continue;
        }
        if busy {
            let indices: Vec<_> = data
                .assignments
                .iter()
                .enumerate()
                .filter(|(_, a)| a.host_id == host.id && a.occupied())
                .map(|(i, _)| i)
                .collect();
            for index in indices {
                retire_assignment(&state, &mut data, index, "浏览器已批量清理").await;
            }
        }
        to_remove.push(host);
    }
    let remove_ids: HashSet<String> = to_remove.iter().map(|h| h.id.clone()).collect();
    let resource_ids: HashSet<String> = data
        .resources
        .iter()
        .filter(|r| remove_ids.contains(&r.host_id))
        .map(|r| r.id.clone())
        .collect();
    data.hosts.retain(|h| !remove_ids.contains(&h.id));
    data.resources.retain(|r| !remove_ids.contains(&r.host_id));
    data.access_links
        .retain(|link| !resource_ids.contains(&link.resource_id));
    data.assignments
        .retain(|a| !remove_ids.contains(&a.host_id));
    data.commands.retain(|c| !remove_ids.contains(&c.host_id));
    if let Err(error) = store.commit(data) {
        return error;
    }
    drop(store);

    let mut purged_dirs = 0usize;
    for host in &to_remove {
        let purge = body.purge_data.unwrap_or(host.ant_profile.is_none());
        if cleanup_host_runtime(&state, host, purge) {
            purged_dirs += 1;
        }
    }
    Json(json!({
        "deleted": to_remove.len(),
        "skipped": skipped,
        "purgedDirs": purged_dirs,
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CleanupResourcesRequest {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    host_id: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn cleanup_resources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CleanupResourcesRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let scope = body.scope.as_deref().unwrap_or("selected");
    if !matches!(scope, "selected" | "host" | "disabled" | "unassigned") {
        return problem(StatusCode::BAD_REQUEST, "清理范围无效");
    }
    if scope == "host" && body.host_id.as_deref().unwrap_or("").is_empty() {
        return problem(StatusCode::BAD_REQUEST, "请指定要清空网址的浏览器");
    }
    let id_set: HashSet<String> = body.ids.into_iter().collect();
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let candidate_ids: Vec<String> = data
        .resources
        .iter()
        .filter(|r| {
            if let Some(host_id) = body.host_id.as_deref()
                && r.host_id != host_id
            {
                return false;
            }
            match scope {
                "selected" => id_set.contains(&r.id),
                "host" => true,
                "disabled" => !r.enabled,
                "unassigned" => r.allowed_user_ids.is_empty(),
                _ => false,
            }
        })
        .map(|r| r.id.clone())
        .collect();
    let mut remove_ids = HashSet::new();
    let mut skipped = 0usize;
    for rid in candidate_ids {
        let busy = occupied_assignment(&data, |a| a.resource_id == rid);
        if busy && !body.force {
            skipped += 1;
            continue;
        }
        if busy {
            let indices: Vec<_> = data
                .assignments
                .iter()
                .enumerate()
                .filter(|(_, a)| a.resource_id == rid && a.occupied())
                .map(|(i, _)| i)
                .collect();
            for index in indices {
                retire_assignment(&state, &mut data, index, "网址已批量清理").await;
            }
        }
        remove_ids.insert(rid);
    }
    data.resources.retain(|r| !remove_ids.contains(&r.id));
    data.access_links
        .retain(|link| !remove_ids.contains(&link.resource_id));
    data.assignments
        .retain(|a| !remove_ids.contains(&a.resource_id));
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"deleted": remove_ids.len(), "skipped": skipped})).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CleanupUsersRequest {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn cleanup_users(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CleanupUsersRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let scope = body.scope.as_deref().unwrap_or("selected");
    if !matches!(scope, "selected" | "unassigned") {
        return problem(StatusCode::BAD_REQUEST, "清理范围无效");
    }
    let id_set: HashSet<String> = body.ids.into_iter().collect();
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let candidate_ids: Vec<String> = data
        .users
        .iter()
        .filter(|u| match scope {
            "selected" => id_set.contains(&u.id),
            "unassigned" => !data
                .resources
                .iter()
                .any(|r| r.allowed_user_ids.contains(&u.id)),
            _ => false,
        })
        .map(|u| u.id.clone())
        .collect();
    let mut remove_ids = HashSet::new();
    let mut skipped = 0usize;
    for uid in candidate_ids {
        let busy = occupied_assignment(&data, |a| a.user_id == uid);
        if busy && !body.force {
            skipped += 1;
            continue;
        }
        if busy {
            let indices: Vec<_> = data
                .assignments
                .iter()
                .enumerate()
                .filter(|(_, a)| a.user_id == uid && a.occupied())
                .map(|(i, _)| i)
                .collect();
            for index in indices {
                retire_assignment(&state, &mut data, index, "用户已批量清理").await;
            }
        }
        remove_ids.insert(uid);
    }
    data.users.retain(|u| !remove_ids.contains(&u.id));
    for resource in &mut data.resources {
        resource
            .allowed_user_ids
            .retain(|uid| !remove_ids.contains(uid));
    }
    data.access_links
        .retain(|link| !remove_ids.contains(&link.user_id));
    data.assignments
        .retain(|a| !remove_ids.contains(&a.user_id));
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"deleted": remove_ids.len(), "skipped": skipped})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantPair {
    #[serde(alias = "resourceId")]
    site_id: String,
    user_id: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CleanupGrantsRequest {
    #[serde(default)]
    pairs: Vec<GrantPair>,
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    host_id: Option<String>,
    #[serde(default)]
    site_id: Option<String>,
}

async fn cleanup_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CleanupGrantsRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if body.pairs.is_empty()
        && body.user_id.is_none()
        && body.host_id.is_none()
        && body.site_id.is_none()
    {
        return problem(StatusCode::BAD_REQUEST, "请指定要收回的访问链接范围");
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let mut targets: Vec<(String, String)> = Vec::new();
    if !body.pairs.is_empty() {
        for pair in body.pairs {
            if !targets
                .iter()
                .any(|(s, u)| s == &pair.site_id && u == &pair.user_id)
            {
                targets.push((pair.site_id, pair.user_id));
            }
        }
    } else {
        for resource in &data.resources {
            if let Some(host_id) = body.host_id.as_deref()
                && resource.host_id != host_id
            {
                continue;
            }
            if let Some(site_id) = body.site_id.as_deref()
                && resource.id != site_id
            {
                continue;
            }
            for user_id in &resource.allowed_user_ids {
                if let Some(filter_user) = body.user_id.as_deref()
                    && user_id != filter_user
                {
                    continue;
                }
                targets.push((resource.id.clone(), user_id.clone()));
            }
        }
    }
    let mut revoked = 0usize;
    for (site_id, user_id) in targets {
        let mut existed = false;
        if let Some(resource) = data.resources.iter_mut().find(|r| r.id == site_id) {
            let before = resource.allowed_user_ids.len();
            resource.allowed_user_ids.retain(|id| id != &user_id);
            existed |= resource.allowed_user_ids.len() < before;
        }
        let before_links = data.access_links.len();
        data.access_links
            .retain(|link| link.resource_id != site_id || link.user_id != user_id);
        existed |= data.access_links.len() < before_links;
        if existed {
            revoked += 1;
        }
        let indices: Vec<_> = data
            .assignments
            .iter()
            .enumerate()
            .filter(|(_, a)| a.resource_id == site_id && a.user_id == user_id && a.occupied())
            .map(|(i, _)| i)
            .collect();
        for index in indices {
            retire_assignment(&state, &mut data, index, "网址使用权已批量收回").await;
        }
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"revoked": revoked})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewAssignment {
    user_id: Option<String>,
    resource_id: String,
}

async fn assign(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<NewAssignment>,
) -> Response {
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let admin = is_admin(&state, &headers);
    let user_id = if admin {
        let Some(user_id) = body.user_id.filter(|id| !id.is_empty()) else {
            return problem(StatusCode::BAD_REQUEST, "请选择用户");
        };
        user_id
    } else {
        let Some(user) = selected_user(&state, &headers, &data) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        if body.user_id.as_ref().is_some_and(|id| id != &user.id) {
            return StatusCode::FORBIDDEN.into_response();
        }
        user.id.clone()
    };
    if !data.users.iter().any(|user| user.id == user_id) {
        return problem(StatusCode::NOT_FOUND, "用户不存在");
    }
    let Some(resource) = data
        .resources
        .iter()
        .find(|resource| resource.id == body.resource_id)
        .cloned()
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !admin && !resource.allowed_user_ids.iter().any(|id| id == &user_id) {
        return problem(StatusCode::FORBIDDEN, "该用户未被分配此资源");
    }
    let mut grant_changed = false;
    if admin {
        if let Some(resource) = data
            .resources
            .iter_mut()
            .find(|item| item.id == body.resource_id)
        {
            if !resource.allowed_user_ids.iter().any(|id| id == &user_id) {
                resource.allowed_user_ids.push(user_id.clone());
                grant_changed = true;
            }
        }
    }
    let had_access_link = access_link(&data, &resource.id, &user_id).is_some();
    ensure_access_link(&mut data, &resource.id, &user_id);
    if grant_changed || !had_access_link {
        if let Err(error) = store.commit(data.clone()) {
            return error;
        }
    }
    match ensure_assignment(&state, &mut data, &user_id, &resource).await {
        Ok((assignment, created)) => {
            let view = assignment_view(&state.config, &data, &assignment);
            if let Err(error) = store.commit(data) {
                return error;
            }
            (
                if created {
                    StatusCode::CREATED
                } else {
                    StatusCode::OK
                },
                Json(view),
            )
                .into_response()
        }
        Err(message) => {
            if let Err(error) = store.commit(data) {
                return error;
            }
            problem(StatusCode::CONFLICT, &message)
        }
    }
}

async fn retire_assignment(state: &AppState, data: &mut Data, index: usize, message: &str) {
    let previous = data.assignments[index].clone();
    for command in &mut data.commands {
        if command.assignment_id == previous.id && command.kind == "create" {
            command.done = true;
        }
    }
    queue_command(data, &previous, "release", None);
    if let Some(room_id) = previous.room_id {
        state.close_room(&room_id, "resource-reopened").await;
    }
    let assignment = &mut data.assignments[index];
    assignment.status = "failed".into();
    assignment.room_id = None;
    assignment.error = Some(message.into());
    assignment.updated_at = now();
}

async fn ensure_assignment(
    state: &AppState,
    data: &mut Data,
    user_id: &str,
    resource: &Resource,
) -> Result<(Assignment, bool), String> {
    if !resource.enabled {
        return Err("资源当前已停用".into());
    }
    if !data.users.iter().any(|user| user.id == user_id) {
        return Err("用户已删除".into());
    }
    let stale_rooms = expire_stale_cleanup(data, user_id, resource);
    for room_id in stale_rooms {
        state.close_room(&room_id, "release-timeout").await;
    }
    if pending_cleanup(data, user_id, &resource.id).is_some() {
        wake_host(state, data, &resource.host_id, false)?;
        return Err("旧分享窗口正在关闭，请稍候".into());
    }
    let existing = data
        .assignments
        .iter()
        .position(|a| a.resource_id == resource.id && a.user_id == user_id && a.occupied());
    if let Some(index) = existing {
        let assignment = data.assignments[index].clone();
        if assignment.status == "ready" {
            let rooms = state.rooms.lock().await;
            let valid = assignment.room_id.as_ref().is_some_and(|id| {
                rooms
                    .get(id)
                    .is_some_and(|room| room.expires.is_none_or(|expiry| expiry > Instant::now()))
            });
            if valid
                && data
                    .hosts
                    .iter()
                    .find(|host| host.id == resource.host_id)
                    .is_some_and(host_online)
            {
                return Ok((assignment, false));
            }
        } else if matches!(
            assignment.status.as_str(),
            "queued" | "starting" | "attention"
        ) {
            if now().saturating_sub(assignment.created_at) >= START_TIMEOUT_SECONDS {
                retire_assignment(
                    state,
                    data,
                    index,
                    "浏览器准备超时，请检查启动路径和扩展运行状态后重试",
                )
                .await;
                return Err("浏览器准备超时，请检查启动路径和扩展运行状态后重试".into());
            }
            wake_host(state, data, &resource.host_id, true)?;
            return Ok((assignment, false));
        } else if assignment.status == "releasing" {
            wake_host(state, data, &resource.host_id, false)?;
            return Ok((assignment, false));
        }
        retire_assignment(state, data, index, "旧会话已失效，等待旧窗口关闭后重试").await;
        return Err("旧分享窗口正在关闭，请稍候".into());
    }
    if !resource_capacity_available(data, resource) {
        return Err("资源暂时没有空闲容量".into());
    }
    wake_host(state, data, &resource.host_id, true)?;
    Ok((queued_assignment(data, user_id.into(), resource), true))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AccessRequest {
    assignment_id: Option<String>,
}

async fn open_access(
    State(state): State<AppState>,
    Path(token): Path<String>,
    body: Option<Json<AccessRequest>>,
) -> Response {
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(link) = data
        .access_links
        .iter()
        .find(|link| matches_secret(&link.token, &token))
        .cloned()
    else {
        return problem(StatusCode::NOT_FOUND, "访问地址无效或已被收回");
    };
    let Some(resource) = data
        .resources
        .iter()
        .find(|r| r.id == link.resource_id && r.allowed_user_ids.contains(&link.user_id))
        .cloned()
    else {
        return problem(StatusCode::FORBIDDEN, "该访问地址已被收回");
    };
    let requested_assignment_id = body.as_ref().and_then(|body| body.0.assignment_id.clone());
    if let Some(id) = requested_assignment_id.as_deref() {
        if let Some(previous) = data.assignments.iter().find(|a| {
            a.id == id
                && a.user_id == link.user_id
                && a.resource_id == resource.id
                && a.status == "failed"
        }) {
            return problem(
                StatusCode::CONFLICT,
                previous.error.as_deref().unwrap_or("启动失败，请重试"),
            );
        }
    }
    if requested_assignment_id.is_none()
        && let Some(previous) = pending_cleanup(&data, &link.user_id, &resource.id).cloned()
    {
        if let Err(message) = wake_host(&state, &mut data, &resource.host_id, false) {
            if let Err(error) = store.commit(data) {
                return error;
            }
            return problem(StatusCode::CONFLICT, &message);
        }
        let reply = json!({
            "status": "releasing",
            "assignmentId": previous.id,
            "resourceName": resource.name,
            "message": "正在关闭上一次分享窗口，请稍候。",
        });
        if let Err(error) = store.commit(data) {
            return error;
        }
        return Json(reply).into_response();
    }
    let assignment = match ensure_assignment(&state, &mut data, &link.user_id, &resource).await {
        Ok((assignment, _)) => assignment,
        Err(message) => {
            if let Err(error) = store.commit(data) {
                return error;
            }
            return problem(StatusCode::CONFLICT, &message);
        }
    };
    let mut reply = json!({"status": assignment.status, "assignmentId": assignment.id, "resourceName": resource.name,
        "message": if assignment.status == "releasing" { "正在清理旧会话，请稍候。" } else { "正在准备本机浏览器，请稍候。" }});
    if assignment.status == "ready" {
        let rooms = state.rooms.lock().await;
        if let Some(room) = assignment.room_id.as_ref().and_then(|id| rooms.get(id)) {
            reply["url"] = json!(format!(
                "{}/#room={}&token={}",
                state.config.public_origin,
                assignment.room_id.as_deref().unwrap(),
                room.viewer_token
            ));
        }
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(reply).into_response()
}

async fn reopen(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(old) = data.assignments.iter().find(|a| a.id == id).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !owns_assignment(&state, &headers, &data, &old) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(resource) = data
        .resources
        .iter()
        .find(|r| r.id == old.resource_id)
        .cloned()
    else {
        return problem(StatusCode::CONFLICT, "原资源已删除");
    };
    if !is_admin(&state, &headers) && !resource.allowed_user_ids.contains(&old.user_id) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match ensure_assignment(&state, &mut data, &old.user_id, &resource).await {
        Ok((assignment, created)) => {
            let view = assignment_view(&state.config, &data, &assignment);
            if let Err(error) = store.commit(data) {
                return error;
            }
            (
                if created {
                    StatusCode::CREATED
                } else {
                    StatusCode::OK
                },
                Json(view),
            )
                .into_response()
        }
        Err(message) => {
            if let Err(error) = store.commit(data) {
                return error;
            }
            problem(StatusCode::CONFLICT, &message)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantRequest {
    user_id: Option<String>,
    browser_id: Option<String>,
    #[serde(alias = "siteId")]
    resource_id: String,
}

async fn grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GrantRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(user_id) = body
        .user_id
        .filter(|id| data.users.iter().any(|u| u.id == *id))
    else {
        return problem(StatusCode::BAD_REQUEST, "请选择有效用户");
    };
    let Some(resource) = data.resources.iter_mut().find(|r| r.id == body.resource_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if body
        .browser_id
        .as_ref()
        .is_some_and(|id| id != &resource.host_id)
    {
        return problem(
            StatusCode::BAD_REQUEST,
            "所选网址不属于这个浏览器，请重新选择",
        );
    }
    if !resource.enabled {
        return problem(StatusCode::CONFLICT, "该网址已停用，启用后才能分配");
    }
    if !resource.allowed_user_ids.contains(&user_id) {
        resource.allowed_user_ids.push(user_id.clone());
    }
    let token = ensure_access_link(&mut data, &body.resource_id, &user_id);
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"accessUrl": access_url(&state.config, &token)})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchGrantRequest {
    user_ids: Vec<String>,
    #[serde(alias = "resourceIds")]
    site_ids: Vec<String>,
}

async fn batch_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BatchGrantRequest>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut user_ids = Vec::new();
    for id in body.user_ids {
        if !user_ids.contains(&id) {
            user_ids.push(id);
        }
    }
    let mut site_ids = Vec::new();
    for id in body.site_ids {
        if !site_ids.contains(&id) {
            site_ids.push(id);
        }
    }
    if user_ids.is_empty() || site_ids.is_empty() {
        return problem(StatusCode::BAD_REQUEST, "请至少选择一个用户和一个网址");
    }
    if user_ids.len().saturating_mul(site_ids.len()) > 256 {
        return problem(StatusCode::BAD_REQUEST, "单次批量分配不能超过 256 条链接");
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    if user_ids
        .iter()
        .any(|id| !data.users.iter().any(|user| &user.id == id))
    {
        return problem(StatusCode::BAD_REQUEST, "所选用户不存在，请刷新后重试");
    }
    for site_id in &site_ids {
        let Some(resource) = data.resources.iter().find(|r| &r.id == site_id) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        if !resource.enabled {
            return problem(
                StatusCode::CONFLICT,
                &format!("网址“{}”已停用，启用后才能分配", resource.name),
            );
        }
    }
    let mut created = Vec::new();
    for site_id in &site_ids {
        for user_id in &user_ids {
            if let Some(resource) = data.resources.iter_mut().find(|r| &r.id == site_id)
                && !resource.allowed_user_ids.contains(user_id)
            {
                resource.allowed_user_ids.push(user_id.clone());
            }
            let token = ensure_access_link(&mut data, site_id, user_id);
            created.push(json!({
                "userId": user_id,
                "siteId": site_id,
                "accessUrl": access_url(&state.config, &token),
            }));
        }
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    let count = created.len();
    Json(json!({"created": created, "count": count})).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReleaseAllRequest {
    host_id: Option<String>,
}

async fn release_all_assignments(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ReleaseAllRequest>>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let host_filter = body.and_then(|Json(req)| req.host_id);
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let timestamp = now();
    let indices: Vec<_> = data
        .assignments
        .iter()
        .enumerate()
        .filter(|(_, assignment)| {
            !assignment.terminal()
                && host_filter
                    .as_deref()
                    .is_none_or(|host_id| assignment.host_id == host_id)
        })
        .map(|(index, _)| index)
        .collect();
    let mut rooms_to_close = Vec::new();
    for &index in &indices {
        let id = data.assignments[index].id.clone();
        data.assignments[index].status = "releasing".into();
        data.assignments[index].updated_at = timestamp;
        data.assignments[index].error = None;
        for command in &mut data.commands {
            if command.assignment_id == id && command.kind == "create" {
                command.done = true;
            }
        }
        let assignment = data.assignments[index].clone();
        if let Some(room_id) = assignment.room_id.clone() {
            rooms_to_close.push(room_id);
        }
        queue_command(&mut data, &assignment, "release", None);
    }
    for room_id in rooms_to_close {
        state.close_room(&room_id, "management-release").await;
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"released": indices.len()})).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PruneHistoryRequest {
    #[serde(default)]
    status: Option<String>,
}

async fn prune_assignment_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PruneHistoryRequest>>,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let filter = body.and_then(|Json(req)| req.status);
    let filter = filter.as_deref().unwrap_or("all");
    if !matches!(filter, "all" | "failed" | "released") {
        return problem(StatusCode::BAD_REQUEST, "历史清理筛选无效");
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let before = data.assignments.len();
    data.assignments.retain(|assignment| {
        if !assignment.terminal() {
            return true;
        }
        match filter {
            "failed" => assignment.status != "failed",
            "released" => assignment.status != "released",
            _ => false,
        }
    });
    let active_ids: HashSet<String> = data
        .assignments
        .iter()
        .map(|assignment| assignment.id.clone())
        .collect();
    data.commands
        .retain(|command| !command.done || active_ids.contains(&command.assignment_id));
    let removed = before.saturating_sub(data.assignments.len());
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"removed": removed})).into_response()
}

async fn delete_assignment(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(index) = data.assignments.iter().position(|a| a.id == id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !data.assignments[index].terminal() {
        return problem(StatusCode::CONFLICT, "会话仍在运行，请先关闭后再移除记录");
    }
    data.assignments.remove(index);
    data.commands
        .retain(|command| !command.done || command.assignment_id != id);
    if let Err(error) = store.commit(data) {
        return error;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn revoke_grant(
    State(state): State<AppState>,
    Path((site, user)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !is_admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(resource) = data.resources.iter_mut().find(|r| r.id == site) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    resource.allowed_user_ids.retain(|id| id != &user);
    data.access_links
        .retain(|link| link.resource_id != site || link.user_id != user);
    let revoke: Vec<_> = data
        .assignments
        .iter()
        .enumerate()
        .filter(|(_, a)| a.resource_id == site && a.user_id == user && a.occupied())
        .map(|(i, _)| i)
        .collect();
    for index in revoke {
        retire_assignment(&state, &mut data, index, "网址使用权已收回").await;
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn release(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(index) = data
        .assignments
        .iter()
        .position(|assignment| assignment.id == id)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !owns_assignment(&state, &headers, &data, &data.assignments[index]) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if data.assignments[index].terminal() {
        return Json(data.assignments[index].clone()).into_response();
    }
    let timestamp = now();
    data.assignments[index].status = "releasing".into();
    data.assignments[index].updated_at = timestamp;
    data.assignments[index].error = None;
    for command in &mut data.commands {
        if command.assignment_id == id && command.kind == "create" {
            command.done = true;
        }
    }
    let assignment = data.assignments[index].clone();
    queue_command(&mut data, &assignment, "release", None);
    if let Some(room_id) = &assignment.room_id {
        state.close_room(room_id, "management-release").await;
    }
    if let Err(error) = store.commit(data) {
        return error;
    }
    let response = store
        .data
        .assignments
        .iter()
        .find(|assignment| assignment.id == id)
        .cloned()
        .unwrap_or(assignment);
    Json(response).into_response()
}

async fn focus(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut store = state.management.lock().await;
    let mut data = store.data.clone();
    let Some(assignment) = data
        .assignments
        .iter()
        .find(|assignment| assignment.id == id)
        .cloned()
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !owns_assignment(&state, &headers, &data, &assignment) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !assignment.occupied() {
        return problem(StatusCode::CONFLICT, "分享已结束，当前没有可定位的窗口");
    }
    queue_command(&mut data, &assignment, "focus", None);
    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"ok": true})).into_response()
}

async fn connect(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let store = state.management.lock().await;
    let Some(assignment) = store
        .data
        .assignments
        .iter()
        .find(|assignment| assignment.id == id)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !owns_assignment(&state, &headers, &store.data, assignment) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !store.data.resources.iter().any(|r| {
        r.id == assignment.resource_id
            && r.enabled
            && r.allowed_user_ids.contains(&assignment.user_id)
    }) {
        return problem(StatusCode::FORBIDDEN, "资源权限已被收回");
    }
    if assignment.status != "ready" {
        return problem(StatusCode::CONFLICT, "资源还没有准备好");
    }
    if !store
        .data
        .hosts
        .iter()
        .find(|host| host.id == assignment.host_id)
        .is_some_and(host_online)
    {
        return problem(StatusCode::CONFLICT, "资源连接已失效，主机已离线");
    }
    let Some(room_id) = &assignment.room_id else {
        return problem(StatusCode::CONFLICT, "资源连接已失效");
    };
    let rooms = state.rooms.lock().await;
    let Some(room) = rooms
        .get(room_id)
        .filter(|room| room.expires.is_none_or(|expiry| expiry > Instant::now()))
    else {
        return problem(StatusCode::CONFLICT, "资源连接已失效，请释放后重新申请");
    };
    Json(json!({
        "url": format!("{}/#room={}&token={}", state.config.public_origin, room_id, room.viewer_token),
    }))
    .into_response()
}

async fn poll_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let mut store = state.management.lock().await;
    let Some(host_id) = store.request_host_id(&state.config, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(host) = store.data.hosts.iter_mut().find(|host| host.id == host_id) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    host.last_seen = now();
    let commands: Vec<_> = store
        .data
        .commands
        .iter()
        .filter(|command| command.host_id == host_id && !command.done)
        .take(MAX_COMMANDS_PER_POLL)
        .map(|command| {
            json!({
                "id": command.id,
                "type": command.kind,
                "assignmentId": command.assignment_id,
                "url": command.url,
                "attention": command.attention,
                "error": command.error,
                "issuedAt": command.created_at,
            })
        })
        .collect();
    Json(json!({
        "hostId": host_id,
        "serverTime": now(),
        "heartbeatSeconds": ONLINE_SECONDS / 3,
        "commands": commands,
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
struct HostPoll {
    #[serde(default)]
    windows: Vec<crate::ManagedWindow>,
}

async fn poll_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HostPoll>,
) -> Response {
    let snapshot_bytes: usize = body
        .windows
        .iter()
        .map(|window| {
            window.title.len()
                + window.url.len()
                + window.state.len()
                + window.assignment_id.as_ref().map_or(0, String::len)
        })
        .sum();
    if body.windows.len() > 128
        || snapshot_bytes > 480 * 1024
        || body.windows.iter().any(|window| {
            window.title.len() > 1000
                || window.url.len() > 4096
                || window.state.len() > 80
                || window
                    .assignment_id
                    .as_ref()
                    .is_some_and(|id| id.len() > 128)
        })
    {
        return problem(StatusCode::BAD_REQUEST, "浏览器窗口状态无效");
    }
    let Some(host_id) = state
        .management
        .lock()
        .await
        .request_host_id(&state.config, &headers)
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if let Ok(mut windows) = state.managed_windows.lock() {
        windows.insert(
            host_id,
            crate::ManagedWindowSnapshot {
                observed_at: now(),
                windows: body.windows,
            },
        );
    }
    poll_get(State(state), headers).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostResult {
    command_id: String,
    assignment_id: String,
    #[serde(default)]
    ok: bool,
    status: Option<String>,
    room_id: Option<String>,
    host_token: Option<String>,
    error: Option<String>,
    #[serde(default)]
    needs_attention: bool,
}

async fn result(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HostResult>,
) -> Response {
    let mut store = state.management.lock().await;
    let Some(host_id) = store.request_host_id(&state.config, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let mut data = store.data.clone();
    let Some(command_index) = data.commands.iter().position(|command| {
        command.id == body.command_id
            && command.host_id == host_id
            && command.assignment_id == body.assignment_id
    }) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if data.commands[command_index].done {
        if body.status.as_deref() == Some("lost") {
            if let Some(assignment_index) = data.assignments.iter().position(|assignment| {
                assignment.id == body.assignment_id && assignment.host_id == host_id
            }) {
                if data.assignments[assignment_index].occupied() {
                    if let Some(room_id) = &data.assignments[assignment_index].room_id {
                        state.close_room(room_id, "host-tab-closed").await;
                    }
                    data.assignments[assignment_index].status = "failed".into();
                    data.assignments[assignment_index].room_id = None;
                    data.assignments[assignment_index].error =
                        body.error.or(Some("托管标签页已关闭".into()));
                    data.assignments[assignment_index].updated_at = now();
                    if let Err(error) = store.commit(data) {
                        return error;
                    }
                }
            }
        }
        return Json(json!({"ok": true, "duplicate": true})).into_response();
    }
    let Some(assignment_index) = data.assignments.iter().position(|assignment| {
        assignment.id == body.assignment_id && assignment.host_id == host_id
    }) else {
        if data.commands[command_index].kind == "release" {
            data.commands[command_index].done = true;
            if let Err(error) = store.commit(data) {
                return error;
            }
            return Json(json!({"ok": true})).into_response();
        }
        return StatusCode::NOT_FOUND.into_response();
    };
    if body.error.as_ref().is_some_and(|error| error.len() > 1000) {
        return problem(StatusCode::BAD_REQUEST, "错误信息过长");
    }

    let kind = data.commands[command_index].kind.clone();
    let requested_status = body.status.as_deref().unwrap_or(if body.ok {
        "ready"
    } else if body.needs_attention {
        "attention"
    } else {
        "failed"
    });
    let timestamp = now();

    if kind == "create" {
        if requested_status == "attention" {
            data.commands[command_index].attention = true;
            data.commands[command_index].error = body.error.clone();
            data.assignments[assignment_index].status = "attention".into();
            data.assignments[assignment_index].error = body.error;
            data.assignments[assignment_index].updated_at = timestamp;
        } else if requested_status == "ready" && body.ok {
            let (Some(room_id), Some(host_token)) = (&body.room_id, &body.host_token) else {
                return problem(
                    StatusCode::BAD_REQUEST,
                    "ready 状态需要 roomId 和 hostToken",
                );
            };
            let rooms = state.rooms.lock().await;
            if !rooms.get(room_id).is_some_and(|room| {
                room.management_host.as_deref() == Some(host_id.as_str())
                    && matches_secret(host_token, &room.host_token)
            }) {
                return problem(StatusCode::FORBIDDEN, "分享房间归属校验失败");
            }
            if data.assignments.iter().any(|assignment| {
                assignment.id != body.assignment_id
                    && assignment.room_id.as_ref() == Some(room_id)
                    && assignment.occupied()
            }) {
                return problem(StatusCode::CONFLICT, "分享房间已被其他分配占用");
            }
            if data.assignments[assignment_index].status == "releasing"
                || data.assignments[assignment_index].terminal()
            {
                drop(rooms);
                state.close_room(room_id, "late-create-result").await;
                data.commands[command_index].done = true;
            } else {
                data.assignments[assignment_index].room_id = Some(room_id.clone());
                data.assignments[assignment_index].status = "ready".into();
                data.assignments[assignment_index].error = None;
                data.assignments[assignment_index].updated_at = timestamp;
                data.commands[command_index].done = true;
                data.commands[command_index].attention = false;
                data.commands[command_index].error = None;
            }
        } else {
            retire_assignment(
                &state,
                &mut data,
                assignment_index,
                body.error.as_deref().unwrap_or("主机无法启动资源"),
            )
            .await;
            data.commands[command_index].attention = false;
        }
    } else if kind == "focus" {
        data.commands[command_index].done = true;
        data.commands[command_index].error = if body.ok || requested_status == "focused" {
            None
        } else {
            body.error.or(Some("托管窗口无法定位".into()))
        };
    } else if kind == "release" {
        if body.ok || requested_status == "released" {
            if let Some(room_id) = &data.assignments[assignment_index].room_id {
                state.close_room(room_id, "host-released").await;
            }
            // Cleanup must not erase the failure a polling URL needs to report.
            if data.assignments[assignment_index].status != "failed" {
                data.assignments[assignment_index].status = "released".into();
                data.assignments[assignment_index].error = None;
            }
            data.assignments[assignment_index].room_id = None;
            data.assignments[assignment_index].updated_at = timestamp;
            data.commands[command_index].done = true;
            data.commands[command_index].error = None;
        } else {
            let error = body
                .error
                .or(Some("主机清理标签页失败，服务会继续重试".into()));
            if data.assignments[assignment_index].status != "failed" {
                data.assignments[assignment_index].status = "releasing".into();
                data.assignments[assignment_index].error = error.clone();
                data.assignments[assignment_index].updated_at = timestamp;
            }
            data.commands[command_index].error = error;
        }
    } else {
        return problem(StatusCode::BAD_REQUEST, "未知主机命令");
    }

    if let Err(error) = store.commit(data) {
        return error;
    }
    Json(json!({"ok": true})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assignment(id: &str, status: &str, timestamp: u64) -> Assignment {
        Assignment {
            id: id.into(),
            user_id: "user".into(),
            resource_id: "resource".into(),
            host_id: "host".into(),
            status: status.into(),
            room_id: None,
            error: None,
            created_at: timestamp,
            updated_at: timestamp,
        }
    }

    #[test]
    fn history_pruning_keeps_active_state_and_bounds_recent_records() {
        let timestamp = now();
        let mut data = Data::default();
        data.assignments
            .push(assignment("active", "ready", timestamp));
        for index in 0..(MAX_ASSIGNMENT_HISTORY + 32) {
            data.assignments.push(assignment(
                &format!("released-{index}"),
                "released",
                timestamp,
            ));
        }
        data.assignments.push(assignment(
            "old",
            "failed",
            timestamp - HISTORY_RETENTION_SECONDS - 1,
        ));
        prune_history(&mut data);

        assert!(data.assignments.iter().any(|item| item.id == "active"));
        assert!(!data.assignments.iter().any(|item| item.id == "old"));
        assert!(data.assignments.len() <= MAX_ASSIGNMENT_HISTORY);
    }

    #[test]
    fn release_cleanup_expires_even_when_host_is_still_online() {
        let timestamp = now();
        let mut data = Data::default();
        data.hosts.push(Identity {
            id: "host".into(),
            name: "Host".into(),
            token: random_token(),
            last_seen: timestamp,
            launch_path: None,
            launch_args: Vec::new(),
            last_launch_at: 0,
            local_managed: false,
            ant_profile: None,
            ant_automation: None,
        });
        let resource = Resource {
            id: "resource".into(),
            name: "Site".into(),
            host_id: "host".into(),
            url: "https://example.test".into(),
            capacity: 1,
            enabled: true,
            allowed_user_ids: vec!["user".into()],
            ant_automation: None,
        };
        data.assignments.push(assignment(
            "assignment",
            "releasing",
            timestamp - START_TIMEOUT_SECONDS - 1,
        ));
        data.assignments[0].room_id = Some("room".into());
        data.commands.push(Command {
            id: "command".into(),
            kind: "release".into(),
            assignment_id: "assignment".into(),
            host_id: "host".into(),
            url: None,
            done: false,
            attention: false,
            error: None,
            created_at: timestamp - START_TIMEOUT_SECONDS - 1,
        });

        assert!(!expire_stale_cleanup(&mut data, "user", &resource).is_empty());
        assert_eq!(data.assignments[0].status, "failed");
        assert!(data.commands[0].done);
    }
}
