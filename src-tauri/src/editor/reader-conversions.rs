//! Converts a source tree into the Reader's structured document and keeps the last conversions
//! of the account, so an unchanged source is not converted again. Each entry is a folder named
//! by its key with the document and its figure files. Nothing writes in place inside an entry:
//! builds and the page share its files through hard links.
use super::*;
use std::time::SystemTime;

/// Inside the account folder. Projects there are named by 64 hexadecimal digits and staging
/// folders by `.import-`, so neither is taken for this one.
const FOLDER: &str = ".reader-conversions";
const DOCUMENT: &str = "document.json";
const MAX_ENTRIES: usize = 24;
const MAX_BYTES: u64 = 256 * 1024 * 1024;

/// A converted document and the folder that holds its figure files.
pub(super) struct Conversion {
    pub document: reader_document::StructuredDocument,
    pub assets: PathBuf,
}

/// The Reader text of `document` in `snapshot`, a private copy of its source that nothing has
/// compiled in, and whose `reader::source_revision` is `revision`: the caller has it already,
/// and hashing the tree costs more than answering from the cache. `account` is the account
/// folder. `stop` is consulted while converting; when it returns true the conversion fails with
/// `compile::CANCELLED`.
///
/// The figure files stay until the next conversion of the account, which `COMPILES` keeps
/// out: hold it until they are saved.
pub(super) fn convert(
    account: &Path,
    snapshot: &Path,
    document: &str,
    revision: &str,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<Conversion, reader_document::ConversionFailure> {
    let tex = reader_drawings::installation();
    convert_with(tex.as_deref(), account, snapshot, document, revision, stop)
}

/// `convert` with the drawings `tex` renders, by its `reader_drawings::installation`.
fn convert_with(
    tex: Option<&str>,
    account: &Path,
    snapshot: &Path,
    document: &str,
    revision: &str,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<Conversion, reader_document::ConversionFailure> {
    let cache = account.join(FOLDER);
    let settled = Drawn::With(tex);
    for drawn in [&Drawn::Nothing, &settled] {
        let entry = cache.join(key(revision, drawn));
        if let Some(document) = saved(&entry) {
            return Ok(Conversion {
                document,
                assets: entry,
            });
        }
    }
    let renderer = reader_drawings::Renderer::new(account, snapshot, revision, tex)?;
    let converted = reader_latex::convert(snapshot, document, &renderer, stop)?;
    let key = key(
        revision,
        &match renderer.outcome() {
            reader_drawings::Outcome::NoDrawings => Drawn::Nothing,
            reader_drawings::Outcome::Settled => settled,
            reader_drawings::Outcome::Unfinished => Drawn::Unfinished,
        },
    );
    let entry = cache.join(&key);
    let document = save(&cache, &entry, converted)?;
    // An entry that cannot be removed is no reason to lose this one; the next save tries again.
    let _ = evict(&cache, &key, MAX_ENTRIES, MAX_BYTES);
    let _ = reader_drawings::evict(account);
    Ok(Conversion {
        document,
        assets: entry,
    })
}

/// How the drawings and PostScript figures of a converted document were rendered.
enum Drawn<'a> {
    /// It has none, so it is the same on every computer.
    Nothing,
    /// By this TeX, or by none: a document with a figure missing must not answer once TeX or a
    /// package it lacked is installed.
    With(Option<&'a str>),
    /// Never looked up: the next conversion goes on from the drawings already kept.
    Unfinished,
}

/// Everything the result depends on.
fn key(revision: &str, drawn: &Drawn) -> String {
    let format = reader_latex::FORMAT_VERSION;
    let drawings = reader_drawings::FORMAT_VERSION;
    let drawn = match drawn {
        Drawn::Nothing => String::new(),
        Drawn::With(None) => format!("\n{drawings} without TeX"),
        Drawn::With(Some(tex)) => format!("\n{drawings} with {tex}"),
        Drawn::Unfinished => format!("\n{drawings} unfinished"),
    };
    digest(format!("{format}\n{revision}{drawn}").as_bytes())
}

/// The document of an entry, now its most recent use. `None` when there is none or it is
/// damaged. The figures are only measured: their names were checked when they were saved.
fn saved(entry: &Path) -> Option<reader_document::StructuredDocument> {
    let folder = fs::symlink_metadata(entry).ok()?;
    if !folder.is_dir() {
        return None;
    }
    let path = entry.join(DOCUMENT);
    let bytes = files::read_bytes(&path, reader_document::DOCUMENT_LIMIT).ok()?;
    let document: reader_document::StructuredDocument = serde_json::from_slice(&bytes).ok()?;
    document.validate().ok()?;
    document.check_files(entry).ok()?;
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .and_then(|file| file.set_modified(SystemTime::now()))
        .ok()?;
    Some(document)
}

/// Writes the entry whole or not at all, in place of a damaged one.
fn save(
    cache: &Path,
    entry: &Path,
    converted: reader_latex::Converted,
) -> Result<reader_document::StructuredDocument> {
    files::private_dir(cache)?;
    let staged = source::Staging::new(cache)?;
    let mut assets = Vec::new();
    for asset in converted.assets {
        let bytes = files::read_bytes(&asset.file, reader_document::ASSET_LIMIT)?;
        let named = reader_document::figure_type(&bytes)
            .map(|(extension, _)| format!("{}.{extension}", digest(&bytes)));
        if named.as_ref() != Some(&asset.name) {
            return Err("A figure changed while the source was read. Build it again.".into());
        }
        files::write_synced(&staged.path().join(&asset.name), &bytes)
            .map_err(|error| error.to_string())?;
        assets.push(reader_document::StructuredAsset {
            name: asset.name,
            mime_type: asset.mime_type.into(),
            bytes: asset.bytes,
        });
    }
    let document = reader_document::StructuredDocument {
        full_text: converted.full_text,
        assets,
    };
    document.validate()?;
    let bytes = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > reader_document::DOCUMENT_LIMIT {
        return Err(reader_document::LIMIT.into());
    }
    files::write_synced(&staged.path().join(DOCUMENT), &bytes)
        .map_err(|error| error.to_string())?;
    remove(entry)?;
    fs::rename(staged.path(), entry).map_err(|error| error.to_string())?;
    Ok(document)
}

fn remove(entry: &Path) -> Result<()> {
    let removed = match fs::symlink_metadata(entry) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(entry),
        Ok(_) => fs::remove_file(entry),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    };
    removed.map_err(|error| error.to_string())
}

/// Removes the entries used longest ago until the rest fit, never the one called `keep`, and
/// what an interrupted write left.
fn evict(cache: &Path, keep: &str, entries: usize, bytes: u64) -> Result<()> {
    source::sweep_staging(cache, Duration::from_secs(60 * 60))?;
    let mut found = Vec::new();
    for entry in fs::read_dir(cache).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name();
        if !name.to_str().is_some_and(reader::valid_id) {
            continue;
        }
        let used = fs::metadata(entry.path().join(DOCUMENT))
            .and_then(|document| document.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let size: u64 = walkdir::WalkDir::new(entry.path())
            .into_iter()
            .filter_map(|file| file.ok()?.metadata().ok())
            .filter(|file| file.is_file())
            .map(|file| file.len())
            .sum();
        found.push((name == keep, used, size, entry.path()));
    }
    // The kept entry first, then the most recent.
    found.sort_unstable_by_key(|entry| std::cmp::Reverse((entry.0, entry.1)));
    let mut total = 0;
    // One that cannot be removed does not keep the others.
    let mut removed = Ok(());
    for (index, (kept, _, size, path)) in found.into_iter().enumerate() {
        total += size;
        if !kept && (index >= entries || total > bytes) {
            removed = removed.and(remove(&path));
        }
    }
    removed
}

#[cfg(test)]
impl Conversion {
    /// One paragraph, as a source without figures converts.
    pub(super) fn paragraph(text: &str) -> Self {
        Self {
            document: reader_document::StructuredDocument {
                full_text: serde_json::json!({
                    "body": [{"t": "p", "children": [{"t": "text", "text": text}]}]
                }),
                assets: vec![],
            },
            assets: PathBuf::new(),
        }
    }

    /// The conversion with the figure `bytes`, saved in `folder`.
    pub(super) fn with_figure(mut self, folder: &Path, bytes: &[u8]) -> Self {
        let (extension, mime) = reader_document::figure_type(bytes).unwrap();
        let name = format!("{}.{extension}", digest(bytes));
        fs::write(folder.join(&name), bytes).unwrap();
        self.assets = folder.into();
        self.document.assets.push(reader_document::StructuredAsset {
            name,
            mime_type: mime.into(),
            bytes: bytes.len() as u64,
        });
        self
    }
}

/// Text TeX sets at once and the converter gives up on: each command calls the one before it
/// twice, past the most expansions it allows.
#[cfg(test)]
pub(super) fn growing_text() -> String {
    let mut text = String::from("\\newcommand{\\growa}{\\relax\\relax}\n");
    for (last, next) in ('a'..='v').zip('b'..='w') {
        text.push_str(&format!(
            "\\newcommand{{\\grow{next}}}{{\\grow{last}\\grow{last}}}\n"
        ));
    }
    text.push_str("Text. \\groww");
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfirst figure";

    fn paper(text: &str) -> session_tests::Project {
        let project = session_tests::Project::new();
        write(project.path(), text);
        fs::write(project.path().join("plot.png"), PNG).unwrap();
        project
    }

    fn write(root: &Path, text: &str) {
        let source = format!(
            "\\documentclass{{article}}\\begin{{document}}{text}\n\n\\begin{{figure}}\\includegraphics{{plot}}\\caption{{Plot.}}\\end{{figure}}\\end{{document}}"
        );
        fs::write(root.join("main.tex"), source).unwrap();
    }

    fn try_convert(
        root: &Path,
        stop: &dyn Fn() -> bool,
    ) -> std::result::Result<Conversion, reader_document::ConversionFailure> {
        let revision = reader::source_revision(root, "main.tex").unwrap();
        convert(root.parent().unwrap(), root, "main.tex", &revision, stop)
    }

    fn converted(root: &Path) -> Conversion {
        try_convert(root, &|| false).unwrap_or_else(|failure| panic!("{}", failure.message))
    }

    fn text(conversion: &Conversion) -> String {
        conversion.document.full_text["body"].to_string()
    }

    /// A drawing with a caption between two paragraphs.
    fn drawn(root: &Path, preamble: &str, drawing: &str) {
        let source = format!(
            "\\documentclass{{article}}\\usepackage{{tikz}}{preamble}\\begin{{document}}Before.\n\n\\begin{{figure}}{drawing}\\caption{{Drawn.}}\\end{{figure}}\n\nAfter.\\end{{document}}"
        );
        fs::write(root.join("main.tex"), source).unwrap();
    }
    fn convert_drawn(
        root: &Path,
        tex: Option<&str>,
        stop: &dyn Fn() -> bool,
    ) -> std::result::Result<Conversion, reader_document::ConversionFailure> {
        let revision = reader::source_revision(root, "main.tex").unwrap();
        convert_with(
            tex,
            root.parent().unwrap(),
            root,
            "main.tex",
            &revision,
            stop,
        )
    }
    fn assert_placeholder(conversion: &Conversion) {
        let body = &conversion.document.full_text["body"];
        assert!(body[0].to_string().contains("Before."));
        assert_eq!(body[1]["t"], "figure");
        assert_eq!(body[1]["images"], serde_json::json!([]));
        assert!(body[1]["caption"].to_string().contains("Drawn."));
        assert!(body[2].to_string().contains("After."));
        assert_eq!(
            conversion.document.full_text["readingIssues"],
            serde_json::json!([{"kind": "figure", "target": body[1]["id"], "label": "Figure 1"}])
        );
        assert!(conversion.document.assets.is_empty());
    }

    #[test]
    fn a_control_in_a_reader_note_does_not_hide_a_drawing() {
        let project = session_tests::Project::new();
        let root = project.path();
        fs::write(
            root.join("fig.eps"),
            "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\nnewpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill\nshowpage\n",
        )
        .unwrap();
        drawn(
            root,
            "",
            "\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}",
        );
        project::open(root).unwrap();
        let statuses = reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id": "mark", "quote": "Before.", "color": "yellow", "kind": "user",
                "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0, "note": "Check\u{7f}this."
            }]),
        );
        assert_eq!(statuses, [("mark".to_owned(), "applied".to_owned())]);
        let revision = reader::source_revision(root, "main.tex").unwrap();
        let compiler = reader_snapshot(root, root).unwrap();
        let input = reader_snapshot(root, root).unwrap();
        let (pdf, retry) =
            build_for_reader(root, &compiler, Some(input.path()), "main.tex", &|| false).unwrap();
        assert!(compiler.path().join("fig-eps-converted-to.pdf").is_file());
        assert!(pdf.success, "{}", pdf.log);
        let clean = retry.unwrap();
        assert!(!clean
            .source
            .path()
            .join("fig-eps-converted-to.pdf")
            .exists());
        assert_ne!(clean.revision, revision);
        let result = converted(clean.source.path());
        assert_eq!(result.document.assets.len(), 1);
        assert_eq!(
            result.document.full_text["readingIssues"],
            serde_json::json!([])
        );
    }

    #[test]
    fn code_drawn_figures_are_pdf_figures_kept_for_the_next_text() {
        let project = session_tests::Project::new();
        let root = project.path();
        for (package, drawing) in [
            (
                "tikz",
                "\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}",
            ),
            (
                "pgfplots",
                "\\begin{tikzpicture}\\begin{axis}\\addplot {x^2};\\end{axis}\\end{tikzpicture}",
            ),
            (
                "circuitikz",
                "\\begin{circuitikz}\\draw (0,0) to[R=$R$] (2,0);\\end{circuitikz}",
            ),
        ] {
            let preamble = format!("\\usepackage{{{package}}}");
            drawn(root, &preamble, drawing);
            let first = converted(root);
            let [figure] = &first.document.assets[..] else {
                panic!("{package}: one figure");
            };
            assert_eq!(figure.mime_type, "application/pdf");
            let bytes = fs::read(first.assets.join(&figure.name)).unwrap();
            assert_eq!(figure.name, format!("{}.pdf", digest(&bytes)));
            // The whole object: `sanitizeFigureImage` in the frontend reads these two.
            assert_eq!(
                first.document.full_text["body"][1]["images"],
                serde_json::json!([{
                    "src": format!("papertok-asset:{}", figure.name),
                    "mimeType": "application/pdf",
                }])
            );
            assert_eq!(
                first.document.full_text["readingIssues"],
                serde_json::json!([])
            );
            // Other text with the same drawing needs no TeX.
            let source = fs::read_to_string(root.join("main.tex")).unwrap();
            fs::write(root.join("main.tex"), source.replace("Before.", "Changed.")).unwrap();
            let changed = convert_drawn(root, None, &|| false).ok().unwrap();
            assert!(text(&changed).contains("Changed."));
            assert_eq!(changed.document.assets[0].name, figure.name);
        }
    }

    #[test]
    fn a_drawing_without_tex_or_with_an_error_is_only_missing() {
        let project = session_tests::Project::new();
        let root = project.path();
        let line = "\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}";
        drawn(root, "", line);
        let without = convert_drawn(root, None, &|| false).ok().unwrap();
        assert_placeholder(&without);
        // TeX installed later: the document without the drawing does not answer for it.
        let with = convert_drawn(root, Some("TeX"), &|| false).ok().unwrap();
        assert_ne!(with.assets, without.assets);
        assert_eq!(with.document.assets.len(), 1);

        let broken = "\\begin{tikzpicture}\\undefinedcommand\\end{tikzpicture}";
        drawn(root, "", broken);
        let first = convert_drawn(root, Some("TeX"), &|| false).ok().unwrap();
        assert_placeholder(&first);
        let updated = convert_drawn(root, Some("newer TeX"), &|| false);
        assert_ne!(updated.ok().unwrap().assets, first.assets);
    }

    #[test]
    fn a_document_without_drawings_is_the_same_with_and_without_tex() {
        let project = paper("Text.");
        let without = convert_drawn(project.path(), None, &|| false).ok().unwrap();
        let with = convert_drawn(project.path(), Some("TeX"), &|| false);
        assert_eq!(with.ok().unwrap().assets, without.assets);
        let revision = "revision";
        let keys = [
            key(revision, &Drawn::Nothing),
            key(revision, &Drawn::With(None)),
            key(revision, &Drawn::With(Some("TeX"))),
            key(revision, &Drawn::Unfinished),
        ];
        let distinct: std::collections::BTreeSet<_> = keys.iter().collect();
        assert_eq!(distinct.len(), keys.len());
    }

    #[test]
    fn a_cancel_while_a_drawing_compiles_ends_the_conversion() {
        let project = session_tests::Project::new();
        let root = project.path();
        drawn(
            root,
            "",
            "\\begin{tikzpicture}\\loop\\iftrue\\repeat\\end{tikzpicture}",
        );
        let started = std::time::Instant::now();
        let stop = || started.elapsed() > Duration::from_secs(1);
        let failure = convert_drawn(root, Some("TeX"), &stop).err().unwrap();
        assert_eq!(failure.message, compile::CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(entries(&root.parent().unwrap().join(FOLDER)), 0);
    }

    fn entries(cache: &Path) -> usize {
        fs::read_dir(cache).map_or(0, |entries| entries.count())
    }

    #[test]
    fn an_unchanged_source_is_answered_from_its_entry() {
        let project = paper("First text.");
        let root = project.path();
        let first = converted(root);
        assert!(text(&first).contains("First text."));
        let [figure] = &first.document.assets[..] else {
            panic!("one figure");
        };
        assert_eq!(figure.name, format!("{}.png", digest(PNG)));
        assert_eq!(figure.bytes, PNG.len() as u64);
        assert_eq!(fs::read(first.assets.join(&figure.name)).unwrap(), PNG);
        let again = converted(root);
        assert_eq!(again.assets, first.assets);
        assert_eq!(again.document.full_text, first.document.full_text);

        // Other text in the entry shows that the answer comes from there.
        let path = first.assets.join(DOCUMENT);
        let saved = fs::read_to_string(&path).unwrap();
        fs::write(&path, saved.replace("First text.", "Entry text.")).unwrap();
        assert!(text(&converted(root)).contains("Entry text."));

        write(root, "Second text.");
        let changed = converted(root);
        assert!(text(&changed).contains("Second text."));
        assert_ne!(changed.assets, first.assets);
        write(root, "First text.");
        assert!(text(&converted(root)).contains("Entry text."));
    }

    #[test]
    fn a_damaged_entry_is_converted_again() {
        let project = paper("Whole text.");
        let root = project.path();
        let first = converted(root);
        let entry = first.assets;
        let figure = entry.join(&first.document.assets[0].name);
        let document = entry.join(DOCUMENT);
        let damages: [&dyn Fn(); 6] = [
            &|| fs::remove_file(&figure).unwrap(),
            &|| fs::write(&figure, b"\x89PNG\r\n\x1a\nshorter").unwrap(),
            &|| fs::write(&document, b"{\"fullText\"").unwrap(),
            &|| fs::write(&document, b"{\"fullText\":{\"body\":[]},\"assets\":[]}").unwrap(),
            &|| fs::remove_file(&document).unwrap(),
            &|| {
                fs::remove_dir_all(&entry).unwrap();
                fs::write(&entry, b"not a folder").unwrap();
            },
        ];
        for (case, damage) in damages.iter().enumerate() {
            damage();
            let again = converted(root);
            assert!(text(&again).contains("Whole text."), "{case}");
            assert_eq!(again.assets, entry, "{case}");
            assert_eq!(fs::read(&figure).unwrap(), PNG, "{case}");
            assert!(saved(&entry).is_some(), "{case}");
        }
        assert_eq!(entries(entry.parent().unwrap()), 1);
    }

    #[test]
    fn a_source_without_text_or_stopped_leaves_no_entry() {
        let project = session_tests::Project::new();
        let root = project.path();
        let account = root.parent().unwrap();
        let source = "\\documentclass{article}\\title{Only a title}\\begin{document}\\maketitle\\end{document}";
        fs::write(root.join("main.tex"), source).unwrap();
        let failure = try_convert(root, &|| false).err().unwrap();
        assert!(failure.template);
        write(root, "Text.");
        let failure = try_convert(root, &|| true).err().unwrap();
        assert!(!failure.template);
        assert_eq!(failure.message, compile::CANCELLED);
        assert_eq!(entries(&account.join(FOLDER)), 0);
    }

    #[test]
    fn the_entries_used_longest_ago_leave_first() {
        let project = paper("Text a.");
        let root = project.path();
        let entry = |text: &str| {
            write(root, text);
            converted(root).assets
        };
        let used = |entry: &Path, seconds: u64| {
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(seconds);
            fs::File::options()
                .write(true)
                .open(entry.join(DOCUMENT))
                .unwrap()
                .set_modified(time)
                .unwrap();
        };
        let [a, b, c] = ["Text a.", "Text b.", "Text c."].map(entry);
        let cache = a.parent().unwrap();
        let name = |entry: &Path| entry.file_name().unwrap().to_str().unwrap().to_owned();
        for (seconds, entry) in [&a, &b, &c].into_iter().enumerate() {
            used(entry, seconds as u64);
        }
        // A hit makes the oldest the most recent.
        assert_eq!(entry("Text a."), a);
        evict(cache, &name(&a), 2, MAX_BYTES).unwrap();
        assert!(a.exists() && !b.exists() && c.exists());
        // The entry just returned stays, however old and large it is.
        used(&a, 0);
        evict(cache, &name(&a), 1, MAX_BYTES).unwrap();
        assert!(a.exists() && !c.exists());
        let b = entry("Text b.");
        evict(cache, &name(&a), MAX_ENTRIES, 1).unwrap();
        assert!(a.exists() && !b.exists());
    }

    #[cfg(unix)]
    #[test]
    fn an_entry_that_cannot_be_removed_does_not_keep_the_others() {
        use std::os::unix::fs::PermissionsExt;
        let cache = source::Staging::new(&std::env::temp_dir()).unwrap();
        // From the most to the least recently used; the second one cannot be removed.
        let entries = ["a", "b", "c", "d"].map(|name| cache.path().join(name.repeat(64)));
        for (age, entry) in entries.iter().enumerate() {
            fs::create_dir_all(entry.join("folder")).unwrap();
            fs::write(entry.join("folder/file"), "").unwrap();
            let document = fs::File::create(entry.join(DOCUMENT)).unwrap();
            let used = SystemTime::UNIX_EPOCH + Duration::from_secs(10 - age as u64);
            document.set_modified(used).unwrap();
        }
        let locked = entries[1].join("folder");
        let lock = |mode| fs::set_permissions(&locked, fs::Permissions::from_mode(mode)).unwrap();
        lock(0o555);
        let evicted = evict(cache.path(), &"a".repeat(64), 1, MAX_BYTES);
        lock(0o755);
        assert!(evicted.is_err());
        assert_eq!(
            entries.map(|entry| entry.exists()),
            [true, true, false, false]
        );
    }

    #[test]
    fn an_account_keeps_a_bounded_number_of_conversions() {
        let project = paper("Text.");
        let root = project.path();
        for number in 0..MAX_ENTRIES + 3 {
            write(root, &format!("Text {number}."));
            assert!(converted(root).assets.exists());
        }
        let cache = root.parent().unwrap().join(FOLDER);
        assert_eq!(entries(&cache), MAX_ENTRIES);
    }
}
