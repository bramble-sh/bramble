//! The program out of a release tarball, as scripts/cli-packages.ts packs it: gzip around ustar,
//! with the binary at `bramble-cli-<version>/bramble`. Read only after the tarball checked out
//! (verify.rs), and bounded all the same.

use std::io::Read;

use super::verify::TARBALL_LIMIT;
use crate::i18n::{tr, tr_with};

const BLOCK: usize = 512;

/// The field at `range` of a header, up to its first NUL.
fn field(header: &[u8], start: usize, len: usize) -> &[u8] {
    let raw = &header[start..start + len];
    raw.iter()
        .position(|&b| b == 0)
        .map_or(raw, |end| &raw[..end])
}

fn octal(raw: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(raw).ok()?.trim_matches([' ', '\0']);
    u64::from_str_radix(text, 8).ok()
}

/// The bytes of `bramble-cli-<version>/bramble` in `tarball`.
pub fn program(tarball: &[u8], version: &str) -> Result<Vec<u8>, String> {
    let mut tar = Vec::new();
    flate2::read::GzDecoder::new(tarball)
        .take(TARBALL_LIMIT + 1)
        .read_to_end(&mut tar)
        .map_err(|e| {
            tr_with(
                "The update didn't unpack: {error}",
                &[("error", &e.to_string())],
            )
        })?;
    if tar.len() as u64 > TARBALL_LIMIT {
        return Err(tr("The update unpacks too large.").into());
    }
    let wanted = format!("bramble-cli-{version}/bramble");
    let mut at = 0;
    while at + BLOCK <= tar.len() {
        let header = &tar[at..at + BLOCK];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let name = field(header, 0, 100);
        let prefix = field(header, 345, 155);
        let path = if prefix.is_empty() {
            name.to_vec()
        } else {
            [prefix, b"/", name].concat()
        };
        let size = octal(field(header, 124, 12)).ok_or(tr("The update's archive is malformed."))?;
        let kind = header[156];
        let start = at + BLOCK;
        let end = usize::try_from(size)
            .ok()
            .and_then(|s| start.checked_add(s))
            .filter(|&end| end <= tar.len())
            .ok_or(tr("The update's archive is cut short."))?;
        if path == wanted.as_bytes() && matches!(kind, b'0' | 0) {
            return Ok(tar[start..end].to_vec());
        }
        at = start + (end - start).div_ceil(BLOCK) * BLOCK;
    }
    Err(tr_with("The update has no {file}.", &[("file", &wanted)]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A ustar entry as cli-packages.ts writes one (`ustar`), checksum aside: nothing here reads it.
    fn entry(path: &str, data: &[u8], kind: u8) -> Vec<u8> {
        let mut header = [0u8; BLOCK];
        header[..path.len()].copy_from_slice(path.as_bytes());
        let size = format!("{:011o}\0", data.len());
        header[124..136].copy_from_slice(size.as_bytes());
        header[156] = kind;
        header[257..263].copy_from_slice(b"ustar\0");
        let mut out = header.to_vec();
        out.extend_from_slice(data);
        out.resize(out.len().div_ceil(BLOCK) * BLOCK, 0);
        out
    }

    fn gz(parts: &[Vec<u8>]) -> Vec<u8> {
        let mut tar = parts.concat();
        tar.extend_from_slice(&[0; BLOCK * 2]);
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        out.write_all(&tar).unwrap();
        out.finish().unwrap()
    }

    #[test]
    fn finds_the_program_among_the_rest() {
        let tarball = gz(&[
            entry("bramble-cli-0.2.0", b"", b'5'),
            entry("bramble-cli-0.2.0/LICENSE", &[b'L'; 700], b'0'),
            entry("bramble-cli-0.2.0/bramble", b"\x7fELF program", b'0'),
            entry("bramble-cli-0.2.0/completions/_bramble", b"#compdef", b'0'),
        ]);
        assert_eq!(program(&tarball, "0.2.0").unwrap(), b"\x7fELF program");
    }

    #[test]
    fn only_the_version_it_was_offered_as() {
        let tarball = gz(&[entry("bramble-cli-0.1.0/bramble", b"old", b'0')]);
        assert!(program(&tarball, "0.2.0").is_err());
    }

    #[test]
    fn not_a_link_or_folder_by_that_name() {
        let tarball = gz(&[entry("bramble-cli-0.2.0/bramble", b"", b'2')]);
        assert!(program(&tarball, "0.2.0").is_err());
    }

    #[test]
    fn a_cut_archive_or_not_gzip_fails() {
        let mut cut = entry("bramble-cli-0.2.0/bramble", &[1; 2000], b'0');
        cut.truncate(BLOCK + 10);
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        out.write_all(&cut).unwrap();
        assert!(program(&out.finish().unwrap(), "0.2.0").is_err());
        assert!(program(b"not gzip", "0.2.0").is_err());
    }
}
