use std::net::{IpAddr, SocketAddr};

#[cfg(windows)]
mod windows;

pub const DEFAULT_BIND: &str = "0.0.0.0:18787";

#[derive(Debug)]
pub struct NetworkConfig {
    pub bind: SocketAddr,
    pub public_origin: String,
    pub origin_source: &'static str,
}

// UDP connect selects a local route; no send/send_to is called and no payload is
// transmitted. Documentation-only destinations avoid depending on a live server.
#[cfg(not(windows))]
fn routed_ip(ipv4: bool) -> Option<IpAddr> {
    let (local, destination) = if ipv4 {
        ("0.0.0.0:0", "192.0.2.1:9")
    } else {
        ("[::]:0", "[2001:db8::1]:9")
    };
    let socket = std::net::UdpSocket::bind(local).ok()?;
    socket.connect(destination).ok()?;
    Some(socket.local_addr().ok()?.ip())
}

impl NetworkConfig {
    pub fn resolve(
        bind: Option<&str>,
        public_origin: Option<&str>,
        cert: Option<&str>,
        key: Option<&str>,
    ) -> Result<Self, String> {
        #[cfg(windows)]
        let discover = windows::lan_ip;
        #[cfg(not(windows))]
        let discover = routed_ip;
        Self::resolve_with(bind, public_origin, cert, key, discover)
    }

    // Inject discovery: tests need neither a network nor environment mutation.
    fn resolve_with(
        bind: Option<&str>,
        public_origin: Option<&str>,
        cert: Option<&str>,
        key: Option<&str>,
        discover: impl FnOnce(bool) -> Option<IpAddr>,
    ) -> Result<Self, String> {
        let bind: SocketAddr = bind
            .unwrap_or(DEFAULT_BIND)
            .parse()
            .map_err(|_| "SWM_BIND must be an IP address and port, e.g. 0.0.0.0:18787")?;
        if bind.port() == 0 {
            return Err(
                "SWM_BIND must use a nonzero port so invitations advertise a stable endpoint"
                    .into(),
            );
        }
        if cert.is_some() != key.is_some() {
            return Err("SWM_TLS_CERT and SWM_TLS_KEY must be provided together".into());
        }
        if cert.is_some_and(|value| value.trim().is_empty())
            || key.is_some_and(|value| value.trim().is_empty())
        {
            return Err("SWM_TLS_CERT and SWM_TLS_KEY must be nonempty PEM file paths".into());
        }
        let scheme = if cert.is_some() { "https" } else { "http" };
        let (public_origin, origin_source) = match public_origin {
            Some(value) if !value.trim().is_empty() => (value.to_owned(), "SWM_PUBLIC_ORIGIN"),
            Some(_) => return Err("SWM_PUBLIC_ORIGIN must not be empty".into()),
            None if bind.ip().is_unspecified() => {
                let ip = discover(bind.is_ipv4()).filter(|ip| {
                    ip.is_ipv4() == bind.is_ipv4() && !ip.is_unspecified()
                        && !ip.is_loopback() && !ip.is_multicast()
                        && !matches!(ip, IpAddr::V4(v) if v.is_broadcast())
                        && !matches!(ip, IpAddr::V6(v) if v.is_unicast_link_local())
                }).ok_or_else(|| format!(
                    "Cannot determine a LAN address for {bind}. Set SWM_PUBLIC_ORIGIN={scheme}://<LAN-IP-or-name>:{} (or set an explicit SWM_BIND address).", bind.port()))?;
                (
                    format!("{scheme}://{}", SocketAddr::new(ip, bind.port())),
                    if cfg!(windows) {
                        "auto-detected LAN adapter; override with SWM_PUBLIC_ORIGIN if needed"
                    } else {
                        "auto-detected system route; override with SWM_PUBLIC_ORIGIN if needed"
                    },
                )
            }
            None => (format!("{scheme}://{bind}"), "listener address"),
        };
        // HTTP and HTTPS are supported; identity and URL checks remain strict.
        let checked =
            share_my_window::Config::new(&public_origin, "x".repeat(32)).map_err(str::to_owned)?;
        if cert.is_some() && !checked.public_origin.starts_with("https://") {
            return Err("TLS requires an https SWM_PUBLIC_ORIGIN".into());
        }
        Ok(Self {
            bind,
            public_origin: checked.public_origin,
            origin_source,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn config(
        bind: Option<&str>,
        origin: Option<&str>,
        cert: Option<&str>,
        key: Option<&str>,
    ) -> Result<NetworkConfig, String> {
        NetworkConfig::resolve_with(bind, origin, cert, key, |v4| {
            Some(
                if v4 { "192.168.1.20" } else { "2001:db8::20" }
                    .parse()
                    .unwrap(),
            )
        })
    }
    #[test]
    fn default_is_all_ipv4_interfaces_with_http_and_a_real_high_port_origin() {
        let cfg = config(None, None, None, None).unwrap();
        assert_eq!(cfg.bind.to_string(), "0.0.0.0:18787");
        assert_eq!(cfg.public_origin, "http://192.168.1.20:18787");
        assert!(cfg.origin_source.starts_with("auto-detected"));
    }
    #[test]
    fn explicit_lan_http_and_https_origins_do_not_need_a_certificate() {
        for origin in [
            "http://192.168.1.20:18787",
            "http://share.example.lan:18787",
            "https://proxy.example.lan",
        ] {
            let cfg = NetworkConfig::resolve_with(None, Some(origin), None, None, |_| {
                panic!("explicit origin must not inspect routes")
            })
            .unwrap();
            assert_eq!(cfg.public_origin, origin);
            assert_eq!(cfg.origin_source, "SWM_PUBLIC_ORIGIN");
        }
    }
    #[test]
    fn wildcard_origins_are_rejected_in_both_modes() {
        for scheme in ["http", "https"] {
            for host in ["0.0.0.0", "[::]", "0"] {
                assert!(
                    config(None, Some(&format!("{scheme}://{host}:18787")), None, None).is_err()
                );
            }
        }
        assert!(config(None, Some(""), None, None).is_err());
    }
    #[test]
    fn route_failure_never_advertises_a_wildcard_or_loopback() {
        for ip in [
            None,
            Some("0.0.0.0"),
            Some("127.0.0.1"),
            Some("224.0.0.1"),
            Some("255.255.255.255"),
            Some("::1"),
        ] {
            let err = NetworkConfig::resolve_with(None, None, None, None, |_| {
                ip.map(|s| s.parse().unwrap())
            })
            .unwrap_err();
            assert!(err.contains("SWM_PUBLIC_ORIGIN=http://"));
        }
    }
    #[test]
    fn custom_ports_ipv6_and_concrete_listeners_are_preserved() {
        for (bind, origin) in [
            ("127.0.0.1:23456", "http://127.0.0.1:23456"),
            ("[::1]:23456", "http://[::1]:23456"),
            ("192.168.1.20:23456", "http://192.168.1.20:23456"),
            ("[::]:23456", "http://[2001:db8::20]:23456"),
        ] {
            assert_eq!(
                config(Some(bind), None, None, None).unwrap().public_origin,
                origin
            );
        }
    }
    #[test]
    fn optional_tls_is_supported_without_silent_downgrade() {
        let cfg = config(None, None, Some("cert.pem"), Some("key.pem")).unwrap();
        assert_eq!(cfg.public_origin, "https://192.168.1.20:18787");
        assert!(
            config(
                None,
                Some("http://192.168.1.20:18787"),
                Some("c"),
                Some("k")
            )
            .unwrap_err()
            .contains("TLS requires an https")
        );
        for (cert, key) in [(Some("c"), None), (None, Some("k")), (Some(""), Some("k"))] {
            assert!(config(None, None, cert, key).is_err());
        }
    }
    #[test]
    fn invalid_addresses_fail_before_listening() {
        for bind in ["invalid", "0.0.0.0:70000", "127.0.0.1:0"] {
            assert!(config(Some(bind), None, None, None).is_err());
        }
    }
}
