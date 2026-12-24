use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    process::Stdio,
    time::Instant,
};

pub(super) const DOCUMENT_LIMIT: u64 = 64 * 1024 * 1024;
const ASSET_LIMIT: u64 = 16 * 1024 * 1024;
const OUTPUT_LIMIT: u64 = 192 * 1024 * 1024;
const LOG_LIMIT: u64 = 2 * 1024 * 1024;
pub(super) const LIMIT: &str =
    "Reader conversion exceeded its time or output limit. Simplify the source and rebuild.";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DocumentAsset {
    path: String,
    mime_type: String,
    base64: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Document {
    pub html: String,
    pub assets: Vec<DocumentAsset>,
}

fn asset_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 1024 && !path.contains(['\\', ':', '\0', '?', '#'])
        && Path::new(path).components().all(|part| matches!(part, std::path::Component::Normal(name) if !name.to_string_lossy().starts_with('.')))
}
fn media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.starts_with(b"%PDF-") {
        Some("application/pdf")
    } else {
        None
    }
}
pub(super) fn validate(document: &Document) -> Result<()> {
    if document.html.is_empty()
        || document.html.len() > TEXT_LIMIT
        || document.html.contains('\0')
        || document.assets.len() > 256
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
            return Err("The saved reader figures are invalid. Build the source again.".into());
        }
        let bytes = STANDARD
            .decode(&asset.base64)
            .map_err(|_| "A saved reader figure is damaged. Build the source again.")?;
        if bytes.len() as u64 > ASSET_LIMIT || media_type(&bytes) != Some(asset.mime_type.as_str())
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
/// Each repair parses the document again, so a document is given this many and no more.
const STRAY_AMPERSAND_LIMIT: usize = 32;

fn parsed(html: &str) -> std::result::Result<roxmltree::Document<'_>, roxmltree::Error> {
    roxmltree::Document::parse_with_options(
        html,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            nodes_limit: NODE_LIMIT,
            ..Default::default()
        },
    )
}

/// Whether the text after an ampersand spells a whole reference: a name or a number, then
/// its semicolon.
fn complete_reference(rest: &str) -> bool {
    let (body, part): (&str, fn(char) -> bool) = if let Some(hex) = rest.strip_prefix("#x") {
        (hex, |c| c.is_ascii_hexdigit())
    } else if let Some(decimal) = rest.strip_prefix('#') {
        (decimal, |c| c.is_ascii_digit())
    } else {
        (rest, |c| {
            c.is_alphanumeric() || matches!(c, '_' | ':' | '.' | '-')
        })
    };
    let end = body.trim_start_matches(part);
    end.len() < body.len() && end.starts_with(';')
}

/// TeX4ht drops the semicolon of a character reference in the `alt` text it gathers from a
/// drawn picture (`alt="…e&#x0028c t…"`). Inside a tag, an ampersand that does not begin a
/// whole reference is the literal character, so it is escaped where the parser stops at it.
/// One in the paper's own text, a whole reference that XML refuses and every other fault stay
/// for `validate` to refuse.
fn literal_stray_ampersands(mut html: String) -> String {
    // Entity declarations are refused unparsed (`validate_markup`): parsing would expand them.
    if html.contains("<!ENTITY") {
        return html;
    }
    for _ in 0..STRAY_AMPERSAND_LIMIT {
        let Err(roxmltree::Error::MalformedEntityReference(position)) = parsed(&html) else {
            break;
        };
        let Some(line) = html.split_inclusive('\n').nth(position.row as usize - 1) else {
            break;
        };
        let Some((column, _)) = line.char_indices().nth(position.col as usize - 1) else {
            break;
        };
        let at = line.as_ptr() as usize - html.as_ptr() as usize + column;
        // A tag is open when the nearest `<` comes after the nearest `>`. An attribute value
        // cannot hold a `<`; a `>` anywhere in the tag before the ampersand leaves it refused.
        let in_tag = html[..at].rfind('<') > html[..at].rfind('>');
        if !in_tag || !html[at..].starts_with('&') || complete_reference(&html[at + 1..]) {
            break;
        }
        html.insert_str(at + 1, "amp;");
    }
    html
}

fn validate_markup(html: &str) -> Result<roxmltree::Document<'_>> {
    let invalid = "The converted Reader text has invalid markup. Build the source again; if this persists, the paper's LaTeX template needs conversion support.";
    // TeX4ht declares an external XHTML doctype but emits no entity declarations.
    // Reject their literal XML token before parsing, including in comments/CDATA,
    // so untrusted conversion output cannot allocate expanded entity content.
    if html.contains("<!ENTITY") {
        return Err(invalid.into());
    }
    // The Reader uses XML DOMParser, so tokenization alone is insufficient: invalid
    // attributes, characters and namespace bindings must fail before publication.
    let document = parsed(html).map_err(|_| invalid)?;
    if document.root_element().tag_name().name() != "html" {
        return Err(invalid.into());
    }
    Ok(document)
}

const NOT_INSTALLED: &str = concat!(
    "Install ",
    tex_tools::tex_distribution!(),
    " with TeX4ht to create reader text, then rebuild the source."
);
/// The executables whose failed run reads as the template's (the LaTeX and tex4ht passes),
/// and kpsewhich, which looks up the TeX4ht package.
const TEX4HT_TOOLS: [&str; 3] = ["latex", "tex4ht", "kpsewhich"];

/// Fails as not installed, never as a template refusal, when one of `tools` or the LaTeX
/// `package` is missing. Under the sandbox a missing executable exits like a failed pass, and
/// a missing package fails the LaTeX pass, so either would otherwise read as the template's.
/// kpsewhich looks `package` up as the LaTeX pass will; `work` must still be empty so a file
/// in the paper's source cannot stand in for the installed one.
fn require_tex4ht(
    staging: &Path,
    work: &Path,
    tools: &[&str],
    package: &str,
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<(), ConversionFailure> {
    if !tools.iter().all(|tool| tex_tools::locate(tool).is_file()) {
        return Err(NOT_INSTALLED.into());
    }
    match run(
        staging,
        work,
        work,
        "kpsewhich",
        &["-progname=latex".into(), package.into()],
        started,
        stop,
    ) {
        Ok(()) => Ok(()),
        Err(RunFailure::Exit) => Err(NOT_INSTALLED.into()),
        Err(failure) => Err(String::from(failure).into()),
    }
}

/// Why a sandboxed TeX tool did not finish. Each keeps the sentence shown when the
/// caller has nothing more specific to say.
pub(super) enum RunFailure {
    Start,
    Limit,
    Exit,
    Cancelled,
}

impl From<RunFailure> for String {
    fn from(failure: RunFailure) -> Self {
        match failure {
            RunFailure::Start => {
                concat!(
                    "The reader converter could not start. Install ",
                    tex_tools::tex_distribution!(),
                    " with TeX4ht, then rebuild."
                )
            }
            RunFailure::Limit => LIMIT,
            RunFailure::Cancelled => compile::CANCELLED,
            RunFailure::Exit => {
                "The PDF compiled, but the source could not be converted to reader text. Check that its LaTeX packages support TeX4ht, then rebuild."
            }
        }
        .into()
    }
}

/// Runs a TeX program by its name, as `tex_tools` finds and confines it.
pub(super) fn run(
    staging: &Path,
    work: &Path,
    source: &Path,
    name: &str,
    arguments: &[String],
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<(), RunFailure> {
    let logfile = staging.join("conversion-output.txt");
    let log = fs::File::create(&logfile).map_err(|_| RunFailure::Start)?;
    let search = tex_tools::tex_search(source).map_err(|_| RunFailure::Start)?;
    let output = tex_tools::tex_path(work).map_err(|_| RunFailure::Start)?;
    let mut command = tex_tools::command(staging, &tex_tools::locate(name));
    tex_tools::temporary_files(&mut command, staging);
    let mut child = command
        .args(arguments)
        .current_dir(work)
        .env("HOME", staging.join("home"))
        .env("openin_any", "p")
        .env("openout_any", "p")
        .env("TEXMFOUTPUT", output)
        .env("TEXMFVAR", staging.join("home/texmf-var"))
        .env("BIBINPUTS", &search)
        .env("BSTINPUTS", &search)
        .env("MKTEXPK", "0")
        .env("MKTEXTFM", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone().map_err(|_| RunFailure::Start)?))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|_| RunFailure::Start)?;
    loop {
        let status = child.try_wait().map_err(|_| RunFailure::Start)?;
        let mut size = 0u64;
        let mut count = 0usize;
        let bounded = walkdir::WalkDir::new(staging).into_iter().all(|entry| {
            let Ok(entry) = entry else {
                return false;
            };
            count += 1;
            size = size.saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(OUTPUT_LIMIT));
            !entry.file_type().is_symlink() && count <= 2 * FILE_LIMIT && size <= OUTPUT_LIMIT
        });
        if !bounded
            || started.elapsed() > Duration::from_secs(90)
            || fs::metadata(&logfile).is_ok_and(|m| m.len() > LOG_LIMIT)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Limit);
        }
        if stop() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Cancelled);
        }
        if let Some(status) = status {
            if status.success() {
                return Ok(());
            }
            return Err(RunFailure::Exit);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn images(html: &str) -> Result<BTreeSet<String>> {
    let mut paths = BTreeSet::new();
    for remainder in html.split("<img").skip(1) {
        let tag = remainder
            .split_once('>')
            .ok_or("The converted figure markup is incomplete.")?
            .0;
        let mut rest = tag;
        let mut found = None;
        while let Some(at) = rest.find("src=") {
            if at == 0 || rest.as_bytes()[at - 1].is_ascii_whitespace() {
                let value = &rest[at + 4..];
                let quote = value
                    .chars()
                    .next()
                    .ok_or("A converted figure has no path.")?;
                if quote != '\'' && quote != '"' {
                    return Err("A converted figure has an invalid path.".into());
                }
                found = value[1..]
                    .split_once(quote)
                    .map(|(value, _)| value.replace("&amp;", "&"));
                break;
            }
            rest = &rest[at + 4..];
        }
        let path = found.ok_or("A converted figure has no local path.")?;
        if !asset_path(&path) || paths.len() >= 256 {
            return Err(
                "Reader figures must be local project files, with at most 256 figures.".into(),
            );
        }
        paths.insert(path);
    }
    Ok(paths)
}

// Only recognize TeX4ht's PDF mapping; never execute commands written to its .lg file.
fn pdf_mapping(log: &str, image: &str) -> Option<String> {
    for line in log.lines() {
        let Some((_, command)) = line.split_once(" --- needs --- ") else {
            continue;
        };
        let rest = command.strip_prefix(
            "\"rungs -q -dNOPAUSE -dBATCH -dusecropbox -sDEVICE=pngalpha -r300  -sOutputFile=\"",
        );
        let Some(rest) = rest else {
            continue;
        };
        let Some((output, rest)) = rest.split_once("\" \"") else {
            continue;
        };
        let Some(input) = rest.strip_suffix("\" \" ---") else {
            continue;
        };
        if output == image && input.ends_with(".pdf") && asset_path(input) {
            return Some(input.into());
        }
    }
    None
}

fn image_page(log: &str, job: &str, image: &str) -> Option<u32> {
    log.lines().find_map(|line| {
        let mapping = line.strip_prefix("--- needs --- ")?;
        let mapping = mapping.strip_prefix(&format!("{job}.idv["))?;
        let (page, output) = mapping.split_once("] ==> ")?;
        if output.strip_suffix(" ---")? != image {
            return None;
        }
        page.parse::<u32>()
            .ok()
            .filter(|page| (1..=10_000).contains(page))
    })
}

fn add_drawing_sizes(
    document: &mut Document,
    drawing_sizes: &BTreeMap<String, (u32, u32)>,
) -> Result<()> {
    let html = &document.html;
    let markup = validate_markup(html)?;
    let mut sized = String::new();
    let mut start = 0;
    for src in markup
        .descendants()
        .filter(|n| n.has_tag_name("img"))
        .filter_map(|image| {
            let plain = |name| {
                image
                    .attributes()
                    .find(|a| a.namespace().is_none() && a.name() == name)
            };
            if plain("width").is_some() || plain("height").is_some() {
                None
            } else {
                plain("src")
            }
        })
    {
        if let Some((width, height)) = drawing_sizes.get(src.value()) {
            let at = src.range().start;
            sized.push_str(&html[start..at]);
            sized.push_str(&format!("width=\"{width}\" height=\"{height}\" "));
            start = at;
        }
    }
    sized.push_str(&html[start..]);
    if start != 0 && sized.len() <= TEXT_LIMIT {
        // StoredDocument wraps this JSON with two 64-character hexadecimal digests.
        // Count the escaped HTML, asset names and payloads against the same file limit.
        let envelope = br#"{"buildId":"","sourceRevision":"","document":}"#.len() + 2 * 64;
        let original = std::mem::replace(&mut document.html, sized);
        if !reader_passages::json_fits(document, DOCUMENT_LIMIT as usize - envelope)? {
            document.html = original;
        }
    }
    Ok(())
}

fn image_bounds(log: &str) -> Result<[i32; 4]> {
    let mut bounds = log
        .lines()
        .filter_map(|line| line.strip_prefix("%%HiResBoundingBox: "));
    let coordinates = bounds
        .next()
        .ok_or("The generated figure has no visible bounds.")?
        .split_whitespace()
        .map(str::parse::<f64>)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| "The generated figure has invalid bounds.")?;
    if bounds.next().is_some()
        || coordinates.len() != 4
        || coordinates
            .iter()
            .any(|value| !value.is_finite() || value.abs() > 1_000_000.0)
        || coordinates[2] <= coordinates[0]
        || coordinates[3] <= coordinates[1]
        || coordinates[2] - coordinates[0] > 16_384.0
        || coordinates[3] - coordinates[1] > 16_384.0
    {
        return Err("The generated figure has invalid bounds.".into());
    }
    Ok([
        coordinates[0].floor() as i32,
        coordinates[1].floor() as i32,
        coordinates[2].ceil() as i32,
        coordinates[3].ceil() as i32,
    ])
}

fn figure_pdf(
    staging: &Path,
    work: &Path,
    job: &str,
    page: u32,
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<(PathBuf, (u32, u32))> {
    let stem = format!("{job}-figure-{page}");
    let eps = format!("{stem}.eps");
    let pdf = format!("{stem}.pdf");
    run(
        staging,
        work,
        work,
        "dvips",
        &[
            "-R2".into(),
            "-E".into(),
            "-p".into(),
            format!("={page}"),
            "-l".into(),
            format!("={page}"),
            "-o".into(),
            eps.clone(),
            format!("{job}.idv"),
        ],
        started,
        stop,
    )?;
    run(
        staging,
        work,
        work,
        "gs",
        &[
            "-q".into(),
            "-dSAFER".into(),
            "-dBATCH".into(),
            "-dNOPAUSE".into(),
            "-sDEVICE=bbox".into(),
            eps.clone(),
        ],
        started,
        stop,
    )?;
    let log = files::read_bytes(&staging.join("conversion-output.txt"), LOG_LIMIT)?;
    let [left, bottom, right, top] = image_bounds(&String::from_utf8_lossy(&log))?;
    // Dvips measures text, but TikZ's PostScript may paint outside that box.
    let contents = files::read_bytes(&files::safe_file(work, &eps)?, ASSET_LIMIT)?;
    let mut bounded = Vec::with_capacity(contents.len());
    let mut replaced = false;
    for line in contents.split_inclusive(|byte| *byte == b'\n') {
        if !replaced && line.starts_with(b"%%BoundingBox:") {
            bounded.extend_from_slice(
                format!("%%BoundingBox: {left} {bottom} {right} {top}\n").as_bytes(),
            );
            replaced = true;
        } else {
            bounded.extend_from_slice(line);
        }
    }
    if !replaced {
        return Err("The generated figure has no crop box.".into());
    }
    fs::write(work.join(&eps), bounded).map_err(|e| e.to_string())?;
    run(
        staging,
        work,
        work,
        "gs",
        &[
            "-dSAFER".into(),
            "-dBATCH".into(),
            "-dNOPAUSE".into(),
            "-sDEVICE=pdfwrite".into(),
            "-dEPSCrop".into(),
            format!("-sOutputFile={pdf}"),
            eps,
        ],
        started,
        stop,
    )?;
    // TeX4ht truncates included graphics to whole TeX points (72.27 pt per 72 bp).
    let tex_points = |bp: i32| (i64::from(bp) * 7227 / 7200) as u32;
    Ok((
        files::safe_file(work, &pdf)?,
        (tex_points(right - left), tex_points(top - bottom)),
    ))
}

/// A failed conversion. `template` marks a source that compiled to PDF but whose
/// LaTeX TeX4ht could not turn into valid Reader text; `detail` is TeX's own error.
pub(super) struct ConversionFailure {
    pub message: String,
    pub template: bool,
    pub detail: Option<String>,
}

impl From<String> for ConversionFailure {
    fn from(message: String) -> Self {
        Self {
            message,
            template: false,
            detail: None,
        }
    }
}

impl From<&str> for ConversionFailure {
    fn from(message: &str) -> Self {
        String::from(message).into()
    }
}

#[cfg(test)]
pub(super) fn convert(snapshot: &Path, document: &str) -> Result<Document> {
    convert_detailed(snapshot, document, &|| false).map_err(|failure| failure.message)
}

/// `stop` is consulted while each tool runs; when it returns true the tool is killed and
/// the conversion fails with `compile::CANCELLED`.
pub(super) fn convert_detailed(
    snapshot: &Path,
    document: &str,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<Document, ConversionFailure> {
    files::safe_file(snapshot, document)?;
    if !document
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"/._- ()".contains(&b))
    {
        return Err("Rename the root document using letters, numbers, spaces, dashes or underscores, then rebuild for the reader.".into());
    }
    let staged = source::Staging::new(&std::env::temp_dir())?;
    let staging = platform::canonicalize(staged.path()).map_err(|e| e.to_string())?;
    let work = staging.join("source");
    files::private_dir(&work)?;
    files::private_dir(&staging.join("home"))?;
    let started = Instant::now();
    require_tex4ht(&staging, &work, &TEX4HT_TOOLS, "tex4ht.sty", started, stop)?;
    source::copy_folder(snapshot, &work)?;
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let job = format!("papertok-{}", digest(&random));
    // Both BibTeX and biblatex read <jobname>.bbl, even when the root lives in a subfolder.
    let stem = Path::new(document)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or("The root filename is invalid.")?;
    let bibliography = format!("{stem}.bbl");
    if snapshot.join(&bibliography).exists() {
        fs::copy(
            files::safe_file(snapshot, &bibliography)?,
            work.join(format!("{job}.bbl")),
        )
        .map_err(|e| e.to_string())?;
    }
    // TeX4ht's RevTeX adapter covers these derived classes; revtex4-1 is routed to it as revtex4-2 is.
    // RevTeX with hyperref or xcolor ships a page while the document starts, before \default@color
    // exists, so both RevTeX classes provide it. AASTeX keeps its title producer, marked
    // as TeX4ht's title page without the page-title tag, which AASTeX's \@title cannot be written to.
    // AASTeX 7 sets sections through LaTeX's \@sect, never RevTeX's \@sect@ltx, so TeX4ht's LaTeX
    // hook is restored for it: the class steps counters without the title, style or short title
    // (its style opens a list and its short title would set a \label twice), then TeX4ht writes
    // the heading as the source spells it. The class names acknowledgments in lowercase because
    // it prints every section title in capitals.
    // Its footnote column switch would close a paragraph inside TeX4ht's note link.
    // TeX4ht sets amsart's subsections inside the paragraph that follows them, as amsart prints
    // them; they get TeX4ht's heading markup for LaTeX's subsections, as arXiv's HTML gives them.
    // MathML operators also need primitive protection during caption writes, limit operators such as
    // \max included, whose \:limits breaks when a caption is written to the aux file.
    // TeX4ht consumes one script token before expanding it. Collect the argument of math
    // fonts, text, operators and fractions first, including the second half of a combined script.
    // Prime exponents form one script, even during amsmath's measuring pass. Babel's
    // active apostrophe still needs its text handler and must survive language changes.
    // Sized delimiters are independent TeX atoms: bigl need not have a matching bigr.
    // Emit each as one fixed-size MathML operator instead of opening a row across its contents.
    // A document that ends in text leaves \if@noskipsec true, so RevTeX's final \clearpage would
    // open a paragraph after the closing html tag; the flag is cleared when the document ends.
    let wrapper = format!(
        r##"\PassOptionsToPackage{{xhtml,mathml,fn-in,charset=utf-8,html}}{{tex4ht}}
\PassOptionsToPackage{{tex4ht}}{{hyperref}}
\makeatletter
% The superscript branch of cite bypasses TeX4ht's linked \@citex.
\AddToHook{{package/cite/after}}{{%
\begingroup
\long\def\reserved@a{{\@ifnextchar[{{\@tempswatrue\@citex}}{{\@tempswafalse\@citew}}}}%
\expandafter\ifx\csname cite \endcsname\reserved@a
\endgroup
\expandafter\long\expandafter\def\csname cite \endcsname{{%
\@ifnextchar[{{\@tempswatrue\@citex}}{{\@tempswafalse
% cite's default \citeform is a long, empty macro. A paper can change it locally.
\begingroup\long\def\reserved@a{{}}%
\ifx\citeform\reserved@a\aftergroup\@firstoftwo
\else\aftergroup\@secondoftwo\fi
\endgroup{{\@citex[]}}{{\@citew}}}}}}%
\else\endgroup\fi}}
\AddToHook{{enddocument}}{{\global\@noskipsecfalse}}
\catcode`\:=11
\def\PaperTokFontScript#1#2#3{{#1{{#2{{#3}}}}}}
\def\PaperTokFractionScript#1#2#3#4{{#1{{#2{{#3}}{{#4}}}}}}
\def\PaperTokOperatorScript#1#2{{\@ifstar{{\PaperTokFontScript{{#1}}{{#2*}}}}{{\PaperTokFontScript{{#1}}{{#2}}}}}}
\def\PaperTokScript#1{{\def\PaperTokScriptNext{{#1}}\@ifnextchar\bgroup{{\PaperTokScriptNext}}{{\PaperTokScriptCheck}}}}
\begingroup\catcode`\:=12
\gdef\PaperTokScriptCheck{{%
\let\PaperTokScriptAction\PaperTokScriptNext
\@tfor\PaperTokCommand:=\mathsf\mathrm\mathbf\mathit\mathtt\mathcal\mathnormal\text\boldsymbol\mathbb\mathfrak\mathscr\textrm\textbf\textit\textsf\texttt\textsc\textup\textsl\textmd\textnormal\do{{%
\expandafter\ifx\PaperTokCommand\@let@token\def\PaperTokScriptAction{{\expandafter\PaperTokFontScript\expandafter{{\PaperTokScriptNext}}}}\fi}}%
\ifx\frac\@let@token\def\PaperTokScriptAction{{\expandafter\PaperTokFractionScript\expandafter{{\PaperTokScriptNext}}}}\fi%
\ifx\operatorname\@let@token\def\PaperTokScriptAction{{\expandafter\PaperTokOperatorScript\expandafter{{\PaperTokScriptNext}}}}\fi
\PaperTokScriptAction}}
\endgroup
\def\PaperTokScripts{{%
\let\PaperTokSup\S:p\def\S:p{{\PaperTokScript\PaperTokSup}}%
\let\PaperTokSub\S:b\def\S:b{{\PaperTokScript\PaperTokSub}}%
\let\PaperTokSupSub\SUP:SUB\def\SUP:SUB##1{{\PaperTokScript{{\PaperTokSupSub##1}}}}%
\let\PaperTokSubSup\SUB:SUP\def\SUB:SUP##1{{\PaperTokScript{{\PaperTokSubSup##1}}}}}}
\AddToHook{{begindocument/end}}{{\PaperTokScripts}}
\def\PaperTokPrime{{\def\PaperTokPrimes{{\prime}}\futurelet\PaperTokNext\PaperTokPrimeScan}}
\def\PaperTokPrimeScan{{\let\PaperTokNextAction\PaperTokPrimeFinish
\ifx'\PaperTokNext\let\PaperTokNextAction\PaperTokPrimeMore\else
\ifx\PaperTokActivePrime\PaperTokNext\let\PaperTokNextAction\PaperTokPrimeMore\else
\if\noexpand\PaperTokNext^\let\PaperTokNextAction\PaperTokPrimeExponent\fi\fi\fi\PaperTokNextAction}}
\def\PaperTokPrimeMore#1{{\expandafter\def\expandafter\PaperTokPrimes\expandafter{{\PaperTokPrimes\prime}}\futurelet\PaperTokNext\PaperTokPrimeScan}}
\def\PaperTokPrimeExponent#1{{\PaperTokScript\PaperTokPrimeExponentValue}}
\def\PaperTokPrimeExponentValue#1{{\expandafter\PaperTokPrimeEmit\expandafter{{\PaperTokPrimes#1}}}}
\def\PaperTokPrimeFinish{{\expandafter\PaperTokPrimeEmit\expandafter{{\PaperTokPrimes}}}}
\def\PaperTokPrimeEmit#1{{\csname SUB:prime\endcsname\sp{{\global\let\SUB:prime\:UnDef#1}}}}
\begingroup\catcode`\'=13
\gdef\PaperTokActivePrime{{\ifmmode\expandafter\PaperTokPrime\else\expandafter\PaperTokTextPrime\fi}}
\gdef\PaperTokPrimeSetup{{\ifx'\PaperTokActivePrime\else\let\PaperTokTextPrime'\fi\let'\PaperTokActivePrime\let\active@math@prime\PaperTokActivePrime\Configure{{afterSUB}}{{'}}{{\def\SUB:prime{{\SUB:SUP}}}}}}
\endgroup
\AddToHook{{begindocument/end}}{{\PaperTokPrimeSetup\ifdefined\AddBabelHook\AddBabelHook{{papertok-primes}}{{afterextras}}{{\PaperTokPrimeSetup}}\fi}}
\def\PaperTokDelimiter#1#2#3#4#5{{%
\Configure{{#1}}{{\bgroup\Configure{{#2}}{{}}{{}}{{}}{{}}%
\Configure{{#3}}{{*}}{{<mo #5 stretchy="false" mathsize="#4">}}{{</mo>}}{{\Configure{{#3}}{{}}{{}}{{}}{{}}}}}}{{\egroup}}}}
\AddToHook{{begindocument/end}}{{%
\PaperTokDelimiter{{bigl}}{{big}}{{mathopen}}{{1.19em}}{{fence="true"}}\PaperTokDelimiter{{bigr}}{{big}}{{mathclose}}{{1.19em}}{{fence="true"}}%
\PaperTokDelimiter{{Bigl}}{{Big}}{{mathopen}}{{1.61em}}{{fence="true"}}\PaperTokDelimiter{{Bigr}}{{Big}}{{mathclose}}{{1.61em}}{{fence="true"}}%
\PaperTokDelimiter{{biggl}}{{bigg}}{{mathopen}}{{2.03em}}{{fence="true"}}\PaperTokDelimiter{{biggr}}{{bigg}}{{mathclose}}{{2.03em}}{{fence="true"}}%
\PaperTokDelimiter{{Biggl}}{{Bigg}}{{mathopen}}{{2.45em}}{{fence="true"}}\PaperTokDelimiter{{Biggr}}{{Bigg}}{{mathclose}}{{2.45em}}{{fence="true"}}%
\PaperTokDelimiter{{bigm}}{{big}}{{mathrel}}{{1.19em}}{{fence="false" form="infix"}}\PaperTokDelimiter{{Bigm}}{{Big}}{{mathrel}}{{1.61em}}{{fence="false" form="infix"}}%
\PaperTokDelimiter{{biggm}}{{bigg}}{{mathrel}}{{2.03em}}{{fence="false" form="infix"}}\PaperTokDelimiter{{Biggm}}{{Bigg}}{{mathrel}}{{2.45em}}{{fence="false" form="infix"}}}}
\def\PaperTokAASTeXStructure{{%
\Configure{{maketitle}}{{\ifvmode\IgnorePar\fi\EndP\HCode{{<div class="maketitle">}}\par\ShowPar}}{{\ifvmode\IgnorePar\fi\EndP\HCode{{</div>}}}}{{}}{{}}%
\def\titleblock@produce{{\a:mktl\PaperTokTitleBlock\b:mktl\par}}%
\ifx\no@sect@ltx\@undefined\Configure{{@sec @ssect}}{{\let\sv:Sc\:Sc\let\sv:sect\@sect\let\sv:ssect\@ssect\let\:Sc\:gobble
\def\@sect####1####2####3####4####5####6[####7]####8{{\let\@sect\no@sect\xdef\c:secnumdepth{{####2}}%
{{\SkipRefstepAnchor\let\addcontentsline\:gobbleIII\let\mark\:gobble\let\@hangfrom\@gobbletwo\no@sect{{####1}}{{####2}}{{####3}}{{####4}}{{####5}}{{}}[]{{}}}}%
\let\:Sc\sv:Sc\let\@sect\sv:sect\let\@ssect\sv:ssect\HtmlEnv\Toc:Title{{####7}}\csname no:##1\endcsname{{####8}}}}%
\def\@ssect####1####2####3####4####5{{\let\@ssect\no@ssect
{{\let\addcontentsline\:gobbleIII\let\@hangfrom\@gobbletwo\no@ssect{{####1}}{{####2}}{{####3}}{{}}{{}}}}%
\let\:Sc\sv:Sc\let\@sect\sv:sect\let\@ssect\sv:ssect\HtmlEnv\csname :like##1\endcsname{{####5}}}}%
\IgnorePar}}\fi
\def\acknowledgments{{\@ifnextchar[\@acknowledgments{{\@acknowledgments[Acknowledgments]}}}}%
\def\acknowledgements{{\@ifnextchar[\@acknowledgements{{\@acknowledgements[Acknowledgements]}}}}}}
\def\PaperTokAMSHeadings{{%
\Configure{{subsection}}{{}}{{}}{{\ifvmode\IgnorePar\fi\EndP\bgroup\IgnorePar\HCode{{<h4 class="subsectionHead"\a:LRdir>}}\TitleMark\space\HtmlParOff}}{{\HCode{{</h4>}}\HtmlParOn\IgnoreIndent\egroup\par\ShowPar}}%
\Configure{{subsubsection}}{{}}{{}}{{\ifvmode\IgnorePar\fi\EndP\bgroup\IgnorePar\HCode{{<h5 class="subsubsectionHead"\a:LRdir>}}\TitleMark\space\HtmlParOff}}{{\HCode{{</h5>}}\HtmlParOn\IgnoreIndent\egroup\par\ShowPar}}}}
\catcode`\:=12
\def\PaperTokRevTeX{{\@addtofilelist{{revtex4.cls}}\providecommand\default@color{{ Black}}}}
\g@addto@macro\@documentclasshook{{%
\@ifclassloaded{{aastex701}}{{%
\let\PaperTokTitleBlock\titleblock@produce
\let\PaperTokSubsectionPrefix\p@subsection\let\PaperTokSubsubsectionPrefix\p@subsubsection\let\PaperTokParagraphPrefix\p@paragraph
\@addtofilelist{{revtex4.cls}}\AddToHook{{begindocument/end}}{{\PaperTokAASTeXStructure\let\p@subsection\PaperTokSubsectionPrefix\let\p@subsubsection\PaperTokSubsubsectionPrefix\let\p@paragraph\PaperTokParagraphPrefix}}%
\AddToHook{{begindocument/end}}{{\let\PaperTokFootnoteText\@makefntext\def\@makefntext{{\let\onecolumngrid\relax\PaperTokFootnoteText}}}}%
}}{{\@ifclassloaded{{revtex4-2}}{{\PaperTokRevTeX}}{{\@ifclassloaded{{revtex4-1}}{{\PaperTokRevTeX}}{{\@ifclassloaded{{amsart}}{{\AddToHook{{begindocument/end}}{{\PaperTokAMSHeadings}}}}{{}}}}}}}}%
\RequirePackage[xhtml,mathml,fn-in,charset=utf-8,html]{{tex4ht}}}}
\def\PaperTokProtectOperator#1{{\expandafter\let\csname PaperTokOperator:\string#1\endcsname#1\protected\edef#1{{\expandafter\noexpand\csname PaperTokOperator:\string#1\endcsname}}}}
\AddToHook{{begindocument/end}}{{\@for\PaperTokOperator:=log,lg,ln,sin,arcsin,sinh,cos,arccos,cosh,tan,arctan,tanh,cot,coth,sec,csc,arg,ker,dim,hom,exp,deg,max,min,sup,inf,lim,liminf,limsup,det,gcd,Pr\do{{\expandafter\PaperTokProtectOperator\csname\PaperTokOperator\endcsname}}}}
\makeatother
\AddToHook{{begindocument/end}}{{\ifdefined\PaperTokPassage\renewcommand{{\PaperTokPassage}}[2]{{\HCode{{<span data-papertok-passage="#1" data-papertok-color="\csname PaperTokColor:#1\endcsname">}}#2\HCode{{</span>}}}}\fi}}
\input{{"./{document}"}}
"##
    );
    fs::write(work.join(format!("{job}.tex")), wrapper).map_err(|e| e.to_string())?;
    let env = staging.join("trusted-fonts.env");
    fs::write(
        &env,
        "i%%~/tex4ht/ht-fonts/alias/!\ni%%~/tex4ht/ht-fonts/unicode/!\n",
    )
    .map_err(|e| e.to_string())?;
    // TeX4ht's LaTeX pass and its tex4ht pass fail on packages it cannot convert.
    // The log is read now, before the staging folder is removed.
    let template = |failure: RunFailure| match failure {
        RunFailure::Exit => ConversionFailure {
            message: String::from(failure),
            template: true,
            detail: files::safe_file(&work, &format!("{job}.log"))
                .and_then(|log| files::read_bytes(&log, LOG_LIMIT))
                .ok()
                .and_then(|log| compile::tex_error(&String::from_utf8_lossy(&log))),
        },
        failure => String::from(failure).into(),
    };
    let args = [
        "-no-shell-escape".into(),
        "-no-parse-first-line".into(),
        "-halt-on-error".into(),
        "-interaction=nonstopmode".into(),
        format!("-jobname={job}"),
        format!("./{job}.tex"),
    ];
    for pass in 0..3 {
        run(&staging, &work, &work, "latex", &args, started, stop).map_err(template)?;
        if pass == 0 {
            compile::bibliography(&staging, &work, &work, &job, started, stop)?;
        }
    }
    let latex_log = String::from_utf8_lossy(&files::read_bytes(
        &files::safe_file(&work, &format!("{job}.log"))?,
        LOG_LIMIT,
    )?)
    .split_whitespace()
    .collect::<Vec<_>>()
    .join(" ");
    let missing_bibliography = latex_log
        .replace(' ', "")
        .contains(&format!("Nofile{job}.bbl."));
    let empty_notes_bibliography = if missing_bibliography {
        let auxiliary =
            files::read_bytes(&files::safe_file(&work, &format!("{job}.aux"))?, LOG_LIMIT)?;
        let auxiliary = String::from_utf8_lossy(&auxiliary);
        // RevTeX checks its automatic notes bibliography even when no notes are cited.
        !auxiliary.contains("\\citation{")
            && auxiliary
                .lines()
                .filter(|line| line.starts_with("\\bibdata{"))
                .eq([format!("\\bibdata{{{job}Notes}}")])
    } else {
        false
    };
    if (missing_bibliography && !empty_notes_bibliography)
        || latex_log.contains("There were undefined references.")
        || latex_log.contains("There were undefined citations.")
    {
        return Err("Reader references or the bibliography could not be resolved. Include the compiled .bbl file with this source, check its references and rebuild.".into());
    }
    // macOS runs TeX4ht under a sandbox; tests check the specials too, on real papers' DVI.
    if cfg!(any(not(target_os = "macos"), test)) {
        let dvi = files::safe_file(&work, &format!("{job}.dvi"))?;
        tex_tools::check_specials(&files::read_bytes(&dvi, OUTPUT_LIMIT)?)?;
    }
    run(
        &staging,
        &work,
        &work,
        "tex4ht",
        &[
            job.clone(),
            format!("-e{}", tex_tools::tex_path(&env)?),
            "-utf8".into(),
        ],
        started,
        stop,
    )
    .map_err(template)?;
    files::validate_tree(&work)?;
    let mut html = String::from_utf8(files::read_bytes(
        &files::safe_file(&work, &format!("{job}.html"))?,
        TEXT_LIMIT as u64,
    )?)
    .map_err(|_| {
        "The converted reader text is not UTF-8. Check the source encoding and rebuild."
    })?;
    html = literal_stray_ampersands(html);
    for color in ["yellow", "teal", "sky", "violet", "rose"] {
        html = html.replace(
            &format!("data-papertok-color=\"PaperTok{color}\""),
            &format!("data-papertok-color=\"{color}\""),
        );
    }
    let log = String::from_utf8_lossy(&files::read_bytes(
        &files::safe_file(&work, &format!("{job}.lg"))?,
        LOG_LIMIT,
    )?)
    .into_owned();
    let mut assets = Vec::new();
    let mut drawing_sizes = BTreeMap::new();
    for path in images(&html)? {
        let file = if let Ok(file) = files::safe_file(snapshot, &path) {
            file
        } else if let Some(original) = pdf_mapping(&log, &path) {
            files::safe_file(snapshot, &original)?
        } else if let Some(page) = image_page(&log, &job, &path) {
            let (pdf, size) = figure_pdf(&staging, &work, &job, page, started, stop)?;
            drawing_sizes.insert(path.clone(), size);
            pdf
        } else {
            files::safe_file(&work, &path).map_err(|_| format!("Reader figure {path} could not be converted. Use a PNG, JPEG or PDF figure and rebuild."))?
        };
        let bytes = files::read_bytes(&file, ASSET_LIMIT)?;
        let mime = media_type(&bytes).ok_or("A reader figure uses an unsupported format. Use PNG, JPEG, GIF, WebP or PDF and rebuild.")?;
        assets.push(DocumentAsset {
            path,
            mime_type: mime.into(),
            base64: STANDARD.encode(bytes),
        });
    }
    let mut result = Document { html, assets };
    if !drawing_sizes.is_empty() {
        add_drawing_sizes(&mut result, &drawing_sizes).map_err(|message| ConversionFailure {
            message,
            template: true,
            detail: None,
        })?;
    }
    if let Err(message) = validate(&result) {
        // Markup TeX4ht produced but the Reader cannot parse comes from the template.
        let template = validate_markup(&result.html).is_err();
        return Err(ConversionFailure {
            message,
            template,
            detail: None,
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_tex4ht_tool_or_package_is_not_a_template_refusal() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let staging = platform::canonicalize(staged.path()).unwrap();
        let work = staging.join("source");
        files::private_dir(&work).unwrap();
        files::private_dir(&staging.join("home")).unwrap();
        let missing = "papertok-missing-tool";
        // Run under macOS's sandbox, a missing executable ends like a failed pass.
        #[cfg(target_os = "macos")]
        assert!(matches!(
            run(
                &staging,
                &work,
                &work,
                missing,
                &[],
                Instant::now(),
                &|| false
            ),
            Err(RunFailure::Exit)
        ));
        let tools = [TEX4HT_TOOLS[0], missing];
        for (tools, package) in [
            (&tools[..], "tex4ht.sty"),
            (&TEX4HT_TOOLS[..], "papertok-missing-package.sty"),
        ] {
            let failure =
                require_tex4ht(&staging, &work, tools, package, Instant::now(), &|| false)
                    .err()
                    .unwrap_or_else(|| panic!("{package} was found"));
            assert!(!failure.template, "{package}");
            assert_eq!(failure.message, NOT_INSTALLED);
        }
        assert!(require_tex4ht(
            &staging,
            &work,
            &TEX4HT_TOOLS,
            "tex4ht.sty",
            Instant::now(),
            &|| false
        )
        .is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sandbox_confines_writes_to_staging() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let staging = platform::canonicalize(staged.path()).unwrap();
        let write = |target: &Path| {
            tex_tools::command(&staging, Path::new("/bin/sh"))
                .args(["-c", "echo x > \"$1\"", "sh"])
                .arg(target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap()
        };
        let escaped = outside.path().join("out.txt");
        assert!(!write(&escaped).success());
        assert!(!escaped.exists());
        let inside = staging.join("in.txt");
        assert!(write(&inside).success());
        assert_eq!(fs::read_to_string(&inside).unwrap(), "x\n");
    }

    #[test]
    fn converts_math_sans_serif_scripts_without_outer_braces() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let source = r"\documentclass{revtex4-2}\usepackage{amsmath}
\begin{document}\begin{equation}\begin{aligned}
W^\mathsf{T}_i &= X_{i}^{\mathsf{T}} + Y_\mathsf{R}^2
\end{aligned}\end{equation}\end{document}";
        fs::write(project.path().join("main.tex"), source).unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let labels = document
            .descendants()
            .filter(|node| node.attribute("mathvariant") == Some("sans-serif"))
            .map(|node| {
                node.descendants()
                    .filter(|part| part.is_text())
                    .filter_map(|part| part.text())
                    .collect::<String>()
                    .trim()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(labels, ["T", "T", "R"]);
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            source
        );
    }

    #[test]
    fn converts_unbraced_font_text_and_operator_scripts() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let source = r"\documentclass{article}\usepackage{amsmath,amssymb,mathrsfs}
\begin{document}
$A^\mathrm{T}$. $B^\mathbf{R}$. $C^\mathit{S}$. $D_\mathrm{max}$.
$E^\text{label}$. $F^\operatorname{rank}$. $G^\mathtt{T}$. $H^\mathcal{F}$.
$I^\mathsf{T}_\mathrm{max}$. $J_\text{enc}^\mathbf{T}$.
$K'^\mathrm{T}_\text{enc}$. $L_\mathrm{min}^\operatorname{rank}$.
$M^ \mathrm{T}$. $N^\operatorname*{lim}$. $P^\alpha{q}$.
$Q^{\mathrm{T}+\mathbf{R}}_\mathsf{max}$.
$R^\mathnormal{a}$. $S^\boldsymbol{b}$. $T^\mathbb{R}$. $U^\mathfrak{g}$.
$T_\textrm{eff}$. $A^\textbf{a}$. $B_\textit{b}$. $C^\textnormal{c}$.
$D_\textsf{d}$. $E^\texttt{e}$. $F_\textsc{f}$. $G^\textup{g}$.
$H_\textsl{h}$. $I^\textmd{i}$. $J_\mathscr{L}$. $K_\textrm{eff}^\textbf{T}$.
\end{document}";
        fs::write(project.path().join("main.tex"), source).unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let scripts = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "msup" | "msub" | "msubsup"))
            .map(|node| {
                (
                    node.tag_name().name(),
                    node.children()
                        .filter(|part| part.is_element())
                        .map(|part| {
                            part.descendants()
                                .filter(|text| text.is_text())
                                .filter_map(|text| text.text())
                                .collect::<String>()
                                .split_whitespace()
                                .collect::<String>()
                        })
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>();
        let expected = [
            ("msup", vec!["A", "T"]),
            ("msup", vec!["B", "R"]),
            ("msup", vec!["C", "S"]),
            ("msub", vec!["D", "max"]),
            ("msup", vec!["E", "label"]),
            ("msup", vec!["F", "rank\u{2061}"]),
            ("msup", vec!["G", "T"]),
            ("msup", vec!["H", "F"]),
            ("msubsup", vec!["I", "max", "T"]),
            ("msubsup", vec!["J", "enc", "T"]),
            ("msubsup", vec!["K", "enc", "′T"]),
            ("msubsup", vec!["L", "min", "rank\u{2061}"]),
            ("msup", vec!["M", "T"]),
            ("msup", vec!["N", "lim\u{2061}"]),
            ("msup", vec!["P", "α"]),
            ("msubsup", vec!["Q", "max", "T+R"]),
            ("msup", vec!["R", "a"]),
            ("msup", vec!["S", "b"]),
            ("msup", vec!["T", "ℝ"]),
            ("msup", vec!["U", "𝔤"]),
            ("msub", vec!["T", "eﬀ"]),
            ("msup", vec!["A", "a"]),
            ("msub", vec!["B", "b"]),
            ("msup", vec!["C", "c"]),
            ("msub", vec!["D", "d"]),
            ("msup", vec!["E", "e"]),
            ("msub", vec!["F", "f"]),
            ("msup", vec!["G", "g"]),
            ("msub", vec!["H", "h"]),
            ("msup", vec!["I", "i"]),
            ("msub", vec!["J", "ℒ"]),
            ("msubsup", vec!["K", "eﬀ", "T"]),
        ];
        assert_eq!(scripts.len(), expected.len());
        for (actual, expected) in scripts.iter().zip(expected) {
            assert_eq!(actual.0, expected.0);
            assert_eq!(actual.1, expected.1);
        }
        let text = document
            .descendants()
            .filter(|node| node.is_text())
            .filter_map(|node| node.text())
            .collect::<String>();
        assert!(
            text.contains('q'),
            "A symbol script must not consume the next group"
        );
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            source
        );
    }

    #[test]
    fn converts_unbraced_fractions_as_complete_script_arguments() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let source = r"\documentclass{article}\usepackage{amsmath}
\begin{document}
$e^\frac{x}{2}$. $y_\frac{1}{2}^\frac{a}{b}$. $z'^{\frac{3}{4}}_i$.
$w^\frac12$. $x^{\dfrac{c}{d}}$.
The aligned expressions follow.
\begin{align*}u^\frac{m}{n}_\textrm{eff} &= v_\frac{r}{s}^{\tfrac{t}{u}}\end{align*}
The expressions end here.\end{document}";
        fs::write(project.path().join("main.tex"), source).unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let parts = |node: roxmltree::Node<'_, '_>| {
            node.children()
                .filter(|part| part.is_element())
                .map(|part| {
                    part.descendants()
                        .filter(|text| text.is_text())
                        .filter_map(|text| text.text())
                        .collect::<String>()
                        .split_whitespace()
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
        };
        let fractions = document
            .descendants()
            .filter(|node| node.has_tag_name("mfrac"))
            .map(parts)
            .collect::<Vec<_>>();
        assert_eq!(
            fractions,
            [
                vec!["x", "2"],
                vec!["1", "2"],
                vec!["a", "b"],
                vec!["3", "4"],
                vec!["1", "2"],
                vec!["c", "d"],
                vec!["m", "n"],
                vec!["r", "s"],
                vec!["t", "u"],
            ]
        );
        let scripts = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "msup" | "msub" | "msubsup"))
            .map(parts)
            .collect::<Vec<_>>();
        assert_eq!(
            scripts,
            [
                vec!["e", "x2"],
                vec!["y", "12", "ab"],
                vec!["z", "i", "′34"],
                vec!["w", "12"],
                vec!["x", "cd"],
                vec!["u", "eﬀ", "mn"],
                vec!["v", "rs", "tu"],
            ]
        );
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            source
        );
    }

    #[test]
    fn preserves_babel_active_acute_text_and_math_primes_across_languages() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let source = r"\documentclass{article}
\usepackage[english,spanish,activeacute]{babel}\usepackage{amsmath}
\begin{document}
Canci'on, 'arbol y ni'no. $f'(x)$ y $y'^{2}$ y $z''^3_i$ y $a_j'$.
\selectlanguage{english}The author's model: $g'^2$.
\selectlanguage{spanish}Canci'on: $h''^4$.
\begin{align*}
u'^\mathrm{T}_\text{enc} &= v''^2 + w_k'
\end{align*}
La canci'on termina.\end{document}";
        fs::write(project.path().join("main.tex"), source).unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text = document
            .descendants()
            .filter(|node| node.is_text())
            .filter_map(|node| node.text())
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(text.contains("Canción, árbol y niño."), "{text}");
        assert!(text.contains("The author’s model:"), "{text}");
        assert!(text.contains("La canción termina."), "{text}");
        let scripts = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "msup" | "msub" | "msubsup"))
            .map(|node| {
                node.children()
                    .filter(|part| part.is_element())
                    .map(|part| {
                        part.descendants()
                            .filter(|text| text.is_text())
                            .filter_map(|text| text.text())
                            .collect::<String>()
                            .split_whitespace()
                            .collect::<String>()
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            scripts,
            [
                vec!["f", "′"],
                vec!["y", "′2"],
                vec!["z", "i", "′′3"],
                vec!["a", "j", "′"],
                vec!["g", "′2"],
                vec!["h", "′′4"],
                vec!["u", "enc", "′T"],
                vec!["v", "′′2"],
                vec!["w", "k", "′"],
            ]
        );
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            source
        );
    }

    #[test]
    fn converts_math_primes_with_exponents_and_subscripts_in_alignments() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{revtex4-2}\usepackage{amsmath}
\begin{document}A primed operator follows.
\begin{align*}
U'^{(d,2)}_{\text{enc}} &= \tau^{a'^2+b''^3}+x_i'+z''' \\
V'_{j} &= y'^{k}_j
\end{align*}
The expression ends here.\end{document}",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let scripts = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "msup" | "msubsup"))
            .collect::<Vec<_>>();
        for script in &scripts {
            assert_eq!(
                script.children().filter(|node| node.is_element()).count(),
                if script.has_tag_name("msup") { 2 } else { 3 },
                "{}",
                result.html
            );
        }
        let combined = scripts
            .iter()
            .filter(|node| node.has_tag_name("msubsup"))
            .map(|node| {
                node.children()
                    .filter(|part| part.is_element())
                    .map(|part| {
                        part.descendants()
                            .filter(|text| text.is_text())
                            .filter_map(|text| text.text())
                            .collect::<String>()
                            .split_whitespace()
                            .collect::<String>()
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        for expected in [
            vec!["U", "enc", "′(d,2)"],
            vec!["x", "i", "′"],
            vec!["y", "j", "′k"],
        ] {
            assert!(
                combined.iter().any(|actual| actual == &expected),
                "{combined:?}"
            );
        }
    }

    #[test]
    fn converts_math_delimiters_sized_independently_of_their_partner() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("main.tex"), r"\documentclass{article}\usepackage{amsmath}
\begin{document}$\bigl(x)$. $(y\bigr)$. $\Bigl(z\Bigr)$. $\biggl[u]$. $[v\biggr]$. $\Biggl\{w\Biggr\}$.
$\bigl(\dfrac{\dfrac{a}{b}}{\dfrac{c}{d}}\bigr)$.
$P(A\bigm|B)$. $a\Bigm|\dfrac{b}{c}$. $a\biggm|\dfrac{b}{c}$. $a\Biggm|\dfrac{b}{c}$.
$\left(\dfrac{\dfrac{a}{b}}{\dfrac{c}{d}}\right)$.\end{document}").unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let sized = document
            .descendants()
            .filter(|node| node.has_tag_name("mo") && node.attribute("mathsize").is_some())
            .collect::<Vec<_>>();
        assert_eq!(
            sized
                .iter()
                .map(|node| node.text().unwrap_or_default().trim())
                .collect::<Vec<_>>(),
            ["(", ")", "(", ")", "[", "]", "{", "}", "(", ")", "|", "|", "|", "|"]
        );
        assert!(sized
            .iter()
            .all(|node| node.attribute("stretchy") == Some("false")));
        for operator in &sized[..10] {
            assert_eq!(operator.attribute("fence"), Some("true"));
        }
        for operator in &sized[10..] {
            assert_eq!(operator.attribute("fence"), Some("false"));
            assert_eq!(operator.attribute("form"), Some("infix"));
        }
        let automatic = document
            .descendants()
            .filter(|node| {
                node.has_tag_name("mo")
                    && node.attribute("form") == Some("prefix")
                    && node.text() == Some("(")
            })
            .collect::<Vec<_>>();
        assert_eq!(automatic.len(), 1);
        assert_ne!(automatic[0].attribute("stretchy"), Some("false"));
    }

    #[test]
    fn accepts_tex4ht_doctype_and_namespaced_math_without_external_resolution() {
        assert_eq!(
            validate(&Document {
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
    fn keeps_an_ampersand_that_begins_no_reference_in_picture_text_as_literal_text() {
        // The ends of the two `alt` texts TeX4ht gathered from TikZ pictures in 2611.40777.
        let html = literal_stray_ampersands(
            "<html><body><p><img src=\"a.svg\" alt=\"c\u{2032}e\u{22c5}e&#x0028c t\u{2032}ehe edge\" />\n<img src=\"b.svg\" alt=\"\u{03c0}rj:n0ed v i &#x2208etssrthee2exndt d\" /> A &amp; B &#40;</p></body></html>".into(),
        );
        assert_eq!(
            validate(&Document {
                html: html.clone(),
                assets: vec![],
            }),
            Ok(())
        );
        let document = parse(&html);
        let alternatives = document
            .descendants()
            .filter_map(|node| node.attribute("alt"))
            .collect::<Vec<_>>();
        assert_eq!(
            alternatives,
            [
                "c\u{2032}e\u{22c5}e&#x0028c t\u{2032}ehe edge",
                "\u{03c0}rj:n0ed v i &#x2208etssrthee2exndt d"
            ]
        );
        assert!(document
            .descendants()
            .any(|node| node.text() == Some(" A & B (")));
    }

    #[test]
    fn converts_an_attribute_whose_reference_lost_its_semicolon() {
        let reader = convert_source(
            "\\documentclass{article}\\begin{document}Text \\HCode{<span title=\"e&\\#x0028c t\">kept</span>} end.\\end{document}",
        )
        .unwrap();
        let document = parse(&reader.html);
        assert!(document
            .descendants()
            .any(|node| node.attribute("title") == Some("e&#x0028c t")));
        assert!(page_text(&reader.html).contains("kept"));
    }

    #[test]
    fn refuses_a_reference_without_its_semicolon_in_the_text_of_the_paper() {
        for html in [
            "<html><body><p>d i &#x2208etss</p></body></html>",
            "<html><body><p title=\"a > b & c\">Text</p></body></html>",
        ] {
            assert_eq!(literal_stray_ampersands(html.into()), html);
            assert!(validate(&Document {
                html: html.into(),
                assets: vec![],
            })
            .is_err());
        }
    }

    #[test]
    fn leaves_entity_declarations_unparsed_for_the_validator() {
        let html = "<!DOCTYPE html [<!ENTITY a \"ok\">]><html><body><p title=\"&a; & t\">Text</p></body></html>";
        assert_eq!(literal_stray_ampersands(html.into()), html);
    }

    #[test]
    fn leaves_whole_references_xml_refuses_for_the_validator() {
        for html in [
            "<html><body><p title=\"&#x1;\">Text</p></body></html>",
            "<html><body><p title=\"Unknown &notdeclared;\">Text</p></body></html>",
        ] {
            assert_eq!(literal_stray_ampersands(html.into()), html);
            assert!(validate(&Document {
                html: html.into(),
                assets: vec![],
            })
            .is_err());
        }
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
            validate(&Document {
                html,
                assets: vec![],
            }),
            Ok(())
        );
    }

    #[test]
    fn reader_body_excludes_metadata_and_keeps_standalone_scientific_blocks() {
        let check = |body: &str| {
            validate(&Document {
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
            let result = validate(&Document {
                html: html.into(),
                assets: vec![],
            });
            assert!(result.is_err(), "accepted broken markup: {html}");
        }
    }

    #[test]
    fn preserves_aastex_scientific_footnotes_as_readable_xhtml() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        // AASTeX 7 starts its footnote formatter by changing the column grid.
        fs::write(
            project.path().join("aastex701.cls"),
            r"\ProvidesClass{aastex701}
\LoadClass[nofootinbib]{revtex4-2}
\def\titleblock@produce{\par Class-specific title: \@title\par}
\def\@makefntext#1{%
\@ifnum{\pagegrid@col=\@ne}{\onecolumngrid}{}%
\leavevmode\@hangfrom{\hb@xt@3mm{\hss\@makefnmark}~}#1}",
        )
        .unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{aastex701}
\begin{document}Texto traducido\footnote{Required scientific note.}.
\bibliographystyle{plain}\end{document}",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        assert!(result.html.contains("Texto traducido"));
        assert!(result
            .html
            .replace('ﬁ', "fi")
            .contains("Required scientific note."));
    }

    #[test]
    fn converts_revtex_without_citations_or_bibliography() {
        for style in ["", r"\bibliographystyle{plain}"] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            fs::write(
                project.path().join("main.tex"),
                format!(r"\documentclass{{revtex4-2}}\begin{{document}}Result without citations.{style}\end{{document}}"),
            )
            .unwrap();
            let result = convert(project.path(), "main.tex")
                .unwrap_or_else(|error| panic!("style {style:?}: {error}"));
            assert!(result.html.contains("Result without citations."));
        }
    }

    #[test]
    fn preserves_revtex_notes_without_an_explicit_bibliography() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{revtex4-2}\begin{document}Result with a note\footnote{Required note text.}.\bibliographystyle{plain}\end{document}",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        assert!(
            result.html.contains("Required note text."),
            "{}",
            result.html
        );
    }

    #[test]
    fn revtex_empty_notes_do_not_hide_missing_references_or_bibliographies() {
        for content in [
            r"An unresolved reference \ref{missing}.",
            r"An unresolved citation \cite{missing}.",
            r"An explicit bibliography \bibliography{missing}.",
            r"An explicitly included reference \nocite{missing}.",
        ] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            fs::write(
                project.path().join("main.tex"),
                format!(r"\documentclass{{revtex4-2}}\begin{{document}}{content}\bibliographystyle{{plain}}\end{{document}}"),
            )
            .unwrap();
            let error = convert(project.path(), "main.tex")
                .err()
                .unwrap_or_else(|| panic!("accepted {content}"));
            assert!(error.contains("bibliography"), "{content}: {error}");
        }
    }

    #[test]
    fn converts_superscript_citations_to_bibliography_links() {
        let doc = convert_source(
            r"\documentclass{article}
\usepackage[superscript,biblabel]{cite}
\begin{document}Evidence \cite{first,second}. Compare \cite[p.~3]{second}.
\begin{thebibliography}{2}\bibitem{first}A.\bibitem{second}B.\end{thebibliography}\end{document}",
        )
        .unwrap();
        let xml = parse(&doc.html);
        let cited: Vec<_> = xml
            .descendants()
            .filter_map(|node| node.attribute("href"))
            .filter(|href| href.starts_with("#X"))
            .collect();
        assert_eq!(cited, ["#Xfirst", "#Xsecond", "#Xsecond"]);
        let note = xml
            .descendants()
            .rfind(|node| node.attribute("href") == Some("#Xsecond"))
            .unwrap()
            .parent_element()
            .unwrap();
        let text: String = note
            .descendants()
            .filter(|node| node.is_text())
            .filter_map(|node| node.text())
            .collect();
        assert_eq!(
            text.split_whitespace().collect::<Vec<_>>().join(" "),
            "[2, p. 3]"
        );
    }

    #[test]
    fn plain_cite_preserves_a_class_private_command() {
        let doc = convert_source(
            r"\documentclass{article}
\makeatletter\def\@citew#1{\textit{#1}}\newcommand\workword[1]{\@citew{#1}}\makeatother
\usepackage{cite}\begin{document}\workword{Ordinary}.\end{document}",
        )
        .unwrap();
        assert!(page_text(&doc.html).contains("Ordinary."));
        assert!(!parse(&doc.html).descendants().any(|n| n
            .attribute("href")
            .is_some_and(|href| href.starts_with("#X"))));
    }

    #[test]
    fn class_super_option_uses_the_linked_citation_writer() {
        let doc = convert_source(r"\documentclass[super]{article}\usepackage{cite}
\begin{document}Evidence \cite{ref}.\begin{thebibliography}{1}\bibitem{ref}A.\end{thebibliography}\end{document}").unwrap();
        assert!(parse(&doc.html)
            .descendants()
            .any(|n| n.attribute("href") == Some("#Xref")));
    }

    #[test]
    fn plain_cite_preserves_a_paper_command_named_like_the_dispatcher_probe() {
        let doc = convert_source(
            r"\documentclass{article}
\newcommand{\PaperTokSuperscriptCite}{Calibration}\usepackage{cite}
\begin{document}Start \PaperTokSuperscriptCite. End.\end{document}",
        )
        .unwrap();
        assert!(page_text(&doc.html).contains("Start Calibration. End."));
    }

    #[test]
    fn superscript_cite_uses_the_formatter_in_scope_at_each_citation() {
        let doc = convert_source(
            r"\documentclass{article}\usepackage[super]{cite}
\begin{document}Before \cite{a}. {\renewcommand\citeform[1]{S#1}Custom \cite{a}.} After \cite{a}.
\begin{thebibliography}{1}\bibitem{a}One.\end{thebibliography}\end{document}",
        )
        .unwrap();
        let xml = parse(&doc.html);
        let paragraph = xml.descendants().find(|n| n.has_tag_name("p")).unwrap();
        let marks: Vec<_> = paragraph
            .descendants()
            .filter(|n| n.has_tag_name("math") || n.attribute("href") == Some("#Xa"))
            .map(|n| {
                n.descendants()
                    .filter(|part| part.is_text())
                    .filter_map(|part| part.text())
                    .collect::<String>()
                    .trim()
                    .to_owned()
            })
            .collect();
        assert_eq!(marks, ["1", "S1", "1"]);
        assert_eq!(
            paragraph
                .descendants()
                .filter(|n| n.attribute("href") == Some("#Xa"))
                .count(),
            2
        );
    }

    #[test]
    fn drawing_dimensions_use_only_unnamespaced_image_attributes() {
        let mut doc = Document {
            html: r#"<html xmlns:x="urn:custom"><body><img x:src="drawing.pdf" src="shape.pdf"/><img x:src="drawing.pdf"/><img x:width="5" x:height="9" src="drawing.pdf"/></body></html>"#.into(),
            assets: vec![],
        };
        let sizes = BTreeMap::from([("drawing.pdf".to_owned(), (74, 37))]);
        add_drawing_sizes(&mut doc, &sizes).unwrap();
        let xml = parse(&doc.html);
        let dims: Vec<_> = xml
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .map(|image| {
                let plain = |name| {
                    image
                        .attributes()
                        .find(|a| a.namespace().is_none() && a.name() == name)
                        .map(|a| a.value())
                };
                (plain("width"), plain("height"))
            })
            .collect();
        assert_eq!(dims, [(None, None), (None, None), (Some("74"), Some("37"))]);
    }

    #[test]
    fn drawing_dimensions_preserve_a_valid_document_at_the_html_limit() {
        let mut html = "<html><body><img src=\"drawing.pdf\"/><!--".to_owned();
        let end = "--></body></html>";
        html.push_str(&"x".repeat(TEXT_LIMIT - html.len() - end.len()));
        html.push_str(end);
        let mut doc = Document {
            html,
            assets: vec![],
        };
        let sizes = BTreeMap::from([("drawing.pdf".to_owned(), (74, 37))]);
        add_drawing_sizes(&mut doc, &sizes).unwrap();
        assert_eq!(doc.html.len(), TEXT_LIMIT);
        assert!(parse(&doc.html).descendants().any(|n| n.has_tag_name("img")
            && !n.has_attribute("width")
            && !n.has_attribute("height")));
        validate(&doc).unwrap();
    }

    #[test]
    fn drawing_dimensions_preserve_a_valid_document_near_the_saved_json_limit() {
        let html = r#"<html><body><img src="0.pdf"/><pre>"quoted text"</pre></body></html>"#;
        let mut doc = Document {
            html: html.to_owned(),
            assets: (0..4)
                .map(|i| DocumentAsset {
                    path: format!("{i}.pdf"),
                    mime_type: "application/pdf".into(),
                    base64: STANDARD.encode(b"%PDF-1.0\n"),
                })
                .collect(),
        };
        let empty = serde_json::json!({ "buildId": "0".repeat(64), "sourceRevision": "0".repeat(64), "document": &doc });
        let room = DOCUMENT_LIMIT as usize - serde_json::to_vec(&empty).unwrap().len();
        for asset in &mut doc.assets {
            // Complete base64 groups keep each decoded PDF below its individual limit.
            asset.base64.push_str(&"A".repeat(room / 16 * 4));
        }
        let sizes = BTreeMap::from([("0.pdf".to_owned(), (74, 37))]);
        validate(&doc).unwrap();
        add_drawing_sizes(&mut doc, &sizes).unwrap();
        assert_eq!(doc.html, html);
    }

    #[test]
    fn sizes_a_generated_drawing_in_tex_points() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("control.png"), STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap()).unwrap();
        // The painted 6 × 1 inch rectangle has a 434 × 73 bp outward crop in the PDF.
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{article}\usepackage{tikz}
\begin{document}\begin{figure}\begin{tikzpicture}\fill (0,0) rectangle (6in,1in);
\end{tikzpicture}\caption{Rectangle.}\end{figure}
\includegraphics[width=434bp,height=73bp]{control.png}\end{document}",
        )
        .unwrap();
        let doc = convert(project.path(), "main.tex").unwrap();
        let xml = parse(&doc.html);
        let images: Vec<_> = xml
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .collect();
        assert_eq!(images.len(), 2);
        let dims = |image: roxmltree::Node<'_, '_>| {
            ["width", "height"].map(|name| image.attribute(name).unwrap().parse::<u32>().unwrap())
        };
        assert_eq!(images[1].attribute("src"), Some("control.png"));
        assert_eq!(dims(images[0]), dims(images[1]));
    }

    #[test]
    fn converts_revtex_tables_caption_math_and_tikz_figures() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let text = r"\documentclass{revtex4-2}
\usepackage{amsmath,xcolor,tikz}
\begin{document}
\title{Graph result}\author{Ada Author}\maketitle
Evidence \cite{reference}.
\begin{table}\caption{Bound $n\cos(\pi/n)$ and evidence $\ln\mathcal{Z}$.}\label{table:bound}
\begin{ruledtabular}\begin{tabular}{ll}Observable & Result\\Spin & $+1$\\\end{tabular}\end{ruledtabular}\end{table}
\begin{figure}\begin{tikzpicture}
\node[draw,circle] (a) at (0,0) {$x_1$};\node[draw,circle] (b) at (2,0) {$x_2$};\draw (a)--(b);
\end{tikzpicture}\caption{Connected observables.}\end{figure}
Table~\ref{table:bound} preserves the result.
\bibliographystyle{plain}\bibliography{references}
\end{document}";
        fs::write(project.path().join("main.tex"), text).unwrap();
        fs::write(project.path().join("references.bib"), "@article{reference, author={Ada Author}, title={Graph reference}, journal={Example}, year={2026}}").unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        for expected in [
            "Graph result",
            "Ada Author",
            "Observable",
            "Result",
            "Spin",
            "Connected observables",
            "Graph reference",
            "<math",
            "<table",
            "cos",
            "ln",
        ] {
            assert!(result.html.contains(expected), "missing {expected}");
        }
        assert_eq!(result.assets.len(), 1);
        assert_eq!(result.assets[0].mime_type, "application/pdf");
        assert!(STANDARD
            .decode(&result.assets[0].base64)
            .unwrap()
            .starts_with(b"%PDF-"));
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            text
        );
    }

    #[test]
    fn keeps_derived_class_title_and_reference_numbering() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("aastex701.cls"),
            r"\ProvidesClass{aastex701}
\LoadClass{revtex4-2}
\renewcommand\thesection{\arabic{section}}
\renewcommand\thesubsection{\thesection.\arabic{subsection}}
\def\p@subsection{}
\def\titleblock@produce{\par Class-specific title: \@title\par}",
        )
        .unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{aastex701}
\begin{document}\title{Derived article}\maketitle
\section{Result}\subsection{Detail}\label{detail}
See subsection~\ref{detail}. Evidence \cite{reference}.
\bibliographystyle{plain}\bibliography{references}\end{document}",
        )
        .unwrap();
        fs::write(project.path().join("references.bib"), "@article{reference, author={Ada Author}, title={Derived reference}, journal={Example}, year={2026}}").unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        assert!(
            result.html.contains("Class-speciﬁc title: Derived article"),
            "{}",
            result.html
        );
        assert!(result.html.contains(">1.1</a>"), "{}", result.html);
        assert!(!result.html.contains(">11.1</a>"));
    }

    #[test]
    fn converts_aastex_sections_and_title_page_to_reader_structure() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        // Like AASTeX 7, this class keeps RevTeX's front matter but sets sections through
        // LaTeX's \@startsection and its own \@sect, without RevTeX's \@sect@ltx.
        fs::write(
            project.path().join("aastex701.cls"),
            r"\ProvidesClass{aastex701}
\let\aas@startsection\@startsection
\LoadClass[nofootinbib]{revtex4-2}
\let\@startsection\aas@startsection\let\@sect@ltx\@undefined\let\@ssect@ltx\@undefined
\newif\if@firstsection\@firstsectiontrue
\def\section{\if@firstsection\maketitle\global\@firstsectionfalse\fi\@startsection{section}{1}{\z@}{9pt}{4pt}{\center}}
\def\subsection{\@startsection{subsection}{2}{\z@}{9pt}{4pt}{\itshape\center}}
\renewcommand\thesection{\arabic{section}}
\renewcommand\thesubsection{\thesection.\arabic{subsection}}
\def\p@subsection{}
\def\@seccntformat#1{\csname the#1\endcsname.\quad}
\def\@sect#1#2#3#4#5#6[#7]#8{\ifnum#2=1\setbox0=\hbox{\def\label##1{\gdef\templabel{##1}}#7}\fi
\begingroup#6\relax\refstepcounter{#1}\@hangfrom{\hskip#3\relax\csname the#1\endcsname.~}{\ifnum#2=1\uppercase{#8}\else#8\fi\par}\endgroup
\@xsect{#5}\protected@edef\@currentlabel{\csname p@#1\endcsname\csname the#1\endcsname}%
\expandafter\ifx\csname templabel\endcsname\relax\else\label{\templabel}\fi\let\templabel\relax}
\def\@ssect#1#2#3#4#5{\begingroup#4\@hangfrom{\hskip#1}{\uppercase{#5}\par}\endgroup\@xsect{#3}}
\def\titleblock@produce{\begingroup\frontmatter@title@produce\frontmatter@author@produce@script\frontmatter@abstract@produce\par\endgroup}
\def\frontmatter@abstractheading{\begingroup\centering ABSTRACT\par\endgroup}
\def\acknowledgments{\@ifnextchar[\@acknowledgments{\@acknowledgments[acknowledgments]}}\def\endacknowledgments{}
\def\@acknowledgments[#1]{\section*{#1}\noindent\ignorespaces}",
        )
        .unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{aastex701}
\begin{document}
\title{Synthetic AASTeX article}\author{Ada Author}\affiliation{Example Institute}
\begin{abstract}Required abstract with $x^2$.\end{abstract}
\section{Introducción}\label{sec:intro}
Texto traducido\footnote{Required scientific note.} with $E=mc^2$. See Sections~\ref{sec:method} and~\ref{sec:detail}.
\section{Método\label{sec:method}}
\subsection{Detail}\label{sec:detail}
Back to Section~\ref{sec:intro}.
\begin{acknowledgments}We thank the reviewers.\end{acknowledgments}
\bibliographystyle{plain}\end{document}",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text = |node: roxmltree::Node| {
            node.descendants()
                .filter(|part| part.is_text())
                .filter_map(|part| part.text())
                .collect::<String>()
        };
        let headings = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "h3" | "h4"))
            .collect::<Vec<_>>();
        let outline = headings
            .iter()
            .map(|heading| {
                let mark = heading
                    .children()
                    .find(|part| part.attribute("class") == Some("titlemark"))
                    .map(text)
                    .unwrap_or_default();
                let title = text(*heading).replacen(&mark, "", 1);
                [
                    heading.attribute("class").unwrap_or_default(),
                    mark.trim(),
                    title.trim(),
                ]
                .join("|")
            })
            .collect::<Vec<_>>();
        assert_eq!(
            outline,
            [
                "sectionHead|1.|Introducción",
                "sectionHead|2.|Método",
                "subsectionHead|2.1.|Detail",
                "likesectionHead||Acknowledgments",
            ],
            "{}",
            result.html
        );
        let links = document
            .descendants()
            .filter_map(|node| Some((node.attribute("href")?.to_owned(), text(node))))
            .collect::<Vec<_>>();
        for (heading, number) in [(1, "2"), (2, "2.1"), (0, "1")] {
            let id = headings[heading]
                .descendants()
                .find_map(|part| part.attribute("id"))
                .unwrap();
            assert!(
                links.contains(&(format!("#{id}"), number.into())),
                "{number}: {links:?}"
            );
        }
        let body = document
            .descendants()
            .find(|node| node.has_tag_name("body"))
            .unwrap();
        let title_page = body
            .descendants()
            .find(|node| node.attribute("class") == Some("maketitle"))
            .expect("AASTeX's title page is marked for the reader");
        assert!(title_page.descendants().any(|node| {
            node.attribute("class") == Some("abstract")
                && text(node).contains("Required abstract with")
                && node.descendants().any(|part| part.has_tag_name("math"))
        }));
        let outside = body
            .descendants()
            .filter(|node| node.is_text() && !node.ancestors().any(|parent| parent == title_page))
            .filter_map(|node| node.text())
            .collect::<String>();
        for repeated in [
            "Synthetic AASTeX article",
            "Ada Author",
            "Example Institute",
            "ABSTRACT",
            "Required abstract",
        ] {
            assert!(!outside.contains(repeated), "{repeated}: {outside}");
        }
        assert!(outside
            .replace('ﬁ', "fi")
            .contains("Required scientific note."));
        assert!(!result.html.contains("INTRODUCCIÓN"));
    }

    #[test]
    fn converts_amsart_run_in_subsections_to_reader_headings() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{amsart}
\usepackage{amssymb}
\newtheorem*{theorem}{Teorema}
\begin{document}
\title{Run-in sections}\author{Ada Author}\maketitle
\section{Introducción}Opening text.
\subsection*{Preparación}Supongamos que $K\subset\mathbb R^d$.
\subsection{Numbered}\label{sub:numbered}See Subsection~\ref{sub:numbered}.
\subsubsection{Deeper}Detail $x^2$.
\paragraph{Remark}Paragraph text.
\begin{theorem}Core statement.\end{theorem}
\begin{proof}Short proof.\end{proof}
\subsection*{Agradecimientos} AP cuenta con el apoyo.
\end{document}",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        let document = roxmltree::Document::parse_with_options(
            &result.html,
            roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text = |node: roxmltree::Node| {
            node.descendants()
                .filter(|part| part.is_text())
                .filter_map(|part| part.text())
                .collect::<String>()
        };
        let headings = document
            .descendants()
            .filter(|node| matches!(node.tag_name().name(), "h3" | "h4" | "h5"))
            .collect::<Vec<_>>();
        let outline = headings
            .iter()
            .map(|heading| {
                let mark = heading
                    .children()
                    .find(|part| part.attribute("class") == Some("titlemark"))
                    .map(text)
                    .unwrap_or_default();
                let title = text(*heading).replacen(&mark, "", 1);
                [
                    heading.attribute("class").unwrap_or_default(),
                    mark.trim(),
                    title.trim(),
                ]
                .join("|")
            })
            .collect::<Vec<_>>();
        assert_eq!(
            outline,
            [
                "sectionHead|1.|Introducción",
                "subsectionHead||Preparación",
                "subsectionHead|1.1.|Numbered",
                "subsubsectionHead|1.1.1.|Deeper",
                "subsectionHead||Agradecimientos",
            ],
            "{}",
            result.html
        );
        let paragraph = |start: &str| {
            document
                .descendants()
                .find(|node| node.has_tag_name("p") && text(*node).trim_start().starts_with(start))
                .unwrap_or_else(|| panic!("{start}: {}", result.html))
        };
        assert!(paragraph("Supongamos que")
            .descendants()
            .any(|part| part.has_tag_name("math")));
        paragraph("AP cuenta con el apoyo.");
        let numbered = headings[2]
            .descendants()
            .find_map(|part| part.attribute("id"))
            .unwrap();
        assert!(paragraph("See Subsection").descendants().any(|link| {
            link.attribute("href") == Some(&format!("#{numbered}")) && text(link) == "1.1"
        }));
        // A paragraph title stays at the start of its paragraph, as arXiv's HTML sets it.
        assert!(paragraph("Remark.").children().any(|part| {
            part.has_tag_name("span") && part.attribute("class") == Some("paragraphHead")
        }));
    }

    #[test]
    fn generated_postscript_cannot_write_outside_conversion() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let escaped = outside.path().join("escaped.txt");
        fs::write(
            project.path().join("main.tex"),
            format!(
                r"\documentclass{{article}}
\usepackage{{xcolor,tikz}}\begin{{document}}
\begin{{tikzpicture}}\node[draw,circle] (a) at (0,0) {{A}};
\special{{ps: ({}) (w) file dup (PRIVATE WRITE) writestring closefile}}
\end{{tikzpicture}}\end{{document}}",
                escaped.display()
            ),
        )
        .unwrap();
        assert!(convert(project.path(), "main.tex").is_err());
        assert!(!escaped.exists());
    }

    #[test]
    fn generated_figures_require_literal_pages_and_finite_painted_bounds() {
        let mapping = "--- needs --- job.idv[2] ==> job0x.svg ---";
        assert_eq!(image_page(mapping, "job", "job0x.svg"), Some(2));
        assert_eq!(image_page(mapping, "other", "job0x.svg"), None);
        for page in ["0", "-1", "10001", "2; touch escaped"] {
            assert_eq!(
                image_page(
                    &format!("--- needs --- job.idv[{page}] ==> job0x.svg ---"),
                    "job",
                    "job0x.svg"
                ),
                None
            );
        }
        assert_eq!(
            image_bounds("%%HiResBoundingBox: -1.2 2.8 30.1 40.2").unwrap(),
            [-2, 2, 31, 41]
        );
        for bounds in [
            "0 0 inf 2",
            "0 0 NaN 2",
            "2 2 1 1",
            "0 0 999999 999999",
            "0 0 1",
            "0 0 1 1\n%%HiResBoundingBox: 0 0 2 2",
        ] {
            assert!(image_bounds(&format!("%%HiResBoundingBox: {bounds}")).is_err());
        }
    }

    #[test]
    fn preserves_captured_bibliography_and_rejects_missing_citations() {
        for document in ["main.tex", "sections/article.tex"] {
            let project = source::Staging::new(&std::env::temp_dir()).unwrap();
            let file = project.path().join(document);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, "\\documentclass{article}\n\\begin{document}\nEvidence \\cite{reference}.\n\\bibliographystyle{plain}\n\\bibliography{references}\n\\end{document}").unwrap();
            let bibliography = format!("{}.bbl", file.file_stem().unwrap().to_str().unwrap());
            fs::write(project.path().join(&bibliography), "\\begin{thebibliography}{1}\n\\bibitem{reference}Author. Captured reference title. 2026.\n\\end{thebibliography}").unwrap();
            let pdf = compile::build(project.path(), document, &|| false).unwrap();
            assert!(pdf.success, "{}", pdf.log);
            assert!(!pdf.log.contains("undefined citations"), "{}", pdf.log);
            let result = convert(project.path(), document).unwrap();
            assert!(
                result.html.contains("Captured reference title."),
                "{document}: {}",
                result.html
            );
            assert!(
                result.html.contains("#Xreference"),
                "{document}: {}",
                result.html
            );
            fs::remove_file(project.path().join(bibliography)).unwrap();
            let error = convert(project.path(), document)
                .err()
                .expect("missing bibliography must not silently become reader text");
            assert!(error.contains("bibliography"), "{error}");
            fs::write(&file, "\\documentclass{article}\\begin{document}No citations.\\bibliographystyle{plain}\\bibliography{references}\\end{document}").unwrap();
            assert!(convert(project.path(), document)
                .err()
                .expect("missing uncited bibliography must fail")
                .contains("bibliography"));
        }
    }

    #[test]
    fn preserves_biblatex_bibliography_under_the_conversion_job_name() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("main.tex"), "\\documentclass{article}\\usepackage[backend=bibtex]{biblatex}\\addbibresource{references.bib}\\begin{document}Evidence \\cite{reference}.\\printbibliography\\end{document}").unwrap();
        fs::write(project.path().join("references.bib"), "@article{reference, author={Ada Author}, title={Captured biblatex reference}, journal={Example}, year={2026}}").unwrap();
        // A captured biblatex 3.3 bibliography, generated by BibTeX from this fixture.
        fs::write(
            project.path().join("main.bbl"),
            r"% $ biblatex auxiliary file $
% $ biblatex bbl format version 3.3 $
\datalist[entry]{nty/global//global/global/global}
  \entry{reference}{article}{}{}
    \name{author}{1}{}{%
      {{hash=AA}{family={Author},familyi={A\bibinitperiod},given={Ada},giveni={A\bibinitperiod}}}%
    }
    \strng{namehash}{AA1}
    \strng{fullhash}{AA1}
    \field{labelnamesource}{author}
    \field{labeltitlesource}{title}
    \field{sortinit}{A}
    \field{sortinithash}{A}
    \field{title}{Captured biblatex reference}
    \field{journaltitle}{Example}
    \field{year}{2026}
  \endentry
\enddatalist
\endinput
",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        assert!(
            result.html.contains("Captured biblatex reference"),
            "{}",
            result.html
        );
        assert!(result.html.contains("2026"));
        assert!(result.html.contains("1]."), "{}", result.html);
        fs::remove_file(project.path().join("main.bbl")).unwrap();
        assert!(convert(project.path(), "main.tex")
            .unwrap()
            .html
            .contains("Captured biblatex reference"));
    }

    #[test]
    fn converts_math_notes_passages_and_figures_without_changing_source() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let token = "a".repeat(64);
        let text = format!(
            r#"\documentclass{{article}}
\usepackage{{amsmath,graphicx}}
\newcommand{{\PaperTokPassage}}[2]{{#2}}
\expandafter\def\csname PaperTokColor:{token}\endcsname{{PaperTokteal}}
\expandafter\def\csname PaperTokNotes:{token}\endcsname{{\footnote{{Reader note.}}}}
\begin{{document}}
\section{{Results}}
Texte français. \PaperTokPassage{{{token}}}{{Translated \textbf{{passage}}.}}
Original note\footnote{{Scientific footnote.}} and inline $x^2$.
\[\frac{{a}}{{b}}=\sqrt{{x}}\]
\begin{{figure}}\includegraphics{{figure.png}}\caption{{Local figure.}}\end{{figure}}
\begin{{figure}}\includegraphics{{figure.pdf}}\caption{{PDF figure.}}\end{{figure}}
\end{{document}}"#
        );
        fs::write(project.path().join("main.tex"), &text).unwrap();
        fs::write(project.path().join("figure.png"), STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap()).unwrap();
        let figure = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(figure.path().join("main.tex"), "\\documentclass{article}\\pagestyle{empty}\\begin{document}\\rule{1cm}{1cm}\\end{document}").unwrap();
        let figure_pdf = compile::build(figure.path(), "main.tex", &|| false).unwrap();
        assert!(figure_pdf.success, "{}", figure_pdf.log);
        let figure_bytes = STANDARD.decode(figure_pdf.pdf_base64.unwrap()).unwrap();
        fs::write(project.path().join("figure.pdf"), &figure_bytes).unwrap();
        fs::write(
            project.path().join("main.mk4"),
            "os.execute('touch configuration-ran')",
        )
        .unwrap();
        fs::write(
            project.path().join("tex4ht.env"),
            "Stouch configuration-ran\n",
        )
        .unwrap();
        let result = convert(project.path(), "main.tex").unwrap();
        assert!(result.html.contains("français"));
        assert!(result.html.contains("<math"));
        assert!(result.html.contains("<mfrac"));
        assert!(result
            .html
            .replace('ﬁ', "fi")
            .contains("Scientific footnote."));
        assert!(!result.html.contains("Reader note."));
        assert!(result
            .html
            .contains(&format!("data-papertok-passage=\"{token}\"")));
        assert!(result.html.contains("data-papertok-color=\"teal\""));
        assert_eq!(result.assets.len(), 2);
        assert!(result
            .assets
            .iter()
            .any(|asset| asset.path == "figure.png" && asset.mime_type == "image/png"));
        let pdf = result
            .assets
            .iter()
            .find(|asset| asset.path == "figure-.png")
            .unwrap();
        assert_eq!(pdf.mime_type, "application/pdf");
        assert_eq!(STANDARD.decode(&pdf.base64).unwrap(), figure_bytes);
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            text
        );
        assert!(!project.path().join("configuration-ran").exists());
    }

    #[test]
    fn rejects_external_assets_and_only_reads_literal_pdf_mapping() {
        for path in [
            "../private.png",
            "/etc/private.png",
            "https://example.com/image.png",
            "data:image/png",
            ".research/private.png",
            "a/../private.png",
        ] {
            assert!(
                images(&format!("<img src=\"{path}\" />")).is_err(),
                "accepted {path}"
            );
        }
        let log = "Unrelated log line\nl. 16 --- needs --- \"rungs -q -dNOPAUSE -dBATCH -dusecropbox -sDEVICE=pngalpha -r300  -sOutputFile=\"figure-.png\" \"figure.pdf\" \" ---";
        assert_eq!(pdf_mapping(log, "figure-.png"), Some("figure.pdf".into()));
        assert_eq!(
            pdf_mapping(&log.replace("figure.pdf", "../private.pdf"), "figure-.png"),
            None
        );
        assert_eq!(
            pdf_mapping(&log.replace("rungs", "touch"), "figure-.png"),
            None
        );
    }

    #[test]
    fn confines_shell_escape_input_and_tex4ht_output_paths() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let secret = outside.path().join("secret.tex");
        fs::write(&secret, "PAPERTOK_PRIVATE_FIXTURE").unwrap();
        fs::write(
            project.path().join("main.tex"),
            format!(
                "\\documentclass{{article}}\\begin{{document}}\\input{{{}}}\\end{{document}}",
                secret.display()
            ),
        )
        .unwrap();
        assert!(convert(project.path(), "main.tex").is_err());
        let escaped = outside.path().join("escaped.html");
        let shell = outside.path().join("shell-ran");
        fs::write(project.path().join("main.tex"), format!("\\documentclass{{article}}\\begin{{document}}\\immediate\\write18{{touch {}}}Safe text.\\end{{document}}", shell.display())).unwrap();
        assert!(convert(project.path(), "main.tex")
            .unwrap()
            .html
            .contains("Safe text."));
        assert!(!shell.exists());
        fs::write(project.path().join("main.tex"), format!("\\documentclass{{article}}\\begin{{document}}\\immediate\\write18{{touch {}}}\\special{{t4ht>{}}}Private write.\\special{{t4ht<}}\\end{{document}}", shell.display(), escaped.display())).unwrap();
        let _ = convert(project.path(), "main.tex");
        assert!(!shell.exists());
        assert!(!escaped.exists());
        assert!(convert(project.path(), "../main.tex").is_err());
    }

    fn convert_source(source: &str) -> Result<Document> {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("main.tex"), source).unwrap();
        convert(project.path(), "main.tex")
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

    fn page_text(html: &str) -> String {
        parse(html)
            .descendants()
            .filter(|node| node.is_text())
            .filter_map(|node| node.text())
            .collect()
    }

    #[test]
    fn converts_revtex4_1_with_hyperref() {
        let result = convert_source(
            r"\documentclass[aps,pra,reprint,amsmath,amssymb]{revtex4-1}
\usepackage{graphicx}
\usepackage[colorlinks=true]{hyperref}
\begin{document}\title{T}\author{A}\begin{abstract}Abs.\end{abstract}\maketitle
\section{Intro}Hello $x^2$.
\end{document}",
        )
        .unwrap();
        assert!(page_text(&result.html).contains("Intro"));
    }

    #[test]
    fn converts_revtex4_2_with_xcolor_and_tikz() {
        convert_source(
            r"\documentclass[aps,pra,reprint]{revtex4-2}
\usepackage{tikz}
\usepackage[dvipsnames]{xcolor}
\usepackage[colorlinks=true,linkcolor=Blue]{hyperref}
\begin{document}\title{T}\author{A}\begin{abstract}Abs.\end{abstract}\maketitle
\section{Intro}Hello $x^2$.
\end{document}",
        )
        .unwrap();
    }

    #[test]
    fn converts_limit_operators_in_captions() {
        let result = convert_source(
            r"\documentclass[aps,prx,reprint,amsmath,amssymb]{revtex4-2}
\usepackage{graphicx}\usepackage{hyperref}
\begin{document}\title{T}\author{A}\begin{abstract}Abs.\end{abstract}\maketitle
\section{Intro}Text.
\begin{table}\caption{Rows describe $j_*(\omega)=\max_u j_u(\omega)$, with two-sided bounds.}\label{f}\begin{tabular}{c}a\end{tabular}\end{table}
See Table~\ref{f}.
\begin{thebibliography}{1}\bibitem{a} A. Author, J. 1, 1 (2020).\end{thebibliography}
\end{document}",
        )
        .unwrap();
        assert!(parse(&result.html).descendants().any(|node| {
            matches!(node.tag_name().name(), "mo" | "mi")
                && node.text().map(str::trim) == Some("max")
        }));
    }

    #[test]
    fn closes_markup_when_revtex_ends_in_text() {
        let result = convert_source(
            r"\documentclass[aps,prl,reprint]{revtex4-2}
\begin{document}\title{T}\author{A}\begin{abstract}Abs.\end{abstract}\maketitle
\section{Intro}Hello~\cite{a}.
\begin{thebibliography}{1}\bibitem{a} A. Author, J. 1, 1 (2020).\end{thebibliography}
\clearpage
\section{Extra}Closing words.

\end{document}",
        )
        .unwrap();
        let document = parse(&result.html);
        let last = document
            .descendants()
            .rfind(|node| node.has_tag_name("p"))
            .unwrap();
        assert!(last
            .descendants()
            .filter(|node| node.is_text())
            .filter_map(|node| node.text())
            .collect::<String>()
            .contains("Closing words."));
    }

    #[test]
    fn converts_greek_with_lgr_and_babel() {
        let result = convert_source(
            r"\documentclass{article}
\usepackage[LGR,T1]{fontenc}\usepackage[greek,english]{babel}
\begin{document}\section{Intro}\foreignlanguage{greek}{Εξετάζουμε το πρόβλημα.} Rest.\end{document}",
        )
        .unwrap();
        assert!(page_text(&result.html).contains("Εξετάζουμε"));
    }

    #[test]
    fn converts_chinese_with_cjkutf8() {
        let result = convert_source(
            r"\documentclass{article}
\usepackage{CJKutf8}
\begin{document}\section{Intro}\begin{CJK}{UTF8}{gbsn}我们考虑如下压缩问题。\end{CJK} Rest.\end{document}",
        )
        .unwrap();
        assert!(page_text(&result.html).contains("我们考虑"));
    }
}
