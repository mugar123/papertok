//! What a build's Reader text may hold: the converter's structured document, whose figures are
//! files beside it, or the XHTML with embedded figures that earlier versions of PaperTok saved.
use super::*;
use std::collections::BTreeSet;

/// The most a stored record may weigh, and the most a document's figures may weigh together.
pub(super) const DOCUMENT_LIMIT: u64 = 64 * 1024 * 1024;
/// The most one figure may weigh.
pub(super) const ASSET_LIMIT: u64 = 16 * 1024 * 1024;
pub(super) const MAX_ASSETS: usize = 256;
pub(super) const LIMIT: &str =
    "Reader conversion exceeded its time or output limit. Simplify the source and rebuild.";
const INVALID_FIGURES: &str = "The saved reader figures are invalid. Build the source again.";

/// The extension and media type of each kind of figure the Reader shows.
const FIGURES: [(&str, &str); 5] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("pdf", "application/pdf"),
];

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Document {
    Structured(StructuredDocument),
    Legacy(LegacyDocument),
}

/// What the converter reads from the LaTeX source, for the frontend's `parseNativeFullText`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StructuredDocument {
    pub full_text: serde_json::Value,
    pub assets: Vec<StructuredAsset>,
}
/// A figure file in the document's assets folder.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StructuredAsset {
    /// `<sha256 of the bytes>.<extension>`.
    pub name: String,
    pub mime_type: String,
    pub bytes: u64,
}

/// The text of a build saved before the converter read LaTeX itself. Still read, never written.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LegacyDocument {
    pub html: String,
    pub assets: Vec<LegacyAsset>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct LegacyAsset {
    path: String,
    mime_type: String,
    base64: String,
}

/// The extension and media type the first bytes of a figure say it has.
pub(super) fn figure_type(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    let kind = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "jpg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else if bytes.starts_with(b"%PDF-") {
        "pdf"
    } else {
        return None;
    };
    FIGURES
        .into_iter()
        .find(|(extension, _)| *extension == kind)
}

impl StructuredDocument {
    /// Checks the record alone. The frontend decides what the text itself may contain.
    pub(super) fn validate(&self) -> Result<()> {
        let has_body = self
            .full_text
            .get("body")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|body| !body.is_empty());
        if !has_body {
            return Err("The converted document has no body content for Reader. Check the LaTeX source and rebuild.".into());
        }
        let mut names = BTreeSet::new();
        let mut total = 0;
        for asset in &self.assets {
            let named = asset.name.split_once('.').is_some_and(|(hash, extension)| {
                reader::valid_id(hash) && FIGURES.contains(&(extension, asset.mime_type.as_str()))
            });
            if !named || !names.insert(&asset.name) || asset.bytes > ASSET_LIMIT {
                return Err(INVALID_FIGURES.into());
            }
            total += asset.bytes;
        }
        if self.assets.len() > MAX_ASSETS || total > DOCUMENT_LIMIT {
            return Err("The figures of this document exceed 256 files or 64 MB.".into());
        }
        Ok(())
    }

    /// Checks that `folder` holds every figure at its recorded size, without reading them.
    /// Their names are the hashes of their content, but hashing them all on each read would
    /// make reopening a paper slow, and they are written once, into folders only the app
    /// writes.
    pub(super) fn check_files(&self, folder: &Path) -> Result<()> {
        let whole = |asset: &StructuredAsset| {
            fs::symlink_metadata(folder.join(&asset.name))
                .is_ok_and(|file| file.is_file() && file.len() == asset.bytes)
        };
        if !self.assets.iter().all(whole) {
            return Err(
                "A saved reader figure is missing or damaged. Build the source again.".into(),
            );
        }
        Ok(())
    }
}

fn asset_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 1024 && !path.contains(['\\', ':', '\0', '?', '#'])
        && Path::new(path).components().all(|part| matches!(part, std::path::Component::Normal(name) if !name.to_string_lossy().starts_with('.')))
}
pub(super) fn validate_legacy(document: &LegacyDocument) -> Result<()> {
    if document.html.is_empty()
        || document.html.len() > TEXT_LIMIT
        || document.html.contains('\0')
        || document.assets.len() > MAX_ASSETS
    {
        return Err("The saved reader document is invalid. Build the source again.".into());
    }
    let markup = validate_markup(&document.html)?;
    let body = markup
        .root_element()
        .children()
        .find(|node| node.has_tag_name("body"))
        .ok_or("The converted document has no body.")?;
    if markup
        .descendants()
        .any(|node| node.has_tag_name("parsererror"))
        || !has_reader_block(body, 0)?
    {
        return Err("The converted document has no body content for Reader. Check the LaTeX source and rebuild.".into());
    }
    let mut paths = BTreeSet::new();
    let mut total = document.html.len();
    for asset in &document.assets {
        if !asset_path(&asset.path)
            || !paths.insert(&asset.path)
            || asset.base64.len() as u64 > ASSET_LIMIT.div_ceil(3) * 4
        {
            return Err(INVALID_FIGURES.into());
        }
        let bytes = STANDARD
            .decode(&asset.base64)
            .map_err(|_| "A saved reader figure is damaged. Build the source again.")?;
        if bytes.len() as u64 > ASSET_LIMIT
            || figure_type(&bytes).is_none_or(|(_, mime)| mime != asset.mime_type)
        {
            return Err(
                "A saved reader figure has an invalid format. Build the source again.".into(),
            );
        }
        total += asset.base64.len();
    }
    if total as u64 > DOCUMENT_LIMIT {
        return Err("The reader document exceeds 64 MB.".into());
    }
    Ok(())
}

// parseEditorHtml collects the title, abstract, notes and references separately.
// parseReaderBuild requires a body block even when one of those sections has text.
fn has_reader_block(node: roxmltree::Node<'_, '_>, depth: usize) -> Result<bool> {
    if depth > 128 {
        return Err(
            "Reader cannot parse the converted document. Check the source and rebuild.".into(),
        );
    }
    if node.is_text() {
        return Ok(node.text().is_some_and(|text| {
            text.chars()
                .any(|ch| !ch.is_whitespace() && ch != '\u{feff}')
        }));
    }
    let mut content = false;
    for child in node.children() {
        // The depth limit applies to the whole body, including parts the Reader omits.
        content |= has_reader_block(child, depth + 1)?;
    }
    let tag = node.tag_name().name();
    let classes = node
        .attribute("class")
        .unwrap_or_default()
        .split_ascii_whitespace();
    if matches!(
        tag,
        "script"
            | "style"
            | "template"
            | "noscript"
            | "iframe"
            | "frame"
            | "frameset"
            | "form"
            | "input"
            | "select"
            | "textarea"
            | "button"
            | "link"
            | "meta"
            | "base"
            | "hr"
    ) || classes.clone().any(|name| {
        matches!(
            name,
            "maketitle"
                | "titleHead"
                | "abstract"
                | "abstracttitle"
                | "abstractheading"
                | "thebibliography"
                | "footnotes"
        )
    }) {
        return Ok(false);
    }
    if matches!(tag, "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
        let has_class = |part: roxmltree::Node, class: &str| {
            part.attribute("class")
                .unwrap_or_default()
                .split_ascii_whitespace()
                .any(|name| name == class)
        };
        let bibliography = node.next_siblings().skip(1).find(|part| {
            part.is_element() && (!part.has_tag_name("p") || has_class(*part, "thebibliography"))
        });
        let heads_references = bibliography.is_some_and(|list| {
            has_class(list, "thebibliography")
                && list.descendants().any(|part| {
                    has_class(part, "bibitem")
                        || (list.has_tag_name("dl") && part.has_tag_name("dd"))
                })
        });
        return Ok(!heads_references || node.descendants().any(|part| has_class(part, "titlemark")));
    }
    if tag == "dl" {
        return Ok(node.first_element_child().is_some());
    }
    if tag == "table"
        && classes.clone().any(|name| {
            matches!(
                name.strip_suffix("-star").unwrap_or(name),
                "equation" | "eqnarray" | "align" | "gather" | "multline"
            )
        })
    {
        return Ok(node.descendants().any(|part| {
            part.has_tag_name("tr") && part.descendants().any(|item| item.has_tag_name("math"))
        }));
    }
    let structural = |part: roxmltree::Node| {
        matches!(
            part.tag_name().name(),
            "p" | "div"
                | "section"
                | "article"
                | "blockquote"
                | "table"
                | "ul"
                | "ol"
                | "dl"
                | "pre"
                | "figure"
                | "h1"
                | "h2"
                | "h3"
                | "h4"
                | "h5"
                | "h6"
        ) || (part.has_tag_name("math") && part.attribute("display") == Some("block"))
    };
    // The inline parser skips SVG and canvas. A standalone graphic becomes a figure.
    if matches!(tag, "svg" | "canvas") {
        return Ok(node
            .parent_element()
            .is_some_and(|parent| parent.has_tag_name("body") || structural(parent)));
    }
    if tag == "figure"
        || classes
            .clone()
            .any(|name| matches!(name, "figure" | "table"))
    {
        return Ok(content || !node.descendants().skip(1).any(structural));
    }
    Ok(content
        || matches!(
            tag,
            "math" | "img" | "object" | "embed" | "table" | "ul" | "ol" | "pre"
        ))
}

/// Bounds what untrusted conversion output may allocate. A 91-page paper dense with
/// formulas holds about 103,000 nodes; at that density `TEXT_LIMIT` admits four times as many.
const NODE_LIMIT: u32 = 400_000;

fn validate_markup(html: &str) -> Result<roxmltree::Document<'_>> {
    let invalid = "The saved Reader text has invalid markup. Build the source again.";
    // These documents declare an external XHTML doctype but hold no entity declarations.
    // Reject their literal XML token before parsing, including in comments/CDATA,
    // so untrusted conversion output cannot allocate expanded entity content.
    if html.contains("<!ENTITY") {
        return Err(invalid.into());
    }
    // The Reader uses XML DOMParser, so tokenization alone is insufficient: invalid
    // attributes, characters and namespace bindings must fail before publication.
    let document = roxmltree::Document::parse_with_options(
        html,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            nodes_limit: NODE_LIMIT,
            ..Default::default()
        },
    )
    .map_err(|_| invalid)?;
    if document.root_element().tag_name().name() != "html" {
        return Err(invalid.into());
    }
    Ok(document)
}

/// A failed conversion. `template` marks a source without a body the Reader can show, whose
/// build is a PDF only; any other failure may pass on another attempt.
pub(super) struct ConversionFailure {
    pub message: String,
    pub template: bool,
}

impl From<String> for ConversionFailure {
    fn from(message: String) -> Self {
        Self {
            message,
            template: false,
        }
    }
}

impl From<&str> for ConversionFailure {
    fn from(message: &str) -> Self {
        String::from(message).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn structured(assets: serde_json::Value) -> StructuredDocument {
        serde_json::from_value(serde_json::json!({
            "fullText": {"body": [{"type": "paragraph", "content": ["Text."]}]},
            "assets": assets,
        }))
        .unwrap()
    }

    #[test]
    fn a_stored_document_is_structured_or_legacy_and_never_both() {
        let read = |value: serde_json::Value| serde_json::from_value::<Document>(value);
        let full_text = serde_json::json!({"body": [{"type": "paragraph", "content": ["Text."]}]});
        assert!(matches!(
            read(serde_json::json!({"fullText": full_text, "assets": []})),
            Ok(Document::Structured(_))
        ));
        assert!(matches!(
            read(serde_json::json!({"html": "<html/>", "assets": []})),
            Ok(Document::Legacy(_))
        ));
        for broken in [
            serde_json::json!({"html": "<html/>", "fullText": full_text, "assets": []}),
            serde_json::json!({"fullText": full_text}),
            serde_json::json!({"fullText": full_text, "assets": [{"path": "a.png", "mimeType": "image/png", "base64": ""}]}),
            serde_json::json!({"html": "<html/>", "assets": [], "passages": []}),
        ] {
            assert!(read(broken.clone()).is_err(), "accepted {broken}");
        }
    }

    #[test]
    fn a_structured_document_needs_a_body() {
        for full_text in [
            serde_json::json!({}),
            serde_json::json!([]),
            serde_json::json!({"body": []}),
            serde_json::json!({"body": "Text."}),
        ] {
            let document = StructuredDocument {
                full_text: full_text.clone(),
                assets: vec![],
            };
            assert!(document.validate().is_err(), "accepted {full_text}");
        }
        assert_eq!(structured(serde_json::json!([])).validate(), Ok(()));
    }

    #[test]
    fn structured_figures_are_named_by_content_and_bounded() {
        let asset = |name: String, mime: &str, bytes: u64| serde_json::json!({"name": name, "mimeType": mime, "bytes": bytes});
        let name = |n: usize, extension: &str| format!("{n:064x}.{extension}");
        for (extension, mime) in FIGURES {
            let document = structured(serde_json::json!([asset(name(1, extension), mime, 9)]));
            assert_eq!(document.validate(), Ok(()), "{extension}");
        }
        for (path, mime) in [
            (name(1, "jpeg"), "image/jpeg"),
            (name(1, "svg"), "image/svg+xml"),
            (name(1, "png"), "image/jpeg"),
            (name(1, "png.png"), "image/png"),
            (name(0xabc, "png").to_uppercase(), "image/png"),
            ("figure.png".into(), "image/png"),
            (format!("../{}", name(1, "png")), "image/png"),
        ] {
            let document = structured(serde_json::json!([asset(path.clone(), mime, 9)]));
            assert!(document.validate().is_err(), "accepted {path} as {mime}");
        }
        let sized = |sizes: &[u64]| {
            let assets: Vec<_> = sizes
                .iter()
                .enumerate()
                .map(|(n, bytes)| asset(name(n, "png"), "image/png", *bytes))
                .collect();
            structured(serde_json::Value::Array(assets)).validate()
        };
        assert_eq!(sized(&[ASSET_LIMIT; 4]), Ok(()));
        assert!(sized(&[ASSET_LIMIT + 1]).is_err());
        assert!(sized(&[ASSET_LIMIT, ASSET_LIMIT, ASSET_LIMIT, ASSET_LIMIT, 1]).is_err());
        assert_eq!(sized(&[1; MAX_ASSETS]), Ok(()));
        assert!(sized(&[1; MAX_ASSETS + 1]).is_err());
        let twice = asset(name(1, "png"), "image/png", 9);
        assert!(structured(serde_json::json!([twice, twice]))
            .validate()
            .is_err());
    }

    #[test]
    fn legacy_figures_are_local_files_of_their_type() {
        let check = |path: &str, mime: &str| {
            validate_legacy(&LegacyDocument {
                html: "<html><body><p>Text.</p></body></html>".into(),
                assets: vec![LegacyAsset {
                    path: path.into(),
                    mime_type: mime.into(),
                    base64: STANDARD.encode(b"%PDF-1.7"),
                }],
            })
        };
        assert_eq!(check("figures/plot.pdf", "application/pdf"), Ok(()));
        assert!(check("figures/plot.pdf", "image/png").is_err());
        for path in [
            "../private.png",
            "/etc/private.png",
            "https://example.com/image.png",
            "data:image/png",
            ".research/private.png",
            "a/../private.png",
        ] {
            assert!(check(path, "application/pdf").is_err(), "accepted {path}");
        }
    }

    #[test]
    fn accepts_an_xhtml_doctype_and_namespaced_math_without_external_resolution() {
        assert_eq!(
            validate_legacy(&LegacyDocument {
                html: r#"<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1 plus MathML 2.0//EN"
"http://www.w3.org/Math/DTD/mathml2/xhtml-math11-f.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><body>
<p>Text &amp; &#945; <math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math></p>
</body></html>"#
                    .into(),
                assets: vec![],
            }),
            Ok(())
        );
    }

    #[test]
    fn accepts_a_long_paper_dense_with_formulas() {
        // 2611.40777 converts to 102,990 nodes: 52,965 elements and their text.
        let formula = "<p>Let <math xmlns=\"http://www.w3.org/1998/Math/MathML\"><mi>x</mi><mo>=</mo><mn>1</mn></math>.</p>\n";
        let html = format!(
            "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body>{}</body></html>",
            formula.repeat(10_300)
        );
        assert!(parse(&html).descendants().count() > 102_990);
        assert_eq!(
            validate_legacy(&LegacyDocument {
                html,
                assets: vec![],
            }),
            Ok(())
        );
    }

    #[test]
    fn reader_body_excludes_metadata_and_keeps_standalone_scientific_blocks() {
        let check = |body: &str| {
            validate_legacy(&LegacyDocument {
                html: format!(
                    r#"<html xmlns="http://www.w3.org/1999/xhtml"><body>{body}</body></html>"#
                ),
                assets: vec![],
            })
        };
        for body in [
            r#"<p> &#160; <a id="target"></a></p><!-- empty -->"#,
            r#"<h2 class="titleHead">Title</h2><hr/><p class="footnotes">Notes</p>"#,
            r#"<div class="front abstract"><p>Summary</p></div><script>hidden</script>"#,
            r#"<h3>References</h3><p/><div class="thebibliography"><p class="bibitem">Ref</p></div>"#,
            r#"<table class="equation"><tr><td class="eq-no">1</td></tr></table>"#,
            "<p><span><svg/></span></p>",
            "<figure><p/></figure>",
        ] {
            assert!(check(body).is_err(), "{body}");
        }
        for body in [
            r#"<div class="abstract"><p>Summary</p></div><p>Real text.</p>"#,
            "<h3>Results</h3>",
            r#"<math display="block"><mi>x</mi></math>"#,
            r#"<table class="align-star"><tr><td><math><mi>β</mi></math></td></tr></table>"#,
            r#"<img src="local.png"/>"#,
            "<svg/>",
        ] {
            assert_eq!(check(body), Ok(()), "{body}");
        }
        let nested = format!(
            "<p>Real text.</p>{}x{}",
            "<div>".repeat(128),
            "</div>".repeat(128)
        );
        assert!(check(&nested).is_err());
    }

    #[test]
    fn rejects_broken_reader_markup_before_publication() {
        for html in [
            "<html><body><p><a></p></a></body></html>",
            "<html><body><p>Unclosed text",
            "<html><body><p id='a' id='b'>Duplicate attribute</p></body></html>",
            "<html><body><p>Unknown &notdeclared;</p></body></html>",
            "<html><body>First</body></html><html><body>Second</body></html>",
            "<html><body><p title=\"<\">Text</p></body></html>",
            "<html><body><p>&#x1;</p></body></html>",
            "<html><body><p>\u{1}</p></body></html>",
            "<html><body><unknown:p>Text</unknown:p></body></html>",
            "<html><body><p unknown:title='value'>Text</p></body></html>",
            "<html><body><p xmlns:a='urn:one' xmlns:b='urn:one' a:x='1' b:x='2'>Text</p></body></html>",
            "<!DOCTYPE html [<!ENTITY a 'repeated'><!ENTITY b '&a;&a;'>]><html><body>&b;</body></html>",
            "<!DOCTYPE html [<!ENTITY external SYSTEM 'file:///etc/hosts'>]><html><body>&external;</body></html>",
        ] {
            let result = validate_legacy(&LegacyDocument {
                html: html.into(),
                assets: vec![],
            });
            assert!(result.is_err(), "accepted broken markup: {html}");
        }
    }

    fn parse(html: &str) -> roxmltree::Document<'_> {
        roxmltree::Document::parse_with_options(
            html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap()
    }
}
