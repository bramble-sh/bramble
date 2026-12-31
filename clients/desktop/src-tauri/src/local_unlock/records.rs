//! Credential Manager limits a password to 2,560 bytes of UTF-16. Publish a
//! new set of parts only after the last write succeeds. All names are reserved.

use super::{random_id, secure_store, valid_id, Result, ACCOUNT, UNAVAILABLE};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::sync::Mutex;

static LOCK: Mutex<()> = Mutex::new(());
const PART: usize = 1200;
const MAX_PARTS: usize = 256;

fn index() -> Result<Option<(String, usize)>> {
    let Some(value) = secure_store::read(ACCOUNT).map_err(|_| UNAVAILABLE)? else {
        return Ok(None);
    };
    let (id, count) = value.split_once(':').ok_or(UNAVAILABLE)?;
    let count = count.parse().map_err(|_| UNAVAILABLE)?;
    if !valid_id(id) || !(1..=MAX_PARTS).contains(&count) {
        return Err(UNAVAILABLE);
    }
    Ok(Some((id.to_string(), count)))
}

fn name(id: &str, part: usize) -> String {
    format!("{ACCOUNT}:{id}:{part}")
}

pub(super) fn read() -> Result<Option<String>> {
    let _guard = LOCK.lock().map_err(|_| UNAVAILABLE)?;
    let Some((id, count)) = index()? else {
        return Ok(None);
    };
    let mut encoded = String::new();
    for n in 0..count {
        let part = secure_store::read(&name(&id, n))
            .map_err(|_| UNAVAILABLE)?
            .ok_or(UNAVAILABLE)?;
        if part.is_empty() || part.len() > PART || (n + 1 < count && part.len() != PART) {
            return Err(UNAVAILABLE);
        }
        encoded.push_str(&part);
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| UNAVAILABLE)?;
    String::from_utf8(bytes).map(Some).map_err(|_| UNAVAILABLE)
}

fn cleanup(id: &str, count: usize) {
    for n in 0..count {
        let _ = secure_store::erase(&name(id, n));
    }
}

pub(super) fn replace(raw: Option<&str>) -> Result<()> {
    let _guard = LOCK.lock().map_err(|_| UNAVAILABLE)?;
    let old = index();
    if let Some(raw) = raw {
        old.as_ref().map_err(|_| UNAVAILABLE)?;
        let encoded = STANDARD.encode(raw);
        let count = encoded.len().div_ceil(PART);
        if !(1..=MAX_PARTS).contains(&count) {
            return Err(UNAVAILABLE);
        }
        let id = random_id()?;
        for (n, chunk) in encoded.as_bytes().chunks(PART).enumerate() {
            let text = std::str::from_utf8(chunk).map_err(|_| UNAVAILABLE)?;
            if secure_store::write(&name(&id, n), text).is_err() {
                cleanup(&id, n);
                return Err(UNAVAILABLE);
            }
        }
        if secure_store::write(ACCOUNT, &format!("{}:{count}", id.as_str())).is_err() {
            cleanup(&id, count);
            return Err(UNAVAILABLE);
        }
    } else {
        secure_store::erase(ACCOUNT).map_err(|_| UNAVAILABLE)?;
    }
    if let Ok(Some((id, count))) = old {
        cleanup(&id, count);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn large_enrollments_replace_and_remove_all_parts_and_fail_closed_when_incomplete() {
        let _guard = crate::pairing::test_lock();
        let data = "Family 🏠".repeat(900);
        replace(Some(&data)).unwrap();
        assert_eq!(read().unwrap().as_ref(), Some(&data));
        let (old, count) = index().unwrap().unwrap();
        assert!(count > 1);
        assert!(replace(Some(&"a".repeat(MAX_PARTS * PART))).is_err());
        assert_eq!(read().unwrap().as_ref(), Some(&data));
        replace(Some("updated")).unwrap();
        assert!(secure_store::read(&name(&old, 0)).unwrap().is_none());
        let (id, _) = index().unwrap().unwrap();
        let part = name(&id, 0);
        assert!(secure_store::secure_get(part.clone()).is_err());
        secure_store::erase(&part).unwrap();
        assert!(read().is_err());
        replace(None).unwrap();
        assert!(read().unwrap().is_none());
    }
}
