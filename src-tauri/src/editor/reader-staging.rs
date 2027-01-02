//! Private copies of a paper's LaTeX that the reader's agent edits. Nothing here reaches the
//! paper's project, My version or Original until the reader accepts the offer, which
//! `reader-staged-publication.rs` publishes. They live in the account folder, outside every
//! project, so a project's copies never carry one and deleting the account removes them all.
use super::*;
use std::{
    collections::BTreeMap,
    io::{Read, Write as _},
};

const FOLDER: &str = "staged";
const TREE: &str = "tree";
const MANIFEST: &str = "staging.json";
/// The hash of each file as it was staged, by path.
const HASHES: &str = "base.json";
/// The main file of a generated source as it was staged. Nothing else keeps it.
const BASE_MAIN: &str = "base.tex";
const PER_PAPER: usize = 4;
const PER_ACCOUNT: usize = 48;
const TITLE_LIMIT: usize = 500;

pub(crate) const STALE: &str = "This file changed since you read it. Read it again before editing.";
pub(crate) const PAPER_CHANGED: &str = "The paper or My version changed while you worked on this copy, for example because the reader saved a highlight, so the reader could not add this version. Tell them. To make it again, call editor_open with restart: true: the new copy starts from the paper's current source, without the edits of this one.";
const GONE: &str = "This prepared version is no longer available. Open the paper's source again.";
const OFFERED: &str = "This version was already offered, so it no longer changes. Open the paper's source again to continue it.";
const MOVED: &str = "The paper changed while its source was being opened. Open it again.";
const DIRTY: &str = "My version has LaTeX edits that are not built yet. Build it in Editor and open the result in Reader first.";
pub(super) const NO_FORMULA: &str =
    "This version has formulas PaperTok cannot write as LaTeX, so its source cannot be edited.";
const OTHER_ROOT: &str = "The main file has a % !TEX root comment that names another file, which Editor would build instead. Remove the comment.";
const ENDED: &str = "The answer ended before the paper's source was open.";
const DAMAGED: &str =
    "This version lost files of the source it was made from. Open the paper's source again.";
const NO_VERSION_SOURCE: &str =
    "My version has no LaTeX source yet. Reopen the paper in the Reader, then try again.";

/// Reader text as LaTeX, for a paper without a source of its own that can become text.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderSource {
    #[serde(flatten)]
    source: reader_source::Source,
    expected_base: reader::NativeBase,
}

impl ReaderSource {
    /// Checks what can be checked before anything is written or downloaded.
    pub(crate) fn check(&self) -> Result<()> {
        if let reader::NativeBase::Saved(id) | reader::NativeBase::Original(Some(id)) =
            &self.expected_base
        {
            if !reader::valid_id(id) {
                return Err("This Reader version has an invalid build ID.".into());
            }
        }
        self.source.check()
    }
}

/// What a staged version was copied from, with what tells whether that has changed since.
/// `source_revision` is the `reader::source_revision` of the copy as it was staged.
#[derive(Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Base {
    /// The source project of the My version build `build_id`.
    Version {
        root_file: String,
        source_revision: String,
        build_id: String,
    },
    /// The paper's own project.
    Project {
        root_file: String,
        source_revision: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        annotations_revision: Option<String>,
    },
    /// The Reader's text of Original. `expected_base`: the My version it would replace.
    /// `project_revision`: the paper's own project, which had no Reader text.
    Generated {
        root_file: String,
        source_revision: String,
        expected_base: reader::NativeBase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_revision: Option<String>,
    },
}

impl Base {
    pub(crate) fn root_file(&self) -> &str {
        match self {
            Self::Version { root_file, .. }
            | Self::Project { root_file, .. }
            | Self::Generated { root_file, .. } => root_file,
        }
    }

    pub(super) fn source_revision(&self) -> &str {
        match self {
            Self::Version {
                source_revision, ..
            }
            | Self::Project {
                source_revision, ..
            }
            | Self::Generated {
                source_revision, ..
            } => source_revision,
        }
    }

    /// Whether publishing over the paper at `root` would still replace what was staged.
    pub(super) fn is_current(&self, root: &Path) -> Result<bool> {
        match self {
            Self::Version {
                source_revision,
                build_id,
                ..
            } => {
                let version = reader::NativeBase::Saved(build_id.clone());
                let dir = reader_source::path(root, build_id);
                Ok(reader::saved_selection(root)?.matches_base(&version)
                    && has_source_project(&dir)
                    && reader_source::clean(&dir)?
                    && &reader::source_revision(&dir, reader_source::MAIN)? == source_revision)
            }
            Self::Project {
                root_file,
                source_revision,
                annotations_revision,
            } => Ok(source_state(root)?.is_some_and(|current| {
                &current.root_file == root_file && &current.revision == source_revision
            }) && &reader_annotations::snapshot_revision(root)? == annotations_revision),
            Self::Generated { expected_base, .. } => {
                Ok(reader::saved_selection(root)?.matches_base(expected_base))
            }
        }
    }

    /// Whether `request` would stage this same base, which is current, for the paper at `root`.
    fn is_for(&self, request: &Request, root: &Path) -> Result<bool> {
        Ok(match self {
            Self::Version { build_id, .. } => request.source_id.as_ref() == Some(build_id),
            Self::Project { .. } => request.source_id.is_none(),
            Self::Generated {
                project_revision, ..
            } => {
                request.source_id.is_none()
                    && request.reader_source.is_some()
                    && source_state(root)?.map(|project| project.revision) == *project_revision
            }
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    id: String,
    chat: String,
    created_at: String,
    updated_at: String,
    base: Base,
    /// The base is a reconstruction, whose original material no version edits.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reconstruction: bool,
    /// The base is a PDF-backed reconstruction whose pages can be read and cropped into `figures/`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pdf_reconstruction: bool,
    /// Figures cropped by `editor_crop_pdf_figure`, mapping `figures/<id>.png` to its SHA-256.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    cropped_figures: BTreeMap<String, String>,
    /// The figures of the Reader's text that could not be downloaded, by name.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    missing_figures: BTreeSet<String>,
    /// It was offered and then went on: the chat's last offer is this version, not an older one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    resumed: bool,
    /// The title of its offer. From then on the version is what the reader was offered.
    #[serde(default)]
    offered: Option<String>,
    /// The build it was published as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    published: Option<String>,
}

/// One staged version. Its files are read from disk each time: it can be discarded while an
/// answer still works on it.
#[derive(Clone)]
pub(crate) struct Staged {
    account: PathBuf,
    /// The paper's folder.
    root: PathBuf,
    dir: PathBuf,
    id: String,
    base: Base,
}

pub(crate) struct Request {
    /// The chat that asks, as 64 hexadecimal digits.
    pub chat: String,
    /// Start again even when the chat has a version in progress.
    pub restart: bool,
    /// Go on from the chat's last offer, which the reader did not answer.
    pub continue_offered: bool,
    pub arxiv_id: Option<String>,
    /// The My version the Reader shows, when it has its own source.
    pub source_id: Option<String>,
    pub reader_source: Option<ReaderSource>,
}

pub(crate) struct Opened {
    pub staged: Staged,
    pub continued: bool,
    /// The chat had work in progress from another source, which this copy does not hold.
    pub left_unfinished: bool,
    /// The title of an offer the reader did not answer, which `continue_offered` would continue.
    pub previous_offer: Option<String>,
    /// The figures that say `[Figure unavailable in LaTeX]` because they are not there, by
    /// name (`figure-3`). The reader has to know before adding the version.
    pub missing_figures: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ChangedFile {
    pub path: String,
    pub change: Change,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Change {
    Added,
    Modified,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct StagedFile {
    pub path: String,
    pub size: u64,
    /// Whether `read` can open it.
    pub text: bool,
}

pub(crate) struct Write<'a> {
    pub path: &'a str,
    pub content: &'a str,
    /// The revision being replaced; `None` creates the file.
    pub expected: Option<&'a str>,
}

pub(crate) struct StagedBuild {
    /// Without its PDF, which nobody is shown.
    pub build: Build,
    /// Why the version has no Reader text, when it has none.
    pub reader_error: Option<String>,
    /// Advisory text/number coverage check for non-scanned PDF reconstructions.
    pub pdf_coverage: Option<pdf_raster::CoverageAudit>,
}

#[derive(Debug, Clone)]
pub(crate) struct PdfCropRequest {
    pub page: u32,
    pub x1: u32,
    pub y1: u32,
    pub x2: u32,
    pub y2: u32,
    pub id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct CroppedFigure {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    pub sha256: String,
    pub preview_png_base64: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PdfStageSummary {
    pub total_pages: u32,
    pub page_start: u32,
    pub page_end: u32,
    pub scanned_likely: bool,
    pub cropped_figures: Vec<String>,
}

/// A copy of a base before it is filed as a staged version.
struct Draft {
    tree: source::Staging,
    base: Base,
    reconstruction: bool,
    pdf_reconstruction: bool,
    missing_figures: BTreeSet<String>,
}

/// Opens the version `request.chat` works on: the one it left unfinished while its base is
/// current, or a new copy. `None` when the paper has no source to edit. Once `stop` says that
/// the answer ended, nothing is stored: the chat's next answer may already have its own copy.
pub(crate) fn open(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    request: Request,
    stop: &dyn Fn() -> bool,
) -> Result<Option<Opened>> {
    let check = || lease.check();
    let arxiv_id = request.arxiv_id.clone();
    open_at(
        lease,
        &account(app, &lease.uid)?,
        paper_key,
        request,
        || {
            open_project_with_session(app, lease, paper_key, arxiv_id.as_deref())
                .map(|project| project.is_some())
        },
        reconstruction::latex_figures(&check),
        stop,
    )
}

/// `open` in the folder `account`. `open_project` opens or downloads the paper's project and
/// answers whether it has one. Neither it nor `download` runs under OPERATIONS.
fn open_at(
    lease: &Session,
    account: &Path,
    paper_key: &str,
    request: Request,
    open_project: impl FnOnce() -> Result<bool>,
    mut download: impl FnMut(&str) -> reconstruction::LatexFigure,
    stop: &dyn Fn() -> bool,
) -> Result<Option<Opened>> {
    if !reader::valid_id(&request.chat) {
        return Err("This chat has no valid identifier.".into());
    }
    let running = || if stop() { Err(ENDED.into()) } else { Ok(()) };
    let root = paper_root(account, paper_key)?;
    let (left_unfinished, previous_offer) = {
        let _guard = lease.lock()?;
        running()?;
        match lease.commit(|| continuation(account, paper_key, &root, &request))? {
            Continuation::Continued(opened) => return Ok(Some(*opened)),
            Continuation::Fresh {
                left_unfinished,
                previous_offer,
            } => (left_unfinished, previous_offer),
        }
    };
    let draft = match &request.source_id {
        Some(id) => {
            let _guard = lease.lock()?;
            Some(from_version(account, &root, id)?)
        }
        None => match open_project() {
            Ok(true) => {
                let text_required = request.reader_source.is_some();
                from_project(lease, account, &root, text_required, stop)?
            }
            Ok(false) => None,
            // A paper whose source cannot be downloaded has none; a project here that does
            // not open says why.
            Err(error) if request.reader_source.is_none() || has_source_project(&root) => {
                return Err(error);
            }
            Err(_) => None,
        },
    };
    running()?;
    let draft = match (draft, request.reader_source) {
        (Some(draft), _) => draft,
        (None, Some(source)) => from_reader(lease, account, &root, source, |url| {
            running().map_err(reconstruction::FigureError::Stopped)?;
            download(url)
        })?,
        (None, None) => return Ok(None),
    };
    if !matches!(draft.base, Base::Project { .. }) && lacks_formula(draft.tree.path())? {
        return Err(NO_FORMULA.into());
    }
    let missing_figures = draft.missing_figures.clone();
    let _guard = lease.lock()?;
    if !draft.base.is_current(&root)? {
        return Err(MOVED.into());
    }
    running()?;
    let staged = lease.commit(|| install(account, paper_key, &root, draft, request.chat))?;
    Ok(Some(Opened {
        staged,
        continued: false,
        left_unfinished,
        previous_offer,
        missing_figures,
    }))
}

enum Continuation {
    Continued(Box<Opened>),
    /// See the fields of `Opened`.
    Fresh {
        left_unfinished: bool,
        previous_offer: Option<String>,
    },
}

/// The version of the paper the chat goes on with, if any. Work that was not offered goes on
/// only when it started from what the request would stage: the reader may have another version
/// open now.
fn continuation(
    account: &Path,
    paper_key: &str,
    root: &Path,
    request: &Request,
) -> Result<Continuation> {
    let mut left_unfinished = false;
    let mut unfinished = Vec::new();
    for staged in versions(account, paper_key, root)? {
        // One that cannot be read is no version to continue; the bounds remove it.
        let Ok(manifest) = staged.manifest() else {
            continue;
        };
        if manifest.chat != request.chat || manifest.published.is_some() {
            continue;
        }
        left_unfinished |= manifest.offered.is_none();
        if staged.base.is_current(root).unwrap_or(false)
            && (!matches!(staged.base, Base::Project { .. })
                || reader_publication::unlinked(root).is_ok())
        {
            unfinished.push((manifest, staged));
        }
    }
    unfinished.sort_by(|a, b| b.0.updated_at.cmp(&a.0.updated_at));
    let offered = unfinished.iter().find(|(found, _)| found.offered.is_some());
    let previous_offer = offered.and_then(|(found, _)| found.offered.clone());
    if request.restart {
        return Ok(Continuation::Fresh {
            left_unfinished: false,
            previous_offer,
        });
    }
    let last_offer = unfinished
        .iter()
        .find(|(found, _)| found.offered.is_some() || found.resumed);
    let (found, previous_offer) = match last_offer {
        Some(last) if request.continue_offered => (Some(last), None),
        _ => (
            unfinished.iter().find(|(found, staged)| {
                found.offered.is_none() && staged.base.is_for(request, root).unwrap_or(false)
            }),
            previous_offer,
        ),
    };
    let Some((manifest, staged)) = found else {
        return Ok(Continuation::Fresh {
            left_unfinished,
            previous_offer,
        });
    };
    let mut manifest = manifest.clone();
    // Its edits go on, so the earlier offer is no longer what it holds.
    manifest.resumed |= manifest.offered.take().is_some();
    staged.save(&mut manifest)?;
    supersede(account, paper_key, root, &request.chat, &staged.id)?;
    evict(account, &staged.dir)?;
    Ok(Continuation::Continued(Box::new(Opened {
        staged: staged.clone(),
        continued: true,
        left_unfinished: false,
        previous_offer,
        missing_figures: manifest.missing_figures,
    })))
}

/// A chat has one unfinished version per paper: the others it did not offer go.
fn supersede(account: &Path, paper_key: &str, root: &Path, chat: &str, keep: &str) -> Result<()> {
    for staged in versions(account, paper_key, root)? {
        if staged.id != keep
            && staged.manifest().is_ok_and(|found| {
                found.chat == chat && found.offered.is_none() && found.published.is_none()
            })
        {
            fs::remove_dir_all(&staged.dir).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn from_version(account: &Path, root: &Path, id: &str) -> Result<Draft> {
    if !reader::valid_id(id) || !reader_source::path(root, id).exists() {
        return Err(NO_VERSION_SOURCE.into());
    }
    let dir = reader_source::folder(root, id)?;
    if !reader_source::clean(&dir)? {
        return Err(DIRTY.into());
    }
    let tree = source::Staging::new(account)?;
    source::copy_folder(&dir, tree.path())?;
    let missing_figures = reader_source::missing_figures(&dir)?;
    Ok(Draft {
        base: Base::Version {
            root_file: reader_source::MAIN.into(),
            source_revision: reader::source_revision(tree.path(), reader_source::MAIN)?,
            build_id: id.into(),
        },
        tree,
        reconstruction: false,
        pdf_reconstruction: false,
        missing_figures,
    })
}

/// A copy of the paper's project. With `text_required`, `None` for one whose template has no
/// Reader text or which is too long to convert, so the caller uses the Reader's own.
fn from_project(
    lease: &Session,
    account: &Path,
    root: &Path,
    text_required: bool,
    stop: &dyn Fn() -> bool,
) -> Result<Option<Draft>> {
    let draft = {
        let _guard = lease.lock()?;
        reader_publication::unlinked(root)?;
        let Some(state) = source_state(root)? else {
            if text_required {
                return Ok(None);
            }
            return Err("Choose the paper's main LaTeX file in Editor first.".into());
        };
        let tree = source::Staging::new(account)?;
        source::copy_folder(root, tree.path())?;
        Draft {
            tree,
            base: Base::Project {
                root_file: state.root_file,
                source_revision: state.revision,
                annotations_revision: reader_annotations::snapshot_revision(root)?,
            },
            reconstruction: reconstruction::is_reconstruction(root),
            pdf_reconstruction: reconstruction::is_pdf_reconstruction(root),
            missing_figures: BTreeSet::new(),
        }
    };
    if text_required {
        let stop = || stop() || lease.check().is_err();
        // Drawings take time and decide nothing: one that is missing never fails a conversion.
        let drawings = &reader_latex::NoDrawings;
        let text =
            reader_latex::convert(draft.tree.path(), draft.base.root_file(), drawings, &stop);
        if text.is_err_and(|failure| failure.template || failure.message == reader_document::LIMIT)
        {
            return Ok(None);
        }
    }
    Ok(Some(draft))
}

fn from_reader(
    lease: &Session,
    account: &Path,
    root: &Path,
    input: ReaderSource,
    download: impl FnMut(&str) -> reconstruction::LatexFigure,
) -> Result<Draft> {
    input.check()?;
    let expected_base = input.expected_base;
    let project_revision = {
        let _guard = lease.lock()?;
        if !reader::saved_selection(root)?.matches_base(&expected_base) {
            return Err(MOVED.into());
        }
        source_state(root)?.map(|project| project.revision)
    };
    let tree = source::Staging::new(account)?;
    let missing_figures = reader_source::generate(tree.path(), input.source, download)?;
    Ok(Draft {
        base: Base::Generated {
            root_file: reader_source::MAIN.into(),
            source_revision: reader::source_revision(tree.path(), reader_source::MAIN)?,
            expected_base,
            project_revision,
        },
        tree,
        reconstruction: false,
        pdf_reconstruction: false,
        missing_figures,
    })
}

/// The folder of the paper's staged versions. `None` when it is not a folder at every step: a
/// link is never followed.
fn folder(account: &Path, paper_key: &str) -> Option<PathBuf> {
    let staged = account.join(FOLDER);
    let paper = staged.join(digest(paper_key.as_bytes()));
    (is_folder(&staged) && is_folder(&paper)).then_some(paper)
}

fn is_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_dir())
}

/// The versions with a folder and a manifest of their own, in no order.
fn versions(account: &Path, paper_key: &str, root: &Path) -> Result<Vec<Staged>> {
    let Some(paper) = folder(account, paper_key) else {
        return Ok(Vec::new());
    };
    let mut found = Vec::new();
    for entry in fs::read_dir(paper).map_err(|e| e.to_string())? {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        let Some(id) = name.to_str() else { continue };
        found.extend(locate(account, paper_key, root, id));
    }
    Ok(found)
}

fn locate(account: &Path, paper_key: &str, root: &Path, id: &str) -> Option<Staged> {
    if !reader::valid_id(id) {
        return None;
    }
    let dir = folder(account, paper_key)?.join(id);
    if !is_folder(&dir) || !is_folder(&dir.join(TREE)) {
        return None;
    }
    let manifest = read_manifest(&dir, id).ok()?;
    Some(Staged {
        account: account.into(),
        root: root.into(),
        dir,
        id: id.into(),
        base: manifest.base,
    })
}

fn read_manifest(dir: &Path, id: &str) -> Result<Manifest> {
    let path = files::safe_file(dir, MANIFEST).map_err(|_| GONE)?;
    let manifest: Manifest =
        serde_json::from_slice(&files::read_bytes(&path, 256 * 1024)?).map_err(|_| GONE)?;
    if manifest.id != id {
        return Err(GONE.into());
    }
    Ok(manifest)
}

fn install(
    account: &Path,
    paper_key: &str,
    root: &Path,
    draft: Draft,
    chat: String,
) -> Result<Staged> {
    files::validate_tree(draft.tree.path())?;
    let mut paper = account.join(FOLDER);
    files::private_dir(&paper)?;
    paper.push(digest(paper_key.as_bytes()));
    files::private_dir(&paper)?;
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let id = digest(&random);
    let hashes = hashes(draft.tree.path())?;
    let package = source::Staging::new(account)?;
    let mut manifest = Manifest {
        id: id.clone(),
        chat: chat.clone(),
        created_at: crate::agent::now_iso(),
        updated_at: String::new(),
        base: draft.base.clone(),
        reconstruction: draft.reconstruction,
        pdf_reconstruction: draft.pdf_reconstruction,
        cropped_figures: BTreeMap::new(),
        missing_figures: draft.missing_figures,
        resumed: false,
        offered: None,
        published: None,
    };
    let mut staged = Staged {
        account: account.into(),
        root: root.into(),
        dir: package.path().into(),
        id,
        base: draft.base,
    };
    fs::rename(draft.tree.path(), staged.tree()).map_err(|e| e.to_string())?;
    if matches!(staged.base, Base::Generated { .. }) {
        fs::copy(
            staged.tree().join(reader_source::MAIN),
            staged.dir.join(BASE_MAIN),
        )
        .map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec(&hashes).map_err(|e| e.to_string())?;
    fs::write(staged.dir.join(HASHES), bytes).map_err(|e| e.to_string())?;
    staged.save(&mut manifest)?;
    // Filed whole: a crash leaves only the copy that `sweep_staging` removes.
    staged.dir = paper.join(&staged.id);
    fs::rename(package.path(), &staged.dir).map_err(|e| e.to_string())?;
    supersede(account, paper_key, root, &chat, &staged.id)?;
    evict(account, &staged.dir)?;
    Ok(staged)
}

fn hashes(tree: &Path) -> Result<BTreeMap<String, String>> {
    Ok(reader::source_hashes(tree)?
        .into_iter()
        .map(|(path, hash)| {
            let hash = hash.iter().map(|byte| format!("{byte:02x}")).collect();
            (path, hash)
        })
        .collect())
}

/// Removes the versions updated longest ago past each bound, never the one in `keep`.
fn evict(account: &Path, keep: &Path) -> Result<()> {
    let mut found = Vec::new();
    for paper in folders(&account.join(FOLDER))? {
        for dir in folders(&paper)? {
            let id = dir.file_name().unwrap_or_default().to_string_lossy();
            // One without a readable manifest cannot be opened, so it goes first.
            let updated = read_manifest(&dir, &id).map_or_else(|_| String::new(), |m| m.updated_at);
            found.push((dir == keep, updated, paper.clone(), dir));
        }
    }
    found.sort_unstable_by(|a, b| (b.0, &b.1).cmp(&(a.0, &a.1)));
    let mut papers: BTreeMap<PathBuf, usize> = BTreeMap::new();
    let mut total = 0;
    for (kept, _, paper, dir) in found {
        let of_paper = papers.entry(paper).or_default();
        if !kept && (*of_paper >= PER_PAPER || total >= PER_ACCOUNT) {
            fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
            continue;
        }
        *of_paper += 1;
        total += 1;
    }
    Ok(())
}

/// The folders in `parent` named as papers and versions are.
fn folders(parent: &Path) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(parent).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_name().to_str().is_some_and(reader::valid_id) && is_folder(&entry.path()) {
            found.push(entry.path());
        }
    }
    Ok(found)
}

/// The staged version `id` of this account and paper. `None` when it is gone. The caller holds
/// OPERATIONS.
pub(super) fn find_at(account: &Path, paper_key: &str, id: &str) -> Result<Option<Staged>> {
    if !reader::valid_id(id) {
        return Err("This prepared version has no valid identifier.".into());
    }
    let root = paper_root(account, paper_key)?;
    Ok(locate(account, paper_key, &root, id))
}

/// Removes a staged version. One that is already gone is not an error.
pub(super) fn discard(app: &AppHandle, lease: &Session, paper_key: &str, id: &str) -> Result<()> {
    discard_at(lease, &account_path(app, &lease.uid)?, paper_key, id)
}

fn discard_at(lease: &Session, account: &Path, paper_key: &str, id: &str) -> Result<()> {
    let _guard = lease.lock()?;
    match find_at(account, paper_key, id)? {
        Some(staged) => lease.commit(|| fs::remove_dir_all(staged.dir).map_err(|e| e.to_string())),
        None => Ok(()),
    }
}

/// A file no version changes: the saved highlights' support file and, in a reconstruction,
/// its original material.
fn protected(path: &str, reconstruction: bool) -> Result<()> {
    let path = files::folded(path);
    if path == reader_annotations::SUPPORT {
        return Err("This file is generated from the reader's saved highlights and notes, so a version cannot change it.".into());
    }
    if reconstruction && reconstruction::is_material(&path) {
        return Err(
            "This file preserves the reconstruction's original source. Edit main.tex instead."
                .into(),
        );
    }
    Ok(())
}

/// Whether the file reads as text, by its first bytes. `read` decides on all of it.
fn is_text(path: &Path, size: u64) -> Result<bool> {
    let mut start = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(8 * 1024).read_to_end(&mut start))
        .map_err(|e| e.to_string())?;
    let utf8 = match std::str::from_utf8(&start) {
        Ok(_) => true,
        // A character cut at the end of what was read.
        Err(error) => error.error_len().is_none() && size > start.len() as u64,
    };
    Ok(size <= TEXT_LIMIT as u64 && utf8 && !start.contains(&0))
}

/// Whether a file of `tree` has a formula without LaTeX.
pub(super) fn lacks_formula(tree: &Path) -> Result<bool> {
    for entry in walkdir::WalkDir::new(tree).follow_links(false) {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if entry.file_type().is_file()
            && is_text(path, entry.metadata().map_err(|e| e.to_string())?.len())?
        {
            let bytes = fs::read(path).map_err(|e| e.to_string())?;
            if reader_source::lacks_formula(&String::from_utf8_lossy(&bytes)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

impl Staged {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn base(&self) -> &Base {
        &self.base
    }

    pub(super) fn tree(&self) -> PathBuf {
        self.dir.join(TREE)
    }

    fn manifest(&self) -> Result<Manifest> {
        read_manifest(&self.dir, &self.id)
    }

    fn save(&self, manifest: &mut Manifest) -> Result<()> {
        manifest.updated_at = crate::agent::now_iso();
        let bytes = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
        history::atomic_write(&self.dir.join(MANIFEST), &bytes)
    }

    /// The manifest of a version whose edits are still in progress.
    fn editable(&self) -> Result<Manifest> {
        let manifest = self.manifest()?;
        if manifest.offered.is_some() || manifest.published.is_some() {
            return Err(OFFERED.into());
        }
        Ok(manifest)
    }

    pub(crate) fn files(&self, lease: &Session) -> Result<Vec<StagedFile>> {
        let _guard = lease.lock()?;
        self.manifest()?;
        let tree = self.tree();
        files::validate_tree(&tree)?;
        let mut found = Vec::new();
        for entry in walkdir::WalkDir::new(&tree)
            .follow_links(false)
            .sort_by_file_name()
        {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let relative = path.strip_prefix(&tree).map_err(|e| e.to_string())?;
            let size = entry.metadata().map_err(|e| e.to_string())?.len();
            found.push(StagedFile {
                path: platform::slashed(relative)
                    .ok_or("A source filename is not valid UTF-8.")?
                    .into(),
                size,
                text: is_text(path, size)?,
            });
        }
        Ok(found)
    }

    pub(crate) fn read(&self, lease: &Session, path: &str) -> Result<EditorFile> {
        let _guard = lease.lock()?;
        self.manifest()?;
        files::read(&self.tree(), path)
    }

    /// Writes every file or none. Each keeps the revision it replaces unless that is still the
    /// file's, and answers with its new one.
    pub(crate) fn write(&self, lease: &Session, writes: &[Write]) -> Result<Vec<EditorFile>> {
        let _guard = lease.lock()?;
        let mut manifest = self.editable()?;
        let tree = self.tree();
        // One file is replaced where it is. Several are written in a copy that then takes the
        // tree's place.
        let candidate = if writes.len() > 1 {
            let candidate = source::Staging::new(&self.account)?;
            source::copy_folder(&tree, candidate.path())?;
            Some(candidate)
        } else {
            None
        };
        let target = candidate
            .as_ref()
            .map_or(tree.as_path(), |copy| copy.path());
        lease.commit(|| {
            let saved = writes
                .iter()
                .map(|write| self.put(target, write, manifest.reconstruction))
                .collect::<Result<Vec<_>>>()?;
            // Before the exchange: if it cannot be saved, every file is still as it was.
            self.save(&mut manifest)?;
            if let Some(candidate) = &candidate {
                reader_publication::exchange(candidate.path(), &tree)?;
            }
            Ok(saved)
        })
    }

    fn put(&self, tree: &Path, write: &Write, reconstruction: bool) -> Result<EditorFile> {
        if write.content.len() > TEXT_LIMIT || write.content.contains('\0') {
            return Err("Source must be UTF-8 text smaller than 8 MB.".into());
        }
        let path =
            files::identity(tree, write.path).ok_or("Choose a file inside this source project.")?;
        protected(&path, reconstruction)?;
        let previous = files::read_if_present(tree, &path)?;
        match (&previous, write.expected) {
            (Some(file), Some(expected)) if file.revision == expected => (),
            (Some(_), Some(_)) => {
                return Err(STALE.into());
            }
            (Some(_), None) => {
                return Err(
                    "This file already exists. Read it and give its revision to replace it.".into(),
                );
            }
            (None, Some(_)) => return Err("This file is not in the source project.".into()),
            (None, None) => {
                let extension = Path::new(&path)
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let images = ["pdf", "png", "jpg", "jpeg", "gif", "webp"];
                if images.contains(&extension.as_str()) {
                    return Err("Only text files can be created in a version.".into());
                }
            }
        }
        let (mut count, mut size) = (0, 0u64);
        for entry in walkdir::WalkDir::new(tree).follow_links(false) {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().is_file() {
                count += 1;
                size += entry.metadata().map_err(|e| e.to_string())?.len();
            }
        }
        let replaced = previous.as_ref().map_or(0, |file| file.content.len());
        size = size - replaced as u64 + write.content.len() as u64;
        if count + usize::from(previous.is_none()) > FILE_LIMIT || size > PROJECT_LIMIT {
            return Err("The source project exceeds 5,000 files or 128 MB.".into());
        }
        let target = tree.join(&path);
        if let Some(folder) = target.parent() {
            fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        }
        // Outside the tree, so a crash leaves no half-written file in the version.
        let temporary = self.dir.join("write.tmp");
        fs::File::create(&temporary)
            .and_then(|mut file| {
                file.write_all(write.content.as_bytes())?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&temporary, &target))
            .map_err(|e| e.to_string())?;
        Ok(EditorFile {
            path,
            content: write.content.into(),
            revision: digest(write.content.as_bytes()),
        })
    }

    pub(crate) fn changed_files(&self, lease: &Session) -> Result<Vec<ChangedFile>> {
        let _guard = lease.lock()?;
        self.manifest()?;
        self.changes()
    }

    /// `changed_files` for a caller that holds OPERATIONS. None of them is a protected file.
    pub(super) fn changes(&self) -> Result<Vec<ChangedFile>> {
        let bytes = files::read_bytes(&files::safe_file(&self.dir, HASHES)?, TEXT_LIMIT as u64)?;
        let base: BTreeMap<String, String> = serde_json::from_slice(&bytes).map_err(|_| GONE)?;
        let manifest = self.manifest()?;
        let now = hashes(&self.tree())?;
        // No tool deletes a file, so the version was damaged.
        if base.keys().any(|path| !now.contains_key(path)) {
            return Err(DAMAGED.into());
        }
        let mut changed = Vec::new();
        for (path, hash) in now {
            let change = match base.get(&path) {
                Some(before) if *before == hash => continue,
                Some(_) => Change::Modified,
                None => Change::Added,
            };
            let allowed_pdf_crop =
                manifest.pdf_reconstruction && manifest.cropped_figures.get(&path) == Some(&hash);
            if !allowed_pdf_crop {
                protected(&path, manifest.reconstruction)?;
            }
            changed.push(ChangedFile { path, change });
        }
        Ok(changed)
    }

    /// Summary of PDF reconstruction pages for this staged copy, or `None` for other bases.
    pub(crate) fn pdf_summary(&self, lease: &Session) -> Result<Option<PdfStageSummary>> {
        let _guard = lease.lock()?;
        let manifest = self.manifest()?;
        if !manifest.pdf_reconstruction {
            return Ok(None);
        }
        let Some(info) = reconstruction::pdf_pages_info(&self.root)? else {
            return Ok(None);
        };
        Ok(Some(PdfStageSummary {
            total_pages: info.total_pages,
            page_start: info.page_start,
            page_end: info.page_end,
            scanned_likely: info.scanned_likely,
            cropped_figures: manifest.cropped_figures.keys().cloned().collect(),
        }))
    }

    /// Reads one prepared PDF page's extracted text and preview PNG (with optional coordinate grid).
    pub(crate) fn read_pdf_page(
        &self,
        lease: &Session,
        page: u32,
        with_grid: bool,
    ) -> Result<reconstruction::PdfPageRead> {
        {
            let _guard = lease.lock()?;
            let manifest = self.manifest()?;
            if !manifest.pdf_reconstruction {
                return Err("This paper is not a PDF reconstruction project.".into());
            }
        }
        lease.check()?;
        reconstruction::read_pdf_page(&self.root, page, with_grid)
    }

    /// Crops a figure from an immutable prepared PDF page into `tree/figures/<id>.png`.
    pub(crate) fn crop_pdf_figure(
        &self,
        lease: &Session,
        crop: &PdfCropRequest,
    ) -> Result<CroppedFigure> {
        let stem = crop
            .id
            .trim()
            .strip_suffix(".png")
            .unwrap_or(crop.id.trim());
        if stem.is_empty()
            || stem.len() > 96
            || stem.starts_with('.')
            || !stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err(
                "Figure id must be 1–96 ASCII letters, digits, dots, hyphens or underscores (not starting with a dot)."
                    .into(),
            );
        }
        let rel_path = format!("figures/{stem}.png");
        {
            let _guard = lease.lock()?;
            let manifest = self.editable()?;
            if !manifest.pdf_reconstruction {
                return Err("This paper is not a PDF reconstruction project.".into());
            }
        }
        lease.check()?;
        let (png_bytes, width, height) = reconstruction::crop_pdf_figure_bytes(
            &self.root, crop.page, crop.x1, crop.y1, crop.x2, crop.y2,
        )?;
        let sha256 = digest(&png_bytes);
        // Scale preview down if the cropped figure is very wide so the MCP response stays compact.
        let preview_png_base64 = if width > pdf_raster::PREVIEW_MAX_WIDTH {
            let decoded = pdf_raster::decode_png(&png_bytes)?;
            let scaled = pdf_raster::downscale_width(&decoded, pdf_raster::PREVIEW_MAX_WIDTH);
            STANDARD.encode(pdf_raster::encode_png(&scaled)?)
        } else {
            STANDARD.encode(&png_bytes)
        };

        let _guard = lease.lock()?;
        let mut manifest = self.editable()?;
        if !manifest.pdf_reconstruction {
            return Err("This paper is not a PDF reconstruction project.".into());
        }
        let tree = self.tree();
        let figures_dir = tree.join("figures");
        let target = tree.join(&rel_path);
        // Prevent case-only collisions (e.g. Fig-1 vs fig-1 on case-insensitive APFS/NTFS)
        // which would overwrite the file under its old on-disk casing and mismatch manifest hashes.
        if let Some(conflict) = manifest
            .cropped_figures
            .keys()
            .find(|existing| existing.eq_ignore_ascii_case(&rel_path) && *existing != &rel_path)
        {
            return Err(format!(
                "A figure already exists at {conflict}. Reuse that exact id to replace it."
            ));
        }
        if figures_dir.exists() {
            files::private_dir(&figures_dir)?;
            for entry in fs::read_dir(&figures_dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let existing = format!("figures/{}", entry.file_name().to_string_lossy());
                if existing.eq_ignore_ascii_case(&rel_path) && existing != rel_path {
                    return Err(format!(
                        "A figure already exists at {existing}. Reuse that exact id to replace it."
                    ));
                }
            }
        }
        let existing_len = match fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_file() => meta.len(),
            Ok(_) => return Err("The figure destination is not a regular file.".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
            Err(error) => return Err(error.to_string()),
        };
        let (mut count, mut size) = (0usize, 0u64);
        for entry in walkdir::WalkDir::new(&tree).follow_links(false) {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().is_file() {
                count += 1;
                size += entry.metadata().map_err(|e| e.to_string())?.len();
            }
        }
        let new_count = count + usize::from(existing_len == 0);
        let new_size = size.saturating_sub(existing_len) + png_bytes.len() as u64;
        if new_count > FILE_LIMIT || new_size > PROJECT_LIMIT {
            return Err("The source project exceeds 5,000 files or 128 MB.".into());
        }
        lease.commit(|| {
            files::private_dir(&figures_dir)?;
            let temporary = self.dir.join("crop.tmp");
            fs::File::create(&temporary)
                .and_then(|mut file| {
                    file.write_all(&png_bytes)?;
                    file.sync_all()
                })
                .and_then(|()| fs::rename(&temporary, &target))
                .map_err(|e| e.to_string())?;
            manifest
                .cropped_figures
                .insert(rel_path.clone(), sha256.clone());
            self.save(&mut manifest)?;
            Ok(())
        })?;
        Ok(CroppedFigure {
            path: rel_path,
            width,
            height,
            bytes: png_bytes.len(),
            sha256,
            preview_png_base64,
        })
    }

    /// Refuses a main file that tells Editor to build another one, which the reader was not
    /// offered. Opening a copy answers it by Editor's own rules. The caller holds OPERATIONS.
    pub(super) fn check_root(&self) -> Result<()> {
        let copy = source::Staging::new(&self.account)?;
        source::copy_folder(&self.tree(), copy.path())?;
        let document = self.base.root_file();
        project::open(copy.path())?;
        project::choose_root_document(copy.path(), document)?;
        let opened = project::open(copy.path())?;
        if selected_root(&opened.manifest).as_deref() != Some(document) {
            return Err(OTHER_ROOT.into());
        }
        Ok(())
    }

    /// A copy of what a version with a source of its own was staged from, or `None` when that
    /// is no longer there. The caller holds OPERATIONS.
    pub(super) fn base_copy(&self) -> Result<Option<source::Staging>> {
        let copy = source::Staging::new(&self.account)?;
        match &self.base {
            Base::Project { .. } => return Ok(None),
            Base::Version { build_id, .. } => {
                let dir = reader_source::path(&self.root, build_id);
                source::copy_folder(&dir, copy.path())?;
            }
            Base::Generated { .. } => {
                source::copy_folder(&self.tree(), copy.path())?;
                for file in self.changes()? {
                    if file.change == Change::Added {
                        fs::remove_file(copy.path().join(file.path)).map_err(|e| e.to_string())?;
                    }
                }
                fs::copy(
                    self.dir.join(BASE_MAIN),
                    copy.path().join(reader_source::MAIN),
                )
                .map_err(|e| e.to_string())?;
            }
        }
        let revision = reader::source_revision(copy.path(), reader_source::MAIN)?;
        Ok((revision == self.base.source_revision()).then_some(copy))
    }

    /// Refuses a version that could no longer be published, because its base changed.
    pub(crate) fn check_base(&self, lease: &Session) -> Result<()> {
        let _guard = lease.lock()?;
        self.manifest()?;
        self.require_base()
    }

    /// `check_base` for a caller that holds OPERATIONS.
    fn require_base(&self) -> Result<()> {
        if self.base.is_current(&self.root)? {
            return Ok(());
        }
        Err(PAPER_CHANGED.into())
    }

    /// Whether the version keeps every highlight already placed in the paper's source, and how
    /// many it leaves out because they have no place there.
    pub(crate) fn check_annotations(
        &self,
        lease: &Session,
    ) -> std::result::Result<usize, MarkProblem> {
        let _guard = lease.lock()?;
        self.manifest()?;
        match &self.base {
            Base::Project { root_file, .. } => {
                reader_annotations::check_marks(&self.root, &self.tree(), root_file)
            }
            Base::Version { .. } | Base::Generated { .. } => Ok(0),
        }
    }

    /// A copy to build and convert, which leaves the version without build products.
    fn snapshot(&self, lease: &Session) -> Result<source::Staging> {
        let _guard = lease.lock()?;
        self.manifest()?;
        let snapshot = source::Staging::new(&self.account)?;
        source::copy_folder(&self.tree(), snapshot.path())?;
        Ok(snapshot)
    }

    /// Why `snapshot` has no Reader text, or `None` when it has, alongside an optional
    /// deterministic coverage audit for non-scanned PDF reconstructions. The caller holds COMPILES.
    fn convert_and_audit(
        &self,
        snapshot: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<(Option<String>, Option<pdf_raster::CoverageAudit>)> {
        let document = self.base.root_file();
        let revision = reader::source_revision(snapshot, document)?;
        match reader_conversions::convert(&self.account, snapshot, document, &revision, stop) {
            Ok(converted) => {
                let audit = if reconstruction::is_pdf_reconstruction(&self.root) {
                    let pages = reconstruction::load_pdf_page_texts(&self.root)?;
                    if pages.is_empty() {
                        None
                    } else {
                        let plain =
                            pdf_raster::extract_full_text_plain(&converted.document.full_text);
                        Some(pdf_raster::audit_pdf_coverage(&pages, &plain))
                    }
                } else {
                    None
                };
                Ok((None, audit))
            }
            Err(failure) if failure.template => Ok((Some(failure.message), None)),
            Err(failure) => Err(failure.message),
        }
    }

    /// Why the version has no Reader text, or `None` when it has. Publishing it then starts
    /// from this conversion.
    pub(crate) fn converts(
        &self,
        lease: &Session,
        stop: &dyn Fn() -> bool,
    ) -> Result<Option<String>> {
        self.converts_with_audit(lease, stop).map(|(err, _)| err)
    }

    pub(crate) fn converts_with_audit(
        &self,
        lease: &Session,
        stop: &dyn Fn() -> bool,
    ) -> Result<(Option<String>, Option<pdf_raster::CoverageAudit>)> {
        let stop = || stop() || lease.check().is_err();
        let _compiler = compiler(&stop)?.ok_or(compile::CANCELLED)?;
        self.convert_and_audit(self.snapshot(lease)?.path(), &stop)
    }

    /// Compiles `root_file`, or the version's main file, and tries the version as Reader text.
    /// `starting` is called when nothing is left to refuse and the compiler is about to run.
    pub(crate) fn build(
        &self,
        lease: &Session,
        root_file: Option<&str>,
        starting: impl FnOnce(),
        stop: &dyn Fn() -> bool,
    ) -> Result<StagedBuild> {
        let stop = || stop() || lease.check().is_err();
        let _compiler = compiler(&stop)?.ok_or(compile::CANCELLED)?;
        let snapshot = self.snapshot(lease)?;
        let document = root_file.unwrap_or(self.base.root_file());
        compile::first_engine(snapshot.path(), document)?;
        // Before the compiler writes into the copy.
        let (reader_error, pdf_coverage) = self.convert_and_audit(snapshot.path(), &stop)?;
        starting();
        let mut build = match &self.base {
            Base::Project { .. } => {
                build_for_reader(&self.root, &snapshot, None, document, &stop)?.0
            }
            _ => compile::build(snapshot.path(), document, &stop)?,
        };
        build.pdf_base64 = None;
        Ok(StagedBuild {
            build,
            reader_error,
            pdf_coverage,
        })
    }

    /// Records the offer. The version cannot change after it, so the reader adds what they
    /// were offered.
    pub(crate) fn mark_offered(&self, lease: &Session, title: &str) -> Result<()> {
        let _guard = lease.lock()?;
        let mut manifest = self.editable()?;
        // Again: the conversion of a long paper takes a while.
        self.require_base()?;
        if lacks_formula(&self.tree())? {
            return Err(NO_FORMULA.into());
        }
        self.check_root()?;
        manifest.offered = Some(title.chars().take(TITLE_LIMIT).collect());
        lease.commit(|| self.save(&mut manifest))
    }

    /// Whether the reader was offered this version, as it is.
    pub(super) fn is_offered(&self) -> Result<bool> {
        Ok(self.manifest()?.offered.is_some())
    }

    /// Kept after its publication: Undo and the same offer again must find it.
    pub(super) fn mark_published(&self, build_id: &str) -> Result<()> {
        let mut manifest = self.manifest()?;
        manifest.published = Some(build_id.into());
        self.save(&mut manifest)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const KEY: &str = "paper-1";
    const UID: &str = "reader-staging-test";
    pub(crate) const MAIN_TEX: &str = "\\documentclass{article}\n\\begin{document}\nOriginal paragraph.\n\\input{results}\n\\end{document}";
    pub(crate) const GENERATED: &str = "\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nReader paragraph.\n\\end{document}";
    /// What only pdfTeX prints: the converter finds no text in it.
    pub(crate) const NO_TEXT_TEX: &str = "\\documentclass{article}\n\\begin{document}\n\\ifdefined\\pdftexversion Original paragraph.\n\\fi\n\\end{document}";

    /// One paper of an account no other test shares.
    pub(crate) struct Paper {
        pub(in crate::editor) account: source::Staging,
        pub root: PathBuf,
        pub lease: Session,
        _accounts: MutexGuard<'static, ()>,
    }

    impl Paper {
        /// A paper without anything on this computer.
        pub fn new() -> Self {
            let accounts = session_tests::ACCOUNTS
                .lock()
                .unwrap_or_else(|failed| failed.into_inner());
            set_account(Some(UID.into())).unwrap();
            let account = source::Staging::new(&std::env::temp_dir()).unwrap();
            Self {
                root: paper_root(account.path(), KEY).unwrap(),
                account,
                lease: session(UID).unwrap(),
                _accounts: accounts,
            }
        }

        /// A paper with a project of two files, built and shown in the Reader.
        pub fn with_project(main: &str) -> Self {
            let paper = Self::new();
            let root = &paper.root;
            fs::create_dir_all(root).unwrap();
            fs::write(root.join("main.tex"), main).unwrap();
            fs::write(root.join("results.tex"), "Second file, unchanged.").unwrap();
            fs::write(root.join("plot.png"), b"\x89PNG\r\n\x1a\nplot").unwrap();
            project::open(root).unwrap();
            fs::write(root.join(".research/papertok-source"), "import").unwrap();
            let annotations = serde_json::json!({
                "paperId": KEY, "hasVerifiedSnapshot": true, "annotations": {}, "groups": [],
                "support": null, "plannedSupport": null, "ownedSupport": []
            });
            fs::write(
                root.join(".research/papertok-reader-annotations.json"),
                serde_json::to_vec(&annotations).unwrap(),
            )
            .unwrap();
            history::capture(root, "Imported source").unwrap();
            let build = Build {
                success: true,
                engine: None,
                pdf_base64: Some(STANDARD.encode(b"%PDF-1.7\nBefore")),
                log: String::new(),
                build_id: None,
                built_at: None,
                source_revision: None,
                reader_error: None,
            };
            let revision = reader::source_revision(root, "main.tex").unwrap();
            let text = reader_conversions::Conversion::paragraph("Original paragraph.");
            let text = reader::Text::Converted(Ok(text));
            let saved =
                reader::persist(root, "main.tex", &revision, "import", None, &build, text).unwrap();
            reader::select(root, Some(&saved.build_id)).unwrap();
            paper
        }

        /// Adds a My version with a source project of its own, and answers its build.
        pub fn add_version(&self, tex: &str) -> String {
            let native = serde_json::json!({
                "body": [{"t": "p", "children": [{"t": "text", "text": "My paragraph."}]}]
            });
            let saved = reader::earlier::native(&self.root, &"1".repeat(64), native);
            reader::select(&self.root, Some(&saved.build_id)).unwrap();
            let dir = reader_source::path(&self.root, &saved.build_id);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join(reader_source::MAIN), tex).unwrap();
            reader_source::stamp(&dir).unwrap();
            saved.build_id
        }

        pub fn open(&self, request: Request) -> Result<Option<Opened>> {
            let account = self.account.path();
            open_offline(&self.lease, account, &self.root, request, &|| false)
        }

        /// The paper for an answer's tools, which outlive no lock of this test.
        pub fn opener(&self) -> Opener {
            Opener {
                lease: session(UID).unwrap(),
                account: self.account.path().into(),
                root: self.root.clone(),
            }
        }

        /// The files of the paper's own project.
        pub fn project(&self) -> BTreeMap<PathBuf, Vec<u8>> {
            tree(&self.root)
        }

        pub fn stage(&self, request: Request) -> Staged {
            self.open(request).unwrap().unwrap().staged
        }

        pub fn find(&self, id: &str) -> Option<Staged> {
            find_at(self.account.path(), KEY, id).unwrap()
        }

        pub fn discard(&self, id: &str) {
            discard_at(&self.lease, self.account.path(), KEY, id).unwrap();
        }

        /// Replaces the version's main file.
        pub fn edit(&self, staged: &Staged, content: &str) {
            let main = staged.base().root_file();
            let revision = staged.read(&self.lease, main).unwrap().revision;
            staged
                .write(&self.lease, &[replacing(main, content, &revision)])
                .unwrap();
        }
    }

    #[cfg(target_os = "macos")]
    impl Staged {
        /// Makes every save of the manifest fail, or lets it be saved again.
        pub(crate) fn hold_manifest(&self, held: bool) {
            let changed = std::process::Command::new("/usr/bin/chflags")
                .arg(if held { "uchg" } else { "nouchg" })
                .arg(self.dir.join(MANIFEST))
                .status();
            assert!(changed.unwrap().success());
        }
    }

    pub(crate) struct Opener {
        pub lease: Session,
        account: PathBuf,
        root: PathBuf,
    }

    impl Opener {
        pub fn open_until(
            &self,
            request: Request,
            stop: &dyn Fn() -> bool,
        ) -> Result<Option<Opened>> {
            open_offline(&self.lease, &self.account, &self.root, request, stop)
        }
    }

    fn open_offline(
        lease: &Session,
        account: &Path,
        root: &Path,
        request: Request,
        stop: &dyn Fn() -> bool,
    ) -> Result<Option<Opened>> {
        open_at(
            lease,
            account,
            KEY,
            request,
            || Ok(has_source_project(root)),
            |_| Err("No such figure".into()),
            stop,
        )
    }

    /// A main file that TeX prints and the converter gives up on.
    pub(crate) fn too_long_to_convert() -> String {
        MAIN_TEX.replace("Original paragraph.", &reader_conversions::growing_text())
    }

    pub(crate) fn chat(digit: &str) -> Request {
        Request {
            chat: digit.repeat(64),
            restart: false,
            continue_offered: false,
            arxiv_id: None,
            source_id: None,
            reader_source: None,
        }
    }

    /// Asks for the version `id`'s own source.
    pub(crate) fn of_version(id: &str) -> Request {
        Request {
            source_id: Some(id.into()),
            ..chat("a")
        }
    }

    /// Asks with the Reader's text of Original, over the My version `expected`.
    pub(crate) fn of_reader(
        tex: &str,
        figures: serde_json::Value,
        expected: Option<&str>,
    ) -> Request {
        let source = serde_json::json!({
            "tex": tex, "assets": [], "figures": figures,
            "expectedBase": {"original": expected},
        });
        Request {
            reader_source: Some(serde_json::from_value(source).unwrap()),
            ..chat("a")
        }
    }

    pub(crate) fn replacing<'a>(path: &'a str, content: &'a str, revision: &'a str) -> Write<'a> {
        Write {
            path,
            content,
            expected: Some(revision),
        }
    }

    pub(crate) fn creating<'a>(path: &'a str, content: &'a str) -> Write<'a> {
        Write {
            path,
            content,
            expected: None,
        }
    }

    pub(crate) fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        walkdir::WalkDir::new(root)
            .into_iter()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| {
                let relative = entry.path().strip_prefix(root).unwrap().to_path_buf();
                (relative, fs::read(entry.path()).unwrap())
            })
            .collect()
    }

    fn paths(staged: &Staged, paper: &Paper) -> Vec<String> {
        let files = staged.files(&paper.lease).unwrap();
        files.into_iter().map(|file| file.path).collect()
    }

    fn text(staged: &Staged, paper: &Paper, path: &str) -> String {
        staged.read(&paper.lease, path).unwrap().content
    }

    /// Dates the version, for the order in which they were last changed.
    fn date(staged: &Staged, updated_at: &str) {
        let path = staged.dir.join(MANIFEST);
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        manifest["updatedAt"] = updated_at.into();
        fs::write(path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    }

    #[test]
    fn a_project_is_copied_without_its_hidden_files_and_stays_as_it_was() {
        let paper = Paper::with_project(MAIN_TEX);
        fs::write(paper.root.join(".secret"), "Hidden").unwrap();
        let before = tree(&paper.root);
        let staged = paper.stage(chat("a"));
        assert!(matches!(staged.base(), Base::Project { .. }));
        assert_eq!(
            paths(&staged, &paper),
            ["main.tex", "plot.png", "results.tex"]
        );
        let files = staged.files(&paper.lease).unwrap();
        assert_eq!(
            files.iter().map(|file| file.text).collect::<Vec<_>>(),
            [true, false, true]
        );
        assert!(staged.changed_files(&paper.lease).unwrap().is_empty());

        paper.edit(&staged, "Edited");
        let written = staged
            .write(&paper.lease, &[creating("sections/new.tex", "New")])
            .unwrap();
        assert_eq!(written[0].revision, digest(b"New"));
        let changed = |path: &str, change| ChangedFile {
            path: path.into(),
            change,
        };
        assert_eq!(
            staged.changed_files(&paper.lease).unwrap(),
            [
                changed("main.tex", Change::Modified),
                changed("sections/new.tex", Change::Added),
            ]
        );
        assert_eq!(tree(&paper.root), before);
        fs::remove_file(staged.tree().join("plot.png")).unwrap();
        assert_eq!(staged.changed_files(&paper.lease).unwrap_err(), DAMAGED);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_never_reaches_the_store_and_one_in_it_is_no_version() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let moved = outside.path().join("version");
        fs::rename(&staged.dir, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &staged.dir).unwrap();
        assert!(paper.find(staged.id()).is_none());
        assert!(!paper.open(chat("a")).unwrap().unwrap().continued);

        let private = outside.path().join("private.tex");
        fs::write(&private, "Private").unwrap();
        std::os::unix::fs::symlink(&private, paper.root.join("private.tex")).unwrap();
        let _ = paper.open(Request {
            restart: true,
            ..chat("a")
        });
        let copied = tree(&paper.account.path().join(FOLDER));
        assert!(copied.keys().all(|path| !path.ends_with("private.tex")));
    }

    #[test]
    fn a_version_with_its_own_source_is_staged_from_it() {
        let paper = Paper::with_project(MAIN_TEX);
        let id = paper.add_version("My version");
        let staged = paper.stage(of_version(&id));
        let Base::Version { build_id, .. } = staged.base() else {
            panic!("The base is not the version");
        };
        assert_eq!(build_id, &id);
        assert_eq!(paths(&staged, &paper), [reader_source::MAIN]);
        assert_eq!(text(&staged, &paper, reader_source::MAIN), "My version");
    }

    #[test]
    fn a_version_with_unbuilt_edits_or_without_source_says_so() {
        let paper = Paper::with_project(MAIN_TEX);
        let id = paper.add_version("Built");
        let main = reader_source::path(&paper.root, &id).join(reader_source::MAIN);
        fs::write(&main, "Not built").unwrap();
        assert_eq!(paper.open(of_version(&id)).err().unwrap(), DIRTY);
        assert_eq!(fs::read_to_string(&main).unwrap(), "Not built");
        for id in ["f".repeat(64), "../main".into()] {
            let error = paper.open(of_version(&id)).err().unwrap();
            assert_eq!(error, NO_VERSION_SOURCE);
        }
    }

    #[test]
    fn a_paper_without_latex_is_staged_from_the_readers_text() {
        let paper = Paper::new();
        assert!(paper.open(chat("a")).unwrap().is_none());
        let figures = serde_json::json!([
            {"path": "figure-2", "url": "https://arxiv.org/html/2312.00752v2/x2.png"},
            {"path": "figure-7", "url": "https://arxiv.org/html/2312.00752v2/x7.png"},
        ]);
        let tex = GENERATED.replace(
            "Reader paragraph.",
            "\\includegraphics[width=1cm,alt={A [plot] of \\{x\\}}]{figure-2} and \\includegraphics{figure-7}.",
        );
        let offline = open_at(
            &paper.lease,
            paper.account.path(),
            KEY,
            of_reader(&tex, figures.clone(), None),
            || Ok(false),
            |_| {
                Err(reconstruction::FigureError::Unanswered(
                    "The network is down.".into(),
                ))
            },
            &|| false,
        );
        assert!(offline.err().unwrap().contains("try again"));
        assert!(!paper.account.path().join(FOLDER).exists());
        let opened = open_at(
            &paper.lease,
            paper.account.path(),
            KEY,
            of_reader(&tex, figures.clone(), None),
            // The download of a paper that has no source here.
            || Err("arXiv has no source".into()),
            |url| match url.ends_with("x7.png") {
                true => Ok(("png", b"\x89PNG\r\n\x1a\nseven".to_vec())),
                false => Err("No such figure".into()),
            },
            &|| false,
        )
        .unwrap()
        .unwrap();
        assert!(matches!(opened.staged.base(), Base::Generated { .. }));
        assert_eq!(
            paths(&opened.staged, &paper),
            ["figure-7.png", reader_source::MAIN]
        );
        assert!(text(&opened.staged, &paper, reader_source::MAIN).contains(
            "\n\\emph{[Figure unavailable in LaTeX]} and \\includegraphics{figure-7}.\n"
        ));
        let missing = BTreeSet::from(["figure-2".to_string()]);
        assert_eq!(opened.missing_figures, missing);
        // Going on with it still tells that the figure is not there.
        let again = paper.open(of_reader(&tex, figures, None));
        let continued = again.unwrap().unwrap();
        assert!(continued.continued);
        assert_eq!(continued.missing_figures, missing);
        assert!(!paper.root.exists());
    }

    #[test]
    fn the_readers_text_replaces_only_a_project_whose_template_has_no_text() {
        let none = || serde_json::json!([]);
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(of_reader(GENERATED, none(), None));
        assert!(matches!(staged.base(), Base::Project { .. }));
        drop(paper);

        let paper = Paper::with_project(NO_TEXT_TEX);
        let shown = reader::selected(&paper.root).unwrap().unwrap().build_id;
        reader::original(&paper.root).unwrap();
        // This request was made before the paper had a My version.
        let error = paper.open(of_reader(GENERATED, none(), None));
        assert_eq!(error.err().unwrap(), MOVED);
        let staged = paper.stage(of_reader(GENERATED, none(), Some(&shown)));
        assert!(matches!(staged.base(), Base::Generated { .. }));
        let staged = paper.stage(Request {
            restart: true,
            ..chat("a")
        });
        assert!(matches!(staged.base(), Base::Project { .. }));
    }

    #[test]
    fn a_project_that_does_not_open_is_an_error_even_with_the_readers_text() {
        let paper = Paper::with_project(MAIN_TEX);
        let error = open_at(
            &paper.lease,
            paper.account.path(),
            KEY,
            of_reader(GENERATED, serde_json::json!([]), None),
            || Err("Damaged project".into()),
            |_| panic!("Downloaded"),
            &|| false,
        );
        assert_eq!(error.err().unwrap(), "Damaged project");
    }

    #[test]
    fn an_answer_that_ended_while_its_source_opened_leaves_the_store_as_it_was() {
        let paper = Paper::new();
        let text = || of_reader(GENERATED, serde_json::json!([]), None);
        let offered = paper.stage(text());
        paper.edit(&offered, "Offered");
        offered.mark_offered(&paper.lease, "Offer").unwrap();
        // The copy that the chat's next answer already works on.
        let next = paper.stage(text());
        paper.edit(&next, "Newer work");
        let before = tree(paper.account.path());
        let figure = |name: &str| {
            let url = format!("https://arxiv.org/html/2312.00752v2/{name}.png");
            serde_json::json!({"path": name, "url": url})
        };
        let includes = "\\includegraphics{figure-1} \\includegraphics{figure-2}";
        for (last_download, figures) in [
            (0, vec![figure("figure-1"), figure("figure-2")]),
            (1, vec![figure("figure-1"), figure("figure-2")]),
            // Nothing is left to download when the answer ends.
            (2, vec![figure("figure-1"), figure("figure-2")]),
        ] {
            let downloads = std::cell::Cell::new(0);
            let opening = std::cell::Cell::new(false);
            let ended = || opening.get() && downloads.get() == last_download;
            let tex = GENERATED.replace("Reader paragraph.", includes);
            let opened = open_at(
                &paper.lease,
                paper.account.path(),
                KEY,
                Request {
                    restart: true,
                    ..of_reader(&tex, figures.into(), None)
                },
                || {
                    opening.set(true);
                    Ok(false)
                },
                |_| {
                    downloads.set(downloads.get() + 1);
                    Ok(("png", b"\x89PNG\r\n\x1a\nplot".to_vec()))
                },
                &ended,
            );
            assert!(opened.is_err(), "{last_download}");
            assert_eq!(downloads.get(), last_download);
            assert_eq!(tree(paper.account.path()), before);
        }
        // An offer it would have gone on with stays offered.
        let opened = open_offline(
            &paper.lease,
            paper.account.path(),
            &paper.root,
            Request {
                continue_offered: true,
                ..text()
            },
            &|| true,
        );
        assert_eq!(opened.err().unwrap(), ENDED);
        assert_eq!(tree(paper.account.path()), before);
    }

    #[test]
    fn unfinished_work_goes_on_only_from_what_the_request_would_stage() {
        let paper = Paper::with_project(MAIN_TEX);
        // Each time the reader has something else open.
        let open = |request: Request, continued: bool, left: bool| {
            let opened = paper.open(request).unwrap().unwrap();
            assert_eq!(
                (opened.continued, opened.left_unfinished),
                (continued, left)
            );
            opened.staged
        };
        let original = open(chat("a"), false, false);
        paper.edit(&original, "Work on the project");
        assert_eq!(open(chat("a"), true, false).id(), original.id());
        let id = paper.add_version("My version");
        let version = open(of_version(&id), false, true);
        assert_eq!(text(&version, &paper, reader_source::MAIN), "My version");
        assert_eq!(open(of_version(&id), true, false).id(), version.id());
        let another = paper.add_version("Another version");
        let other = open(of_version(&another), false, true);
        assert_eq!(text(&other, &paper, reader_source::MAIN), "Another version");
        let project = open(chat("a"), false, true);
        assert_eq!(text(&project, &paper, "main.tex"), MAIN_TEX);
        // Starting again on request leaves nothing to tell.
        let restarted = Request {
            restart: true,
            ..of_version(&another)
        };
        open(restarted, false, false);
    }

    #[test]
    fn a_generated_copy_ends_when_the_paper_gets_a_source_of_its_own() {
        let paper = Paper::with_project(NO_TEXT_TEX);
        let shown = reader::selected(&paper.root).unwrap().unwrap().build_id;
        reader::original(&paper.root).unwrap();
        let request = || of_reader(GENERATED, serde_json::json!([]), Some(&shown));
        let generated = paper.stage(request());
        assert!(matches!(generated.base(), Base::Generated { .. }));
        assert_eq!(paper.stage(request()).id(), generated.id());
        fs::write(paper.root.join("main.tex"), MAIN_TEX).unwrap();
        let opened = paper.open(request()).unwrap().unwrap();
        assert!(!opened.continued && opened.left_unfinished);
        assert!(matches!(opened.staged.base(), Base::Project { .. }));
    }

    #[test]
    fn a_formula_without_latex_refuses_the_source_that_has_it() {
        let definition = "\\DeclareRobustCommand{\\ReaderMissingFormula}[1]{%\n  \\PackageError{PaperTok}{Replace it}{Kept}#1}\n";
        let used = format!("{definition}Then \\ReaderMissingFormula{{\\emph{{[Formula]}}}}.");
        let harmless = format!(
            "{definition}% \\ReaderMissingFormula{{x}}\n50\\% \\ReaderMissingFormulaX{{y}}"
        );
        assert!(reader_source::lacks_formula(&used));
        assert!(reader_source::lacks_formula(
            "50\\% \\ReaderMissingFormula {x}"
        ));
        assert!(!reader_source::lacks_formula(&harmless));

        let paper = Paper::with_project(MAIN_TEX);
        let id = paper.add_version(&used);
        assert_eq!(paper.open(of_version(&id)).err().unwrap(), NO_FORMULA);
        drop(paper);
        let paper = Paper::new();
        let request = of_reader(&used, serde_json::json!([]), None);
        assert_eq!(paper.open(request).err().unwrap(), NO_FORMULA);

        let staged = paper.stage(of_reader(&harmless, serde_json::json!([]), None));
        paper.edit(&staged, &used);
        let offer = staged.mark_offered(&paper.lease, "Offer");
        assert_eq!(offer.unwrap_err(), NO_FORMULA);
        paper.edit(&staged, &harmless);
        staged.mark_offered(&paper.lease, "Offer").unwrap();
    }

    #[test]
    fn a_chat_goes_on_with_its_unfinished_version_until_its_base_moves() {
        let paper = Paper::with_project(MAIN_TEX);
        let first = paper.stage(chat("a"));
        paper.edit(&first, "In progress");
        let again = paper.open(chat("a")).unwrap().unwrap();
        assert!(again.continued);
        assert_eq!(again.staged.id(), first.id());
        assert_eq!(text(&again.staged, &paper, "main.tex"), "In progress");
        // Another chat never sees it.
        let other = paper.open(chat("b")).unwrap().unwrap();
        assert!(!other.continued);
        assert_ne!(other.staged.id(), first.id());

        let restarted = paper
            .open(Request {
                restart: true,
                ..chat("a")
            })
            .unwrap()
            .unwrap();
        assert!(!restarted.continued);
        assert!(paper.find(first.id()).is_none());
        assert!(paper.find(other.staged.id()).is_some());

        fs::write(paper.root.join("results.tex"), "Edited in Editor").unwrap();
        let moved = paper.open(chat("a")).unwrap().unwrap();
        assert!(!moved.continued);
        assert_eq!(
            text(&moved.staged, &paper, "results.tex"),
            "Edited in Editor"
        );
        assert!(paper.find(restarted.staged.id()).is_none());
    }

    fn continuing() -> Request {
        Request {
            continue_offered: true,
            ..chat("a")
        }
    }

    #[test]
    fn an_offer_is_continued_only_on_request_and_then_is_work_in_progress_again() {
        let paper = Paper::with_project(MAIN_TEX);
        // Nothing to continue starts again.
        let old = paper.open(continuing()).unwrap().unwrap();
        assert!(!old.continued);
        paper.edit(&old.staged, "Old offer");
        old.staged.mark_offered(&paper.lease, "Old").unwrap();
        date(&old.staged, "2026-01-01T00:00:00.000Z");

        let last = paper.open(chat("a")).unwrap().unwrap();
        assert!(!last.continued);
        assert_eq!(last.previous_offer.as_deref(), Some("Old"));
        paper.edit(&last.staged, "Last offer");
        last.staged.mark_offered(&paper.lease, "Last").unwrap();
        date(&last.staged, "2026-01-02T00:00:00.000Z");
        let frozen = last.staged.write(&paper.lease, &[creating("a.tex", "A")]);
        assert_eq!(frozen.err().unwrap(), OFFERED);

        // Twice in the same answer: the second must not go back to the older offer.
        for _ in 0..2 {
            let opened = paper.open(continuing()).unwrap().unwrap();
            assert!(opened.continued);
            assert_eq!(opened.previous_offer, None);
            assert_eq!(opened.staged.id(), last.staged.id());
        }
        let opened = paper.open(chat("a")).unwrap().unwrap();
        assert!(opened.continued);
        assert_eq!(opened.staged.id(), last.staged.id());
        paper.edit(&opened.staged, "More");
        // The reader can still add the older offer.
        assert!(paper.find(old.staged.id()).unwrap().is_offered().unwrap());
    }

    #[test]
    fn a_published_or_discarded_offer_is_not_continued() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        staged.mark_offered(&paper.lease, "Offer").unwrap();
        staged.mark_published(&"d".repeat(64)).unwrap();
        let opened = paper.open(continuing()).unwrap().unwrap();
        assert!(!opened.continued);
        assert_eq!(opened.previous_offer, None);
        assert!(paper.find(staged.id()).is_some());

        opened.staged.mark_offered(&paper.lease, "Offer").unwrap();
        paper.discard(opened.staged.id());
        paper.discard(opened.staged.id());
        assert!(!paper.open(continuing()).unwrap().unwrap().continued);
        assert_eq!(opened.staged.files(&paper.lease).unwrap_err(), GONE);
        assert_eq!(
            opened
                .staged
                .mark_offered(&paper.lease, "Offer")
                .unwrap_err(),
            GONE
        );
    }

    #[test]
    fn a_version_is_found_only_by_its_own_account_and_paper() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        assert!(paper.find(staged.id()).is_some());
        let other = source::Staging::new(&std::env::temp_dir()).unwrap();
        for (account, key) in [(paper.account.path(), "paper-2"), (other.path(), KEY)] {
            assert!(find_at(account, key, staged.id()).unwrap().is_none());
            discard_at(&paper.lease, account, key, staged.id()).unwrap();
        }
        assert!(paper.find(staged.id()).is_some());
        for id in ["", "..", &staged.id()[..63], &"A".repeat(64)] {
            assert!(find_at(paper.account.path(), KEY, id).is_err());
        }
        // A folder that answers to another version's name is not that version.
        let renamed = staged.dir.with_file_name("e".repeat(64));
        fs::rename(&staged.dir, renamed).unwrap();
        assert!(paper.find(&"e".repeat(64)).is_none());
    }

    #[test]
    fn the_versions_changed_longest_ago_go_past_each_bound() {
        let paper = Paper::with_project(MAIN_TEX);
        let mut kept = Vec::new();
        for index in 0..PER_PAPER {
            let staged = paper.stage(chat(&index.to_string()));
            date(&staged, &format!("2026-01-0{}T00:00:00.000Z", index + 1));
            kept.push(staged);
        }
        let newest = paper.stage(chat("9"));
        assert!(paper.find(newest.id()).is_some());
        assert!(paper.find(kept[0].id()).is_none());
        assert!(kept[1..]
            .iter()
            .all(|staged| paper.find(staged.id()).is_some()));

        // The bound of the account counts every paper.
        let store = paper.account.path().join(FOLDER);
        for index in 0..PER_ACCOUNT {
            let folder = store.join(digest(index.to_string().as_bytes()));
            fs::create_dir_all(folder.join(digest(b"version")).join(TREE)).unwrap();
        }
        evict(paper.account.path(), &newest.dir).unwrap();
        let left: usize = folders(&store)
            .unwrap()
            .iter()
            .map(|folder| folders(folder).unwrap().len())
            .sum();
        assert_eq!(left, PER_ACCOUNT);
        assert!(paper.find(newest.id()).is_some());
        assert!(paper.find(kept[3].id()).is_some());
    }

    #[test]
    fn a_write_stays_inside_the_version_and_off_protected_files() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        let before = tree(paper.account.path());
        for path in [
            "../escape.tex",
            "/tmp/escape.tex",
            "a/../../escape.tex",
            ".hidden.tex",
            ".research/papertok-source",
            "",
            "PaperTok-Reader-Annotations.tex",
            "paperto\u{212a}-reader-annotations.tex",
            "papertok-reader-annotation\u{17f}.tex",
            "new.pdf",
            "new.PNG",
            "results.tex",
        ] {
            let written = staged.write(&paper.lease, &[creating(path, "Escaped")]);
            assert!(written.is_err(), "{path}");
        }
        for path in ["plot.png", "missing.tex", "results.tex"] {
            let stale = replacing(path, "New", "not the revision");
            assert!(staged.write(&paper.lease, &[stale]).is_err(), "{path}");
        }
        assert!(staged
            .write(&paper.lease, &[creating("nul.tex", "a\0b")])
            .is_err());
        for path in ["../main.tex", ".research/papertok-source", "plot.png"] {
            assert!(staged.read(&paper.lease, path).is_err(), "{path}");
        }
        assert_eq!(tree(paper.account.path()), before);
    }

    #[test]
    fn several_files_are_written_together_or_not_at_all() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        let before = tree(&staged.dir);
        let revision = staged.read(&paper.lease, "main.tex").unwrap().revision;
        let refused = staged.write(
            &paper.lease,
            &[
                replacing("main.tex", "Edited", &revision),
                replacing("results.tex", "Edited", "stale"),
            ],
        );
        assert!(refused.is_err());
        assert_eq!(tree(&staged.dir), before);
        let saved = staged
            .write(
                &paper.lease,
                &[
                    replacing("main.tex", "Edited", &revision),
                    creating("new.tex", "New"),
                ],
            )
            .unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(staged.changed_files(&paper.lease).unwrap().len(), 2);
        assert_eq!(
            staged.read(&paper.lease, "main.tex").unwrap().revision,
            saved[0].revision
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn several_files_stay_as_they_were_when_the_version_cannot_be_saved() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        let before = tree(&staged.dir);
        let revision = staged.read(&paper.lease, "main.tex").unwrap().revision;
        let write = || {
            staged.write(
                &paper.lease,
                &[
                    replacing("main.tex", "Edited", &revision),
                    creating("new.tex", "New"),
                ],
            )
        };
        staged.hold_manifest(true);
        let refused = write();
        staged.hold_manifest(false);
        assert!(refused.is_err());
        assert_eq!(tree(&staged.dir), before);
        // The same revisions are still the ones to give.
        assert_eq!(write().unwrap().len(), 2);
    }

    #[test]
    fn a_version_whose_base_moved_is_not_recorded_as_offered() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        paper.edit(&staged, "Edited");
        let results = paper.root.join("results.tex");
        let original = fs::read_to_string(&results).unwrap();
        fs::write(&results, "Edited in Editor").unwrap();
        let offered = staged.mark_offered(&paper.lease, "Offer");
        assert_eq!(offered.unwrap_err(), PAPER_CHANGED);
        assert!(!staged.is_offered().unwrap());
        fs::write(&results, original).unwrap();
        staged.mark_offered(&paper.lease, "Offer").unwrap();
    }

    #[test]
    fn a_reconstruction_keeps_its_original_material_in_the_copy() {
        let paper = Paper::with_project(MAIN_TEX);
        fs::create_dir_all(paper.root.join(".research/papertok-reconstruction")).unwrap();
        fs::write(paper.root.join("source-material.md"), "Original").unwrap();
        let first = paper.stage(chat("a"));
        assert!(matches!(first.base(), Base::Project { .. }));
        // Going on with it later still protects the material.
        let staged = paper.stage(chat("a"));
        assert_eq!(staged.id(), first.id());
        let revision = digest(b"Original");
        for write in [
            replacing("source-material.md", "Changed", &revision),
            replacing("Source-Material.md", "Changed", &revision),
            creating("figure-manifest.json", "{}"),
            creating("reconstruction.json", "{}"),
            creating("figures/notes.txt", "Changed"),
            creating("Figures/notes.txt", "Changed"),
            creating("figure\u{17f}/notes.txt", "Changed"),
            replacing("\u{17f}ource-material.md", "Changed", &revision),
        ] {
            assert!(staged.write(&paper.lease, &[write]).is_err());
        }
        paper.edit(&staged, "Edited");
        fs::write(staged.tree().join("source-material.md"), "Changed").unwrap();
        assert!(staged.changed_files(&paper.lease).is_err());
    }

    #[test]
    fn the_reader_text_and_the_build_leave_no_trace_in_the_version() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        let before = tree(&staged.dir);
        assert_eq!(staged.converts(&paper.lease, &|| false).unwrap(), None);
        let built = staged.build(&paper.lease, None, || {}, &|| false).unwrap();
        assert!(built.build.success, "{}", built.build.log);
        assert_eq!(built.build.pdf_base64, None);
        assert_eq!(built.reader_error, None);
        assert!(staged
            .build(
                &paper.lease,
                Some("../main.tex"),
                || panic!("compiled"),
                &|| false
            )
            .is_err());
        assert_eq!(staged.check_annotations(&paper.lease).unwrap(), 0);
        assert_eq!(tree(&staged.dir), before);

        paper.edit(&staged, NO_TEXT_TEX);
        assert_eq!(
            staged.converts(&paper.lease, &|| true).unwrap_err(),
            compile::CANCELLED
        );
        assert!(staged.converts(&paper.lease, &|| false).unwrap().is_some());
    }

    #[test]
    fn a_main_file_that_hands_the_paper_to_another_is_not_offered() {
        for (comment, refused) in [
            ("% !TEX root = results.tex", true),
            ("%!TeX ROOT=\"results.tex\"", true),
            ("% !TEX root = main.tex", false),
            ("% !TEX root = absent.tex", false),
            ("% The !TEX root = results.tex", false),
        ] {
            let paper = Paper::with_project(MAIN_TEX);
            let staged = paper.stage(chat("a"));
            paper.edit(&staged, &format!("{comment}\n{MAIN_TEX}"));
            let before = tree(&staged.dir);
            let offered = staged.mark_offered(&paper.lease, "Offer");
            assert_eq!(offered.err().as_deref(), refused.then_some(OTHER_ROOT));
            assert_eq!(staged.is_offered().unwrap(), !refused, "{comment}");
            if refused {
                assert_eq!(tree(&staged.dir), before);
            }
        }
    }

    #[test]
    fn a_session_that_ended_opens_and_changes_nothing() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = paper.stage(chat("a"));
        set_account(None).unwrap();
        assert!(paper.open(chat("b")).is_err());
        assert!(staged.files(&paper.lease).is_err());
        assert!(staged
            .write(&paper.lease, &[creating("new.tex", "New")])
            .is_err());
        assert!(discard_at(&paper.lease, paper.account.path(), KEY, staged.id()).is_err());
        assert!(paper.find(staged.id()).is_some());
    }

    #[test]
    fn a_pdf_reconstruction_stages_crops_validates_changes_and_audits_coverage() {
        let paper = Paper::with_project(MAIN_TEX);
        let private = paper.root.join(".research/papertok-reconstruction");
        let pages_dir = private.join("pages");
        fs::create_dir_all(&pages_dir).unwrap();
        let page_img = pdf_raster::RgbImage::new_white(200, 160).unwrap();
        let png_bytes = pdf_raster::encode_png(&page_img).unwrap();
        let sha = digest(&png_bytes);
        fs::write(pages_dir.join("page-0001.png"), &png_bytes).unwrap();
        let page_text = "Experimental measurements across forty lattice configurations yielded \
            precision constant 0.043 and baseline 1998 observations with comprehensive statistical \
            methodology analysis calibration convergence perturbation renormalization spectra \
            eigenvalues correlation observables ensembles benchmarks validation tables results \
            hamiltonian propagator continuum extrapolation discretization systematics uncertainty \
            bootstrap autocorrelation";
        fs::write(pages_dir.join("page-0001.txt"), page_text).unwrap();
        let info = reconstruction::PdfPagesInfo {
            total_pages: 1,
            page_start: 1,
            page_end: 1,
            scanned_likely: false,
            pdf_sha256: "d".repeat(64),
            pages: vec![reconstruction::PdfPageEntry {
                page: 1,
                width: 200,
                height: 160,
                sha256: sha,
                char_count: page_text.len(),
            }],
        };
        fs::write(
            private.join("pdf-pages.json"),
            serde_json::to_vec(&info).unwrap(),
        )
        .unwrap();

        let staged = paper.stage(chat("c"));
        let summary = staged
            .pdf_summary(&paper.lease)
            .unwrap()
            .expect("pdf summary");
        assert_eq!(summary.total_pages, 1);
        assert!(summary.cropped_figures.is_empty());

        // Plain text writes to figures/ remain blocked even in a PDF reconstruction.
        assert!(staged
            .write(&paper.lease, &[creating("figures/sneaky.txt", "nope")])
            .is_err());

        // Cropping a figure succeeds, records it, and allows it in changed_files().
        let cropped = staged
            .crop_pdf_figure(
                &paper.lease,
                &PdfCropRequest {
                    page: 1,
                    x1: 100,
                    y1: 100,
                    x2: 600,
                    y2: 600,
                    id: "fig-1".into(),
                },
            )
            .unwrap();
        assert_eq!(cropped.path, "figures/fig-1.png");
        assert_eq!((cropped.width, cropped.height), (100, 80));
        let changed = staged.changed_files(&paper.lease).unwrap();
        assert!(changed
            .iter()
            .any(|c| c.path == "figures/fig-1.png" && c.change == Change::Added));

        // Case-only collision (e.g. Fig-1 vs fig-1) is rejected so APFS/NTFS cannot desync manifest hashes.
        assert!(staged
            .crop_pdf_figure(
                &paper.lease,
                &PdfCropRequest {
                    page: 1,
                    x1: 100,
                    y1: 100,
                    x2: 600,
                    y2: 600,
                    id: "Fig-1".into(),
                },
            )
            .is_err());

        // Tampering with the cropped PNG on disk breaks its recorded hash and fails changes().
        fs::write(staged.tree().join("figures/fig-1.png"), b"tampered").unwrap();
        assert!(staged.changed_files(&paper.lease).is_err());

        // Re-cropping with the same id overwrites cleanly and restores validity.
        let recropped = staged
            .crop_pdf_figure(
                &paper.lease,
                &PdfCropRequest {
                    page: 1,
                    x1: 200,
                    y1: 200,
                    x2: 700,
                    y2: 700,
                    id: "fig-1.png".into(),
                },
            )
            .unwrap();
        assert_eq!(recropped.path, "figures/fig-1.png");
        assert!(staged.changed_files(&paper.lease).is_ok());

        // Converting a LaTeX draft that misses 0.043 produces an advisory CoverageAudit.
        paper.edit(
            &staged,
            "\\documentclass{article}\n\\begin{document}\nShort summary without the numbers.\n\\end{document}",
        );
        let (err, audit) = staged.converts_with_audit(&paper.lease, &|| false).unwrap();
        assert!(err.is_none());
        let audit = audit.expect("coverage audit");
        assert_eq!(audit.audited_pages, 1);
        assert_eq!(audit.low_coverage_pages.len(), 1);
        assert!(audit.missing_numbers.iter().any(|m| m.token == "0.043"));
    }
}
