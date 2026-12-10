//! "Keep the Mac awake while phones read" (T142): an IOKit power assertion of the kind
//! `PreventUserIdleSystemSleep`. It stops idle sleep only; closing the lid, choosing Sleep or a low battery still
//! put the Mac to sleep, and the display may still turn off. Released when dropped.

use std::ffi::{c_void, CString};

type CFStringRef = *const c_void;
type IOPMAssertionID = u32;
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_IOPM_ASSERTION_LEVEL_ON: u32 = 255;
const K_IO_RETURN_SUCCESS: i32 = 0;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPMAssertionCreateWithName(kind: CFStringRef, level: u32, name: CFStringRef, id: *mut IOPMAssertionID) -> i32;
    fn IOPMAssertionRelease(id: IOPMAssertionID) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithCString(allocator: *const c_void, text: *const std::os::raw::c_char, encoding: u32) -> CFStringRef;
    fn CFRelease(value: *const c_void);
}

/// A string for IOKit, released after the call.
struct CfString(CFStringRef);
impl CfString {
    fn new(text: &str) -> Option<Self> {
        let text = CString::new(text).ok()?;
        // SAFETY: a NUL-terminated UTF-8 string; a null result is checked.
        let value = unsafe { CFStringCreateWithCString(std::ptr::null(), text.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
        (!value.is_null()).then_some(Self(value))
    }
}
impl Drop for CfString {
    // SAFETY: created above and owned here.
    fn drop(&mut self) { unsafe { CFRelease(self.0) } }
}

/// The name `pmset -g assertions` shows for Mino's assertion.
pub const ASSERTION_NAME: &str = "Mino: phones are reading shared folders";

/// A held assertion; dropping it lets the Mac sleep when idle again.
#[derive(Debug)]
pub struct Assertion(IOPMAssertionID);

impl Assertion {
    pub fn hold() -> Result<Self, String> {
        let kind = CfString::new("PreventUserIdleSystemSleep").ok_or("POWER_FAILED")?;
        let name = CfString::new(ASSERTION_NAME).ok_or("POWER_FAILED")?;
        let mut id: IOPMAssertionID = 0;
        // SAFETY: both strings live through the call and `id` is a valid out pointer.
        let result = unsafe { IOPMAssertionCreateWithName(kind.0, K_IOPM_ASSERTION_LEVEL_ON, name.0, &mut id) };
        if result == K_IO_RETURN_SUCCESS { Ok(Self(id)) } else { Err("POWER_FAILED".into()) }
    }
}

impl Drop for Assertion {
    // SAFETY: the id came from a successful create and is released once.
    fn drop(&mut self) { unsafe { IOPMAssertionRelease(self.0); } }
}

/// Whether the assertion should be held: only while the server runs and the user asked for it.
pub fn wanted(running: bool, keep_awake: bool) -> bool { running && keep_awake }

/// Makes `slot` hold the assertion exactly when it is wanted.
pub fn sync(slot: &mut Option<Assertion>, wanted: bool) -> Result<(), String> {
    match (wanted, slot.is_some()) {
        (true, false) => *slot = Some(Assertion::hold()?),
        (false, true) => *slot = None,
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `pmset -g assertions` lists for this process: the assertion is visible to the system while held.
    fn listed() -> bool {
        let output = std::process::Command::new("/usr/bin/pmset").args(["-g", "assertions"]).output().expect("pmset");
        let pid = format!("pid {}(", std::process::id());
        String::from_utf8_lossy(&output.stdout).lines().any(|line| line.contains(&pid) && line.contains(ASSERTION_NAME))
    }

    #[test]
    fn the_assertion_follows_the_switch_and_the_server() {
        assert!(!wanted(false, true) && !wanted(true, false) && wanted(true, true));
        let mut slot = None;
        sync(&mut slot, wanted(true, true)).unwrap();
        assert!(slot.is_some());
        assert!(listed(), "pmset should list the assertion while it is held");
        sync(&mut slot, true).unwrap();
        sync(&mut slot, wanted(false, true)).unwrap();
        assert!(slot.is_none());
        assert!(!listed(), "the assertion should be gone once released");
    }
}
