use reqwest::{Client, Method};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(target_os = "macos")]
use std::env;
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Settings {
    pub port: u16,
    pub api_key: String,
    pub executable_path: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            port: 19876,
            api_key: String::new(),
            executable_path: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profile {
    pub profile_id: String,
    pub profile_name: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub user_data_dir: String,
}

#[derive(Clone, Default)]
pub(crate) struct ProfileCreateInput {
    pub profile_name: String,
    pub core_id: String,
    pub restore_last_session: String,
    pub fingerprint_args: Vec<String>,
    pub proxy_id: String,
    pub proxy_config: String,
    pub memory_limit_mb: u32,
    pub launch_args: Vec<String>,
    pub tags: Vec<String>,
    pub keywords: Vec<String>,
    pub group_id: String,
    pub launch_code: String,
}

#[derive(Clone)]
pub(crate) struct CreatedProfile {
    pub profile: Profile,
    pub launch_code: String,
}

#[derive(Debug, Clone)]
pub(crate) enum CreateError {
    BadRequest(String),
    Conflict(String),
    Upstream(String),
}

#[derive(Debug, Clone)]
pub(crate) enum DeleteError {
    NotFound(String),
    Conflict(String),
    Upstream(String),
}

#[derive(Debug, Clone)]
pub(crate) enum AutomationError {
    BadRequest(String),
    Upstream(String),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutomationScript {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(rename = "type")]
    pub script_type: String,
    pub status: String,
    pub tags: Vec<String>,
    pub param_keys: Vec<String>,
    pub has_default_params: bool,
    pub updated_at: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutomationRunRecord {
    #[serde(default)]
    pub id: String,
    pub script_id: String,
    #[serde(default)]
    pub script_name: String,
    #[serde(default)]
    pub script_type: String,
    pub status: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub finished_at: String,
    #[serde(default)]
    pub duration_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxyOption {
    pub proxy_id: String,
    pub proxy_name: String,
    pub group_name: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupOption {
    pub group_id: String,
    pub group_name: String,
    pub parent_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CoreOption {
    pub core_id: String,
    pub core_name: String,
    pub is_default: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogOptions {
    pub available: bool,
    pub proxies: Vec<ProxyOption>,
    pub groups: Vec<GroupOption>,
    pub cores: Vec<CoreOption>,
}

pub(crate) fn valid_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub(crate) fn valid_launch_code(code: &str) -> bool {
    (4..=32).contains(&code.len())
        && code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub(crate) fn valid_script_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

fn truncate_text(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub(crate) fn discover_executable() -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let script = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($root in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
  foreach ($app in Get-ItemProperty $root -ErrorAction SilentlyContinue) {
    if (($app.DisplayName -like 'Ant Browser*' -or $app.DisplayName -like 'AntBrowser*') -and $app.InstallLocation) {
      $exe = Join-Path $app.InstallLocation 'ant-chrome.exe'
      if (Test-Path -LiteralPath $exe -PathType Leaf) { ConvertTo-Json -Compress ([string]$exe); exit }
    }
  }
}
$proc = Get-Process -Name 'ant-chrome' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
if ($proc -and (Test-Path -LiteralPath $proc.Path -PathType Leaf)) {
  ConvertTo-Json -Compress ([string]$proc.Path)
}
"#;
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000)
            .output()
            .ok()?;
        serde_json::from_slice::<String>(&output.stdout).ok()
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        {
            let mut candidates = vec![
                PathBuf::from("/Applications/AntBrowser.app/Contents/MacOS/ant-chrome"),
                PathBuf::from(
                    "/Applications/AntBrowser-1.8.0-macos-arm64.app/Contents/MacOS/ant-chrome",
                ),
            ];
            if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
                candidates.push(home.join("Applications/AntBrowser.app/Contents/MacOS/ant-chrome"));
                candidates.push(home.join(
                    "Applications/AntBrowser-1.8.0-macos-arm64.app/Contents/MacOS/ant-chrome",
                ));
            }
            for root in [
                Some(PathBuf::from("/Applications")),
                env::var_os("HOME")
                    .map(PathBuf::from)
                    .map(|home| home.join("Applications")),
            ]
            .into_iter()
            .flatten()
            {
                let Ok(entries) = fs::read_dir(root) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    let name = path
                        .file_name()
                        .and_then(|value| value.to_str())
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if path.extension().and_then(|value| value.to_str()) == Some("app")
                        && (name.contains("antbrowser") || name.contains("ant browser"))
                    {
                        candidates.push(path.join("Contents/MacOS/ant-chrome"));
                    }
                }
            }
            candidates
                .into_iter()
                .find(|path| path.is_file())
                .map(|path| path.to_string_lossy().into_owned())
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }
}

fn resolve_executable(path: &str) -> Option<PathBuf> {
    let path = PathBuf::from(path.trim());
    if path.is_file() {
        return Some(path);
    }
    #[cfg(target_os = "macos")]
    if path.is_dir() {
        let bundled = path.join("Contents/MacOS/ant-chrome");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    None
}

pub(crate) fn valid_executable_path(path: &str) -> bool {
    resolve_executable(path).is_some()
}

fn configured_executable(settings: &Settings) -> Option<PathBuf> {
    settings
        .executable_path
        .as_deref()
        .and_then(resolve_executable)
        .or_else(|| discover_executable().map(PathBuf::from))
}

pub(crate) struct Api {
    client: Client,
    settings: Settings,
}

impl Api {
    pub fn new(settings: &Settings) -> Result<Self, String> {
        if settings.port == 0 {
            return Err("AntBrowser API 端口无效".into());
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(50))
            .build()
            .map_err(|_| "无法初始化 AntBrowser 连接")?;
        Ok(Self {
            client,
            settings: settings.clone(),
        })
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut request = self.client.request(
            method,
            format!("http://127.0.0.1:{}{path}", self.settings.port),
        );
        if !self.settings.api_key.is_empty() {
            request = request.header("X-Ant-Api-Key", &self.settings.api_key);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| "无法连接 AntBrowser，请检查它是否运行及 API 端口是否正确")?;
        let status = response.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err("AntBrowser 拒绝访问，请检查 API 密钥".into());
        }
        // Profile listings can include proxy credentials. Never forward raw bodies or errors.
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "AntBrowser 响应读取失败")?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("AntBrowser 响应过大".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "AntBrowser 返回了无效响应，请检查 API 端口")?;
        if !status.is_success() || value["ok"] == false {
            return Err(match status.as_u16() {
                404 => "AntBrowser 环境不存在，请重新读取环境列表".into(),
                _ => format!(
                    "AntBrowser 操作失败（HTTP {}），请检查 Ant 的运行日志",
                    status.as_u16()
                ),
            });
        }
        Ok(value)
    }

    pub async fn profiles(&self) -> Result<Vec<Profile>, String> {
        let result = self.request(Method::GET, "/api/profiles", None).await?;
        let profiles: Vec<Profile> = serde_json::from_value(result["items"].clone())
            .map_err(|_| "AntBrowser 环境列表格式不受支持")?;
        if profiles.iter().any(|p| !valid_profile_id(&p.profile_id)) {
            return Err("AntBrowser 返回了无效环境 ID".into());
        }
        Ok(profiles)
    }

    pub async fn create_profile(
        &self,
        input: &ProfileCreateInput,
    ) -> Result<CreatedProfile, CreateError> {
        self.ensure_app().await.map_err(CreateError::Upstream)?;
        let mut profile_body = serde_json::Map::new();
        profile_body.insert("profileName".into(), json!(input.profile_name));
        if !input.core_id.is_empty() {
            profile_body.insert("coreId".into(), json!(input.core_id));
        }
        if !input.restore_last_session.is_empty() {
            profile_body.insert(
                "restoreLastSession".into(),
                json!(input.restore_last_session),
            );
        }
        if !input.fingerprint_args.is_empty() {
            profile_body.insert("fingerprintArgs".into(), json!(input.fingerprint_args));
        }
        if !input.proxy_id.is_empty() {
            profile_body.insert("proxyId".into(), json!(input.proxy_id));
        }
        if !input.proxy_config.is_empty() {
            profile_body.insert("proxyConfig".into(), json!(input.proxy_config));
        }
        if input.memory_limit_mb > 0 {
            profile_body.insert("memoryLimitMb".into(), json!(input.memory_limit_mb));
        }
        if !input.launch_args.is_empty() {
            profile_body.insert("launchArgs".into(), json!(input.launch_args));
        }
        if !input.tags.is_empty() {
            profile_body.insert("tags".into(), json!(input.tags));
        }
        if !input.keywords.is_empty() {
            profile_body.insert("keywords".into(), json!(input.keywords));
        }
        if !input.group_id.is_empty() {
            profile_body.insert("groupId".into(), json!(input.group_id));
        }
        let mut payload = serde_json::Map::new();
        payload.insert("profile".into(), Value::Object(profile_body));
        if !input.launch_code.is_empty() {
            payload.insert("launchCode".into(), json!(input.launch_code));
        }
        payload.insert("autoLaunch".into(), json!(false));

        let mut request = self.client.request(
            Method::POST,
            format!("http://127.0.0.1:{}/api/profiles", self.settings.port),
        );
        if !self.settings.api_key.is_empty() {
            request = request.header("X-Ant-Api-Key", &self.settings.api_key);
        }
        request = request.json(&Value::Object(payload));
        let mut response = request.send().await.map_err(|_| {
            CreateError::Upstream("无法连接 AntBrowser，请检查它是否运行及 API 端口是否正确".into())
        })?;
        let status = response.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(CreateError::Upstream(
                "AntBrowser 拒绝访问，请检查 API 密钥".into(),
            ));
        }
        // Never forward raw upstream bodies or errors; they may include proxy credentials.
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| CreateError::Upstream("AntBrowser 响应读取失败".into()))?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(CreateError::Upstream("AntBrowser 响应过大".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
            CreateError::Upstream("AntBrowser 返回了无效响应，请检查 API 端口".into())
        })?;
        if !status.is_success() || value["ok"] == false {
            return Err(match status.as_u16() {
                400 => CreateError::BadRequest(
                    "AntBrowser 拒绝创建实例（HTTP 400），请检查名称、代理 ID、启动码或参数配置"
                        .into(),
                ),
                404 | 405 => CreateError::Upstream(
                    "当前 AntBrowser 版本不支持通过 API 创建实例，请升级 AntBrowser".into(),
                ),
                409 => CreateError::Conflict(
                    "AntBrowser 实例创建冲突（HTTP 409），可能是启动码已被占用或实例数量已达上限"
                        .into(),
                ),
                503 => CreateError::Upstream(
                    "AntBrowser 实例服务暂不可用（HTTP 503），请稍后重试".into(),
                ),
                code => CreateError::Upstream(format!(
                    "AntBrowser 创建实例失败（HTTP {code}），请检查 Ant 的运行日志"
                )),
            });
        }
        let mut profile = serde_json::from_value::<Profile>(value["profile"].clone())
            .ok()
            .unwrap_or_else(|| Profile {
                profile_id: value["profileId"].as_str().unwrap_or_default().into(),
                profile_name: value["profileName"].as_str().unwrap_or_default().into(),
                running: false,
                user_data_dir: String::new(),
            });
        if !valid_profile_id(&profile.profile_id) {
            return Err(CreateError::Upstream(
                "AntBrowser 返回了无效的新实例 ID".into(),
            ));
        }
        if profile.profile_name.trim().is_empty() {
            profile.profile_name = input.profile_name.clone();
        }
        let launch_code = value["launchCode"]
            .as_str()
            .or_else(|| value["profile"]["launchCode"].as_str())
            .unwrap_or_default()
            .trim()
            .to_owned();
        Ok(CreatedProfile {
            profile,
            launch_code,
        })
    }

    async fn send_profile_control(
        &self,
        method: Method,
        path: &str,
    ) -> Result<(u16, Value), DeleteError> {
        let mut request = self.client.request(
            method,
            format!("http://127.0.0.1:{}{path}", self.settings.port),
        );
        if !self.settings.api_key.is_empty() {
            request = request.header("X-Ant-Api-Key", &self.settings.api_key);
        }
        let mut response = request.send().await.map_err(|_| {
            DeleteError::Upstream("无法连接 AntBrowser，请检查它是否运行及 API 端口是否正确".into())
        })?;
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return Err(DeleteError::Upstream(
                "AntBrowser 拒绝访问，请检查 API 密钥".into(),
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| DeleteError::Upstream("AntBrowser 响应读取失败".into()))?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(DeleteError::Upstream("AntBrowser 响应过大".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
            DeleteError::Upstream("AntBrowser 返回了无效响应，请检查 API 端口".into())
        })?;
        Ok((status, value))
    }

    pub async fn delete_profile(
        &self,
        profile_id: &str,
        stop_if_running: bool,
    ) -> Result<(), DeleteError> {
        if !valid_profile_id(profile_id) {
            return Err(DeleteError::NotFound("AntBrowser 实例 ID 无效".into()));
        }
        self.ensure_app().await.map_err(DeleteError::Upstream)?;
        let delete_path = format!("/api/profiles/{profile_id}");
        let (mut status, mut value) = self
            .send_profile_control(Method::DELETE, &delete_path)
            .await?;

        if status == 409 && stop_if_running {
            let stop_path = format!("/api/profiles/{profile_id}/stop");
            let (stop_status, stop_value) =
                self.send_profile_control(Method::POST, &stop_path).await?;
            if !(200..300).contains(&stop_status) || stop_value["ok"] == false {
                return Err(match stop_status {
                    404 => DeleteError::NotFound("AntBrowser 实例不存在，请刷新环境列表".into()),
                    405 => DeleteError::Upstream(
                        "当前 AntBrowser 版本不支持通过 API 停止实例，请先在 AntBrowser 中手动停止"
                            .into(),
                    ),
                    503 => DeleteError::Upstream(
                        "AntBrowser 运行态控制暂不可用，请先在 AntBrowser 中手动停止该实例".into(),
                    ),
                    code => DeleteError::Upstream(format!(
                        "停止运行中的 AntBrowser 实例失败（HTTP {code}），请先在 AntBrowser 中手动停止"
                    )),
                });
            }
            for attempt in 0..3 {
                if attempt > 0 {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                let reply = self
                    .send_profile_control(Method::DELETE, &delete_path)
                    .await?;
                status = reply.0;
                value = reply.1;
                if status != 409 {
                    break;
                }
            }
        }

        if !(200..300).contains(&status) || value["ok"] == false {
            return Err(match status {
                404 => DeleteError::NotFound("AntBrowser 实例不存在，请刷新环境列表".into()),
                405 => DeleteError::Upstream(
                    "当前 AntBrowser 版本不支持通过 API 删除实例，请升级 AntBrowser".into(),
                ),
                409 => DeleteError::Conflict(
                    "该 AntBrowser 实例正在运行，请先停止该实例或确认强制停止后再删除".into(),
                ),
                503 => DeleteError::Upstream(
                    "AntBrowser 实例服务暂不可用（HTTP 503），请稍后重试".into(),
                ),
                code => DeleteError::Upstream(format!(
                    "AntBrowser 删除实例失败（HTTP {code}），请检查 Ant 的运行日志"
                )),
            });
        }
        Ok(())
    }

    async fn send_automation_request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<(u16, Value), AutomationError> {
        let mut request = self
            .client
            .request(
                method,
                format!("http://127.0.0.1:{}{path}", self.settings.port),
            )
            .timeout(timeout);
        if !self.settings.api_key.is_empty() {
            request = request.header("X-Ant-Api-Key", &self.settings.api_key);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let mut response = request.send().await.map_err(|error| {
            if error.is_timeout() {
                AutomationError::Upstream("AntBrowser 自动化脚本执行超时，请检查运行日志".into())
            } else {
                AutomationError::Upstream(
                    "无法连接 AntBrowser，请检查它是否运行及 API 端口是否正确".into(),
                )
            }
        })?;
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return Err(AutomationError::Upstream(
                "AntBrowser 拒绝访问，请检查 API 密钥".into(),
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| AutomationError::Upstream("AntBrowser 响应读取失败".into()))?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(AutomationError::Upstream("AntBrowser 响应过大".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
            AutomationError::Upstream("AntBrowser 返回了无效响应，请检查 API 端口".into())
        })?;
        Ok((status, value))
    }

    pub async fn automation_scripts(&self) -> Result<Vec<AutomationScript>, AutomationError> {
        let (status, value) = self
            .send_automation_request(
                Method::GET,
                "/api/automation/scripts",
                None,
                Duration::from_secs(15),
            )
            .await?;
        if !(200..300).contains(&status) || value["ok"] == false {
            return Err(match status {
                404 | 405 => AutomationError::Upstream(
                    "当前 AntBrowser 版本不支持自动化脚本 API，请升级 AntBrowser".into(),
                ),
                503 => AutomationError::Upstream(
                    "AntBrowser 自动化脚本能力未启用，请在 AntBrowser 中启用自动化功能".into(),
                ),
                code => AutomationError::Upstream(format!(
                    "读取 AntBrowser 自动化脚本列表失败（HTTP {code}）"
                )),
            });
        }
        let items = value["data"]["items"]
            .as_array()
            .or_else(|| value["items"].as_array())
            .ok_or_else(|| {
                AutomationError::Upstream("AntBrowser 自动化脚本列表格式不受支持".into())
            })?;
        let mut scripts = Vec::with_capacity(items.len());
        for item in items {
            let id = item["id"].as_str().unwrap_or_default().trim();
            if !valid_script_id(id) {
                continue;
            }
            // Expose parameter key names only so default credential values stay in AntBrowser.
            let mut param_keys: Vec<String> = item["params"]
                .as_object()
                .map(|obj| obj.keys().cloned().collect())
                .unwrap_or_default();
            param_keys.sort();
            let has_default_params = !param_keys.is_empty();
            let tags = item["tags"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            scripts.push(AutomationScript {
                id: id.to_owned(),
                name: item["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(id)
                    .to_owned(),
                description: truncate_text(item["description"].as_str().unwrap_or_default(), 240),
                script_type: item["type"].as_str().unwrap_or_default().trim().to_owned(),
                status: item["status"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_owned(),
                tags,
                param_keys,
                has_default_params,
                updated_at: item["updatedAt"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_owned(),
            });
        }
        Ok(scripts)
    }

    pub async fn automation_runs(
        &self,
        limit: usize,
    ) -> Result<Vec<AutomationRunRecord>, AutomationError> {
        let limit = limit.clamp(1, 50);
        let (status, value) = self
            .send_automation_request(
                Method::GET,
                &format!("/api/automation/scripts/runs?limit={limit}"),
                None,
                Duration::from_secs(15),
            )
            .await?;
        if !(200..300).contains(&status) || value["ok"] == false {
            return Err(match status {
                404 | 405 => {
                    AutomationError::Upstream("当前 AntBrowser 版本不支持查询自动化脚本记录".into())
                }
                503 => AutomationError::Upstream("AntBrowser 自动化脚本能力未启用".into()),
                code => AutomationError::Upstream(format!(
                    "读取 AntBrowser 自动化运行记录失败（HTTP {code}）"
                )),
            });
        }
        let items = value["data"]["items"]
            .as_array()
            .or_else(|| value["items"].as_array())
            .ok_or_else(|| {
                AutomationError::Upstream("AntBrowser 自动化运行记录格式不受支持".into())
            })?;
        Ok(items.iter().map(parse_automation_run_record).collect())
    }

    pub async fn run_automation_script(
        &self,
        profile_id: &str,
        script_id: &str,
        params: Option<&Value>,
        timeout_ms: u32,
    ) -> Result<AutomationRunRecord, AutomationError> {
        if !valid_profile_id(profile_id) || !valid_script_id(script_id) {
            return Err(AutomationError::BadRequest(
                "Ant 实例 ID 或自动化脚本 ID 无效".into(),
            ));
        }
        self.ensure_app().await.map_err(AutomationError::Upstream)?;
        let effective_timeout_ms = if timeout_ms == 0 {
            120_000
        } else {
            timeout_ms.clamp(1_000, 1_800_000)
        };
        let mut payload = serde_json::Map::new();
        payload.insert("scriptId".into(), json!(script_id));
        payload.insert("selector".into(), json!({ "profileId": profile_id }));
        payload.insert("useScriptSelector".into(), json!(false));
        if let Some(params) = params {
            payload.insert("params".into(), params.clone());
            payload.insert("useScriptParams".into(), json!(false));
        } else {
            payload.insert("useScriptParams".into(), json!(true));
        }
        payload.insert("timeoutMs".into(), json!(effective_timeout_ms));

        let http_timeout = Duration::from_millis(u64::from(effective_timeout_ms) + 15_000);
        let (status, value) = self
            .send_automation_request(
                Method::POST,
                "/api/automation/scripts/run",
                Some(&Value::Object(payload)),
                http_timeout,
            )
            .await?;
        if !(200..300).contains(&status) || value["ok"] == false {
            return Err(match status {
                400 => AutomationError::BadRequest(
                    "AntBrowser 拒绝执行该脚本（HTTP 400），请检查脚本 ID、参数或超时设置".into(),
                ),
                404 | 405 => AutomationError::Upstream(
                    "当前 AntBrowser 版本不支持通过 API 执行自动化脚本，请升级 AntBrowser".into(),
                ),
                503 => AutomationError::Upstream(
                    "AntBrowser 自动化脚本能力未启用，请在 AntBrowser 中启用自动化功能".into(),
                ),
                code => AutomationError::Upstream(format!(
                    "AntBrowser 自动化脚本执行失败（HTTP {code}），请检查 Ant 的自动化运行日志"
                )),
            });
        }
        let run_node = &value["data"]["run"];
        let mut record = if run_node.is_object() {
            parse_automation_run_record(run_node)
        } else {
            AutomationRunRecord {
                id: String::new(),
                script_id: script_id.to_owned(),
                script_name: String::new(),
                script_type: String::new(),
                status: value["status"].as_str().unwrap_or("success").to_owned(),
                summary: truncate_text(
                    value["data"]["summary"]
                        .as_str()
                        .or_else(|| value["message"].as_str())
                        .unwrap_or_default(),
                    400,
                ),
                error: String::new(),
                started_at: String::new(),
                finished_at: String::new(),
                duration_ms: 0,
            }
        };
        if record.script_id.is_empty() {
            record.script_id = script_id.to_owned();
        }
        if record.summary.is_empty()
            && let Some(summary) = value["data"]["summary"].as_str()
        {
            record.summary = truncate_text(summary, 400);
        }
        Ok(record)
    }

    pub async fn try_register_persistent_extension(&self, profile: &Profile, extension: &Path) {
        #[cfg(target_os = "macos")]
        {
            let _ = extension;
            if let Err(error) = self.clear_persistent_extension(profile).await {
                eprintln!("AntBrowser macOS persistent extension cleanup skipped: {error}");
            }
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(error) = self.register_persistent_extension(profile, extension).await {
            eprintln!("AntBrowser pre-automation extension registration skipped: {error}");
        }
    }

    async fn ensure_app(&self) -> Result<(), String> {
        static APP_START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _launch = APP_START.lock().await;
        // A successful HTTP connection (including an auth error) must never spawn another app.
        if self
            .client
            .get(format!(
                "http://127.0.0.1:{}/api/health",
                self.settings.port
            ))
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .is_ok()
        {
            return Ok(());
        }
        let path = configured_executable(&self.settings)
            .ok_or("AntBrowser 未运行，请启动它或在连接设置中配置程序路径")?;
        let mut command = std::process::Command::new(&path);
        if let Some(parent) = path.parent() {
            command.current_dir(parent);
        }
        command
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command
            .spawn()
            .map_err(|_| "启动 AntBrowser 失败，请检查程序路径")?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        for _ in 0..40 {
            if self
                .client
                .get(format!(
                    "http://127.0.0.1:{}/api/health",
                    self.settings.port
                ))
                .timeout(Duration::from_millis(500))
                .send()
                .await
                .is_ok()
            {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err("AntBrowser 启动后 API 未就绪，请检查端口或桌面登录状态".into())
    }

    pub async fn initialize(
        &self,
        profile_id: &str,
        extension: PathBuf,
        startup: &str,
    ) -> Result<(), String> {
        self.ensure_app().await?;
        let status = self
            .request(
                Method::GET,
                &format!("/api/profiles/{profile_id}/status"),
                None,
            )
            .await?;
        let running = status["running"] == true;
        let profile =
            if let Ok(profile) = serde_json::from_value::<Profile>(status["profile"].clone()) {
                profile
            } else {
                self.profiles()
                    .await?
                    .into_iter()
                    .find(|profile| profile.profile_id == profile_id)
                    .ok_or("AntBrowser 未返回目标环境信息")?
            };
        #[cfg(target_os = "macos")]
        {
            // AntBrowser's non-Windows persistent CRX installer invokes Chrome
            // with `--install-extension` and no external-extension registry,
            // which blocks startup for 20s and times out on macOS Chrome.
            // Remove any stale Share My Window persistent binding here so the
            // profile launches promptly, then load the unpacked extension over
            // CDP below.
            if let Err(error) = self.clear_persistent_extension(&profile).await {
                eprintln!("AntBrowser macOS persistent extension cleanup deferred: {error}");
            }
        }
        #[cfg(not(target_os = "macos"))]
        if running {
            // Keep the extension available for the next profile restart too.
            // Ant may keep app.db locked while the profile is open; the
            // running browser can still be repaired through CDP below.
            if let Err(error) = self
                .register_persistent_extension(&profile, &extension)
                .await
            {
                eprintln!("AntBrowser persistent extension registration deferred: {error}");
            }
        } else {
            self.register_persistent_extension(&profile, &extension)
                .await?;
        }
        match self
            .initialize_running(profile_id, extension.clone(), startup, running)
            .await
        {
            Ok(()) => Ok(()),
            Err(error) if running => {
                #[cfg(target_os = "macos")]
                {
                    Err(format!(
                        "Ant 环境已在运行，但共享扩展未启用：{error}。为避免关闭当前窗口，服务不会自动重启环境；请在 AntBrowser 中关闭该环境后重试，由服务重新拉起并加载共享扩展"
                    ))
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err(format!(
                        "Ant 环境已在运行，但共享扩展未启用：{error}。为避免关闭当前窗口，服务不会自动重启环境；请在 AntBrowser 中为该环境启用共享扩展后重试"
                    ))
                }
            }
            Err(error) => Err(error),
        }
    }

    #[cfg(not(target_os = "macos"))]
    async fn register_persistent_extension(
        &self,
        profile: &Profile,
        extension: &Path,
    ) -> Result<(), String> {
        let executable = configured_executable(&self.settings)
            .ok_or("AntBrowser 程序路径无效，无法注册托管扩展")?
            .to_string_lossy()
            .into_owned();
        let data_root = profile_data_root(profile, &executable)?;
        let database = data_root.join("app.db");
        let profile_id = profile.profile_id.clone();
        let extension = extension.to_owned();
        tokio::task::spawn_blocking(move || {
            register_extension_in_database(&database, &profile_id, &extension)
        })
        .await
        .map_err(|_| "AntBrowser 扩展注册任务失败".to_string())?
    }

    #[cfg(target_os = "macos")]
    async fn clear_persistent_extension(&self, profile: &Profile) -> Result<(), String> {
        let executable = configured_executable(&self.settings)
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        let data_root = profile_data_root(profile, &executable)?;
        let database = data_root.join("app.db");
        let profile_id = profile.profile_id.clone();
        tokio::task::spawn_blocking(move || {
            clear_managed_extension_in_database(&database, &profile_id)
        })
        .await
        .map_err(|_| "AntBrowser 扩展清理任务失败".to_string())?
    }

    async fn initialize_running(
        &self,
        profile_id: &str,
        extension: PathBuf,
        startup: &str,
        running: bool,
    ) -> Result<(), String> {
        let mut body = json!({"selector":{"profileId": profile_id}, "timeoutMs":45000});
        if !running {
            let launch_args = vec![
                "--enable-unsafe-extension-debugging",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
            ]
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>();
            body["launchArgs"] = json!(launch_args);
            body["startUrls"] = json!([startup]);
            body["skipDefaultStartUrls"] = json!(true);
        }
        let result = self
            .request(Method::POST, "/api/runtime/session", Some(body))
            .await?;
        if result["profileId"].as_str() != Some(profile_id) {
            return Err("AntBrowser 返回了其他环境，已中止接入".into());
        }
        if result["ready"] != true || result["debugReady"] != true {
            return Err("AntBrowser 环境启动超时，请检查环境运行状态后重试".into());
        }
        let port = result["debugPort"]
            .as_u64()
            .filter(|p| *p > 0 && *p <= u16::MAX as u64)
            .ok_or("AntBrowser 未返回有效的环境调试端口")? as u16;
        // Do not use the shared cdpUrl: Ant switches its active target between profiles.
        let version = self
            .client
            .get(format!("http://127.0.0.1:{port}/json/version"))
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| "无法连接 AntBrowser 环境调试端口")?
            .json::<Value>()
            .await
            .map_err(|_| "AntBrowser 调试信息无效")?;
        let endpoint = version["webSocketDebuggerUrl"]
            .as_str()
            .ok_or("AntBrowser 未提供调试连接")?;
        let url = url::Url::parse(endpoint).map_err(|_| "AntBrowser 调试连接无效")?;
        if url.scheme() != "ws"
            || !matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
            || url.port_or_known_default() != Some(port)
            || !url.path().starts_with("/devtools/browser/")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("AntBrowser 调试连接必须属于当前本机环境".into());
        }
        tokio::time::timeout(
            Duration::from_secs(20),
            crate::browsers::enable_persistent_extension_at(port, url.path(), extension),
        )
        .await
        .map_err(|_| "AntBrowser 共享扩展初始化超时".to_string())?
        .map_err(|error| {
            if running {
                format!("Ant 环境正在运行但扩展尚未启用：{error}")
            } else {
                format!("AntBrowser 无法加载共享扩展：{error}")
            }
        })
    }
}

fn parse_automation_run_record(node: &Value) -> AutomationRunRecord {
    AutomationRunRecord {
        id: node["id"].as_str().unwrap_or_default().trim().to_owned(),
        script_id: node["scriptId"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        script_name: node["scriptName"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        script_type: node["scriptType"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        status: node["status"]
            .as_str()
            .unwrap_or("unknown")
            .trim()
            .to_owned(),
        summary: truncate_text(node["summary"].as_str().unwrap_or_default(), 400),
        error: truncate_text(node["error"].as_str().unwrap_or_default(), 400),
        started_at: node["startedAt"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        finished_at: node["finishedAt"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned(),
        duration_ms: node["durationMs"].as_u64().unwrap_or(0),
    }
}

fn profile_data_root(profile: &Profile, executable: &str) -> Result<PathBuf, String> {
    if !profile.user_data_dir.trim().is_empty() {
        let candidate = PathBuf::from(profile.user_data_dir.trim());
        if candidate.is_absolute() {
            if let Some(root) = candidate.parent() {
                if root.join("app.db").is_file() {
                    return Ok(root.to_owned());
                }
            }
        }
        #[cfg(target_os = "macos")]
        if !candidate.is_absolute() {
            if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
                let root = macos_data_root(&home);
                if root.join("app.db").is_file() {
                    return Ok(root);
                }
            }
        }
    }
    let install_root = Path::new(executable)
        .parent()
        .ok_or("AntBrowser 程序目录无效")?;
    let data_root = install_root.join("data");
    if data_root.join("app.db").is_file() {
        Ok(data_root)
    } else {
        Err("找不到 AntBrowser 数据库 app.db，请检查安装路径".into())
    }
}

#[cfg(target_os = "macos")]
fn macos_data_root(home: &Path) -> PathBuf {
    home.join("Library/Application Support/ant-browser/data")
}

fn locate_database(settings: &Settings, known_profiles: &[Profile]) -> Option<PathBuf> {
    for profile in known_profiles {
        let dir = profile.user_data_dir.trim();
        if !dir.is_empty() {
            let candidate = PathBuf::from(dir);
            if candidate.is_absolute()
                && let Some(root) = candidate.parent()
            {
                let db = root.join("app.db");
                if db.is_file() {
                    return Some(db);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        let db = macos_data_root(&home).join("app.db");
        if db.is_file() {
            return Some(db);
        }
    }
    if let Some(executable) = configured_executable(settings)
        && let Some(install_root) = executable.parent()
    {
        let db = install_root.join("data").join("app.db");
        if db.is_file() {
            return Some(db);
        }
    }
    None
}

pub(crate) fn read_catalog(settings: &Settings, known_profiles: &[Profile]) -> CatalogOptions {
    let Some(database) = locate_database(settings, known_profiles) else {
        return CatalogOptions::default();
    };
    read_catalog_from_database(&database).unwrap_or_default()
}

fn read_catalog_from_database(database: &Path) -> Result<CatalogOptions, String> {
    let database = database
        .canonicalize()
        .map_err(|_| "AntBrowser 数据库不存在")?;
    let connection = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "无法只读打开 AntBrowser 数据库")?;
    let _ = connection.busy_timeout(Duration::from_secs(2));
    Ok(CatalogOptions {
        available: true,
        proxies: read_proxy_options(&connection),
        groups: read_group_options(&connection),
        cores: read_core_options(&connection),
    })
}

fn table_exists(connection: &Connection, name: &str) -> bool {
    connection
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![name],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .is_some()
}

fn read_proxy_options(connection: &Connection) -> Vec<ProxyOption> {
    if !table_exists(connection, "browser_proxies") {
        return Vec::new();
    }
    // Intentionally never query proxy_config or source_url so proxy credentials never enter memory.
    let queries = [
        "SELECT proxy_id, COALESCE(proxy_name, ''), COALESCE(group_name, '')
         FROM browser_proxies ORDER BY sort_order ASC, created_at ASC",
        "SELECT proxy_id, COALESCE(proxy_name, ''), ''
         FROM browser_proxies ORDER BY proxy_name ASC",
    ];
    for sql in queries {
        let Ok(mut statement) = connection.prepare(sql) else {
            continue;
        };
        let Ok(rows) = statement.query_map([], |row| {
            Ok(ProxyOption {
                proxy_id: row.get::<_, String>(0)?.trim().into(),
                proxy_name: row.get::<_, String>(1)?.trim().into(),
                group_name: row.get::<_, String>(2)?.trim().into(),
            })
        }) else {
            continue;
        };
        return rows
            .filter_map(Result::ok)
            .filter(|item| !item.proxy_id.is_empty())
            .collect();
    }
    Vec::new()
}

fn read_group_options(connection: &Connection) -> Vec<GroupOption> {
    if !table_exists(connection, "browser_groups") {
        return Vec::new();
    }
    let queries = [
        "SELECT group_id, COALESCE(group_name, ''), COALESCE(parent_id, '')
         FROM browser_groups ORDER BY sort_order ASC, created_at ASC",
        "SELECT group_id, COALESCE(group_name, ''), COALESCE(parent_id, '')
         FROM browser_groups ORDER BY group_name ASC",
    ];
    for sql in queries {
        let Ok(mut statement) = connection.prepare(sql) else {
            continue;
        };
        let Ok(rows) = statement.query_map([], |row| {
            Ok(GroupOption {
                group_id: row.get::<_, String>(0)?.trim().into(),
                group_name: row.get::<_, String>(1)?.trim().into(),
                parent_id: row.get::<_, String>(2)?.trim().into(),
            })
        }) else {
            continue;
        };
        return rows
            .filter_map(Result::ok)
            .filter(|item| !item.group_id.is_empty() && !item.group_name.is_empty())
            .collect();
    }
    Vec::new()
}

fn read_core_options(connection: &Connection) -> Vec<CoreOption> {
    if !table_exists(connection, "browser_cores") {
        return Vec::new();
    }
    let queries = [
        "SELECT core_id, COALESCE(core_name, ''), COALESCE(is_default, 0)
         FROM browser_cores ORDER BY sort_order ASC, created_at ASC",
        "SELECT core_id, COALESCE(core_name, ''), COALESCE(is_default, 0)
         FROM browser_cores ORDER BY core_name ASC",
    ];
    for sql in queries {
        let Ok(mut statement) = connection.prepare(sql) else {
            continue;
        };
        let Ok(rows) = statement.query_map([], |row| {
            let is_default: i64 = row.get(2)?;
            Ok(CoreOption {
                core_id: row.get::<_, String>(0)?.trim().into(),
                core_name: row.get::<_, String>(1)?.trim().into(),
                is_default: is_default != 0,
            })
        }) else {
            continue;
        };
        return rows
            .filter_map(Result::ok)
            .filter(|item| !item.core_id.is_empty())
            .collect();
    }
    Vec::new()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn clear_managed_extension_in_database(database: &Path, profile_id: &str) -> Result<(), String> {
    let database = database
        .canonicalize()
        .map_err(|_| "AntBrowser 数据库不存在")?;
    let connection = Connection::open(database).map_err(|_| "无法打开 AntBrowser 数据库")?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(|_| "无法锁定 AntBrowser 数据库")?;
    if !table_exists(&connection, "browser_profile_extensions") {
        return Ok(());
    }
    let has_runtime = table_exists(&connection, "browser_profile_extension_runtime");
    let transaction = connection
        .unchecked_transaction()
        .map_err(|_| "无法开始 AntBrowser 扩展清理事务")?;
    transaction
        .execute(
            "DELETE FROM browser_profile_extensions
             WHERE profile_id = ?1 AND extension_id LIKE 'share-my-window-%'",
            params![profile_id],
        )
        .map_err(|_| "清理 AntBrowser 环境扩展绑定失败")?;
    if has_runtime {
        transaction
            .execute(
                "DELETE FROM browser_profile_extension_runtime
                 WHERE profile_id = ?1
                   AND extension_id LIKE 'share-my-window-%'
                   AND status = 'error'
                   AND runtime_extension_id = ''",
                params![profile_id],
            )
            .map_err(|_| "清理 AntBrowser 扩展异常记录失败")?;
    }
    transaction
        .commit()
        .map_err(|_| "提交 AntBrowser 扩展清理失败")?;
    Ok(())
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn register_extension_in_database(
    database: &Path,
    profile_id: &str,
    extension: &Path,
) -> Result<(), String> {
    if !extension.join("manifest.json").is_file() {
        return Err("托管扩展目录缺少 manifest.json".into());
    }
    let manifest_text =
        fs::read_to_string(extension.join("manifest.json")).map_err(|_| "读取托管扩展配置失败")?;
    let manifest: Value =
        serde_json::from_str(&manifest_text).map_err(|_| "托管扩展 manifest 无效")?;
    let name = manifest["name"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("Share My Window");
    let version = manifest["version"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("0.0.0");
    let extension_id = extension
        .parent()
        .and_then(Path::file_name)
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .map(|value| format!("share-my-window-{value}"))
        .ok_or("托管扩展目录路径无效")?;
    let extension_path = extension
        .canonicalize()
        .map_err(|_| "托管扩展目录不存在")?
        .to_string_lossy()
        .into_owned();
    let database = database
        .canonicalize()
        .map_err(|_| "AntBrowser 数据库不存在")?;
    let connection = Connection::open(database).map_err(|_| "无法打开 AntBrowser 数据库")?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(|_| "无法锁定 AntBrowser 数据库")?;
    ensure_extension_tables(&connection)?;
    let transaction = connection
        .unchecked_transaction()
        .map_err(|_| "无法开始 AntBrowser 扩展注册事务")?;
    let now = chrono_like_now();
    let existing: Option<(String, String, String, String)> = transaction
        .query_row(
            "SELECT version, install_dir, package_path, package_hash
             FROM browser_extensions WHERE extension_id = ?1",
            params![extension_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|_| "读取 AntBrowser 扩展记录失败")?;
    let (package_path, package_hash) = existing
        .filter(|(_, install_dir, _, _)| same_path(install_dir, &extension_path))
        .map(|(_, _, package_path, package_hash)| (package_path, package_hash))
        .unwrap_or_default();
    transaction
        .execute(
            "INSERT INTO browser_extensions
                (extension_id, name, version, description, manifest_json, source_url,
                 install_dir, install_mode, package_path, package_hash, enabled,
                 default_install, installed_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, 'persistent', ?7, ?8, 1, 0, ?9, ?9)
             ON CONFLICT(extension_id) DO UPDATE SET
                name = excluded.name,
                version = excluded.version,
                manifest_json = excluded.manifest_json,
                install_dir = excluded.install_dir,
                install_mode = excluded.install_mode,
                package_path = excluded.package_path,
                package_hash = excluded.package_hash,
                enabled = 1,
                updated_at = excluded.updated_at",
            params![
                extension_id,
                name,
                version,
                manifest["description"].as_str().unwrap_or_default(),
                manifest_text,
                extension_path,
                package_path,
                package_hash,
                now,
            ],
        )
        .map_err(|_| "写入 AntBrowser 扩展记录失败")?;
    let mut ids = Vec::new();
    {
        let mut statement = transaction
            .prepare(
                "SELECT extension_id FROM browser_profile_extensions
                 WHERE profile_id = ?1 AND enabled = 1",
            )
            .map_err(|_| "读取 AntBrowser 环境扩展失败")?;
        let rows = statement
            .query_map(params![profile_id], |row| row.get::<_, String>(0))
            .map_err(|_| "读取 AntBrowser 环境扩展失败")?;
        for row in rows {
            ids.push(row.map_err(|_| "读取 AntBrowser 环境扩展失败")?);
        }
    }
    let configured: Option<i64> = transaction
        .query_row(
            "SELECT configured FROM browser_profile_extension_settings WHERE profile_id = ?1",
            params![profile_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| "读取 AntBrowser 环境扩展设置失败")?;
    if configured != Some(1) {
        let mut statement = transaction
            .prepare(
                "SELECT extension_id FROM browser_extensions
                 WHERE enabled = 1 AND default_install = 1
                   AND name <> 'Share My Window - Original Tab'",
            )
            .map_err(|_| "读取 AntBrowser 默认扩展失败")?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| "读取 AntBrowser 默认扩展失败")?;
        for row in rows {
            let id = row.map_err(|_| "读取 AntBrowser 默认扩展失败")?;
            if !ids.iter().any(|existing| existing == &id) {
                ids.push(id);
            }
        }
    }
    if !ids.iter().any(|id| id == &extension_id) {
        ids.push(extension_id.clone());
    }
    transaction
        .execute(
            "INSERT INTO browser_profile_extension_settings
                (profile_id, configured, updated_at)
             VALUES (?1, 1, ?2)
             ON CONFLICT(profile_id) DO UPDATE SET configured = 1, updated_at = excluded.updated_at",
            params![profile_id, now],
        )
        .map_err(|_| "写入 AntBrowser 环境扩展设置失败")?;
    transaction
        .execute(
            "DELETE FROM browser_profile_extensions WHERE profile_id = ?1",
            params![profile_id],
        )
        .map_err(|_| "更新 AntBrowser 环境扩展失败")?;
    for id in ids {
        transaction
            .execute(
                "INSERT INTO browser_profile_extensions
                    (profile_id, extension_id, enabled, created_at, updated_at)
                 VALUES (?1, ?2, 1, ?3, ?3)",
                params![profile_id, id, now],
            )
            .map_err(|_| "写入 AntBrowser 环境扩展绑定失败")?;
    }
    transaction
        .commit()
        .map_err(|_| "提交 AntBrowser 扩展注册失败")?;
    Ok(())
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn ensure_extension_tables(connection: &Connection) -> Result<(), String> {
    for table in [
        "browser_extensions",
        "browser_profile_extensions",
        "browser_profile_extension_settings",
    ] {
        let exists: Option<String> = connection
            .query_row(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
                params![table],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "读取 AntBrowser 扩展数据库结构失败")?;
        if exists.is_none() {
            return Err("当前 AntBrowser 版本不支持自动安装托管扩展".into());
        }
    }
    Ok(())
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn same_path(left: &str, right: &str) -> bool {
    Path::new(left)
        .canonicalize()
        .map(|path| path.to_string_lossy().eq_ignore_ascii_case(right))
        .unwrap_or_else(|_| left.eq_ignore_ascii_case(right))
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn chrono_like_now() -> String {
    // RFC3339 UTC without adding a second time dependency.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = now / 86_400;
    let seconds = now % 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_host_extension_without_dropping_profile_extensions() {
        let root = std::env::temp_dir().join(format!("swm-ant-db-{}", crate::random_token()));
        let extension = root.join("host-123").join("extension");
        fs::create_dir_all(&extension).unwrap();
        fs::write(
            extension.join("manifest.json"),
            r#"{"name":"Share My Window","version":"0.4.0","description":"managed"}"#,
        )
        .unwrap();
        let database = root.join("app.db");
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE browser_extensions (
                    extension_id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '',
                    description TEXT NOT NULL DEFAULT '', manifest_json TEXT NOT NULL DEFAULT '{}',
                    source_url TEXT NOT NULL DEFAULT '', install_dir TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1, installed_at TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL DEFAULT '', install_mode TEXT NOT NULL DEFAULT 'persistent',
                    package_path TEXT NOT NULL DEFAULT '', package_hash TEXT NOT NULL DEFAULT '',
                    default_install INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE browser_profile_extensions (
                    profile_id TEXT NOT NULL, extension_id TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, extension_id)
                );
                CREATE TABLE browser_profile_extension_settings (
                    profile_id TEXT PRIMARY KEY, configured INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL DEFAULT ''
                );
                INSERT INTO browser_extensions
                    (extension_id, name, version, install_dir, enabled, default_install)
                VALUES ('keep-me', 'Existing', '1.0.0', 'existing', 1, 1);
                "#,
            )
            .unwrap();
        connection.close().unwrap();

        register_extension_in_database(&database, "profile-a", &extension).unwrap();

        let connection = Connection::open(&database).unwrap();
        let bindings: Vec<String> = {
            let mut statement = connection
                .prepare(
                    "SELECT extension_id FROM browser_profile_extensions
                     WHERE profile_id = 'profile-a' ORDER BY extension_id",
                )
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .map(|row| row.unwrap())
                .collect()
        };
        assert_eq!(bindings, ["keep-me", "share-my-window-host-123"]);
        let configured: i64 = connection
            .query_row(
                "SELECT configured FROM browser_profile_extension_settings
                 WHERE profile_id = 'profile-a'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(configured, 1);
        let install_dir: String = connection
            .query_row(
                "SELECT install_dir FROM browser_extensions
                 WHERE extension_id = 'share-my-window-host-123'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(same_path(
            &install_dir,
            &extension.canonicalize().unwrap().to_string_lossy()
        ));
        connection.close().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clears_only_managed_extensions_and_failed_runtime_entries_for_profile() {
        let root = std::env::temp_dir().join(format!("swm-ant-clear-{}", crate::random_token()));
        fs::create_dir_all(&root).unwrap();
        let database = root.join("app.db");
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE browser_profile_extensions (
                    profile_id TEXT NOT NULL, extension_id TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, extension_id)
                );
                CREATE TABLE browser_profile_extension_runtime (
                    profile_id TEXT NOT NULL, extension_id TEXT NOT NULL,
                    runtime_extension_id TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (profile_id, extension_id)
                );
                INSERT INTO browser_profile_extensions (profile_id, extension_id) VALUES
                    ('profile-a', 'keep-user-ext'),
                    ('profile-a', 'share-my-window-host-1'),
                    ('profile-b', 'share-my-window-host-2');
                INSERT INTO browser_profile_extension_runtime
                    (profile_id, extension_id, runtime_extension_id, status) VALUES
                    ('profile-a', 'share-my-window-host-1', '', 'error'),
                    ('profile-a', 'keep-user-ext', 'abcd', 'installed'),
                    ('profile-b', 'share-my-window-host-2', '', 'error');
                "#,
            )
            .unwrap();
        connection.close().unwrap();

        clear_managed_extension_in_database(&database, "profile-a").unwrap();

        let connection = Connection::open(&database).unwrap();
        let remaining_a: Vec<String> = {
            let mut stmt = connection
                .prepare(
                    "SELECT extension_id FROM browser_profile_extensions
                     WHERE profile_id = 'profile-a' ORDER BY extension_id",
                )
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert_eq!(remaining_a, ["keep-user-ext"]);
        let remaining_b: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM browser_profile_extensions WHERE profile_id = 'profile-b'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining_b, 1);
        let runtime_a: Vec<String> = {
            let mut stmt = connection
                .prepare(
                    "SELECT extension_id FROM browser_profile_extension_runtime
                     WHERE profile_id = 'profile-a' ORDER BY extension_id",
                )
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert_eq!(runtime_a, ["keep-user-ext"]);
        connection.close().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn derives_ant_data_root_from_absolute_profile_directory() {
        let root = std::env::temp_dir().join(format!("swm-ant-root-{}", crate::random_token()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("app.db"), []).unwrap();
        let profile = Profile {
            profile_id: "profile-a".into(),
            profile_name: "A".into(),
            running: false,
            user_data_dir: root.join("profile-a").to_string_lossy().into_owned(),
        };
        let executable = root.join("ant-chrome.exe");
        assert_eq!(
            profile_data_root(&profile, executable.to_string_lossy().as_ref()).unwrap(),
            root
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_ant_data_root_is_under_application_support() {
        let home = Path::new("/Users/tester");
        assert_eq!(
            macos_data_root(home),
            PathBuf::from("/Users/tester/Library/Application Support/ant-browser/data")
        );
    }

    #[test]
    fn reads_catalog_options_without_exposing_proxy_credentials() {
        let root = std::env::temp_dir().join(format!("swm-ant-catalog-{}", crate::random_token()));
        fs::create_dir_all(&root).unwrap();
        let database = root.join("app.db");
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE browser_proxies (
                    proxy_id TEXT PRIMARY KEY,
                    proxy_name TEXT NOT NULL DEFAULT '',
                    proxy_config TEXT NOT NULL DEFAULT '',
                    group_name TEXT NOT NULL DEFAULT '',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE browser_groups (
                    group_id TEXT PRIMARY KEY,
                    group_name TEXT NOT NULL DEFAULT '',
                    parent_id TEXT NOT NULL DEFAULT '',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE browser_cores (
                    core_id TEXT PRIMARY KEY,
                    core_name TEXT NOT NULL DEFAULT '',
                    core_path TEXT NOT NULL DEFAULT '',
                    is_default INTEGER NOT NULL DEFAULT 0,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL DEFAULT ''
                );
                INSERT INTO browser_proxies (proxy_id, proxy_name, proxy_config, group_name, sort_order)
                VALUES
                    ('__direct__', '直连（不走代理）', 'direct://', '', 0),
                    ('proxy-us-1', 'US Residential', 'socks5://alice:TOP-SECRET-PASS@1.2.3.4:1080', '北美', 1);
                INSERT INTO browser_groups (group_id, group_name, parent_id, sort_order)
                VALUES
                    ('grp-root', '电商', '', 0),
                    ('grp-child', '美区', 'grp-root', 1);
                INSERT INTO browser_cores (core_id, core_name, core_path, is_default, sort_order)
                VALUES
                    ('core-144', 'Chrome 144', 'C:\secret\chrome\144', 1, 0);
                "#,
            )
            .unwrap();
        connection.close().unwrap();

        let catalog = read_catalog_from_database(&database).unwrap();
        assert!(catalog.available);
        assert_eq!(catalog.proxies.len(), 2);
        assert_eq!(catalog.proxies[1].proxy_id, "proxy-us-1");
        assert_eq!(catalog.proxies[1].proxy_name, "US Residential");
        assert_eq!(catalog.proxies[1].group_name, "北美");
        assert_eq!(catalog.groups.len(), 2);
        assert_eq!(catalog.groups[1].parent_id, "grp-root");
        assert_eq!(catalog.cores.len(), 1);
        assert!(catalog.cores[0].is_default);

        let serialized = serde_json::to_string(&catalog).unwrap();
        assert!(!serialized.contains("TOP-SECRET-PASS"));
        assert!(!serialized.contains("1.2.3.4"));
        assert!(!serialized.contains(r"C:\secret\chrome\144"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_launch_code_format() {
        assert!(valid_launch_code("ABCD"));
        assert!(valid_launch_code("BUYER_001-a"));
        assert!(!valid_launch_code("ABC"));
        assert!(!valid_launch_code(&"A".repeat(33)));
        assert!(!valid_launch_code("BAD CODE"));
        assert!(!valid_launch_code("../bad"));
    }

    #[test]
    fn validates_script_id_format() {
        assert!(valid_script_id("login-amazon"));
        assert!(valid_script_id("shop_login.v2"));
        assert!(!valid_script_id(""));
        assert!(!valid_script_id("../escape"));
        assert!(!valid_script_id("a..b"));
        assert!(!valid_script_id("bad id"));
    }
}
