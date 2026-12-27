//! Account-scoped LaTeX projects. Lattice owns project parsing and Overleaf sync;
//! PaperTok owns the native ingress and the boundaries exposed to the webview.
#[path = "editor/annotation-tex.rs"]
mod annotation_tex;
mod commands;
mod compile;
mod files;
mod history;
mod library;
mod overleaf;
#[path = "editor/paper-folder.rs"]
mod paper_folder;
#[path = "editor/preamble-macros.rs"]
mod preamble_macros;
mod reader;
#[path = "editor/reader-annotations.rs"]
mod reader_annotations;
#[path = "editor/reader-assets.rs"]
pub(crate) mod reader_assets;
#[path = "editor/reader-change.rs"]
mod reader_change;
#[path = "editor/reader-conversions.rs"]
mod reader_conversions;
#[path = "editor/reader-document.rs"]
mod reader_document;
#[path = "editor/reader-drawings.rs"]
mod reader_drawings;
#[path = "editor/reader-language.rs"]
mod reader_language;
#[path = "editor/reader-latex.rs"]
mod reader_latex;
#[path = "editor/reader-passages.rs"]
mod reader_passages;
#[path = "editor/reader-preflight.rs"]
mod reader_preflight;
#[path = "editor/reader-publication.rs"]
mod reader_publication;
#[path = "editor/reader-source.rs"]
pub(crate) mod reader_source;
#[path = "editor/reader-template.rs"]
pub(crate) mod reader_template;
#[path = "editor/reader-version-units.rs"]
mod reader_version_units;
mod realtime;
mod reconstruction;
mod source;
#[path = "editor/tex-tools.rs"]
mod tex_tools;

pub(crate) use commands::*;
pub(crate) use reader_annotations::{note_candidate, NoteCandidate};

use crate::{
    platform::{self, this_computer},
    AppHandle,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use lattice_core::project;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

static OPERATIONS: Mutex<()> = Mutex::new(());
static COMPILES: Mutex<()> = Mutex::new(());
pub(super) type Result<T> = std::result::Result<T, String>;
const TEXT_LIMIT: usize = 8 * 1024 * 1024;
const PROJECT_LIMIT: u64 = 128 * 1024 * 1024;
const FILE_LIMIT: usize = 5000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorProject {
    pub id: String,
    pub root_file: Option<String>,
    pub files: Vec<EditorEntry>,
    pub source: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorEntry {
    pub path: String,
    pub size: u64,
    pub kind: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorFile {
    pub path: String,
    pub content: String,
    pub revision: String,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceState {
    root_file: String,
    revision: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorAnnotation {
    pub id: String,
    pub path: String,
    pub quote: String,
    pub note: String,
    pub created_at: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AnnotationDocument {
    pub annotations: Vec<EditorAnnotation>,
    pub revision: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Asset {
    pub data_base64: String,
    pub mime: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Build {
    pub success: bool,
    pub pdf_base64: Option<String>,
    pub log: String,
    pub build_id: Option<String>,
    pub built_at: Option<String>,
    pub source_revision: Option<String>,
    /// Why a saved PDF has no Reader text; `None` when the build has text or did not succeed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader_error: Option<String>,
}
/// A build of the paper's source, with how many of the reader's highlights it left out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectBuild {
    #[serde(flatten)]
    pub build: Build,
    /// Highlights with no place in the source yet; the PDF does not show them. Zero when
    /// every highlight is in the source.
    pub unplaced_annotations: usize,
}
pub(crate) use reader::ReaderBuild;
pub(crate) use reader_publication::PlannedReplacement;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Export {
    pub filename: String,
    pub bytes: u64,
}

fn lock() -> Result<MutexGuard<'static, ()>> {
    OPERATIONS
        .lock()
        .map_err(|_| "An editor operation failed. Restart PaperTok before trying again.".into())
}
/// Papers being opened, by account and paper key. An open downloads arXiv source without
/// OPERATIONS, so a second open of the same paper waits here for the first instead of
/// downloading again; opens of other papers never wait.
static OPENING: Mutex<std::collections::BTreeSet<(String, String)>> =
    Mutex::new(std::collections::BTreeSet::new());
static OPENED: std::sync::Condvar = std::sync::Condvar::new();
struct Opening((String, String));
impl Opening {
    fn claim(uid: &str, paper_key: &str) -> Result<Self> {
        let key = (uid.to_string(), paper_key.to_string());
        let mut opening = OPENING.lock().map_err(Self::failed)?;
        while opening.contains(&key) {
            opening = OPENED.wait(opening).map_err(Self::failed)?;
        }
        opening.insert(key.clone());
        Ok(Self(key))
    }
    /// Waits until no open of the account's papers is running. Once the account is
    /// deactivated no open can install anything, and a running download ends within
    /// its request timeout.
    fn settle(uid: &str) -> Result<()> {
        let mut opening = OPENING.lock().map_err(Self::failed)?;
        while opening.iter().any(|(owner, _)| owner == uid) {
            opening = OPENED.wait(opening).map_err(Self::failed)?;
        }
        Ok(())
    }
    fn failed<T>(_: T) -> String {
        "An editor operation failed. Restart PaperTok before trying again.".into()
    }
}
impl Drop for Opening {
    fn drop(&mut self) {
        OPENING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.0);
        OPENED.notify_all();
    }
}
static ACTIVE: Mutex<(Option<String>, u64)> = Mutex::new((None, 0));
pub(crate) struct Session {
    uid: String,
    generation: u64,
}
impl Session {
    pub(crate) fn check(&self) -> Result<()> {
        self.commit(|| Ok(()))
    }
    fn lock(&self) -> Result<MutexGuard<'static, ()>> {
        let guard = lock()?;
        self.check()?;
        Ok(guard)
    }
    pub(crate) fn commit<T>(&self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        let current = ACTIVE
            .lock()
            .map_err(|_| "The editor account state is unavailable.")?;
        if current.0.as_deref() != Some(&self.uid) || current.1 != self.generation {
            return Err("The editor account changed. Open the paper again.".into());
        }
        crate::agent::while_active(&self.uid, || Ok(action())).map_err(str::to_string)?
    }
}
pub(crate) fn session(uid: &str) -> Result<Session> {
    let current = ACTIVE
        .lock()
        .map_err(|_| "The editor account state is unavailable.")?;
    if current.0.as_deref() != Some(uid) {
        return Err("Sign in before opening the editor.".into());
    }
    Ok(Session {
        uid: uid.into(),
        generation: current.1,
    })
}
fn active(uid: &str) -> Result<()> {
    session(uid)?.check()
}
pub(crate) fn set_account(uid: Option<String>) -> Result<()> {
    change_account(uid, None)
}
fn change_account(uid: Option<String>, expected: Option<&str>) -> Result<()> {
    if uid
        .as_ref()
        .is_some_and(|id| id.is_empty() || id.len() > 128)
    {
        return Err("The account identifier is invalid.".into());
    }
    let previous = {
        let mut current = ACTIVE
            .lock()
            .map_err(|_| "The editor account state is unavailable.")?;
        if current.0 == uid || (expected.is_some() && current.0.as_deref() != expected) {
            return Ok(());
        }
        let previous = std::mem::replace(&mut current.0, uid);
        current.1 = current.1.wrapping_add(1);
        library::invalidate();
        reader_annotations::invalidate();
        reader_preflight::invalidate();
        reader_assets::clear();
        previous
    };
    // An outgoing tool may still need ACTIVE while it gives up its editor lease.
    if let Some(uid) = previous {
        crate::agent::stop_account_turns(&uid);
    }
    overleaf::end_login();
    napi::bindgen_prelude::spawn_blocking(|| {
        if let Ok(_guard) = lock() {
            let _ = realtime::disconnect_stale_locked();
        }
    });
    Ok(())
}
/// Removes staging folders a crash left in this account's folder. It runs only while no
/// build, publication or other editor operation holds its lock, and skips otherwise.
fn sweep_staging(app: AppHandle, lease: Session) {
    napi::bindgen_prelude::spawn_blocking(move || {
        let Ok(_compile) = COMPILES.try_lock() else {
            return;
        };
        let Ok(_guard) = OPERATIONS.try_lock() else {
            return;
        };
        if lease.check().is_err() {
            return;
        }
        if let Ok(account) = account_path(&app, &lease.uid) {
            let _ = source::sweep_staging(&account, Duration::from_secs(60 * 60));
        }
    });
}
pub(crate) fn deactivate(uid: &str) {
    let _ = change_account(None, Some(uid));
}
pub(crate) fn delete_account(app: &AppHandle, uid: &str) -> Result<()> {
    deactivate(uid);
    // A download writes into the account folder without the lock.
    Opening::settle(uid)?;
    let _guard = lock()?;
    delete_files(&app.data_dir, uid)
}
/// The folders shown in the file manager hold the reader's highlights and notes too.
fn delete_files(data_dir: &Path, uid: &str) -> Result<()> {
    for directory in [
        paper_folder::library(data_dir, uid),
        data_dir.join("editor").join(digest(uid.as_bytes())),
    ] {
        if directory.exists() {
            fs::remove_dir_all(directory).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn escape_tex(text: &str, space: fn(char) -> bool) -> String {
    let mut escaped = String::new();
    for character in text.chars() {
        match character {
            '\\' => escaped.push_str("\\textbackslash{}"),
            '{' | '}' | '%' | '&' | '$' | '#' | '_' => {
                escaped.push('\\');
                escaped.push(character);
            }
            '~' => escaped.push_str("\\textasciitilde{}"),
            '^' => escaped.push_str("\\textasciicircum{}"),
            c if space(c) => escaped.push(' '),
            c => escaped.push(c),
        }
    }
    escaped
}

fn account_path(app: &AppHandle, uid: &str) -> Result<PathBuf> {
    active(uid)?;
    if uid.is_empty() || uid.len() > 128 {
        return Err("Sign in before opening the editor.".into());
    }
    let path = app.data_dir.join("editor").join(digest(uid.as_bytes()));
    match fs::symlink_metadata(&path) {
        Ok(metadata) if !metadata.is_dir() || metadata.file_type().is_symlink() => {
            return Err("The editor folder must be a directory, not a symbolic link.".into());
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
        _ => (),
    }
    Ok(path)
}
fn account(app: &AppHandle, uid: &str) -> Result<PathBuf> {
    let root = account_path(app, uid)?;
    files::private_dir(&root)?;
    Ok(root)
}
fn root(app: &AppHandle, uid: &str, paper_key: &str) -> Result<PathBuf> {
    let root = root_path(app, uid, paper_key)?;
    files::private_dir(root.parent().ok_or("Missing account folder")?)?;
    Ok(root)
}
fn root_path(app: &AppHandle, uid: &str, paper_key: &str) -> Result<PathBuf> {
    if paper_key.is_empty() || paper_key.len() > 2048 {
        return Err("The paper identifier is invalid.".into());
    }
    Ok(account_path(app, uid)?.join(digest(paper_key.as_bytes())))
}
fn selected_root(manifest: &lattice_core::models::ProjectManifest) -> Option<String> {
    manifest
        .root_documents
        .iter()
        .find(|root| root.is_default)
        .or(manifest.root_documents.first())
        .map(|root| root.path.clone())
}
pub(super) fn has_source_project(root: &Path) -> bool {
    root.join(".research/papertok-source").is_file()
        || (root.is_dir() && project::read_manifest(root).is_ok())
}
fn source_state(root: &Path) -> Result<Option<SourceState>> {
    if !has_source_project(root) {
        return Ok(None);
    }
    files::validate_tree(root)?;
    let Some(root_file) = selected_root(&project::read_manifest(root)?) else {
        return Ok(None);
    };
    files::safe_file(root, &root_file)?;
    let revision = reader::source_revision(root, &root_file)?;
    Ok(Some(SourceState {
        root_file,
        revision,
    }))
}
fn changed(app: &AppHandle, uid: &str, paper_key: &str) {
    let _ = app.emit(
        "editor-project-changed",
        serde_json::json!({"uid":uid,"paperKey":paper_key}),
    );
}
fn snapshot(root: &Path, paper_key: &str) -> Result<EditorProject> {
    files::validate_tree(root)?;
    reconstruction::restore_material(root)?;
    let opened = project::open(root)?;
    fn flatten(nodes: &[lattice_core::models::FileNode], files: &mut Vec<EditorEntry>) {
        for node in nodes {
            if node.kind == "directory" {
                flatten(&node.children, files);
                continue;
            }
            let ext = Path::new(&node.path)
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let kind = if node.content_kind == "text" {
                "text"
            } else if ext == "pdf" {
                "pdf"
            } else if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
                "image"
            } else {
                "binary"
            };
            files.push(EditorEntry {
                path: node.path.clone(),
                size: node.size,
                kind: kind.into(),
            });
        }
    }
    let mut files = Vec::new();
    flatten(&opened.files, &mut files);
    let source =
        fs::read_to_string(root.join(".research/papertok-source")).map_err(|e| e.to_string())?;
    Ok(EditorProject {
        id: paper_key.into(),
        root_file: selected_root(&opened.manifest),
        files,
        source,
    })
}
fn finish_import(staged: &Path, destination: &Path, kind: &str, lease: &Session) -> Result<()> {
    files::validate_tree(staged)?;
    let opened = project::open(staged)?;
    if opened.manifest.root_documents.is_empty() {
        return Err("No LaTeX root document was found in the selected source.".into());
    }
    fs::write(staged.join(".research/papertok-source"), kind).map_err(|e| e.to_string())?;
    history::capture(
        staged,
        match kind {
            "arxiv" => history::ARXIV_ORIGINAL,
            "overleaf" => "Original Overleaf source",
            "reconstruction" => "Reconstruction scaffold",
            _ => "Imported source",
        },
    )?;
    lease.commit(|| {
        if has_source_project(destination) {
            return Err(
                "This paper already has an editor project. Export it before replacing its source."
                    .into(),
            );
        }
        // A paper may already have Reader-native My version artifacts in `.research/`
        // before any LaTeX source is downloaded or imported. Preserve them cleanly.
        if fs::symlink_metadata(destination).is_ok() {
            files::validate_tree(destination)?;
            let src_research = destination.join(".research");
            let dst_research = staged.join(".research");
            files::private_dir(&dst_research)?;
            let mut moved: Vec<String> = Vec::new();
            for entry in [
                "papertok-reader",
                "papertok-reader-change.json",
                "papertok-reader-publication.json",
            ] {
                let from = src_research.join(entry);
                if fs::symlink_metadata(&from).is_ok() {
                    let to = dst_research.join(entry);
                    if let Err(error) = fs::rename(&from, &to) {
                        for prior in moved.iter().rev() {
                            let _ = fs::rename(dst_research.join(prior), src_research.join(prior));
                        }
                        return Err(error.to_string());
                    }
                    moved.push(entry.into());
                }
            }
            let backup = destination
                .parent()
                .ok_or("Missing account folder")?
                .join(format!(
                    ".import-old-{}",
                    digest(destination.to_string_lossy().as_bytes())
                ));
            let _ = fs::remove_dir_all(&backup);
            if let Err(error) = fs::rename(destination, &backup) {
                for prior in moved.iter().rev() {
                    let _ = fs::rename(dst_research.join(prior), src_research.join(prior));
                }
                return Err(error.to_string());
            }
            if let Err(error) = fs::rename(staged, destination) {
                let _ = fs::rename(&backup, destination);
                for prior in moved.iter().rev() {
                    let _ = fs::rename(dst_research.join(prior), src_research.join(prior));
                }
                return Err(error.to_string());
            }
            let _ = fs::remove_dir_all(&backup);
            return Ok(());
        }
        fs::rename(staged, destination).map_err(|e| e.to_string())
    })
}

pub(crate) fn open_project(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    arxiv_id: Option<&str>,
) -> Result<Option<EditorProject>> {
    let lease = session(uid)?;
    open_project_with_session(app, &lease, paper_key, arxiv_id)
}
pub(crate) fn open_project_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    arxiv_id: Option<&str>,
) -> Result<Option<EditorProject>> {
    open_or_download(
        lease,
        paper_key,
        || root(app, &lease.uid, paper_key),
        arxiv_id.map(|id| move |staged: &Path| source::download(id, staged)),
        |destination, downloaded| {
            if downloaded {
                library::record_activity(app, lease, paper_key);
            } else {
                lease.commit(|| history::capture(destination, "Current source"))?;
            }
            open_with_annotations(app, lease, paper_key, destination)
        },
        || changed(app, &lease.uid, paper_key),
    )
}
/// Opens the paper's project, or downloads its source and installs it as the project.
/// The download runs without OPERATIONS, so other papers' operations do not wait for
/// arXiv; `open` runs under OPERATIONS and learns whether the project was just installed.
/// `created` announces an installed project, so a Reader that synced while the paper had
/// none syncs again; reopening an existing project announces nothing.
fn open_or_download(
    lease: &Session,
    paper_key: &str,
    root: impl FnOnce() -> Result<PathBuf>,
    download: Option<impl FnOnce(&Path) -> Result<bool>>,
    open: impl FnOnce(&Path, bool) -> Result<EditorProject>,
    created: impl FnOnce(),
) -> Result<Option<EditorProject>> {
    let _opening = Opening::claim(&lease.uid, paper_key)?;
    let destination = {
        let _guard = lease.lock()?;
        let destination = root()?;
        if has_source_project(&destination) {
            return open(&destination, false).map(Some);
        }
        destination
    };
    let Some(download) = download else {
        return Ok(None);
    };
    let staged = source::Staging::new(destination.parent().ok_or("Missing account folder")?)?;
    if !download(staged.path())? {
        return Ok(None);
    }
    // Taking the lock checks the lease again: a download that outlived its account
    // installs nothing.
    let _guard = lease.lock()?;
    // An import or a reconstruction may have created the project during the download.
    if has_source_project(&destination) {
        return open(&destination, false).map(Some);
    }
    finish_import(staged.path(), &destination, "arxiv", lease)?;
    let opened = open(&destination, true);
    created();
    opened.map(Some)
}
fn open_with_annotations(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    root: &Path,
) -> Result<EditorProject> {
    match reader_annotations::reconcile(app, lease, paper_key, None, None, None) {
        Ok(state) => state
            .project
            .ok_or_else(|| "The source project is unavailable.".into()),
        // Keep source editing available to repair malformed passage wrappers. The
        // annotation state command and compilation still report the original error.
        Err(_) => lease.commit(|| snapshot(root, paper_key)),
    }
}
pub(crate) fn read_project_file_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    source_id: Option<&str>,
    path: &str,
) -> Result<EditorFile> {
    let _guard = lease.lock()?;
    let uid = &lease.uid;
    if let Some(id) = source_id {
        let dir = reader_source::folder(&root_path(app, uid, paper_key)?, id)?;
        return lease.commit(|| files::read(&dir, path));
    }
    let root = root(app, uid, paper_key)?;
    if reconstruction::require_editable(&root, path).is_ok() {
        if let Some(file) = realtime::join_document(app, uid, paper_key, path)? {
            lease.check()?;
            return Ok(file);
        }
    }
    lease.commit(|| files::read(&root, path))
}
/// Why a file cannot be read for a proposal. `code` names a refusal publication would also make
/// (`linked_to_overleaf`, `protected_target`, `stale_revision` or `passage_marks`); other
/// failures have none.
#[derive(Debug)]
pub(crate) struct ProposalRefusal {
    pub code: Option<&'static str>,
    pub message: String,
}
impl From<String> for ProposalRefusal {
    fn from(message: String) -> Self {
        Self {
            code: None,
            message,
        }
    }
}
fn refused(code: &'static str) -> impl FnOnce(String) -> ProposalRefusal {
    move |message| ProposalRefusal {
        code: Some(code),
        message,
    }
}

fn check_proposal_target(root: &Path, path: &str) -> std::result::Result<(), ProposalRefusal> {
    reader_publication::unlinked(root).map_err(refused("linked_to_overleaf"))?;
    reader_publication::check_target(root, path).map_err(refused("protected_target"))
}

pub(crate) fn read_translation_file_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    path: &str,
) -> std::result::Result<Option<EditorFile>, ProposalRefusal> {
    let root = root_path(app, &lease.uid, paper_key)?;
    read_translation_file(&root, lease, path)
}

fn read_translation_file(
    root: &Path,
    lease: &Session,
    path: &str,
) -> std::result::Result<Option<EditorFile>, ProposalRefusal> {
    let _guard = lease.lock()?;
    check_proposal_target(root, path)?;
    Ok(lease.commit(|| files::read_if_present(root, path))?)
}

/// Reads `path` for a passage of a proposal. `proposed` answers the file's text with the
/// passage replaced, or `None` when the passage does not match once; a replaced text that
/// loses, repeats or adds a passage mark, or the line that loads the highlights, is refused
/// as an agent's write would be.
pub(crate) fn read_proposal_file_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    path: &str,
    expected_revision: &str,
    proposed: impl FnOnce(&str) -> Option<String>,
) -> std::result::Result<EditorFile, ProposalRefusal> {
    let root = root_path(app, &lease.uid, paper_key)?;
    read_proposal_file(&root, lease, path, expected_revision, proposed)
}
// Preparing an offer must not join an Overleaf document: joining can reconcile and send edits.
fn read_proposal_file(
    root: &Path,
    lease: &Session,
    path: &str,
    expected_revision: &str,
    proposed: impl FnOnce(&str) -> Option<String>,
) -> std::result::Result<EditorFile, ProposalRefusal> {
    let _guard = lease.lock()?;
    check_proposal_target(root, path)?;
    let file = lease.commit(|| files::read(root, path))?;
    if file.revision != expected_revision {
        return Err(refused("stale_revision")(
            "The file changed. Read it again before preparing the proposal.".into(),
        ));
    }
    if let Some(after) = proposed(&file.content) {
        // Each passage is applied alone to the file as read; the passages of one version
        // never overlap, so a mark each keeps is kept by all of them.
        if let Some(change) =
            reader_annotations::kept_marks(root, path, &file.content, &after, false)?
        {
            return Err(refused("passage_marks")(format!(
                "Not prepared: {} Then prepare this passage again; the version cannot be offered until it is prepared.",
                change.passage_message(path)
            )));
        }
    }
    Ok(file)
}
pub(crate) fn write_project_file(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    path: &str,
    content: &str,
    expected_revision: &str,
) -> Result<EditorFile> {
    let lease = session(uid)?;
    let _guard = lease.lock()?;
    write_file_locked(
        app,
        &lease,
        paper_key,
        path,
        content,
        expected_revision,
        "Edit source",
    )
}
/// The agent's writes keep every passage mark of the file; the reader's own edits in
/// Editor are not checked.
pub(crate) fn write_agent_file(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    source_id: Option<&str>,
    path: &str,
    content: &str,
    expected_revision: &str,
) -> Result<EditorFile> {
    if let Some(id) = source_id {
        let saved = reader_source::write(
            app,
            lease,
            paper_key,
            id,
            reader_source::Edit {
                file: path,
                content,
                expected: expected_revision,
                reason: "Agent edit",
            },
        )?;
        app.emit(
            "editor-project-changed",
            serde_json::json!({
                "uid": lease.uid, "paperKey": paper_key, "sourceId": id, "sourceWrite": true
            }),
        )
        .map_err(|e| e.to_string())?;
        return Ok(saved);
    }
    let _guard = lease.lock()?;
    let root = root(app, &lease.uid, paper_key)?;
    // A file that cannot be read, or the generated support file, is refused by the write.
    if path != reader_annotations::SUPPORT {
        // Live editing saves the draft rebased onto the live text: that text keeps the marks.
        if let Some((live, saved)) =
            realtime::draft_document(&lease.uid, paper_key, path, content, expected_revision)?
        {
            reader_annotations::require_kept_marks(&root, path, &live, &saved)?;
        } else if let Ok(before) = files::read(&root, path) {
            reader_annotations::require_kept_marks(&root, path, &before.content, content)?;
        }
    }
    write_file_locked(
        app,
        lease,
        paper_key,
        path,
        content,
        expected_revision,
        "Agent edit",
    )
}
fn write_file_locked(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    path: &str,
    content: &str,
    expected_revision: &str,
    reason: &str,
) -> Result<EditorFile> {
    lease.check()?;
    let uid = &lease.uid;
    let root = root(app, uid, paper_key)?;
    reconstruction::require_editable(&root, path)?;
    if path == reader_annotations::SUPPORT && reason != "Reader annotations" {
        return Err("This file is generated from saved Reader annotations. Edit notes in the Reader instead.".into());
    }
    if reason == "Agent edit" {
        lease.commit(|| history::capture(&root, "Before agent edit"))?;
    }
    lease.commit(|| {
        reader_change::begin(
            &root,
            if reason == "Reader annotations" {
                reader_change::Kind::Annotations
            } else {
                reader_change::Kind::Source
            },
        )
    })?;
    // Live editing may rebase an unchanged stale draft onto newer remote text.
    let before_revision = files::read(&root, path)?.revision;
    let saved =
        match realtime::write_document(app, uid, paper_key, path, content, expected_revision)? {
            Some(file) => file,
            None => lease.commit(|| files::write(&root, path, content, expected_revision))?,
        };
    if reason == "Agent edit" {
        lease.commit(|| history::capture(&root, reason))?;
    }
    library::record_activity(app, lease, paper_key);
    if reason == "Agent edit" && saved.revision != before_revision {
        let _ = app.emit(
            "editor-project-changed",
            serde_json::json!({"uid":uid,"paperKey":paper_key,"sourceWrite":true}),
        );
    } else {
        changed(app, uid, paper_key);
    }
    Ok(saved)
}
pub(crate) fn annotations_read(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
) -> Result<AnnotationDocument> {
    let _guard = lock()?;
    files::read_annotations(&root(app, uid, paper_key)?)
}
pub(crate) fn annotations_write(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    annotations: Vec<EditorAnnotation>,
    expected_revision: &str,
) -> Result<AnnotationDocument> {
    let lease = session(uid)?;
    let _guard = lock()?;
    let root = root(app, uid, paper_key)?;
    let saved = lease.commit(|| files::write_annotations(&root, annotations, expected_revision))?;
    library::record_activity(app, &lease, paper_key);
    changed(app, uid, paper_key);
    Ok(saved)
}
pub(crate) fn build_project(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    root_file: Option<&str>,
) -> Result<ProjectBuild> {
    build_project_with_session(app, &session(uid)?, paper_key, root_file)
}
pub(crate) fn build_project_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    root_file: Option<&str>,
) -> Result<ProjectBuild> {
    lease.check()?;
    let uid = &lease.uid;
    let _compile_guard = COMPILES.lock().map_err(|_| {
        "A prior build stopped unexpectedly. Restart PaperTok before compiling again."
    })?;
    let (root, document, staged, revision, source, annotations_revision, unplaced, carried, before) = {
        let _guard = lease.lock()?;
        lease.check()?;
        let root = root(app, uid, paper_key)?;
        let annotations =
            reader_annotations::reconcile(app, lease, paper_key, None, None, root_file)?;
        // Highlights without a place are left out of the PDF; damaged marks stop the build.
        let unplaced = reader_annotations::require_buildable(&annotations)?;
        let opened = lease.commit(|| snapshot(&root, paper_key))?;
        lease.commit(|| history::capture(&root, "Build source"))?;
        let document = root_file
            .map(str::to_string)
            .or(opened.root_file)
            .ok_or("Choose a LaTeX root document before building.")?;
        files::safe_file(&root, &document)?;
        let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
        source::copy_folder(&root, staged.path())?;
        let revision = reader::source_revision(staged.path(), &document)?;
        let carried = carried_passages(&root, &document)?;
        let before = reader::saved_selection(&root)?;
        (
            root,
            document,
            staged,
            revision,
            opened.source,
            annotations.revision,
            unplaced,
            carried,
            before,
        )
    };
    let input = reader_input(&root, staged.path(), carried);
    let conversion = match &input {
        ReaderInput::Snapshot(Ok(source)) => Some(source.path()),
        _ => None,
    };
    let (mut result, retry) = build_for_reader(&root, &staged, conversion, &document, &|| false)?;
    lease.check()?;
    let account = root.parent().ok_or("Missing account folder")?;
    let text = result
        .success
        .then(|| reader_text(account, input, &document, &revision, retry));
    let _guard = lease.lock()?;
    lease.commit(|| {
        if result.success {
            before.check_build_target(&root)?;
            let metadata = reader::persist(
                &root,
                &document,
                &revision,
                &source,
                Some(&annotations_revision),
                &result,
                text.expect("successful build text"),
            )?;
            record_saved_build(&mut result, metadata);
        }
        Ok(())
    })?;
    if result.success {
        library::record_activity(app, lease, paper_key);
    }
    Ok(ProjectBuild {
        build: result,
        unplaced_annotations: unplaced,
    })
}
/// The accepted passages a build of `document` keeps as its Reader text: the selected
/// build's, when it has them and only highlights or notes have changed the source since it
/// was built. After any other change the LaTeX wins, and the build converts it as before.
/// A publication's record must extend these when they exist.
fn carried_passages(root: &Path, document: &str) -> Result<Option<reader_passages::Passages>> {
    let Some(selected) = reader::selected(root)? else {
        return Ok(None);
    };
    if selected.root_file != document
        || !reader_change::only_annotations_since(root, &selected.source_revision)?
    {
        return Ok(None);
    }
    match reader::passages(root, &selected.build_id)? {
        Ok(passages) => Ok(passages),
        // A record that cannot be read is nothing to carry: the build converts the LaTeX,
        // which is My version, so the Reader shows nothing false.
        Err(_) => Ok(None),
    }
}
/// What a successful build saves as its Reader text.
enum ReaderInput {
    /// The selected build's accepted passages, kept as they are.
    Carried(reader_passages::Passages),
    /// A copy of the captured source for the converter.
    Snapshot(Result<source::Staging>),
}
/// A build that keeps passages is not converted. Otherwise the converter receives a copy of
/// the captured source in `staged`, taken before the compiler can write output into it.
fn reader_input(
    root: &Path,
    staged: &Path,
    carried: Option<reader_passages::Passages>,
) -> ReaderInput {
    match carried {
        Some(passages) => ReaderInput::Carried(passages),
        None => ReaderInput::Snapshot(reader_snapshot(root, staged)),
    }
}
fn reader_snapshot(root: &Path, staged: &Path) -> Result<source::Staging> {
    let snapshot = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    source::copy_folder(staged, snapshot.path())?;
    Ok(snapshot)
}

/// A separate input for the converter and its drawing cache. The project keeps its
/// original revision, including the exact notes that publication and Undo check.
struct NoteRetry {
    source: source::Staging,
    revision: String,
}

fn build_for_reader(
    root: &Path,
    compiler: &source::Staging,
    conversion: Option<&Path>,
    document: &str,
    stop: &dyn Fn() -> bool,
) -> Result<(Build, Option<NoteRetry>)> {
    let retry = reader_annotations::repaired_support(root, compiler.path());
    // A paper can define a character that a stock LaTeX installation would reject.
    let original = compile::build(compiler.path(), document, stop)?;
    if original.success {
        return Ok((original, None));
    }
    let Some(notes) = retry else {
        return Ok((original, None));
    };
    if stop() {
        return Err(compile::CANCELLED.into());
    }
    let prepare = || -> Result<_> {
        // The compiler can add PDFs beside EPS figures. Only the original snapshot
        // can supply the converter and its cache key.
        let source = reader_snapshot(root, conversion.unwrap_or_else(|| compiler.path()))?;
        history::atomic_write(
            &source.path().join(reader_annotations::SUPPORT),
            notes.as_bytes(),
        )?;
        if conversion.is_none() {
            return Ok((source, None));
        }
        let revision = reader::source_revision(source.path(), document)?;
        let copy = reader_snapshot(root, source.path())?;
        Ok((copy, Some(NoteRetry { source, revision })))
    };
    let Ok((copy, clean)) = prepare() else {
        // Keep the original TeX error if there is no room for a second build.
        return Ok((original, None));
    };
    if stop() {
        return Err(compile::CANCELLED.into());
    }
    match compile::build(copy.path(), document, stop) {
        Ok(build) => Ok((build, clean)),
        Err(error) if error == compile::CANCELLED || error == compile::LIMIT => Err(error),
        Err(_) => Ok((original, None)),
    }
}

/// The Reader text of a successful build of `document`, whose captured source has `revision`.
fn reader_text(
    account: &Path,
    input: ReaderInput,
    document: &str,
    revision: &str,
    retry: Option<NoteRetry>,
) -> reader::Text {
    let snapshot = match input {
        ReaderInput::Carried(passages) => return reader::Text::Passages(passages),
        ReaderInput::Snapshot(snapshot) => snapshot,
    };
    let (snapshot, revision) = match retry {
        Some(NoteRetry {
            source,
            ref revision,
        }) => (Ok(source), revision.as_str()),
        None => (snapshot, revision),
    };
    reader::Text::Converted(
        snapshot
            .map_err(reader_document::ConversionFailure::from)
            .and_then(|snapshot| {
                reader_conversions::convert(account, snapshot.path(), document, revision, &|| false)
            }),
    )
}
/// A successful build answers with the build it saved, and why that build has no Reader
/// text when it has none.
fn record_saved_build(result: &mut Build, metadata: ReaderBuild) {
    result.build_id = Some(metadata.build_id);
    result.built_at = Some(metadata.built_at);
    result.source_revision = Some(metadata.source_revision);
    result.reader_error = metadata.reader_error;
}
pub(crate) fn show_in_reader(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    source_id: Option<&str>,
    build_id: Option<&str>,
    expected_source_revision: Option<&str>,
    latest_only: bool,
) -> Result<ReaderBuild> {
    lease.check()?;
    let uid = &lease.uid;
    let _guard = lease.lock()?;
    let root = root(app, uid, paper_key)?;
    if let Some(id) = source_id {
        let preview = reader::editor_preview(&root, Some(id))?;
        if preview
            .as_ref()
            .is_none_or(|build| Some(build.build_id.as_str()) != build_id || build.stale)
        {
            return Err(
                "The LaTeX source of My version changed. Build the latest edits again.".into(),
            );
        }
    }
    if latest_only {
        reader::require_latest(&root, build_id)?;
    }
    let metadata =
        reader_publication::select_with_change(&root, lease, build_id, expected_source_revision)?;
    lease.commit(|| {
        app.emit(
            "editor-reader-opened",
            serde_json::json!({"uid":uid,"paperKey":paper_key,"buildId":metadata.build_id}),
        )
        .map_err(|e| e.to_string())?;
        reader_change::emit(app, lease, paper_key, &metadata, false);
        Ok(metadata)
    })
}
fn export_project(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    destination: &Path,
    source_id: Option<&str>,
) -> Result<Export> {
    let _guard = lease.lock()?;
    let root = root(app, &lease.uid, paper_key)?;
    let root = if let Some(id) = source_id {
        reader_source::folder(&root, id)?
    } else {
        root
    };
    files::validate_tree(&root)?;
    lease.commit(|| reconstruction::restore_material(&root))?;
    let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    let archive = staged.path().join("project.zip");
    project::export_project_zip(&root, &archive)?;
    save_export(&archive, destination, lease)
}

fn save_export(archive: &Path, destination: &Path, lease: &Session) -> Result<Export> {
    let filename = destination
        .file_name()
        .ok_or("Choose a filename for the source ZIP.")?
        .to_string_lossy()
        .into_owned();
    let parent = destination
        .parent()
        .ok_or("Choose a folder for the source ZIP.")?;
    let size = fs::metadata(archive)
        .map_err(|error| error.to_string())?
        .len();
    if size > PROJECT_LIMIT {
        return Err("The source ZIP exceeds 128 MB.".into());
    }
    lease.commit(|| {
        match fs::symlink_metadata(destination) {
            Ok(metadata) if !metadata.file_type().is_file() => {
                return Err(
                    "Choose a regular file for the source ZIP, not a folder or symbolic link."
                        .into(),
                )
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(error.to_string())
            }
            _ => {}
        }
        // Stage beside the chosen file so the final rename is atomic, including on another volume.
        let staged = source::Staging::new(parent)?;
        let temporary = staged.path().join("project.zip");
        fs::copy(archive, &temporary).map_err(|error| error.to_string())?;
        // Windows flushes only a file opened to write.
        fs::OpenOptions::new()
            .write(true)
            .open(&temporary)
            .and_then(|file| file.sync_all())
            .map_err(|error| error.to_string())?;
        fs::rename(&temporary, destination).map_err(|error| error.to_string())?;
        Ok(Export {
            filename,
            bytes: size,
        })
    })
}

/// Finds out in the background whether the paper's current source converts to Reader
/// text. Never blocks or fails the caller; the verdict is only remembered.
pub(crate) fn spawn_preflight(app: &AppHandle, lease: &Session, paper_key: &str) {
    let lease = Session {
        uid: lease.uid.clone(),
        generation: lease.generation,
    };
    reader_preflight::spawn(app.clone(), lease, paper_key.into());
}

/// The remembered conversion verdict for the paper's current source, if one was found:
/// the reason it cannot convert, or `None` when it converts.
pub(crate) fn preflight_known(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
) -> Option<Option<&'static str>> {
    reader_preflight::current(app, lease, paper_key)
        .ok()
        .flatten()
        .map(|preflight| preflight.reason)
}

pub(crate) fn reader_annotations_state_with_session(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
) -> Result<reader_annotations::ReaderAnnotations> {
    let _guard = lease.lock()?;
    reader_annotations::reconcile(app, lease, paper_key, None, None, None)
}

#[cfg(test)]
mod session_tests {
    use super::*;
    use std::{
        sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc, Arc,
        },
        thread,
    };
    pub(super) static ACCOUNTS: Mutex<()> = Mutex::new(());

    /// A project folder, in an account folder that a test shares with no other: the account
    /// keeps the conversions of its projects.
    pub(super) struct Project {
        folder: source::Staging,
        _account: Option<source::Staging>,
    }
    impl Project {
        pub(super) fn new() -> Self {
            let account = source::Staging::new(&std::env::temp_dir()).unwrap();
            Self {
                folder: source::Staging::new(account.path()).unwrap(),
                _account: Some(account),
            }
        }
        /// The project in `account`, which stays when the project goes.
        pub(super) fn within(account: &Path) -> Self {
            Self {
                folder: source::Staging::new(account).unwrap(),
                _account: None,
            }
        }
        pub(super) fn path(&self) -> &Path {
            self.folder.path()
        }
    }

    #[test]
    fn a_saved_build_without_reader_text_answers_why() {
        let saved = |reader_error: Option<&str>| {
            let mut result = Build {
                success: true,
                pdf_base64: None,
                log: String::new(),
                build_id: None,
                built_at: None,
                source_revision: None,
                reader_error: None,
            };
            record_saved_build(
                &mut result,
                ReaderBuild {
                    build_id: "a".repeat(64),
                    built_at: "2026-12-04T12:00:00Z".into(),
                    source_revision: "b".repeat(64),
                    annotations_revision: None,
                    current_source_revision: "b".repeat(64),
                    stale: false,
                    root_file: "main.tex".into(),
                    source: "import".into(),
                    text_available: reader_error.is_none(),
                    has_pdf: true,
                    pdf_only: false,
                    reader_error: reader_error.map(String::from),
                    publication: None,
                },
            );
            result
        };
        let without_text = saved(Some(reader_document::LIMIT));
        assert_eq!(without_text.build_id, Some("a".repeat(64)));
        assert_eq!(
            without_text.built_at.as_deref(),
            Some("2026-12-04T12:00:00Z")
        );
        assert_eq!(without_text.source_revision, Some("b".repeat(64)));
        assert_eq!(
            without_text.reader_error.as_deref(),
            Some(reader_document::LIMIT)
        );
        assert!(saved(None).reader_error.is_none());
    }

    #[test]
    fn a_project_build_answers_how_many_highlights_it_left_out() {
        let answer = serde_json::to_value(ProjectBuild {
            build: Build {
                success: true,
                pdf_base64: None,
                log: "Output written on main.pdf.".into(),
                build_id: Some("a".repeat(64)),
                built_at: None,
                source_revision: None,
                reader_error: None,
            },
            unplaced_annotations: 3,
        })
        .unwrap();
        assert_eq!(answer["unplacedAnnotations"], 3);
        assert_eq!(answer["success"], true);
        assert_eq!(answer["buildId"], "a".repeat(64));
        assert!(answer.get("build").is_none());
    }

    #[test]
    fn proposal_source_reads_leave_project_bytes_and_metadata_unchanged() {
        use std::collections::BTreeMap;
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;
        let _account = ACCOUNTS.lock().unwrap();
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = fixture.path().join("project");
        fs::create_dir(&root).unwrap();
        let source = "Original \\cite{paper}.\n";
        fs::write(root.join("main.tex"), source).unwrap();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(
            root.join(".research/overleaf.json"),
            "{\"projectId\":\"remote\"}",
        )
        .unwrap();
        fs::write(
            root.join(".research/papertok-reader-annotations.json"),
            "{\"annotations\":[]}",
        )
        .unwrap();
        #[cfg(unix)]
        fs::set_permissions(&root, fs::Permissions::from_mode(0o750)).unwrap();
        let tree = || -> BTreeMap<_, _> {
            walkdir::WalkDir::new(fixture.path())
                .into_iter()
                .map(|entry| {
                    let entry = entry.unwrap();
                    let metadata = entry.metadata().unwrap();
                    (
                        entry.path().to_path_buf(),
                        (
                            metadata.permissions(),
                            metadata.modified().unwrap(),
                            entry
                                .file_type()
                                .is_file()
                                .then(|| fs::read(entry.path()).unwrap()),
                        ),
                    )
                })
                .collect()
        };
        set_account(Some("proposal-read-test".into())).unwrap();
        let lease = session("proposal-read-test").unwrap();
        let revision = digest(source.as_bytes());
        let linked = tree();
        assert_eq!(
            read_translation_file(&root, &lease, "main.tex")
                .err()
                .unwrap()
                .code,
            Some("linked_to_overleaf")
        );
        // Publication refuses a project linked to Overleaf, so preparing it is refused as well.
        assert_eq!(
            read_proposal_file(&root, &lease, "main.tex", &revision, |_| None)
                .err()
                .unwrap()
                .code,
            Some("linked_to_overleaf")
        );
        assert_eq!(tree(), linked);
        fs::remove_file(root.join(".research/overleaf.json")).unwrap();
        let before = tree();
        assert_eq!(
            read_translation_file(&root, &lease, reader_annotations::SUPPORT)
                .err()
                .unwrap()
                .code,
            Some("protected_target")
        );
        let file = read_proposal_file(&root, &lease, "main.tex", &revision, |_| None).unwrap();
        assert_eq!(file.content, source);
        assert_eq!(file.revision, digest(source.as_bytes()));
        assert_eq!(tree(), before);
        assert!(
            read_proposal_file(&root, &lease, "main.tex", &"0".repeat(64), |_| None)
                .err()
                .unwrap()
                .message
                .contains("file changed")
        );
        assert_eq!(
            tree(),
            before,
            "a stale preparation must leave the entire project untouched"
        );
        assert!(read_proposal_file(
            &fixture.path().join("missing"),
            &lease,
            "main.tex",
            &revision,
            |_| None
        )
        .is_err());
        assert_eq!(
            tree(),
            before,
            "a missing project must not create directories"
        );
        set_account(None).unwrap();
        set_account(Some("proposal-read-test".into())).unwrap();
        assert!(
            read_proposal_file(&root, &lease, "main.tex", &revision, |_| None)
                .err()
                .unwrap()
                .message
                .contains("account changed")
        );
        assert_eq!(tree(), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_proposal_read_refuses_what_publication_would_refuse() {
        let _account = ACCOUNTS.lock().unwrap();
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = fixture.path();
        fs::write(root.join("main.tex"), "Original source").unwrap();
        fs::write(root.join(reader_annotations::SUPPORT), "% generated").unwrap();
        fs::write(root.join("source-material.md"), "Supplied text.").unwrap();
        set_account(Some("proposal-refusal-test".into())).unwrap();
        let lease = session("proposal-refusal-test").unwrap();
        let code = |path: &str, content: &[u8]| {
            read_proposal_file(root, &lease, path, &digest(content), |_| None)
                .err()
                .and_then(|refusal| refusal.code)
        };
        assert_eq!(code("main.tex", b"Original source"), None);
        assert_eq!(code("main.tex", b"An older source"), Some("stale_revision"));
        assert_eq!(
            code(reader_annotations::SUPPORT, b"% generated"),
            Some("protected_target")
        );
        assert_eq!(code("source-material.md", b"Supplied text."), None);
        fs::create_dir_all(root.join(".research/papertok-reconstruction")).unwrap();
        assert_eq!(
            code("source-material.md", b"Supplied text."),
            Some("protected_target")
        );
        set_account(None).unwrap();
    }

    #[test]
    fn a_proposal_passage_that_changes_a_passage_mark_is_refused_when_prepared() {
        use reader_annotations::MarkChange;
        let _account = ACCOUNTS.lock().unwrap();
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = fixture.path();
        fs::write(
            root.join("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nA precise scientific observation.\n\nOther words here.\n\\end{document}\n",
        )
        .unwrap();
        project::open(root).unwrap();
        let row = serde_json::json!({
            "id": "placed", "quote": "precise scientific observation", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0,
        });
        assert_eq!(
            reader_annotations::sync_for_tests(root, serde_json::json!([row])),
            [("placed".to_string(), "applied".to_string())]
        );
        let file = files::read(root, "main.tex").unwrap();
        let wrapper = annotation_tex::analyze(&file.content, true)
            .unwrap()
            .wrappers
            .remove(0);
        let token = wrapper.token.clone();
        let mark = file.content[wrapper.start..wrapper.end].to_string();
        let body = file.content[wrapper.body_start..wrapper.body_end].to_string();
        let tree = || {
            walkdir::WalkDir::new(root)
                .sort_by_file_name()
                .into_iter()
                .map(|entry| {
                    let entry = entry.unwrap();
                    let bytes = entry
                        .file_type()
                        .is_file()
                        .then(|| fs::read(entry.path()).unwrap());
                    (entry.path().to_path_buf(), bytes)
                })
                .collect::<Vec<_>>()
        };
        let before = tree();
        set_account(Some("proposal-marks-test".into())).unwrap();
        let lease = session("proposal-marks-test").unwrap();
        let prepare = |old: &str, new: &str| {
            read_proposal_file(root, &lease, "main.tex", &file.revision, |content| {
                (content.matches(old).count() == 1).then(|| content.replacen(old, new, 1))
            })
        };
        let refused = |old: &str, new: &str, change: MarkChange| {
            let refusal = prepare(old, new).err().unwrap();
            assert_eq!(refusal.code, Some("passage_marks"), "{refusal:?}");
            assert!(
                refusal
                    .message
                    .contains(&change.passage_message("main.tex")),
                "{refusal:?}"
            );
        };
        // Translated without its mark.
        refused(
            &mark,
            "una observación científica precisa",
            MarkChange::Removed(token.clone()),
        );
        // The mark copied into another paragraph.
        refused(
            "Other words here.",
            &format!("Other words here. {mark}"),
            MarkChange::Repeated(token.clone()),
        );
        // The token altered.
        refused(
            &mark,
            &mark.replace(&token, &"b".repeat(64)),
            MarkChange::Removed(token.clone()),
        );
        // The line that loads the highlights replaced.
        refused(
            "\\input{papertok-reader-annotations.tex}",
            "\\usepackage[spanish]{babel}",
            MarkChange::SupportInput,
        );
        // Translated inside its mark.
        let translated = prepare(
            &mark,
            &mark.replace(&body, "una observación científica precisa"),
        )
        .unwrap();
        assert_eq!(translated.content, file.content);
        assert_eq!(tree(), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_proposal_read_waiting_for_the_editor_lock_cannot_cross_account_epochs() {
        let _account = ACCOUNTS.lock().unwrap();
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(fixture.path().join("main.tex"), "Original source").unwrap();
        let uid = "proposal-queued-test";
        set_account(Some(uid.into())).unwrap();
        let lease = session(uid).unwrap();
        let blocked = lock().unwrap();
        let root = fixture.path().to_owned();
        let (started, waiting) = mpsc::sync_channel(0);
        let pending = thread::spawn(move || {
            started.send(()).unwrap();
            read_proposal_file(
                &root,
                &lease,
                "main.tex",
                &digest(b"Original source"),
                |_| None,
            )
        });
        waiting.recv().unwrap();
        set_account(None).unwrap();
        set_account(Some(uid.into())).unwrap();
        drop(blocked);
        assert!(pending
            .join()
            .unwrap()
            .err()
            .unwrap()
            .message
            .contains("account changed"));
        assert_eq!(
            fs::read_to_string(fixture.path().join("main.tex")).unwrap(),
            "Original source"
        );
        set_account(None).unwrap();
    }

    #[test]
    fn source_state_reads_the_build_revision_without_creating_or_rewriting_files() {
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        let absent = fixture.path().join("absent");
        assert!(source_state(&absent).unwrap().is_none());
        assert!(!absent.exists());
        let project_root = fixture.path().join("project");
        fs::create_dir(&project_root).unwrap();
        fs::write(
            project_root.join("main.tex"),
            "\\documentclass{article}\\begin{document}Original.\\end{document}",
        )
        .unwrap();
        fs::write(
            project_root.join("alternate.tex"),
            "\\documentclass{article}\\begin{document}Other.\\end{document}",
        )
        .unwrap();
        project::open(&project_root).unwrap();
        project::choose_root_document(&project_root, "alternate.tex").unwrap();
        let tree = || {
            walkdir::WalkDir::new(&project_root)
                .sort_by_file_name()
                .into_iter()
                .map(|entry| {
                    let entry = entry.unwrap();
                    (
                        entry
                            .path()
                            .strip_prefix(&project_root)
                            .unwrap()
                            .to_path_buf(),
                        if entry.file_type().is_file() {
                            Some(fs::read(entry.path()).unwrap())
                        } else {
                            None
                        },
                    )
                })
                .collect::<Vec<_>>()
        };
        let before = tree();
        let state = source_state(&project_root).unwrap().unwrap();
        assert_eq!(state.root_file, "alternate.tex");
        assert_eq!(tree(), before);
        let snapshot = source::Staging::new(fixture.path()).unwrap();
        source::copy_folder(&project_root, snapshot.path()).unwrap();
        assert_eq!(
            state.revision,
            reader::source_revision(snapshot.path(), "alternate.tex").unwrap()
        );
        fs::write(project_root.join("main.tex"), "Changed included source.").unwrap();
        assert_ne!(
            source_state(&project_root).unwrap().unwrap().revision,
            state.revision
        );
    }

    #[test]
    fn queued_turn_operations_cannot_reacquire_a_reactivated_accounts_lease() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-queued-turn-account";
        let path = std::env::temp_dir().join(format!(
            "papertok-editor-lease-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::write(&path, "original source").unwrap();
        set_account(Some(uid.into())).unwrap();

        for read_before_wait in [false, true] {
            let original = session(uid).unwrap();
            if read_before_wait {
                let _guard = original.lock().unwrap();
                assert_eq!(fs::read_to_string(&path).unwrap(), "original source");
            }
            let blocked = lock().unwrap();
            let target = path.clone();
            let (started, waiting) = mpsc::sync_channel(0);
            let pending = thread::spawn(move || -> Result<()> {
                original.check()?;
                started.send(()).unwrap();
                let _guard = original.lock()?;
                fs::write(target, "old agent translation").map_err(|error| error.to_string())
            });
            waiting.recv().unwrap();
            set_account(None).unwrap();
            set_account(Some(uid.into())).unwrap();
            assert!(session(uid).unwrap().check().is_ok());
            drop(blocked);
            let error = pending.join().unwrap().unwrap_err();
            assert!(error.contains("account changed"));
            assert_eq!(fs::read_to_string(&path).unwrap(), "original source");
        }

        let fresh = session(uid).unwrap();
        let guard = fresh.lock().unwrap();
        fresh
            .commit(|| fs::write(&path, "new session edit").map_err(|error| error.to_string()))
            .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new session edit");
        drop(guard);
        set_account(None).unwrap();
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn export_writes_the_complete_archive_and_preserves_destinations_on_failure_or_revocation() {
        use crate::platform::symlink;
        use std::io::Read;
        let _account = ACCOUNTS.lock().unwrap();
        let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
        let source = fixture.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("main.tex"), "Scientific source").unwrap();
        fs::write(source.join("figure.png"), [0, 1, 255, 7]).unwrap();
        fs::create_dir(source.join(".research")).unwrap();
        fs::write(source.join(".research/private.json"), "private metadata").unwrap();
        let archive = fixture.path().join("archive.zip");
        project::export_project_zip(&source, &archive).unwrap();
        let target = fixture.path().join("chosen.zip");
        fs::write(&target, "previous export").unwrap();
        let uid = "editor-export-account";
        set_account(Some(uid.into())).unwrap();
        let original = session(uid).unwrap();
        let saved = save_export(&archive, &target, &original).unwrap();
        assert_eq!(saved.filename, "chosen.zip");
        assert_eq!(saved.bytes, fs::metadata(&target).unwrap().len());
        assert_eq!(fs::read(&target).unwrap(), fs::read(&archive).unwrap());
        let mut zip = zip::ZipArchive::new(fs::File::open(&target).unwrap()).unwrap();
        let mut image = Vec::new();
        zip.by_name("figure.png")
            .unwrap()
            .read_to_end(&mut image)
            .unwrap();
        assert_eq!(image, [0, 1, 255, 7]);
        assert!(zip.by_name(".research/private.json").is_err());
        drop(zip);

        fs::write(&target, "keep this export").unwrap();
        assert!(save_export(&fixture.path().join("missing.zip"), &target, &original).is_err());
        let link = fixture.path().join("shortcut.zip");
        symlink(&target, &link).unwrap();
        assert!(save_export(&archive, &link, &original)
            .err()
            .unwrap()
            .contains("symbolic link"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep this export");

        // The native dialog can remain open while the same account signs out and back in.
        set_account(None).unwrap();
        set_account(Some(uid.into())).unwrap();
        assert!(save_export(&archive, &target, &original)
            .err()
            .unwrap()
            .contains("account changed"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep this export");
        assert!(!fixture.path().read_dir().unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".import-")));
        save_export(&archive, &target, &session(uid).unwrap()).unwrap();
        assert_eq!(fs::read(&target).unwrap(), fs::read(&archive).unwrap());
        set_account(None).unwrap();
    }

    /// An open of `paper_key` in `account` whose download waits until the test releases it.
    struct HeldDownload {
        started: mpsc::Receiver<()>,
        release: mpsc::SyncSender<()>,
        open: thread::JoinHandle<Result<Option<EditorProject>>>,
        /// How many times the open announced a created project.
        created: Arc<AtomicUsize>,
    }
    fn hold_download(uid: &str, account: &Path, paper_key: &str) -> HeldDownload {
        let (started_tx, started) = mpsc::sync_channel(1);
        let (release, release_rx) = mpsc::sync_channel::<()>(1);
        let (uid, destination, key) = (
            uid.to_string(),
            account.join(paper_key),
            paper_key.to_string(),
        );
        let created = Arc::new(AtomicUsize::new(0));
        let announced = created.clone();
        let open = thread::spawn(move || {
            let lease = session(&uid)?;
            open_or_download(
                &lease,
                &key,
                || Ok(destination),
                Some(|staged: &Path| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    fs::write(
                        staged.join("main.tex"),
                        "\\documentclass{article}\n\\begin{document}\nDownloaded.\n\\end{document}\n",
                    )
                    .unwrap();
                    Ok(true)
                }),
                |root, _| lease.commit(|| snapshot(root, &key)),
                || {
                    announced.fetch_add(1, Ordering::SeqCst);
                },
            )
        });
        HeldDownload {
            started,
            release,
            open,
            created,
        }
    }
    fn leftover_staging(account: &Path) -> bool {
        fs::read_dir(account).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".import-")
        })
    }

    #[test]
    fn an_operation_on_another_paper_does_not_wait_for_a_source_download() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-other-paper";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let other = account.path().join("other");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("main.tex"), "Other source").unwrap();
        let held = hold_download(uid, account.path(), "downloading");
        held.started.recv().unwrap();

        let (done, finished) = mpsc::channel();
        let reader = thread::spawn(move || {
            let lease = session(uid).unwrap();
            let read =
                read_proposal_file(&other, &lease, "main.tex", &digest(b"Other source"), |_| {
                    None
                })
                .map(|file| file.content)
                .map_err(|refusal| refusal.message);
            done.send(read).unwrap();
        });
        let read = finished.recv_timeout(Duration::from_secs(10));
        held.release.send(()).unwrap();
        assert_eq!(read.unwrap().unwrap(), "Other source");
        reader.join().unwrap();
        let project = held.open.join().unwrap().unwrap().unwrap();
        assert_eq!(project.source, "arxiv");
        assert_eq!(project.root_file.as_deref(), Some("main.tex"));
        assert!(!leftover_staging(account.path()));
        set_account(None).unwrap();
    }

    #[test]
    fn a_second_open_of_the_same_paper_waits_for_the_first_download() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-same-paper";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let held = hold_download(uid, account.path(), "paper");
        held.started.recv().unwrap();

        static SECOND_DOWNLOADS: AtomicUsize = AtomicUsize::new(0);
        let destination = account.path().join("paper");
        let (done, finished) = mpsc::channel();
        let second = thread::spawn(move || {
            let lease = session(uid).unwrap();
            let opened = open_or_download(
                &lease,
                "paper",
                || Ok(destination),
                Some(|_: &Path| {
                    SECOND_DOWNLOADS.fetch_add(1, Ordering::SeqCst);
                    Ok(false)
                }),
                |root, downloaded| {
                    assert!(!downloaded);
                    lease.commit(|| snapshot(root, "paper"))
                },
                || panic!("the second open created no project"),
            );
            done.send(()).unwrap();
            opened
        });
        assert!(
            finished.recv_timeout(Duration::from_millis(300)).is_err(),
            "the second open finished while the first download was running"
        );
        held.release.send(()).unwrap();
        let first = held.open.join().unwrap().unwrap().unwrap();
        let second = second.join().unwrap().unwrap().unwrap();
        assert_eq!(first.source, "arxiv");
        assert_eq!(second.source, "arxiv");
        assert_eq!(SECOND_DOWNLOADS.load(Ordering::SeqCst), 0);
        assert_eq!(held.created.load(Ordering::SeqCst), 1);
        set_account(None).unwrap();
    }

    #[test]
    fn a_download_that_outlives_its_account_session_installs_nothing() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-account-change";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let held = hold_download(uid, account.path(), "paper");
        held.started.recv().unwrap();
        set_account(None).unwrap();
        set_account(Some(uid.into())).unwrap();
        held.release.send(()).unwrap();
        let error = held.open.join().unwrap().err().unwrap();
        assert!(error.contains("account changed"));
        assert!(!account.path().join("paper").exists());
        assert!(!leftover_staging(account.path()));
        assert_eq!(held.created.load(Ordering::SeqCst), 0);
        set_account(None).unwrap();
    }

    #[test]
    fn a_project_created_during_the_download_is_opened_and_the_download_discarded() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-created-meanwhile";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let held = hold_download(uid, account.path(), "paper");
        held.started.recv().unwrap();
        let imported = account.path().join("paper");
        fs::create_dir(&imported).unwrap();
        fs::write(
            imported.join("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nImported.\n\\end{document}\n",
        )
        .unwrap();
        project::open(&imported).unwrap();
        fs::write(imported.join(".research/papertok-source"), "import").unwrap();
        held.release.send(()).unwrap();
        let project = held.open.join().unwrap().unwrap().unwrap();
        assert_eq!(project.source, "import");
        assert!(fs::read_to_string(imported.join("main.tex"))
            .unwrap()
            .contains("Imported."));
        assert!(!leftover_staging(account.path()));
        // The path that created the project announces it.
        assert_eq!(held.created.load(Ordering::SeqCst), 0);
        set_account(None).unwrap();
    }

    #[test]
    fn a_downloaded_project_is_announced_once_and_a_reopen_is_not() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-announced";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let held = hold_download(uid, account.path(), "paper");
        held.started.recv().unwrap();
        assert_eq!(held.created.load(Ordering::SeqCst), 0);
        held.release.send(()).unwrap();
        let first = held.open.join().unwrap().unwrap().unwrap();
        assert_eq!(first.source, "arxiv");
        assert_eq!(held.created.load(Ordering::SeqCst), 1);

        let lease = session(uid).unwrap();
        let reopened = AtomicUsize::new(0);
        let project = open_or_download(
            &lease,
            "paper",
            || Ok(account.path().join("paper")),
            Some(|_: &Path| -> Result<bool> { panic!("an existing project is not downloaded") }),
            |root, downloaded| {
                assert!(!downloaded);
                lease.commit(|| snapshot(root, "paper"))
            },
            || {
                reopened.fetch_add(1, Ordering::SeqCst);
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(project.source, "arxiv");
        assert_eq!(reopened.load(Ordering::SeqCst), 0);
        set_account(None).unwrap();
    }

    #[test]
    fn deleting_the_previous_account_keeps_the_current_session_active() {
        let _account = ACCOUNTS.lock().unwrap();
        set_account(Some("previous".into())).unwrap();
        set_account(Some("current".into())).unwrap();
        let lease = session("current").unwrap();
        deactivate("previous");
        lease.check().unwrap();
        deactivate("current");
        assert!(lease.check().is_err());
    }

    #[test]
    fn deleting_an_account_removes_its_projects_and_the_folders_shown_in_finder() {
        let data = source::Staging::new(&std::env::temp_dir()).unwrap();
        let folders = |uid: &str| {
            [
                data.path().join("editor").join(digest(uid.as_bytes())),
                paper_folder::library(data.path(), uid),
            ]
        };
        for folder in folders("leaving").iter().chain(&folders("staying")) {
            fs::create_dir_all(folder.join("paper")).unwrap();
        }
        delete_files(data.path(), "leaving").unwrap();
        delete_files(data.path(), "never-here").unwrap();
        assert!(folders("leaving").iter().all(|folder| !folder.exists()));
        assert!(folders("staying").iter().all(|folder| folder.exists()));
    }

    #[test]
    fn deleting_an_account_waits_for_its_running_download() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-download-deleted-account";
        set_account(Some(uid.into())).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        // Another account's open never holds up this account's deletion.
        let other = Opening::claim("editor-download-other-account", "paper").unwrap();
        let held = hold_download(uid, account.path(), "paper");
        held.started.recv().unwrap();
        deactivate(uid);

        let (done, settled) = mpsc::channel();
        let folder = account.path().to_owned();
        let waiting = thread::spawn(move || {
            Opening::settle(uid).unwrap();
            done.send(leftover_staging(&folder)).unwrap();
        });
        assert!(
            settled.recv_timeout(Duration::from_millis(500)).is_err(),
            "deletion went ahead while the download was writing into the account folder"
        );
        held.release.send(()).unwrap();
        let leftover = settled.recv_timeout(Duration::from_secs(10));
        drop(other);
        assert!(!leftover.unwrap(), "the download's staging folder remained");
        waiting.join().unwrap();
        assert!(held
            .open
            .join()
            .unwrap()
            .err()
            .unwrap()
            .contains("account changed"));
        assert!(!account.path().join("paper").exists());
    }

    #[test]
    fn finish_import_preserves_existing_reader_native_builds() {
        let _account = ACCOUNTS.lock().unwrap();
        let uid = "editor-import-preserves-native";
        set_account(Some(uid.into())).unwrap();
        let lease = session(uid).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let destination = account.path().join("paper");
        files::private_dir(&destination).unwrap();
        files::private_dir(&destination.join(".research")).unwrap();

        let rev = "2".repeat(64);
        let native_doc = serde_json::json!({
            "abstract": [],
            "body": [{"t": "p", "children": [{"t": "text", "text": "Saved before LaTeX import."}]}],
            "references": [],
            "notes": [],
            "conversionErrors": 0
        });
        let saved = reader::persist_native(&destination, &rev, native_doc.clone()).unwrap();
        reader::select(&destination, Some(&saved.build_id)).unwrap();
        assert!(!has_source_project(&destination));

        // Importing LaTeX source later succeeds and preserves the Reader-native build & selection.
        let staged = source::Staging::new(account.path()).unwrap();
        fs::write(
            staged.path().join("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n",
        )
        .unwrap();
        finish_import(staged.path(), &destination, "arxiv", &lease).unwrap();
        assert!(has_source_project(&destination));
        let selected = reader::selected(&destination).unwrap().unwrap();
        assert_eq!(selected.build_id, saved.build_id);
        assert_eq!(selected.source, "reader");
        let doc =
            serde_json::to_value(reader::document(&destination, None).unwrap().unwrap()).unwrap();
        assert_eq!(doc["native"], native_doc);
        set_account(None).unwrap();
    }
}
