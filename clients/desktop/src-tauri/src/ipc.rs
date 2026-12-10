//! The local transport the browser proxy and the app talk over.
//!
//! Two mechanisms behind one type. On unix it is a socket file in the app's data directory,
//! owner-only; on Windows it is a named pipe whose DACL names the current user and nobody
//! else. `socket` is written against this rather than against either, so the protocol above
//! it has no idea which one is under it.
//!
//! Included by the proxy through `#[path]` alongside `socket_addr`, and for the same reason:
//! the proxy must not link Tauri, and two processes agreeing on an address by copying a
//! string is precisely the thing that drifts.
//!
//! ## Why the two halves do not look alike
//!
//! Unix keeps `UnixStream` directly. It is shipped, it is what the tests drive, and wrapping
//! it would buy nothing.
//!
//! Windows cannot be a thin wrapper over `std`, and the reason is the one thing about named
//! pipes that bites everyone: a handle opened *without* `FILE_FLAG_OVERLAPPED` serializes its
//! I/O. A blocking read on such a handle blocks a concurrent write on the same handle, and
//! this protocol needs exactly that concurrency, in both processes. The app's `serve_session`
//! pushes sync frames from a writer thread while the read loop is parked, and the proxy pumps
//! stdin->pipe and pipe->stdout at the same time. So the Windows side is overlapped I/O, which
//! is `interprocess`'s job rather than ours: hand-rolling `OVERLAPPED` at the one boundary
//! where a browser talks to a password manager is not a saving worth taking.
//!
//! See docs/desktop-port.md.

use std::{
    io,
    path::{Path, PathBuf},
};

// `unix_endpoint` is the socket FILE, which only the unix tests have any use for; `Listener`
// is the app's and not the proxy's. Both are unused in some of the four builds this file is
// compiled into.
#[allow(unused_imports)]
#[cfg(target_os = "macos")]
pub use unix::peer_satisfies;
#[allow(unused_imports)]
#[cfg(unix)]
pub use unix::{endpoint as unix_endpoint, named_endpoint, peer_is_app, Listener, Stream};

#[allow(unused_imports)]
#[cfg(windows)]
pub use windows::{named_endpoint, Listener, Stream};

/// A stable, per-user, per-vault-root name for the endpoint.
///
/// Both ends derive it from the app data directory, which is the one thing they already agree
/// on. That gets three properties at once: two users on one machine do not collide (their
/// profile paths differ), the tests get an endpoint per temporary directory and can run in
/// parallel, and neither end has to be told anything the other was not.
///
/// FNV-1a, not a real hash, because this names an endpoint and is not a security boundary. On
/// unix the containing directory is 0700 and no other account can reach the socket at all; on
/// Windows the DACL is what keeps other accounts out and the Noise handshake in `pairing` is
/// what keeps *this* user's other processes from getting anything. A collision would be an
/// availability bug, not a disclosure.
fn endpoint_tag(root: &Path) -> String {
    let text = root.to_string_lossy();
    // Lowercased on Windows, where paths are case-insensitive and the two ends do not learn
    // this one from the same place: the app is handed it by Tauri, which asks
    // SHGetKnownFolderPath, and the proxy reads %APPDATA%. Those agree on the directory but a
    // hash does not have to agree on the spelling, and a mismatch here is a proxy that dials a
    // pipe nothing is listening on, which looks exactly like the app not running.
    #[cfg(windows)]
    let text = text.to_lowercase();

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Where the app data directory is, for a client that has to work it out for itself.
///
/// Only the proxy needs this: the app is handed its root by Tauri.
pub fn client_root() -> Option<PathBuf> {
    crate::socket_addr::app_data_dir()
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::{
        fs,
        os::unix::{
            fs::PermissionsExt,
            net::{UnixListener, UnixStream},
        },
    };

    /// One connection. `UnixStream` unchanged: `try_clone` gives the writer thread its own
    /// handle, and reads and writes on a socket never serialized against each other to begin
    /// with.
    pub type Stream = UnixStream;

    /// How often a listener checks its socket file is still the one it bound.
    const WATCH_MS: i32 = if cfg!(test) { 50 } else { 3_000 };

    pub struct Listener {
        socket: UnixListener,
        path: PathBuf,
        /// The socket file this bound, by device and inode.
        file: Option<(u64, u64)>,
        /// When `file` was last checked against the path.
        checked: std::time::Instant,
    }

    fn file_at(path: &Path) -> Option<(u64, u64)> {
        use std::os::unix::fs::MetadataExt;
        fs::symlink_metadata(path).ok().map(|m| (m.dev(), m.ino()))
    }

    /// The socket file: the data directory plus one name.
    pub fn endpoint(root: &Path) -> PathBuf {
        root.join(crate::socket_addr::SOCKET_NAME)
    }

    /// Another endpoint beside it, such as the SSH agent's.
    pub fn named_endpoint(root: &Path, name: &str) -> PathBuf {
        root.join(format!("{name}.sock"))
    }

    impl Listener {
        /// Removes a stale socket first: a crash leaves the file behind and bind would
        /// otherwise fail forever. Safe here because the containing directory is the app's
        /// own data dir, so nothing else has standing to have put a socket there.
        pub fn bind(root: &Path) -> io::Result<Self> {
            Self::bind_path(&endpoint(root))
        }

        pub fn bind_named(root: &Path, name: &str) -> io::Result<Self> {
            Self::bind_path(&named_endpoint(root, name))
        }

        fn bind_path(path: &Path) -> io::Result<Self> {
            Ok(Self {
                socket: Self::bind_socket(path)?,
                path: path.to_path_buf(),
                file: file_at(path),
                checked: std::time::Instant::now(),
            })
        }

        fn bind_socket(path: &Path) -> io::Result<UnixListener> {
            if path.exists() {
                fs::remove_file(path)?;
            }
            let listener = UnixListener::bind(path)?;
            // Owner-only. Does not stop a process running as this user, which is the threat
            // the pairing handshake exists for; it stops every *other* account on the machine.
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
            Ok(listener)
        }

        pub fn incoming(&mut self) -> impl Iterator<Item = io::Result<Stream>> + '_ {
            std::iter::from_fn(move || Some(self.accept()))
        }

        /// The next connection. The socket file is checked every few seconds: a program running
        /// as this user can delete it and bind its own in its place, and every browser would
        /// reach that one until the app restarted. Bound again here instead. The check runs on
        /// the clock, busy or not.
        fn accept(&mut self) -> io::Result<Stream> {
            use std::os::fd::AsRawFd;
            let every = std::time::Duration::from_millis(WATCH_MS as u64);
            loop {
                if self.checked.elapsed() >= every {
                    self.take_back();
                    self.checked = std::time::Instant::now();
                }
                let wait = every.saturating_sub(self.checked.elapsed());
                let mut ready = libc::pollfd {
                    fd: self.socket.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                // Rounded up, so a wait that ends early doesn't spin on a zero timeout.
                let wait_ms = wait.as_micros().div_ceil(1_000) as i32;
                // SAFETY: one pollfd for a descriptor this listener owns.
                let n = unsafe { libc::poll(&mut ready, 1, wait_ms) };
                if n > 0 {
                    return self.socket.accept().map(|(stream, _)| stream);
                }
                if n < 0 {
                    let e = io::Error::last_os_error();
                    if e.kind() != io::ErrorKind::Interrupted {
                        return Err(e);
                    }
                }
            }
        }

        /// Bind the socket file again if it is no longer the one this bound.
        fn take_back(&mut self) {
            if file_at(&self.path) == self.file {
                return;
            }
            log::error!(
                "{} was replaced or removed by something other than Bramble; binding it again",
                self.path.display()
            );
            match Self::bind_socket(&self.path) {
                Ok(socket) => {
                    self.socket = socket;
                    self.file = file_at(&self.path);
                }
                Err(e) => log::error!("{}: {e}", self.path.display()),
            }
        }
    }

    pub fn connect(root: &Path) -> io::Result<Stream> {
        UnixStream::connect(endpoint(root))
    }

    pub fn connect_named(root: &Path, name: &str) -> io::Result<Stream> {
        UnixStream::connect(named_endpoint(root, name))
    }

    /// Whether the process at the other end of `stream` satisfies `requirement`, from the audit
    /// token the kernel recorded when it connected (a pid could be reused by then).
    #[cfg(target_os = "macos")]
    pub fn peer_satisfies(stream: &UnixStream, requirement: &str) -> bool {
        use core_foundation::{base::TCFType, data::CFData};
        use security_framework::os::macos::code_signing::{
            Flags, GuestAttributes, SecCode, SecRequirement,
        };
        use std::{ffi::c_int, os::fd::AsRawFd, str::FromStr};

        // <sys/un.h>: SOL_LOCAL, LOCAL_PEERTOKEN; an audit_token_t is eight u32s.
        const SOL_LOCAL: c_int = 0;
        const LOCAL_PEERTOKEN: c_int = 6;
        let mut token = [0u8; 32];
        let mut len = token.len() as libc::socklen_t;
        // SAFETY: the buffer and its length describe the same 32 bytes.
        let got = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                SOL_LOCAL,
                LOCAL_PEERTOKEN,
                token.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if got != 0 || len as usize != token.len() {
            return false;
        }
        let Ok(requirement) = SecRequirement::from_str(requirement) else {
            return false;
        };
        let token = CFData::from_buffer(&token);
        let mut attrs = GuestAttributes::new();
        attrs.set_audit_token(token.as_concrete_TypeRef());
        SecCode::copy_guest_with_attribues(None, &attrs, Flags::NONE)
            .and_then(|code| code.check_validity(Flags::NONE, &requirement))
            .is_ok()
    }

    /// Code Bramble's team signed.
    #[cfg(target_os = "macos")]
    pub(super) const TEAM: &str =
        r#"anchor apple generic and certificate leaf[subject.OU] = "BHGR3PP64J""#;

    /// The app, as Bramble's team signs it.
    #[cfg(target_os = "macos")]
    pub const APP: &str = r#"anchor apple generic and identifier "app.bramble.desktop" and certificate leaf[subject.OU] = "BHGR3PP64J""#;

    /// Whether the app at the other end of `stream` is the app, for the proxy to check before it
    /// relays a byte. Only a proxy Bramble's team signed holds the app to that signature: an
    /// unsigned build (development, Nix) has nothing to hold it to.
    #[cfg(target_os = "macos")]
    pub fn peer_is_app(stream: &UnixStream) -> bool {
        use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement};
        use std::str::FromStr;
        let signed = SecRequirement::from_str(TEAM).is_ok_and(|team| {
            SecCode::for_self(Flags::NONE)
                .is_ok_and(|me| me.check_validity(Flags::NONE, &team).is_ok())
        });
        relays_to(signed, stream)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn relays_to(signed: bool, stream: &UnixStream) -> bool {
        !signed || peer_satisfies(stream, APP)
    }

    /// Linux has no signature to check, and a process running as this user can already trace
    /// the app or point the browser at a host of its own: see docs/desktop-port.md.
    #[cfg(not(target_os = "macos"))]
    pub fn peer_is_app(_stream: &UnixStream) -> bool {
        true
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use interprocess::os::windows::{
        named_pipe::{pipe_mode, DuplexPipeStream, PipeListener, PipeListenerOptions},
        security_descriptor::SecurityDescriptor,
    };
    use widestring::U16CString;

    /// One connection: a duplex byte-mode pipe. `interprocess` opens every instance with
    /// `FILE_FLAG_OVERLAPPED`, which is what makes the concurrent read and write in
    /// `serve_session` and in the proxy legal rather than deadlock-prone.
    pub type Stream = DuplexPipeStream<pipe_mode::Bytes>;

    pub struct Listener(PipeListener<pipe_mode::Bytes, pipe_mode::Bytes>);

    /// `\\.\pipe\` is a single flat machine-wide namespace, so the name carries the tag that
    /// keeps two users (and two tests) apart. Unix gets this for free from the directory the
    /// socket sits in.
    pub fn endpoint(root: &Path) -> String {
        format!(
            r"\\.\pipe\{}.{}",
            crate::socket_addr::APP_IDENTIFIER,
            endpoint_tag(root)
        )
    }

    /// Another pipe beside it, such as the SSH agent's, carrying the same per-user tag.
    pub fn named_endpoint(root: &Path, name: &str) -> String {
        format!(
            r"\\.\pipe\{}.{}.{}",
            crate::socket_addr::APP_IDENTIFIER,
            name,
            endpoint_tag(root)
        )
    }

    impl Listener {
        pub fn bind(root: &Path) -> io::Result<Self> {
            Self::bind_name(&endpoint(root))
        }

        pub fn bind_named(root: &Path, name: &str) -> io::Result<Self> {
            Self::bind_name(&named_endpoint(root, name))
        }

        fn bind_name(name: &str) -> io::Result<Self> {
            // Built before the pipe, and a hard failure: falling back to the default
            // descriptor would silently open the pipe to `Everyone` for read, which is
            // exactly the thing this is here to prevent.
            let sd = owner_only_descriptor()?;
            let listener = PipeListenerOptions::new()
                .path(name)
                .security_descriptor(Some(sd))
                .create_duplex::<pipe_mode::Bytes>()?;
            Ok(Self(listener))
        }

        pub fn incoming(&mut self) -> impl Iterator<Item = io::Result<Stream>> + '_ {
            self.0.incoming()
        }
    }

    pub fn connect(root: &Path) -> io::Result<Stream> {
        Stream::connect_by_path(endpoint(root).as_str())
    }

    pub fn connect_named(root: &Path, name: &str) -> io::Result<Stream> {
        Stream::connect_by_path(named_endpoint(root, name).as_str())
    }

    /// Disconnecting a pipe discards what the browser has not read yet, so it gets a moment to
    /// read a reply written just before. Only a moment: a flush waits for the reader, and a
    /// browser that has stopped reading must not hold this thread.
    pub fn disconnect(stream: &Stream) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Storage::FileSystem::FlushFileBuffers, System::Pipes::DisconnectNamedPipe,
        };
        if let Ok(clone) = super::try_clone(stream) {
            let (done, flushed) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                // SAFETY: the handle is the clone's, which this thread owns until it returns.
                unsafe { FlushFileBuffers(clone.as_raw_handle()) };
                let _ = done.send(());
            });
            let _ = flushed.recv_timeout(std::time::Duration::from_millis(500));
        }
        // SAFETY: a live server-end handle; a failure (already disconnected) changes nothing.
        unsafe { DisconnectNamedPipe(stream.as_raw_handle()) };
    }

    /// A DACL granting the current user full control and naming nobody else.
    ///
    /// This is not belt and braces. A named pipe created with a null descriptor inherits a
    /// default whose ACEs grant `Everyone` and the anonymous account GENERIC_READ, so on a
    /// shared machine another account could open the pipe and read whatever the app writes
    /// before the handshake refuses it. The unix side has never had that problem: its socket
    /// is 0600 inside a 0700 directory.
    ///
    /// `P` makes the DACL protected, so nothing is inherited into it, and `GA` is generic-all
    /// for the one SID that follows.
    fn owner_only_descriptor() -> io::Result<SecurityDescriptor> {
        let sddl = format!("D:P(A;;GA;;;{})", current_user_sid()?);
        let wide = U16CString::from_str(&sddl)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        SecurityDescriptor::deserialize(&wide)
    }

    /// The current process's user SID, in string form (`S-1-5-21-...`).
    ///
    /// Queried rather than taken from the environment: `%USERNAME%` is whatever the parent
    /// process decided to pass down, and this string is the entire contents of the DACL.
    fn current_user_sid() -> io::Result<String> {
        use std::ptr;
        use windows_sys::Win32::{
            Foundation::{CloseHandle, LocalFree, HANDLE},
            Security::{
                Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenUser, TOKEN_QUERY,
                TOKEN_USER,
            },
            System::Threading::{GetCurrentProcess, OpenProcessToken},
        };

        // SAFETY: every call below is checked, every handle and allocation is released on
        // both paths, and the two GetTokenInformation calls follow the documented
        // size-then-fill protocol.
        unsafe {
            let mut token: HANDLE = ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(io::Error::last_os_error());
            }

            // First call fails with ERROR_INSUFFICIENT_BUFFER and reports the size it wants.
            let mut needed: u32 = 0;
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
            if needed == 0 {
                let e = io::Error::last_os_error();
                CloseHandle(token);
                return Err(e);
            }

            let mut buffer = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            );
            // Read before closing the handle: CloseHandle sets the thread's last error too, so
            // the other order reports whatever it did instead of what actually failed.
            let failure = (ok == 0).then(io::Error::last_os_error);
            CloseHandle(token);
            if let Some(e) = failure {
                return Err(e);
            }

            let user = buffer.as_ptr().cast::<TOKEN_USER>();
            let mut raw: *mut u16 = ptr::null_mut();
            if ConvertSidToStringSidW((*user).User.Sid, &mut raw) == 0 {
                return Err(io::Error::last_os_error());
            }
            let sid = U16CString::from_ptr_str(raw).to_string_lossy();
            LocalFree(raw.cast());
            Ok(sid)
        }
    }
}

/// Dial the endpoint under `root`. The proxy's entire use of this module, plus the tests'.
pub fn connect(root: &Path) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        unix::connect(root)
    }
    #[cfg(windows)]
    {
        windows::connect(root)
    }
}

/// A named pipe can't be taken from under the app (see `the_pipe_name_cannot_be_taken_twice`).
#[cfg(windows)]
pub fn peer_is_app(_stream: &Stream) -> bool {
    true
}

/// Dial a named endpoint under `root`, such as the SSH agent's.
pub fn connect_named(root: &Path, name: &str) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        unix::connect_named(root, name)
    }
    #[cfg(windows)]
    {
        windows::connect_named(root, name)
    }
}

/// A second handle onto the same connection, so one thread can write while another is parked
/// in a read.
///
/// A free function rather than a method because the two platforms spell it differently:
/// `UnixStream` has it inherently, and `interprocess` puts it on a trait. Neither spelling
/// should leak into the protocol code.
pub fn try_clone(stream: &Stream) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        stream.try_clone()
    }
    #[cfg(windows)]
    {
        interprocess::TryClone::try_clone(stream)
    }
}

/// End the connection for every handle onto it, including one parked in a read on another
/// thread. Only on the app's end: a pipe is disconnected by its server.
pub fn shutdown(stream: &Stream) {
    #[cfg(unix)]
    {
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }
    #[cfg(windows)]
    {
        windows::disconnect(stream);
    }
}

/// The pipe itself, which is the half that cannot be reasoned about from a cross-compile.
///
/// Everything here exercises code that only runs on Windows and only fails at runtime: a
/// malformed SDDL string, a SID lookup that returns something `ConvertStringSecurityDescriptor`
/// will not take, an endpoint name the two ends spell differently. A green `cargo check` says
/// nothing about any of it, which is why the CI job runs these on a real Windows runner.
#[cfg(all(test, windows))]
mod tests_windows {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn named_pipe_carries_the_user_tag() {
        let root = Path::new(r"C:\Users\a\AppData\Roaming\app.bramble.desktop");
        assert_eq!(
            named_endpoint(root, "ssh-agent"),
            format!(
                r"\\.\pipe\app.bramble.desktop.ssh-agent.{}",
                endpoint_tag(root)
            )
        );
        assert_ne!(named_endpoint(root, "ssh-agent"), windows::endpoint(root));
    }

    #[test]
    fn a_named_pipe_takes_a_connection() {
        let dir = tempfile::tempdir().unwrap();
        let mut listener = Listener::bind_named(dir.path(), "ssh-agent").expect("bind");
        let server = std::thread::spawn(move || {
            let mut conn = listener.incoming().next().unwrap().unwrap();
            let mut buf = [0u8; 2];
            conn.read_exact(&mut buf).unwrap();
            buf
        });
        let mut client = connect_named(dir.path(), "ssh-agent").expect("connect");
        client.write_all(b"ok").unwrap();
        assert_eq!(&server.join().unwrap(), b"ok");
    }

    #[test]
    fn bytes_round_trip_over_the_pipe() {
        // Covers the whole creation path: the SID lookup, the SDDL parse, the pipe, and a
        // client dialing the name the other end derived independently.
        let dir = tempfile::tempdir().unwrap();
        let mut listener = Listener::bind(dir.path()).expect("bind");

        let server = std::thread::spawn(move || {
            let mut conn = listener
                .incoming()
                .next()
                .expect("a connection")
                .expect("accepted");
            let mut buf = [0u8; 5];
            conn.read_exact(&mut buf).unwrap();
            conn.write_all(&buf).unwrap();
            conn.flush().unwrap();
        });

        let mut client = connect(dir.path()).expect("connect");
        client.write_all(b"hello").unwrap();
        client.flush().unwrap();
        let mut back = [0u8; 5];
        client.read_exact(&mut back).unwrap();

        assert_eq!(&back, b"hello");
        server.join().unwrap();
    }

    #[test]
    fn the_pipe_name_cannot_be_taken_twice() {
        // FILE_FLAG_FIRST_PIPE_INSTANCE, which interprocess sets for us. It matters because
        // `\\.\pipe\` is machine-wide: without it another local process could create the name
        // first and the browser proxy would hand its traffic to that instead. With it, the
        // second binder is refused, so an occupied name is a loud failure rather than a silent
        // interception. Unix has no equivalent problem, since its socket lives in a directory
        // no other account can enter.
        let dir = tempfile::tempdir().unwrap();
        let _first = Listener::bind(dir.path()).expect("bind");
        assert!(
            Listener::bind(dir.path()).is_err(),
            "a second listener took a name that was already bound"
        );
    }

    #[test]
    fn two_roots_are_two_pipes() {
        // Two vaults, two users, or two tests at once. A shared name would have one app's
        // browser link answered by the other's.
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let _first = Listener::bind(a.path()).expect("bind a");
        let _second = Listener::bind(b.path()).expect("bind b");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn named_endpoints_sit_beside_the_browser_socket() {
        let root = Path::new("/data/app");
        assert_eq!(
            named_endpoint(root, "ssh-agent"),
            root.join("ssh-agent.sock")
        );
        assert_eq!(unix_endpoint(root), root.join("bramble.sock"));
    }

    /// Serve `listener` on a thread, answering each connection with "ours", until one says "q".
    #[cfg(unix)]
    fn answer_as_ours(mut listener: Listener) -> std::thread::JoinHandle<()> {
        use std::io::{Read, Write};
        std::thread::spawn(move || {
            for mut conn in listener.incoming().flatten() {
                let _ = conn.write_all(b"ours");
                let mut said = [0u8; 1];
                if conn.read_exact(&mut said).is_ok() && &said == b"q" {
                    return;
                }
            }
        })
    }

    /// Whether a connection to the endpoint under `root` reaches `answer_as_ours` within 3 s.
    #[cfg(unix)]
    fn reaches_ours(root: &Path) -> bool {
        use std::io::Read;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if let Ok(mut conn) = connect(root) {
                let _ = conn.set_read_timeout(Some(std::time::Duration::from_millis(100)));
                let mut got = [0u8; 4];
                if conn.read_exact(&mut got).is_ok() && &got == b"ours" {
                    return true;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    #[cfg(unix)]
    fn stop(root: &Path, server: std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let mut conn = connect(root).unwrap();
        let mut got = [0u8; 4];
        conn.read_exact(&mut got).unwrap();
        conn.write_all(b"q").unwrap();
        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_socket_put_in_the_apps_place_is_taken_back() {
        let dir = tempfile::tempdir().unwrap();
        let server = answer_as_ours(Listener::bind(dir.path()).unwrap());
        assert!(reaches_ours(dir.path()));

        let path = unix_endpoint(dir.path());
        std::fs::remove_file(&path).unwrap();
        let _theirs = std::os::unix::net::UnixListener::bind(&path).unwrap();
        assert!(reaches_ours(dir.path()));
        stop(dir.path(), server);
    }

    #[cfg(unix)]
    #[test]
    fn a_socket_put_in_the_apps_place_is_taken_back_while_connections_keep_coming() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let dir = tempfile::tempdir().unwrap();
        let server = answer_as_ours(Listener::bind(dir.path()).unwrap());
        let path = unix_endpoint(dir.path());
        // A second name for the app's socket, which outlives its own name being replaced.
        let link = dir.path().join("link.sock");
        std::fs::hard_link(&path, &link).unwrap();
        let done = Arc::new(AtomicBool::new(false));
        let busy: Vec<_> = (0..4)
            .map(|_| {
                let (link, done) = (link.clone(), done.clone());
                std::thread::spawn(move || {
                    while !done.load(Ordering::Relaxed) {
                        match std::os::unix::net::UnixStream::connect(&link) {
                            Ok(mut conn) => {
                                let mut got = [0u8; 4];
                                let _ = std::io::Read::read_exact(&mut conn, &mut got);
                            }
                            Err(_) => std::thread::sleep(std::time::Duration::from_millis(1)),
                        }
                    }
                })
            })
            .collect();
        std::thread::sleep(std::time::Duration::from_millis(100));

        std::fs::remove_file(&path).unwrap();
        let _theirs = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let taken_back = reaches_ours(dir.path());
        done.store(true, Ordering::Relaxed);
        for thread in busy {
            thread.join().unwrap();
        }
        assert!(taken_back);
        stop(dir.path(), server);
    }

    #[cfg(unix)]
    #[test]
    fn a_removed_socket_is_bound_again() {
        let dir = tempfile::tempdir().unwrap();
        let server = answer_as_ours(Listener::bind_named(dir.path(), "ssh-agent").unwrap());
        std::fs::remove_file(named_endpoint(dir.path(), "ssh-agent")).unwrap();
        let back = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(30));
            named_endpoint(dir.path(), "ssh-agent").exists()
        });
        assert!(back);
        let mut conn = connect_named(dir.path(), "ssh-agent").unwrap();
        let mut got = [0u8; 4];
        std::io::Read::read_exact(&mut conn, &mut got).unwrap();
        assert_eq!(&got, b"ours");
        std::io::Write::write_all(&mut conn, b"q").unwrap();
        server.join().unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_a_signed_proxy_holds_the_app_to_its_signature() {
        use security_framework::os::macos::code_signing::SecRequirement;
        use std::str::FromStr;
        for requirement in [unix::APP, unix::TEAM] {
            SecRequirement::from_str(requirement).unwrap();
        }
        let (ours, _theirs) = std::os::unix::net::UnixStream::pair().unwrap();
        // This test binary is not the app, and not signed by Bramble's team either, so it has
        // no signature to hold the other end to.
        assert!(!peer_satisfies(&ours, unix::APP));
        assert!(peer_is_app(&ours));
        assert!(unix::relays_to(false, &ours));
        assert!(!unix::relays_to(true, &ours));
    }

    #[cfg(windows)]
    #[test]
    fn the_tag_ignores_path_case() {
        // The app and the proxy learn this path from two different Windows APIs. They agree on
        // the directory; nothing guarantees they agree on its capitalisation.
        assert_eq!(
            endpoint_tag(Path::new(
                r"C:\Users\Someone\AppData\Roaming\app.bramble.desktop"
            )),
            endpoint_tag(Path::new(
                r"c:\users\someone\appdata\roaming\app.bramble.desktop"
            ))
        );
    }

    #[test]
    fn the_tag_is_stable_and_root_specific() {
        // Both ends derive it independently on every launch, so an unstable tag would be a
        // proxy that dials an endpoint nothing is listening on.
        assert_eq!(
            endpoint_tag(Path::new("/a/b")),
            endpoint_tag(Path::new("/a/b"))
        );
        assert_ne!(
            endpoint_tag(Path::new("/a/b")),
            endpoint_tag(Path::new("/a/c"))
        );
    }
}
