//! PDF: rewritten without its document information, XMP, editing-application data and earlier
//! revisions, with the images inside scrubbed. Signed and encrypted files are never touched.

use std::collections::{HashMap, HashSet};

use lopdf::xref::{XrefEntry, XrefType};
use lopdf::{
    dictionary, Dictionary, Document, LoadOptions, Object, ObjectId, SaveOptions, Stream,
    StringFormat,
};

use super::{jpeg, Edit, KeptReason, Planned};

/// Keys that describe the file rather than the page: XMP, what an editing application left, and what
/// LaTeX keeps of a figure's own PDF.
const METADATA_KEYS: [&[u8]; 5] = [
    b"Metadata",
    b"PieceInfo",
    b"LastModified",
    b"PTEX.InfoDict",
    b"PTEX.FileName",
];
/// Far more objects than ordinary documents have (a long tagged report has tens of thousands).
/// The parser holds each one at many times its size on disk, and verifying holds two documents
/// at once: 100,000 objects peaked at about 720 MB. Past this, the file is attached as it is.
pub(crate) const MAX_OBJECTS: usize = 50_000;

/// The conformance claims a PDF/A or PDF/UA file must keep in its XMP to remain one.
const CONFORMANCE: [&str; 3] = ["pdfaid:part", "pdfaid:conformance", "pdfuaid:part"];

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn dict_of(obj: &Object) -> Option<&Dictionary> {
    match obj {
        Object::Dictionary(d) => Some(d),
        Object::Stream(s) => Some(&s.dict),
        _ => None,
    }
}

fn is_name(obj: Option<&Object>, name: &[u8]) -> bool {
    obj.and_then(|o| o.as_name().ok()) == Some(name)
}

/// A signature anywhere: a signature dictionary, or a form that says it holds one.
fn is_signed(doc: &Document) -> bool {
    let has_sig = |d: &Dictionary| {
        d.has(b"ByteRange")
            || is_name(d.get(b"Type").ok(), b"Sig")
            || is_name(d.get(b"Type").ok(), b"DocTimeStamp")
    };
    // Signature dictionaries can sit inline inside other dictionaries and arrays.
    let mut stack: Vec<&Object> = doc.objects.values().collect();
    while let Some(obj) = stack.pop() {
        match obj {
            Object::Dictionary(d) if has_sig(d) => return true,
            Object::Dictionary(d) => stack.extend(d.iter().map(|(_, v)| v)),
            Object::Stream(s) if has_sig(&s.dict) => return true,
            Object::Array(items) => stack.extend(items.iter()),
            _ => {}
        }
    }
    let catalog = doc.catalog().ok();
    let acroform = catalog
        .and_then(|c| c.get(b"AcroForm").ok())
        .and_then(|o| match o {
            Object::Reference(id) => doc.get_dictionary(*id).ok(),
            Object::Dictionary(d) => Some(d),
            _ => None,
        });
    let sig_flags = acroform
        .and_then(|f| f.get(b"SigFlags").ok())
        .and_then(|o| o.as_i64().ok());
    sig_flags.is_some_and(|f| f & 1 != 0) || catalog.is_some_and(|c| c.has(b"Perms"))
}

/// A simple XMP property's value, written as an attribute or as an element.
fn xmp_value(xmp: &[u8], name: &str) -> Option<String> {
    let at = find(xmp, name.as_bytes())?;
    let rest = xmp.get(at + name.len()..)?;
    let rest = rest.strip_prefix(b"=").map(|r| r.trim_ascii_start());
    let value = match rest {
        Some(r) => {
            let quote = *r.first()?;
            let r = r.get(1..)?;
            r.get(..r.iter().position(|&b| b == quote)?)?
        }
        None => {
            let r = xmp.get(at + name.len()..)?.strip_prefix(b">")?;
            r.get(..r.iter().position(|&b| b == b'<')?)?
        }
    };
    let value = std::str::from_utf8(value).ok()?.trim();
    (!value.is_empty() && value.len() <= 8 && value.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then(|| value.to_owned())
}

fn catalog_metadata(doc: &Document) -> Option<(ObjectId, Vec<u8>)> {
    let id = doc
        .catalog()
        .ok()?
        .get(b"Metadata")
        .ok()?
        .as_reference()
        .ok()?;
    let stream = doc.get_object(id).ok()?.as_stream().ok()?;
    Some((id, stream.get_plain_content().ok()?))
}

/// The XMP a PDF/A or PDF/UA file keeps: its conformance claims, nothing else.
fn conformance_xmp(claims: &[(&str, String)]) -> Option<Vec<u8>> {
    if claims.is_empty() {
        return None;
    }
    let mut attrs = String::new();
    if claims.iter().any(|(k, _)| k.starts_with("pdfaid:")) {
        attrs.push_str(" xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\"");
    }
    if claims.iter().any(|(k, _)| k.starts_with("pdfuaid:")) {
        attrs.push_str(" xmlns:pdfuaid=\"http://www.aiim.org/pdfua/ns/id/\"");
    }
    for (k, v) in claims {
        attrs.push_str(&format!(" {k}=\"{v}\""));
    }
    Some(
        format!(
            "<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description rdf:about=\"\"{attrs}/></rdf:RDF></x:xmpmeta>\n<?xpacket end=\"w\"?>"
        )
        .into_bytes(),
    )
}

fn has_only_filter(dict: &Dictionary, filter: &[u8]) -> bool {
    match dict.get(b"Filter") {
        Ok(Object::Name(n)) => n == filter,
        Ok(Object::Array(a)) => a.len() == 1 && is_name(a.first(), filter),
        _ => false,
    }
}

fn is_dct_only(dict: &Dictionary) -> bool {
    has_only_filter(dict, b"DCTDecode")
}

pub(crate) fn plan(src: &[u8]) -> Result<Planned, KeptReason> {
    let mut doc = Document::load_mem(src).map_err(|_| {
        if find(src, b"/Encrypt").is_some() {
            KeptReason::Encrypted
        } else {
            KeptReason::Unreadable
        }
    })?;
    if doc.trailer.has(b"Encrypt") || doc.is_encrypted() || doc.was_encrypted() {
        return Err(KeptReason::Encrypted);
    }
    if is_signed(&doc) {
        return Err(KeptReason::Signed);
    }
    // The parser skips what it can't read and carries on; a rewrite would then drop it. A
    // cross-reference table it had to repair is a guess (objects can be missing or come from an
    // older revision), and a rewrite would keep the guess.
    if doc.xref_recovery.is_some()
        || doc.objects.len() > MAX_OBJECTS
        || !every_listed_object_loaded(&doc)
        || !every_stream_has_its_data(src, &doc)
        || !every_page_has_its_content(&doc)
        || has_unread_stream(src)
        || passed_over_an_object(src, &doc)
        || passed_over_a_newer_version(src, &doc)
        || passed_over_a_later_save(src, &doc)
        || has_damaged_list(&doc)
        || has_unreadable_object(src)
    {
        return Err(KeptReason::Unreadable);
    }

    let existing = catalog_metadata(&doc);
    let claims: Vec<(&str, String)> = existing
        .as_ref()
        .map(|(_, xmp)| {
            CONFORMANCE
                .iter()
                .filter_map(|k| xmp_value(xmp, k).map(|v| (*k, v)))
                .collect()
        })
        .unwrap_or_default();
    let keep_xmp = conformance_xmp(&claims);
    let pdfa1 = claims.iter().any(|(k, v)| *k == "pdfaid:part" && v == "1");

    // Is there anything to remove? A file that already holds nothing is left byte for byte.
    let catalog_id = doc
        .trailer
        .get(b"Root")
        .and_then(Object::as_reference)
        .map_err(|_| KeptReason::Unreadable)?;
    let info = doc.trailer.get(b"Info").ok().and_then(|o| match o {
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        Object::Dictionary(d) => Some(d),
        _ => None,
    });
    // The parser folds earlier revisions away, so look for them in the file itself: a revision
    // the latest no longer shows still holds what it said.
    let mut found = info.is_some_and(|d| !d.is_empty()) || has_earlier_revision(src);
    let kept_metadata_ok = |id: ObjectId, d: &Dictionary| {
        id == catalog_id
            && match (&existing, &keep_xmp) {
                (Some((xmp_id, content)), Some(keep)) => {
                    content == keep
                        && !doc
                            .get_object(*xmp_id)
                            .ok()
                            .and_then(|o| o.as_stream().ok())
                            .is_some_and(|s| s.dict.has(b"Filter"))
                        && !d.is_empty()
                }
                _ => false,
            }
    };
    let mut images: HashMap<ObjectId, Vec<u8>> = HashMap::new();
    for (id, obj) in &doc.objects {
        let Some(d) = dict_of(obj) else { continue };
        found |= METADATA_KEYS
            .iter()
            .any(|key| d.has(key) && !(*key == b"Metadata" && kept_metadata_ok(*id, d)));
        if let Object::Stream(s) = obj {
            if let Some(clean) = is_dct_only(&s.dict)
                .then(|| jpeg::scrub_embedded(&s.content))
                .flatten()
            {
                images.insert(*id, clean);
                found = true;
            }
        }
    }
    if !found {
        return Ok(Planned::Clean);
    }

    // The trailer the parser hands back can be a cross-reference stream's dictionary; the writer
    // makes its own, so only the document's keys carry over.
    for key in [
        &b"Info"[..],
        b"Prev",
        b"XRefStm",
        b"Type",
        b"W",
        b"Index",
        b"Length",
        b"Filter",
        b"DecodeParms",
    ] {
        doc.trailer.remove(key);
    }
    let ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
    for id in ids {
        let Some(obj) = doc.objects.get_mut(&id) else {
            continue;
        };
        match obj {
            Object::Dictionary(d) => {
                for key in METADATA_KEYS {
                    d.remove(key);
                }
            }
            Object::Stream(s) => {
                for key in METADATA_KEYS {
                    s.dict.remove(key);
                }
                if let Some(clean) = images.remove(&id) {
                    s.set_content(clean);
                }
            }
            _ => {}
        }
    }
    if let Some(xmp) = keep_xmp {
        let stream = Stream::new(
            dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
            xmp,
        );
        let id = doc.add_object(stream);
        if let Ok(Object::Dictionary(catalog)) = doc.get_object_mut(catalog_id) {
            catalog.set("Metadata", id);
        }
    }
    let mut id = [0u8; 16];
    crate::random_bytes(&mut id).map_err(|_| KeptReason::Unreadable)?;
    let id = Object::String(id.to_vec(), StringFormat::Hexadecimal);
    doc.trailer.set("ID", vec![id.clone(), id]);
    prune_unreachable(&mut doc);

    let modern = matches!(
        doc.reference_table.cross_reference_type,
        XrefType::CrossReferenceStream
    );
    let mut out = Vec::with_capacity(src.len());
    if pdfa1 {
        // PDF/A-1 predates cross-reference streams.
        doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
    }
    let saved = if modern && !pdfa1 {
        let options = SaveOptions::builder()
            .use_object_streams(true)
            .use_xref_streams(true)
            .build();
        doc.save_with_options(&mut out, options)
    } else {
        doc.save_to(&mut out)
    };
    saved.map_err(|_| KeptReason::Unreadable)?;
    Ok(Planned::Edits(vec![Edit::Insert(out)]))
}

/// Whether the file's last cross-reference section points back at an earlier one, which an
/// incremental save leaves behind. Read from the bytes: the parser merges revisions away. Only the
/// last section is read, so a PDF carried inside a stream can't look like a revision.
fn has_earlier_revision(src: &[u8]) -> bool {
    let Some(at) = src.windows(9).rposition(|w| w == b"startxref") else {
        return false;
    };
    startxref_at(src, at)
        .and_then(|o| src.get(o..at))
        .is_some_and(|section| find(section, b"/Prev").is_some())
}

/// Where the `startxref` keyword at `at` says the cross-reference section is.
fn startxref_at(src: &[u8], at: usize) -> Option<usize> {
    let rest = src.get(at..)?.strip_prefix(b"startxref")?;
    let rest = rest.trim_ascii_start();
    let digits = rest.iter().take(20).take_while(|b| b.is_ascii_digit());
    std::str::from_utf8(rest.get(..digits.count())?)
        .ok()?
        .parse()
        .ok()
}

/// Where the end of the save the parser went by starts.
fn end_of_save(src: &[u8], doc: &Document) -> Option<usize> {
    (0..src.len())
        .rev()
        .find(|&at| startxref_at(src, at) == Some(doc.xref_start))
}

/// Whether that save has a newer version of an object than the table goes by: the parser passes over
/// a line that makes no sense, and an earlier save still lists the object.
fn passed_over_a_newer_version(src: &[u8], doc: &Document) -> bool {
    let body = from_header(src);
    let save = end_of_save(body, doc)
        .and_then(|end| body.get(..end))
        .unwrap_or_default();
    let start = save.windows(5).rposition(|w| w == b"%%EOF").unwrap_or(0);
    numbered_objects(save)
        .filter(|(at, ..)| *at >= start)
        .any(|(at, number, _)| match doc.reference_table.get(number) {
            // Some tables point at the blank space before an object.
            Some(XrefEntry::Normal { offset, .. }) => usize::try_from(*offset)
                .ok()
                .and_then(|offset| save.get(offset..at))
                .is_some_and(|between| !between.trim_ascii().is_empty()),
            _ => false,
        })
}

/// Whether an object follows the end of the save the parser went by: a later one, cut short or with
/// its end marker damaged, whose changes it then doesn't have. What a longer file left there when
/// this one was written over it starts halfway through something.
fn passed_over_a_later_save(src: &[u8], doc: &Document) -> bool {
    end_of_save(src, doc)
        .and_then(|at| src.get(at..))
        .is_none_or(|rest| {
            numbered_objects(rest)
                .next()
                .and_then(|(at, ..)| rest.get(..at))
                .is_some_and(|before| before.trim_ascii_end().ends_with(b"%%EOF"))
        })
}

/// Whether an object stream or a compressed cross-reference table unpacks to something other than
/// what went in: the parser only logs a wrong checksum. Firefox writes some without one.
fn has_damaged_list(doc: &Document) -> bool {
    doc.objects
        .values()
        .filter_map(|o| o.as_stream().ok())
        .filter(|s| {
            let kind = s.dict.get(b"Type").ok();
            (is_name(kind, b"ObjStm") || is_name(kind, b"XRef"))
                && has_only_filter(&s.dict, b"FlateDecode")
        })
        .any(|s| {
            let mut unpacked = flate2::read::ZlibDecoder::new(s.content.as_slice());
            std::io::copy(&mut unpacked, &mut std::io::sink())
                .is_err_and(|e| e.kind() != std::io::ErrorKind::UnexpectedEof)
        })
}

/// Whether an object can't be read where the table has it, though an object stream may still have a
/// copy from before the file was saved again: the parser takes that one, unless told to be strict.
fn has_unreadable_object(src: &[u8]) -> bool {
    if find(src, b"/ObjStm").is_none() {
        return false;
    }
    // Strict also minds what some programs write after the version on the first line.
    let mut src = src.to_vec();
    let version = find(&src, b"%PDF-").map_or(0, |at| at + 5);
    src.iter_mut()
        .skip(version)
        .skip_while(|b| b.is_ascii_digit() || **b == b'.')
        .take_while(|b| !matches!(**b, b'\r' | b'\n'))
        .for_each(|b| *b = b'\n');
    let strict = LoadOptions {
        strict: true,
        ..LoadOptions::default()
    };
    Document::load_mem_with_options(&src, strict).is_err()
}

/// Every object the cross-reference table lists as in use made it into the document. Object
/// streams and cross-reference streams are containers the parser unpacks, so they don't count.
fn every_listed_object_loaded(doc: &Document) -> bool {
    let containers: HashSet<u32> = doc
        .reference_table
        .entries
        .values()
        .filter_map(|e| match e {
            XrefEntry::Compressed { container, .. } => Some(*container),
            _ => None,
        })
        .collect();
    doc.reference_table
        .entries
        .iter()
        .all(|(id, entry)| match entry {
            XrefEntry::Normal { generation, .. } => {
                containers.contains(id) || doc.objects.contains_key(&(*id, *generation))
            }
            XrefEntry::Compressed { .. } => doc.objects.contains_key(&(*id, 0)),
            _ => true,
        })
}

/// The file as the parser counts it.
fn from_header(src: &[u8]) -> &[u8] {
    src.get(find(src, b"%PDF-").unwrap_or(0)..)
        .unwrap_or_default()
}

/// Whether what loaded of each stream ends where its data does. One that gives no whole number as
/// its length loads empty, or as long as a real number says.
fn every_stream_has_its_data(src: &[u8], doc: &Document) -> bool {
    let body = from_header(src);
    doc.objects
        .values()
        .filter_map(|o| o.as_stream().ok())
        .all(|s| {
            let Some(start) = s.start_position else {
                return true;
            };
            let after = start
                .checked_add(s.content.len())
                .and_then(|end| body.get(end..))
                .unwrap_or_default();
            [&b"\r\n"[..], b"\n", b"\r", b""].iter().any(|eol| {
                after
                    .strip_prefix(*eol)
                    .is_some_and(|rest| rest.starts_with(b"endstream"))
            })
        })
}

/// Whether a `stream` keyword has no line break after it: the parser then takes the stream for a
/// plain dictionary and passes over its data.
fn has_unread_stream(src: &[u8]) -> bool {
    src.windows(6).enumerate().any(|(at, word)| {
        word == b"stream"
            && src
                .get(..at)
                .is_some_and(|before| before.trim_ascii_end().ends_with(b">>"))
            && !src
                .get(at + 6..)
                .unwrap_or_default()
                .iter()
                .find(|b| !matches!(b, b' ' | b'\t'))
                .is_some_and(|b| matches!(b, b'\r' | b'\n'))
    })
}

/// Whether the document has as many different pages as it says, each with all the content it names.
/// Readers go by that number, or by a second one in a fast web view file, which the copy lacks.
fn every_page_has_its_content(doc: &Document) -> bool {
    let pages = doc.get_pages();
    let count = doc
        .catalog()
        .and_then(|catalog| catalog.get_deref(b"Pages", doc))
        .and_then(Object::as_dict)
        .and_then(|root| root.get_deref(b"Count", doc))
        .and_then(Object::as_i64);
    let different: HashSet<_> = pages.values().collect();
    let is_stream = |o: &Object| matches!(doc.dereference(o), Ok((_, Object::Stream(_))));
    // Pages can share one list, which is looked through once.
    let mut lists = HashSet::new();
    let mut has_its_content = |page: &Dictionary| match page.get(b"Contents") {
        Ok(contents) => match doc.dereference(contents) {
            Ok((Some(id), Object::Array(_))) if !lists.insert(id) => true,
            Ok((_, Object::Array(parts))) => parts.iter().all(is_stream),
            _ => is_stream(contents),
        },
        Err(_) => true,
    };
    !pages.is_empty()
        && count.is_ok_and(|n| usize::try_from(n) == Ok(different.len()))
        && pages.values().all(|page| {
            doc.get_dictionary(*page)
                .is_ok_and(|page| page.has_type(b"Page") && has_its_content(page))
        })
}

/// Whether the document refers to an object it doesn't have though the file seems to: it has one with
/// that number and another generation, the table calls it deleted right where it is, the table leaves
/// out an object of the file (which can hold others), or a cross-reference stream beside the table
/// couldn't be read. An object the table has as deleted, or that the file never had, isn't missing: a
/// reference to it means null.
fn passed_over_an_object(src: &[u8], doc: &Document) -> bool {
    let missing: HashSet<u32> = reachable(doc)
        .into_iter()
        .filter(|id| !doc.objects.contains_key(id))
        .map(|(number, _)| number)
        .collect();
    if missing.is_empty() {
        return false;
    }
    let entries = &doc.reference_table.entries;
    let unread_stream = find(src, b"/XRefStm").is_some()
        && !entries
            .values()
            .any(|e| matches!(e, XrefEntry::Compressed { .. }));
    let other_generation = |number: &u32| {
        let mut same = doc.objects.range((*number, 0)..=(*number, u16::MAX));
        same.next().is_some()
    };
    let deleted = deleted_lines(src);
    unread_stream
        || missing.iter().any(other_generation)
        || numbered_objects(from_header(src)).any(|(at, number, generation)| {
            !entries.contains_key(&number)
                || missing.contains(&number) && deleted.contains(&(at, generation))
        })
}

/// Every object that starts somewhere in the file, listed or not: where, its number and generation.
fn numbered_objects(src: &[u8]) -> impl Iterator<Item = (usize, u32, u32)> + '_ {
    src.windows(3)
        .enumerate()
        .filter(|(_, word)| *word == b"obj")
        .filter_map(|(at, _)| {
            let (before, generation) = last_number(src.get(..at)?)?;
            let (before, number) = last_number(before)?;
            Some((before.len(), number, generation))
        })
}

/// The offset and generation in each line of a table for a deleted object. For one properly deleted,
/// the offset is the number of the next deleted object instead.
fn deleted_lines(src: &[u8]) -> HashSet<(usize, u32)> {
    src.windows(18)
        .filter_map(|line| {
            let (before, generation) = last_number(line.strip_suffix(b" f")?)?;
            let (_, offset) = last_number(before)?;
            Some((usize::try_from(offset).ok()?, generation))
        })
        .collect()
}

/// The number `bytes` end with, and what comes before it.
fn last_number(bytes: &[u8]) -> Option<(&[u8], u32)> {
    let bytes = bytes.trim_ascii_end();
    let digits = bytes.iter().rev().take_while(|b| b.is_ascii_digit());
    let (before, number) = bytes.split_at_checked(bytes.len() - digits.count())?;
    Some((before, std::str::from_utf8(number).ok()?.parse().ok()?))
}

fn references(obj: &Object, out: &mut Vec<ObjectId>) {
    let mut stack = vec![obj];
    while let Some(o) = stack.pop() {
        match o {
            Object::Reference(id) => out.push(*id),
            Object::Array(items) => stack.extend(items.iter()),
            Object::Dictionary(d) => stack.extend(d.iter().map(|(_, v)| v)),
            Object::Stream(s) => stack.extend(s.dict.iter().map(|(_, v)| v)),
            _ => {}
        }
    }
}

/// Everything the trailer leads to, whether or not the document has it.
fn reachable(doc: &Document) -> HashSet<ObjectId> {
    let mut reached: HashSet<ObjectId> = HashSet::new();
    let mut pending = Vec::new();
    references(&Object::Dictionary(doc.trailer.clone()), &mut pending);
    while let Some(id) = pending.pop() {
        if reached.insert(id) {
            if let Some(obj) = doc.objects.get(&id) {
                references(obj, &mut pending);
            }
        }
    }
    reached
}

/// Drop every object nothing reachable from the trailer refers to. A set, where the library's own
/// prune scans a list per object, which a document of many small objects turns quadratic.
pub(crate) fn prune_unreachable(doc: &mut Document) {
    let reached = reachable(doc);
    doc.objects.retain(|id, _| reached.contains(id));
}

/// The streams of a page's content, in order, and what each holds.
fn page_streams(doc: &Document, page: ObjectId) -> Vec<(ObjectId, &[u8])> {
    doc.get_page_contents(page)
        .into_iter()
        .filter_map(|id| match doc.get_object(id) {
            Ok(Object::Stream(s)) => Some((id, s.content.as_slice())),
            _ => None,
        })
        .collect()
}

/// Same pages, each page's content streams byte for byte, and every other stream the copy still
/// refers to as the original has it, or as the JPEG scrubber leaves it.
pub(crate) fn verify(src: &[u8], out: &[u8]) -> bool {
    let (Ok(a), Ok(b)) = (Document::load_mem(src), Document::load_mem(out)) else {
        return false;
    };
    let (pa, pb) = (a.get_pages(), b.get_pages());
    // Pages can share one list of content, and a list can name a stream many times: what was the same
    // once isn't compared again.
    let (mut lists, mut streams) = (HashSet::new(), HashSet::new());
    pa.len() == pb.len()
        && pa.values().zip(pb.values()).all(|(x, y)| {
            let list = |doc: &Document, page: ObjectId| {
                let contents = doc.get_dictionary(page).and_then(|p| p.get(b"Contents"));
                contents.and_then(|c| doc.dereference(c)).ok()?.0
            };
            if let (Some(i), Some(j)) = (list(&a, *x), list(&b, *y)) {
                if !lists.insert((i, j)) {
                    return true;
                }
            }
            let (xs, ys) = (page_streams(&a, *x), page_streams(&b, *y));
            xs.len() == ys.len()
                && xs
                    .iter()
                    .zip(&ys)
                    .all(|((i, x), (j, y))| !streams.insert((*i, *j)) || x == y)
        })
        && reachable(&b)
            .iter()
            .all(|id| match (a.objects.get(id), b.objects.get(id)) {
                (Some(Object::Stream(x)), Some(Object::Stream(y))) => {
                    x.content == y.content
                        || is_dct_only(&x.dict)
                            && jpeg::scrub_embedded(&x.content).as_ref() == Some(&y.content)
                }
                (Some(Object::Stream(_)), _) | (Some(_), None) => false,
                _ => true,
            })
}

#[cfg(test)]
#[allow(
    clippy::indexing_slicing,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic
)]
mod tests {
    use lopdf::{dictionary, Document, Object, Stream, StringFormat};

    use super::super::tests::{assert_erased, fixture, materialize, sweep};
    use super::super::{jpeg, plan as plan_file, KeptReason, Outcome};
    use super::{has_damaged_list, is_dct_only, prune_unreachable, verify};

    fn text(s: &str) -> Object {
        Object::String(s.as_bytes().to_vec(), StringFormat::Literal)
    }

    fn xmp(body: &str) -> Stream {
        Stream::new(
            dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
            format!("<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF><rdf:Description {body}/></rdf:RDF></x:xmpmeta>").into_bytes(),
        )
    }

    struct Options {
        info: bool,
        catalog_xmp: Option<&'static str>,
        page_metadata: bool,
        image: bool,
        modern: bool,
        extra_catalog: Vec<(&'static str, Object)>,
        trailer: Vec<(&'static str, Object)>,
    }

    fn opts() -> Options {
        Options {
            info: true,
            catalog_xmp: Some("dc:creator=\"Fixture Author\" xmp:CreatorTool=\"Fixture Phone\""),
            page_metadata: true,
            image: true,
            modern: false,
            extra_catalog: Vec::new(),
            trailer: Vec::new(),
        }
    }

    const CONTENT: &[u8] = b"q 10 0 0 10 0 0 cm /Im1 Do Q BT /F1 12 Tf (Hello) Tj ET";

    fn build(o: Options) -> Vec<u8> {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let content = doc.add_object(Stream::new(dictionary! {}, CONTENT.to_vec()));
        let mut resources = dictionary! {};
        if o.image {
            let image = doc.add_object(Stream::new(
                dictionary! {
                    "Type" => "XObject", "Subtype" => "Image", "Filter" => "DCTDecode",
                    "Width" => 64, "Height" => 48, "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
                },
                fixture("photo-gps.jpg"),
            ));
            resources.set("XObject", dictionary! { "Im1" => image });
        }
        let mut page = dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content,
            "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()], "Resources" => resources,
        };
        if o.page_metadata {
            let meta = doc.add_object(xmp("dc:creator=\"Fixture Author\""));
            page.set("Metadata", meta);
            page.set(
                "PieceInfo",
                dictionary! { "Illustrator" => dictionary! { "Private" => text("Fixture Co") } },
            );
            page.set("LastModified", text("D:20260102030405Z"));
        }
        let page_id = doc.add_object(page);
        doc.objects.insert(
            pages_id,
            Object::Dictionary(
                dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 },
            ),
        );
        let mut catalog = dictionary! { "Type" => "Catalog", "Pages" => pages_id };
        if let Some(body) = o.catalog_xmp {
            catalog.set("Metadata", doc.add_object(xmp(body)));
        }
        for (k, v) in o.extra_catalog {
            catalog.set(k, v);
        }
        let catalog_id = doc.add_object(catalog);
        doc.trailer.set("Root", catalog_id);
        if o.info {
            let info = doc.add_object(dictionary! {
                "Title" => text("Draft by Fixture Author"), "Author" => text("Fixture Author"),
                "Creator" => text("Fixture Phone"), "Producer" => text("Fixture Co"),
                "CreationDate" => text("D:20260102030405Z"),
            });
            doc.trailer.set("Info", info);
        }
        for (k, v) in o.trailer {
            doc.trailer.set(k, v);
        }
        let mut out = Vec::new();
        if o.modern {
            doc.save_modern(&mut out).unwrap();
        } else {
            doc.save_to(&mut out).unwrap();
        }
        out
    }

    /// Append an incremental update that gives the Info dictionary a new title.
    fn with_update(pdf: &[u8]) -> Vec<u8> {
        let doc = Document::load_mem(pdf).unwrap();
        let info = doc.trailer.get(b"Info").unwrap().as_reference().unwrap();
        saved_again(pdf, info.0, "<< /Title (Final) >>")
    }

    /// Append an incremental update with a new version of an object.
    fn saved_again(pdf: &[u8], id: u32, object: &str) -> Vec<u8> {
        let doc = Document::load_mem(pdf).unwrap();
        let info = doc.trailer.get(b"Info").unwrap().as_reference().unwrap();
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let s = String::from_utf8_lossy(pdf);
        let prev: usize = s[s.rfind("startxref").unwrap() + 9..]
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap();
        let mut out = pdf.to_vec();
        let at = out.len();
        out.extend_from_slice(format!("{id} 0 obj\n{object}\nendobj\n").as_bytes());
        let xref = out.len();
        out.extend_from_slice(
            format!(
                "xref\n0 1\n0000000000 65535 f \n{id} 1\n{at:010} 00000 n \ntrailer\n<< /Size {} /Root {} 0 R /Info {} 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n",
                doc.max_id + 1, root.0, info.0
            )
            .as_bytes(),
        );
        out
    }

    fn saved(doc: &mut Document) -> Vec<u8> {
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn scrub(src: &[u8]) -> Vec<u8> {
        let p = plan_file(src);
        assert_eq!(p.outcome, Outcome::Scrubbed);
        materialize(src, &p.edits)
    }

    fn all_stream_bytes(doc: &Document) -> Vec<u8> {
        let mut all = Vec::new();
        for obj in doc.objects.values() {
            if let Ok(s) = obj.as_stream() {
                all.extend(
                    s.decompressed_content()
                        .unwrap_or_else(|_| s.content.clone()),
                );
            }
        }
        all
    }

    #[test]
    fn info_and_xmp_removed() {
        let src = build(opts());
        let out = scrub(&src);
        let doc = Document::load_mem(&out).unwrap();
        assert!(!doc.trailer.has(b"Info"));
        assert!(!doc.catalog().unwrap().has(b"Metadata"));
        for obj in doc.objects.values() {
            let dict = match obj {
                Object::Dictionary(d) => d,
                Object::Stream(s) => &s.dict,
                _ => continue,
            };
            for key in [&b"Metadata"[..], b"PieceInfo", b"LastModified"] {
                assert!(!dict.has(key), "{}", String::from_utf8_lossy(key));
            }
        }
        let src_id = Document::load_mem(&src)
            .unwrap()
            .trailer
            .get(b"ID")
            .ok()
            .cloned();
        let out_id = doc.trailer.get(b"ID").unwrap().clone();
        assert_ne!(Some(out_id), src_id);
        assert_erased(&out);
        assert_erased(&all_stream_bytes(&doc));
    }

    /// LaTeX keeps the document information of a figure's own PDF, and its file name.
    #[test]
    fn what_latex_keeps_about_a_figure_removed() {
        let mut doc = Document::load_mem(&build(Options {
            info: false,
            catalog_xmp: None,
            page_metadata: false,
            image: false,
            ..opts()
        }))
        .unwrap();
        let info = doc.add_object(dictionary! { "Author" => text("Fixture Author") });
        let figure = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 10.into(), 10.into()],
                "PTEX.FileName" => text("./Fixture Co/figure.pdf"),
                "PTEX.PageNumber" => 1, "PTEX.InfoDict" => info,
            },
            b"0 0 10 10 re f".to_vec(),
        ));
        let page = doc.get_pages()[&1];
        let page = doc.get_object_mut(page).unwrap().as_dict_mut().unwrap();
        page.set(
            "Resources",
            dictionary! { "XObject" => dictionary! { "Fm1" => figure } },
        );
        let src = saved(&mut doc);
        let out = scrub(&src);
        assert!(verify(&src, &out));
        assert_erased(&out);
        assert!(out.windows(14).any(|w| w == b"0 0 10 10 re f"));
    }

    #[test]
    fn earlier_revision_gone() {
        let out = scrub(&with_update(&build(opts())));
        assert_erased(&out);
        assert!(!out.windows(5).any(|w| w == b"Draft"));
    }

    #[test]
    fn embedded_jpeg_scrubbed() {
        let out = scrub(&build(opts()));
        let doc = Document::load_mem(&out).unwrap();
        let clean = jpeg::scrub_embedded(&fixture("photo-gps.jpg")).unwrap();
        let image = doc
            .objects
            .values()
            .filter_map(|o| o.as_stream().ok())
            .find(|s| {
                s.dict.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Image".as_slice())
            })
            .unwrap();
        assert_eq!(image.content, clean);
        assert_eq!(
            image.dict.get(b"Length").unwrap().as_i64().unwrap(),
            clean.len() as i64
        );
    }

    #[test]
    fn pages_unchanged() {
        let src = build(opts());
        let out = scrub(&src);
        let (a, b) = (
            Document::load_mem(&src).unwrap(),
            Document::load_mem(&out).unwrap(),
        );
        assert_eq!(a.get_pages().len(), b.get_pages().len());
        for ((_, pa), (_, pb)) in a.get_pages().iter().zip(b.get_pages().iter()) {
            assert_eq!(a.get_page_content(*pa), b.get_page_content(*pb));
        }
    }

    #[test]
    fn object_streams_kept_compact() {
        let src = build(Options {
            modern: true,
            ..opts()
        });
        let out = scrub(&src);
        assert!(
            out.len() * 10 <= src.len() * 11,
            "{} -> {}",
            src.len(),
            out.len()
        );
    }

    #[test]
    fn pdfa_identification_kept() {
        let src = build(Options {
            catalog_xmp: Some("xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\" pdfaid:part=\"2\" pdfaid:conformance=\"B\" xmlns:pdfuaid=\"http://www.aiim.org/pdfua/ns/id/\" pdfuaid:part=\"1\" dc:creator=\"Fixture Author\" xmp:CreatorTool=\"Fixture Phone\""),
            ..opts()
        });
        let out = scrub(&src);
        let doc = Document::load_mem(&out).unwrap();
        let meta = doc
            .catalog()
            .unwrap()
            .get(b"Metadata")
            .unwrap()
            .as_reference()
            .unwrap();
        let stream = doc.get_object(meta).unwrap().as_stream().unwrap();
        assert!(!stream.dict.has(b"Filter"));
        let xml = String::from_utf8(stream.content.clone()).unwrap();
        assert!(
            xml.starts_with("<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>"),
            "{xml}"
        );
        assert!(
            xml.contains("pdfaid:part=\"2\"") && xml.contains("pdfaid:conformance=\"B\""),
            "{xml}"
        );
        assert!(xml.contains("pdfuaid:part=\"1\""), "{xml}");
        assert!(
            !xml.contains("creator") && !xml.contains("CreatorTool"),
            "{xml}"
        );
        assert_erased(&out);
        assert_eq!(plan_file(&out).outcome, Outcome::Clean);
    }

    #[test]
    fn pdfa1_is_written_without_object_streams() {
        let src = build(Options {
            catalog_xmp: Some(
                "pdfaid:part=\"1\" pdfaid:conformance=\"B\" dc:creator=\"Fixture Author\"",
            ),
            modern: true,
            ..opts()
        });
        let out = scrub(&src);
        assert!(
            out.windows(6).any(|w| w == b"\nxref\n"),
            "a cross-reference table"
        );
        assert!(!out.windows(5).any(|w| w == b"/XRef"));
        assert!(!out.windows(6).any(|w| w == b"ObjStm"));
    }

    #[test]
    fn clean_pdf_is_clean() {
        let src = build(Options {
            info: false,
            catalog_xmp: None,
            page_metadata: false,
            image: false,
            ..opts()
        });
        assert_eq!(plan_file(&src).outcome, Outcome::Clean);
    }

    #[test]
    fn signed_pdf_is_kept() {
        let sig = dictionary! {
            "Type" => "Sig", "Filter" => "Adobe.PPKLite",
            "ByteRange" => vec![0.into(), 10.into(), 20.into(), 30.into()],
            "Contents" => Object::String(vec![0; 8], StringFormat::Hexadecimal),
        };
        let src = build(Options {
            extra_catalog: vec![(
                "AcroForm",
                Object::Dictionary(
                    dictionary! { "SigFlags" => 3, "Fields" => vec![Object::Dictionary(dictionary! { "FT" => "Sig", "V" => sig })] },
                ),
            )],
            ..opts()
        });
        let p = plan_file(&src);
        assert_eq!(p.outcome, Outcome::Kept(KeptReason::Signed));
        assert!(p.edits.is_empty());
    }

    #[test]
    fn encrypted_pdf_is_kept() {
        let src = build(Options {
            trailer: vec![(
                "Encrypt",
                Object::Dictionary(dictionary! {
                    "Filter" => "Standard", "V" => 1, "R" => 2, "P" => -44,
                    "O" => Object::String(vec![1; 32], StringFormat::Hexadecimal),
                    "U" => Object::String(vec![2; 32], StringFormat::Hexadecimal),
                }),
            )],
            ..opts()
        });
        let p = plan_file(&src);
        assert_eq!(p.outcome, Outcome::Kept(KeptReason::Encrypted));
        assert!(p.edits.is_empty());
    }

    #[test]
    fn unparseable_pdf_is_unreadable() {
        assert_eq!(
            plan_file(b"%PDF-1.7\n\x00\x01garbage").outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn deeply_nested_pdf_does_not_overflow() {
        let nested = format!("%PDF-1.7\n1 0 obj\n<< /Type /Catalog /X {}{} >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "[".repeat(10_380), "]".repeat(10_380));
        let p = plan_file(nested.as_bytes());
        assert_ne!(p.outcome, Outcome::Scrubbed);
    }

    #[test]
    fn macos_pdf_fixture_is_erased() {
        let out = scrub(&fixture("scan.pdf"));
        for needle in [
            &b"Quartz"[..],
            b"macOS Version",
            b"CreationDate",
            b"ModDate",
        ] {
            assert!(
                !out.windows(needle.len()).any(|w| w == needle),
                "{}",
                String::from_utf8_lossy(needle)
            );
        }
        assert_eq!(plan_file(&out).outcome, Outcome::Clean);
    }

    #[test]
    fn too_many_objects_are_kept_as_they_are() {
        let mut doc = Document::load_mem(&build(opts())).unwrap();
        let filler: Vec<Object> = (0..super::MAX_OBJECTS)
            .map(|i| doc.add_object(Object::Integer(i as i64)).into())
            .collect();
        let catalog = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        if let Ok(Object::Dictionary(c)) = doc.get_object_mut(catalog) {
            c.set("Filler", filler);
        }
        let mut src = Vec::new();
        doc.save_to(&mut src).unwrap();
        assert_eq!(
            plan_file(&src).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn pdf_no_panic_sweep() {
        sweep(&build(opts()));
        sweep(&with_update(&build(opts())));
    }

    /// `well_formed` with an object's offset off by some bytes, as viewers often repair.
    fn with_shifted_object(object: &str, by: isize) -> Vec<u8> {
        let mut pdf = well_formed();
        let at = super::find(&pdf, format!("{object} 0 obj").as_bytes()).unwrap();
        let line = super::find(&pdf, format!("{at:010} 00000 n").as_bytes()).unwrap();
        pdf[line..line + 10].copy_from_slice(format!("{:010}", at as isize + by).as_bytes());
        pdf
    }

    #[test]
    fn objects_the_parser_skips_are_refused() {
        // The page content, and the image.
        for object in ["4", "5"] {
            assert_eq!(
                plan_file(&with_shifted_object(object, 3)).outcome,
                Outcome::Kept(KeptReason::Unreadable),
                "object {object}"
            );
        }
    }

    #[test]
    fn a_table_that_points_at_the_line_break_before_an_object_is_fine() {
        for object in ["4", "5"] {
            let out = scrub(&with_shifted_object(object, -1));
            assert_eq!(page_content(&out), CONTENT);
            assert!(super::find(&out, b"\xFF\xD8\xFF").is_some());
        }
    }

    #[test]
    fn a_table_the_parser_had_to_look_for_is_refused() {
        let mut src = saved_again(&well_formed(), 6, "<< /Title (Final) >>");
        assert_eq!(plan_file(&src).outcome, Outcome::Scrubbed);
        let prev = super::find(&src, b"/Prev ").unwrap() + 6;
        let digits = src[prev..].iter().take_while(|b| b.is_ascii_digit());
        let last = prev + digits.count() - 1;
        src[last] = if src[last] == b'9' {
            b'8'
        } else {
            src[last] + 1
        };
        assert_eq!(
            plan_file(&src).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    /// A one-page PDF written out by hand, its page content (object 4) and image (object 5) as given.
    /// Object 7 is the length of `CONTENT`.
    fn by_hand(content: &[u8], image: &[u8]) -> Vec<u8> {
        let length = CONTENT.len().to_string();
        let objects: [&[u8]; 7] = [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>",
            content,
            image,
            b"<< /Author (Fixture Author) >>",
            length.as_bytes(),
        ];
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut table = String::from("xref\n0 8\n0000000000 65535 f \n");
        for (i, object) in objects.iter().enumerate() {
            table.push_str(&format!("{:010} 00000 n \n", pdf.len()));
            pdf.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            pdf.extend_from_slice(object);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let xref = pdf.len();
        pdf.extend_from_slice(
            format!(
                "{table}trailer\n<< /Size 8 /Root 1 0 R /Info 6 0 R >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        pdf
    }

    fn raw_stream(dict: &str, keyword: &str, data: &[u8]) -> Vec<u8> {
        [
            format!("<< {dict} >>\n{keyword}").as_bytes(),
            data,
            b"\nendstream",
        ]
        .concat()
    }

    fn raw_content(length: &str) -> Vec<u8> {
        raw_stream(length, "stream\n", CONTENT)
    }

    fn raw_image(length: &str) -> Vec<u8> {
        raw_stream(
            &format!("/Subtype /Image /Filter /DCTDecode {length}"),
            "stream\n",
            &fixture("photo-gps.jpg"),
        )
    }

    /// The page content of a one-page PDF.
    fn page_content(pdf: &[u8]) -> Vec<u8> {
        let doc = Document::load_mem(pdf).unwrap();
        let page = *doc.get_pages().values().next().unwrap();
        doc.get_page_content(page).trim_ascii().to_vec()
    }

    #[test]
    fn a_stream_the_parser_loses_data_from_is_refused() {
        let image = format!("/Length {}", fixture("photo-gps.jpg").len());
        let content = format!("/Length {}", CONTENT.len());
        let joined = raw_stream(&image, "stream", &fixture("photo-gps.jpg"));
        let mut lost = vec![
            (
                "no line break after the keyword",
                by_hand(&raw_stream(&content, "stream", CONTENT), &raw_image(&image)),
            ),
            (
                "the same in the image",
                by_hand(&raw_content(&content), &joined),
            ),
        ];
        for length in [
            "",
            "/Length 99 0 R",
            "/Length 2 0 R",
            "/Length (9)",
            "/Length 9.0",
        ] {
            lost.push((length, by_hand(&raw_content(length), &raw_image(&image))));
            lost.push((length, by_hand(&raw_content(&content), &raw_image(length))));
        }
        let kept = Outcome::Kept(KeptReason::Unreadable);
        assert_eq!(
            lost.iter()
                .map(|(what, src)| (*what, plan_file(src).outcome))
                .collect::<Vec<_>>(),
            lost.iter()
                .map(|(what, _)| (*what, kept))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_stream_with_an_odd_length_keeps_its_data() {
        let n = CONTENT.len();
        let image = raw_image(&format!("/Length {}", fixture("photo-gps.jpg").len()));
        for length in [
            format!("/Length {n}"),
            format!("/Length {n}.0"),
            format!("/Length {}", n + 5),
            format!("/Length {}", n - 5),
            "/Length 7 0 R".to_owned(),
        ] {
            let out = scrub(&by_hand(&raw_content(&length), &image));
            assert_eq!(page_content(&out), CONTENT, "{length}");
            assert_erased(&out);
        }
    }

    #[test]
    fn a_stream_that_is_empty_loses_nothing() {
        let image = raw_image(&format!("/Length {}", fixture("photo-gps.jpg").len()));
        for length in ["/Length 0", "", "/Length 99 0 R"] {
            let out = scrub(&by_hand(&raw_stream(length, "stream\n", b""), &image));
            assert_eq!(page_content(&out), b"", "{length:?}");
            assert_erased(&out);
        }
    }

    /// `well_formed` with an object listed only in a cross-reference stream beside the table, which
    /// is how some programs hide what older readers can't use. The table has it as deleted.
    fn hybrid(object: &str, widths: &str) -> Vec<u8> {
        let mut pdf = with_table_line(&well_formed(), object, "65535 f");
        let hidden = super::find(&pdf, format!("{object} 0 obj").as_bytes()).unwrap();
        let table = super::find(&pdf, b"\nxref\n").unwrap() + 1;
        let at = pdf.len();
        pdf.extend_from_slice(
            format!("8 0 obj\n<< /Type /XRef /Size 9 {widths} [1 4 2] /Index [{object} 1] /Root 1 0 R /Length 7 >>\nstream\n").as_bytes(),
        );
        pdf.push(1);
        pdf.extend_from_slice(&(hidden as u32).to_be_bytes());
        pdf.extend_from_slice(b"\0\0\nendstream\nendobj\n");
        let xref = pdf.len();
        pdf.extend_from_slice(
            format!("xref\n8 1\n{at:010} 00000 n \ntrailer\n<< /Size 9 /Root 1 0 R /Info 6 0 R /Prev {table} /XRefStm {at} >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        pdf
    }

    #[test]
    fn objects_only_a_cross_reference_stream_lists_are_kept_or_refused() {
        // The page content, and the image.
        for object in ["4", "5"] {
            let out = scrub(&hybrid(object, "/W"));
            assert_eq!(page_content(&out), CONTENT);
            assert!(super::find(&out, b"\xFF\xD8\xFF").is_some());
            assert_erased(&out);
            assert_eq!(
                plan_file(&hybrid(object, "/V")).outcome,
                Outcome::Kept(KeptReason::Unreadable),
                "object {object}"
            );
        }
    }

    /// `by_hand` with a page content and an image nothing is wrong with.
    fn well_formed() -> Vec<u8> {
        by_hand(
            &raw_content(&format!("/Length {}", CONTENT.len())),
            &raw_image(&format!("/Length {}", fixture("photo-gps.jpg").len())),
        )
    }

    /// The table's line for an object, from the generation on, written as `line`.
    fn with_table_line(pdf: &[u8], object: &str, line: &str) -> Vec<u8> {
        let at = super::find(pdf, format!("{object} 0 obj").as_bytes()).unwrap();
        let at = super::find(pdf, format!("{at:010} 00000 n").as_bytes()).unwrap() + 11;
        let mut pdf = pdf.to_vec();
        pdf[at..at + line.len()].copy_from_slice(line.as_bytes());
        pdf
    }

    #[test]
    fn an_object_the_file_has_but_the_parser_passes_over_is_refused() {
        let src = well_formed();
        assert_eq!(plan_file(&src).outcome, Outcome::Scrubbed);
        for (object, line) in [
            ("4", "80000 n"),
            ("5", "80000 n"),
            // The page, and its content, as deleted objects.
            ("3", "00000 f"),
            ("4", "00000 f"),
            // The image, by a line that still points at it.
            ("5", "00000 f"),
        ] {
            let damaged = with_table_line(&src, object, line);
            // The table counts from the header, whatever comes before it.
            for file in [&damaged[..], &[b"\n", &damaged[..]].concat()] {
                assert_eq!(
                    plan_file(file).outcome,
                    Outcome::Kept(KeptReason::Unreadable),
                    "object {object}: {line}"
                );
            }
        }
        let mut other_generation = src.clone();
        let at = super::find(&src, b"/Im1 5 0 R").unwrap() + 7;
        other_generation[at] = b'1';
        assert_eq!(
            plan_file(&other_generation).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn a_deleted_object_something_still_refers_to_goes() {
        let src = with_table_line(&well_formed(), "5", "00001 f");
        let out = scrub(&src);
        assert_eq!(page_content(&out), CONTENT);
        assert!(super::find(&src, b"\xFF\xD8\xFF").is_some());
        assert!(super::find(&out, b"\xFF\xD8\xFF").is_none());
    }

    #[test]
    fn a_later_save_the_parser_cannot_follow_is_refused() {
        let first = well_formed();
        let changed = [CONTENT, b" 0 0 9 9 re f"].concat();
        let mut saved = first.clone();
        saved.extend_from_slice(b"4 0 obj\n");
        saved.extend(raw_stream(
            &format!("/Length {}", changed.len()),
            "stream\n",
            &changed,
        ));
        saved.extend_from_slice(b"\nendobj\n");
        let cut_short = saved.clone();
        let table = super::find(&first, b"\nxref\n").unwrap() + 1;
        let xref = saved.len();
        saved.extend_from_slice(
            format!("xref\n4 1\n{:010} 00000 n \ntrailer\n<< /Size 8 /Root 1 0 R /Info 6 0 R /Prev {table} >>\nstartxref\n{xref}\n", first.len()).as_bytes(),
        );
        let end_marker_damaged = [&saved[..], b"%%EO\n"].concat();
        saved.extend_from_slice(b"%%EOF\n");
        assert_eq!(page_content(&scrub(&saved)), changed);
        for (what, src) in [
            ("cut short", cut_short),
            ("end marker damaged", end_marker_damaged),
        ] {
            assert_eq!(
                plan_file(&src).outcome,
                Outcome::Kept(KeptReason::Unreadable),
                "{what}"
            );
        }
    }

    #[test]
    fn a_newer_version_the_table_fails_to_list_is_refused() {
        let newer = "<< /Length 5 >>\nstream\n0 0 m\nendstream";
        let mut src = saved_again(&well_formed(), 4, newer);
        assert_eq!(page_content(&scrub(&src)), b"0 0 m");
        // The parser passes over a line with a generation this high.
        let line = src.windows(9).rposition(|w| w == b" 00000 n ").unwrap();
        src[line + 1] = b'8';
        assert_eq!(
            plan_file(&src).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn an_older_copy_never_stands_in_for_an_object_that_cannot_be_read() {
        let src = build(Options {
            modern: true,
            ..opts()
        });
        let doc = Document::load_mem(&src).unwrap();
        let page = doc.get_pages()[&1];
        let content = doc.get_page_contents(page)[0].0;
        let parent = doc.get_dictionary(page).unwrap().get(b"Parent").unwrap();
        let parent = parent.as_reference().unwrap().0;
        let saved = |rotate: &str| {
            let page_object =
                format!("<< /Type /Page /Parent {parent} 0 R /Contents {content} 0 R /MediaBox [0 0 9 9] {rotate} 90 >>");
            saved_again(&src, page.0, &page_object)
        };
        let out = Document::load_mem(&scrub(&saved("/Rotate"))).unwrap();
        assert!(out
            .get_dictionary(out.get_pages()[&1])
            .unwrap()
            .has(b"Rotate"));
        assert_eq!(
            plan_file(&saved("+Rotate")).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn more_than_the_version_on_the_first_line_is_fine() {
        let mut src = build(Options {
            modern: true,
            ..opts()
        });
        assert_eq!(&src[..9], b"%PDF-1.7\n");
        src[8] = b' ';
        assert_erased(&scrub(&src));
    }

    /// `well_formed` with an object stream the table doesn't list, which holds object 9.
    fn with_unlisted_object_stream(content_dict: &str) -> Vec<u8> {
        let content = raw_content(&format!("/Length {} {content_dict}", CONTENT.len()));
        let image = raw_image(&format!("/Length {}", fixture("photo-gps.jpg").len()));
        let mut pdf = by_hand(&content, &image);
        let table = super::find(&pdf, b"\nxref\n").unwrap() + 1;
        let packed: &[u8] =
            b"8 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length 8 >>\nstream\n9 0 (hi)\nendstream\nendobj\n";
        let end = super::find(&pdf, b"startxref").unwrap();
        pdf.truncate(end);
        pdf.extend_from_slice(format!("startxref\n{}\n%%EOF\n", table + packed.len()).as_bytes());
        pdf.splice(table..table, packed.iter().copied());
        pdf
    }

    #[test]
    fn an_object_in_an_object_stream_the_table_leaves_out_is_missed() {
        assert_eq!(
            plan_file(&with_unlisted_object_stream("/Name 9 0 R")).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
        assert_erased(&scrub(&with_unlisted_object_stream("")));
    }

    #[test]
    fn a_list_of_objects_that_unpacks_to_something_else_is_refused() {
        let mut src = build(Options {
            modern: true,
            ..opts()
        });
        let at = super::find(&src, b"/Type/ObjStm").unwrap();
        let end = at + super::find(&src[at..], b"endstream").unwrap();
        let checksum = src[..end].trim_ascii_end().len() - 1;
        src[checksum] ^= 1;
        assert_eq!(
            plan_file(&src).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
    }

    #[test]
    fn a_list_of_objects_without_a_checksum_is_fine() {
        let mut packed = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        std::io::Write::write_all(&mut packed, CONTENT).unwrap();
        let packed = packed.finish().unwrap();
        let listed = |data: &[u8]| {
            let mut doc = Document::with_version("1.7");
            doc.add_object(Stream::new(
                dictionary! { "Type" => "XRef", "Filter" => "FlateDecode" },
                data.to_vec(),
            ));
            doc
        };
        assert!(!has_damaged_list(&listed(&packed)));
        assert!(!has_damaged_list(&listed(&packed[..packed.len() - 4])));
        let mut damaged = packed.clone();
        *damaged.last_mut().unwrap() ^= 1;
        assert!(has_damaged_list(&listed(&damaged)));
    }

    #[test]
    fn what_a_longer_file_left_behind_the_end_goes() {
        let src = [
            &well_formed()[..],
            b"0 obj\n<< /Author (Fixture Author) >>\nendobj\n4 0 obj\n<< >>\nendobj\n",
        ]
        .concat();
        let out = scrub(&src);
        assert_eq!(page_content(&out), CONTENT);
        assert_erased(&out);
    }

    #[test]
    fn a_pdf_without_a_page_or_content_it_names_is_refused() {
        for (was, is) in [
            ("/Root 1", "/Root 7"),
            ("/Count 1", "/Count 3"),
            ("/Count 1", "/Kount 1"),
            ("/Contents 4 0 R", "/Contents 4    "),
            ("/Contents 4 0 R", "/Contents [4  ]"),
        ] {
            let mut src = well_formed();
            let at = super::find(&src, was.as_bytes()).unwrap();
            src[at..at + was.len()].copy_from_slice(is.as_bytes());
            assert_eq!(
                plan_file(&src).outcome,
                Outcome::Kept(KeptReason::Unreadable),
                "{is}"
            );
        }
    }

    #[test]
    fn something_else_listed_in_place_of_a_page_is_refused() {
        let doc = Document::load_mem(&build(opts())).unwrap();
        let page = doc.get_pages()[&1];
        let info = doc.trailer.get(b"Info").unwrap().as_reference().unwrap();
        let root = doc.get_dictionary(page).unwrap().get(b"Parent").unwrap();
        let root = root.as_reference().unwrap();
        for other in [page, info] {
            let mut doc = doc.clone();
            let root = doc.get_object_mut(root).unwrap().as_dict_mut().unwrap();
            root.set("Kids", vec![page.into(), other.into()]);
            root.set("Count", 2);
            let mut src = Vec::new();
            doc.save_to(&mut src).unwrap();
            assert_eq!(
                plan_file(&src).outcome,
                Outcome::Kept(KeptReason::Unreadable),
                "{other:?}"
            );
        }
    }

    #[test]
    fn a_reference_to_an_object_the_file_never_had_is_no_loss() {
        let src = build(Options {
            extra_catalog: vec![("Outlines", Object::Reference((999, 0)))],
            ..opts()
        });
        assert_erased(&scrub(&src));
    }

    /// Pages that share one list of content, which names a stream of `size` bytes over and over.
    fn sharing_a_list(pages: usize, named: usize, size: usize) -> Document {
        let mut doc = Document::load_mem(&build(Options {
            page_metadata: false,
            image: false,
            ..opts()
        }))
        .unwrap();
        let mut page = doc.get_dictionary(doc.get_pages()[&1]).unwrap().clone();
        let content = page.get(b"Contents").unwrap().as_reference().unwrap();
        let root = page.get(b"Parent").unwrap().as_reference().unwrap();
        let stream = doc.get_object_mut(content).unwrap().as_stream_mut();
        stream.unwrap().set_content(vec![b' '; size]);
        page.set(
            "Contents",
            doc.add_object(vec![Object::Reference(content); named]),
        );
        let kids: Vec<Object> = (0..pages)
            .map(|_| doc.add_object(page.clone()).into())
            .collect();
        let root = doc.get_object_mut(root).unwrap().as_dict_mut().unwrap();
        root.set("Count", i64::try_from(pages).unwrap());
        root.set("Kids", kids);
        doc
    }

    #[test]
    fn content_named_many_times_costs_linear_time() {
        for mut doc in [
            sharing_a_list(4_000, 200_000, 10),
            sharing_a_list(1, 200_000, 1 << 20),
        ] {
            let src = saved(&mut doc);
            let started = std::time::Instant::now();
            assert!(verify(&src, &scrub(&src)));
            assert!(started.elapsed() < std::time::Duration::from_secs(5));
        }
    }

    #[test]
    fn a_copy_with_other_content_on_a_page_fails_verification() {
        let src = saved(&mut sharing_a_list(3, 2, 10));
        let out = Document::load_mem(&scrub(&src)).unwrap();
        for page in out.get_pages().values() {
            let list = out.get_dictionary(*page).unwrap().get(b"Contents").unwrap();
            let list = out.dereference(list).unwrap().1.as_array().unwrap();
            for other in [&list[..1], &[&list[..], &list[..1]].concat()] {
                let mut doc = out.clone();
                let other = doc.add_object(other.to_vec());
                let page = doc.get_object_mut(*page).unwrap().as_dict_mut().unwrap();
                page.set("Contents", other);
                assert!(!verify(&src, &saved(&mut doc)));
            }
        }
    }

    #[test]
    fn a_copy_that_changes_or_lacks_a_stream_fails_verification() {
        let src = build(opts());
        let out = scrub(&src);
        assert!(verify(&src, &out));
        let mut doc = Document::load_mem(&out).unwrap();
        let image = *doc
            .objects
            .iter()
            .find(|(_, o)| o.as_stream().is_ok_and(|s| is_dct_only(&s.dict)))
            .unwrap()
            .0;
        assert!(verify(&src, &saved(&mut doc)));
        doc.get_object_mut(image)
            .unwrap()
            .as_stream_mut()
            .unwrap()
            .set_content(Vec::new());
        assert!(!verify(&src, &saved(&mut doc)));
        doc.objects.remove(&image);
        assert!(!verify(&src, &saved(&mut doc)));
    }

    #[test]
    fn earlier_revision_with_metadata_is_found_when_the_latest_has_none() {
        let pdf = build(Options {
            page_metadata: false,
            image: false,
            ..opts()
        });
        let doc = Document::load_mem(&pdf).unwrap();
        let info = doc.trailer.get(b"Info").unwrap().as_reference().unwrap();
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let s = String::from_utf8_lossy(&pdf);
        let prev: usize = s[s.rfind("startxref").unwrap() + 9..]
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap();
        let mut src = pdf.clone();
        // The update empties Info and drops every metadata stream reference from the catalog.
        let at_info = src.len();
        src.extend_from_slice(format!("{} 0 obj\n<< >>\nendobj\n", info.0).as_bytes());
        let at_root = src.len();
        let pages = doc
            .catalog()
            .unwrap()
            .get(b"Pages")
            .unwrap()
            .as_reference()
            .unwrap();
        src.extend_from_slice(
            format!(
                "{} 0 obj\n<< /Type /Catalog /Pages {} 0 R >>\nendobj\n",
                root.0, pages.0
            )
            .as_bytes(),
        );
        let xref = src.len();
        src.extend_from_slice(format!(
            "xref\n0 1\n0000000000 65535 f \n{} 1\n{at_info:010} 00000 n \n{} 1\n{at_root:010} 00000 n \ntrailer\n<< /Size {} /Root {} 0 R /Info {} 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n",
            info.0, root.0, doc.max_id + 1, root.0, info.0
        ).as_bytes());
        let p = plan_file(&src);
        assert_eq!(p.outcome, Outcome::Scrubbed);
        assert_erased(&materialize(&src, &p.edits));
    }

    #[test]
    fn a_pdf_inside_an_image_is_not_scrubbed_as_a_pdf() {
        let inner = build(opts());
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let image = doc.add_object(Stream::new(
            dictionary! { "Subtype" => "Image", "Filter" => "DCTDecode" },
            inner.clone(),
        ));
        let content = doc.add_object(Stream::new(dictionary! {}, CONTENT.to_vec()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content,
            "Resources" => dictionary! { "XObject" => dictionary! { "Im1" => image } },
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(
                dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 },
            ),
        );
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        let info = doc.add_object(dictionary! { "Author" => text("Fixture Author") });
        doc.trailer.set("Info", info);
        let mut src = Vec::new();
        doc.save_to(&mut src).unwrap();
        let out = scrub(&src);
        let back = Document::load_mem(&out).unwrap();
        let kept = back
            .objects
            .values()
            .filter_map(|o| o.as_stream().ok())
            .find(|s| is_dct_only(&s.dict))
            .unwrap();
        assert_eq!(kept.content, inner);
    }

    #[test]
    fn unreachable_objects_are_pruned_and_reachable_ones_kept() {
        let mut doc = Document::load_mem(&build(opts())).unwrap();
        let orphan = doc.add_object(dictionary! { "Orphan" => text("Fixture Phone") });
        prune_unreachable(&mut doc);
        assert!(!doc.objects.contains_key(&orphan));
        assert!(doc.catalog().is_ok());
        let page = *doc.get_pages().values().next().unwrap();
        assert!(doc.get_page_content(page).starts_with(CONTENT));
        // Everything left is reachable from the trailer: the loaded cross-reference stream isn't.
        assert!(doc
            .objects
            .values()
            .all(|o| o.as_stream().map_or(true, |s| !s.dict.has(b"ByteRange"))));
        assert!(!doc.objects.values().any(|o| {
            o.as_stream()
                .ok()
                .and_then(|s| s.dict.get(b"Type").ok())
                .and_then(|t| t.as_name().ok())
                == Some(b"XRef".as_slice())
        }));
    }
}
