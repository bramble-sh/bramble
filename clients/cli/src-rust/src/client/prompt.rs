//! Answering the agent's questions on this terminal. Prompts go to standard error, so standard
//! output carries only the command's result.

use std::io::{self, BufRead, Write};

use crossterm::{
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    terminal,
};

use crate::{columns, i18n::tr_with};

/// The meta.json key for `bramble config password-echo`.
pub const ECHO_KEY: &str = "cli.passwordEcho";

/// What a prompt shows for each character of a secret unless `config password-echo` says otherwise.
const STAR: &str = "*";

/// `config password-echo`'s choice, empty for "off". The client reads it, as it does the language
/// (`crate::i18n`), since the client draws the prompt.
fn configured_echo() -> String {
    let stored = crate::paths::data_dir()
        .ok()
        .and_then(|dir| vault_store::get_meta(&dir, ECHO_KEY).ok().flatten());
    echo_from(stored)
}

/// The star for anything the setting doesn't take (`ECHO` in commands/config.ts), which only a file
/// edited by hand can hold.
fn echo_from(stored: Option<serde_json::Value>) -> String {
    match stored.as_ref().and_then(|value| value.as_str()) {
        Some("off") => String::new(),
        Some(echo)
            if echo.chars().count() <= 8
                && columns::width(echo) > 0
                && !echo.chars().any(char::is_control) =>
        {
            echo.to_owned()
        }
        _ => STAR.to_owned(),
    }
}

fn reading_failed(e: &io::Error) -> String {
    tr_with(
        "reading the terminal: {error}",
        &[("error", &e.to_string())],
    )
}

pub fn ask(kind: &str, prompt: &str) -> Result<String, String> {
    if kind == "secret" {
        return secret(prompt).map_err(|e| reading_failed(&e));
    }
    eprint!("{prompt} ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| reading_failed(&e))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

/// What a key does to a secret being typed.
#[derive(Debug, PartialEq)]
enum Typed {
    /// Draw this: the echo for a character, or what erases some.
    Echo(String),
    Done,
    Cancelled,
}

/// What a prompt draws for the characters typed at it.
struct Mask {
    /// For each character; empty to show nothing.
    echo: String,
    /// How many of them the prompt's line has room for. The rest are typed unseen: a terminal can't
    /// step back over the start of a line, so one that wrapped could never be erased.
    room: usize,
}

impl Mask {
    /// `width` is the terminal's, None when it doesn't say.
    fn new(echo: &str, prompt: &str, width: Option<usize>) -> Self {
        let room = match (columns::width(echo), width) {
            (0, _) => 0,
            (_, None) => usize::MAX,
            // The last cell stays free: a cursor past it is on the next line in some terminals.
            (cells, Some(width)) => (width - 1 - (columns::width(prompt) + 1) % width) / cells,
        };
        Mask {
            echo: echo.to_owned(),
            room,
        }
    }

    /// What turns the echo of `before` characters into that of `after`: more of it, or back over
    /// each one, spaces in its place, and back again.
    fn redraw(&self, before: usize, after: usize) -> String {
        let (before, after) = (before.min(self.room), after.min(self.room));
        let cells = columns::width(&self.echo);
        let back = "\x08".repeat(cells);
        let erase = format!("{back}{}{back}", " ".repeat(cells));
        self.echo.repeat(after.saturating_sub(before)) + &erase.repeat(before.saturating_sub(after))
    }
}

fn type_key(answer: &mut String, key: KeyEvent, mask: &Mask) -> Typed {
    if key.kind == KeyEventKind::Release {
        return Typed::Echo(String::new());
    }
    // Windows reports AltGr as Ctrl+Alt, and the characters it types belong in the answer.
    let ctrl =
        key.modifiers.contains(KeyModifiers::CONTROL) && !key.modifiers.contains(KeyModifiers::ALT);
    let before = answer.chars().count();
    match key.code {
        KeyCode::Enter => return Typed::Done,
        KeyCode::Char('c') if ctrl => return Typed::Cancelled,
        KeyCode::Char('d') if ctrl && answer.is_empty() => return Typed::Cancelled,
        KeyCode::Char('u') if ctrl => answer.clear(),
        KeyCode::Char(c) if !ctrl => answer.push(c),
        KeyCode::Backspace => drop(answer.pop()),
        _ => {}
    }
    Typed::Echo(mask.redraw(before, answer.chars().count()))
}

/// A secret, typed with `config password-echo`'s text showing for each character. Ctrl+C ends this
/// client with the exit code a cancelled command has (130), as the picker does; the agent sees it
/// go and runs nothing.
fn secret(prompt: &str) -> io::Result<String> {
    let mut out = io::stderr();
    let width = terminal::size().ok().map(|(width, _)| usize::from(width));
    let mask = Mask::new(&configured_echo(), prompt, width.filter(|&width| width > 0));
    // Before the prompt, which people answer as soon as it shows: until then the terminal itself
    // echoes what is typed.
    terminal::enable_raw_mode()?;
    let mut answer = String::new();
    let typed = (|| -> io::Result<Typed> {
        write!(out, "{prompt} ")?;
        out.flush()?;
        loop {
            let Event::Key(key) = event::read()? else {
                continue;
            };
            match type_key(&mut answer, key, &mask) {
                Typed::Echo(echo) => {
                    out.write_all(echo.as_bytes())?;
                    out.flush()?;
                }
                end => return Ok(end),
            }
        }
    })();
    terminal::disable_raw_mode()?;
    writeln!(out)?;
    if typed? == Typed::Cancelled {
        std::process::exit(130);
    }
    Ok(answer)
}

/// The first line of standard input: `--master-password-stdin`'s, or a mailbox account number.
pub fn line_from_stdin() -> Result<String, String> {
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| {
        tr_with(
            "reading standard input: {error}",
            &[("error", &e.to_string())],
        )
    })?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    fn key(code: KeyCode) -> KeyEvent {
        press(code, KeyModifiers::NONE)
    }

    fn chars(text: &str) -> Vec<KeyEvent> {
        text.chars().map(|c| key(KeyCode::Char(c))).collect()
    }

    /// The answer, what the screen got, and how typing ended (None: it hadn't).
    fn typing(keys: &[KeyEvent]) -> (String, String, Option<Typed>) {
        typing_with(&Mask::new("*", "Password:", None), keys)
    }

    fn typing_with(mask: &Mask, keys: &[KeyEvent]) -> (String, String, Option<Typed>) {
        let mut answer = String::new();
        let mut shown = String::new();
        for &k in keys {
            match type_key(&mut answer, k, mask) {
                Typed::Echo(echo) => shown += &echo,
                end => return (answer, shown, Some(end)),
            }
        }
        (answer, shown, None)
    }

    #[test]
    fn each_character_shows_as_a_star_and_enter_ends_it() {
        let mut keys = chars("hunter2");
        keys.push(key(KeyCode::Enter));
        assert_eq!(
            typing(&keys),
            ("hunter2".into(), "*******".into(), Some(Typed::Done))
        );
    }

    #[test]
    fn backspace_takes_back_a_character_and_its_star() {
        let mut keys = chars("ab");
        keys.push(key(KeyCode::Backspace));
        keys.extend(chars("c"));
        assert_eq!(typing(&keys), ("ac".into(), "**\x08 \x08*".into(), None));
    }

    #[test]
    fn backspace_with_nothing_typed_leaves_the_prompt_alone() {
        assert_eq!(
            typing(&[key(KeyCode::Backspace)]),
            (String::new(), String::new(), None)
        );
    }

    #[test]
    fn ctrl_u_clears_what_was_typed() {
        let mut keys = chars("abc");
        keys.push(press(KeyCode::Char('u'), KeyModifiers::CONTROL));
        assert_eq!(
            typing(&keys),
            (String::new(), format!("***{}", "\x08 \x08".repeat(3)), None)
        );
    }

    #[test]
    fn a_longer_echo_shows_whole_and_is_taken_back_whole() {
        let mut keys = chars("ab");
        keys.push(key(KeyCode::Backspace));
        let back = |cells: usize| "\x08".repeat(cells) + &" ".repeat(cells) + &"\x08".repeat(cells);
        for (echo, cells) in [("XXX", 3), ("•", 1), ("🌿", 2), ("⭐", 2), ("가", 2)] {
            assert_eq!(
                typing_with(&Mask::new(echo, "Password:", None), &keys),
                ("a".into(), format!("{echo}{echo}{}", back(cells)), None),
                "{echo}"
            );
        }
    }

    #[test]
    fn with_the_echo_off_nothing_shows_but_every_key_still_counts() {
        let mut keys = chars("abc");
        keys.push(key(KeyCode::Backspace));
        assert_eq!(
            typing_with(&Mask::new("", "Password:", None), &keys),
            ("ab".into(), String::new(), None)
        );
        keys.push(press(KeyCode::Char('u'), KeyModifiers::CONTROL));
        keys.extend(chars("d"));
        keys.push(key(KeyCode::Enter));
        assert_eq!(
            typing_with(&Mask::new("", "Password:", None), &keys),
            ("d".into(), String::new(), Some(Typed::Done))
        );
    }

    /// A terminal can't step back over a line's start, so an echo that wrapped couldn't be erased.
    #[test]
    fn the_echo_stops_at_the_end_of_the_line_and_the_answer_goes_on() {
        // "Password: " leaves 10 of 20 cells: three of three, and the last one free.
        let mask = Mask::new("XXX", "Password:", Some(20));
        let mut keys = chars("abcde");
        assert_eq!(
            typing_with(&mask, &keys),
            ("abcde".into(), "XXX".repeat(3), None)
        );
        // Back from five to two: only the third had been drawn.
        keys.extend([key(KeyCode::Backspace); 3]);
        assert_eq!(
            typing_with(&mask, &keys),
            (
                "ab".into(),
                "XXX".repeat(3) + "\x08\x08\x08   \x08\x08\x08",
                None
            )
        );
        let mut keys = chars("abcde");
        keys.push(press(KeyCode::Char('u'), KeyModifiers::CONTROL));
        assert_eq!(
            typing_with(&mask, &keys),
            (
                String::new(),
                "XXX".repeat(3) + &"\x08\x08\x08   \x08\x08\x08".repeat(3),
                None
            )
        );
        // A prompt that wrapped itself is measured on its last line.
        assert_eq!(
            typing_with(&Mask::new("*", "Password:", Some(6)), &chars("abc")).1,
            "*"
        );
    }

    #[test]
    fn a_stored_echo_is_used_only_if_the_setting_takes_it() {
        use serde_json::json;
        assert_eq!(echo_from(None), "*");
        assert_eq!(echo_from(Some(json!("off"))), "");
        for echo in ["XXX", "•", "8 letter"] {
            assert_eq!(echo_from(Some(json!(echo))), echo);
        }
        for bad in [
            json!(""),
            json!("nine char"),
            json!("\u{1b}[2J"),
            json!("\u{200b}"),
            json!(3),
            json!(null),
        ] {
            assert_eq!(echo_from(Some(bad.clone())), "*", "{bad}");
        }
    }

    #[test]
    fn ctrl_c_cancels_and_ctrl_d_does_only_before_anything_is_typed() {
        let ctrl = |c| press(KeyCode::Char(c), KeyModifiers::CONTROL);
        assert_eq!(typing(&[ctrl('c')]).2, Some(Typed::Cancelled));
        assert_eq!(typing(&[ctrl('d')]).2, Some(Typed::Cancelled));
        let mut keys = chars("a");
        keys.push(ctrl('d'));
        assert_eq!(typing(&keys), ("a".into(), "*".into(), None));
    }

    #[test]
    fn characters_from_shift_altgr_and_beyond_ascii_are_kept() {
        // Windows reports AltGr as Ctrl+Alt: a German keyboard types @ with it.
        let keys = [
            press(KeyCode::Char('A'), KeyModifiers::SHIFT),
            press(
                KeyCode::Char('@'),
                KeyModifiers::CONTROL | KeyModifiers::ALT,
            ),
            key(KeyCode::Char('é')),
        ];
        assert_eq!(typing(&keys), ("A@é".into(), "***".into(), None));
    }

    #[test]
    fn releases_and_keys_that_type_nothing_change_nothing() {
        let keys = [
            KeyEvent::new_with_kind(
                KeyCode::Char('a'),
                KeyModifiers::NONE,
                KeyEventKind::Release,
            ),
            key(KeyCode::Tab),
            key(KeyCode::Esc),
            key(KeyCode::Left),
            press(KeyCode::Char('w'), KeyModifiers::CONTROL),
        ];
        assert_eq!(typing(&keys), (String::new(), String::new(), None));
    }
}
