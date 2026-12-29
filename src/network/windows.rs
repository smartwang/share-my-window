use std::{
    mem::{size_of, zeroed},
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR},
    NetworkManagement::{
        IpHelper::{
            GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
            GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses, GetIfEntry2, IF_TYPE_ETHERNET_CSMACD,
            IF_TYPE_IEEE80211, IP_ADAPTER_ADDRESSES_LH, MIB_IF_ROW2,
        },
        Ndis::IfOperStatusUp,
    },
    Networking::WinSock::{
        AF_INET, AF_INET6, IpDadStatePreferred, SOCKADDR_IN, SOCKADDR_IN6, SOCKET_ADDRESS,
    },
};

#[derive(Debug)]
struct Candidate {
    ip: IpAddr,
    name: String,
    description: String,
    up: bool,
    preferred: bool,
    interface_type: u32,
    hardware: bool,
    gateway: bool,
    metric: u32,
    index: u32,
}

fn usable_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let octets = ip.octets();
            // Benchmark addresses are commonly assigned by proxy TUN drivers.
            !(ip.is_loopback()
                || ip.is_link_local()
                || ip.is_multicast()
                || octets[0] == 0
                || octets[0] >= 240
                || octets[0] == 198 && matches!(octets[1], 18 | 19))
        }
        IpAddr::V6(ip) => {
            !ip.is_unspecified()
                && !ip.is_loopback()
                && !ip.is_multicast()
                && !ip.is_unicast_link_local()
                && ip.to_ipv4_mapped().is_none()
        }
    }
}

fn excluded_adapter(candidate: &Candidate) -> bool {
    let label = format!("{} {}", candidate.name, candidate.description).to_ascii_lowercase();
    [
        "wintun",
        "tunnel",
        "tap-windows",
        "wireguard",
        "tailscale",
        "zerotier",
        "vpn",
        "anyconnect",
        "clash",
        "mihomo",
        "sing-box",
        "surge",
        "nekoray",
        "hiddify",
        "loopback",
        "host-only",
        "host only",
        "vmnet",
        "virtualbox host",
        "docker",
        "container",
        "wsl",
        "default switch",
        "bluetooth",
    ]
    .iter()
    .any(|word| label.contains(word))
        || label
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| {
                ["tun", "tap"].iter().any(|prefix| {
                    word.strip_prefix(prefix)
                        .is_some_and(|suffix| suffix.bytes().all(|b| b.is_ascii_digit()))
                })
            })
}

fn select(candidates: &[Candidate], ipv4: bool) -> Option<IpAddr> {
    candidates
        .iter()
        .filter(|c| {
            c.up
                && c.preferred
                && c.ip.is_ipv4() == ipv4
                && usable_ip(c.ip)
                && matches!(c.interface_type, IF_TYPE_ETHERNET_CSMACD | IF_TYPE_IEEE80211)
                && !excluded_adapter(c)
                // Bridged VM/external Hyper-V adapters may be the only LAN interface.
                && (c.hardware || c.gateway)
        })
        .min_by_key(|c| (!c.hardware, !c.gateway, c.metric, c.index, c.ip))
        .map(|c| c.ip)
}

pub(super) fn lan_ip(ipv4: bool) -> Option<IpAddr> {
    // Do not fall back to the default route: it may point straight back into a VPN.
    select(&adapters(ipv4).ok()?, ipv4)
}

fn adapters(ipv4: bool) -> Result<Vec<Candidate>, u32> {
    let family = if ipv4 { AF_INET } else { AF_INET6 };
    let mut bytes = 15 * 1024u32;
    for _ in 0..3 {
        // Use adapter-sized slots so both alignment and allocation lifetime satisfy
        // the linked structures returned by GetAdaptersAddresses.
        let slots = (bytes as usize).div_ceil(size_of::<IP_ADAPTER_ADDRESSES_LH>());
        let mut buffer: Vec<IP_ADAPTER_ADDRESSES_LH> =
            (0..slots).map(|_| unsafe { zeroed() }).collect();
        let result = unsafe {
            GetAdaptersAddresses(
                family as u32,
                GAA_FLAG_INCLUDE_GATEWAYS
                    | GAA_FLAG_SKIP_ANYCAST
                    | GAA_FLAG_SKIP_MULTICAST
                    | GAA_FLAG_SKIP_DNS_SERVER,
                ptr::null(),
                buffer.as_mut_ptr(),
                &mut bytes,
            )
        };
        if result == ERROR_BUFFER_OVERFLOW {
            continue;
        }
        if result != NO_ERROR {
            return Err(result);
        }
        let mut candidates = Vec::new();
        // All linked nodes and UTF-16 strings below belong to the live buffer.
        unsafe {
            let mut adapter = buffer.as_ptr();
            while let Some(a) = adapter.as_ref() {
                let mut row: MIB_IF_ROW2 = zeroed();
                row.InterfaceLuid = a.Luid;
                let hardware = GetIfEntry2(&mut row) == NO_ERROR
                    && row.InterfaceAndOperStatusFlags._bitfield & 1 != 0;
                let name = wide_string(a.FriendlyName);
                let description = wide_string(a.Description);
                let mut gateway = a.FirstGatewayAddress;
                let mut has_gateway = false;
                while let Some(g) = gateway.as_ref() {
                    has_gateway |= socket_ip(&g.Address)
                        .is_some_and(|ip| ip.is_ipv4() == ipv4 && !ip.is_unspecified());
                    gateway = g.Next;
                }
                let mut address = a.FirstUnicastAddress;
                while let Some(u) = address.as_ref() {
                    if let Some(ip) = socket_ip(&u.Address) {
                        candidates.push(Candidate {
                            ip,
                            name: name.clone(),
                            description: description.clone(),
                            up: a.OperStatus == IfOperStatusUp,
                            preferred: u.DadState == IpDadStatePreferred,
                            interface_type: a.IfType,
                            hardware,
                            gateway: has_gateway,
                            metric: if ipv4 { a.Ipv4Metric } else { a.Ipv6Metric },
                            index: if ipv4 {
                                a.Anonymous1.Anonymous.IfIndex
                            } else {
                                a.Ipv6IfIndex
                            },
                        });
                    }
                    address = u.Next;
                }
                adapter = a.Next;
            }
        }
        return Ok(candidates);
    }
    Err(ERROR_BUFFER_OVERFLOW)
}

unsafe fn wide_string(value: *const u16) -> String {
    if value.is_null() {
        return String::new();
    }
    let mut len = 0;
    unsafe {
        while *value.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(value, len))
    }
}

unsafe fn socket_ip(address: &SOCKET_ADDRESS) -> Option<IpAddr> {
    if address.lpSockaddr.is_null() || address.iSockaddrLength < size_of::<u16>() as i32 {
        return None;
    }
    unsafe {
        match (*address.lpSockaddr).sa_family {
            AF_INET if address.iSockaddrLength as usize >= size_of::<SOCKADDR_IN>() => {
                let socket = &*address.lpSockaddr.cast::<SOCKADDR_IN>();
                Some(Ipv4Addr::from(socket.sin_addr.S_un.S_addr.to_ne_bytes()).into())
            }
            AF_INET6 if address.iSockaddrLength as usize >= size_of::<SOCKADDR_IN6>() => {
                let socket = &*address.lpSockaddr.cast::<SOCKADDR_IN6>();
                Some(Ipv6Addr::from(socket.sin6_addr.u.Byte).into())
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(name: &str, ip: &str, hardware: bool, metric: u32) -> Candidate {
        Candidate {
            ip: ip.parse().unwrap(),
            name: name.into(),
            description: String::new(),
            up: true,
            preferred: true,
            interface_type: IF_TYPE_ETHERNET_CSMACD,
            hardware,
            gateway: true,
            metric,
            index: 4,
        }
    }

    #[test]
    fn physical_lan_wins_over_tun_and_vpn_default_routes() {
        let candidates = [
            candidate("Mihomo", "198.18.0.1", false, 0),
            candidate("tun0", "10.77.0.2", false, 1),
            candidate("Wintun Userspace Tunnel", "10.0.0.1", false, 1),
            candidate("Ethernet", "172.20.85.42", true, 25),
            candidate("vEthernet (WSL)", "172.22.0.1", false, 5),
        ];
        assert_eq!(select(&candidates, true), Some(candidates[3].ip));
    }

    #[test]
    fn vpn_only_does_not_silently_fall_back_to_tun() {
        for name in [
            "tun0",
            "TAP-Windows",
            "Meta Tunnel",
            "WireGuard",
            "Tailscale",
        ] {
            assert_eq!(select(&[candidate(name, "10.0.0.1", false, 1)], true), None);
        }
        let mut tunnel = candidate("Custom adapter", "10.0.0.1", false, 1);
        tunnel.interface_type = 131; // IF_TYPE_TUNNEL
        assert_eq!(select(&[tunnel], true), None);
    }

    #[test]
    fn unusable_and_unready_addresses_are_never_advertised() {
        for ip in [
            "0.0.0.0",
            "127.0.0.1",
            "169.254.1.1",
            "198.19.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "ff02::1",
            "::ffff:192.168.1.1",
        ] {
            let c = candidate("Ethernet", ip, true, 1);
            assert_eq!(select(&[c], !ip.contains(':')), None, "{ip}");
        }
        let mut c = candidate("Wi-Fi", "192.168.1.2", true, 1);
        c.up = false;
        assert_eq!(select(&[c], true), None);
        let mut c = candidate("Ethernet", "192.168.1.2", true, 1);
        c.preferred = false;
        assert_eq!(select(&[c], true), None);
    }

    #[test]
    fn multiple_lan_cards_use_gateway_then_metric_with_stable_ties() {
        let mut candidates = [
            candidate("Ethernet", "192.168.10.2", true, 1),
            candidate("Wi-Fi", "192.168.20.2", true, 30),
            candidate("Ethernet 2", "192.168.30.2", true, 20),
        ];
        candidates[0].gateway = false;
        assert_eq!(select(&candidates, true), Some(candidates[2].ip));
        candidates.reverse();
        assert_eq!(select(&candidates, true), Some(candidates[0].ip));
        candidates[1].metric = 20;
        candidates[1].index = 2;
        assert_eq!(select(&candidates, true), Some(candidates[1].ip));
    }

    #[test]
    fn offline_lan_and_bridged_vm_are_supported_without_preferring_host_only() {
        let mut lan = candidate("Ethernet", "192.168.1.2", true, 50);
        lan.gateway = false;
        let candidates = [
            candidate("vEthernet (External)", "192.168.1.3", false, 1),
            lan,
        ];
        assert_eq!(select(&candidates, true), Some(candidates[1].ip));
        assert_eq!(select(&candidates[..1], true), Some(candidates[0].ip));
        assert_eq!(
            select(
                &[candidate("VMware VMnet8", "192.168.88.1", false, 1)],
                true
            ),
            None
        );
    }

    #[test]
    fn ipv6_uses_same_adapter_policy_and_never_returns_ipv4() {
        let candidates = [
            candidate("tun0", "fd00::2", false, 1),
            candidate("Ethernet", "2001:db8::2", true, 20),
            candidate("Ethernet", "192.168.1.2", true, 10),
        ];
        assert_eq!(select(&candidates, false), Some(candidates[1].ip));
        assert_eq!(select(&candidates, true), Some(candidates[2].ip));
    }

    #[test]
    #[ignore = "uses the real Windows adapters; run manually for deployment verification"]
    fn current_machine_discovery() {
        let candidates = adapters(true).expect("Windows adapter enumeration failed");
        println!("Candidates: {candidates:#?}");
        let selected = select(&candidates, true).expect("No usable LAN adapter");
        println!("Selected LAN address: {selected}");
    }
}
