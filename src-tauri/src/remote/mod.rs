//! Phone viewing (T140–T147): the Mac side. The phone reads, never writes, and only inside folders the user chose
//! to share. `shares` keeps those folders, `read` answers what the phone asks of them; neither touches the network.

pub mod read;
pub mod shares;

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
