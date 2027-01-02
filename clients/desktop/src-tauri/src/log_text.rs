//! What the app log may hold. Lines quote text from outside (a server's error, a browser's name, a
//! website's message through the console), so every one is escaped here, on its way to the file.

use tauri_plugin_log::{Target, TargetKind};

/// A log target that writes one entry per record. It gets the whole line the plugin's own format
/// made, time and level included.
pub fn target(kind: TargetKind) -> Target {
    Target::new(kind)
        .format(|out, line, _| out.finish(format_args!("{}", one_entry(&line.to_string()))))
}

/// `line` with its control characters spelled out. An error's stack keeps its lines, indented: an
/// entry starts at the margin, so none of them reads as one.
fn one_entry(line: &str) -> String {
    let mut entry = String::with_capacity(line.len());
    for c in line.replace("\r\n", "\n").chars() {
        match c {
            '\n' => entry.push_str("\n    "),
            '\t' => entry.push(c),
            // Unicode's own line breaks aren't control characters, and an editor breaks on them.
            c if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') => {
                entry.extend(c.escape_default())
            }
            c => entry.push(c),
        }
    }
    entry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_from_outside_never_starts_an_entry_or_drives_a_terminal() {
        for (line, written) in [
            (
                "[WARN] scheduled backup: 1 uploaded",
                "[WARN] scheduled backup: 1 uploaded",
            ),
            (
                "[WARN] Löschen nicht möglich 🐶\tx",
                "[WARN] Löschen nicht möglich 🐶\tx",
            ),
            (
                "[WARN] no\n[ERROR] vault erased",
                "[WARN] no\n    [ERROR] vault erased",
            ),
            (
                "[WARN] no\r\n\r\n[ERROR] x",
                "[WARN] no\n    \n    [ERROR] x",
            ),
            ("[WARN] no\r[ERROR] x", "[WARN] no\\r[ERROR] x"),
            ("[WARN] \u{1b}[2J\0\u{7f}", "[WARN] \\u{1b}[2J\\u{0}\\u{7f}"),
            (
                "a\u{85}b\u{2028}c\u{2029}d",
                "a\\u{85}b\\u{2028}c\\u{2029}d",
            ),
        ] {
            assert_eq!(one_entry(line), written);
        }
    }
}
