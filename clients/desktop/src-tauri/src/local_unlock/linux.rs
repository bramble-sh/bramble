//! Bind the password-protected envelope to this user, host and TPM. A user manager
//! may choose the protection itself. Check the actual credential before accepting it.

use super::{Device, Result, UNAVAILABLE};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::Write;
use std::process::{Command, Stdio};

pub struct Linux;

// User-scoped host + TPM variants from systemd's src/shared/creds-util.h.
fn bound(blob: &str) -> bool {
    let first: Vec<_> = blob
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .take(24)
        .collect();
    let Ok(bytes) = STANDARD.decode(first) else {
        return false;
    };
    let Some(id) = bytes.get(..16) else {
        return false;
    };
    matches!(
        u128::from_be_bytes(id.try_into().unwrap()),
        0x2a1f877a4275431ab3f9ed1f5d8f6601
            | 0xef4ac13679a9480ea7db68897f9f165d
            | 0xadbc4ca3efb64201ba881b6f2e4095ea
            | 0x16e492949f94400286758f94b7c52bc7
    )
}

fn creds(encrypt: bool, input: &[u8]) -> Result<Vec<u8>> {
    let mut child = Command::new("/usr/bin/systemd-creds")
        .args(["--user", "--no-ask-password", "--name=bramble-local-v1"])
        .args(if encrypt {
            ["--with-key=host+tpm2", "encrypt"]
        } else {
            ["--refuse-null", "decrypt"]
        })
        .args(["-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let sent = child.stdin.take().ok_or(UNAVAILABLE)?.write_all(input);
    let output = child.wait_with_output().map_err(|_| UNAVAILABLE)?;
    if sent.is_err() || !output.status.success() {
        return Err(UNAVAILABLE);
    }
    Ok(output.stdout)
}

impl Device for Linux {
    fn protect(&self, bytes: &[u8]) -> Result<String> {
        let blob = String::from_utf8(creds(true, bytes)?).map_err(|_| UNAVAILABLE)?;
        // Don't replace a working enrollment with a credential we can't read.
        if self.recover(&blob)? != bytes {
            return Err(UNAVAILABLE);
        }
        Ok(blob)
    }

    fn recover(&self, blob: &str) -> Result<Vec<u8>> {
        if !bound(blob) {
            return Err(UNAVAILABLE);
        }
        creds(false, blob.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_truncated_and_unrecognized_protection() {
        assert!(!bound("AA=="));
        assert!(!bound(&STANDARD.encode([0; 24])));
        assert!(bound(
            &STANDARD.encode(0x2a1f877a4275431ab3f9ed1f5d8f6601u128.to_be_bytes())
        ));
    }
}
