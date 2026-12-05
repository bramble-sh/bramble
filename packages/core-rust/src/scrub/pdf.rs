//! PDF: rewritten without its document information, XMP, editing-application data and earlier
//! revisions, with the images inside scrubbed. Signed and encrypted files are never touched.

use std::collections::{HashMap, HashSet};

use lopdf::xref::{XrefEntry, XrefType};
use lopdf::{
    dictionary, Dictionary, Document, Object, ObjectId, SaveOptions, Stream, StringFormat,
};

use super::{jpeg, Edit, KeptReason, Planned};

/// Keys that describe the file rather than the page: XMP, and what an editing application left.
const METADATA_KEYS: [&[u8]; 3] = [b"Metadata", b"PieceInfo", b"LastModified"];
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

fn is_dct_only(dict: &Dictionary) -> bool {
    match dict.get(b"Filter") {
        Ok(Object::Name(n)) => n == b"DCTDecode",
        Ok(Object::Array(a)) => a.len() == 1 && is_name(a.first(), b"DCTDecode"),
        _ => false,
    }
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
    // The parser skips an object it can't read and carries on; a rewrite would then drop it. A
    // cross-reference table it had to repair is a guess (objects can be missing or come from an
    // older revision), and a rewrite would keep the guess.
    if doc.xref_recovery.is_some()
        || doc.objects.len() > MAX_OBJECTS
        || !every_listed_object_loaded(&doc)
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
        if d.has(b"PieceInfo")
            || d.has(b"LastModified")
            || (d.has(b"Metadata") && !kept_metadata_ok(*id, d))
        {
            found = true;
        }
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
    let digits: Vec<u8> = src
        .get(at + 9..)
        .unwrap_or_default()
        .iter()
        .copied()
        .skip_while(u8::is_ascii_whitespace)
        .take_while(u8::is_ascii_digit)
        .take(20)
        .collect();
    let offset = std::str::from_utf8(&digits)
        .ok()
        .and_then(|d| d.parse::<usize>().ok());
    offset
        .and_then(|o| src.get(o..at))
        .is_some_and(|section| find(section, b"/Prev").is_some())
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

/// Drop every object nothing reachable from the trailer refers to. A set, where the library's own
/// prune scans a list per object, which a document of many small objects turns quadratic.
pub(crate) fn prune_unreachable(doc: &mut Document) {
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
    doc.objects.retain(|id, _| reached.contains(id));
}

/// Same pages, and each page's content streams byte for byte.
pub(crate) fn verify(src: &[u8], out: &[u8]) -> bool {
    let (Ok(a), Ok(b)) = (Document::load_mem(src), Document::load_mem(out)) else {
        return false;
    };
    let (pa, pb) = (a.get_pages(), b.get_pages());
    pa.len() == pb.len()
        && pa.values().zip(pb.values()).all(|(x, y)| {
            let raw = |doc: &Document, page: ObjectId| -> Vec<Vec<u8>> {
                doc.get_page_contents(page)
                    .into_iter()
                    .filter_map(|id| {
                        doc.get_object(id)
                            .ok()?
                            .as_stream()
                            .ok()
                            .map(|s| s.content.clone())
                    })
                    .collect()
            };
            raw(&a, *x) == raw(&b, *y)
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
    use super::{is_dct_only, prune_unreachable};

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
        out.extend_from_slice(
            format!("{} 0 obj\n<< /Title (Final) >>\nendobj\n", info.0).as_bytes(),
        );
        let xref = out.len();
        out.extend_from_slice(
            format!(
                "xref\n0 1\n0000000000 65535 f \n{} 1\n{at:010} 00000 n \ntrailer\n<< /Size {} /Root {} 0 R /Info {} 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n",
                info.0, doc.max_id + 1, root.0, info.0
            )
            .as_bytes(),
        );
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

    /// A classic-xref PDF with object `id`'s offset off by three bytes, as viewers often repair.
    fn with_shifted_object(id: u32) -> Vec<u8> {
        let mut doc = Document::load_mem(&build(Options {
            image: false,
            ..opts()
        }))
        .unwrap();
        doc.reference_table.cross_reference_type = lopdf::xref::XrefType::CrossReferenceTable;
        doc.prune_objects();
        let mut pdf = Vec::new();
        doc.save_to(&mut pdf).unwrap();
        let text = String::from_utf8_lossy(&pdf).into_owned();
        let xref = text.rfind("\nxref\n").unwrap() + 6;
        let first_line = text[xref..].find('\n').unwrap() + xref + 1;
        let entry = first_line + id as usize * 20;
        let offset: usize = text[entry..entry + 10].parse().unwrap();
        pdf[entry..entry + 10].copy_from_slice(format!("{:010}", offset + 3).as_bytes());
        pdf
    }

    #[test]
    fn objects_the_parser_skips_are_refused() {
        let doc = Document::load_mem(&build(Options {
            image: false,
            ..opts()
        }))
        .unwrap();
        let content = doc.get_page_contents(*doc.get_pages().values().next().unwrap())[0];
        let src = with_shifted_object(content.0);
        assert_eq!(
            plan_file(&src).outcome,
            Outcome::Kept(KeptReason::Unreadable)
        );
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
