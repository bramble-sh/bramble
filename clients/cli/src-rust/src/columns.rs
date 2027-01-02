//! How wide text is on a terminal, for the picker's lines and columns: Korean and Chinese take two
//! cells a character, combining accents and Bengali's vowel signs none. Enough for the languages
//! the apps ship (and the names people give entries in them), as `src/columns.ts` is for the
//! TypeScript half; not a general Unicode width table.

/// The cells `c` takes.
pub fn of(c: char) -> usize {
    match c as u32 {
        // Combining diacritics, and the joiners and marks drawn on the character before them.
        0x0300..=0x036F | 0x200B..=0x200F | 0xFE00..=0xFE0F => 0,
        // Bengali's vowel signs, virama and other marks.
        0x0981..=0x0983
        | 0x09BC
        | 0x09BE..=0x09C4
        | 0x09C7..=0x09C8
        | 0x09CB..=0x09CD
        | 0x09D7
        | 0x09E2..=0x09E3
        | 0x09FE => 0,
        // Hangul, Chinese characters, kana, CJK punctuation, full-width forms, and the emoji.
        0x1100..=0x115F
        | 0x2E80..=0x303E
        | 0x3041..=0x33FF
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xA960..=0xA97F
        | 0xAC00..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6
        | 0x1F300..=0x1F64F
        | 0x1F680..=0x1F6C5
        | 0x1F6CC
        | 0x1F6D0..=0x1F6D2
        | 0x1F6D5..=0x1F6D8
        | 0x1F6DC..=0x1F6DF
        | 0x1F6EB..=0x1F6EC
        | 0x1F6F4..=0x1F6FC
        | 0x1F7E0..=0x1F7EB
        | 0x1F7F0
        | 0x1F900..=0x1F9FF
        | 0x1FA70..=0x1FAFF
        | 0x20000..=0x3FFFD => 2,
        // The emoji among the older symbols, whose neighbours take one: a star, a tick, a bolt.
        0x231A..=0x231B
        | 0x23E9..=0x23EC
        | 0x23F0
        | 0x23F3
        | 0x25FD..=0x25FE
        | 0x2614..=0x2615
        | 0x2648..=0x2653
        | 0x267F
        | 0x2693
        | 0x26A1
        | 0x26AA..=0x26AB
        | 0x26BD..=0x26BE
        | 0x26C4..=0x26C5
        | 0x26CE
        | 0x26D4
        | 0x26EA
        | 0x26F2..=0x26F3
        | 0x26F5
        | 0x26FA
        | 0x26FD
        | 0x2705
        | 0x270A..=0x270B
        | 0x2728
        | 0x274C
        | 0x274E
        | 0x2753..=0x2755
        | 0x2757
        | 0x2795..=0x2797
        | 0x27B0
        | 0x27BF
        | 0x2B1B..=0x2B1C
        | 0x2B50
        | 0x2B55 => 2,
        _ => 1,
    }
}

/// The cells `text` takes.
pub fn width(text: &str) -> usize {
    text.chars().map(of).sum()
}

/// `text` cut to `cells`, with an ellipsis when something was left out.
pub fn fit(text: &str, cells: usize) -> String {
    if width(text) <= cells {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        if used + of(c) > cells.saturating_sub(1) {
            break;
        }
        used += of(c);
        out.push(c);
    }
    out + "…"
}

/// `text` padded with spaces to `cells`.
pub fn pad(text: &str, cells: usize) -> String {
    format!("{text}{}", " ".repeat(cells.saturating_sub(width(text))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_the_cells_a_terminal_draws() {
        assert_eq!(width("Username"), 8);
        assert_eq!(width("사용자 이름"), 11);
        assert_eq!(width("নাম"), 2);
        assert_eq!(width("Zoë"), 3);
        assert_eq!(width("e\u{301}"), 1);
        assert_eq!(width("🐶 Dog"), 6);
        assert_eq!(width("⭐✅🚀🟢"), 8);
        assert_eq!(width("★✓•"), 3);
    }

    #[test]
    fn cuts_and_pads_by_cells() {
        assert_eq!(fit("가나다라", 5), "가나…");
        assert_eq!(fit("abcdef", 4), "abc…");
        assert_eq!(fit("abc", 4), "abc");
        assert_eq!(pad("이름", 6), "이름  ");
    }
}
