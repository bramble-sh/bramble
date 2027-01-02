//! A copy must be readable under every name it is offered as. Chromium 159 on GNOME asks for
//! `text/plain;charset=UTF-8`, and a refusal there pastes nothing while the copy reports success.
#![cfg(target_os = "linux")]

use std::time::{Duration, Instant};

use x11rb::{
    connection::Connection,
    protocol::{
        xproto::{Atom, AtomEnum, ConnectionExt, CreateWindowAux, WindowClass},
        Event,
    },
    rust_connection::RustConnection,
    COPY_DEPTH_FROM_PARENT, COPY_FROM_PARENT, CURRENT_TIME, NONE,
};

/// Another program on the same X server, pasting.
struct Paster {
    conn: RustConnection,
    window: u32,
}

impl Paster {
    fn new() -> Self {
        let (conn, screen) = x11rb::connect(None).unwrap();
        let window = conn.generate_id().unwrap();
        conn.create_window(
            COPY_DEPTH_FROM_PARENT,
            window,
            conn.setup().roots[screen].root,
            0,
            0,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            COPY_FROM_PARENT,
            &CreateWindowAux::new(),
        )
        .unwrap();
        Self { conn, window }
    }

    fn atom(&self, name: &str) -> Atom {
        let cookie = self.conn.intern_atom(false, name.as_bytes()).unwrap();
        cookie.reply().unwrap().atom
    }

    /// What the clipboard answers for `target`, or None when it refuses.
    fn read(&self, target: Atom) -> Option<Vec<u8>> {
        let property = self.atom("BRAMBLE_TEST");
        self.conn
            .convert_selection(
                self.window,
                self.atom("CLIPBOARD"),
                target,
                property,
                CURRENT_TIME,
            )
            .unwrap();
        self.conn.flush().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let Some(Event::SelectionNotify(event)) = self.conn.poll_for_event().unwrap() else {
                std::thread::sleep(Duration::from_millis(2));
                continue;
            };
            if event.property == NONE {
                return None;
            }
            let cookie = self
                .conn
                .get_property(true, self.window, property, AtomEnum::ANY, 0, u32::MAX / 4)
                .unwrap();
            return Some(cookie.reply().unwrap().value);
        }
        panic!("the clipboard never answered");
    }

    fn offered(&self) -> Vec<(String, Atom)> {
        self.read(self.atom("TARGETS"))
            .expect("nothing on the clipboard")
            .chunks_exact(4)
            .map(|raw| u32::from_ne_bytes(raw.try_into().unwrap()))
            .map(|atom| {
                let name = self.conn.get_atom_name(atom).unwrap().reply().unwrap().name;
                (String::from_utf8(name).unwrap(), atom)
            })
            .filter(|(name, _)| name != "TARGETS" && name != "SAVE_TARGETS")
            .collect()
    }
}

#[test]
fn copied_text_is_served_under_every_name_it_is_offered_as() {
    if std::env::var_os("DISPLAY").is_none() {
        assert!(
            std::env::var_os("CI").is_none(),
            "CI runs this under xvfb-run"
        );
        eprintln!("skipped: no X server");
        return;
    }
    // The X11 route, which is the one GNOME gets even on Wayland.
    std::env::remove_var("WAYLAND_DISPLAY");
    let mut clipboard = arboard::Clipboard::new().unwrap();
    clipboard.set_text("hunter2").unwrap();

    let paster = Paster::new();
    let offered = paster.offered();
    assert!(offered
        .iter()
        .any(|(name, _)| name == "text/plain;charset=UTF-8"));
    let refused: Vec<_> = offered
        .iter()
        .filter(|(_, atom)| paster.read(*atom).as_deref() != Some(b"hunter2"))
        .map(|(name, _)| name)
        .collect();
    assert!(refused.is_empty(), "offered but not served: {refused:?}");
}
