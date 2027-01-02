//! Lists that draw on several open vaults, for the desktop's quick-access panel and Android's
//! autofill. See docs/multiple-vaults.md, "Autofill from every open vault". `@core`'s
//! vault/vault-rows.ts is the same rule for the extension, and both run its cases.

/// How many rows each vault shows in a list with `room` for that many, given how many each has, in
/// the order the vaults are listed. They take a row each in turn, so none is pushed out by a longer
/// one, and what one leaves goes to the others.
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn rows_each(counts: Vec<u32>, room: u32) -> Vec<u32> {
    let mut shown = vec![0; counts.len()];
    let mut left = room;
    while left > 0 {
        let before = left;
        for (shown, has) in shown.iter_mut().zip(&counts) {
            if left > 0 && *shown < *has {
                *shown += 1;
                left -= 1;
            }
        }
        if left == before {
            break;
        }
    }
    shown
}

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!("../../core/src/vault/vault-rows.cases.json");

    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        counts: Vec<u32>,
        room: u32,
        shown: Vec<u32>,
    }

    #[test]
    fn matches_the_shared_cases() {
        let cases: Vec<Case> = serde_json::from_str(CASES).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                rows_each(case.counts, case.room),
                case.shown,
                "{}",
                case.name
            );
        }
    }
}
