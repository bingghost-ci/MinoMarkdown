//! Where the server listens and how phones find it (T141): only the Mac's addresses on the local network, and a
//! Bonjour advertisement through macOS's own `dns_sd` (part of the system library; nothing is added for it).

use std::{ffi::{c_char, c_void, CString}, net::{IpAddr, Ipv4Addr, Ipv6Addr}};

/// True for an address phones on the same network can reach and nobody outside can: private and link-local IPv4,
/// and unique-local IPv6. Public, loopback, carrier-grade NAT (VPNs such as Tailscale) and IPv6 link-local
/// addresses (which need an interface to be named) are left out.
pub fn is_lan(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// The Mac's addresses on the local network right now, in a stable order.
pub fn local_addresses() -> Vec<IpAddr> {
    let mut found = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 { return found; }
    let mut cursor = list;
    while !cursor.is_null() {
        let entry = unsafe { &*cursor };
        cursor = entry.ifa_next;
        let up = entry.ifa_flags & libc::IFF_UP as u32 != 0 && entry.ifa_flags & libc::IFF_LOOPBACK as u32 == 0;
        if !up || entry.ifa_addr.is_null() { continue; }
        let address = match unsafe { (*entry.ifa_addr).sa_family } as i32 {
            libc::AF_INET => IpAddr::V4(Ipv4Addr::from(u32::from_be(unsafe { (*entry.ifa_addr.cast::<libc::sockaddr_in>()).sin_addr.s_addr }))),
            libc::AF_INET6 => IpAddr::V6(Ipv6Addr::from(unsafe { (*entry.ifa_addr.cast::<libc::sockaddr_in6>()).sin6_addr.s6_addr })),
            _ => continue,
        };
        if is_lan(address) && !found.contains(&address) { found.push(address); }
    }
    unsafe { libc::freeifaddrs(list) };
    found.sort_by_key(|address| (address.is_ipv6(), *address));
    found
}

#[link(name = "SystemConfiguration", kind = "framework")]
extern "C" {
    fn SCDynamicStoreCopyComputerName(store: *const c_void, encoding: *mut u32) -> core_foundation::string::CFStringRef;
}

/// The computer's name as the user set it in System Settings ("Bobby 的 MacBook Pro"), for the phone's list.
pub fn computer_name() -> String {
    use core_foundation::base::TCFType;
    let raw = unsafe { SCDynamicStoreCopyComputerName(std::ptr::null(), std::ptr::null_mut()) };
    let name = if raw.is_null() { String::new() } else { unsafe { core_foundation::string::CFString::wrap_under_create_rule(raw) }.to_string() };
    let name: String = name.chars().filter(|character| !character.is_control()).take(60).collect();
    if name.trim().is_empty() { "Mac".into() } else { name.trim().to_owned() }
}

type ServiceRef = *mut c_void;
type RegisterReply = extern "C" fn(ServiceRef, u32, i32, *const c_char, *const c_char, *const c_char, *mut c_void);

extern "C" {
    fn DNSServiceRegister(service: *mut ServiceRef, flags: u32, interface_index: u32, name: *const c_char, regtype: *const c_char, domain: *const c_char, host: *const c_char, port: u16, txt_len: u16, txt: *const c_void, callback: Option<RegisterReply>, context: *mut c_void) -> i32;
    fn DNSServiceRefDeallocate(service: ServiceRef);
}

/// A Bonjour advertisement of `_mino._tcp`, withdrawn when dropped. It names the protocol version and this Mac's
/// id, nothing about its files.
pub struct Advertisement(ServiceRef);

// The reference is only ever deallocated, once, from whichever thread drops it.
unsafe impl Send for Advertisement {}
unsafe impl Sync for Advertisement {}

impl Drop for Advertisement {
    fn drop(&mut self) { unsafe { DNSServiceRefDeallocate(self.0) } }
}

/// A TXT record: each entry is a length byte and the text.
fn txt(entries: &[String]) -> Vec<u8> {
    entries.iter().filter(|entry| entry.len() < 256).flat_map(|entry| std::iter::once(entry.len() as u8).chain(entry.bytes())).collect()
}

/// Advertises the server on `port` under the computer's name. With no callback, macOS registers it in the
/// background and keeps the name unique on the network by itself.
pub fn advertise(port: u16, computer_id: &str) -> Result<Advertisement, String> {
    let record = txt(&[format!("v={}", mino_remote_protocol::PROTOCOL_VERSION), format!("id={computer_id}")]);
    let service_type = CString::new(mino_remote_protocol::SERVICE_TYPE).map_err(|_| "BONJOUR_ERROR")?;
    let mut service: ServiceRef = std::ptr::null_mut();
    let status = unsafe {
        DNSServiceRegister(&mut service, 0, 0, std::ptr::null(), service_type.as_ptr(), std::ptr::null(), std::ptr::null(), port.to_be(), record.len() as u16, record.as_ptr().cast(), None, std::ptr::null_mut())
    };
    if status != 0 || service.is_null() { return Err("BONJOUR_ERROR".into()); }
    Ok(Advertisement(service))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_network_addresses_count() {
        for address in ["192.168.1.8", "10.0.0.2", "172.16.5.4", "172.31.255.1", "169.254.3.4", "fd12:3456::1", "fc00::1"] { assert!(is_lan(address.parse().unwrap()), "{address}"); }
        for address in ["8.8.8.8", "127.0.0.1", "100.64.0.1", "172.32.0.1", "0.0.0.0", "::1", "fe80::1", "2001:db8::1", "::"] { assert!(!is_lan(address.parse().unwrap()), "{address}"); }
        assert!(local_addresses().into_iter().all(is_lan));
    }

    #[test]
    fn a_txt_record_is_length_prefixed() {
        assert_eq!(txt(&["v=1".into(), "id=ab".into()]), b"\x03v=1\x05id=ab".to_vec());
        assert!(txt(&["x".repeat(300)]).is_empty());
    }

    #[test]
    fn the_computer_has_a_name() {
        let name = computer_name();
        assert!(!name.is_empty() && name.chars().count() <= 60);
    }
}
