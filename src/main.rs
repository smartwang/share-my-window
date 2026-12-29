#![cfg_attr(windows, windows_subsystem = "windows")]

use share_my_window::management::Management;
use share_my_window::{AppState, Config, app, random_token};
use std::{
    env,
    error::Error,
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    time::Duration,
};
use tokio::sync::watch;

mod network;
use network::NetworkConfig;
#[cfg(windows)]
mod tray;

fn application_root() -> PathBuf {
    let current = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if current.join(".local").is_dir() {
        return current;
    }
    env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(PathBuf::from))
        .unwrap_or(current)
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        report_startup_error(error.as_ref());
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn Error>> {
    let application_root = application_root();
    let cert = env::var("SWM_TLS_CERT").ok();
    let key = env::var("SWM_TLS_KEY").ok();
    let network = NetworkConfig::resolve(
        env::var("SWM_BIND").ok().as_deref(),
        env::var("SWM_PUBLIC_ORIGIN").ok().as_deref(),
        cert.as_deref(),
        key.as_deref(),
    )?;
    let bind = network.bind;
    let public_origin = network.public_origin;
    let generated = env::var("SWM_ADMIN_TOKEN").is_err();
    let admin = env::var("SWM_ADMIN_TOKEN").unwrap_or_else(|_| random_token());
    let mut config = Config::new(&public_origin, admin.clone())?;
    config.dev_no_auth = env::var("SWM_NO_AUTH").is_ok_and(|value| value == "1");
    if config.dev_no_auth && !bind.ip().is_loopback() {
        return Err(
            "SWM_NO_AUTH=1 仅允许绑定回环地址，请设置 SWM_BIND=127.0.0.1:<port> 或关闭免鉴权模式"
                .into(),
        );
    }
    config.extension_id = env::var("SWM_EXTENSION_ID").ok();
    if let Some(path) = env::var_os("SWM_BROWSER_DATA_DIR") {
        config.browser_data_dir = PathBuf::from(path);
    } else {
        config.browser_data_dir = application_root.join(".local/managed-browsers");
    }
    if let Some(id) = &config.extension_id {
        if id.len() != 32 || !id.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
            return Err("SWM_EXTENSION_ID must be a 32-character Chrome extension ID".into());
        }
    }
    if let Ok(ttl) = env::var("SWM_SESSION_SECONDS") {
        let seconds: u64 = ttl.parse()?;
        if seconds != 0 && !(60..=604800).contains(&seconds) {
            return Err(
                "SWM_SESSION_SECONDS must be 0 (until stopped) or between 60 and 604800".into(),
            );
        }
        config.ttl = Duration::from_secs(seconds);
    }
    let data_file = env::var("SWM_DATA_FILE").unwrap_or_else(|_| {
        application_root
            .join(".local/management.json")
            .to_string_lossy()
            .into_owned()
    });
    let management = Management::open(data_file.into())?;
    let state = AppState::with_management(config, management);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    #[cfg(windows)]
    let tray_handle = {
        let (tray_handle, mut events) =
            tray::start("Share My Window").map_err(|error| format!("托盘启动失败：{error}"))?;
        let event_state = state.clone();
        let event_shutdown = shutdown_tx.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    tray::Event::Open => {
                        let url = event_state.issue_local_management_url().await;
                        if !tray::open_url(&url) {
                            tray::confirm_exit(0);
                        }
                    }
                    tray::Event::ExitRequested => {
                        let active = event_state.active_session_count().await;
                        if active == 0 || tray::confirm_exit(active) {
                            let _ = event_shutdown.send(true);
                            break;
                        }
                    }
                }
            }
        });
        let startup_state = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let url = startup_state.issue_local_management_url().await;
            let _ = tray::open_url(&url);
        });
        tray_handle
    };
    let cleanup = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tick.tick().await;
            cleanup.expire_rooms().await;
        }
    });
    println!(
        "Share My Window {} - {}",
        env!("CARGO_PKG_VERSION"),
        state.config.public_origin
    );
    println!("Configured listener: {bind}");
    println!("Public address source: {}", network.origin_source);
    if cert.is_none() {
        eprintln!(
            "WARNING: HTTP listener; signaling and access tokens are not encrypted on this connection. Use a trusted LAN or configure optional TLS/a trusted HTTPS reverse proxy."
        );
    }
    if state.config.dev_no_auth {
        println!(
            "DEBUG: SWM_NO_AUTH=1; management identity authentication disabled (selectors only)."
        );
    }
    println!("Local console is trusted. Do not share the owner token with viewers.");
    if generated {
        println!("Owner setup token: {admin}");
    } else {
        println!("Owner setup token loaded from SWM_ADMIN_TOKEN (not printed).");
    }
    let shutdown_state = state.clone();
    let router = app(state);
    let serve_result = if let (Some(cert), Some(key)) = (cert, key) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert, key).await?;
        let handle = axum_server::Handle::new();
        let signal_handle = handle.clone();
        tokio::spawn(async move {
            let mut shutdown = shutdown_rx;
            tokio::select! {
                _ = tokio::signal::ctrl_c() => signal_handle.graceful_shutdown(None),
                _ = shutdown.changed() => signal_handle.graceful_shutdown(Some(Duration::from_secs(5))),
            }
        });
        axum_server::bind_rustls(bind, tls)
            .handle(handle)
            .serve(router.into_make_service())
            .await
    } else {
        let listener = tokio::net::TcpListener::bind(bind).await?;
        let mut shutdown = shutdown_rx;
        axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {},
                    _ = shutdown.changed() => {},
                }
            })
            .await
    };
    shutdown_state.stop_browser_children();
    #[cfg(windows)]
    tray_handle.stop();
    serve_result?;
    Ok(())
}

fn report_startup_error(error: &dyn Error) {
    let message = format!("Share My Window 启动失败：{error}");
    let root = application_root();
    let log_path = root.join(".local/share-my-window.startup.log");

    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut log) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(log, "{message}");
    }

    eprintln!("{message}\n诊断日志：{}", log_path.display());
    #[cfg(windows)]
    if env::var("SWM_NO_ERROR_DIALOG").is_err() {
        tray::show_error(&format!("{message}\n\n诊断日志：{}", log_path.display()));
    }
}
