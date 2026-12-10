//! Phone viewing (T140–T147): the Mac side. The phone reads, never writes, and only inside folders the user chose
//! to share. `shares` keeps those folders and `read` answers what the phone asks of them; `server` is the only part
//! that touches the network, with `tls` and `pairing` deciding who may talk to it and `network` where it listens.
//! `service` runs it inside the app and holds the settings page's commands; `power` keeps the Mac awake on request.

#[cfg(debug_assertions)]
pub mod dev;
pub mod network;
pub mod pairing;
pub mod power;
pub mod read;
pub mod server;
pub mod shares;
pub mod service;
pub mod tls;

/// `count` random bytes from the system, as lowercase hex: ids for shared folders, devices and this Mac.
pub fn random_hex(count: usize) -> String {
    let mut bytes = vec![0u8; count];
    unsafe { libc::arc4random_buf(bytes.as_mut_ptr().cast(), bytes.len()); }
    crate::fs::hex(&bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn random_ids_differ_and_are_hex() {
        let (a, b) = (super::random_hex(16), super::random_hex(16));
        assert_ne!(a, b);
        assert!(a.len() == 32 && mino_remote_protocol::valid_id(&a));
    }
}
