//! Accepted agent versions are prepared off the live project. Source, history and the
//! selected Reader document become visible together only after every check succeeds.
use super::*;
use std::{collections::BTreeSet, io::Write};

const RECEIPT: &str = ".research/papertok-reader-publication.json";
const CONFLICT: &str = "The paper changed after this version was prepared. Ask your agent to prepare it again from the current source; nothing was replaced.";

/// Request ids the reader cancelled. Only the publication of that request reads its id.
static CANCELLED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Asks the running publication of `request_id` to stop. It stops while it builds or
/// converts; once it is saving, it completes.
pub(super) fn cancel(request_id: &str) -> Result<()> {
    valid_request(request_id)?;
    CANCELLED
        .lock()
        .map_err(|_| "The Reader publication state is unavailable.")?
        .insert(request_id.into());
    Ok(())
}

/// One publication's view of the cancel registry. It forgets a cancel that arrived
/// before it started, which belonged to an earlier attempt of the same request, and
/// removes its id when it ends.
struct Watch<'a>(&'a str);

impl<'a> Watch<'a> {
    fn new(request_id: &'a str) -> Self {
        if let Ok(mut cancelled) = CANCELLED.lock() {
            cancelled.remove(request_id);
        }
        Self(request_id)
    }

    fn cancelled(&self) -> bool {
        CANCELLED
            .lock()
            .is_ok_and(|cancelled| cancelled.contains(self.0))
    }
}

/// Runs a job of the reader's that `cancel` can stop by `request_id`, the same id as often as
/// it is asked for again.
pub(super) fn watched<T>(
    request_id: &str,
    job: impl FnOnce(&dyn Fn() -> bool) -> Result<T>,
) -> Result<T> {
    valid_request(request_id)?;
    let watch = Watch::new(request_id);
    job(&|| watch.cancelled())
}

fn valid_request(request_id: &str) -> Result<()> {
    if request_id.is_empty() || request_id.len() > 256 || request_id.contains('\0') {
        return Err("This Reader version has no valid request identifier.".into());
    }
    Ok(())
}

impl Drop for Watch<'_> {
    fn drop(&mut self) {
        if let Ok(mut cancelled) = CANCELLED.lock() {
            cancelled.remove(self.0);
        }
    }
}

/// Why a version could not be published, with a stable code the app can act on and,
/// when TeX produced one, the error line that explains it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicationError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl From<String> for PublicationError {
    fn from(message: String) -> Self {
        Self::new("other", message, None)
    }
}

impl PublicationError {
    fn new(code: &'static str, message: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: detail.map(|detail| detail.chars().take(2000).collect()),
        }
    }

    fn conflict() -> Self {
        Self::new("conflict", CONFLICT, None)
    }

    /// A repeat of a request that was published before the paper changed again.
    fn already_added() -> Self {
        Self::new(
            "already_added",
            "This version was already added to My version. The paper has changed since; nothing was replaced again.",
            None,
        )
    }

    /// A PDF build that finished without a PDF.
    fn build_failed(log: &str) -> Self {
        let detail = compile::tex_error(log);
        if detail.as_deref().is_some_and(|detail| {
            detail.contains("Unicode character") && detail.contains("not set up for use with LaTeX")
        }) {
            return Self::new(
                "script_unsupported",
                "This paper's LaTeX setup cannot typeset the characters in this change. My version is unchanged.",
                detail,
            );
        }
        Self::change_failed(detail)
    }

    /// A step the paper passes without the change and fails with it; `detail` is what TeX
    /// or the source analysis said.
    fn change_failed(detail: Option<String>) -> Self {
        Self::new(
            "build_failed",
            "The paper did not compile with this change. My version is unchanged.",
            detail,
        )
    }

    /// A failed build of a change to a paper that does not build without it either.
    fn paper_does_not_build(detail: Option<String>) -> Self {
        Self::new(
            "paper_does_not_build",
            concat!(
                "This paper's LaTeX source does not compile on ",
                this_computer!(),
                ". My version is unchanged."
            ),
            detail,
        )
    }

    /// A refused source analysis of a change to a paper the analysis refuses without it too.
    fn source_unsupported(detail: Option<String>) -> Self {
        Self::new(
            "source_unsupported",
            "This paper's LaTeX source uses commands PaperTok cannot edit safely. My version is unchanged.",
            detail,
        )
    }

    /// A publication the reader stopped before it started saving.
    fn cancelled() -> Self {
        Self::new(
            "cancelled",
            "Adding this version was cancelled. My version is unchanged.",
            None,
        )
    }

    /// A PDF build that could not run to completion.
    fn compiler(message: String) -> Self {
        if message == compile::CANCELLED {
            return Self::cancelled();
        }
        let code = if message == compile::LIMIT {
            "limit"
        } else {
            "other"
        };
        Self::new(code, message, None)
    }

    /// A conversion that could not run to completion; a version without readable text is
    /// published as its PDF.
    fn conversion(failure: reader_document::ConversionFailure) -> Self {
        if failure.message == compile::CANCELLED {
            return Self::cancelled();
        }
        let code = if failure.message == reader_document::LIMIT {
            "limit"
        } else {
            "other"
        };
        Self::new(code, failure.message, None)
    }
}

/// A step of a publication that the edited copy of the source can fail.
enum Step {
    /// The annotation source analysis, which refuses commands PaperTok cannot edit safely.
    Analysis,
    /// The PDF build.
    Build,
}

type Publication<T> = std::result::Result<T, PublicationError>;

#[path = "reader-staged-publication.rs"]
mod staged;
pub(super) use staged::publish_staged;
pub(crate) use staged::StagedRequest;

/// A publication either replayed an acknowledged request or saved a new version.
struct Published {
    metadata: ReaderBuild,
    replayed: bool,
    /// The reader's highlights the version leaves out because they have no place in it.
    unplaced_annotations: usize,
}

/// The answer to adding a version to the Reader: the saved build, and how many of the
/// reader's highlights it leaves out because they have no place in its source.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderPublication {
    #[serde(flatten)]
    pub build: ReaderBuild,
    pub unplaced_annotations: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    request_id: String,
    plan_hash: String,
    build_id: String,
}

struct Prepared {
    source: source::Staging,
    before: SourceState,
    revision: String,
    annotations_revision: Option<String>,
    /// Files whose contents the version takes whole from `source`.
    copied: Vec<String>,
}

pub(super) fn unlinked(root: &Path) -> Result<()> {
    if lattice_core::overleaf::project_link(root)?.is_some() {
        return Err("This paper's source is linked to Overleaf, so PaperTok does not change it from the Reader: that would change collaborators' files.".into());
    }
    Ok(())
}

/// The receipt of `request_id`, when it was the last one published.
fn receipt(root: &Path, request_id: &str, plan_hash: &str) -> Publication<Option<Receipt>> {
    files::validate_tree(root)?;
    let path = root.join(RECEIPT);
    if !path.exists() {
        return Ok(None);
    }
    // The receipt only stops one request from applying twice, and a version whose base moved
    // is refused too, so an unreadable receipt counts as none. A successful publication
    // overwrites it.
    let Some(receipt) = files::read_bytes(&path, 4096)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
    else {
        return Ok(None);
    };
    if receipt.request_id != request_id {
        return Ok(None);
    }
    if receipt.plan_hash != plan_hash {
        return Err(
            String::from("This Reader request was already used for a different version.").into(),
        );
    }
    Ok(Some(receipt))
}

fn retry(root: &Path, request_id: &str, plan_hash: &str) -> Publication<Option<Published>> {
    let Some(receipt) = receipt(root, request_id, plan_hash)? else {
        return Ok(None);
    };
    let latest = reader::latest(root)?.ok_or_else(PublicationError::already_added)?;
    let current = source_state(root)?.ok_or_else(PublicationError::already_added)?;
    if latest.build_id != receipt.build_id
        || latest.stale
        || current.root_file != latest.root_file
        || current.revision != latest.source_revision
    {
        return Err(PublicationError::already_added());
    }
    let unplaced_annotations = reader_annotations::require_current(root, root, &current.root_file)?;
    // Selection validates the saved PDF and text it has, with their hashes. Retrying an
    // acknowledged write never copies its files again.
    Ok(Some(Published {
        metadata: reader::select(root, Some(&receipt.build_id))?,
        replayed: true,
        unplaced_annotations,
    }))
}

fn unchanged(root: &Path, prepared: &Prepared) -> Publication<()> {
    unlinked(root)?;
    let current = source_state(root)?.ok_or_else(PublicationError::conflict)?;
    if current.root_file != prepared.before.root_file
        || current.revision != prepared.before.revision
        || reader_annotations::snapshot_revision(root)? != prepared.annotations_revision
    {
        return Err(PublicationError::conflict());
    }
    reader_annotations::require_current(root, prepared.source.path(), &current.root_file)?;
    Ok(())
}

// source::copy_folder deliberately excludes all hidden paths; a promotion must
// retain current private metadata and history. Never use compiler output here.
pub(super) fn copy_project(from: &Path, to: &Path) -> Result<()> {
    copy_project_with_limit(from, to, 16 * PROJECT_LIMIT)
}

fn copy_project_with_limit(from: &Path, to: &Path, byte_limit: u64) -> Result<()> {
    files::validate_tree(from)?;
    let mut bytes = 0u64;
    let mut entries = 0usize;
    let pdf_pages_prefix = Path::new(".research/papertok-reconstruction/pages");
    for entry in walkdir::WalkDir::new(from).follow_links(false) {
        let entry = entry.map_err(|error| error.to_string())?;
        let relative = entry
            .path()
            .strip_prefix(from)
            .map_err(|error| error.to_string())?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        if entry.file_type().is_symlink()
            || (!entry.file_type().is_dir() && !entry.file_type().is_file())
        {
            return Err("The editor project contains a symbolic link or special file.".into());
        }
        let is_pdf_page_asset = relative.starts_with(pdf_pages_prefix);
        if !is_pdf_page_asset {
            entries += 1;
            if entries > 250_000 {
                return Err("The editor project's private history contains too many files to publish this version.".into());
            }
        }
        let target = to.join(relative);
        if entry.file_type().is_dir() {
            files::private_dir(&target)?;
        } else if is_pdf_page_asset {
            // Immutable PDF reference rasters/text have no page limit and never mutate during
            // publication; hard-linking on the same volume avoids copying gigabytes and keeps
            // them outside the 2 GB history cap.
            if fs::hard_link(entry.path(), &target).is_err() {
                fs::copy(entry.path(), &target).map_err(|error| error.to_string())?;
            }
        } else {
            bytes =
                bytes.saturating_add(entry.metadata().map_err(|error| error.to_string())?.len());
            if bytes > byte_limit {
                return Err(
                    "The editor project and its private history exceed the 2 GB publication limit."
                        .into(),
                );
            }
            fs::copy(entry.path(), target).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn exchange(candidate: &Path, root: &Path) -> Result<()> {
    // Both existing directories are on the same filesystem, and a failure leaves the
    // live source and Reader selection untouched.
    platform::exchange(candidate, root).map_err(|error| {
        format!("The Reader version could not be saved; the existing paper is unchanged: {error}")
    })
}

fn finish<'a>(
    root: &Path,
    lease: &Session,
    prepared: &Prepared,
    request_id: &str,
    plan_hash: &str,
    build: impl Into<Option<&'a Build>>,
    text: reader::Text,
) -> Publication<ReaderBuild> {
    if let reader::Text::Converted(Ok(conversion)) = &text {
        conversion.document.validate()?;
    }
    unchanged(root, prepared)?;
    lease.check()?;
    let candidate = source::Staging::new(
        root.parent()
            .ok_or_else(|| String::from("Missing account folder"))?,
    )?;
    copy_project(root, candidate.path())?;
    reader_change::begin_publication(candidate.path())?;
    history::capture(candidate.path(), "Before Reader version")?;
    for path in &prepared.copied {
        let target = candidate.path().join(path);
        if let Some(folder) = target.parent() {
            fs::create_dir_all(folder).map_err(|error| error.to_string())?;
        }
        fs::copy(files::safe_file(prepared.source.path(), path)?, target)
            .map_err(|error| error.to_string())?;
    }
    history::capture(candidate.path(), "Reader version")?;
    if reader::source_revision(candidate.path(), &prepared.before.root_file)? != prepared.revision {
        return Err(PublicationError::conflict());
    }
    let source = fs::read_to_string(candidate.path().join(".research/papertok-source"))
        .map_err(|error| error.to_string())?;
    let has_text = !matches!(text, reader::Text::Converted(Err(_)));
    let stored = reader::persist(
        candidate.path(),
        &prepared.before.root_file,
        &prepared.revision,
        &source,
        prepared.annotations_revision.as_deref(),
        build,
        text,
    )?;
    // Text that converted but could not be saved is a failure, not a PDF-only version.
    // Only the candidate copy holds the unsaved build; the live project is untouched.
    if has_text && !stored.text_available {
        return Err(stored
            .reader_error
            .unwrap_or_else(|| "Reader text could not be saved. Rebuild the source.".into())
            .into());
    }
    let metadata = reader::select(candidate.path(), Some(&stored.build_id))?;
    if metadata.stale {
        return Err(PublicationError::conflict());
    }
    reader_change::published(candidate.path(), &metadata)?;
    let metadata = reader::selected(candidate.path())?.ok_or_else(PublicationError::conflict)?;
    let receipt = Receipt {
        request_id: request_id.into(),
        plan_hash: plan_hash.into(),
        build_id: metadata.build_id.clone(),
    };
    let mut file =
        fs::File::create(candidate.path().join(RECEIPT)).map_err(|error| error.to_string())?;
    file.write_all(&serde_json::to_vec(&receipt).map_err(|error| error.to_string())?)
        .and_then(|_| file.sync_all())
        .map_err(|error| error.to_string())?;
    // Close the receipt before exchanging directories: Windows rejects moving a
    // directory that still has an open file handle inside it (ERROR_ACCESS_DENIED).
    drop(file);
    // OPERATIONS remains held while current metadata is copied and promoted.
    // commit also excludes sign-out/account deletion at the publication boundary.
    lease.commit(|| {
        Ok(unchanged(root, prepared)
            .and_then(|()| exchange(candidate.path(), root).map_err(PublicationError::from)))
    })??;
    // The staging guard now contains the former live project and removes it.
    Ok(metadata)
}

/// Tells the app about a publication and answers it. `source_changed`: it wrote the paper's
/// own project.
fn announce(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    published: Published,
    source_changed: bool,
) -> ReaderPublication {
    let Published {
        metadata,
        replayed,
        unplaced_annotations,
    } = published;
    if !replayed {
        library::record_activity(app, lease, paper_key);
        if source_changed {
            let _ = app.emit(
                "editor-project-changed",
                serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"sourceWrite":true}),
            );
        }
    }
    let _ = app.emit(
        "editor-reader-opened",
        serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"buildId":metadata.build_id}),
    );
    reader_change::emit(app, lease, paper_key, &metadata, false);
    ReaderPublication {
        build: metadata,
        unplaced_annotations,
    }
}

/// A step the edited copy failed is the paper's fault only when the paper fails it without the
/// change: then this is `Some` with what TeX or the analysis said, and otherwise `None`, the
/// change's fault. A check that cannot decide leaves the change to blame, and a cancel cancels.
fn blame(
    lease: &Session,
    root: &Path,
    prepared: &Prepared,
    step: Step,
    stop: &dyn Fn() -> bool,
) -> Publication<Option<Option<String>>> {
    if stop() {
        return Err(PublicationError::cancelled());
    }
    let paper = base_fails(lease, root, prepared, step, stop);
    // A check stopped by the reader cannot tell which verdict applies.
    if stop() {
        return Err(PublicationError::cancelled());
    }
    Ok(paper)
}

/// Whether the source as it was before the change fails `step` too, with what TeX or the
/// analysis said when it does. Copied under the operations lock and checked outside it.
/// `None` when it passes, the source has changed since the change was prepared, or the check
/// could not finish.
fn base_fails(
    lease: &Session,
    root: &Path,
    prepared: &Prepared,
    step: Step,
    stop: &dyn Fn() -> bool,
) -> Option<Option<String>> {
    let document = &prepared.before.root_file;
    let base = {
        let _guard = lease.lock().ok()?;
        let base = source::Staging::new(root.parent()?).ok()?;
        source::copy_folder(root, base.path()).ok()?;
        let revision = reader::source_revision(base.path(), document).ok()?;
        (revision == prepared.before.revision).then_some(base)?
    };
    step_fails(Some(root), &base, document, step, stop)
}

/// Whether the source in `base`, a copy, fails `step`, with what TeX or the analysis said when
/// it does. `None` too when the check could not finish.
fn step_fails(
    root: Option<&Path>,
    base: &source::Staging,
    document: &str,
    step: Step,
    stop: &dyn Fn() -> bool,
) -> Option<Option<String>> {
    match step {
        Step::Analysis => match reader_annotations::check_source(base.path(), document) {
            Err(reader_annotations::Refusal::Source(detail)) => Some(Some(detail)),
            _ => None,
        },
        Step::Build => match root {
            Some(root) => build_for_reader(root, base, None, document, stop)
                .ok()
                .map(|(build, _)| build),
            None => compile::build(base.path(), document, stop).ok(),
        }
        .filter(|build| !build.success)
        .map(|build| compile::tex_error(&build.log)),
    }
}

/// Why a version that `refusal` rejects cannot be published: its own change or the paper.
fn refused(
    lease: &Session,
    root: &Path,
    prepared: &Prepared,
    refusal: reader_annotations::Refusal,
    stop: &dyn Fn() -> bool,
) -> Publication<PublicationError> {
    let detail = match refusal {
        reader_annotations::Refusal::Source(detail) => detail,
        reader_annotations::Refusal::Other(message) => return Ok(message.into()),
    };
    let paper = blame(lease, root, prepared, Step::Analysis, stop)?;
    Ok(match paper {
        Some(paper) => PublicationError::source_unsupported(paper),
        None => PublicationError::change_failed(Some(detail)),
    })
}

pub(super) fn select_with_change(
    root: &Path,
    lease: &Session,
    build_id: Option<&str>,
    expected_source_revision: Option<&str>,
) -> Result<ReaderBuild> {
    if let Some(expected) = expected_source_revision {
        reader::require_current_build(root, build_id, expected)?;
    }
    if !reader_change::has_pending(root)? {
        return lease.commit(|| reader::select(root, build_id));
    }
    let before = reader_change::guard(root)?;
    let candidate = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    copy_project(root, candidate.path())?;
    let metadata = reader::select(candidate.path(), build_id)?;
    // Viewing a previous build or a Reader-native build is not publication of pending LaTeX edits.
    if metadata.stale || metadata.source == "reader" {
        return lease.commit(|| reader::select(root, build_id));
    }
    reader_change::published(candidate.path(), &metadata)?;
    let metadata = reader::selected(candidate.path())?.ok_or(CONFLICT)?;
    exchange_unchanged(root, lease, candidate.path(), &before)?;
    Ok(metadata)
}

fn exchange_unchanged(
    root: &Path,
    lease: &Session,
    candidate: &Path,
    expected: &str,
) -> Result<()> {
    lease.commit(|| {
        if reader_change::guard(root)? != expected {
            return Err(CONFLICT.into());
        }
        exchange(candidate, root)
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Undo {
    publication: reader_change::Publication,
    selected: Option<ReaderBuild>,
    latest: Option<ReaderBuild>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<EditorProject>,
}

/// `retry` for a version with its own source, which leaves the paper's project alone.
fn retry_version(
    root: &Path,
    lease: &Session,
    request_id: &str,
    plan_hash: &str,
) -> Publication<Option<Published>> {
    let Some(receipt) = receipt(root, request_id, plan_hash)? else {
        return Ok(None);
    };
    let latest = reader::latest(root)?.ok_or_else(PublicationError::already_added)?;
    if latest.build_id != receipt.build_id || latest.source != "reader" {
        return Err(PublicationError::already_added());
    }
    let metadata = lease.commit(|| reader::select(root, Some(&receipt.build_id)))?;
    Ok(Some(Published {
        metadata,
        replayed: true,
        unplaced_annotations: 0,
    }))
}

/// Shows `saved`, a version with its own source, with the Undo checkpoint that returns to
/// `previous` and the receipt of its request.
fn record_version(
    root: &Path,
    request_id: &str,
    plan_hash: String,
    previous: reader::SavedSelection,
    previous_revision: &str,
    saved: ReaderBuild,
) -> Result<ReaderBuild> {
    // Record the Undo checkpoint before `select` prunes older builds so the previous build
    // remains retained on disk for Undo.
    reader_change::published_native(root, previous, previous_revision, &saved)?;
    let selected = reader::select(root, Some(&saved.build_id))?;
    let receipt = serde_json::to_vec(&Receipt {
        request_id: request_id.into(),
        plan_hash,
        build_id: selected.build_id,
    })
    .map_err(|error| error.to_string())?;
    history::atomic_write(&root.join(RECEIPT), &receipt)?;
    reader::selected(root)?.ok_or_else(|| CONFLICT.into())
}

pub(super) fn undo(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    change_id: &str,
    expected: &str,
) -> Result<Undo> {
    let _guard = lease.lock()?;
    let root = root_path(app, &lease.uid, paper_key)?;
    if reader_change::is_native_change(&root, change_id)? {
        let result = undo_native(&root, lease, change_id, expected)?;
        if result.selected.is_none() && result.latest.is_none() && !has_source_project(&root) {
            library::remove_empty_project(app, lease, paper_key);
        }
        let source_revision = result
            .selected
            .as_ref()
            .map(|selected| selected.source_revision.clone())
            .unwrap_or_else(|| expected.to_owned());
        if let Some(selected) = &result.selected {
            let _ = app.emit(
                "editor-reader-opened",
                serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"buildId":selected.build_id}),
            );
        }
        let _ = app.emit("editor-reader-publication-changed", serde_json::json!({
            "uid":lease.uid,"paperKey":paper_key,"publication":result.publication,
            "buildId":result.selected.as_ref().map(|selected| &selected.build_id),"sourceRevision":source_revision,
            "annotationsRevision":result.selected.as_ref().and_then(|selected| selected.annotations_revision.as_ref()),
            "selected":result.selected,"latest":result.latest,"undone":true
        }));
        return Ok(result);
    }
    let result = undo_project(&root, lease, paper_key, change_id, expected)?;
    let source = source_state(&root)?.ok_or(CONFLICT)?;
    changed(app, &lease.uid, paper_key);
    if let Some(selected) = &result.selected {
        let _ = app.emit(
            "editor-reader-opened",
            serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"buildId":selected.build_id}),
        );
    }
    let _ = app.emit("editor-reader-publication-changed", serde_json::json!({
        "uid":lease.uid,"paperKey":paper_key,"publication":result.publication,
        "buildId":result.selected.as_ref().map(|selected| &selected.build_id),"sourceRevision":source.revision,
        "annotationsRevision":result.selected.as_ref().and_then(|selected| selected.annotations_revision.as_ref()),
        "selected":result.selected,"latest":result.latest,"undone":true
    }));
    Ok(result)
}

fn undo_native(root: &Path, lease: &Session, change_id: &str, expected: &str) -> Result<Undo> {
    reader_source::ensure_clean(root)?;
    lease.check()?;
    lease.commit(|| {
        let publication = reader_change::undo_candidate(root, change_id, expected)?;
        Ok(Undo {
            publication,
            selected: reader::selected(root)?,
            latest: reader::latest(root)?,
            project: None,
        })
    })
}

fn undo_project(
    root: &Path,
    lease: &Session,
    paper_key: &str,
    change_id: &str,
    expected: &str,
) -> Result<Undo> {
    lease.check()?;
    unlinked(root)?;
    let before = reader_change::guard(root)?;
    let candidate = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    copy_project(root, candidate.path())?;
    let publication = reader_change::undo_candidate(candidate.path(), change_id, expected)?;
    let result = Undo {
        publication,
        selected: reader::selected(candidate.path())?,
        latest: reader::latest(candidate.path())?,
        project: Some(snapshot(candidate.path(), paper_key)?),
    };
    exchange_unchanged(root, lease, candidate.path(), &before)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const ORIGINAL: &str = "\\documentclass{article}\n\\begin{document}\nOriginal paragraph.\n\\input{results}\n\\end{document}";

    fn fixture() -> session_tests::Project {
        let project = session_tests::Project::new();
        fs::write(project.path().join("main.tex"), ORIGINAL).unwrap();
        fs::write(
            project.path().join("results.tex"),
            "Second file, unchanged.",
        )
        .unwrap();
        project::open(project.path()).unwrap();
        fs::write(project.path().join(".research/papertok-source"), "import").unwrap();
        fs::write(
            project
                .path()
                .join(".research/papertok-reader-annotations.json"),
            serde_json::to_vec(&serde_json::json!({
                "paperId":"paper-1", "hasVerifiedSnapshot":true, "annotations":{}, "groups":[],
                "support":null, "plannedSupport":null, "ownedSupport":[]
            }))
            .unwrap(),
        )
        .unwrap();
        history::capture(project.path(), "Imported source").unwrap();
        let revision = reader::source_revision(project.path(), "main.tex").unwrap();
        let saved = persist_converted(project.path(), "main.tex", &revision, "import");
        reader::select(project.path(), Some(&saved.build_id)).unwrap();
        project
    }

    const PLAN: &str = "plan";

    /// The version that has `new_text` in place of `old_text` in the main file, copied as it
    /// is before it is saved.
    fn prepare(root: &Path, old_text: &str, new_text: &str) -> Prepared {
        let before = source_state(root).unwrap().unwrap();
        let source = source::Staging::new(root.parent().unwrap()).unwrap();
        source::copy_folder(root, source.path()).unwrap();
        let main = source.path().join("main.tex");
        let content = fs::read_to_string(&main).unwrap();
        assert!(content.contains(old_text));
        fs::write(&main, content.replace(old_text, new_text)).unwrap();
        Prepared {
            revision: reader::source_revision(source.path(), "main.tex").unwrap(),
            annotations_revision: reader_annotations::snapshot_revision(root).unwrap(),
            copied: vec!["main.tex".into()],
            source,
            before,
        }
    }

    fn translated(root: &Path) -> Prepared {
        prepare(root, "Original paragraph.", "Translated paragraph.")
    }

    fn build() -> Build {
        Build {
            success: true,
            engine: None,
            pdf_base64: Some(STANDARD.encode(b"%PDF-1.7\nReader publication fixture")),
            log: String::new(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    /// A conversion's result, for `reader::persist`.
    fn converted(
    ) -> std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>
    {
        Ok(reader_conversions::Conversion::paragraph(
            "Translated paragraph.",
        ))
    }

    /// Whether the Reader text the page receives has `words` in its body.
    fn body_has(text: &serde_json::Value, words: &str) -> bool {
        text["fullText"]["body"].to_string().contains(words)
    }

    fn persist_converted(root: &Path, document: &str, revision: &str, source: &str) -> ReaderBuild {
        reader::persist(
            root,
            document,
            revision,
            source,
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap()
    }

    fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        walkdir::WalkDir::new(root)
            .into_iter()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| {
                (
                    entry.path().strip_prefix(root).unwrap().to_path_buf(),
                    fs::read(entry.path()).unwrap(),
                )
            })
            .collect()
    }

    fn account() -> (MutexGuard<'static, ()>, Session) {
        let guard = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-publication-test".into())).unwrap();
        (guard, session("reader-publication-test").unwrap())
    }

    #[test]
    fn a_published_source_change_exposes_a_guarded_undo_checkpoint() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prepared = translated(root);
        let metadata = finish(
            root,
            &lease,
            &prepared,
            "undo-offer",
            PLAN,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(metadata).unwrap()["publication"]["canUndo"],
            true
        );
    }

    fn accepted(root: &Path, lease: &Session) -> ReaderBuild {
        let prepared = translated(root);
        finish(
            root,
            lease,
            &prepared,
            "undo-offer",
            PLAN,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap()
    }

    #[test]
    fn figures_travel_with_their_build_through_a_publication_and_its_undo() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let figures = source::Staging::new(root.parent().unwrap()).unwrap();
        let with_figure = |bytes: &[u8]| {
            reader::Text::Converted(Ok(reader_conversions::Conversion::paragraph("Text.")
                .with_figure(figures.path(), bytes)))
        };
        let revision = source_state(root).unwrap().unwrap().revision;
        let before = b"%PDF-1.7\nfigure before";
        let prior = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            with_figure(before),
        )
        .unwrap();
        reader::select(root, Some(&prior.build_id)).unwrap();
        let stored = |id: &str, bytes: &[u8]| {
            let name = format!("{}.pdf", digest(bytes));
            fs::read(
                reader::directory(root)
                    .join(format!("{id}.assets"))
                    .join(name),
            )
            .is_ok_and(|saved| saved == bytes)
        };
        assert!(stored(&prior.build_id, before));

        let prepared = translated(root);
        let after = b"%PDF-1.7\nfigure after";
        let published = finish(
            root,
            &lease,
            &prepared,
            "figures",
            PLAN,
            &build(),
            with_figure(after),
        )
        .unwrap();
        // Undo needs the figures of the version it goes back to.
        assert!(stored(&published.build_id, after));
        assert!(stored(&prior.build_id, before));
        for id in [&published.build_id, &prior.build_id] {
            assert!(reader::document(root, Some(id)).unwrap().is_some());
        }

        let change = published.publication.unwrap();
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(undone.selected.unwrap().build_id, prior.build_id);
        assert!(stored(&prior.build_id, before));
        assert!(reader::document(root, None).unwrap().is_some());
        set_account(None).unwrap();
    }

    #[test]
    fn a_reopened_change_can_read_only_its_previously_selected_document_for_comparison() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap();
        let unselected = persist_converted(root, "main.tex", &prior.source_revision, "import");
        let prepared = translated(root);
        let updated = reader_conversions::Conversion::paragraph("New text with an explanation.");
        let published = finish(
            root,
            &lease,
            &prepared,
            "cold-comparison",
            PLAN,
            &build(),
            reader::Text::Converted(Ok(updated)),
        )
        .unwrap();
        let change = published.publication.unwrap();
        let id = change.previous_build_id.unwrap();
        assert_eq!(id, prior.build_id);
        assert_eq!(
            reader::latest(root).unwrap().unwrap().build_id,
            published.build_id
        );
        assert_eq!(
            reader::selected(root).unwrap().unwrap().build_id,
            published.build_id
        );

        let unchanged = tree(root);
        let comparison =
            serde_json::to_value(reader::document(root, Some(&id)).unwrap().unwrap()).unwrap();
        assert_eq!(comparison["buildId"], id);
        assert_eq!(comparison["sourceRevision"], prior.source_revision);
        assert!(body_has(&comparison, "Translated paragraph."));
        assert!(reader::document(root, Some(&unselected.build_id)).is_err());
        assert!(reader::select(root, Some(&id)).is_err());
        assert!(reader::pdf(root, Some(&id)).is_err());
        assert_eq!(tree(root), unchanged);

        assert!(reader::document(fixture().path(), Some(&id)).is_err());
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        reader::original(root).unwrap();
        assert_eq!(
            reader::latest(root).unwrap().unwrap().build_id,
            unselected.build_id
        );
        assert!(reader::document(root, Some(&id)).is_err());
    }

    #[test]
    fn undo_restores_source_and_previous_reader_together_and_is_idempotent() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let published = accepted(root, &lease);
        let change = published.publication.unwrap();
        assert_eq!(change.previous_build_id.as_deref(), Some(prior.as_str()));
        assert!(root
            .join(format!(".research/papertok-reader/{prior}.pdf"))
            .is_file());
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(files::read(root, "main.tex").unwrap().content, ORIGINAL);
        assert_eq!(undone.selected.unwrap().build_id, prior);
        assert_eq!(undone.latest.unwrap().build_id, prior);
        assert!(!undone.publication.can_undo);
        let again = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(again.publication.change_id, change.change_id);
        assert_eq!(files::read(root, "main.tex").unwrap().content, ORIGINAL);
    }

    #[test]
    fn undo_returns_to_original_when_no_edited_document_was_selected() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        fs::remove_dir_all(root.join(".research/papertok-reader")).unwrap();
        let published = accepted(root, &lease);
        let change = published.publication.unwrap();
        assert!(change.previous_build_id.is_none());
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert!(undone.selected.is_none());
        assert!(undone.latest.is_none());
        assert_eq!(files::read(root, "main.tex").unwrap().content, ORIGINAL);
    }

    #[test]
    fn prepared_undo_cannot_commit_after_a_new_write_or_account_generation() {
        let (_account, initial_lease) = account();
        for changed in ["source", "overleaf", "account"] {
            let lease = session("reader-publication-test").unwrap();
            let project = fixture();
            let root = project.path();
            let published = accepted(root, &lease);
            let before = reader_change::guard(root).unwrap();
            let candidate = source::Staging::new(root.parent().unwrap()).unwrap();
            copy_project(root, candidate.path()).unwrap();
            reader_change::undo_candidate(
                candidate.path(),
                &published.publication.unwrap().change_id,
                &published.source_revision,
            )
            .unwrap();
            if changed == "account" {
                set_account(None).unwrap();
                set_account(Some("reader-publication-test".into())).unwrap();
            } else if changed == "overleaf" {
                fs::write(root.join(".research/overleaf.json"), r#"{"host":"https://www.overleaf.com","projectId":"abc","projectName":"Shared"}"#).unwrap();
            } else {
                fs::write(
                    root.join("results.tex"),
                    "Concurrent edit after undo preparation.",
                )
                .unwrap();
            }
            let current = tree(root);
            assert!(exchange_unchanged(root, &lease, candidate.path(), &before).is_err());
            assert_eq!(tree(root), current);
        }
        assert!(initial_lease.check().is_err());
    }

    #[test]
    fn undo_refuses_new_source_root_annotations_account_or_damaged_artifacts_without_live_writes() {
        let (_account, lease) = account();
        for fault in [
            "source",
            "root",
            "annotations",
            "artifact",
            "wrong-request",
            "wrong-revision",
        ] {
            let project = fixture();
            let root = project.path();
            let prior = reader::selected(root).unwrap().unwrap().build_id;
            let published = accepted(root, &lease);
            let change = published.publication.unwrap();
            match fault {
                "source" => fs::write(root.join("results.tex"), "A newer user edit.").unwrap(),
                "root" => {
                    fs::write(
                        root.join("other.tex"),
                        "\\documentclass{article}\\begin{document}Other.\\end{document}",
                    )
                    .unwrap();
                    project::choose_root_document(root, "other.tex").unwrap();
                }
                "annotations" => fs::write(
                    root.join(".research/papertok-reader-annotations.json"),
                    "{}",
                )
                .unwrap(),
                "artifact" => fs::write(
                    root.join(format!(".research/papertok-reader/{prior}.pdf")),
                    "broken PDF",
                )
                .unwrap(),
                _ => (),
            }
            let before = tree(root);
            let id = if fault == "wrong-request" {
                "different-change"
            } else {
                &change.change_id
            };
            let revision = if fault == "wrong-revision" {
                "outdated-revision"
            } else {
                &published.source_revision
            };
            assert!(
                undo_project(root, &lease, "paper-1", id, revision).is_err(),
                "{fault}"
            );
            assert_eq!(
                tree(root),
                before,
                "{fault} must leave the entire live project untouched"
            );
        }
        let project = fixture();
        let published = accepted(project.path(), &lease);
        let before = tree(project.path());
        set_account(None).unwrap();
        set_account(Some("reader-publication-test".into())).unwrap();
        assert!(undo_project(
            project.path(),
            &lease,
            "paper-1",
            &published.publication.unwrap().change_id,
            &published.source_revision
        )
        .is_err());
        assert_eq!(
            tree(project.path()),
            before,
            "signing back into the same UID does not revive the old lease"
        );
    }

    #[test]
    fn manual_and_agent_source_writes_share_one_publication_baseline_and_keep_it_pinned() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        reader::original(root).unwrap();
        fs::write(root.join("results.tex"), "Baseline draft.").unwrap();
        history::capture(root, "Existing draft").unwrap();
        for index in 0..45 {
            reader_change::begin(root, reader_change::Kind::Source).unwrap();
            let file = files::read(root, "results.tex").unwrap();
            files::write(
                root,
                "results.tex",
                &format!("Edit {index}."),
                &file.revision,
            )
            .unwrap();
            history::capture(root, "Explicit source checkpoint").unwrap();
        }
        let revision = source_state(root).unwrap().unwrap().revision;
        let built = persist_converted(root, "main.tex", &revision, "import");
        assert!(
            built.publication.is_none(),
            "compiling alone is not Reader publication"
        );
        let published = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
        let change = published.publication.unwrap();
        assert!(change.can_undo);
        let comparison = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
        assert_eq!(
            comparison.publication.unwrap().change_id,
            change.change_id,
            "comparison cannot replace the checkpoint"
        );
        let undone = undo_project(root, &lease, "paper-1", &change.change_id, &revision).unwrap();
        assert!(undone.selected.is_none());
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Baseline draft."
        );
    }

    #[test]
    fn updating_reader_selects_only_the_build_of_the_expected_current_source() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let save_build = || {
            let state = source_state(root).unwrap().unwrap();
            persist_converted(root, &state.root_file, &state.revision, "import")
        };
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        fs::write(root.join("results.tex"), "First edit.").unwrap();
        let first = save_build();
        fs::write(root.join("results.tex"), "Second edit while updating.").unwrap();
        let second_revision = source_state(root).unwrap().unwrap().revision;
        let before = tree(root);
        for expected in [&first.source_revision, &second_revision] {
            assert!(
                select_with_change(root, &lease, Some(&first.build_id), Some(expected)).is_err()
            );
            assert_eq!(tree(root), before);
        }
        let second = save_build();
        let before = tree(root);
        assert!(select_with_change(root, &lease, None, Some(&second_revision)).is_err());
        assert_eq!(tree(root), before);
        let shown =
            select_with_change(root, &lease, Some(&second.build_id), Some(&second_revision))
                .unwrap();
        assert_eq!(
            reader::selected(root).unwrap().unwrap().build_id,
            second.build_id
        );
        let publication = shown.publication.unwrap();
        assert_eq!(publication.previous_build_id, Some(prior));
        assert!(publication.can_undo);

        project::choose_root_document(root, "results.tex").unwrap();
        let before = tree(root);
        assert!(
            select_with_change(root, &lease, Some(&second.build_id), Some(&second_revision))
                .is_err()
        );
        assert_eq!(tree(root), before);
    }

    #[test]
    fn an_older_build_can_be_viewed_without_publishing_pending_source_changes() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        fs::write(root.join("results.tex"), "Pending source edit.").unwrap();
        let comparison = select_with_change(root, &lease, Some(&prior), None).unwrap();
        assert!(comparison.stale);
        assert!(comparison.publication.is_none());
        assert!(reader_change::has_pending(root).unwrap());
        let revision = source_state(root).unwrap().unwrap().revision;
        let built = persist_converted(root, "main.tex", &revision, "import");
        let published = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &published.publication.unwrap().change_id,
            &revision,
        )
        .unwrap();
        assert_eq!(undone.selected.unwrap().build_id, prior);
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Second file, unchanged."
        );
    }

    #[test]
    fn a_new_publication_replaces_the_undo_target_without_restoring_an_older_change() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let first = accepted(root, &lease);
        let superseded = first
            .publication
            .as_ref()
            .unwrap()
            .previous_build_id
            .as_deref()
            .unwrap();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        fs::write(root.join("results.tex"), "Second published change.").unwrap();
        let revision = source_state(root).unwrap().unwrap().revision;
        let built = persist_converted(root, "main.tex", &revision, "import");
        let second = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
        let before = tree(root);
        assert!(reader::document(root, Some(superseded)).is_err());
        assert!(undo_project(
            root,
            &lease,
            "paper-1",
            &first.publication.unwrap().change_id,
            &first.source_revision
        )
        .is_err());
        assert_eq!(tree(root), before);
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &second.publication.unwrap().change_id,
            &revision,
        )
        .unwrap();
        assert_eq!(undone.selected.unwrap().build_id, first.build_id);
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Second file, unchanged."
        );
    }

    #[test]
    fn a_build_keeps_the_annotation_revision_captured_with_its_source() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let captured = reader_annotations::snapshot_revision(root)
            .unwrap()
            .unwrap();
        let published = accepted(root, &lease);
        assert_eq!(
            published.annotations_revision.as_deref(),
            Some(captured.as_str())
        );
        let path = root.join(".research/papertok-reader-annotations.json");
        let mut state: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        state["hasVerifiedSnapshot"] = false.into();
        fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert_ne!(
            reader_annotations::snapshot_revision(root)
                .unwrap()
                .as_deref(),
            Some(captured.as_str())
        );
        let saved = reader::document(root, Some(&published.build_id))
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::to_value(saved).unwrap()["annotationsRevision"],
            captured
        );
        let metadata = reader::latest(root).unwrap().unwrap();
        assert!(!metadata.publication.unwrap().can_undo);
    }

    #[test]
    fn an_annotation_change_during_preparation_cannot_publish_with_the_old_receipt() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prepared = translated(root);
        let path = root.join(".research/papertok-reader-annotations.json");
        let mut state: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        state["paperId"] = "different-paper".into();
        fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
        let before = tree(root);
        assert!(finish(
            root,
            &lease,
            &prepared,
            "annotation-conflict",
            PLAN,
            &build(),
            reader::Text::Converted(converted())
        )
        .is_err());
        assert_eq!(tree(root), before);
    }

    #[test]
    fn undo_preserves_newer_hidden_configuration_and_assets_at_both_boundaries() {
        let (_account, lease) = account();
        for change in ["changed", "added", "deleted", "nested", "after-staging"] {
            let project = fixture();
            let root = project.path();
            fs::write(root.join(".latexmkrc"), "Original configuration.").unwrap();
            let published = accepted(root, &lease);
            let change_id = published.publication.unwrap().change_id;
            let before = reader_change::guard(root).unwrap();
            let candidate = source::Staging::new(root.parent().unwrap()).unwrap();
            if change == "after-staging" {
                copy_project(root, candidate.path()).unwrap();
                reader_change::undo_candidate(
                    candidate.path(),
                    &change_id,
                    &published.source_revision,
                )
                .unwrap();
            }
            match change {
                "added" => fs::write(root.join(".editor-config"), "New configuration.").unwrap(),
                "deleted" => fs::remove_file(root.join(".latexmkrc")).unwrap(),
                "nested" => {
                    fs::create_dir(root.join(".assets")).unwrap();
                    fs::write(root.join(".assets/figure.bin"), [0, 7, 255]).unwrap();
                }
                _ => fs::write(root.join(".latexmkrc"), "Newer configuration.").unwrap(),
            }
            let current = tree(root);
            if change == "after-staging" {
                assert!(exchange_unchanged(root, &lease, candidate.path(), &before).is_err());
            } else {
                assert!(
                    !reader::latest(root)
                        .unwrap()
                        .unwrap()
                        .publication
                        .unwrap()
                        .can_undo
                );
                assert!(undo_project(
                    root,
                    &lease,
                    "paper-1",
                    &change_id,
                    &published.source_revision
                )
                .is_err());
            }
            assert_eq!(tree(root), current, "{change}");
        }
    }

    #[test]
    fn annotation_and_mixed_publications_explicitly_refuse_source_only_undo() {
        let (_account, lease) = account();
        for mixed in [false, true] {
            let project = fixture();
            let root = project.path();
            reader_change::begin(root, reader_change::Kind::Annotations).unwrap();
            if mixed {
                reader_change::begin(root, reader_change::Kind::Source).unwrap();
            }
            let file = files::read(root, "results.tex").unwrap();
            files::write(root, "results.tex", "Annotated source.", &file.revision).unwrap();
            let revision = source_state(root).unwrap().unwrap().revision;
            let built = persist_converted(root, "main.tex", &revision, "import");
            let published = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
            let change = published.publication.unwrap();
            assert!(!change.can_undo);
            assert!(change.reason.unwrap().contains("saved notes or highlights"));
            let before = tree(root);
            assert!(undo_project(root, &lease, "paper-1", &change.change_id, &revision).is_err());
            assert_eq!(tree(root), before);
        }
    }

    #[test]
    fn an_invalid_reader_document_never_changes_source_or_selection_and_retries_once() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let prepared = translated(root);
        let mut invalid = converted().ok().unwrap();
        invalid.document.full_text["body"] = serde_json::json!([]);
        assert!(finish(
            root,
            &lease,
            &prepared,
            "reply-1",
            PLAN,
            &build(),
            reader::Text::Converted(Ok(invalid))
        )
        .is_err());
        assert_eq!(tree(root), before);
        let prepared = translated(root);
        let saved = finish(
            root,
            &lease,
            &prepared,
            "reply-1",
            PLAN,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        let source = fs::read_to_string(root.join("main.tex")).unwrap();
        assert_eq!(source.matches("Translated paragraph.").count(), 1);
        assert!(!source.contains("Original paragraph."));
        assert!(!saved.stale);
        let replay = retry(root, "reply-1", PLAN).unwrap().unwrap();
        assert_eq!(saved.build_id, replay.metadata.build_id);
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), source);
        assert!(retry(root, "reply-1", "another-plan").is_err());
        set_account(None).unwrap();
    }

    #[test]
    fn reader_text_that_cannot_be_saved_fails_instead_of_publishing_a_pdf_only_version() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let before = tree(root);
        let prepared = translated(root);
        // Each newline doubles when the text is stored as JSON, which then exceeds the limit.
        let text = "\n".repeat(reader_document::DOCUMENT_LIMIT as usize / 2);
        let oversized = reader_conversions::Conversion::paragraph(&text);
        oversized.document.validate().unwrap();
        let error = finish(
            root,
            &lease,
            &prepared,
            "reply-unsaved",
            PLAN,
            &build(),
            reader::Text::Converted(Ok(oversized)),
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "other", "{error:?}");
        assert!(error.message.contains("exceeds 64 MB"), "{error:?}");
        assert_eq!(tree(root), before);
        assert!(!root.join(RECEIPT).exists());
        assert_eq!(reader::selected(root).unwrap().unwrap().build_id, prior);
        set_account(None).unwrap();
    }

    #[test]
    fn source_root_and_overleaf_changes_during_compilation_refuse_publication() {
        let (_account, lease) = account();
        for change in 0..3 {
            let project = fixture();
            let root = project.path();
            let prepared = translated(root);
            match change {
                0 => fs::write(root.join("results.tex"),"A newer edit in an untargeted file.").unwrap(),
                1 => {
                    // Changing only hidden manifest state must also invalidate publication.
                    fs::write(root.join("alternate.tex"),ORIGINAL).unwrap();
                    project::open(root).unwrap();
                    // Prepare again so only the subsequent selected-root change differs.
                },
                _ => fs::write(root.join(".research/overleaf.json"),
                    r#"{"host":"https://www.overleaf.com","projectId":"abc","projectName":"Shared"}"#).unwrap(),
            }
            let prepared = if change == 1 {
                let prepared = translated(root);
                project::choose_root_document(root, "alternate.tex").unwrap();
                prepared
            } else {
                prepared
            };
            let before = tree(root);
            assert!(finish(
                root,
                &lease,
                &prepared,
                "reply-change",
                PLAN,
                &build(),
                reader::Text::Converted(converted())
            )
            .is_err());
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn reactivated_account_cannot_commit_a_version_prepared_by_its_previous_session() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prepared = translated(root);
        let before = tree(root);
        set_account(None).unwrap();
        set_account(Some("another-reader-account".into())).unwrap();
        set_account(Some("reader-publication-test".into())).unwrap();
        assert!(finish(
            root,
            &lease,
            &prepared,
            "old-reply",
            PLAN,
            &build(),
            reader::Text::Converted(converted())
        )
        .err()
        .unwrap()
        .message
        .contains("account changed"));
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_cancel_applies_only_to_its_running_request() {
        // A cancel that arrives after a request ended does not cancel it when it runs again.
        cancel("reply-cancel-registry").unwrap();
        let watch = Watch::new("reply-cancel-registry");
        assert!(!watch.cancelled());
        cancel("reply-cancel-other").unwrap();
        assert!(!watch.cancelled());
        cancel("reply-cancel-registry").unwrap();
        assert!(watch.cancelled());
        drop(watch);
        assert!(!Watch::new("reply-cancel-registry").cancelled());
        Watch::new("reply-cancel-other");
        assert!(cancel("").is_err());
        assert!(cancel(&"x".repeat(257)).is_err());
    }

    #[test]
    fn publication_preserves_current_private_metadata_history_and_annotation_ownership() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let annotation_state =
            fs::read(root.join(".research/papertok-reader-annotations.json")).unwrap();
        let prepared = translated(root);
        // These private additions arrive while conversion is running.
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), "keep current hidden state").unwrap();
        fs::write(root.join(".research/current-metadata"), "newest metadata").unwrap();
        history::capture(root, "Current source").unwrap();
        let prior_history = tree(&root.join(".research/papertok-history"));
        let saved = finish(
            root,
            &lease,
            &prepared,
            "reply-metadata",
            PLAN,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        assert!(!saved.stale);
        assert_eq!(
            fs::read_to_string(root.join(".git/config")).unwrap(),
            "keep current hidden state"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/current-metadata")).unwrap(),
            "newest metadata"
        );
        assert_eq!(
            fs::read(root.join(".research/papertok-reader-annotations.json")).unwrap(),
            annotation_state
        );
        assert!(prior_history.keys().any(|path| path.starts_with("blobs")));
        for (path, bytes) in prior_history {
            if path.starts_with("blobs") {
                assert_eq!(
                    fs::read(root.join(".research/papertok-history").join(path)).unwrap(),
                    bytes
                );
            }
        }
        assert!(reader::document(root, Some(&saved.build_id))
            .unwrap()
            .is_some());
        set_account(None).unwrap();
    }

    fn edit_by_hand(root: &Path) {
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        let file = files::read(root, "results.tex").unwrap();
        files::write(root, "results.tex", "Edited by hand.", &file.revision).unwrap();
    }

    #[test]
    fn a_publication_after_manual_edits_reports_that_undo_includes_them() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        edit_by_hand(root);
        let published = accepted(root, &lease);
        let change = published.publication.clone().unwrap();
        assert!(change.includes_earlier_edits);
        assert!(change.can_undo);
        assert_eq!(
            serde_json::to_value(&published).unwrap()["publication"]["includesEarlierEdits"],
            true
        );
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Second file, unchanged.",
            "undo takes back the hand edit too"
        );
    }

    #[test]
    fn a_publication_without_earlier_edits_does_not_report_them() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let published = accepted(root, &lease);
        assert!(
            !published
                .publication
                .clone()
                .unwrap()
                .includes_earlier_edits
        );
        let json = serde_json::to_value(&published).unwrap();
        assert!(json["publication"].get("includesEarlierEdits").is_none());

        let project = fixture();
        let root = project.path();
        edit_by_hand(root);
        edit_by_hand(root);
        let revision = source_state(root).unwrap().unwrap().revision;
        let built = persist_converted(root, "main.tex", &revision, "import");
        let published = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
        assert!(
            !published.publication.unwrap().includes_earlier_edits,
            "publishing one's own edits takes back nothing else"
        );
    }

    #[test]
    fn a_stored_change_record_without_earlier_edits_reads_as_false() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        edit_by_hand(root);
        let published = accepted(root, &lease);
        let path = root.join(".research/papertok-reader-change.json");
        let mut record: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let before = record["applied"]["before"].as_object_mut().unwrap();
        assert!(before.remove("earlierEdits").is_some());
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        let change =
            reader_change::publication(root, &published.build_id, &published.source_revision)
                .unwrap()
                .unwrap();
        assert!(!change.includes_earlier_edits);
        assert!(change.can_undo);
    }

    #[test]
    fn a_pdf_only_build_shown_from_the_editor_can_be_undone() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        edit_by_hand(root);
        let revision = source_state(root).unwrap().unwrap().revision;
        let built = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(Err(reader_document::ConversionFailure {
                message: "The source could not be converted to reader text.".into(),
                template: true,
            })),
        )
        .unwrap();
        let shown =
            select_with_change(root, &lease, Some(&built.build_id), Some(&revision)).unwrap();
        assert_eq!(shown.build_id, built.build_id);
        assert!(!shown.text_available);
        let change = shown.publication.clone().unwrap();
        assert!(change.can_undo);
        assert_eq!(change.previous_build_id.as_deref(), Some(prior.as_str()));
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &shown.source_revision,
        )
        .unwrap();
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Second file, unchanged."
        );
        assert_eq!(undone.selected.unwrap().build_id, prior);
        set_account(None).unwrap();
    }

    /// A passages record as the frontend reads it, with `document` as the published text.
    fn record(document: &str) -> serde_json::Value {
        serde_json::json!({
            "base": {
                "format": "latexml",
                "source": "arxiv",
                "url": "https://arxiv.org/html/2401.00001",
                "document": document,
            },
            "changes": [{
                "id": "0123456789abcdef",
                "operations": [{
                    "from": 0, "to": 0, "head": 0, "tail": 0,
                    "latex": "Translated paragraph.",
                    "citations": {}, "labels": {},
                    "was": { "letters": 0, "start": "", "end": "" },
                    "shown": { "letters": 0, "start": "", "end": "" },
                }],
            }],
        })
    }

    /// The record as it is read from a saved build.
    fn passages(record: serde_json::Value) -> Result<reader_passages::Passages> {
        let passages = serde_json::from_value(record).map_err(|error| error.to_string())?;
        reader_passages::validate(&passages)?;
        Ok(passages)
    }

    /// `project` without any Reader build, as a paper is before its first version.
    fn without_builds(project: session_tests::Project) -> session_tests::Project {
        fs::remove_dir_all(project.path().join(".research/papertok-reader")).unwrap();
        project
    }

    /// Publishes `prepared` with `record` as its Reader text, as earlier versions did.
    fn publish_passages(
        root: &Path,
        lease: &Session,
        prepared: &Prepared,
        record: &serde_json::Value,
    ) -> ReaderBuild {
        let text = reader::Text::Passages(passages(record.clone()).unwrap());
        finish(root, lease, prepared, "composed", PLAN, &build(), text).unwrap()
    }

    /// The selected build's Reader text as the frontend reads it.
    fn selected_text(root: &Path) -> serde_json::Value {
        serde_json::to_value(reader::document(root, None).unwrap().unwrap()).unwrap()
    }

    #[test]
    fn title_only_changes_bound_latex_and_both_readings_and_keep_old_records_valid() {
        let mut sent = record("Original.");
        let old = passages(sent.clone()).unwrap();
        assert_eq!(serde_json::to_value(old).unwrap(), sent);
        sent["changes"][0]["operations"] = serde_json::json!([]);
        assert!(passages(sent.clone()).is_err());
        let reading = serde_json::json!({"letters":24,"start":"é".repeat(24),"end":"é".repeat(24)});
        sent["changes"][0]["title"] =
            serde_json::json!({"latex":"é".repeat(1000),"was":reading,"shown":reading});
        assert_eq!(
            serde_json::to_value(passages(sent.clone()).unwrap()).unwrap(),
            sent
        );
        for invalid in [
            String::new(),
            "é".repeat(1000) + "x",
            "Title\0".into(),
            "Title\n".into(),
            "Title\u{85}".into(),
        ] {
            let mut bad = sent.clone();
            bad["changes"][0]["title"]["latex"] = invalid.into();
            assert!(passages(bad).is_err());
        }
        for which in ["was", "shown"] {
            let mut bad = sent.clone();
            bad["changes"][0]["title"][which]["end"] = "é".repeat(25).into();
            assert!(passages(bad).is_err());
        }
    }

    #[test]
    fn undoing_a_publication_with_passages_restores_the_previous_passages() {
        let (_account, lease) = account();
        let project = without_builds(fixture());
        let root = project.path();
        let first_record = record("<html>First published text.</html>");
        let first = publish_passages(root, &lease, &translated(root), &first_record);
        let source = files::read(root, "main.tex").unwrap().content;
        let mut second_record = first_record.clone();
        let mut change = first_record["changes"][0].clone();
        change["id"] = "1111111111111111".into();
        second_record["changes"]
            .as_array_mut()
            .unwrap()
            .push(change);
        let retranslated = prepare(root, "Translated paragraph.", "Retranslated paragraph.");
        let second = publish_passages(root, &lease, &retranslated, &second_record);
        assert_eq!(selected_text(root)["passages"], second_record);
        let change = second.publication.clone().unwrap();
        assert!(change.can_undo, "{:?}", change.reason);
        assert_eq!(
            change.previous_build_id.as_deref(),
            Some(first.build_id.as_str())
        );

        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &second.source_revision,
        )
        .unwrap();
        assert_eq!(files::read(root, "main.tex").unwrap().content, source);
        let selected = undone.selected.unwrap();
        assert_eq!(selected.build_id, first.build_id);
        assert!(selected.text_available);
        assert!(!selected.pdf_only);
        let text = selected_text(root);
        assert_eq!(text["buildId"], first.build_id.as_str());
        assert_eq!(text["passages"], first_record);
        set_account(None).unwrap();
    }

    /// Highlights the second file's sentence, as the Reader's annotation sync does.
    fn add_highlight(root: &Path) {
        reader_change::begin(root, reader_change::Kind::Annotations).unwrap();
        sync_highlight(root, None);
    }

    fn sync_highlight(root: &Path, note: Option<&str>) {
        let statuses = reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
                "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0, "note": note,
            }]),
        );
        assert_eq!(statuses, [("placed".to_string(), "applied".to_string())]);
        assert!(fs::read_to_string(root.join("results.tex"))
            .unwrap()
            .contains("\\PaperTokPassage{"));
    }

    /// The fixture with a composed version of the main file selected, and its record.
    fn composed_version(lease: &Session) -> (session_tests::Project, serde_json::Value) {
        let project = without_builds(fixture());
        let root = project.path();
        let sent = record("<html>Published text.</html>");
        publish_passages(root, lease, &translated(root), &sent);
        (project, sent)
    }

    #[test]
    fn a_control_in_a_note_keeps_the_accepted_passages_on_retry() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        reader_change::begin(root, reader_change::Kind::Annotations).unwrap();
        sync_highlight(root, Some("Check\u{7f}this."));
        let revision = source_state(root).unwrap().unwrap().revision;
        let compiler = reader_snapshot(root, root).unwrap();
        let carried = carried_passages(root, "main.tex").unwrap();
        let input = reader_input(root, compiler.path(), carried);
        let (pdf, retry) = build_for_reader(root, &compiler, None, "main.tex", &|| false).unwrap();
        assert!(pdf.success, "{}", pdf.log);
        assert!(retry.is_none(), "carried passages need no new conversion");
        let account = root.parent().unwrap();
        let text = reader_text(account, input, "main.tex", &revision, retry);
        let reader::Text::Passages(passages) = text else {
            panic!("Lost the accepted passages")
        };
        assert_eq!(serde_json::to_value(passages).unwrap(), sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_highlight_added_to_a_composed_version_keeps_its_reader_text() {
        let (_account, lease) = account();
        // A converted selection has no passages to keep.
        let project = fixture();
        assert!(carried_passages(project.path(), "main.tex")
            .unwrap()
            .is_none());

        let (project, sent) = composed_version(&lease);
        let root = project.path();
        // A build of the unchanged source keeps them too.
        let carried = carried_passages(root, "main.tex").unwrap().unwrap();
        assert_eq!(serde_json::to_value(carried).unwrap(), sent);
        add_highlight(root);
        let carried = carried_passages(root, "main.tex").unwrap();
        assert_eq!(serde_json::to_value(&carried).unwrap(), sent);
        // A build of another root document is another paper's text.
        assert!(carried_passages(root, "results.tex").unwrap().is_none());

        // The build that installs the mark saves the kept passages as its Reader text.
        let revision = source_state(root).unwrap().unwrap().revision;
        let account = root.parent().unwrap();
        let input = reader_input(root, root, carried);
        let text = reader_text(account, input, "main.tex", &revision, None);
        assert!(matches!(text, reader::Text::Passages(_)));
        let built =
            reader::persist(root, "main.tex", &revision, "import", None, &build(), text).unwrap();
        let shown =
            select_with_change(root, &lease, Some(&built.build_id), Some(&revision)).unwrap();
        assert!(shown.text_available);
        assert!(!shown.pdf_only);
        assert_eq!(selected_text(root)["passages"], sent);
        // A second highlight on top of that build keeps them again.
        add_second_highlight(root);
        let carried = carried_passages(root, "main.tex").unwrap().unwrap();
        assert_eq!(serde_json::to_value(carried).unwrap(), sent);
        set_account(None).unwrap();
    }

    /// Highlights the main file's sentence too, as the Reader's annotation sync does.
    fn add_second_highlight(root: &Path) {
        reader_change::begin(root, reader_change::Kind::Annotations).unwrap();
        let statuses = reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
                "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            }, {
                "id": "second", "quote": "Translated paragraph", "color": "yellow",
                "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            }]),
        );
        assert!(
            statuses.iter().all(|(_, status)| status == "applied"),
            "{statuses:?}"
        );
        assert!(fs::read_to_string(root.join("main.tex"))
            .unwrap()
            .contains("\\PaperTokPassage{"));
    }

    #[test]
    fn a_highlight_then_a_second_highlight_still_carries_the_passages() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        add_highlight(root);
        add_second_highlight(root);
        let carried = carried_passages(root, "main.tex").unwrap().unwrap();
        assert_eq!(serde_json::to_value(carried).unwrap(), sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_write_without_a_checkpoint_after_a_highlight_does_not_carry_the_passages() {
        let (_account, lease) = account();
        // Overleaf's sync, a live remote edit or an edit outside the app writes the source
        // and records no checkpoint, so the pending one still says "highlights only".
        for (case, path, content) in [
            ("the highlighted file", "results.tex", "Changed elsewhere."),
            ("another file", "main.tex", ""),
        ] {
            let (project, _) = composed_version(&lease);
            let root = project.path();
            add_highlight(root);
            assert!(carried_passages(root, "main.tex").unwrap().is_some());
            let file = files::read(root, path).unwrap();
            let content = if content.is_empty() {
                file.content
                    .replace("\\end{document}", "% remote\n\\end{document}")
            } else {
                content.to_string()
            };
            files::write(root, path, &content, &file.revision).unwrap();
            assert!(
                carried_passages(root, "main.tex").unwrap().is_none(),
                "{case}"
            );
        }
        // A highlight added after such a write does not make it a highlight.
        let (project, _) = composed_version(&lease);
        let root = project.path();
        add_highlight(root);
        let file = files::read(root, "main.tex").unwrap();
        let content = file
            .content
            .replace("\\end{document}", "% remote\n\\end{document}");
        files::write(root, "main.tex", &content, &file.revision).unwrap();
        add_second_highlight(root);
        assert!(carried_passages(root, "main.tex").unwrap().is_none());
        set_account(None).unwrap();
    }

    #[test]
    fn a_source_edit_after_a_composed_version_does_not_carry_its_passages() {
        let (_account, lease) = account();
        // An edit by hand: a source change.
        let (project, _) = composed_version(&lease);
        edit_by_hand(project.path());
        assert!(carried_passages(project.path(), "main.tex")
            .unwrap()
            .is_none());
        // A highlight and an edit by hand: a mixed change.
        let (project, _) = composed_version(&lease);
        add_highlight(project.path());
        edit_by_hand(project.path());
        assert!(carried_passages(project.path(), "main.tex")
            .unwrap()
            .is_none());
        // A source that moved without a recorded change.
        let (project, _) = composed_version(&lease);
        let file = files::read(project.path(), "results.tex").unwrap();
        files::write(
            project.path(),
            "results.tex",
            "Changed elsewhere.",
            &file.revision,
        )
        .unwrap();
        assert!(carried_passages(project.path(), "main.tex")
            .unwrap()
            .is_none());
        set_account(None).unwrap();
    }

    type Damage<'a> = &'a dyn Fn(&Path);

    #[test]
    fn an_unreadable_passages_record_is_nothing_to_carry() {
        let (_account, lease) = account();
        let store = |root: &Path| root.join(".research/papertok-reader");
        let record_of = move |root: &Path| {
            let id = reader::selected(root).unwrap().unwrap().build_id;
            store(root).join(format!("{id}.passages.json"))
        };
        let damages: [(&str, Damage); 4] = [
            ("a truncated record", &|root| {
                let path = record_of(root);
                let bytes = fs::read(&path).unwrap();
                fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();
            }),
            ("a deleted record", &|root| {
                fs::remove_file(record_of(root)).unwrap();
            }),
            ("a record naming a base that does not exist", &|root| {
                let path = record_of(root);
                let mut saved: serde_json::Value =
                    serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                saved["baseSha256"] = "0".repeat(64).into();
                fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
            }),
            ("a deleted base", &|root| {
                for entry in fs::read_dir(store(root)).unwrap() {
                    let path = entry.unwrap().path();
                    if path.to_string_lossy().ends_with(".base.json") {
                        fs::remove_file(path).unwrap();
                    }
                }
            }),
        ];
        for (case, damage) in damages {
            let (project, _) = composed_version(&lease);
            let root = project.path();
            add_highlight(root);
            damage(root);
            let carried = carried_passages(root, "main.tex");
            assert_eq!(carried.as_ref().map(Option::is_some), Ok(false), "{case}");
            // The Reader shows the damaged build as its PDF.
            assert!(reader::document(root, None).unwrap().is_none(), "{case}");
            assert!(reader::selected(root).unwrap().unwrap().pdf_only, "{case}");

            // The build converts the LaTeX, as when nothing was composed, and saves it.
            let account = root.parent().unwrap();
            let input = reader_input(root, root, carried.unwrap());
            let revision = source_state(root).unwrap().unwrap().revision;
            let text = reader_text(account, input, "main.tex", &revision, None);
            assert!(matches!(text, reader::Text::Converted(Ok(_))), "{case}");
            let built =
                reader::persist(root, "main.tex", &revision, "import", None, &build(), text)
                    .unwrap();
            let saved = serde_json::to_value(
                reader::document(root, Some(&built.build_id))
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            assert!(body_has(&saved, "Translated paragraph."), "{case}");
            assert!(saved.get("passages").is_none(), "{case}");
        }
        set_account(None).unwrap();
    }

    /// Saves and shows a Reader-native version, as earlier versions did.
    fn native_version(
        root: &Path,
        request_id: &str,
        previous_revision: &str,
        revision: &str,
        document: &serde_json::Value,
    ) -> ReaderBuild {
        files::private_dir(root).unwrap();
        files::private_dir(&root.join(".research")).unwrap();
        let previous = reader::saved_selection(root).unwrap();
        let saved = reader::earlier::native(root, revision, document.clone());
        let plan = PLAN.into();
        record_version(root, request_id, plan, previous, previous_revision, saved).unwrap()
    }

    #[test]
    fn undoing_a_latex_publication_keeps_native_edits_made_after_the_source_draft() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        fs::write(root.join("results.tex"), "Unpublished draft.").unwrap();
        let doc = serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]});
        let native = native_version(root, "my-edit", &"a".repeat(64), &"b".repeat(64), &doc);
        let published = accepted(root, &lease);
        let change = published.publication.unwrap();
        assert_eq!(
            change.previous_build_id.as_deref(),
            Some(native.build_id.as_str())
        );
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(undone.selected.unwrap().build_id, native.build_id);
        assert_eq!(selected_text(root)["native"], doc);
        assert_eq!(
            files::read(root, "results.tex").unwrap().content,
            "Second file, unchanged."
        );
    }

    #[test]
    fn a_version_after_a_native_one_and_its_undo_each_discard_the_previous_latex_preview() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let source = source_state(root).unwrap().unwrap();
        let preview = || persist_converted(root, &source.root_file, &source.revision, "import");
        let doc = serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]});
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let first = native_version(root, "first", &a, &b, &doc);
        let before_edit = reader::saved_selection(root).unwrap();
        let compiled = preview();
        let own = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(own.path().join(reader_source::MAIN), ORIGINAL).unwrap();
        let c = reader::source_revision(own.path(), reader_source::MAIN).unwrap();
        let saved = reader::persist_version(root, &c, own.path(), None, converted()).unwrap();
        let second =
            record_version(root, "second", PLAN.into(), before_edit.clone(), &b, saved).unwrap();
        assert!(before_edit.check_build_target(root).is_err());
        assert!(reader::pdf(root, Some(&compiled.build_id)).is_err());
        assert_eq!(
            reader::latest_compiled(root).unwrap().unwrap().build_id,
            second.build_id
        );
        let before_undo = reader::saved_selection(root).unwrap();
        let next = preview();
        let undone = undo_native(root, &lease, &second.publication.unwrap().change_id, &c).unwrap();
        assert!(before_undo.check_build_target(root).is_err());
        assert_eq!(undone.selected.unwrap().build_id, first.build_id);
        assert!(reader::pdf(root, Some(&next.build_id)).is_err());
        assert_eq!(
            reader::latest_compiled(root).unwrap().unwrap().build_id,
            first.build_id
        );
        assert!(source_state(root).unwrap().as_ref() == Some(&source));
    }

    #[test]
    fn a_native_version_of_a_paper_without_latex_is_replayed_undone_and_superseded() {
        let (_account, lease) = account();
        let parent = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = parent.path().join("pmc-paper-no-latex");
        let rev0 = "a".repeat(64);
        let rev1 = "b".repeat(64);
        let rev2 = "c".repeat(64);
        let doc1 = serde_json::json!({
            "abstract": [],
            "body": [{"t": "p", "children": [{"t": "text", "text": "Primera versión."}]}],
            "references": [],
            "notes": [],
            "conversionErrors": 0
        });
        let doc2 = serde_json::json!({
            "abstract": [],
            "body": [{"t": "p", "children": [{"t": "text", "text": "Segunda versión."}]}],
            "references": [],
            "notes": [],
            "conversionErrors": 0
        });

        let first = native_version(&root, "req-1", &rev0, &rev1, &doc1);
        assert_eq!(first.source, "reader");
        assert!(first.text_available);
        assert!(!first.pdf_only);
        assert!(!first.has_pdf);
        assert!(!has_source_project(&root));
        let first_change = first.publication.clone().unwrap();
        assert!(first_change.can_undo);

        // The request is answered from its receipt, and names one version only.
        let replay = retry_version(&root, &lease, "req-1", PLAN)
            .unwrap()
            .unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.metadata.build_id, first.build_id);
        assert!(retry_version(&root, &lease, "req-1", "other plan").is_err());

        // Second sequential Reader-native version stacks cleanly on top of the first.
        let second = native_version(&root, "req-2", &rev1, &rev2, &doc2);
        assert_ne!(second.build_id, first.build_id);
        let second_change = second.publication.clone().unwrap();
        assert!(second_change.can_undo);
        assert_eq!(
            second_change.previous_build_id.as_deref(),
            Some(first.build_id.as_str())
        );

        // Undo of second restores first Reader-native build without any LaTeX project.
        let undone2 = undo_native(&root, &lease, &second_change.change_id, &rev2).unwrap();
        assert!(undone2.project.is_none());
        assert_eq!(
            undone2
                .selected
                .as_ref()
                .map(|build| build.build_id.as_str()),
            Some(first.build_id.as_str())
        );
        assert_eq!(
            serde_json::to_value(reader::document(&root, None).unwrap().unwrap()).unwrap()
                ["native"],
            doc1
        );

        // Publishing while Original is selected (latest == first, selected == None) retains `first`
        // so Undo restores Original AND keeps `first` intact as latest.
        reader::original(&root).unwrap();
        let third = native_version(&root, "req-3", &rev0, &rev2, &doc2);
        let third_change = third.publication.unwrap();
        let undone3 = undo_native(&root, &lease, &third_change.change_id, &rev2).unwrap();
        assert!(undone3.selected.is_none());
        assert_eq!(
            undone3.latest.as_ref().map(|build| build.build_id.as_str()),
            Some(first.build_id.as_str())
        );
        assert_eq!(
            serde_json::to_value(
                reader::document(&root, Some(&first.build_id))
                    .unwrap()
                    .unwrap()
            )
            .unwrap()["native"],
            doc1
        );

        // Undo from first back to Original (using a fresh first build) clears selection cleanly.
        let fresh_root = parent.path().join("pmc-paper-undo-original");
        let only = native_version(&fresh_root, "req-only", &rev0, &rev1, &doc1);
        let only_change = only.publication.unwrap();
        let undone_only = undo_native(&fresh_root, &lease, &only_change.change_id, &rev1).unwrap();
        assert!(undone_only.selected.is_none());
        assert!(undone_only.project.is_none());
        assert!(reader::selected(&fresh_root).unwrap().is_none());

        // Idempotent replay of an already-undone native Undo succeeds while state matches before.reader.
        let replay_undo = undo_native(&fresh_root, &lease, &only_change.change_id, &rev1).unwrap();
        assert!(replay_undo.selected.is_none());

        // Once a newer build supersedes the undone state, replaying the old Undo is refused.
        let latex_build = build();
        let latex_rev = "d".repeat(64);
        let newer_latex = reader::persist(
            &fresh_root,
            "main.tex",
            &latex_rev,
            "arxiv",
            None,
            &latex_build,
            reader::Text::Converted(Err(reader_document::ConversionFailure {
                message: "pdf only".into(),
                template: true,
            })),
        )
        .unwrap();
        assert!(undo_native(&fresh_root, &lease, &only_change.change_id, &rev1).is_err());

        // A preview leaves Undo available until the user chooses the compilation in Reader.
        let superseded_root = parent.path().join("pmc-paper-superseded-by-latex");
        let native_live = native_version(&superseded_root, "req-live", &rev0, &rev1, &doc1);
        let live_change = native_live.publication.unwrap();
        fs::write(superseded_root.join("main.tex"), "Imported source").unwrap();
        let newer = reader::persist(
            &superseded_root,
            "main.tex",
            &reader::source_revision(&superseded_root, "main.tex").unwrap(),
            "arxiv",
            None,
            &latex_build,
            reader::Text::Converted(Err(reader_document::ConversionFailure {
                message: "pdf only".into(),
                template: true,
            })),
        )
        .unwrap();
        assert_ne!(newer.build_id, newer_latex.build_id);
        let selected_meta = reader::selected(&superseded_root).unwrap().unwrap();
        assert_eq!(
            selected_meta.publication.as_ref().map(|p| p.can_undo),
            Some(true)
        );
        reader::select(&superseded_root, Some(&newer.build_id)).unwrap();
        assert_eq!(
            reader_change::publication(&superseded_root, &selected_meta.build_id, &rev1)
                .unwrap()
                .map(|p| p.can_undo),
            Some(false)
        );
        assert!(undo_native(&superseded_root, &lease, &live_change.change_id, &rev1).is_err());
        assert_eq!(
            reader::latest(&superseded_root)
                .unwrap()
                .map(|b| b.build_id),
            Some(newer.build_id)
        );
        set_account(None).unwrap();
    }

    #[test]
    fn copy_project_hard_links_pdf_reference_pages_outside_the_publication_byte_limit() {
        let parent = source::Staging::new(&std::env::temp_dir()).unwrap();
        let from = parent.path().join("from");
        let to = parent.path().join("to");
        let pages = from.join(".research/papertok-reconstruction/pages");
        fs::create_dir_all(&pages).unwrap();
        fs::create_dir_all(&to).unwrap();
        fs::write(from.join("main.tex"), "\\documentclass{article}\n").unwrap();
        // Reference page exceeds the test byte limit, while normal history stays under it.
        fs::write(pages.join("page-0001.png"), vec![0xABu8; 4096]).unwrap();

        copy_project_with_limit(&from, &to, 512).unwrap();
        let src_page = pages.join("page-0001.png");
        let dst_page = to.join(".research/papertok-reconstruction/pages/page-0001.png");
        assert_eq!(fs::read(&dst_page).unwrap().len(), 4096);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                fs::metadata(&src_page).unwrap().ino(),
                fs::metadata(&dst_page).unwrap().ino()
            );
        }

        // Non-page files inside .research/ remain bounded by the publication byte limit.
        fs::write(from.join(".research/other-history.bin"), vec![0u8; 1024]).unwrap();
        let to_over = parent.path().join("to-over");
        fs::create_dir_all(&to_over).unwrap();
        assert!(copy_project_with_limit(&from, &to_over, 512)
            .unwrap_err()
            .contains("publication limit"));
    }
}
