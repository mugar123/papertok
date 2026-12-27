//! The passages record of a composed Reader version: a snapshot of the published paper's
//! source document and the agent's accepted changes, in order. The frontend plans and
//! replays them; the Reader build store checks, keeps and returns them.
use super::*;
use std::collections::BTreeMap;

const DOCUMENT_LIMIT: usize = 8 * 1024 * 1024;
const PASSAGE_SOURCE_LIMIT: usize = 400_000;
const CHANGE_LIMIT: usize = 64;
const OPERATION_LIMIT: usize = 4096;
const ENTRY_LIMIT: usize = 4096;
const MACRO_LIMIT: usize = 1024;
const MACRO_NAME_LIMIT: usize = 64;
const MACRO_BODY_LIMIT: usize = 400;
const META_LIMIT: usize = 256;
const STRING_LIMIT: usize = 512;
/// How many letters of each end of a place an operation records, counted as code points.
const WAS_LIMIT: usize = 24;
/// The accepted changes as saved. The other limits allow far more once JSON escapes them.
const CHANGES_LIMIT: usize = 32 * 1024 * 1024;
/// Neither saved file exceeds this: escaping at most sextuples the base's 8 MiB document,
/// and the changes are bounded by `CHANGES_LIMIT`.
pub(super) const FILE_LIMIT: u64 = 64 * 1024 * 1024;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Passages {
    pub(super) base: Base,
    pub(super) changes: Vec<Change>,
}
/// The published paper's source document the changes apply to.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Base {
    format: String,
    source: String,
    url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    full_text_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    license: Option<String>,
    document: String,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Change {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    markdown: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    heading: Option<Heading>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    macros: Option<BTreeMap<String, preamble_macros::PreambleMacro>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<Title>,
    operations: Vec<Operation>,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Title {
    latex: String,
    was: Was,
    shown: Was,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Heading {
    title: String,
    /// 0 is the document's top level.
    level: u8,
    author: String,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PdfOnly {
    passages: u32,
}
/// An explanation inserts at `to == from - 1`. An edit replaces whole or partial
/// blocks with LaTeX, or whole blocks with a PDF marker.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    from: u32,
    to: i64,
    head: u32,
    tail: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latex: Option<String>,
    /// The original passage lets the Reader verify a reused formula before displaying it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    formula_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pdf_only: Option<PdfOnly>,
    citations: BTreeMap<String, Target>,
    labels: BTreeMap<String, Target>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    footnotes: Option<Vec<Footnote>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    headings: Option<Vec<HeadingMeta>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    equations: Option<Vec<EquationMeta>>,
    was: Was,
    /// What the operation's rendered passage read as when planned, in the same shape.
    shown: Was,
}
/// What a place read as when the change was planned: `was` in the document, `shown` in the
/// rendered change. The frontend compares them; the store only bounds them.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Was {
    letters: u32,
    start: String,
    end: String,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    target: String,
    text: String,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Footnote {
    id: String,
    label: String,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HeadingMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    level: u8,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EquationMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    label: String,
}

pub(crate) fn validate(passages: &Passages) -> Result<()> {
    let base = &passages.base;
    if !matches!(base.format.as_str(), "latexml" | "jats") {
        return Err("The published paper's text has an unknown format.".into());
    }
    if !base.url.starts_with("https://") {
        return Err("The published paper's address must use HTTPS.".into());
    }
    if base.document.len() > DOCUMENT_LIMIT {
        return Err("The published paper's text exceeds 8 MB.".into());
    }
    short(
        [&base.source, &base.url]
            .into_iter()
            .chain(&base.full_text_id)
            .chain(&base.license),
    )?;
    if passages.changes.len() > CHANGE_LIMIT {
        return Err("A Reader version holds at most 64 accepted changes.".into());
    }
    for change in &passages.changes {
        if change.id.len() != 16
            || !change
                .id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("An accepted change has an invalid identifier.".into());
        }
        if let Some(title) = &change.title {
            if change.heading.is_some() || change.markdown.is_some() {
                return Err("An explanation cannot change the paper's title.".into());
            }
            if title.latex.chars().any(char::is_control) {
                return Err("A Reader title cannot contain control characters.".into());
            }
            if !(1..=2000).contains(&title.latex.len()) {
                return Err("A Reader title must contain 1 to 2,000 bytes of LaTeX.".into());
            }
            check_fingerprints(&title.was, &title.shown)?;
        } else if change.operations.is_empty() {
            return Err("An accepted change must have at least one operation.".into());
        }
        if change.operations.len() > OPERATION_LIMIT {
            return Err("An accepted change has more than 4,096 operations.".into());
        }
        if let Some(macros) = &change.macros {
            if macros.len() > MACRO_LIMIT {
                return Err("An accepted change defines more than 1,024 macros.".into());
            }
            for (name, definition) in macros {
                if name.is_empty()
                    || name.len() > MACRO_NAME_LIMIT
                    || !name.bytes().all(|b| b.is_ascii_alphabetic())
                {
                    return Err("An accepted change defines a macro with an invalid name.".into());
                }
                if definition.args > 9 {
                    return Err(
                        "An accepted change defines a macro with more than 9 arguments.".into(),
                    );
                }
                if definition.body.len() > MACRO_BODY_LIMIT {
                    return Err(
                        "An accepted change defines a macro body exceeding 400 bytes.".into(),
                    );
                }
            }
        }
        if let Some(heading) = &change.heading {
            if heading.level > 5 {
                return Err("An accepted change's heading level must be 0 to 5.".into());
            }
            short([&heading.title, &heading.author])?;
            let Some(markdown) = &change.markdown else {
                return Err("An explanation change must include Markdown text.".into());
            };
            if markdown.is_empty() {
                return Err("An explanation change must include Markdown text.".into());
            }
            if markdown.len() > PASSAGE_SOURCE_LIMIT {
                return Err("An accepted change exceeds 400,000 bytes.".into());
            }
            if change.operations.len() != 1 {
                return Err("An explanation change must have exactly one operation.".into());
            }
            let operation = &change.operations[0];
            if operation.pdf_only.is_some() {
                return Err("An explanation cannot be a PDF marker.".into());
            }
            if operation.latex.is_some() || operation.formula_source.is_some() {
                return Err("An explanation change cannot carry LaTeX.".into());
            }
            if operation.to != i64::from(operation.from) - 1
                || operation.head != 0
                || operation.tail != 0
            {
                return Err(
                    "An explanation change must be an insertion without head or tail cuts.".into(),
                );
            }
            if !operation.citations.is_empty()
                || !operation.labels.is_empty()
                || operation.footnotes.is_some()
                || operation.headings.is_some()
                || operation.equations.is_some()
            {
                return Err(
                    "An explanation change cannot carry citations, labels or passage metadata."
                        .into(),
                );
            }
            check_fingerprints(&operation.was, &operation.shown)?;
        } else {
            if change.markdown.is_some() {
                return Err("An edit change cannot carry Markdown text.".into());
            }
            let mut latex_bytes = 0usize;
            let mut formula_bytes = 0usize;
            for operation in &change.operations {
                if let Some(marker) = &operation.pdf_only {
                    if !(1..=4096).contains(&marker.passages)
                        || operation.latex.is_some()
                        || operation.formula_source.is_some()
                        || operation.head != 0
                        || operation.tail != 0
                        || !operation.citations.is_empty()
                        || !operation.labels.is_empty()
                        || operation.footnotes.is_some()
                        || operation.headings.is_some()
                        || operation.equations.is_some()
                        || operation.shown.letters != 0
                        || !operation.shown.start.is_empty()
                        || !operation.shown.end.is_empty()
                    {
                        return Err("The accepted change has an invalid PDF marker.".into());
                    }
                } else {
                    let Some(latex) = operation.latex.as_ref().filter(|s| !s.is_empty()) else {
                        return Err("An edit operation must include LaTeX text.".into());
                    };
                    if let Some(source) = &operation.formula_source {
                        if source.is_empty() || source.contains('\0') {
                            return Err("The original formula passage is empty or contains a null character.".into());
                        }
                        formula_bytes = formula_bytes.saturating_add(source.len());
                        if formula_bytes > PASSAGE_SOURCE_LIMIT {
                            return Err(
                                "The original formula passages exceed 400,000 bytes.".into()
                            );
                        }
                    }
                    latex_bytes = latex_bytes.saturating_add(latex.len());
                    if latex_bytes > PASSAGE_SOURCE_LIMIT {
                        return Err("An accepted change exceeds 400,000 bytes.".into());
                    }
                }
                if operation.to < i64::from(operation.from) {
                    return Err("An edit operation must cover at least one block.".into());
                }
                if operation.citations.len() > ENTRY_LIMIT || operation.labels.len() > ENTRY_LIMIT {
                    return Err(
                        "An accepted change links more than 4,096 citations or labels.".into(),
                    );
                }
                short(
                    operation
                        .citations
                        .iter()
                        .flat_map(|(key, target)| [key, &target.target, &target.text]),
                )?;
                short(
                    operation
                        .labels
                        .iter()
                        .flat_map(|(key, target)| [key, &target.target, &target.text]),
                )?;
                if let Some(footnotes) = &operation.footnotes {
                    if footnotes.len() > META_LIMIT {
                        return Err(
                            "An accepted change records more than 256 footnotes, headings or equations."
                                .into(),
                        );
                    }
                    short(footnotes.iter().flat_map(|f| [&f.id, &f.label]))?;
                }
                if let Some(headings) = &operation.headings {
                    if headings.len() > META_LIMIT {
                        return Err(
                            "An accepted change records more than 256 footnotes, headings or equations."
                                .into(),
                        );
                    }
                    if headings.iter().any(|h| !(1..=6).contains(&h.level)) {
                        return Err("A passage heading level must be 1 to 6.".into());
                    }
                    short(headings.iter().flat_map(|h| h.id.iter().chain(&h.label)))?;
                }
                if let Some(equations) = &operation.equations {
                    if equations.len() > META_LIMIT {
                        return Err(
                            "An accepted change records more than 256 footnotes, headings or equations."
                                .into(),
                        );
                    }
                    short(
                        equations
                            .iter()
                            .flat_map(|e| e.id.iter().chain(std::iter::once(&e.label))),
                    )?;
                }
                check_fingerprints(&operation.was, &operation.shown)?;
            }
        }
    }
    if !json_fits(&passages.changes, CHANGES_LIMIT)? {
        return Err("The accepted changes exceed 32 MB.".into());
    }
    Ok(())
}

pub(super) fn json_fits(value: &impl Serialize, limit: usize) -> Result<bool> {
    struct Remaining(Option<usize>);
    impl std::io::Write for Remaining {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.and_then(|left| left.checked_sub(buf.len()));
            self.0
                .map(|_| buf.len())
                .ok_or_else(|| std::io::Error::other("JSON size limit exceeded"))
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut remaining = Remaining(Some(limit));
    match serde_json::to_writer(&mut remaining, value) {
        Ok(()) => Ok(true),
        Err(_) if remaining.0.is_none() => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

#[test]
fn json_limit_counts_escaped_bytes_including_the_quotes() {
    assert!(json_fits(&"\0", 8).unwrap());
    assert!(!json_fits(&"\0", 7).unwrap());
}

/// Whether `next` is `shown` with exactly one more change: the same base, then the same
/// changes in the same order.
pub(crate) fn extends(shown: &Passages, next: &Passages) -> bool {
    next.base == shown.base
        && next
            .changes
            .split_last()
            .is_some_and(|(_, earlier)| earlier == shown.changes.as_slice())
}
fn check_fingerprints(was: &Was, shown: &Was) -> Result<()> {
    if [was, shown]
        .into_iter()
        .flat_map(|read| [&read.start, &read.end])
        .any(|end| end.chars().count() > WAS_LIMIT)
    {
        return Err(
            "An accepted change records more than 24 letters of its place's start or end.".into(),
        );
    }
    Ok(())
}
fn short<'a>(values: impl IntoIterator<Item = &'a String>) -> Result<()> {
    if values.into_iter().any(|value| value.len() > STRING_LIMIT) {
        return Err("A field of the accepted passages exceeds 512 bytes.".into());
    }
    Ok(())
}
