//! The files a command named, and no others: reading `--backup-file` and `import`'s file, writing
//! `export`'s. JavaScript has no file access of its own; a path reaches here only if the request
//! granted it, for reading or for writing. See docs/cli.md, Vaults.

use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};

use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::{args, CmdResult, Host, Reply};

/// Reads are bounded so one call can't ask for the whole of a huge file at once.
const MAX_READ: u64 = 16 * 1024 * 1024;

/// A KeePass database is opened whole; the apps take imports up to this size.
const MAX_KDBX: u64 = 50 * 1024 * 1024;

#[derive(Deserialize)]
struct PathArg {
    path: String,
}

#[derive(Deserialize)]
struct ReadArgs {
    path: String,
    offset: u64,
    length: u64,
}

#[derive(Deserialize)]
struct WriteArgs {
    path: String,
    replace: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenKdbx {
    path: String,
    password: Zeroizing<String>,
    key_file: Option<String>,
}

#[derive(Deserialize)]
struct SaveKdbx {
    path: String,
    password: Zeroizing<String>,
    entries: Vec<vault_crypto::SaveEntry>,
    replace: bool,
}

#[derive(Clone, Copy)]
enum Use {
    Read,
    Write,
    Either,
}

fn granted<'a>(host: &Host, path: &'a str, how: Use) -> Result<&'a Path, String> {
    let p = Path::new(path);
    let scope = host.scope()?;
    let named = |list: &[std::path::PathBuf]| list.iter().any(|g| g == p);
    let ok = match how {
        Use::Read => named(&scope.grants),
        Use::Write => named(&scope.writes),
        Use::Either => named(&scope.grants) || named(&scope.writes),
    };
    if ok {
        Ok(p)
    } else {
        Err(format!("{path} wasn't named on this command"))
    }
}

/// The granted file, opened once and checked as opened: a regular file and its size, or an error.
/// Every read goes through here, so the path can't be swapped between a check and the read for a
/// FIFO, whose open would block the agent's only thread (hence O_NONBLOCK, which a regular file
/// ignores), or for a link to a device that never ends.
fn open_regular(path: &Path) -> Result<(File, u64), String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    let file = options.open(path).map_err(at)?;
    let meta = file.metadata().map_err(at)?;
    if !meta.is_file() {
        return Err(format!("{} isn't a file", path.display()));
    }
    Ok((file, meta.len()))
}

fn refuse_existing(path: &Path, replace: bool) -> Result<(), String> {
    if !replace && path.exists() {
        return Err(format!("{} already exists", path.display()));
    }
    Ok(())
}

/// Written beside `path` and renamed into place once whole, owner-only from the start, so a
/// failed write never leaves a part of a file under the name asked for. The file beside it is a
/// new one nobody could have planted (`vault_store::create_beside`).
fn write_atomic(path: &Path, bytes: &[u8], replace: bool) -> Result<(), String> {
    refuse_existing(path, replace)?;
    let io = |e: std::io::Error| format!("{}: {e}", path.display());
    let (temp, mut file) = vault_store::create_beside(path).map_err(io)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    let renamed = written.and_then(|()| {
        refuse_existing(path, replace).map_err(std::io::Error::other)?;
        std::fs::rename(&temp, path)
    });
    if renamed.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    renamed.map_err(io)
}

pub fn dispatch(host: &Host, name: &str, raw: Value, bytes: Option<Vec<u8>>) -> CmdResult {
    match name {
        "stat" => {
            let a: PathArg = args(raw)?;
            let (_, size) = open_regular(granted(host, &a.path, Use::Read)?)?;
            Ok(Reply::Json(json!({ "size": size })))
        }
        "exists" => {
            let path = granted(host, &args::<PathArg>(raw)?.path, Use::Either)?.to_path_buf();
            Ok(Reply::Json(json!({ "exists": path.exists() })))
        }
        "read" => {
            let a: ReadArgs = args(raw)?;
            let path = granted(host, &a.path, Use::Read)?;
            let (mut file, _) = open_regular(path)?;
            file.seek(SeekFrom::Start(a.offset))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            file.take(a.length.min(MAX_READ))
                .read_to_end(&mut out)
                .map_err(|e| e.to_string())?;
            Ok(Reply::Bytes(out))
        }
        "write" => {
            let a: WriteArgs = args(raw)?;
            let path = granted(host, &a.path, Use::Write)?;
            let bytes = bytes.ok_or("fs_write needs the bytes to write")?;
            write_atomic(path, &bytes, a.replace)?;
            Ok(Reply::Json(json!({ "size": bytes.len() })))
        }
        // Read and opened here, so the database never crosses into JavaScript whole. Its
        // attachments are counted and dropped: this app keeps none.
        "open_kdbx" => {
            let a: OpenKdbx = args(raw)?;
            let path = granted(host, &a.path, Use::Read)?;
            let read = |p: &Path| -> Result<Zeroizing<Vec<u8>>, String> {
                let over = || format!("{} is over 50 MB", p.display());
                let (file, size) = open_regular(p)?;
                if size > MAX_KDBX {
                    return Err(over());
                }
                // Sized up front, so the bytes are never copied to a larger buffer and left behind.
                let mut out = Zeroizing::new(Vec::with_capacity(size as usize));
                file.take(MAX_KDBX + 1)
                    .read_to_end(&mut out)
                    .map_err(|e| format!("{}: {e}", p.display()))?;
                if out.len() as u64 > MAX_KDBX {
                    return Err(over());
                }
                Ok(out)
            };
            let file = read(path)?;
            let key = match &a.key_file {
                Some(k) => Some(read(granted(host, k, Use::Read)?)?),
                None => None,
            };
            let (entries, attachments) = vault_crypto::open_kdbx4_entries(
                &file,
                &a.password,
                key.as_deref().map(|k| &k[..]),
            )
            .map_err(|e| e.to_string())?;
            Reply::json(json!({ "entries": entries, "attachments": attachments }))
        }
        "save_kdbx" => {
            let a: SaveKdbx = args(raw)?;
            let path = granted(host, &a.path, Use::Write)?;
            refuse_existing(path, a.replace)?;
            let size = vault_crypto::save_to_path(None, &a.entries, &a.password, &[], path)?;
            Ok(Reply::Json(json!({ "size": size })))
        }
        other => Err(format!("unknown command fs_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{Asker, Question, Scope};
    use std::{future::Future, pin::Pin, rc::Rc};

    struct Silent;
    impl Asker for Silent {
        fn ask(&self, _: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
            Box::pin(async { Err("no".into()) })
        }
        fn say(&self, _: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
            Box::pin(async { Ok(()) })
        }
        fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
            Box::pin(async { true })
        }
    }

    #[test]
    fn only_a_granted_path_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("backup.bramble");
        std::fs::write(&file, b"0123456789").unwrap();
        let other = dir.path().join("secret");
        std::fs::write(&other, b"no").unwrap();
        let host = Host::new(dir.path().to_path_buf());
        *host.scope.borrow_mut() = Some(Scope {
            asker: Rc::new(Silent),
            grants: vec![file.clone()],
            writes: vec![],
        });
        let path = file.to_string_lossy().to_string();
        assert_eq!(
            dispatch(&host, "stat", json!({ "path": path }), None),
            Ok(Reply::Json(json!({ "size": 10 })))
        );
        assert_eq!(
            dispatch(
                &host,
                "read",
                json!({ "path": path, "offset": 2, "length": 3 }),
                None
            ),
            Ok(Reply::Bytes(b"234".to_vec()))
        );
        let refused = dispatch(
            &host,
            "read",
            json!({ "path": other.to_string_lossy(), "offset": 0, "length": 2 }),
            None,
        );
        assert!(refused.unwrap_err().contains("wasn't named"));
        *host.scope.borrow_mut() = None;
        assert!(dispatch(&host, "stat", json!({ "path": path }), None).is_err());
    }
    // Granted as a file, swapped after the command checked it: a FIFO would block the agent's
    // only thread at open, and /dev/zero would be read until memory ran out.
    #[cfg(unix)]
    #[test]
    fn a_granted_path_that_is_no_longer_a_file_is_refused_without_reading_it() {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("import.kdbx");
        let c = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let zero = dir.path().join("backup.bramble");
        std::os::unix::fs::symlink("/dev/zero", &zero).unwrap();
        let host = scoped(vec![fifo.clone(), zero.clone()], vec![]);
        for path in [&fifo, &zero] {
            let path = path.to_string_lossy();
            for (name, args) in [
                ("stat", json!({ "path": path })),
                ("read", json!({ "path": path, "offset": 0, "length": 8 })),
                ("open_kdbx", json!({ "path": path, "password": "pw" })),
            ] {
                let refused = dispatch(&host, name, args, None).unwrap_err();
                assert!(refused.contains("isn't a file"), "{name}: {refused}");
            }
        }
    }

    fn scoped(reads: Vec<std::path::PathBuf>, writes: Vec<std::path::PathBuf>) -> Host {
        let host = Host::new(std::env::temp_dir());
        *host.scope.borrow_mut() = Some(Scope {
            asker: Rc::new(Silent),
            grants: reads,
            writes,
        });
        host
    }

    #[test]
    fn only_a_path_granted_for_writing_is_written_whole_owner_only_and_not_over_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("vault.bramble");
        let read_only = dir.path().join("read-only");
        let host = scoped(vec![read_only.clone()], vec![out.clone()]);
        let write = |path: &std::path::Path, replace: bool, bytes: &[u8]| {
            dispatch(
                &host,
                "write",
                json!({ "path": path.to_string_lossy(), "replace": replace }),
                Some(bytes.to_vec()),
            )
        };
        assert!(write(&read_only, true, b"x")
            .unwrap_err()
            .contains("wasn't named"));
        assert!(!read_only.exists());
        let path = out.to_string_lossy().to_string();
        assert_eq!(
            dispatch(&host, "exists", json!({ "path": path }), None),
            Ok(Reply::Json(json!({ "exists": false })))
        );
        write(&out, false, b"first").unwrap();
        assert!(write(&out, false, b"second")
            .unwrap_err()
            .contains("already exists"));
        assert_eq!(std::fs::read(&out).unwrap(), b"first");
        write(&out, true, b"second").unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&out).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // Nothing left beside it.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_keepass_database_saves_and_opens_with_its_password_only() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("export.kdbx");
        let host = scoped(vec![out.clone()], vec![out.clone()]);
        let path = out.to_string_lossy().to_string();
        let entries = json!([{ "strings": [
            { "key": "Title", "value": "GitHub", "protected": false },
            { "key": "Password", "value": "hunter2", "protected": true },
        ] }]);
        dispatch(
            &host,
            "save_kdbx",
            json!({ "path": path, "password": "file pw", "entries": entries, "replace": false }),
            None,
        )
        .unwrap();
        let again = dispatch(
            &host,
            "save_kdbx",
            json!({ "path": path, "password": "file pw", "entries": entries, "replace": false }),
            None,
        );
        assert!(again.unwrap_err().contains("already exists"));
        let Ok(Reply::Json(opened)) = dispatch(
            &host,
            "open_kdbx",
            json!({ "path": path, "password": "file pw" }),
            None,
        ) else {
            panic!("didn't open");
        };
        assert_eq!(opened["attachments"], json!([]));
        let strings = &opened["entries"][0]["strings"];
        assert!(strings
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["value"] == "hunter2"));
        let wrong = dispatch(
            &host,
            "open_kdbx",
            json!({ "path": path, "password": "nope" }),
            None,
        );
        assert!(
            wrong.unwrap_err().contains("KDBX_"),
            "a code the TypeScript side reads"
        );
    }
}
