//! Each editable My version has a local LaTeX project beside its saved text. Keeping it
//! below .research keeps imported papers and linked Overleaf projects out of the write path.
use super::*;
use reconstruction::{FigureError, LatexFigure, TOTAL_FIGURE_LIMIT};
use std::collections::BTreeMap;

pub(crate) const MAIN: &str = "my-version.tex";
const STAMP: &str = ".research/papertok-version-source";
/// The figures of the Reader's text that the project lacks, by name.
const MISSING_FIGURES: &str = ".research/papertok-missing-figures.json";
const CHANGED: &str = "My version changed. Reopen the paper to edit its current source.";
const DIRTY: &str =
    "This version has newer LaTeX edits. Build it in Editor and open the result in Reader first.";

/// LaTeX generated from Reader text. `assets` are the figures embedded in it. `figures` are
/// remote: `path` has no extension, and `tex` includes the download by that name.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    tex: String,
    assets: Vec<AssetInput>,
    #[serde(default)]
    figures: Vec<FigureInput>,
}

#[derive(Clone, Deserialize)]
struct AssetInput {
    path: String,
    src: String,
}

#[derive(Clone, Deserialize)]
struct FigureInput {
    path: String,
    url: String,
}

const ASSET_BYTES: usize = 16 * 1024 * 1024;
const ASSETS_BYTES: usize = 32 * 1024 * 1024;
const URL_BYTES: usize = 8 * 1024;

/// What a figure that could not be included leaves in its place, as the generator writes it.
const NO_FIGURE: &str = "\\emph{[Figure unavailable in LaTeX]}";

pub(super) fn path(root: &Path, id: &str) -> PathBuf {
    reader::directory(root).join(format!("{id}.source"))
}

fn current(root: &Path, id: &str) -> Result<()> {
    files::validate_tree(root)?;
    if reader::current_source_id(root)?.as_deref() != Some(id) {
        return Err(CHANGED.into());
    }
    Ok(())
}

pub(super) fn folder(root: &Path, id: &str) -> Result<PathBuf> {
    current(root, id)?;
    let dir = path(root, id);
    if history::restore_pending(&dir)? {
        return Err("Reopen the Editor to recover the interrupted restore.".into());
    }
    files::safe_file(&dir, MAIN)?;
    Ok(dir)
}

pub(super) fn clean(dir: &Path) -> Result<bool> {
    // The restored bytes can match the publication while the journal still protects a newer draft.
    if history::restore_pending(dir)? {
        return Ok(false);
    }
    let baseline = files::read_bytes(&dir.join(STAMP), 64)?;
    Ok(baseline == reader::source_revision(dir, MAIN)?.as_bytes())
}

/// A native offer must never drop an unpublished source edit, even after a restart.
pub(super) fn ensure_clean(root: &Path) -> Result<()> {
    if let Some(id) = reader::current_source_id(root)? {
        let dir = path(root, &id);
        if dir.exists() && !clean(&dir)? {
            return Err(DIRTY.into());
        }
    }
    Ok(())
}

/// The number in `figure-N`, the only shape a figure's name can have.
fn figure_number(name: &str) -> Option<usize> {
    let digits = name.strip_prefix("figure-")?;
    let number = digits.parse().ok()?;
    ((1..FILE_LIMIT).contains(&number) && digits == number.to_string()).then_some(number)
}

impl AssetInput {
    /// Its extension, the bytes its file starts with, and its data in base64.
    fn parts(&self) -> Result<(&'static str, &'static [u8], &str)> {
        let (header, data) = self
            .src
            .split_once(',')
            .ok_or("Missing Reader figure data.")?;
        let (extension, magic): (&str, &[u8]) = match header {
            "data:image/png;base64" => ("png", b"\x89PNG\r\n\x1a\n"),
            "data:image/jpeg;base64" => ("jpg", b"\xff\xd8\xff"),
            "data:application/pdf;base64" => ("pdf", b"%PDF-"),
            _ => return Err("Unsupported Reader figure.".into()),
        };
        Ok((extension, magic, data))
    }
}

impl Source {
    /// Checks every limit and name that needs no decoding, writing or download.
    pub(super) fn check(&self) -> Result<()> {
        if self.tex.is_empty() || self.tex.len() > TEXT_LIMIT || self.tex.contains('\0') {
            return Err("This version exceeds the 8 MB LaTeX file limit.".into());
        }
        if self.assets.len() + self.figures.len() >= FILE_LIMIT {
            return Err("The Reader version contains too many figures.".into());
        }
        let mut used = BTreeSet::new();
        let mut named = |name: Option<&str>| {
            name.and_then(figure_number)
                .is_some_and(|number| used.insert(number))
        };
        let mut total = 0;
        for asset in &self.assets {
            let (extension, _, data) = asset.parts()?;
            let name = asset.path.strip_suffix(extension);
            let size = data.len() / 4 * 3;
            total += size;
            if !named(name.and_then(|name| name.strip_suffix('.'))) || size > ASSET_BYTES + 2 {
                return Err("Invalid Reader figure name or size.".into());
            }
        }
        // Base64 pads each figure with up to two bytes.
        if total > ASSETS_BYTES + 2 * self.assets.len() {
            return Err("Invalid or oversized Reader figures.".into());
        }
        for figure in &self.figures {
            let web = ["https://", "http://"]
                .iter()
                .any(|scheme| figure.url.starts_with(scheme));
            if !named(Some(&figure.path)) || !web || figure.url.len() > URL_BYTES {
                return Err("Invalid Reader figure name or address.".into());
            }
        }
        Ok(())
    }
}

fn write_assets(dir: &Path, assets: Vec<AssetInput>) -> Result<()> {
    let mut total = 0;
    for asset in assets {
        let (_, magic, data) = asset.parts()?;
        let bytes = STANDARD
            .decode(data)
            .map_err(|_| "Invalid Reader figure data.")?;
        total += bytes.len();
        if !bytes.starts_with(magic) || total > ASSETS_BYTES {
            return Err("Invalid or oversized Reader figures.".into());
        }
        fs::write(dir.join(asset.path), bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The end of the `[options]{name}` at the start of `text`, and `name`. An option can hold
/// brackets and escaped braces inside its own braces, as a figure's description does.
fn included(text: &str) -> Option<(usize, &str)> {
    let skip = |at: usize| at + (text[at..].len() - text[at..].trim_start().len());
    let mut at = skip(0);
    if text[at..].starts_with('[') {
        let mut depth = 0;
        let mut characters = text[at + 1..].char_indices();
        let end = loop {
            match characters.next()? {
                (_, '\\') => {
                    characters.next();
                }
                (_, '{') => depth += 1,
                (_, '}') => depth -= 1,
                (end, ']') if depth == 0 => break end,
                _ => (),
            }
        };
        at = skip(at + 1 + end + 1);
    }
    let name = text[at..].strip_prefix('{')?;
    let end = name.find('}')?;
    Some((at + 1 + end + 1, name[..end].trim()))
}

/// `tex` with each `\includegraphics` of a `missing` figure replaced whole: naming a file that
/// is not there would stop the build.
fn without_figures(tex: &str, missing: &BTreeSet<String>) -> String {
    const COMMAND: &str = "\\includegraphics";
    let mut written = String::with_capacity(tex.len());
    let mut rest = tex;
    while let Some(at) = rest.find(COMMAND) {
        let (before, command) = rest.split_at(at);
        written.push_str(before);
        let arguments = &command[COMMAND.len()..];
        rest = match included(arguments) {
            Some((end, name)) if missing.contains(name) => {
                written.push_str(NO_FIGURE);
                &arguments[end..]
            }
            _ => {
                written.push_str(COMMAND);
                arguments
            }
        };
    }
    written + rest
}

/// The figures of the last source that one of them kept from being written, for its next
/// attempt. The account has one such folder, named as the staging folders are, so the sweep
/// removes it when nobody tries again.
#[derive(Default, Serialize, Deserialize)]
struct Downloads {
    /// A hash of the figures that source names.
    source: String,
    /// The file of each figure that arrived, by the figure's name.
    files: BTreeMap<String, String>,
    bytes: usize,
    /// The figures whose server answered that it could not give them, the latest one last.
    failed: Vec<String>,
}

impl Downloads {
    const RECORD: &str = "downloads.json";

    fn folder(account: &Path) -> PathBuf {
        account.join(format!(".import-{}", digest(b"reader figures")))
    }

    /// Puts in `dir` what an earlier attempt downloaded of `figures`, and answers whether there
    /// was one. A record that cannot be used only means downloading them again.
    fn resume(account: &Path, figures: &[FigureInput], dir: &Path) -> Result<(Self, bool)> {
        let names: Vec<_> = figures.iter().map(|f| (&f.path, &f.url)).collect();
        let source = digest(&serde_json::to_vec(&names).map_err(|e| e.to_string())?);
        let folder = Self::folder(account);
        let kept = fs::read(folder.join(Self::RECORD))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|kept| {
                let mut files = kept.files.values();
                kept.source == source
                    && files.all(|file| fs::copy(folder.join(file), dir.join(file)).is_ok())
            });
        let resumed = kept.is_some();
        let new = || Self {
            source,
            ..Self::default()
        };
        Ok((kept.unwrap_or_else(new), resumed))
    }

    /// Takes the figures out of `dir`, whose source is not going to be written.
    fn keep(&self, account: &Path, dir: &Path) -> Result<()> {
        let staged = source::Staging::new(account)?;
        for file in self.files.values() {
            fs::rename(dir.join(file), staged.path().join(file)).map_err(|e| e.to_string())?;
        }
        let record = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        fs::write(staged.path().join(Self::RECORD), record).map_err(|e| e.to_string())?;
        let folder = Self::folder(account);
        if folder.exists() {
            fs::remove_dir_all(&folder).map_err(|e| e.to_string())?;
        }
        fs::rename(staged.path(), folder).map_err(|e| e.to_string())
    }
}

/// Writes `source` in `dir`, an empty folder directly inside the account's. `download` gets a
/// remote figure's bytes and extension; one that is not there leaves a notice where the figure
/// was, and its name is returned. The source is kept once written, so it would lack that figure
/// for good: a failure that may pass is an error, and what arrived is kept for the next attempt.
/// Only a figure whose server fails again in that attempt is not there. The network's own
/// failures count against none, however many times they happen.
pub(super) fn generate(
    dir: &Path,
    source: Source,
    mut download: impl FnMut(&str) -> LatexFigure,
) -> Result<BTreeSet<String>> {
    source.check()?;
    write_assets(dir, source.assets)?;
    let account = dir.parent().ok_or("Missing account folder")?;
    let mut figures = source.figures;
    let (mut downloads, resumed) = Downloads::resume(account, &figures, dir)?;
    figures.retain(|figure| !downloads.files.contains_key(&figure.path));
    // The latest failure goes first, with all the time an attempt has. Those that already
    // failed twice go last, so they take none from the rest.
    let latest = downloads.failed.last().cloned();
    figures.sort_by_key(|figure| {
        if latest.as_ref() == Some(&figure.path) {
            0
        } else {
            1 + usize::from(downloads.failed.contains(&figure.path))
        }
    });
    let mut missing = BTreeSet::new();
    for figure in figures {
        let reason = match download(&figure.url) {
            // `download` counts only its own attempt.
            Ok((_, bytes)) if downloads.bytes + bytes.len() > TOTAL_FIGURE_LIMIT => {
                missing.insert(figure.path);
                continue;
            }
            Ok((extension, bytes)) => {
                let file = format!("{}.{extension}", figure.path);
                fs::write(dir.join(&file), &bytes).map_err(|e| e.to_string())?;
                downloads.bytes += bytes.len();
                downloads.files.insert(figure.path, file);
                continue;
            }
            Err(FigureError::Refused(_)) => {
                missing.insert(figure.path);
                continue;
            }
            Err(FigureError::Retry(_)) if downloads.failed.contains(&figure.path) => {
                missing.insert(figure.path);
                continue;
            }
            Err(FigureError::Stopped(reason)) => return Err(reason),
            Err(FigureError::Retry(reason)) => {
                downloads.failed.push(figure.path);
                reason
            }
            Err(FigureError::Unanswered(reason)) => {
                // Two failures of its server count only one after the other.
                downloads.failed.retain(|name| *name != figure.path);
                reason
            }
        };
        downloads.keep(account, dir)?;
        return Err(format!(
            "{reason} The LaTeX of this version needs its figures. Check your connection and try again."
        ));
    }
    let tex = if missing.is_empty() {
        source.tex
    } else {
        without_figures(&source.tex, &missing)
    };
    if tex.len() > TEXT_LIMIT {
        return Err("This version exceeds the 8 MB LaTeX file limit.".into());
    }
    fs::write(dir.join(MAIN), tex).map_err(|e| e.to_string())?;
    if resumed {
        let _ = fs::remove_dir_all(Downloads::folder(account));
    }
    Ok(missing)
}

/// The figures that the version's project at `dir` still says are unavailable.
pub(super) fn missing_figures(dir: &Path) -> Result<BTreeSet<String>> {
    let file = dir.join(MISSING_FIGURES);
    if !file.is_file() {
        return Ok(BTreeSet::new());
    }
    // An edit can have taken the notices out, or put the figures back.
    let tex = files::read_bytes(&files::safe_file(dir, MAIN)?, TEXT_LIMIT as u64)?;
    if !String::from_utf8_lossy(&tex).contains(NO_FIGURE) {
        return Ok(BTreeSet::new());
    }
    files::read_bytes(&file, TEXT_LIMIT as u64)
        .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string()))
        .map_err(|error| {
            format!("{MISSING_FIGURES}, the list of figures this version's LaTeX lacks, is damaged: {error}")
        })
}

/// Whether `tex` uses the command the Reader's generator writes for a formula it has no LaTeX
/// for. The compiler stops there, but the text conversion would drop the formula unnoticed.
pub(super) fn lacks_formula(tex: &str) -> bool {
    tex.lines().any(|line| {
        let mut escaped = false;
        let comment = line.find(|character| {
            let starts = character == '%' && !escaped;
            escaped = character == '\\' && !escaped;
            starts
        });
        line[..comment.unwrap_or(line.len())]
            .split("\\ReaderMissingFormula")
            .skip(1)
            // Its definition names it alone in braces. A letter makes it another command.
            .any(|after| !after.starts_with(|next: char| next == '}' || next.is_ascii_alphabetic()))
    })
}

pub(super) fn stamp(staged: &Path) -> Result<String> {
    files::validate_tree(staged)?;
    files::private_dir(&staged.join(".research"))?;
    let revision = reader::source_revision(staged, MAIN)?;
    fs::write(staged.join(STAMP), &revision).map_err(|e| e.to_string())?;
    fs::write(staged.join(".research/papertok-source"), "version").map_err(|e| e.to_string())?;
    Ok(revision)
}

/// Makes a copy of `tree` the source project of the build `id`, with nothing to build in it.
pub(super) fn adopt(root: &Path, id: &str, tree: &Path, revision: &str) -> Result<()> {
    let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    source::copy_folder(tree, staged.path())?;
    files::safe_file(staged.path(), MAIN)?;
    project::open(staged.path())?;
    // A version can bring another file with a \documentclass.
    project::choose_root_document(staged.path(), MAIN)?;
    if stamp(staged.path())? != revision {
        return Err("The source changed while it was being saved.".into());
    }
    fs::rename(staged.path(), path(root, id)).map_err(|error| error.to_string())
}

/// The project of the version `id`, recovered from an interrupted restore, if it has one.
fn existing(root: &Path, id: &str) -> Result<Option<EditorProject>> {
    current(root, id)?;
    let dir = path(root, id);
    if !dir.try_exists().map_err(|error| error.to_string())? {
        return Ok(None);
    }
    history::recover(&dir)?;
    files::safe_file(&dir, MAIN)?;
    opened(&dir, id).map(Some)
}

fn opened(dir: &Path, id: &str) -> Result<EditorProject> {
    Ok(EditorProject {
        missing_figures: missing_figures(dir)?,
        ..snapshot(dir, id)?
    })
}

fn install(root: &Path, id: &str, generated: &Path) -> Result<EditorProject> {
    // Another request can have written it while this one downloaded its figures.
    if let Some(project) = existing(root, id)? {
        return Ok(project);
    }
    stamp(generated)?;
    let dir = path(root, id);
    fs::rename(generated, &dir).map_err(|e| e.to_string())?;
    opened(&dir, id)
}

pub(crate) fn open(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    source: Option<Source>,
) -> Result<Option<EditorProject>> {
    let root = root_path(app, &lease.uid, paper_key)?;
    let check = || lease.check();
    open_at(
        lease,
        &root,
        id,
        source,
        reconstruction::latex_figures(&check),
    )
}

/// Opens the version's project, or writes it from `source`. The figures download without
/// OPERATIONS, so other papers do not wait for them.
fn open_at(
    lease: &Session,
    root: &Path,
    id: &str,
    source: Option<Source>,
    download: impl FnMut(&str) -> LatexFigure,
) -> Result<Option<EditorProject>> {
    {
        let _guard = lease.lock()?;
        if let Some(project) = lease.commit(|| existing(root, id))? {
            return Ok(Some(project));
        }
    }
    let Some(source) = source else {
        return Ok(None);
    };
    let generated = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    let missing = generate(generated.path(), source, download)?;
    if !missing.is_empty() {
        files::private_dir(&generated.path().join(".research"))?;
        let names = serde_json::to_vec(&missing).map_err(|e| e.to_string())?;
        history::atomic_write(&generated.path().join(MISSING_FIGURES), &names)?;
    }
    let _guard = lease.lock()?;
    lease
        .commit(|| install(root, id, generated.path()))
        .map(Some)
}

pub(super) struct Edit<'a> {
    pub file: &'a str,
    pub content: &'a str,
    pub expected: &'a str,
    pub reason: &'a str,
}

pub(super) fn write(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    edit: Edit<'_>,
) -> Result<EditorFile> {
    let _guard = lease.lock()?;
    let dir = folder(&root_path(app, &lease.uid, paper_key)?, id)?;
    let saved = lease.commit(|| {
        files::write_with_reason(&dir, edit.file, edit.content, edit.expected, edit.reason)
    })?;
    library::record_activity(app, lease, paper_key);
    Ok(saved)
}

/// A restore can return to the compiled bytes with a newer version history.
pub(super) fn retain(root: &Path, id: &str, source: &Path, revision: &str) -> Result<()> {
    let target = path(root, id);
    let built = target.try_exists().map_err(|error| error.to_string())?;
    if built && history::latest_id(source)? == history::latest_id(&target)? {
        return Ok(());
    }
    let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    reader_publication::copy_project(source, staged.path())?;
    if stamp(staged.path())? != revision {
        return Err("The source changed while saving this preview. Build it again.".into());
    }
    if built {
        reader_publication::exchange(staged.path(), &target)
    } else {
        fs::rename(staged.path(), target).map_err(|error| error.to_string())
    }
}

pub(crate) fn attached(app: &AppHandle, lease: &Session, paper_key: &str, id: &str) {
    let _ = app.emit(
        "editor-reader-pdf-attached",
        serde_json::json!({"uid": lease.uid, "paperKey": paper_key, "buildId": id}),
    );
}

pub(super) fn store_pdf(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    build_id: &str,
    encoded: &str,
) -> Result<bool> {
    if encoded.len() > (64usize * 1024 * 1024).div_ceil(3) * 4 {
        return Err("The PDF exceeds the 64 MB reader limit.".into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| "Invalid PDF data.")?;
    let _guard = lease.lock()?;
    let root = root_path(app, &lease.uid, paper_key)?;
    if !reader::awaiting_pdf(&root, build_id)? {
        return Ok(false);
    }
    let updated = lease.commit(|| reader::attach_pdf(&root, build_id, &bytes))?;
    if updated.is_some() {
        attached(app, lease, paper_key, build_id);
    }
    Ok(updated.is_some())
}

/// Builds the version's project for Editor. A project with nothing to build answers with its
/// saved PDF, and `None` when the version has none yet.
pub(crate) fn build(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
) -> Result<Option<Build>> {
    lease.check()?;
    let _compiler = COMPILES
        .lock()
        .map_err(|_| "Restart PaperTok before compiling again.")?;
    let root = root_path(app, &lease.uid, paper_key)?;
    let (staged, version, revision, selection) = {
        let _guard = lease.lock()?;
        let version = folder(&root, id)?;
        let same = clean(&version)?;
        lease.commit(|| history::capture(&version, "Build source"))?;
        if same {
            return reader::saved_source_build(&root, id);
        }
        let staged = reader_snapshot(&root, &version)?;
        let revision = reader::source_revision(staged.path(), MAIN)?;
        let selection = reader::saved_selection(&root)?;
        (staged, version, revision, selection)
    };
    let stop = || lease.check().is_err();
    let account = root.parent().ok_or("Missing account folder")?;
    // Converted before the compiler writes into the folder, so `revision` still names what is
    // read.
    let text = reader_conversions::convert(account, staged.path(), MAIN, &revision, &stop);
    let mut result = compile::build(staged.path(), MAIN, &stop)?;
    if !result.success {
        return Ok(Some(result));
    }
    if result.pdf_base64.is_none() {
        return Err("The compiler did not return a PDF.".into());
    }
    // A changed source must produce both representations before it can replace readable text.
    let text = text.map_err(|failure| failure.message)?;
    let _guard = lease.lock()?;
    lease.commit(|| {
        selection.check_build_target(&root)?;
        current(&root, id)?;
        if reader::source_revision(&version, MAIN)? != revision {
            return Err("The source changed during compilation. Build it again.".into());
        }
        let saved = reader::persist(
            &root,
            MAIN,
            &revision,
            "reader",
            None,
            &result,
            reader::Text::Version(text, version),
        )?;
        record_saved_build(&mut result, saved);
        Ok(())
    })?;
    Ok(Some(result))
}

/// How compiling the PDF of a version ended.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum PdfBuild {
    Attached,
    Failed {
        reason: PdfFailure,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PdfFailure {
    NoTex,
    NoSource,
    StaleSource,
    BuildFailed,
    Cancelled,
}

impl From<PdfFailure> for PdfBuild {
    fn from(reason: PdfFailure) -> Self {
        Self::Failed {
            reason,
            detail: None,
        }
    }
}

/// Compiles the PDF of a version saved with its Reader text alone, from the source that text
/// was made of, and attaches it.
pub(super) fn build_pdf(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    request_id: &str,
) -> Result<PdfBuild> {
    let root = root_path(app, &lease.uid, paper_key)?;
    let (built, new) = reader_publication::watched(request_id, |stop| {
        build_pdf_at(
            lease,
            &root,
            id,
            compile::installed(),
            &compile::build,
            stop,
        )
    })?;
    if new {
        attached(app, lease, paper_key, id);
    }
    Ok(built)
}

type Compile<'a> = &'a dyn Fn(&Path, &str, &dyn Fn() -> bool) -> Result<Build>;

/// `build_pdf` with the compiler, and whether this call attached the PDF.
fn build_pdf_at(
    lease: &Session,
    root: &Path,
    id: &str,
    installed: bool,
    compile: Compile,
    stop: &dyn Fn() -> bool,
) -> Result<(PdfBuild, bool)> {
    let has_pdf = || -> Result<bool> {
        let _guard = lease.lock()?;
        Ok(reader::build_source(root, id)?.has_pdf)
    };
    if has_pdf()? {
        return Ok((PdfBuild::Attached, false));
    }
    if !installed {
        return Ok((PdfFailure::NoTex.into(), false));
    }
    let stop = || stop() || lease.check().is_err();
    let Some(_compiler) = compiler(&stop)? else {
        lease.check()?;
        return Ok((PdfFailure::Cancelled.into(), false));
    };
    let (staged, document) = {
        let _guard = lease.lock()?;
        let saved = reader::build_source(root, id)?;
        // Another request for this version can have compiled it while this one waited.
        if saved.has_pdf {
            return Ok((PdfBuild::Attached, false));
        }
        let dir = if saved.version {
            path(root, id)
        } else {
            root.to_path_buf()
        };
        if !has_source_project(&dir) {
            return Ok((PdfFailure::NoSource.into(), false));
        }
        let unchanged = if saved.version {
            clean(&dir)?
        } else {
            // Saving the reader's highlights and notes writes them in this source.
            source_state(&dir)?.is_some_and(|current| current.root_file == saved.root_file)
                && reader_change::only_annotations_since(&dir, &saved.revision)?
        };
        if !unchanged {
            return Ok((PdfFailure::StaleSource.into(), false));
        }
        (reader_snapshot(root, &dir)?, saved.root_file)
    };
    let built = match compile(staged.path(), &document, &stop) {
        Err(message) if message == compile::CANCELLED => {
            lease.check()?;
            return Ok((PdfFailure::Cancelled.into(), false));
        }
        // Another engine than the one this source needs is installed.
        Err(message) if message == compile::INSTALL => {
            return Ok((PdfFailure::NoTex.into(), false));
        }
        Err(message) if message == compile::LIMIT => {
            let failed = PdfBuild::Failed {
                reason: PdfFailure::BuildFailed,
                detail: Some(message),
            };
            return Ok((failed, false));
        }
        built => built?,
    };
    if !built.success {
        let failed = PdfBuild::Failed {
            reason: PdfFailure::BuildFailed,
            detail: compile::tex_error(&built.log)
                .map(|detail| detail.chars().take(2000).collect()),
        };
        return Ok((failed, false));
    }
    let bytes = reader::built_pdf(&built)?;
    let _guard = lease.lock()?;
    if stop() {
        return Ok((PdfFailure::Cancelled.into(), false));
    }
    let new = lease
        .commit(|| reader::attach_pdf(root, id, &bytes))?
        .is_some();
    // The printed PDF can have been stored meanwhile; a version that is gone is an error.
    if !new && !reader::build_source(root, id)?.has_pdf {
        return Err(CHANGED.into());
    }
    Ok((PdfBuild::Attached, new))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edition(root: &Path) -> String {
        fs::write(root.join("main.tex"), "Unchanged original").unwrap();
        let native = serde_json::json!({
            "body": [{"t":"p","children":[{"t":"text","text":"Translated."}]}]
        });
        let saved = reader::earlier::native(root, &"1".repeat(64), native);
        reader::select(root, Some(&saved.build_id)).unwrap();
        saved.build_id
    }

    fn inputs() -> Source {
        Source {
            tex: r"\documentclass{article}\begin{document}Translated.\end{document}".into(),
            assets: vec![AssetInput {
                path: "figure-1.pdf".into(),
                src: format!(
                    "data:application/pdf;base64,{}",
                    STANDARD.encode(b"%PDF-1.6")
                ),
            }],
            figures: Vec::new(),
        }
    }

    /// What `open_at` does with OPERATIONS held, for figures that are all embedded.
    fn prepare(root: &Path, id: &str, source: Option<Source>) -> Result<Option<EditorProject>> {
        if let Some(project) = existing(root, id)? {
            return Ok(Some(project));
        }
        let Some(source) = source else {
            return Ok(None);
        };
        let generated = source::Staging::new(root)?;
        generate(generated.path(), source, |_| unreachable!())?;
        install(root, id, generated.path()).map(Some)
    }

    fn built_pdf() -> Build {
        Build {
            success: true,
            engine: None,
            pdf_base64: Some(STANDARD.encode(b"%PDF-1.6\nEdited.")),
            log: String::new(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    fn save_preview(
        root: &Path,
        dir: &Path,
        text: reader_conversions::Conversion,
    ) -> Result<ReaderBuild> {
        let version = reader::Text::Version(text, dir.into());
        reader::persist(
            root,
            MAIN,
            &reader::source_revision(dir, MAIN).unwrap(),
            "reader",
            None,
            &built_pdf(),
            version,
        )
    }

    fn preview(root: &Path, dir: &Path) -> String {
        save_preview(
            root,
            dir,
            reader_conversions::Conversion::paragraph("Edited."),
        )
        .unwrap()
        .build_id
    }

    #[test]
    fn a_clean_project_shares_the_saved_pdf_even_when_printed_by_reader() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        assert!(clean(&dir).unwrap());
        assert!(reader::saved_source_build(root, &id).unwrap().is_none());
        let printed = b"%PDF-1.6\nReader formula";
        reader::attach_pdf(root, &id, printed).unwrap().unwrap();
        let build = reader::saved_source_build(root, &id).unwrap().unwrap();
        assert_eq!(build.build_id.as_deref(), Some(id.as_str()));
        assert_ne!(build.pdf_base64, built_pdf().pdf_base64);
        assert_eq!(build.pdf_base64, Some(STANDARD.encode(printed)));
    }

    /// A version saved from its source with its text alone, as a staged publication does.
    fn text_only(root: &Path) -> String {
        fs::write(root.join("main.tex"), "Unchanged original").unwrap();
        let tree = source::Staging::new(root).unwrap();
        fs::write(tree.path().join(MAIN), inputs().tex).unwrap();
        let revision = reader::source_revision(tree.path(), MAIN).unwrap();
        let text = Ok(reader_conversions::Conversion::paragraph("Translated."));
        let saved = reader::persist_version(root, &revision, tree.path(), None, text).unwrap();
        assert!(saved.text_available && !saved.has_pdf && !saved.pdf_only);
        reader::select(root, Some(&saved.build_id)).unwrap();
        saved.build_id
    }

    fn compiled(result: Result<Build>) -> impl Fn(&Path, &str, &dyn Fn() -> bool) -> Result<Build> {
        let result = std::cell::RefCell::new(Some(result));
        move |_, document, _| {
            assert_eq!(document, MAIN);
            result.borrow_mut().take().expect("Compiled twice")
        }
    }

    #[test]
    fn the_pdf_of_a_version_is_compiled_once_from_its_own_source() {
        let _account = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-source-pdf".into())).unwrap();
        let lease = session("reader-source-pdf").unwrap();
        let project = session_tests::Project::new();
        let root = project.path();
        let id = text_only(root);
        assert!(reader::pdf(root, Some(&id)).unwrap().is_none());
        let text = serde_json::to_value(reader::document(root, None).unwrap()).unwrap();
        let build = |compile: Compile, stop: &dyn Fn() -> bool| {
            build_pdf_at(&lease, root, &id, true, compile, stop).unwrap()
        };
        let never: Compile = &|_, _, _| panic!("Compiled");
        let failed = |reason| (PdfBuild::from(reason), false);
        assert_eq!(
            build_pdf_at(&lease, root, &id, false, never, &|| false).unwrap(),
            failed(PdfFailure::NoTex)
        );
        let cancelled = compiled(Err(compile::CANCELLED.into()));
        assert_eq!(build(&cancelled, &|| false), failed(PdfFailure::Cancelled));
        let no_engine = compiled(Err(compile::INSTALL.into()));
        assert_eq!(build(&no_engine, &|| false), failed(PdfFailure::NoTex));
        let broken = compiled(Ok(Build {
            success: false,
            pdf_base64: None,
            log: "! Undefined control sequence.\nl.3 \\nope".into(),
            ..built_pdf()
        }));
        let (outcome, attached) = build(&broken, &|| false);
        let outcome = serde_json::to_value(outcome).unwrap();
        assert_eq!(outcome["status"], "failed");
        assert_eq!(outcome["reason"], "build_failed");
        assert!(outcome["detail"].as_str().unwrap().contains("Undefined"));
        assert!(!attached && reader::awaiting_pdf(root, &id).unwrap());

        let done = compiled(Ok(built_pdf()));
        assert_eq!(build(&done, &|| false), (PdfBuild::Attached, true));
        assert_eq!(build(never, &|| false), (PdfBuild::Attached, false));
        let pdf = serde_json::to_value(reader::pdf(root, None).unwrap()).unwrap();
        assert_eq!(pdf["pdfBase64"].as_str(), built_pdf().pdf_base64.as_deref());
        let with_pdf = serde_json::to_value(reader::document(root, None).unwrap()).unwrap();
        assert_eq!(with_pdf["fullText"], text["fullText"]);
        assert_eq!(with_pdf["buildId"], text["buildId"]);
        set_account(None).unwrap();
    }

    #[test]
    fn a_version_whose_source_changed_or_is_gone_gets_no_pdf() {
        let _account = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-source-pdf".into())).unwrap();
        let lease = session("reader-source-pdf").unwrap();
        let project = session_tests::Project::new();
        let root = project.path();
        let id = text_only(root);
        let never: Compile = &|_, _, _| panic!("Compiled");
        let build = || build_pdf_at(&lease, root, &id, true, never, &|| false).unwrap();
        let main = path(root, &id).join(MAIN);
        fs::write(&main, "Edited since").unwrap();
        assert_eq!(build(), (PdfFailure::StaleSource.into(), false));
        assert_eq!(fs::read_to_string(&main).unwrap(), "Edited since");
        fs::remove_dir_all(path(root, &id)).unwrap();
        assert_eq!(build(), (PdfFailure::NoSource.into(), false));
        // A version edited in the Reader never had a source.
        let id = edition(root);
        let native = build_pdf_at(&lease, root, &id, true, never, &|| false).unwrap();
        assert_eq!(native, (PdfFailure::NoSource.into(), false));
        assert!(build_pdf_at(&lease, root, &"f".repeat(64), true, never, &|| false).is_err());
        set_account(None).unwrap();
    }

    #[test]
    fn a_highlight_made_after_a_version_of_the_project_leaves_its_pdf_to_build() {
        let paper = reader_staging::tests::Paper::with_project(reader_staging::tests::MAIN_TEX);
        let root = &paper.root;
        let revision = reader::source_revision(root, "main.tex").unwrap();
        let text = reader_conversions::Conversion::paragraph("Second file, unchanged.");
        let text = reader::Text::Converted(Ok(text));
        let saved = reader::persist(root, "main.tex", &revision, "import", None, None, text);
        let id = saved.unwrap().build_id;
        reader::select(root, Some(&id)).unwrap();
        reader_change::begin(root, reader_change::Kind::Annotations).unwrap();
        let rows = serde_json::json!([{
            "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0,
        }]);
        reader_annotations::sync_for_tests(root, rows);
        assert_ne!(reader::source_revision(root, "main.tex").unwrap(), revision);
        let build =
            |compile: Compile| build_pdf_at(&paper.lease, root, &id, true, compile, &|| false);

        let results = fs::read_to_string(root.join("results.tex")).unwrap();
        fs::write(root.join("results.tex"), format!("{results} Edited.")).unwrap();
        let edited = build(&|_, _, _| panic!("Compiled")).unwrap();
        assert_eq!(edited, (PdfFailure::StaleSource.into(), false));

        fs::write(root.join("results.tex"), results).unwrap();
        let built = build(&|_, _, _| Ok(built_pdf())).unwrap();
        assert_eq!(built, (PdfBuild::Attached, true));
        assert!(reader::pdf(root, Some(&id)).unwrap().is_some());
    }

    #[test]
    fn a_text_only_version_compiles_with_tex() {
        let _account = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-source-pdf".into())).unwrap();
        let lease = session("reader-source-pdf").unwrap();
        let project = session_tests::Project::new();
        let root = project.path();
        let id = text_only(root);
        let built = build_pdf_at(&lease, root, &id, true, &compile::build, &|| false).unwrap();
        assert_eq!(built, (PdfBuild::Attached, true));
        assert!(reader::pdf(root, Some(&id)).unwrap().is_some());
        assert!(clean(&path(root, &id)).unwrap());
        set_account(None).unwrap();
    }

    #[test]
    fn figure_names_are_checked_by_shape_and_never_repeat() {
        let folder = || source::Staging::new(&std::env::temp_dir()).unwrap();
        let named = |assets: &[&str], figures: &[&str]| {
            let mut source = inputs();
            let src = source.assets.remove(0).src;
            source.assets = assets
                .iter()
                .map(|name| AssetInput {
                    path: (*name).into(),
                    src: src.clone(),
                })
                .collect();
            source.figures = figures
                .iter()
                .map(|name| FigureInput {
                    path: (*name).into(),
                    url: "https://arxiv.org/html/2312.00752v2/x.png".into(),
                })
                .collect();
            source
        };
        let png = |_: &str| -> LatexFigure { Ok(("png", b"\x89PNG".to_vec())) };
        let dir = folder();
        let source = named(&["figure-3.pdf", "figure-9.pdf"], &["figure-2", "figure-5"]);
        assert!(generate(dir.path(), source, png).unwrap().is_empty());
        for name in [
            "figure-3.pdf",
            "figure-9.pdf",
            "figure-2.png",
            "figure-5.png",
        ] {
            assert!(dir.path().join(name).exists(), "{name}");
        }
        for (assets, figures) in [
            (&["figure-1.pdf", "figure-1.pdf"][..], &[][..]),
            (&["figure-1.pdf"], &["figure-1"]),
            (&[], &["figure-2", "figure-2"]),
            (&["figure-0.pdf"], &[]),
            (&["figure-01.pdf"], &[]),
            (&["figure-1.png"], &[]),
            (&[], &["../figure-1"]),
            (&[], &["figure-1.png"]),
        ] {
            let dir = folder();
            let refused = generate(dir.path(), named(assets, figures), |_| {
                panic!("Downloaded before every name was checked")
            });
            assert!(refused.is_err(), "{assets:?} {figures:?}");
        }
        // Earlier frontends send no list of remote figures.
        let old = serde_json::json!({"tex": "Text", "assets": []});
        let old: Source = serde_json::from_value(old).unwrap();
        assert!(old.figures.is_empty());
    }

    #[test]
    fn editor_downloads_a_versions_figures_and_marks_the_ones_it_cannot_get() {
        let _account = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-source-figures".into())).unwrap();
        let lease = session("reader-source-figures").unwrap();
        let project = session_tests::Project::new();
        let root = project.path();
        let id = edition(root);
        let source = serde_json::json!({
            "tex": "\\includegraphics [alt={[a]}] {figure-1}\\includegraphics{figure-2}",
            "assets": [],
            "figures": [
                {"path": "figure-1", "url": "https://example.com/refused.png"},
                {"path": "figure-2", "url": "https://arxiv.org/html/2312.00752v2/x2.png"},
            ],
        });
        let source: Source = serde_json::from_value(source).unwrap();
        let offline = |url: &str| match url.contains("refused") {
            true => Err(FigureError::Refused("Refused".into())),
            false => Err(FigureError::Unanswered("The network is down.".into())),
        };
        let saved = || fs::read_dir(reader::directory(root)).unwrap().count();
        let before = saved();
        let error = open_at(&lease, root, &id, Some(source.clone()), offline).err();
        assert!(error.unwrap().contains("try again"));
        assert_eq!(saved(), before);
        assert!(!path(root, &id).exists());

        let download = |url: &str| match url.contains("refused") {
            true => Err(FigureError::Refused("Refused".into())),
            false => Ok(("jpg", b"\xff\xd8\xff".to_vec())),
        };
        let missing = |project: Result<Option<EditorProject>>| {
            serde_json::to_value(project.unwrap().unwrap()).unwrap()["missingFigures"].take()
        };
        let opened = open_at(&lease, root, &id, Some(source), download);
        assert_eq!(missing(opened), serde_json::json!(["figure-1"]));
        let dir = folder(root, &id).unwrap();
        assert!(clean(&dir).unwrap());
        assert_eq!(
            fs::read_to_string(dir.join(MAIN)).unwrap(),
            format!("{NO_FIGURE}\\includegraphics{{figure-2}}")
        );
        assert!(dir.join("figure-2.jpg").exists());
        // It is written once: a later open downloads nothing.
        let reopen = || open_at(&lease, root, &id, Some(inputs()), |_| panic!("Downloaded"));
        assert_eq!(missing(reopen()), serde_json::json!(["figure-1"]));
        let main = files::read(&dir, MAIN).unwrap();
        files::write(&dir, MAIN, "Without the notice", &main.revision).unwrap();
        assert!(missing(reopen()).is_null());
        set_account(None).unwrap();
    }

    /// An attempt to write a source: its text and the figures it lacks, or why it failed, and
    /// the numbers of the figures it asked for.
    struct Attempt {
        written: Result<(Vec<String>, String)>,
        asked: Vec<usize>,
    }

    fn attempt(
        account: &source::Staging,
        count: usize,
        download: impl Fn(usize) -> LatexFigure,
    ) -> Attempt {
        let figures: Vec<_> = (1..=count)
            .map(|number| {
                let url = format!("https://arxiv.org/html/2312.00752v2/{number}");
                serde_json::json!({"path": format!("figure-{number}"), "url": url})
            })
            .collect();
        let tex: String = (1..=count)
            .map(|number| format!("\\includegraphics{{figure-{number}}}"))
            .collect();
        let source = serde_json::json!({"tex": tex, "assets": [], "figures": figures});
        let source = serde_json::from_value(source).unwrap();
        let dir = source::Staging::new(account.path()).unwrap();
        let mut asked = Vec::new();
        let missing = generate(dir.path(), source, |url| {
            let number = url.rsplit('/').next().unwrap().parse().unwrap();
            asked.push(number);
            download(number)
        });
        let written = missing.map(|missing| {
            for number in 1..=count {
                let name = format!("figure-{number}");
                let there = dir.path().join(format!("{name}.png")).exists();
                assert_eq!(there, !missing.contains(&name), "{name}");
            }
            let tex = fs::read_to_string(dir.path().join(MAIN)).unwrap();
            (missing.into_iter().collect(), tex)
        });
        Attempt { written, asked }
    }

    fn arrived() -> LatexFigure {
        Ok(("png", b"\x89PNG".to_vec()))
    }

    fn unavailable() -> LatexFigure {
        Err(FigureError::Retry("The server is down.".into()))
    }

    #[test]
    fn a_figure_that_fails_twice_is_left_out_and_the_others_are_not_asked_for_again() {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let second_fails = |number| match number {
            2 => unavailable(),
            _ => arrived(),
        };
        let Attempt { written, asked } = attempt(&account, 3, second_fails);
        assert!(written.unwrap_err().contains("try again"));
        assert_eq!(asked, [1, 2]);
        let Attempt { written, asked } = attempt(&account, 3, second_fails);
        let (missing, tex) = written.unwrap();
        assert_eq!(missing, ["figure-2"]);
        assert_eq!(
            tex,
            format!("\\includegraphics{{figure-1}}{NO_FIGURE}\\includegraphics{{figure-3}}")
        );
        assert_eq!(asked, [2, 3]);
        // Once it is written, nothing is left of the attempts.
        assert_eq!(fs::read_dir(account.path()).unwrap().count(), 0);
        assert_eq!(attempt(&account, 3, |_| arrived()).asked, [1, 2, 3]);
    }

    fn offline() -> LatexFigure {
        Err(FigureError::Unanswered("The network is down.".into()))
    }

    #[test]
    fn a_figure_is_never_left_out_because_the_network_is_down() {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        for _ in 0..3 {
            let error = attempt(&account, 1, |_| offline()).written.unwrap_err();
            assert!(error.contains("try again"));
        }
        let (missing, tex) = attempt(&account, 1, |_| arrived()).written.unwrap();
        assert!(missing.is_empty());
        assert_eq!(tex, "\\includegraphics{figure-1}");
        assert_eq!(fs::read_dir(account.path()).unwrap().count(), 0);

        // Nor does it count between two failures of the figure's server.
        for download in [unavailable, offline, unavailable] {
            assert!(attempt(&account, 1, |_| download()).written.is_err());
        }
        let (missing, _) = attempt(&account, 1, |_| unavailable()).written.unwrap();
        assert_eq!(missing, ["figure-1"]);
    }

    #[test]
    fn a_slow_network_gets_every_figure_in_several_attempts() {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        // Each attempt has time for one figure and then runs out of it.
        for number in 1..=3 {
            let Attempt { written, asked } = attempt(&account, 4, |asked| match asked == number {
                true => arrived(),
                false => offline(),
            });
            assert!(written.is_err());
            assert_eq!(asked, [number, number + 1]);
            // Only the last source that failed keeps its figures.
            assert_eq!(fs::read_dir(account.path()).unwrap().count(), 1);
        }
        let Attempt { written, asked } = attempt(&account, 4, |_| arrived());
        assert!(written.unwrap().0.is_empty());
        assert_eq!(asked, [4]);
    }

    #[test]
    fn an_attempt_that_was_stopped_counts_against_no_figure() {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        for _ in 0..2 {
            let Attempt { written, .. } = attempt(&account, 2, |_| {
                Err(FigureError::Stopped("It ended.".into()))
            });
            assert_eq!(written.unwrap_err(), "It ended.");
        }
        assert!(attempt(&account, 2, |_| unavailable()).written.is_err());
        // The first figure failed twice, but the second one stops the source: the first is
        // tried once more after it.
        let Attempt { written, asked } = attempt(&account, 2, |_| unavailable());
        assert!(written.is_err());
        assert_eq!(asked, [1, 2]);
        let Attempt { written, asked } = attempt(&account, 2, |_| arrived());
        assert!(written.unwrap().0.is_empty());
        assert_eq!(asked, [2, 1]);
    }

    #[test]
    fn a_damaged_list_of_missing_figures_is_an_error_that_names_it() {
        let dir = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::create_dir(dir.path().join(".research")).unwrap();
        fs::write(dir.path().join(MAIN), NO_FIGURE).unwrap();
        fs::write(dir.path().join(MISSING_FIGURES), "[\"figure-1").unwrap();
        let error = missing_figures(dir.path()).unwrap_err();
        assert!(
            error.contains("papertok-missing-figures.json") && error.contains("damaged"),
            "{error}"
        );
    }

    #[test]
    fn reopening_a_generated_project_recovers_an_interrupted_history_restore() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let main = files::read(&dir, MAIN).unwrap();
        files::write(&dir, MAIN, "Draft before restore", &main.revision).unwrap();
        history::capture(&dir, "Before restore").unwrap();
        let previous = history::latest_id(&dir).unwrap().unwrap();
        let journal = dir.join(".research/papertok-history/restore.json");
        fs::write(&journal, serde_json::to_vec(&previous).unwrap()).unwrap();
        fs::write(dir.join(MAIN), inputs().tex).unwrap();
        assert_eq!(ensure_clean(root).unwrap_err(), DIRTY);
        assert!(folder(root, &id).is_err());
        assert!(journal.exists());
        fs::remove_file(dir.join(MAIN)).unwrap();

        let opened = prepare(root, &id, None).unwrap().unwrap();
        assert!(opened.files.iter().any(|entry| entry.path == MAIN));
        let recovered = folder(root, &id).unwrap();
        assert_eq!(
            files::read(&recovered, MAIN).unwrap().content,
            "Draft before restore"
        );
        assert!(!journal.exists());
        assert!(!clean(&recovered).unwrap());
    }

    #[test]
    fn a_generated_project_keeps_manual_and_agent_edits_across_a_build() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let user = files::write(&dir, MAIN, "My draft", &initial.revision).unwrap();
        let agent =
            files::write_with_reason(&dir, MAIN, "With agent edit", &user.revision, "Agent edit")
                .unwrap();
        let edited = files::write(&dir, MAIN, "Before build", &agent.revision).unwrap();
        history::capture(&dir, "Build source").unwrap();
        files::write(&dir, MAIN, "After build", &edited.revision).unwrap();
        let revisions = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        let rows = revisions["versions"].as_array().unwrap();
        assert_eq!(rows.len(), 5);
        for (row, expected) in [(1, "Before build"), (2, "With agent edit"), (3, "My draft")] {
            history::restore(&dir, rows[row]["id"].as_str().unwrap()).unwrap();
            assert_eq!(files::read(&dir, MAIN).unwrap().content, expected);
        }
    }

    #[test]
    fn a_reader_preview_without_body_blocks_keeps_the_current_text_and_latex() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let abstract_only = || {
            let mut text = reader_conversions::Conversion::paragraph("Summary only.");
            let full_text = &mut text.document.full_text;
            full_text["abstract"] = full_text["body"].take();
            full_text["body"] = serde_json::json!([]);
            text
        };
        let compiled = reader::persist(
            root,
            "main.tex",
            &reader::source_revision(root, "main.tex").unwrap(),
            "import",
            None,
            &built_pdf(),
            reader::Text::Converted(Ok(abstract_only())),
        )
        .unwrap();
        assert!(reader::pdf(root, Some(&compiled.build_id))
            .unwrap()
            .is_some());
        assert!(reader::select(root, Some(&compiled.build_id)).is_err());
        assert_eq!(reader::selected(root).unwrap().unwrap().build_id, id);
        assert_eq!(files::read(&dir, MAIN).unwrap().content, initial.content);

        files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        assert!(save_preview(root, &dir, abstract_only()).is_err());
        assert_eq!(reader::selected(root).unwrap().unwrap().build_id, id);
        assert!(reader::document(root, Some(&id)).unwrap().is_some());
        assert_eq!(files::read(&dir, MAIN).unwrap().content, "Edited.");
    }

    #[test]
    fn only_the_current_version_can_create_its_own_project_and_embedded_assets() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        assert!(prepare(root, &id, None).unwrap().is_none());
        for wrong in ["..", &"f".repeat(64)] {
            assert!(prepare(root, wrong, Some(inputs())).is_err());
        }
        let mut bad = inputs();
        bad.assets[0].path = "../main.tex".into();
        assert!(prepare(root, &id, Some(bad)).is_err());
        assert!(!path(root, &id).exists());
        let mut bad = inputs();
        bad.assets[0].src = "data:application/pdf;base64,SGVsbG8=".into();
        assert!(prepare(root, &id, Some(bad)).is_err());
        let opened = prepare(root, &id, Some(inputs())).unwrap().unwrap();
        assert_eq!(opened.source, "version");
        assert_eq!(opened.root_file.as_deref(), Some(MAIN));
        let dir = folder(root, &id).unwrap();
        assert_eq!(fs::read(dir.join("figure-1.pdf")).unwrap(), b"%PDF-1.6");
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Unchanged original"
        );
        assert!(reader::editor_preview(root, None).unwrap().is_none());
        assert_eq!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .build_id,
            id
        );
        ensure_clean(root).unwrap();
    }

    #[test]
    fn opening_a_restored_preview_keeps_the_edits_made_after_the_build() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let first = files::write(&dir, MAIN, "First", &initial.revision).unwrap();
        history::capture(&dir, "Build source").unwrap();
        let compiled = preview(root, &dir);
        let at_build = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        files::write(&dir, MAIN, "Second", &first.revision).unwrap();
        history::restore(&dir, at_build["versions"][0]["id"].as_str().unwrap()).unwrap();
        let before = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        assert_eq!(files::read(&dir, MAIN).unwrap().content, "First");

        reader::select(root, Some(&compiled)).unwrap();
        let active = folder(root, &compiled).unwrap();
        assert!(clean(&active).unwrap());
        assert_eq!(files::read(&active, MAIN).unwrap().content, "First");
        let after = serde_json::to_value(history::list(&active).unwrap()).unwrap();
        assert_eq!(after["versions"], before["versions"]);
        history::restore(&active, before["versions"][1]["id"].as_str().unwrap()).unwrap();
        assert_eq!(files::read(&active, MAIN).unwrap().content, "Second");
    }

    #[test]
    fn restoring_the_published_source_discards_the_earlier_preview_in_editor() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let edit = files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        let previous = preview(root, &dir);
        files::write(&dir, MAIN, &initial.content, &edit.revision).unwrap();
        let current = reader::editor_preview(root, Some(&id)).unwrap().unwrap();
        assert_eq!(current.build_id, id);
        assert!(!current.stale);
        assert!(reader::select(root, Some(&previous)).is_err());
    }

    #[test]
    fn later_edits_survive_an_old_preview_another_prepare_and_a_switch_to_original() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let saved = files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        assert!(ensure_clean(root).is_err());
        assert!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .stale
        );
        let older = preview(root, &dir);
        assert!(reader::editor_preview(root, None).unwrap().is_none());
        let current = reader::editor_preview(root, Some(&id)).unwrap().unwrap();
        assert_eq!(current.build_id, older);
        assert!(!current.stale);
        files::write(&dir, MAIN, "Later edit.", &saved.revision).unwrap();
        reader::original(root).unwrap();
        assert!(ensure_clean(root).is_err());
        assert!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .stale
        );
        assert!(reader::select(root, Some(&older)).is_err());
        assert_eq!(reader::latest(root).unwrap().unwrap().build_id, id);
        prepare(root, &id, Some(inputs())).unwrap();
        assert_eq!(files::read(&dir, MAIN).unwrap().content, "Later edit.");
        let rebuilt = preview(root, &dir);
        reader::select(root, Some(&rebuilt)).unwrap();
        assert!(folder(root, &id).is_err());
        let active = folder(root, &rebuilt).unwrap();
        assert_eq!(files::read(&active, MAIN).unwrap().content, "Later edit.");
        let revisions = serde_json::to_value(history::list(&active).unwrap()).unwrap();
        assert!(revisions["versions"].as_array().unwrap().len() >= 2);
        assert!(reader::document(root, Some(&rebuilt)).unwrap().is_some());
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Unchanged original"
        );
        ensure_clean(root).unwrap();
    }
}
