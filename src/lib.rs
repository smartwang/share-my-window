use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Path, Request, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;

mod ant_browser;
mod browsers;
pub mod management;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, Semaphore, mpsc};

const MAX_ROOMS: usize = 32;
const MAX_MESSAGE: usize = 65_536;

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedWindow {
    pub(crate) window_id: u32,
    pub(crate) tab_id: Option<u32>,
    #[serde(default)]
    pub(crate) assignment_id: Option<String>,
    #[serde(default)]
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) state: String,
    #[serde(default)]
    pub(crate) tab_count: usize,
}

#[derive(Clone)]
pub(crate) struct ManagedWindowSnapshot {
    pub(crate) observed_at: u64,
    pub(crate) windows: Vec<ManagedWindow>,
}

pub(crate) struct LocalAuthCode {
    pub(crate) value: String,
    pub(crate) expires_at: Instant,
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn matches_secret(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

#[derive(Clone)]
pub struct Config {
    pub public_origin: String,
    pub authority: String,
    pub admin_token: String,
    pub dev_no_auth: bool,
    pub extension_id: Option<String>,
    pub browser_data_dir: PathBuf,
    pub ttl: Duration,
}
impl Config {
    pub fn new(origin: &str, admin: String) -> Result<Self, &'static str> {
        let url = url::Url::parse(origin).map_err(|_| "Invalid public origin")?;
        if !["http", "https"].contains(&url.scheme())
            || url.host_str().is_none()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(
                "Public origin must be an HTTP(S) origin without a path, credentials or query",
            );
        }
        if matches!(url.host_str(), Some("0.0.0.0" | "[::]")) {
            return Err("Public origin must use a real address, not wildcard 0.0.0.0 or [::]");
        }
        if admin.len() < 32
            || admin.len() > 512
            || !admin.is_ascii()
            || admin.bytes().any(|b| b.is_ascii_whitespace())
        {
            return Err("Owner token must contain 32-512 ASCII non-whitespace characters");
        }
        Ok(Self {
            public_origin: url.origin().ascii_serialization(),
            authority: url[url::Position::BeforeHost..url::Position::AfterPort].to_string(),
            admin_token: admin,
            dev_no_auth: false,
            extension_id: None,
            browser_data_dir: PathBuf::from(".local/managed-browsers"),
            ttl: Duration::ZERO,
        })
    }
    fn extension_origin(&self, origin: &str) -> bool {
        let Some(id) = origin.strip_prefix("chrome-extension://") else {
            return false;
        };
        id.len() == 32
            && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
            && self
                .extension_id
                .as_ref()
                .is_none_or(|expected| id == expected)
    }
    fn origin_allowed(&self, origin: &str) -> bool {
        origin == self.public_origin || self.extension_origin(origin)
    }
}

pub(crate) struct Room {
    pub(crate) host_token: String,
    pub(crate) viewer_token: String,
    pub(crate) expires: Option<Instant>,
    pub(crate) host: Option<mpsc::Sender<Value>>,
    pub(crate) viewer: Option<mpsc::Sender<Value>>,
    pub(crate) approved: bool,
    pub(crate) management_host: Option<String>,
}
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub(crate) rooms: Arc<Mutex<HashMap<String, Room>>>,
    pub(crate) slots: Arc<Semaphore>,
    pub management: Arc<Mutex<management::Management>>,
    pub(crate) local_auth_code: Arc<Mutex<Option<LocalAuthCode>>>,
    pub(crate) browser_children: Arc<std::sync::Mutex<HashMap<String, std::process::Child>>>,
    pub(crate) ant_tasks: Arc<std::sync::Mutex<HashMap<String, String>>>,
    pub(crate) ant_extension_ready: Arc<std::sync::Mutex<HashMap<String, String>>>,
    pub(crate) ant_automation_running: Arc<std::sync::Mutex<HashSet<String>>>,
    pub(crate) managed_windows: Arc<std::sync::Mutex<HashMap<String, ManagedWindowSnapshot>>>,
}
impl AppState {
    pub fn new(config: Config) -> Self {
        Self {
            config: Arc::new(config),
            rooms: Arc::new(Mutex::new(HashMap::new())),
            slots: Arc::new(Semaphore::new(96)),
            management: Arc::new(Mutex::new(management::Management::default())),
            local_auth_code: Arc::new(Mutex::new(None)),
            browser_children: Arc::new(std::sync::Mutex::new(HashMap::new())),
            ant_tasks: Arc::new(std::sync::Mutex::new(HashMap::new())),
            ant_extension_ready: Arc::new(std::sync::Mutex::new(HashMap::new())),
            ant_automation_running: Arc::new(std::sync::Mutex::new(HashSet::new())),
            managed_windows: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }
    pub fn with_management(config: Config, management: management::Management) -> Self {
        let mut state = Self::new(config);
        state.management = Arc::new(Mutex::new(management));
        state
    }
    pub async fn issue_local_management_url(&self) -> String {
        let code = random_token();
        *self.local_auth_code.lock().await = Some(LocalAuthCode {
            value: code.clone(),
            expires_at: Instant::now() + Duration::from_secs(60),
        });
        format!("{}/manage#local={code}", self.config.public_origin)
    }
    pub async fn active_session_count(&self) -> usize {
        let managed = self.management.lock().await.active_session_count();
        let rooms = self.rooms.lock().await.len();
        managed.max(rooms)
    }
    pub(crate) async fn close_room(&self, id: &str, reason: &str) {
        if let Some(room) = self.rooms.lock().await.remove(id) {
            let event = json!({"type":"closed", "reason":reason});
            for peer in [room.host, room.viewer].into_iter().flatten() {
                let _ = peer.try_send(event.clone());
            }
        }
    }
    pub fn stop_browser_children(&self) {
        let children = self
            .browser_children
            .lock()
            .map(|mut children| std::mem::take(&mut *children))
            .unwrap_or_default();
        for (_, mut child) in children {
            let _ = child.kill();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
    async fn disconnect_peer(&self, id: &str, role: Role, own: &mpsc::Sender<Value>, reason: &str) {
        let host_should_close = {
            let mut rooms = self.rooms.lock().await;
            let Some(room) = rooms.get_mut(id) else {
                return;
            };
            match role {
                Role::Host => room
                    .host
                    .as_ref()
                    .is_some_and(|peer| peer.same_channel(own)),
                Role::Viewer => {
                    if room
                        .viewer
                        .as_ref()
                        .is_some_and(|peer| peer.same_channel(own))
                    {
                        room.viewer = None;
                        room.approved = false;
                        if let Some(host) = &room.host {
                            let _ = host.try_send(json!({"type":"viewer_left","reason":reason}));
                        }
                    }
                    false
                }
            }
        };
        if host_should_close {
            self.close_room(id, reason).await;
        }
    }
    pub async fn expire_rooms(&self) {
        let ids: Vec<_> = self
            .rooms
            .lock()
            .await
            .iter()
            .filter(|(_, r)| r.expires.is_some_and(|at| at <= Instant::now()))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.close_room(&id, "expired").await;
        }
    }
}

pub fn app(state: AppState) -> Router {
    Router::new()
        .route(
            "/test-page",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../web/test-page.html"),
                )
            }),
        )
        .route(
            "/test-page.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/test-page.js"),
                )
            }),
        )
        .route(
            "/protocol.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../extension/core.js"),
                )
            }),
        )
        .route(
            "/health",
            get(|| async { Json(json!({"ok":true,"version":env!("CARGO_PKG_VERSION")})) }),
        )
        .route(
            "/api/rooms",
            post(create_room).options(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/api/rooms/{id}",
            delete(delete_room).options(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/api/rooms/{id}/clipboard",
            // Compatibility tombstone only: a signaling server must never write
            // any desktop clipboard, even when running on the sharing computer.
            post(|| async {
                (StatusCode::GONE, Json(json!({"error":"clipboard-moved-to-host",
                    "message":"Reload the 0.4.0+ sharing extension. Image paste runs in the host browser, not on this server."})))
            }).options(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/direct-input.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/direct-input.js"),
                )
            }),
        )
        .route("/ws", get(upgrade))
        .route(
            "/",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../web/index.html"),
                )
            }),
        )
        .route(
            "/viewer.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/viewer.js"),
                )
            }),
        )
        .route(
            "/viewer-core.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/viewer-core.js"),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async { asset("text/css; charset=utf-8", include_str!("../web/style.css")) }),
        )
        .route(
            "/icon.svg",
            get(|| async { asset("image/svg+xml; charset=utf-8", include_str!("../web/icon.svg")) }),
        )
        .route(
            "/access/{id}",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../web/index.html"),
                )
            }),
        )
        .route(
            "/access.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../web/access.js"),
                )
            }),
        )
        // Management snapshots can legitimately contain many tabs and long
        // URLs. Keep their larger bounded limit local to the management API.
        .merge(management::routes().layer(DefaultBodyLimit::max(512 * 1024)))
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers,
        ))
        .with_state(state)
}
fn asset(content_type: &'static str, body: &'static str) -> Response {
    ([("content-type", content_type)], body).into_response()
}
async fn security_headers(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let host_ok = request
        .headers()
        .get("host")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.eq_ignore_ascii_case(&state.config.authority));
    let origin = request.headers().get("origin").cloned();
    if !host_ok
        || origin
            .as_ref()
            .is_some_and(|o| !o.to_str().is_ok_and(|s| state.config.origin_allowed(s)))
    {
        return (StatusCode::FORBIDDEN, "Origin/Host not allowed").into_response();
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    for (key, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        (
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        ),
        (
            "content-security-policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        ),
    ] {
        headers.insert(key, HeaderValue::from_static(value));
    }
    if let Some(origin) = origin {
        headers.insert("access-control-allow-origin", origin);
        headers.insert("vary", HeaderValue::from_static("Origin"));
        headers.insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, POST, PATCH, DELETE, OPTIONS"),
        );
        headers.insert(
            "access-control-allow-headers",
            HeaderValue::from_static("authorization, content-type, x-swm-host-id, x-swm-user-id"),
        );
        headers.insert(
            "access-control-allow-private-network",
            HeaderValue::from_static("true"),
        );
    }
    response
}
fn bearer(headers: &HeaderMap) -> &str {
    headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .unwrap_or("")
}
async fn create_room(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let management_host = {
        let management = state.management.lock().await;
        if state.config.dev_no_auth {
            let host_header = headers
                .get("x-swm-host-id")
                .and_then(|value| value.to_str().ok())
                .filter(|value| !value.trim().is_empty());
            match host_header {
                Some(_) => match management.request_host_id(&state.config, &headers) {
                    Some(id) => Some(id),
                    None => return StatusCode::UNAUTHORIZED.into_response(),
                },
                None => None,
            }
        } else {
            management.host_id(bearer(&headers))
        }
    };
    if !state.config.dev_no_auth
        && !matches_secret(bearer(&headers), &state.config.admin_token)
        && management_host.is_none()
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    state.expire_rooms().await;
    let mut rooms = state.rooms.lock().await;
    if rooms.len() >= MAX_ROOMS {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let id = random_token();
    let host_token = random_token();
    let viewer_token = random_token();
    let expires_at = if state.config.ttl.is_zero() {
        0
    } else {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            + state.config.ttl.as_millis()
    };
    rooms.insert(
        id.clone(),
        Room {
            host_token: host_token.clone(),
            viewer_token: viewer_token.clone(),
            expires: (!state.config.ttl.is_zero()).then(|| Instant::now() + state.config.ttl),
            host: None,
            viewer: None,
            approved: false,
            management_host,
        },
    );
    (
        StatusCode::CREATED,
        Json(
            json!({"room":id, "hostToken":host_token, "viewerToken":viewer_token,
        "expiresAt":expires_at, "publicOrigin":state.config.public_origin, "inputProtocol":2,
        "sessionProtocol":1}),
        ),
    )
        .into_response()
}
async fn delete_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    let allowed = state
        .rooms
        .lock()
        .await
        .get(&id)
        .is_some_and(|r| matches_secret(bearer(&headers), &r.host_token));
    if !allowed {
        return StatusCode::UNAUTHORIZED;
    }
    state.close_room(&id, "owner-ended").await;
    StatusCode::NO_CONTENT
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Host,
    Viewer,
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Client {
    Join {
        room: String,
        role: Role,
        token: String,
        #[serde(default)]
        name: String,
    },
    Approve {},
    Reject {},
    End {},
    Ping {},
    Signal {
        kind: String,
        value: Value,
    },
}
async fn upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Ok(permit) = state.slots.clone().try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let origin = headers
        .get("origin")
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned);
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            serve_socket(socket, state, origin).await;
        })
        .into_response()
}
async fn send_error(socket: &mut WebSocket, code: &str) {
    let _ = socket
        .send(Message::Text(
            json!({"type":"error","code":code}).to_string().into(),
        ))
        .await;
    let _ = socket.close().await;
}
async fn serve_socket(mut socket: WebSocket, state: AppState, origin: Option<String>) {
    // Do not let unauthenticated sockets occupy an active-room slot for long.
    // Browser clients send Join immediately after the WebSocket opens.
    let Ok(Some(Ok(Message::Text(first)))) =
        tokio::time::timeout(Duration::from_secs(3), socket.recv()).await
    else {
        return;
    };
    let Ok(Client::Join {
        room: id,
        role,
        token,
        name,
    }) = serde_json::from_str(&first)
    else {
        send_error(&mut socket, "join-required").await;
        return;
    };
    // Native clients may omit Origin. Browser clients must use the appropriate trusted origin.
    if origin.as_deref().is_some_and(|o| match role {
        Role::Host => !state.config.extension_origin(o),
        Role::Viewer => o != state.config.public_origin,
    }) {
        send_error(&mut socket, "role-origin-mismatch").await;
        return;
    }
    if id.len() != 64
        || token.len() != 64
        || name.chars().count() > 64
        || name.chars().any(char::is_control)
    {
        send_error(&mut socket, "invalid-join").await;
        return;
    }
    let (tx, mut rx) = mpsc::channel::<Value>(64);
    let join_result = {
        let mut rooms = state.rooms.lock().await;
        if let Some(room) = rooms
            .get_mut(&id)
            .filter(|r| r.expires.is_none_or(|at| at > Instant::now()))
        {
            match role {
                Role::Host if matches_secret(&token, &room.host_token) && room.host.is_none() => {
                    room.host = Some(tx.clone());
                    Ok(())
                }
                Role::Viewer
                    if matches_secret(&token, &room.viewer_token) && room.host.is_some() =>
                {
                    if let Some(previous) = room.viewer.replace(tx.clone()) {
                        let _ = previous.try_send(json!({"type":"closed","reason":"replaced"}));
                    }
                    room.approved = false;
                    let name = if name.trim().is_empty() {
                        "Guest"
                    } else {
                        name.trim()
                    };
                    room.host
                        .as_ref()
                        .unwrap()
                        .try_send(json!({"type":"pending","name":name}))
                        .map_err(|_| "owner-unavailable")
                }
                _ => Err("unauthorized-or-used"),
            }
        } else {
            Err("unauthorized-or-expired")
        }
    };
    if let Err(error) = join_result {
        send_error(&mut socket, error).await;
        return;
    }
    if socket
        .send(Message::Text(
            json!({"type":"joined","role":if role == Role::Host {"host"} else {"viewer"}})
                .to_string()
                .into(),
        ))
        .await
        .is_err()
    {
        state
            .disconnect_peer(&id, role, &tx, "peer-disconnected")
            .await;
        return;
    }
    let (mut sink, mut stream) = socket.split();
    let mut budget_start = Instant::now();
    let mut messages = 0u32;
    loop {
        tokio::select! {
            outgoing = rx.recv() => {
                let Some(event) = outgoing else { break; };
                let closing = event["type"] == "closed";
                if sink.send(Message::Text(event.to_string().into())).await.is_err() || closing { break; }
            }
            incoming = tokio::time::timeout(Duration::from_secs(45), stream.next()) => {
                let Ok(Some(Ok(message))) = incoming else { break; };
                let text = match message {
                    Message::Text(text) => text,
                    Message::Ping(data) => { if sink.send(Message::Pong(data)).await.is_err() { break; } continue; },
                    Message::Pong(_) => continue,
                    _ => break,
                };
                if budget_start.elapsed() >= Duration::from_secs(1) { budget_start = Instant::now(); messages = 0; }
                messages += 1;
                if messages > 100 { break; }
                let (result, ending) = match serde_json::from_str::<Client>(&text) {
                    Ok(command) => {
                        let ending = matches!(command, Client::End {});
                        (dispatch(&state, &id, role, &tx, command).await, ending)
                    }
                    Err(_) => (Err("invalid-message"), false),
                };
                if let Err(code) = result {
                    let _ = sink.send(Message::Text(json!({"type":"error","code":code}).to_string().into())).await;
                    break;
                }
                if ending {
                    break;
                }
            }
        }
    }
    state
        .disconnect_peer(&id, role, &tx, "peer-disconnected")
        .await;
    let _ = sink.close().await;
}
fn signal_valid(role: Role, kind: &str, value: &Value) -> bool {
    match kind {
        "offer" | "answer" => {
            let expected = if role == Role::Host {
                "offer"
            } else {
                "answer"
            };
            kind == expected
                && value["type"] == expected
                && value.as_object().is_some_and(|o| o.len() == 2)
                && value["sdp"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 49_152)
        }
        "ice" => {
            value.is_null()
                || value.as_object().is_some_and(|o| {
                    o.keys().all(|k| {
                        ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"]
                            .contains(&k.as_str())
                    }) && value["candidate"].as_str().is_some_and(|s| s.len() <= 4096)
                        && value.to_string().len() < 8192
                })
        }
        _ => false,
    }
}
async fn dispatch(
    state: &AppState,
    id: &str,
    role: Role,
    own: &mpsc::Sender<Value>,
    command: Client,
) -> Result<(), &'static str> {
    if role == Role::Host
        && (matches!(command, Client::End {}) || matches!(command, Client::Reject {}))
    {
        state
            .close_room(
                id,
                if matches!(command, Client::Reject {}) {
                    "rejected"
                } else {
                    "ended"
                },
            )
            .await;
        return Ok(());
    }
    if role == Role::Viewer && matches!(command, Client::End {}) {
        state.disconnect_peer(id, role, own, "viewer-ended").await;
        return Ok(());
    }
    let mut rooms = state.rooms.lock().await;
    let room = rooms
        .get_mut(id)
        .filter(|r| r.expires.is_none_or(|at| at > Instant::now()))
        .ok_or("expired")?;
    match command {
        Client::Ping {} => own
            .try_send(json!({"type":"pong"}))
            .map_err(|_| "slow-client"),
        Client::Approve {} if role == Role::Host && room.viewer.is_some() && !room.approved => {
            room.approved = true;
            for peer in [&room.host, &room.viewer].into_iter().flatten() {
                peer.try_send(json!({"type":"approved"}))
                    .map_err(|_| "slow-client")?;
            }
            Ok(())
        }
        Client::Approve {} if role == Role::Host && room.viewer.is_some() && room.approved => {
            // Viewer replacement and the host's automatic approval can cross in
            // flight. Treat a duplicate approval as idempotent so that a stale
            // handshake cannot tear down the long-lived host connection.
            Ok(())
        }
        Client::Signal { kind, value }
            if role == Role::Host && !room.approved && signal_valid(role, &kind, &value) =>
        {
            // A viewer can be replaced while the old PeerConnection still has
            // a final ICE callback queued. Ignore that stale host signal rather
            // than tearing down the long-lived share room.
            Ok(())
        }
        Client::Signal { kind, value } if room.approved && signal_valid(role, &kind, &value) => {
            let peer = if role == Role::Host {
                &room.viewer
            } else {
                &room.host
            };
            peer.as_ref()
                .ok_or("peer-unavailable")?
                .try_send(json!({"type":"signal","kind":kind,"value":value}))
                .map_err(|_| "slow-client")
        }
        _ => Err("forbidden-message"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    fn config() -> Config {
        Config::new("http://127.0.0.1:8787", "a".repeat(64)).unwrap()
    }
    fn req(path: &str, token: Option<&str>) -> axum::http::Request<Body> {
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri(path)
            .header("Host", "127.0.0.1:8787");
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        request.body(Body::empty()).unwrap()
    }
    #[test]
    fn configuration_rejects_unsafe_origins() {
        for bad in [
            "http://0.0.0.0:18787",
            "http://[::]:18787",
            "https://0:18787",
            "file:///x",
            "https://host/path",
            "https://u:p@host",
            "https://host/?key=x",
        ] {
            assert!(Config::new(bad, "a".repeat(64)).is_err(), "{bad}");
        }
        assert!(Config::new("http://192.168.1.5:18787", "a".repeat(64)).is_ok());
        assert!(Config::new("http://share.example.lan:18787", "a".repeat(64)).is_ok());
        assert!(Config::new("https://share.example.test", "a".repeat(64)).is_ok());
        assert!(Config::new("http://[::1]:8787", "a".repeat(64)).is_ok());
    }
    #[test]
    fn tokens_are_random_and_role_separated() {
        let a = random_token();
        let b = random_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(matches_secret(&a, &a));
        assert!(!matches_secret(&a, &b));
    }
    #[test]
    fn signaling_is_strict_and_role_scoped() {
        let offer = json!({"type":"offer","sdp":"v=0"});
        assert!(signal_valid(Role::Host, "offer", &offer));
        assert!(!signal_valid(Role::Viewer, "offer", &offer));
        assert!(!signal_valid(Role::Host, "Runtime.evaluate", &json!({})));
        assert!(serde_json::from_value::<Client>(json!({"type":"approve","extra":true})).is_err());
    }
    #[tokio::test]
    async fn create_requires_secret_and_emits_no_store() {
        let router = app(AppState::new(config()));
        assert_eq!(
            router
                .clone()
                .oneshot(req("/api/rooms", None))
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let response = router
            .oneshot(req("/api/rooms", Some(&"a".repeat(64))))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let value: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_ne!(value["hostToken"], value["viewerToken"]);
        assert_eq!(
            value["expiresAt"], 0,
            "sharing ends when the owner stops, not after fifteen minutes"
        );
    }
    #[tokio::test]
    async fn no_auth_manual_room_ignores_an_empty_host_selector() {
        let mut cfg = config();
        cfg.dev_no_auth = true;
        let router = app(AppState::new(cfg));
        let mut request = req("/api/rooms", None);
        request
            .headers_mut()
            .insert("x-swm-host-id", HeaderValue::from_static(""));
        assert_eq!(
            router.oneshot(request).await.unwrap().status(),
            StatusCode::CREATED
        );
    }
    #[tokio::test]
    async fn management_poll_accepts_a_large_valid_snapshot() {
        let mut cfg = config();
        cfg.dev_no_auth = true;
        let router = app(AppState::new(cfg));
        let create = axum::http::Request::builder()
            .method("POST")
            .uri("/api/manage/hosts")
            .header("Host", "127.0.0.1:8787")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"name":"poll host"}"#))
            .unwrap();
        let created = router.clone().oneshot(create).await.unwrap();
        assert_eq!(created.status(), StatusCode::CREATED);
        let host_id: Value =
            serde_json::from_slice(&created.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let windows: Vec<_> = (0..3)
            .map(|window_id| {
                json!({
                    "windowId": window_id + 1,
                    "tabId": window_id + 1,
                    "assignmentId": null,
                    "title": "Managed window",
                    "url": format!("https://example.test/{}", "a".repeat(4000)),
                    "state": "unmanaged",
                    "tabCount": 1
                })
            })
            .collect();
        let body = json!({"windows": windows}).to_string();
        assert!(body.len() > 8192);
        let poll = axum::http::Request::builder()
            .method("POST")
            .uri("/api/manage/hosts/poll")
            .header("Host", "127.0.0.1:8787")
            .header("x-swm-host-id", host_id["id"].as_str().unwrap())
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        assert_eq!(router.oneshot(poll).await.unwrap().status(), StatusCode::OK);
    }
    #[tokio::test]
    async fn local_management_session_is_single_use() {
        let state = AppState::new(config());
        let url = state.issue_local_management_url().await;
        let code = url.split("#local=").nth(1).unwrap();
        let router = app(state);
        let request = || {
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/manage/local-auth")
                .header("Host", "127.0.0.1:8787")
                .header("origin", "http://127.0.0.1:8787")
                .header("content-type", "application/json")
                .body(Body::from(format!(r#"{{"code":"{code}"}}"#)))
                .unwrap()
        };
        let response = router.clone().oneshot(request()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let value: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(value["token"], "a".repeat(64));
        assert_eq!(
            router.oneshot(request()).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    #[tokio::test]
    async fn expired_local_management_session_is_rejected() {
        let state = AppState::new(config());
        *state.local_auth_code.lock().await = Some(LocalAuthCode {
            value: "expired".into(),
            expires_at: Instant::now() - Duration::from_secs(1),
        });
        let router = app(state);
        let request = axum::http::Request::builder()
            .method("POST")
            .uri("/api/manage/local-auth")
            .header("Host", "127.0.0.1:8787")
            .header("origin", "http://127.0.0.1:8787")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"code":"expired"}"#))
            .unwrap();
        assert_eq!(
            router.oneshot(request).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    #[tokio::test]
    async fn hostile_origin_and_rebinding_host_are_rejected() {
        let router = app(AppState::new(config()));
        let mut request = req("/api/rooms", Some(&"a".repeat(64)));
        request
            .headers_mut()
            .insert("origin", HeaderValue::from_static("https://evil.test"));
        assert_eq!(
            router.clone().oneshot(request).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let mut request = req("/api/rooms", Some(&"a".repeat(64)));
        request
            .headers_mut()
            .insert("host", HeaderValue::from_static("evil.test"));
        assert_eq!(
            router.oneshot(request).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    #[tokio::test]
    async fn expired_rooms_are_removed() {
        let mut cfg = config();
        cfg.ttl = Duration::from_nanos(1);
        let state = AppState::new(cfg);
        let _ = app(state.clone())
            .oneshot(req("/api/rooms", Some(&"a".repeat(64))))
            .await
            .unwrap();
        state.expire_rooms().await;
        assert!(state.rooms.lock().await.is_empty());
    }
    #[tokio::test]
    async fn approval_is_required_and_viewers_cannot_grant_it() {
        let state = AppState::new(config());
        let (host, _) = mpsc::channel(16);
        let (viewer, _viewer_rx) = mpsc::channel(16);
        state.rooms.lock().await.insert(
            "test".into(),
            Room {
                host_token: random_token(),
                viewer_token: random_token(),
                expires: Some(Instant::now() + Duration::from_secs(60)),
                host: Some(host.clone()),
                viewer: Some(viewer.clone()),
                approved: false,
                management_host: None,
            },
        );
        assert!(
            dispatch(&state, "test", Role::Viewer, &viewer, Client::Approve {})
                .await
                .is_err()
        );
        assert!(
            dispatch(
                &state,
                "test",
                Role::Viewer,
                &viewer,
                Client::Signal {
                    kind: "ice".into(),
                    value: Value::Null
                }
            )
            .await
            .is_err()
        );
    }
}
