//! Attachment files on the native filesystem. See docs/file-attachments.md.
//!
//! Layout, one folder per vault under the app data dir, so nothing here can list, read or
//! delete another vault's files:
//!   blobs/<vaultId>/<hash>            a sealed attachment, named by the SHA-256 of its bytes
//!   blobs/<vaultId>/.staging-<key>    one being sealed or received; never listed as a blob
//!   blobs/<vaultId>/.landing-<hash>   one downloading from a mailbox, until its hash is checked
//! and under the app cache dir:
//!   open/<vaultId>/<token>/<name>     a decrypted copy handed to another app; swept on lock
//!   open/<vaultId>/kdbx-<id>/attachment-<n>  a KeePass import's attachments, until sealed; swept too
//!   open/<vaultId>/kdbx-<id>/<name>.kdbx     a KeePass export, until saved where the user chose; swept
//!
//! An attachment's bytes never cross into the webview to be sealed or opened. A picked file is
//! sealed from its path here, with the VEK this process holds, and a copy to open is decrypted
//! here straight to disk. Only backup and restore, and a mailbox upload, move blob bytes across,
//! and those go as raw IPC bytes rather than the JSON number arrays the rest of this IPC uses,
//! which would turn a 90 MB attachment into several hundred megabytes of JSON. A mailbox download
//! lands here directly (`files_download_blob`).
//!
//! As in storage.rs, `ops` takes its directories as parameters, so the part that can lose or
//! leak a file is testable without a running app.

use std::{
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Manager,
};

type CmdResult<T> = Result<T, String>;

/// A file the user picked in the native dialog: a grant to read it, not its path. The size is
/// read here so the core can refuse an oversized attachment before anything is sealed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedFile {
    token: String,
    name: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobEntry {
    hash: String,
    size: u64,
}

/// One attachment of a KeePass export, by its address in this vault's store, and the entry and
/// name it goes under.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KdbxFile {
    pub entry: u32,
    pub hash: String,
    pub size: u64,
    pub wrapped_fek: String,
    pub fek_iv: String,
    pub nonce_prefix: String,
    pub name: String,
}

/// A KeePass export written here, for the shell to copy where the user chooses, and the folder
/// it is in, for `files_discard_kdbx` once it is.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedKdbx {
    path: String,
    size: u64,
    dir: String,
}

pub(crate) mod ops {
    use std::{
        fs,
        io::{Read, Seek, SeekFrom, Write},
        path::{Path, PathBuf},
    };

    use serde::Serialize;
    use sha2::{Digest, Sha256};
    use vault_crypto::SealedFileBlob;

    use super::{BlobEntry, CmdResult, KdbxFile};
    use crate::storage::ops::{create_beside, restrict_dir, restrict_file, validate_vault_id};

    const STAGING: &str = ".staging-";
    /// A blob arriving from a mailbox, until its hash is checked. See `Landing`.
    const LANDING: &str = ".landing-";
    const OPEN_DIR: &str = "open";
    /// Not a vault id: `validate_vault_id` refuses the space.
    const NO_VAULT: &str = "no vault";
    /// Starts a KeePass folder's name. See `new_kdbx_dir`.
    const KDBX_DIR: &str = "kdbx-";
    /// Mirrors `MAX_ATTACHMENT_BYTES` in packages/core/src/backup/archive.ts.
    pub const MAX_ATTACHMENT_BYTES: u64 = 90 * 1024 * 1024;

    /// A path handed over to seal: a regular file, no larger than an attachment may be.
    fn attachable(src: &Path) -> CmdResult<()> {
        let meta = io(fs::metadata(src), "read the file")?;
        if !meta.is_file() {
            return Err("only a file can be attached".into());
        }
        if meta.len() > MAX_ATTACHMENT_BYTES {
            return Err("the file is too large to attach".into());
        }
        Ok(())
    }

    fn io<T>(r: std::io::Result<T>, what: &str) -> CmdResult<T> {
        r.map_err(|e| format!("{what}: {e}"))
    }

    fn not_found_ok(r: std::io::Result<()>, what: &str) -> CmdResult<()> {
        match r {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => io(other, what),
        }
    }

    /// Lowercase hex SHA-256: a blob's address, and its filename.
    pub fn validate_hash(hash: &str) -> CmdResult<()> {
        if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            Ok(())
        } else {
            Err("not a blob hash".into())
        }
    }

    /// A staging key or an open token: a hash or a UUID. One path segment, nothing that climbs.
    pub fn validate_key(key: &str) -> CmdResult<()> {
        if !key.is_empty() && key.len() <= 64 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            Ok(())
        } else {
            Err("invalid key".into())
        }
    }

    fn utf8(path: &Path) -> CmdResult<String> {
        path.to_str()
            .map(str::to_owned)
            .ok_or_else(|| "path is not valid UTF-8".to_string())
    }

    /// One vault's attachment folder, created owner-only.
    pub fn blob_dir(root: &Path, vault_id: &str) -> CmdResult<PathBuf> {
        validate_vault_id(vault_id)?;
        let blobs = root.join("blobs");
        io(fs::create_dir_all(&blobs), "create blobs dir")?;
        restrict_dir(&blobs)?;
        let dir = blobs.join(vault_id);
        io(fs::create_dir_all(&dir), "create vault blobs dir")?;
        restrict_dir(&dir)?;
        Ok(dir)
    }

    fn blob_path(root: &Path, vault_id: &str, hash: &str) -> CmdResult<PathBuf> {
        validate_hash(hash)?;
        Ok(blob_dir(root, vault_id)?.join(hash))
    }

    fn staging_path(root: &Path, vault_id: &str, key: &str) -> CmdResult<PathBuf> {
        validate_key(key)?;
        Ok(blob_dir(root, vault_id)?.join(format!("{STAGING}{key}")))
    }

    /// Seal a picked file into the vault's store. Sealed into staging and renamed onto its hash,
    /// because the address is the hash of the ciphertext and is only known once sealing ends; a
    /// failed seal leaves nothing published.
    pub fn seal(
        root: &Path,
        vault_id: &str,
        token: &str,
        src: &Path,
        meta_json: &str,
    ) -> CmdResult<SealedFileBlob> {
        let staging = staging_path(root, vault_id, token)?;
        let sealed = match vault_crypto::seal_file(
            utf8(src)?,
            utf8(&staging)?,
            meta_json.to_owned(),
            Some(vault_id.to_owned()),
        ) {
            Ok(sealed) => sealed,
            Err(e) => {
                let _ = fs::remove_file(&staging);
                return Err(e.to_string());
            }
        };
        restrict_file(&staging)?;
        let dst = blob_path(root, vault_id, &sealed.hash)?;
        io(fs::rename(&staging, &dst), "publish sealed file")?;
        Ok(sealed)
    }

    pub fn has(root: &Path, vault_id: &str, hash: &str) -> CmdResult<bool> {
        Ok(blob_path(root, vault_id, hash)?.is_file())
    }

    pub fn size(root: &Path, vault_id: &str, hash: &str) -> CmdResult<Option<u64>> {
        Ok(fs::metadata(blob_path(root, vault_id, hash)?)
            .ok()
            .filter(|m| m.is_file())
            .map(|m| m.len()))
    }

    /// Up to `length` bytes from `offset`. Room is made for what the file holds there, not for
    /// `length`, which the webview chose: one the allocator can't give would abort the app.
    fn read_range(path: &Path, offset: u64, length: u64) -> CmdResult<Vec<u8>> {
        let mut file = io(fs::File::open(path), "open")?;
        let size = io(file.metadata(), "stat")?.len();
        let length = length.min(size.saturating_sub(offset));
        io(file.seek(SeekFrom::Start(offset)), "seek")?;
        let mut out = Vec::new();
        out.try_reserve_exact(usize::try_from(length).map_err(|e| e.to_string())?)
            .map_err(|e| format!("read: {e}"))?;
        io(file.take(length).read_to_end(&mut out), "read")?;
        Ok(out)
    }

    pub fn read(root: &Path, vault_id: &str, hash: &str, offset: u64, length: u64) -> CmdResult<Vec<u8>> {
        read_range(&blob_path(root, vault_id, hash)?, offset, length)
    }

    pub fn remove(root: &Path, vault_id: &str, hash: &str) -> CmdResult<()> {
        not_found_ok(fs::remove_file(blob_path(root, vault_id, hash)?), "remove blob")
    }

    /// Every blob this vault holds. Filtered by the hash shape rather than by "not staging", so
    /// a sweep can never be handed a file this store does not understand.
    pub fn list(root: &Path, vault_id: &str) -> CmdResult<Vec<BlobEntry>> {
        let mut out = Vec::new();
        for entry in io(fs::read_dir(blob_dir(root, vault_id)?), "list blobs")? {
            let entry = io(entry, "list blobs")?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
            if validate_hash(&name).is_err() {
                continue;
            }
            let meta = io(entry.metadata(), "stat blob")?;
            if meta.is_file() {
                out.push(BlobEntry { hash: name, size: meta.len() });
            }
        }
        Ok(out)
    }

    pub fn append_staged(root: &Path, vault_id: &str, key: &str, bytes: &[u8]) -> CmdResult<()> {
        let path = staging_path(root, vault_id, key)?;
        let fresh = !path.exists();
        let mut file = io(
            fs::OpenOptions::new().create(true).append(true).open(&path),
            "open staging",
        )?;
        if fresh {
            restrict_file(&path)?;
        }
        io(file.write_all(bytes), "write staging")
    }

    pub fn staged_size(root: &Path, vault_id: &str, key: &str) -> CmdResult<u64> {
        Ok(fs::metadata(staging_path(root, vault_id, key)?)
            .map(|m| m.len())
            .unwrap_or(0))
    }

    pub fn read_staged(root: &Path, vault_id: &str, key: &str, offset: u64, length: u64) -> CmdResult<Vec<u8>> {
        read_range(&staging_path(root, vault_id, key)?, offset, length)
    }

    /// A blob arriving from a mailbox: written to `.landing-<hash>` as it streams and hashed on the
    /// way, then published under its hash only if the bytes hash to it. On every other path,
    /// including a drop partway, the file is removed. One per blob, so a retry after the app was
    /// killed mid-download writes over what that left rather than beside it.
    struct Landing {
        file: Option<fs::File>,
        path: PathBuf,
        dst: PathBuf,
        hasher: Sha256,
        written: u64,
        max: u64,
        kept: bool,
    }

    impl Landing {
        fn open(root: &Path, vault_id: &str, hash: &str, max: u64) -> CmdResult<Landing> {
            let dst = blob_path(root, vault_id, hash)?;
            let path = blob_dir(root, vault_id)?.join(format!("{LANDING}{hash}"));
            let file = io(fs::File::create(&path), "open landing")?;
            restrict_file(&path)?;
            Ok(Landing {
                file: Some(file),
                path,
                dst,
                hasher: Sha256::new(),
                written: 0,
                max,
                kept: false,
            })
        }

        fn write(&mut self, bytes: &[u8]) -> CmdResult<()> {
            self.written += bytes.len() as u64;
            if self.written > self.max {
                return Err("the blob is larger than a blob can be".into());
            }
            self.hasher.update(bytes);
            let file = self.file.as_mut().ok_or("landing closed")?;
            io(file.write_all(bytes), "write landing")
        }

        fn publish(mut self, hash: &str) -> CmdResult<()> {
            let digest: String = std::mem::take(&mut self.hasher)
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            if digest != hash {
                return Err("the downloaded blob does not match its hash".into());
            }
            // Closed before the rename, which Windows refuses on an open file.
            if let Some(file) = self.file.take() {
                io(file.sync_all(), "sync landing")?;
            }
            io(fs::rename(&self.path, &self.dst), "publish blob")?;
            self.kept = true;
            Ok(())
        }
    }

    impl Drop for Landing {
        fn drop(&mut self) {
            self.file.take();
            if !self.kept {
                let _ = fs::remove_file(&self.path);
            }
        }
    }

    /// Fetch a blob from a mailbox straight into the vault's folder. A 2xx is streamed, checked
    /// and published, and answered with its status; any other status is answered as it is, with
    /// nothing written. The time allowed is an upload's for the largest blob: a floor no working
    /// home connection is under.
    pub async fn download_blob(
        root: &Path,
        vault_id: &str,
        hash: &str,
        method: &str,
        url: reqwest::Url,
        headers: Vec<(String, String)>,
        max_bytes: u64,
    ) -> CmdResult<u16> {
        validate_hash(hash)?;
        let timeout = crate::net::upload_timeout_for(max_bytes);
        let mut res = crate::net::request(
            method,
            url,
            headers,
            reqwest::Body::from(Vec::new()),
            timeout,
        )
        .await?;
        let status = res.status().as_u16();
        if !res.status().is_success() {
            return Ok(status);
        }
        let mut landing = Landing::open(root, vault_id, hash, max_bytes)?;
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|e| format!("download failed: {e}"))?
        {
            landing.write(&chunk)?;
        }
        landing.publish(hash)?;
        Ok(status)
    }

    /// Promote a received blob. Only ever after the core has verified its hash.
    pub fn publish_staged(root: &Path, vault_id: &str, hash: &str) -> CmdResult<()> {
        let staging = staging_path(root, vault_id, hash)?;
        let dst = blob_path(root, vault_id, hash)?;
        io(fs::rename(staging, dst), "publish blob")
    }

    pub fn discard_staged(root: &Path, vault_id: &str, key: &str) -> CmdResult<()> {
        not_found_ok(fs::remove_file(staging_path(root, vault_id, key)?), "discard staging")
    }

    /// Erase a vault's whole attachment folder, for when the vault itself is deleted.
    pub fn delete_vault(root: &Path, vault_id: &str) -> CmdResult<()> {
        validate_vault_id(vault_id)?;
        match fs::remove_dir_all(root.join("blobs").join(vault_id)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => io(other, "delete vault attachments"),
        }
    }

    /// Draws nothing, yet reorders or hides what a name shows: `Invoice\u{202E}fdp.exe` reads
    /// as `Invoiceexe.pdf`. Bidi controls and invisible format characters, the set core's
    /// `decodeFileMeta` drops too.
    fn is_invisible_format(c: char) -> bool {
        matches!(
            c,
            '\u{061C}'
                | '\u{180E}'
                | '\u{200B}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
    }

    /// A name safe as one path segment. The sealed name is shown to the user, so it can hold
    /// anything; a separator would become a folder and `..` would climb out of it. Windows drops
    /// trailing dots and spaces, and takes `NUL.txt` or `COM1` for a device, not a file.
    pub fn file_name_for(name: &str) -> String {
        let cleaned: String = name
            .chars()
            .filter(|&c| !is_invisible_format(c))
            .map(|c| match c {
                '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' => '_',
                c if c.is_control() => '_',
                c => c,
            })
            .collect();
        let cleaned = cleaned
            .trim()
            .trim_start_matches('.')
            .trim_end_matches(['.', ' '])
            .to_string();
        if cleaned.is_empty() {
            "attachment".into()
        } else if is_windows_device(&cleaned) {
            format!("_{cleaned}")
        } else {
            cleaned
        }
    }

    /// CON, PRN, AUX, NUL, COM0-9 and LPT0-9 (with or without an extension), in any case.
    fn is_windows_device(name: &str) -> bool {
        let stem = name.split('.').next().unwrap_or(name).trim_end().to_ascii_uppercase();
        match stem.as_str() {
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" => true,
            s => {
                (s.starts_with("COM") || s.starts_with("LPT"))
                    && matches!(
                        s[3..].chars().collect::<Vec<_>>().as_slice(),
                        ['0'..='9' | '\u{B9}' | '\u{B2}' | '\u{B3}']
                    )
            }
        }
    }

    /// A vault's own decrypted copies, `<cache>/open/<vault>`, which its lock sweeps. An import
    /// that makes its vault has none yet.
    fn copies_dir(cache: &Path, vault_id: Option<&str>) -> CmdResult<PathBuf> {
        let open = cache.join(OPEN_DIR);
        match vault_id {
            Some(vault_id) => {
                validate_vault_id(vault_id)?;
                Ok(open.join(vault_id))
            }
            None => Ok(open.join(NO_VAULT)),
        }
    }

    /// `copies_dir`, created owner-only.
    fn make_copies_dir(cache: &Path, vault_id: Option<&str>) -> CmdResult<PathBuf> {
        let dir = copies_dir(cache, vault_id)?;
        for dir in [cache.join(OPEN_DIR), dir.clone()] {
            io(fs::create_dir_all(&dir), "create open dir")?;
            restrict_dir(&dir)?;
        }
        Ok(dir)
    }

    /// `<cache>/open/<vault>/<token>`, created owner-only. Never a KeePass folder, whose files the
    /// webview may read back, in any case: most file systems here ignore it.
    fn open_folder(cache: &Path, vault_id: &str, token: &str) -> CmdResult<PathBuf> {
        validate_key(token)?;
        if token.to_ascii_lowercase().starts_with(KDBX_DIR) {
            return Err("invalid key".into());
        }
        let dir = make_copies_dir(cache, Some(vault_id))?.join(token);
        io(fs::create_dir_all(&dir), "create open folder")?;
        restrict_dir(&dir)?;
        Ok(dir)
    }

    /// What sealing a picked file produced, and what scrubbing it came to when asked.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SealOutput {
        pub file: SealedFileBlob,
        pub scrub: Option<&'static str>,
    }

    /// Seal a file the user picked, scrubbing its metadata first when asked. The picked file is
    /// the user's own and never touched: the scrubbed copy goes among the decrypted copies, which
    /// every lock sweeps, and is deleted whether or not the seal succeeds.
    pub fn seal_picked(
        root: &Path,
        cache: &Path,
        vault_id: &str,
        token: &str,
        src: &Path,
        meta_json: &str,
        scrub: bool,
    ) -> CmdResult<SealOutput> {
        attachable(src)?;
        if !scrub {
            let file = seal(root, vault_id, token, src, meta_json)?;
            return Ok(SealOutput { file, scrub: None });
        }
        let dir = open_folder(cache, vault_id, token)?;
        let clean = dir.join("plaintext");
        let outcome = vault_crypto::scrub::scrub_path(src, &clean);
        let sealed = if outcome == vault_crypto::scrub::Outcome::Scrubbed {
            restrict_file(&clean).and_then(|_| seal(root, vault_id, token, &clean, meta_json))
        } else {
            seal(root, vault_id, token, src, meta_json)
        };
        // Best effort: the seal's result is what the caller needs, and the lock and startup
        // sweeps take a copy left behind.
        let _ = fs::remove_dir_all(&dir);
        Ok(SealOutput { file: sealed?, scrub: Some(outcome.as_str()) })
    }

    /// Seal bytes the webview already holds, as an import's files are, read from the export.
    /// Written among the decrypted copies, so a lock's sweep takes them if this is cut short,
    /// sealed from there as a picked file is, and deleted whether or not the seal succeeded.
    pub fn seal_bytes(
        root: &Path,
        cache: &Path,
        vault_id: &str,
        token: &str,
        bytes: &[u8],
        meta_json: &str,
    ) -> CmdResult<SealedFileBlob> {
        if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
            return Err("the file is too large to attach".into());
        }
        let dir = open_folder(cache, vault_id, token)?;
        let src = dir.join("plaintext");
        let sealed = io(fs::write(&src, bytes), "write import file")
            .and_then(|_| restrict_file(&src))
            .and_then(|_| seal(root, vault_id, token, &src, meta_json));
        not_found_ok(fs::remove_dir_all(&dir), "discard import file")?;
        sealed
    }

    /// Decrypt one attachment to `<cache>/open/<vault>/<token>/<name>`, marked as downloaded, and return
    /// that path.
    #[allow(clippy::too_many_arguments)]
    pub fn open_copy(
        root: &Path,
        cache: &Path,
        vault_id: &str,
        hash: &str,
        token: &str,
        name: &str,
        wrapped_fek: &str,
        fek_iv: &str,
        nonce_prefix: &str,
    ) -> CmdResult<PathBuf> {
        let src = blob_path(root, vault_id, hash)?;
        let dst = open_folder(cache, vault_id, token)?.join(file_name_for(name));
        vault_crypto::open_file_to_path(
            wrapped_fek.to_owned(),
            fek_iv.to_owned(),
            nonce_prefix.to_owned(),
            utf8(&src)?,
            utf8(&dst)?,
            Some(vault_id.to_owned()),
        )
        .map_err(|e| e.to_string())?;
        restrict_file(&dst)?;
        mark_downloaded(&dst)?;
        Ok(dst)
    }

    /// Mark a decrypted copy the way a browser marks a download, so the OS warns before running
    /// it from its folder as it would a file from the web. Linux has no such mark.
    #[cfg(target_os = "macos")]
    pub fn mark_downloaded(path: &Path) -> CmdResult<()> {
        use std::{
            ffi::{c_char, c_int, c_void, CString},
            os::unix::ffi::OsStrExt,
            time::{SystemTime, UNIX_EPOCH},
        };
        extern "C" {
            fn setxattr(
                path: *const c_char,
                name: *const c_char,
                value: *const c_void,
                size: usize,
                position: u32,
                options: c_int,
            ) -> c_int;
        }
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        // Flags, time, agent, event id: what Safari and Firefox write, less the event id.
        let value = format!("0281;{at:08x};Bramble;");
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "mark attachment as downloaded: path holds a NUL".to_string())?;
        // SAFETY: both strings are NUL-terminated and outlive the call; value is len bytes.
        let rc = unsafe {
            setxattr(
                c_path.as_ptr(),
                c"com.apple.quarantine".as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(format!("mark attachment as downloaded: {}", std::io::Error::last_os_error()))
        }
    }

    #[cfg(windows)]
    pub fn mark_downloaded(path: &Path) -> CmdResult<()> {
        let mut stream = path.as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        io(fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n"), "mark attachment as downloaded")
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    pub fn mark_downloaded(_path: &Path) -> CmdResult<()> {
        Ok(())
    }

    /// Bytes read to judge a copy's type.
    const HEAD_LEN: u64 = 8 * 1024;

    /// Whether a copy may go straight to the OS default app: a document or picture whose first
    /// bytes are what its extension says. Anything else could be a program, or a file whose
    /// default app runs what is in it, so it is shown in its folder instead.
    pub fn opens_directly(path: &Path) -> CmdResult<bool> {
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            return Ok(false);
        };
        let mut head = Vec::new();
        io(
            fs::File::open(path).and_then(|f| f.take(HEAD_LEN).read_to_end(&mut head)),
            "read attachment",
        )?;
        let h = head.as_slice();
        Ok(match ext.to_ascii_lowercase().as_str() {
            "pdf" => h.starts_with(b"%PDF-"),
            "png" => h.starts_with(b"\x89PNG\r\n\x1a\n"),
            "jpg" | "jpeg" => h.starts_with(&[0xFF, 0xD8, 0xFF]),
            "gif" => h.starts_with(b"GIF87a") || h.starts_with(b"GIF89a"),
            "webp" => h.len() >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WEBP",
            "heic" | "heif" => {
                h.len() >= 12
                    && &h[4..8] == b"ftyp"
                    && matches!(&h[8..12], b"heic" | b"heix" | b"mif1" | b"msf1")
            }
            "bmp" => h.starts_with(b"BM"),
            "tif" | "tiff" => h.starts_with(b"II*\0") || h.starts_with(b"MM\0*"),
            "txt" | "md" => is_plain_text(h),
            // The macro-free Office formats, zip containers. OpenDocument files can carry macros
            // under the same extensions, so they are shown in their folder.
            "docx" | "xlsx" | "pptx" => h.starts_with(b"PK\x03\x04"),
            _ => false,
        })
    }

    /// UTF-8 with no NUL. The head may end partway through a character.
    fn is_plain_text(head: &[u8]) -> bool {
        !head.contains(&0)
            && match std::str::from_utf8(head) {
                Ok(_) => true,
                Err(e) => e.error_len().is_none(),
            }
    }

    /// A fresh folder for one KeePass import's attachments or one export, among the decrypted
    /// copies, so the lock's sweep takes whatever an interrupted one leaves behind.
    pub fn new_kdbx_dir(cache: &Path, vault_id: Option<&str>) -> CmdResult<PathBuf> {
        let mut id = [0u8; 16];
        getrandom::fill(&mut id).map_err(|e| format!("KeePass folder id: {e}"))?;
        let name: String = id.iter().map(|b| format!("{b:02x}")).collect();
        Ok(make_copies_dir(cache, vault_id)?.join(format!("{KDBX_DIR}{name}")))
    }

    /// Whether `dir` is a folder `new_kdbx_dir` could have made. The webview names these
    /// paths back, so nothing else may be read or deleted through them.
    fn is_kdbx_dir(cache: &Path, dir: &Path) -> bool {
        let among_copies = dir.parent().is_some_and(|copies| {
            copies.parent() == Some(cache.join(OPEN_DIR).as_path())
                && copies
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n == NO_VAULT || validate_vault_id(n).is_ok())
        });
        among_copies
            && dir
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix(KDBX_DIR))
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
    }

    /// A file directly in a KeePass folder, and nowhere else.
    fn kdbx_file(cache: &Path, path: &Path) -> CmdResult<PathBuf> {
        match path.parent() {
            Some(dir) if is_kdbx_dir(cache, dir) && path.file_name().is_some() => {
                Ok(path.to_path_buf())
            }
            _ => Err("not a KeePass export".into()),
        }
    }

    /// Delete one KeePass folder, and only one.
    pub fn discard_kdbx_dir(cache: &Path, dir: &Path) -> CmdResult<()> {
        if !is_kdbx_dir(cache, dir) {
            return Err("not a KeePass folder".into());
        }
        not_found_ok(fs::remove_dir_all(dir), "discard KeePass folder")
    }

    /// Write a KeePass database holding `entries` and each of `files`, opened from this vault's
    /// store, to `<cache>/open/<vault>/kdbx-<id>/<name>`. Returns the file, its size and its folder.
    /// Whole or nothing: on failure the folder goes with whatever was written.
    pub fn save_kdbx(
        root: &Path,
        cache: &Path,
        vault_id: &str,
        name: &str,
        entries: &[vault_crypto::SaveEntry],
        password: &str,
        files: &[KdbxFile],
    ) -> CmdResult<(PathBuf, u64, PathBuf)> {
        let files = files
            .iter()
            .map(|f| {
                Ok(vault_crypto::KdbxExportFile {
                    blob_path: utf8(&blob_path(root, vault_id, &f.hash)?)?,
                    wrapped_fek: f.wrapped_fek.clone(),
                    fek_iv: f.fek_iv.clone(),
                    nonce_prefix: f.nonce_prefix.clone(),
                    size: f.size,
                    entry: f.entry,
                    name: f.name.clone(),
                })
            })
            .collect::<CmdResult<Vec<_>>>()?;
        let dir = new_kdbx_dir(cache, Some(vault_id))?;
        io(fs::create_dir(&dir), "create KeePass folder")?;
        restrict_dir(&dir)?;
        let out = dir.join(file_name_for(name));
        let written = vault_crypto::save_to_path(Some(vault_id), entries, password, &files, &out)
            .and_then(|size| restrict_file(&out).map(|()| size));
        match written {
            Ok(size) => Ok((out, size, dir)),
            Err(e) => {
                let _ = fs::remove_dir_all(&dir);
                Err(e)
            }
        }
    }

    /// Part of a KeePass export written here, for a shell that reads rather than copies it.
    pub fn read_kdbx(cache: &Path, path: &Path, offset: u64, length: u64) -> CmdResult<Vec<u8>> {
        read_range(&kdbx_file(cache, path)?, offset, length)
    }

    /// Copy a KeePass export written here to `dest`, beside it first and renamed into place, so
    /// the chosen path never holds half a database. The file beside it is a new one, owner-only,
    /// that nobody could have planted (`create_beside`): the folder the user picked may be one
    /// that others write to.
    pub fn export_kdbx(cache: &Path, src: &Path, dest: &Path) -> CmdResult<()> {
        let src = kdbx_file(cache, src)?;
        let (temp, mut file) = io(create_beside(dest), "export")?;
        let copied = io(
            fs::File::open(&src)
                .and_then(|mut from| std::io::copy(&mut from, &mut file))
                .and_then(|_| file.sync_all())
                .and_then(|()| fs::rename(&temp, dest)),
            "export",
        );
        if copied.is_err() {
            let _ = fs::remove_file(&temp);
        }
        copied
    }

    /// Delete a vault's decrypted copies, or with none named every one. There may be none. What
    /// the system won't delete, as Windows won't a file another app holds open, comes back.
    pub fn sweep_opened(cache: &Path, vault_id: Option<&str>) -> CmdResult<Vec<PathBuf>> {
        let dir = match vault_id {
            Some(_) => copies_dir(cache, vault_id)?,
            None => cache.join(OPEN_DIR),
        };
        let mut left = Vec::new();
        delete_all(&dir, &mut left);
        Ok(left)
    }

    /// Delete `path` with all that is in it, going on past what won't go, which is added to `left`.
    pub fn delete_all(path: &Path, left: &mut Vec<PathBuf>) {
        let before = left.len();
        let is_dir = fs::symlink_metadata(path).is_ok_and(|m| m.is_dir());
        if is_dir {
            for entry in fs::read_dir(path).into_iter().flatten().flatten() {
                delete_all(&entry.path(), left);
            }
        }
        if left.len() > before {
            return;
        }
        let deleted = if is_dir {
            fs::remove_dir(path)
        } else {
            fs::remove_file(path)
        };
        if not_found_ok(deleted, "").is_err() {
            left.push(path.to_path_buf());
        }
    }
}

// ---- Tauri commands: check the window, resolve the dirs, then defer to `ops` ----

/// Main window only, as with backup_send: a crate command is not gated by capabilities/*.json,
/// and the spotlight panel is deliberately the narrowest surface in the app.
fn main_only(window: &tauri::Window) -> CmdResult<()> {
    if window.label() == crate::lifetime::MAIN {
        Ok(())
    } else {
        Err("attachments are handled from the main window only".into())
    }
}

fn root(window: &tauri::Window) -> CmdResult<PathBuf> {
    main_only(window)?;
    crate::storage::data_dir(window.app_handle())
}

fn cache_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("no app cache dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create cache dir: {e}"))?;
    crate::storage::ops::restrict_dir(&dir)?;
    Ok(dir)
}

/// Pick a file in the native dialog. Returns a grant to read it, so the seal reads it here
/// directly and the webview never names a path.
#[tauri::command]
pub async fn files_pick(window: tauri::Window) -> CmdResult<Option<PickedFile>> {
    use tauri_plugin_dialog::DialogExt;
    main_only(&window)?;
    let app = window.app_handle().clone();
    // The blocking picker must not run on the main thread.
    let picked = tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_file())
        .await
        .map_err(|e| format!("file dialog: {e}"))?;
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| format!("picked path: {e}"))?;
    let size = std::fs::metadata(&path)
        .map_err(|e| format!("stat picked file: {e}"))?
        .len();
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment")
        .to_owned();
    let token = crate::path_grants::grant(crate::path_grants::Use::Read, path)?;
    Ok(Some(PickedFile { token, name, size }))
}

/// Seal a file the user picked, or one a KeePass import unpacked, named by its read grant.
#[tauri::command(async)]
pub fn files_seal(
    window: tauri::Window,
    vault_id: String,
    token: String,
    source: String,
    meta_json: String,
    scrub: bool,
) -> CmdResult<ops::SealOutput> {
    let root = root(&window)?;
    let cache = cache_dir(window.app_handle())?;
    let src = crate::path_grants::take(crate::path_grants::Use::Read, &source)?;
    ops::seal_picked(&root, &cache, &vault_id, &token, &src, &meta_json, scrub)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealBytesParams {
    vault_id: String,
    token: String,
    meta_json: String,
}

/// `files_seal` for bytes the webview already holds (an import's files), raw in the body. A raw
/// body leaves no JSON arguments, so the rest rides in one header, base64 because the name in
/// the metadata may not be ASCII and a header must be. See `ops::seal_bytes`.
#[tauri::command]
pub async fn files_seal_bytes(
    window: tauri::Window,
    request: Request<'_>,
) -> CmdResult<vault_crypto::SealedFileBlob> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let json = B64
        .decode(header(&request, "x-bramble-request")?)
        .map_err(|e| format!("seal parameters: {e}"))?;
    let params: SealBytesParams =
        serde_json::from_slice(&json).map_err(|e| format!("seal parameters: {e}"))?;
    let root = root(&window)?;
    let cache = cache_dir(window.app_handle())?;
    ops::seal_bytes(
        &root,
        &cache,
        &params.vault_id,
        &params.token,
        bytes,
        &params.meta_json,
    )
}

#[tauri::command(async)]
pub fn files_open_meta(
    window: tauri::Window,
    vault_id: String,
    wrapped_fek: String,
    fek_iv: String,
    meta_blob: String,
    meta_iv: String,
) -> CmdResult<String> {
    main_only(&window)?;
    vault_crypto::open_file_meta(wrapped_fek, fek_iv, meta_blob, meta_iv, Some(vault_id))
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn files_reseal_meta(
    window: tauri::Window,
    vault_id: String,
    wrapped_fek: String,
    fek_iv: String,
    meta_json: String,
) -> CmdResult<vault_crypto::MasterEncrypted> {
    main_only(&window)?;
    vault_crypto::reseal_file_meta(wrapped_fek, fek_iv, meta_json, Some(vault_id))
        .map_err(|e| e.to_string())
}

/// What Open did with an attachment.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Presented {
    /// Handed to the OS default app.
    Opened,
    /// Shown in its folder: not a type that is opened directly. See `ops::opens_directly`.
    Shown,
}

/// Decrypt an attachment to a temporary copy, and open it with the OS default app or show it in
/// its folder. The copy is deleted on lock, at startup and on quit (`sweep`): the other app reads
/// the file after this returns, so it cannot be deleted here.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn files_open(
    window: tauri::Window,
    vault_id: String,
    hash: String,
    token: String,
    name: String,
    wrapped_fek: String,
    fek_iv: String,
    nonce_prefix: String,
) -> CmdResult<Presented> {
    use tauri_plugin_opener::OpenerExt;
    let root = root(&window)?;
    let cache = cache_dir(window.app_handle())?;
    let copy = ops::open_copy(
        &root, &cache, &vault_id, &hash, &token, &name, &wrapped_fek, &fek_iv, &nonce_prefix,
    )?;
    if !ops::opens_directly(&copy)? {
        window
            .app_handle()
            .opener()
            .reveal_item_in_dir(&copy)
            .map_err(|e| format!("show attachment: {e}"))?;
        return Ok(Presented::Shown);
    }
    let copy = copy.to_str().ok_or("copy path is not valid UTF-8")?;
    crate::host_open::open_path(window.app_handle(), copy)
        .map_err(|e| format!("open attachment: {e}"))?;
    Ok(Presented::Opened)
}

/// Where a KeePass import unpacks its attachments. See `ops::new_kdbx_dir`.
pub(crate) fn new_kdbx_dir(
    window: &tauri::Window,
    vault_id: Option<&str>,
) -> CmdResult<PathBuf> {
    main_only(window)?;
    ops::new_kdbx_dir(&cache_dir(window.app_handle())?, vault_id)
}

/// Delete a KeePass import's unpacked attachments once they are sealed or the import is dropped,
/// or an export once it is saved.
#[tauri::command(async)]
pub fn files_discard_kdbx(window: tauri::Window, dir: String) -> CmdResult<()> {
    main_only(&window)?;
    ops::discard_kdbx_dir(&cache_dir(window.app_handle())?, Path::new(&dir))
}

/// Export the vault as a KeePass database, attachments included, opened here from the store
/// rather than carried through the webview. See `ops::save_kdbx`.
#[tauri::command(async)]
pub fn files_save_kdbx(
    window: tauri::Window,
    vault_id: String,
    name: String,
    entries: Vec<vault_crypto::SaveEntry>,
    password: String,
    files: Vec<KdbxFile>,
) -> CmdResult<SavedKdbx> {
    let root = root(&window)?;
    let cache = cache_dir(window.app_handle())?;
    let (path, size, dir) =
        ops::save_kdbx(&root, &cache, &vault_id, &name, &entries, &password, &files)?;
    Ok(SavedKdbx {
        path: path
            .to_str()
            .ok_or("export path is not valid UTF-8")?
            .to_owned(),
        size,
        dir: dir
            .to_str()
            .ok_or("export folder is not valid UTF-8")?
            .to_owned(),
    })
}

/// Raw bytes back, not a JSON number array.
#[tauri::command(async)]
pub fn files_read_kdbx(
    window: tauri::Window,
    path: String,
    offset: u64,
    length: u64,
) -> CmdResult<Response> {
    main_only(&window)?;
    let bytes = ops::read_kdbx(
        &cache_dir(window.app_handle())?,
        Path::new(&path),
        offset,
        length,
    )?;
    Ok(Response::new(bytes))
}

/// Copy a KeePass export to the path the user chose in the save dialog.
#[tauri::command(async)]
pub fn files_export_kdbx(window: tauri::Window, src: String, target: String) -> CmdResult<()> {
    main_only(&window)?;
    let cache = cache_dir(window.app_handle())?;
    let dest = crate::path_grants::take(crate::path_grants::Use::Write, &target)?;
    ops::export_kdbx(&cache, Path::new(&src), &dest)
}

/// Delete every decrypted copy and spend every path grant, for a page that starts: an earlier one's
/// import may have left some. A lock deletes a vault's without the page (`sweep`).
#[tauri::command(async)]
pub fn files_sweep_opened(window: tauri::Window) -> CmdResult<()> {
    main_only(&window)?;
    crate::path_grants::clear();
    sweep(None);
    Ok(())
}

/// Where the decrypted copies are, for a lock, which can come with no window to ask.
static CACHE: Mutex<Option<PathBuf>> = Mutex::new(None);

/// The copies a sweep couldn't delete, for `sweep_again`.
static LEFT: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn held<T>(of: &'static Mutex<T>) -> MutexGuard<'static, T> {
    of.lock().unwrap_or_else(|e| e.into_inner())
}

/// At launch, before any window: the copies a crash left go now.
pub fn start(app: &AppHandle) {
    match cache_dir(app) {
        Ok(cache) => {
            *held(&CACHE) = Some(cache);
            sweep(None);
        }
        Err(e) => log::warn!("opened attachments not deleted: {e}"),
    }
}

/// Delete a vault's decrypted copies, or with none named every one, whether or not another app
/// still shows one: when it locks, at launch and on quit.
pub fn sweep(vault_id: Option<&str>) {
    let Some(cache) = held(&CACHE).clone() else {
        return;
    };
    match ops::sweep_opened(&cache, vault_id) {
        Ok(left) if left.is_empty() => {}
        Ok(left) => {
            log::warn!("{} opened attachments not deleted yet", left.len());
            held(&LEFT).extend(left);
        }
        Err(e) => log::warn!("opened attachments not deleted: {e}"),
    }
}

/// Try again to delete what a sweep couldn't, until the app that holds it lets go.
pub fn sweep_again() {
    let mut left = held(&LEFT);
    for path in std::mem::take(&mut *left) {
        ops::delete_all(&path, &mut left);
    }
}

#[cfg(test)]
pub fn set_cache(cache: Option<&Path>) {
    *held(&CACHE) = cache.map(Path::to_path_buf);
    held(&LEFT).clear();
}

#[tauri::command(async)]
pub fn files_has(window: tauri::Window, vault_id: String, hash: String) -> CmdResult<bool> {
    ops::has(&root(&window)?, &vault_id, &hash)
}

#[tauri::command(async)]
pub fn files_size(window: tauri::Window, vault_id: String, hash: String) -> CmdResult<Option<u64>> {
    ops::size(&root(&window)?, &vault_id, &hash)
}

/// Raw bytes back, not a JSON number array.
#[tauri::command(async)]
pub fn files_read(
    window: tauri::Window,
    vault_id: String,
    hash: String,
    offset: u64,
    length: u64,
) -> CmdResult<Response> {
    Ok(Response::new(ops::read(&root(&window)?, &vault_id, &hash, offset, length)?))
}

#[tauri::command(async)]
pub fn files_remove(window: tauri::Window, vault_id: String, hash: String) -> CmdResult<()> {
    ops::remove(&root(&window)?, &vault_id, &hash)
}

#[tauri::command(async)]
pub fn files_list(window: tauri::Window, vault_id: String) -> CmdResult<Vec<BlobEntry>> {
    ops::list(&root(&window)?, &vault_id)
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> CmdResult<&'a str> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("missing {name}"))
}

/// Raw bytes in, with the vault and key in headers, since a raw body leaves no JSON arguments.
#[tauri::command]
pub async fn files_append_staged(window: tauri::Window, request: Request<'_>) -> CmdResult<()> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let vault_id = header(&request, "x-vault-id")?;
    let key = header(&request, "x-key")?;
    ops::append_staged(&root(&window)?, vault_id, key, bytes)
}

#[tauri::command(async)]
pub fn files_staged_size(window: tauri::Window, vault_id: String, key: String) -> CmdResult<u64> {
    ops::staged_size(&root(&window)?, &vault_id, &key)
}

#[tauri::command(async)]
pub fn files_read_staged(
    window: tauri::Window,
    vault_id: String,
    key: String,
    offset: u64,
    length: u64,
) -> CmdResult<Response> {
    Ok(Response::new(ops::read_staged(&root(&window)?, &vault_id, &key, offset, length)?))
}

#[tauri::command(async)]
pub fn files_publish_staged(window: tauri::Window, vault_id: String, hash: String) -> CmdResult<()> {
    ops::publish_staged(&root(&window)?, &vault_id, &hash)
}

#[tauri::command(async)]
pub fn files_discard_staged(window: tauri::Window, vault_id: String, key: String) -> CmdResult<()> {
    ops::discard_staged(&root(&window)?, &vault_id, &key)
}

#[tauri::command(async)]
pub fn files_delete_vault(window: tauri::Window, vault_id: String) -> CmdResult<()> {
    ops::delete_vault(&root(&window)?, &vault_id)
}

/// The protocol's largest blob (`MAX_BLOB_BYTES` in core's mailbox protocol).
const MAX_BLOB_BYTES: u64 = 95_000_000;

/// A mailbox attachment, streamed from the server into the vault's blob folder and kept only if
/// it hashes to its address: the bytes never enter the webview. Answers the server's status, a
/// 2xx meaning stored. The request is already signed by the caller.
#[tauri::command]
pub async fn files_download_blob(
    window: tauri::Window,
    vault_id: String,
    hash: String,
    method: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
) -> CmdResult<u16> {
    let root = root(&window)?;
    let url = reqwest::Url::parse(&url).map_err(|e| format!("http url: {e}"))?;
    ops::download_blob(
        &root,
        &vault_id,
        &hash,
        &method,
        url,
        headers.into_iter().collect(),
        MAX_BLOB_BYTES,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::ops;
    use std::fs;

    const VAULT: &str = "11111111-2222-4333-8444-555555555555";
    const OTHER: &str = "22222222-2222-4333-8444-555555555555";
    const HASH: &str = "abababababababababababababababababababababababababababababababab";

    // The core's keys are the process's, and the socket tests lock and unlock too, so these take
    // the crate's shared lock for vault_crypto state rather than one of their own.
    fn unlocked() -> std::sync::MutexGuard<'static, ()> {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        let held = crate::pairing::test_lock();
        vault_crypto::unlock_with_vek(B64.encode([0x5au8; 32]), Some(VAULT.into())).unwrap();
        held
    }

    fn hold(root: &std::path::Path, vault: &str, hash: &str, bytes: &[u8]) {
        ops::append_staged(root, vault, hash, bytes).unwrap();
        ops::publish_staged(root, vault, hash).unwrap();
    }

    #[test]
    fn each_vault_has_its_own_folder_and_cannot_reach_another() {
        let dir = tempfile::tempdir().unwrap();
        hold(dir.path(), VAULT, HASH, b"one");
        assert!(ops::has(dir.path(), VAULT, HASH).unwrap());
        // Same hash asked of another vault: not there, and a remove from it cannot touch ours.
        assert!(!ops::has(dir.path(), OTHER, HASH).unwrap());
        ops::remove(dir.path(), OTHER, HASH).unwrap();
        assert!(ops::has(dir.path(), VAULT, HASH).unwrap());
    }

    #[test]
    fn ids_hashes_and_keys_that_could_climb_out_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["", "..", "../x", "a/b", "a b"] {
            assert!(ops::blob_dir(dir.path(), bad).is_err(), "vault id {bad:?}");
        }
        for bad in ["../etc", "ABABAB", &HASH[1..], "zz"] {
            assert!(ops::has(dir.path(), VAULT, bad).is_err(), "hash {bad:?}");
        }
        for bad in ["", "../x", "a/b", "a.b"] {
            assert!(ops::staged_size(dir.path(), VAULT, bad).is_err(), "key {bad:?}");
        }
    }

    #[test]
    fn staging_is_kept_out_of_the_listing_until_published() {
        let dir = tempfile::tempdir().unwrap();
        ops::append_staged(dir.path(), VAULT, HASH, b"part").unwrap();
        ops::append_staged(dir.path(), VAULT, HASH, b"ial").unwrap();
        assert_eq!(ops::staged_size(dir.path(), VAULT, HASH).unwrap(), 7);
        assert!(ops::list(dir.path(), VAULT).unwrap().is_empty());
        ops::publish_staged(dir.path(), VAULT, HASH).unwrap();
        let listed = ops::list(dir.path(), VAULT).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(ops::read(dir.path(), VAULT, HASH, 0, 100).unwrap(), b"partial");
        assert_eq!(ops::read(dir.path(), VAULT, HASH, 2, 3).unwrap(), b"rti");
    }

    #[test]
    fn a_read_makes_room_only_for_what_the_file_holds() {
        let dir = tempfile::tempdir().unwrap();
        ops::append_staged(dir.path(), VAULT, HASH, b"partial").unwrap();
        let staged = ops::read_staged(dir.path(), VAULT, HASH, 2, 1 << 30).unwrap();
        assert_eq!(staged, b"rtial");
        assert!(staged.capacity() <= 7, "{}", staged.capacity());
        ops::publish_staged(dir.path(), VAULT, HASH).unwrap();
        let whole = ops::read(dir.path(), VAULT, HASH, 0, u64::MAX).unwrap();
        assert_eq!(whole, b"partial");
        assert!(whole.capacity() <= 7, "{}", whole.capacity());
        assert!(ops::read(dir.path(), VAULT, HASH, 100, 5)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn deleting_a_vault_takes_only_its_attachments() {
        let dir = tempfile::tempdir().unwrap();
        hold(dir.path(), VAULT, HASH, b"one");
        hold(dir.path(), OTHER, HASH, b"two");
        ops::delete_vault(dir.path(), VAULT).unwrap();
        assert!(!ops::has(dir.path(), VAULT, HASH).unwrap());
        assert!(ops::has(dir.path(), OTHER, HASH).unwrap());
        ops::delete_vault(dir.path(), VAULT).unwrap(); // again: nothing there, still fine
    }

    // The sealed name is attacker-influenced on an import path and becomes a filename here.
    #[test]
    fn a_name_cannot_become_a_path() {
        assert_eq!(ops::file_name_for("tax/2026.pdf"), "tax_2026.pdf");
        assert_eq!(ops::file_name_for("..\\..\\evil"), "_.._evil");
        assert_eq!(ops::file_name_for(".."), "attachment");
        assert_eq!(ops::file_name_for("   "), "attachment");
        assert_eq!(ops::file_name_for("ok name.pdf"), "ok name.pdf");
        assert_eq!(ops::file_name_for("bad\u{0}name"), "bad_name");
        assert_eq!(ops::file_name_for("NUL.txt"), "_NUL.txt");
        assert_eq!(ops::file_name_for("com1"), "_com1");
        assert_eq!(ops::file_name_for("Lpt9.tar.gz"), "_Lpt9.tar.gz");
        assert_eq!(ops::file_name_for("CON .pdf"), "_CON .pdf");
        assert_eq!(ops::file_name_for("COM\u{B9}"), "_COM\u{B9}");
        assert_eq!(ops::file_name_for("Console.txt"), "Console.txt");
        assert_eq!(ops::file_name_for("COM10.txt"), "COM10.txt");
        assert_eq!(ops::file_name_for("nullable.txt"), "nullable.txt");
        assert_eq!(ops::file_name_for("report.pdf. ."), "report.pdf");
        assert_eq!(ops::file_name_for("setup.exe."), "setup.exe");
    }

    // The seal reads only a regular file, no larger than an attachment may be, whatever path it
    // was granted.
    #[test]
    fn only_a_file_small_enough_is_sealed() {
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let meta = r#"{"name":"x","mime":""}"#;
        let refused = |src: &std::path::Path| match ops::seal_picked(
            dir.path(),
            cache.path(),
            VAULT,
            "tok-r",
            src,
            meta,
            false,
        ) {
            Err(e) => e,
            Ok(_) => panic!("sealed {}", src.display()),
        };
        assert!(refused(dir.path()).contains("only a file"));
        let big = dir.path().join("big.bin");
        fs::File::create(&big)
            .unwrap()
            .set_len(ops::MAX_ATTACHMENT_BYTES + 1)
            .unwrap();
        assert!(refused(&big).contains("too large"));
        #[cfg(unix)]
        {
            let fifo = dir.path().join("pipe");
            assert!(std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap()
                .success());
            assert!(refused(&fifo).contains("only a file"));
        }
        let bytes = vec![0u8; ops::MAX_ATTACHMENT_BYTES as usize + 1];
        let sealed = ops::seal_bytes(dir.path(), cache.path(), VAULT, "tok-b", &bytes, meta);
        assert!(matches!(sealed, Err(e) if e.contains("too large")));
        assert_eq!(ops::staged_size(dir.path(), VAULT, "tok-r").unwrap(), 0);
    }

    // A name shows and saves as the type it is, whatever another device sealed into it.
    #[test]
    fn a_name_cannot_hide_its_extension() {
        assert_eq!(ops::file_name_for("Invoice 2026\u{202E}fdp.exe"), "Invoice 2026fdp.exe");
        assert_eq!(ops::file_name_for("a\u{2067}b\u{2069}\u{200F}.exe"), "ab.exe");
        assert_eq!(ops::file_name_for("\u{200B}\u{FEFF}"), "attachment");
        // Joiners stay: scripts and emoji need them.
        assert_eq!(ops::file_name_for("می\u{200C}خواهم.txt"), "می\u{200C}خواهم.txt");
    }

    // Only a document or picture whose bytes match its extension goes to the default app.
    #[test]
    fn only_documents_and_pictures_open_directly() {
        let dir = tempfile::tempdir().unwrap();
        let judge = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            ops::opens_directly(&path).unwrap()
        };
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
        assert!(judge("scan.pdf", b"%PDF-1.7\n"));
        assert!(judge("SCAN.PDF", b"%PDF-1.4\n"));
        assert!(judge("photo.png", png));
        assert!(judge("photo.jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(judge("photo.heic", b"\0\0\0\x18ftypheic\0\0\0\0"));
        assert!(judge("notes.txt", "café\nline two".as_bytes()));
        assert!(judge("letter.docx", b"PK\x03\x04rest"));

        assert!(!judge("invoice.pdf", b"MZ\x90\0"), "bytes that aren't a PDF");
        assert!(!judge("photo.png", b"<svg onload=x>"));
        assert!(!judge("notes.txt", b"MZ\0\0\x03"), "a NUL is not text");
        for name in [
            "setup.exe", "run.bat", "x.lnk", "x.hta", "report.terminal", "x.term", "x.command",
            "x.app", "x.desktop", "x.sh", "page.html", "image.svg", "macro.docm", "sheet.csv",
            "noextension",
        ] {
            assert!(!judge(name, b"%PDF-1.7\n"), "{name}");
        }
        // OpenDocument files can carry macros under their usual extensions.
        for name in ["letter.odt", "sheet.ods", "slides.odp"] {
            assert!(!judge(name, b"PK\x03\x04rest"), "{name}");
        }
    }

    // A decrypted copy carries the mark a browser puts on a download.
    #[test]
    fn a_decrypted_copy_is_marked_as_downloaded() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("setup.exe");
        fs::write(&src, b"MZ\x90\0").unwrap();
        let sealed = ops::seal(dir.path(), VAULT, "tok-m", &src, r#"{"name":"setup.exe","mime":""}"#)
            .unwrap();
        let copy = ops::open_copy(
            dir.path(), cache.path(), VAULT, &sealed.hash, "open-m", "setup.exe",
            &sealed.wrapped_fek, &sealed.fek_iv, &sealed.nonce_prefix,
        )
        .unwrap();
        #[cfg(target_os = "macos")]
        {
            let out = std::process::Command::new("/usr/bin/xattr")
                .args(["-p", "com.apple.quarantine"])
                .arg(&copy)
                .output()
                .unwrap();
            let mark = String::from_utf8(out.stdout).unwrap();
            assert!(mark.starts_with("0281;") && mark.contains(";Bramble;"), "{mark:?}");
        }
        #[cfg(windows)]
        {
            let mut stream = copy.as_os_str().to_owned();
            stream.push(":Zone.Identifier");
            assert!(fs::read_to_string(stream).unwrap().contains("ZoneId=3"));
        }
        assert!(!ops::opens_directly(&copy).unwrap());
        ops::sweep_opened(cache.path(), Some(VAULT)).unwrap();
        vault_crypto::lock();
    }

    // The webview names the folder to discard, so only one an import or export made may go.
    #[test]
    fn a_keepass_folder_is_discarded_and_nothing_else_is() {
        let cache = tempfile::tempdir().unwrap();
        let ours = ops::new_kdbx_dir(cache.path(), Some(VAULT)).unwrap();
        fs::create_dir_all(&ours).unwrap();
        fs::write(ours.join("attachment-0"), b"x").unwrap();
        let copies = cache.path().join("open").join(VAULT);
        let elsewhere = copies.join("some-copy");
        fs::create_dir_all(&elsewhere).unwrap();

        for bad in [
            cache.path().to_path_buf(),
            cache.path().join("open"),
            copies.clone(),
            elsewhere.clone(),
            cache.path().join("open").join(ours.file_name().unwrap()),
            cache
                .path()
                .join("open")
                .join("..")
                .join(ours.file_name().unwrap()),
            ours.join(".."),
            cache.path().join("kdbx-00000000000000000000000000000000"),
        ] {
            assert!(
                ops::discard_kdbx_dir(cache.path(), &bad).is_err(),
                "{}",
                bad.display()
            );
        }
        assert!(elsewhere.exists());

        ops::discard_kdbx_dir(cache.path(), &ours).unwrap();
        assert!(!ours.exists());
        // Gone already: still fine.
        ops::discard_kdbx_dir(cache.path(), &ours).unwrap();
        // And the lock's sweep would have taken it anyway: it lives among the decrypted copies.
        assert_eq!(ours.parent(), Some(copies.as_path()));

        // A setup import has no vault yet, and its folder goes the same way.
        let setup = ops::new_kdbx_dir(cache.path(), None).unwrap();
        fs::create_dir_all(&setup).unwrap();
        ops::discard_kdbx_dir(cache.path(), &setup).unwrap();
        assert!(!setup.exists());
    }

    // The webview names an opened file's folder, and names a KeePass one back to read from it.
    #[test]
    fn an_opened_file_never_lands_in_a_keepass_folder() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("a.txt");
        fs::write(&src, b"plain").unwrap();
        let sealed = ops::seal(dir.path(), VAULT, "tok-k", &src, r#"{"name":"a.txt","mime":""}"#)
            .unwrap();
        let open_as = |token: &str| {
            ops::open_copy(
                dir.path(), cache.path(), VAULT, &sealed.hash, token, "a.txt",
                &sealed.wrapped_fek, &sealed.fek_iv, &sealed.nonce_prefix,
            )
        };
        let id = "0".repeat(32);
        // A file system that ignores case takes them all for the same folder.
        for token in [format!("kdbx-{id}"), format!("KDBX-{id}"), format!("Kdbx-{id}")] {
            assert!(open_as(&token).is_err(), "{token}");
        }
        assert!(!cache.path().join("open").join(VAULT).join(format!("kdbx-{id}")).exists());
        let copy = open_as("0b9e6f0e-8c1d-4c53-9d0a-6a1f6f3a2b11").unwrap();
        assert!(ops::read_kdbx(cache.path(), &copy, 0, 5).is_err());
        ops::sweep_opened(cache.path(), Some(VAULT)).unwrap();
        vault_crypto::lock();
    }

    #[test]
    fn a_vaults_lock_takes_its_own_copies_and_leaves_another_vaults() {
        let cache = tempfile::tempdir().unwrap();
        let copy_in = |vault| {
            let dir = ops::new_kdbx_dir(cache.path(), vault).unwrap();
            fs::create_dir_all(&dir).unwrap();
            dir
        };
        let (ours, theirs, setup) = (copy_in(Some(VAULT)), copy_in(Some(OTHER)), copy_in(None));
        ops::sweep_opened(cache.path(), Some(VAULT)).unwrap();
        assert!(!ours.exists() && theirs.exists() && setup.exists());
        // Swept already: still fine. And a name that climbs sweeps nothing.
        ops::sweep_opened(cache.path(), Some(VAULT)).unwrap();
        assert!(ops::sweep_opened(cache.path(), Some("..")).is_err());
        assert!(theirs.exists());
        ops::sweep_opened(cache.path(), None).unwrap();
        assert!(!theirs.exists() && !setup.exists());
    }

    // As Windows does with a file another app holds open: here its folder refuses.
    #[cfg(unix)]
    #[test]
    fn a_copy_that_wont_go_leaves_the_others_no_less_deleted_and_goes_later() {
        use std::os::unix::fs::PermissionsExt;
        let _g = crate::pairing::test_lock();
        let cache = tempfile::tempdir().unwrap();
        super::set_cache(Some(cache.path()));
        let copies = cache.path().join("open").join(VAULT);
        let copy_in = |token: &str| {
            let dir = copies.join(token);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("scan.pdf"), b"plain").unwrap();
            dir.join("scan.pdf")
        };
        let all: Vec<_> = ["a", "b", "c"].map(copy_in).into();
        let held = all[1].parent().unwrap();
        fs::set_permissions(held, fs::Permissions::from_mode(0o500)).unwrap();
        super::sweep(Some(VAULT));
        assert_eq!(
            all.iter().map(|c| c.exists()).collect::<Vec<_>>(),
            [false, true, false]
        );

        // The vault is open again, with a copy of its own.
        let since = copy_in("d");
        super::sweep_again();
        assert!(all[1].exists());
        fs::set_permissions(held, fs::Permissions::from_mode(0o700)).unwrap();
        super::sweep_again();
        assert!(!all[1].exists() && since.exists());
        super::set_cache(None);
    }

    // A link among the copies goes, and what it points at stays.
    #[cfg(unix)]
    #[test]
    fn a_sweep_never_follows_a_link_out_of_the_copies() {
        let cache = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let kept = elsewhere.path().join("mine.txt");
        fs::write(&kept, b"mine").unwrap();
        let copies = cache.path().join("open").join(VAULT);
        fs::create_dir_all(&copies).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), copies.join("link")).unwrap();
        assert!(ops::sweep_opened(cache.path(), Some(VAULT)).unwrap().is_empty());
        assert!(!copies.exists() && kept.exists());
    }

    // One vault's key must never open another's attachment, whatever the window asks for.
    #[test]
    fn a_copy_opens_only_with_its_own_vaults_key() {
        let _vek = unlocked();
        crate::open_vaults::testing::open(OTHER);
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("note.txt");
        fs::write(&src, b"mine").unwrap();
        let sealed = ops::seal(dir.path(), VAULT, "tok-1", &src, "{}").unwrap();
        let bytes = fs::read(dir.path().join("blobs").join(VAULT).join(&sealed.hash)).unwrap();
        hold(dir.path(), OTHER, &sealed.hash, &bytes);
        let open = |vault: &str| {
            ops::open_copy(
                dir.path(), cache.path(), vault, &sealed.hash, "open-1", "note.txt",
                &sealed.wrapped_fek, &sealed.fek_iv, &sealed.nonce_prefix,
            )
        };
        assert!(open(OTHER).is_err());
        assert_eq!(fs::read(open(VAULT).unwrap()).unwrap(), b"mine");
        vault_crypto::lock();
    }

    // Seal and open against the real core, with a VEK loaded, end to end on disk.
    #[test]
    fn seals_a_picked_file_and_opens_it_back() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();

        let src = dir.path().join("my scan.pdf");
        let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &content).unwrap();

        let sealed = ops::seal(dir.path(), VAULT, "tok-1", &src, r#"{"name":"my scan.pdf","mime":"application/pdf"}"#)
            .unwrap();
        assert!(ops::has(dir.path(), VAULT, &sealed.hash).unwrap());
        // Nothing left in staging once published.
        assert_eq!(ops::staged_size(dir.path(), VAULT, "tok-1").unwrap(), 0);

        let copy = ops::open_copy(
            dir.path(),
            cache.path(),
            VAULT,
            &sealed.hash,
            "open-1",
            "my scan.pdf",
            &sealed.wrapped_fek,
            &sealed.fek_iv,
            &sealed.nonce_prefix,
        )
        .unwrap();
        assert!(copy.ends_with(format!("open/{VAULT}/open-1/my scan.pdf")));
        assert_eq!(fs::read(&copy).unwrap(), content);

        ops::sweep_opened(cache.path(), Some(VAULT)).unwrap();
        assert!(!copy.exists());
        vault_crypto::lock();
    }

    fn gps_photo() -> Vec<u8> {
        fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/core-rust/tests/fixtures/scrub/photo-gps.jpg"
        ))
        .unwrap()
    }

    fn opened(
        root: &std::path::Path,
        cache: &std::path::Path,
        sealed: &vault_crypto::SealedFileBlob,
        token: &str,
    ) -> Vec<u8> {
        let copy = ops::open_copy(
            root, cache, VAULT, &sealed.hash, token, "photo.jpg",
            &sealed.wrapped_fek, &sealed.fek_iv, &sealed.nonce_prefix,
        )
        .unwrap();
        fs::read(copy).unwrap()
    }

    // The picked file is the user's own: scrubbing works on a copy among the swept plaintext,
    // which is gone once the seal returns, whether or not it succeeded.
    #[test]
    fn seal_with_scrub_leaves_original_and_no_copy() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("photo.jpg");
        let photo = gps_photo();
        fs::write(&src, &photo).unwrap();
        let mtime = fs::metadata(&src).unwrap().modified().unwrap();
        let meta = r#"{"name":"photo.jpg","mime":"image/jpeg"}"#;

        let out =
            ops::seal_picked(dir.path(), cache.path(), VAULT, "tok-s", &src, meta, true).unwrap();
        assert_eq!(out.scrub, Some("scrubbed"));
        assert_eq!(fs::read(&src).unwrap(), photo);
        assert_eq!(fs::metadata(&src).unwrap().modified().unwrap(), mtime);
        assert!(!cache.path().join("open").join(VAULT).join("tok-s").exists());
        let back = opened(dir.path(), cache.path(), &out.file, "open-s");
        assert_ne!(back, photo);
        assert!(!back.windows(4).any(|w| w == b"Exif"));

        // A seal that fails still leaves no copy behind.
        let not_a_dir = dir.path().join("file-not-dir");
        fs::write(&not_a_dir, b"x").unwrap();
        let failed = ops::seal_picked(&not_a_dir, cache.path(), VAULT, "tok-f", &src, meta, true);
        assert!(failed.is_err());
        assert!(!cache.path().join("open").join(VAULT).join("tok-f").exists());
        vault_crypto::lock();
    }

    // The file is sealed and published by the time the copy is cleaned up, so a cleanup that
    // fails (a scanner holding the folder) must not report the attach as failed. The lock and
    // startup sweeps take what's left.
    #[cfg(unix)]
    #[test]
    fn a_failed_cleanup_does_not_fail_a_sealed_file() {
        use std::os::unix::fs::PermissionsExt;
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("photo.jpg");
        fs::write(&src, gps_photo()).unwrap();
        let locked = cache.path().join("open").join(VAULT).join("tok-c").join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("held"), b"x").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o500)).unwrap();
        let meta = r#"{"name":"photo.jpg","mime":"image/jpeg"}"#;
        let out = ops::seal_picked(dir.path(), cache.path(), VAULT, "tok-c", &src, meta, true);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        let out = out.unwrap();
        assert_eq!(out.scrub, Some("scrubbed"));
        assert!(ops::has(dir.path(), VAULT, &out.file.hash).unwrap());
        vault_crypto::lock();
    }

    #[test]
    fn seal_without_scrub_is_byte_identical() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("photo.jpg");
        fs::write(&src, gps_photo()).unwrap();
        let meta = r#"{"name":"photo.jpg","mime":"image/jpeg"}"#;
        let out =
            ops::seal_picked(dir.path(), cache.path(), VAULT, "tok-n", &src, meta, false).unwrap();
        assert_eq!(out.scrub, None);
        assert_eq!(opened(dir.path(), cache.path(), &out.file, "open-n"), gps_photo());
        vault_crypto::lock();
    }

    // An import's file arrives as bytes the webview read from the export, not as a path.
    #[test]
    fn seals_bytes_it_is_handed_and_keeps_no_plaintext() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let content: Vec<u8> = (0..300_000u32).map(|i| (i % 241) as u8).collect();

        let sealed = ops::seal_bytes(
            dir.path(),
            cache.path(),
            VAULT,
            "tok-2",
            &content,
            r#"{"name":"statement.pdf","mime":"application/pdf"}"#,
        )
        .unwrap();
        assert!(ops::has(dir.path(), VAULT, &sealed.hash).unwrap());
        assert!(!cache.path().join("open").join(VAULT).join("tok-2").exists());

        let copy = ops::open_copy(
            dir.path(),
            cache.path(),
            VAULT,
            &sealed.hash,
            "open-2",
            "statement.pdf",
            &sealed.wrapped_fek,
            &sealed.fek_iv,
            &sealed.nonce_prefix,
        )
        .unwrap();
        assert_eq!(fs::read(&copy).unwrap(), content);
        vault_crypto::lock();
    }

    #[test]
    fn a_failed_seal_of_bytes_keeps_no_plaintext() {
        let _held = crate::pairing::test_lock();
        vault_crypto::lock();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let meta = r#"{"name":"a.txt","mime":"text/plain"}"#;
        assert!(
            ops::seal_bytes(dir.path(), cache.path(), VAULT, "tok-3", b"secret", meta).is_err()
        );
        assert!(!cache.path().join("open").join(VAULT).join("tok-3").exists());
        assert!(ops::list(dir.path(), VAULT).unwrap().is_empty());
    }

    // Sealed in the store, exported as KeePass, copied to the chosen path, opened back.
    #[test]
    fn exports_a_keepass_database_with_its_attachments() {
        let _vek = unlocked();
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let src = dir.path().join("scan.pdf");
        let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &content).unwrap();
        let sealed = ops::seal(
            dir.path(),
            VAULT,
            "tok-1",
            &src,
            r#"{"name":"scan.pdf","mime":"application/pdf"}"#,
        )
        .unwrap();
        let file = |size| super::KdbxFile {
            entry: 0,
            hash: sealed.hash.clone(),
            size,
            wrapped_fek: sealed.wrapped_fek.clone(),
            fek_iv: sealed.fek_iv.clone(),
            nonce_prefix: sealed.nonce_prefix.clone(),
            name: "scan.pdf".into(),
        };
        let entries: Vec<vault_crypto::SaveEntry> = serde_json::from_value(serde_json::json!([
            { "strings": [{ "key": "Title", "value": "Passport", "protected": false }] }
        ]))
        .unwrap();

        // Not the size on record: refused, and no folder left behind.
        assert!(ops::save_kdbx(
            dir.path(),
            cache.path(),
            VAULT,
            "out.kdbx",
            &entries,
            "pw",
            &[file(sealed.size + 1)]
        )
        .is_err());
        assert_eq!(fs::read_dir(cache.path().join("open").join(VAULT)).unwrap().count(), 0);

        let (path, size, folder) = ops::save_kdbx(
            dir.path(),
            cache.path(),
            VAULT,
            "out.kdbx",
            &entries,
            "pw",
            &[file(sealed.size)],
        )
        .unwrap();
        assert_eq!(path, folder.join("out.kdbx"));
        assert_eq!(fs::metadata(&path).unwrap().len(), size);
        let head = ops::read_kdbx(cache.path(), &path, 0, 4).unwrap();
        assert_eq!(head, [0x03, 0xd9, 0xa2, 0x9a]);

        let dest = dir.path().join("chosen.kdbx");
        ops::export_kdbx(cache.path(), &path, &dest).unwrap();
        let partial = fs::read_dir(dir.path())
            .unwrap()
            .any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".partial"));
        assert!(!partial);
        let unpacked = dir.path().join("unpacked");
        let opened = vault_crypto::open_kdbx4(
            fs::read(&dest).unwrap(),
            "pw".into(),
            None,
            unpacked.to_str().unwrap().into(),
        )
        .unwrap();
        assert_eq!(opened.entries[0].binaries[0].name, "scan.pdf");
        assert_eq!(fs::read(&opened.attachments[0].path).unwrap(), content);

        // Only a file in a KeePass folder may be read or copied out.
        assert!(ops::read_kdbx(cache.path(), &src, 0, 4).is_err());
        assert!(ops::export_kdbx(cache.path(), &src, &dest).is_err());
        assert!(ops::read_kdbx(cache.path(), &folder, 0, 4).is_err());

        ops::discard_kdbx_dir(cache.path(), &folder).unwrap();
        assert!(!path.exists());
        vault_crypto::lock();
    }

    // ---- a mailbox download, landed and checked here ----

    use sha2::{Digest, Sha256};
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    fn sha_hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// A one-request HTTP server answering `status` with `body`, declaring `declared` bytes (more
    /// than it sends, to cut a download off partway).
    fn one_response(status: u16, body: Vec<u8>, declared: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "http://{}/v1/mailboxes/m/blobs/x",
            listener.local_addr().unwrap()
        );
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
            }
            let mut out = stream;
            let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {declared}\r\n\r\n");
            out.write_all(head.as_bytes()).unwrap();
            out.write_all(&body).unwrap();
        });
        url
    }

    fn download(root: &std::path::Path, hash: &str, url: &str, max: u64) -> Result<u16, String> {
        tauri::async_runtime::block_on(ops::download_blob(
            root,
            VAULT,
            hash,
            "GET",
            reqwest::Url::parse(url).unwrap(),
            vec![("x-bramble-sig".into(), "s".into())],
            max,
        ))
    }

    /// Anything a download left in the vault's folder besides published blobs.
    fn leftovers(root: &std::path::Path) -> Vec<String> {
        fs::read_dir(root.join("blobs").join(VAULT))
            .map(|entries| {
                entries
                    .filter_map(|e| e.ok()?.file_name().to_str().map(str::to_owned))
                    .filter(|name| name.starts_with('.'))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn a_downloaded_blob_that_matches_its_hash_is_published() {
        let dir = tempfile::tempdir().unwrap();
        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let hash = sha_hex(&body);
        let url = one_response(200, body.clone(), body.len());
        assert_eq!(download(dir.path(), &hash, &url, 1 << 20), Ok(200));
        assert_eq!(
            ops::read(dir.path(), VAULT, &hash, 0, 1 << 20).unwrap(),
            body
        );
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_downloaded_blob_that_does_not_match_is_discarded() {
        let dir = tempfile::tempdir().unwrap();
        let url = one_response(200, b"not what was asked for".to_vec(), 22);
        let err = download(dir.path(), HASH, &url, 1 << 20).unwrap_err();
        assert!(err.contains("does not match its hash"), "{err}");
        assert!(!ops::has(dir.path(), VAULT, HASH).unwrap());
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_missing_blob_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let url = one_response(404, b"{\"error\":\"not_found\"}".to_vec(), 21);
        assert_eq!(download(dir.path(), HASH, &url, 1 << 20), Ok(404));
        assert!(!ops::has(dir.path(), VAULT, HASH).unwrap());
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_download_larger_than_a_blob_can_be_is_abandoned() {
        let dir = tempfile::tempdir().unwrap();
        let body = vec![7u8; 4096];
        let hash = sha_hex(&body);
        let url = one_response(200, body, 4096);
        let err = download(dir.path(), &hash, &url, 1024).unwrap_err();
        assert!(err.contains("larger than a blob can be"), "{err}");
        assert!(!ops::has(dir.path(), VAULT, &hash).unwrap());
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_download_cut_off_partway_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let body = vec![9u8; 1000];
        let hash = sha_hex(&body);
        let url = one_response(200, body[..100].to_vec(), 1000);
        assert!(download(dir.path(), &hash, &url, 1 << 20).is_err());
        assert!(!ops::has(dir.path(), VAULT, &hash).unwrap());
        assert!(leftovers(dir.path()).is_empty());
    }

    // The app killed mid-download leaves its landing file behind: the next try for that blob
    // writes over it rather than beside it, so it never piles up.
    #[test]
    fn a_retry_writes_over_what_an_interrupted_download_left() {
        let dir = tempfile::tempdir().unwrap();
        let body = b"the whole blob".to_vec();
        let hash = sha_hex(&body);
        let landing = ops::blob_dir(dir.path(), VAULT)
            .unwrap()
            .join(format!(".landing-{hash}"));
        fs::write(&landing, b"half of an earlier try").unwrap();
        let url = one_response(200, body.clone(), body.len());
        assert_eq!(download(dir.path(), &hash, &url, 1 << 20), Ok(200));
        assert_eq!(ops::read(dir.path(), VAULT, &hash, 0, 100).unwrap(), body);
        assert!(leftovers(dir.path()).is_empty());
    }
}
