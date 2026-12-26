//! Accepted agent versions compile off the live project. Source, history and the
//! selected Reader document become visible together only after every check succeeds.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
};

const RECEIPT: &str = ".research/papertok-reader-publication.json";
const CONFLICT: &str = "The paper changed after this version was prepared. Ask your agent to prepare it again from the current source; nothing was replaced.";
/// Why a version has no Reader text when the preflight verdict gave no detail.
const UNCONVERTIBLE: &str = "This paper's LaTeX template cannot be converted to Reader text.";

/// Request ids the reader cancelled. Only the publication of that request reads its id.
static CANCELLED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Asks the running publication of `request_id` to stop. It stops while it builds or
/// converts; once it is saving, it completes.
pub(super) fn cancel(request_id: &str) -> Result<()> {
    if request_id.is_empty() || request_id.len() > 256 || request_id.contains('\0') {
        return Err("This Reader version has no valid request identifier.".into());
    }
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

    /// A passages record `reader_passages::validate` refused, with its message. Nothing has
    /// been written, so the same version can be published without the record.
    fn passages_refused(message: String) -> Self {
        Self::new("passages_refused", message, None)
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

    /// A conversion that could not run to completion; one without readable text is blamed by
    /// `blame`.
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
#[derive(Clone, Copy, PartialEq)]
enum Step {
    /// The annotation source analysis, which refuses commands PaperTok cannot edit safely.
    Analysis,
    /// The PDF build, which the preflight does not try.
    Build,
    /// The conversion to Reader text.
    Conversion,
}

impl Step {
    /// The step a preflight reason says the source failed.
    fn failed(reason: Option<&str>) -> Option<Self> {
        match reason? {
            "source_unsupported" => Some(Self::Analysis),
            "template_unsupported" => Some(Self::Conversion),
            _ => None,
        }
    }
}

type Publication<T> = std::result::Result<T, PublicationError>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectRequest {
    request_id: String,
    expected_root_file: String,
    edits: Vec<PlannedReplacement>,
    // Parse the record during publication so malformed passages return passages_refused.
    passages: Option<serde_json::Value>,
    passages_fallback: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeRequest {
    request_id: String,
    expected_source_revision: String,
    expected_base: Option<reader::NativeBase>,
    next_revision: String,
    document: serde_json::Value,
}

struct Record {
    value: serde_json::Value,
    fallback: bool,
}

/// A publication either replayed an acknowledged request or saved a new version.
struct Published {
    composed: bool,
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
    pub composed: bool,
    pub unplaced_annotations: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlannedReplacement {
    pub path: String,
    pub expected_revision: String,
    pub old_text: String,
    pub new_text: String,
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
    writes: Vec<EditorFile>,
}

/// The plan a request id stands for: its root file and replacements. A passages record only
/// says how the Reader shows the result, so it takes no part: a repeat is answered with the
/// first build whatever record it carries.
fn request_hash(request_id: &str, document: &str, edits: &[PlannedReplacement]) -> Result<String> {
    if request_id.is_empty() || request_id.len() > 256 || request_id.contains('\0') {
        return Err("This Reader version has no valid request identifier.".into());
    }
    if document.is_empty() || document.len() > 1024 || document.contains('\0') {
        return Err("This Reader version has no valid root source file.".into());
    }
    Ok(digest(&checked_plan(document, edits)?))
}

pub(super) fn checked_plan(document: &str, edits: &[PlannedReplacement]) -> Result<Vec<u8>> {
    if edits.is_empty() || edits.len() > 1024 {
        return Err("A Reader version needs between one and 1,024 source replacements.".into());
    }
    let size = edits.iter().try_fold(0usize, |total, edit| {
        if edit.path.len() > 1024
            || edit.expected_revision.len() != 64
            || edit.old_text.len() > TEXT_LIMIT
            || edit.new_text.len() > TEXT_LIMIT
        {
            return None;
        }
        let next = total
            .saturating_add(edit.path.len())
            .saturating_add(edit.expected_revision.len())
            .saturating_add(edit.old_text.len())
            .saturating_add(edit.new_text.len());
        (next <= 2 * TEXT_LIMIT).then_some(next)
    });
    if size.is_none() {
        return Err(
            "This Reader version contains an invalid or oversized source replacement.".into(),
        );
    }
    let bytes = serde_json::to_vec(&(document, edits)).map_err(|error| error.to_string())?;
    if bytes.len() > 2 * TEXT_LIMIT {
        return Err("This Reader version is too large to publish in one operation.".into());
    }
    Ok(bytes)
}

pub(super) fn unlinked(root: &Path) -> Result<()> {
    if lattice_core::overleaf::project_link(root)?.is_some() {
        return Err("This paper's source is linked to Overleaf, so PaperTok does not change it from the Reader: that would change collaborators' files.".into());
    }
    Ok(())
}

fn retry(root: &Path, request_id: &str, plan_hash: &str) -> Publication<Option<Published>> {
    files::validate_tree(root)?;
    let path = root.join(RECEIPT);
    if !path.exists() {
        return Ok(None);
    }
    // The receipt only stops one request from applying twice, and the expected source
    // revisions refuse that too, so an unreadable receipt counts as none. A successful
    // publication overwrites it.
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
    // Selection validates the saved PDF, and its text when it has any, with their hashes. Retrying
    // an acknowledged write never reapplies its source replacements.
    Ok(Some(Published {
        composed: latest.text_available && reader::passages(root, &receipt.build_id)??.is_some(),
        metadata: reader::select(root, Some(&receipt.build_id))?,
        replayed: true,
        unplaced_annotations,
    }))
}

/// Whether a replacement may target this file. Preparing a version checks it too, so the agent
/// learns before offering what publication would refuse.
pub(super) fn check_target(root: &Path, path: &str) -> Result<()> {
    if path == reader_annotations::SUPPORT {
        return Err("Edit personal notes in the Reader, not its generated support file.".into());
    }
    reconstruction::require_editable(root, path)
}

pub(super) fn replacements<T>(
    root: &Path,
    edits: &[PlannedReplacement],
    mut collect: impl FnMut(EditorFile, &str, &[(usize, usize, &str)]) -> T,
) -> Publication<Vec<T>> {
    let mut by_path: BTreeMap<&str, Vec<&PlannedReplacement>> = BTreeMap::new();
    for edit in edits {
        if edit.old_text.is_empty()
            || edit.old_text.len() > TEXT_LIMIT
            || edit.new_text.len() > TEXT_LIMIT
            || edit.old_text.contains('\0')
            || edit.new_text.contains('\0')
        {
            return Err(String::from(
                "A proposed source replacement is empty, binary or too large.",
            )
            .into());
        }
        check_target(root, &edit.path)?;
        by_path.entry(&edit.path).or_default().push(edit);
    }
    let mut writes = Vec::new();
    for (path, changes) in by_path {
        let file = files::read(root, path)?;
        let mut ranges = Vec::new();
        for edit in changes {
            if edit.expected_revision != file.revision {
                return Err(PublicationError::conflict());
            }
            let start = file
                .content
                .find(&edit.old_text)
                .ok_or_else(PublicationError::conflict)?;
            // Search again one character after the first match, including overlap.
            let after_first = start + file.content[start..].chars().next().unwrap().len_utf8();
            if file.content[after_first..].contains(&edit.old_text) {
                return Err(String::from("A proposed passage appears more than once. Ask your agent to identify its exact source context.").into());
            }
            ranges.push((start, start + edit.old_text.len(), edit.new_text.as_str()));
        }
        ranges.sort_by_key(|range| range.0);
        if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
            return Err(String::from(
                "Proposed source replacements overlap. Ask your agent to prepare them again.",
            )
            .into());
        }
        let mut content = file.content.clone();
        for &(start, end, replacement) in ranges.iter().rev() {
            content.replace_range(start..end, replacement);
        }
        if content.len() > TEXT_LIMIT {
            return Err(
                String::from("The proposed source file exceeds the 8 MB editor limit.").into(),
            );
        }
        writes.push(collect(
            EditorFile {
                path: path.into(),
                content,
                revision: file.revision,
            },
            &file.content,
            &ranges,
        ));
    }
    Ok(writes)
}

/// Stages a copy of the source with the replacements applied. Checking that copy against the
/// saved Reader annotations is the caller's, so a refusal can be blamed with the lock released;
/// `finish` checks it again before anything is saved.
fn prepare(root: &Path, document: &str, edits: &[PlannedReplacement]) -> Publication<Prepared> {
    unlinked(root)?;
    let before = source_state(root)?.ok_or_else(PublicationError::conflict)?;
    if before.root_file != document {
        return Err(PublicationError::conflict());
    }
    let writes = replacements(root, edits, |file, _, _| file)?;
    let source = source::Staging::new(
        root.parent()
            .ok_or_else(|| String::from("Missing account folder"))?,
    )?;
    source::copy_folder(root, source.path())?;
    for file in &writes {
        fs::write(files::safe_file(source.path(), &file.path)?, &file.content)
            .map_err(|error| error.to_string())?;
    }
    let revision = reader::source_revision(source.path(), document)?;
    Ok(Prepared {
        source,
        before,
        revision,
        annotations_revision: reader_annotations::snapshot_revision(root)?,
        writes,
    })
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
    files::validate_tree(from)?;
    let mut bytes = 0u64;
    let mut entries = 0usize;
    for entry in walkdir::WalkDir::new(from).follow_links(false) {
        let entry = entry.map_err(|error| error.to_string())?;
        let relative = entry
            .path()
            .strip_prefix(from)
            .map_err(|error| error.to_string())?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        entries += 1;
        if entry.file_type().is_symlink()
            || (!entry.file_type().is_dir() && !entry.file_type().is_file())
        {
            return Err("The editor project contains a symbolic link or special file.".into());
        }
        if entries > 250_000 {
            return Err("The editor project's private history contains too many files to publish this version.".into());
        }
        let target = to.join(relative);
        if entry.file_type().is_dir() {
            files::private_dir(&target)?;
        } else {
            bytes =
                bytes.saturating_add(entry.metadata().map_err(|error| error.to_string())?.len());
            if bytes > 16 * PROJECT_LIMIT {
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

fn finish(
    root: &Path,
    lease: &Session,
    prepared: &Prepared,
    request_id: &str,
    plan_hash: &str,
    build: &Build,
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
    for file in &prepared.writes {
        files::write(candidate.path(), &file.path, &file.content, &file.revision)?;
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

pub(super) fn publish(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    request: ProjectRequest,
) -> Publication<ReaderPublication> {
    let request_id = request.request_id.as_str();
    let passages = request.passages.map(|value| Record {
        value,
        fallback: request.passages_fallback.unwrap_or_default(),
    });
    let watch = Watch::new(request_id);
    let Published {
        metadata,
        replayed,
        composed,
        unplaced_annotations,
    } = publish_project(
        lease,
        || root(app, &lease.uid, paper_key),
        |revision| reader_preflight::known(&lease.uid, paper_key, revision),
        Proposal {
            request_id,
            document: &request.expected_root_file,
            edits: &request.edits,
        },
        passages,
        &|| watch.cancelled(),
        &|stage| {
            let _ = app.emit(
                "editor-reader-publication-progress",
                serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"requestId":request_id,"stage":stage}),
            );
        },
    )?;
    if !replayed {
        library::record_activity(app, lease, paper_key);
        let _ = app.emit(
            "editor-project-changed",
            serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"sourceWrite":true}),
        );
    }
    let _ = app.emit(
        "editor-reader-opened",
        serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"buildId":metadata.build_id}),
    );
    reader_change::emit(app, lease, paper_key, &metadata, false);
    Ok(ReaderPublication {
        build: metadata,
        composed,
        unplaced_annotations,
    })
}

/// A step the edited copy failed is the paper's fault only when the paper fails it without the
/// change: then this is `Some` with what TeX or the analysis said, and otherwise `None`, the
/// change's fault. `known` is the preflight verdict for the source before the change, which
/// settles the analysis and, when it reached it, the conversion. It says nothing of the PDF
/// build. What it does not settle is checked once on that source. A check that cannot decide
/// leaves the change to blame, and a cancel cancels.
fn blame(
    lease: &Session,
    root: &Path,
    prepared: &Prepared,
    document: &str,
    step: Step,
    known: Option<reader_preflight::Preflight>,
    stop: &dyn Fn() -> bool,
) -> Publication<Option<Option<String>>> {
    if stop() {
        return Err(PublicationError::cancelled());
    }
    let failed = known.as_ref().and_then(|known| Step::failed(known.reason));
    let paper = match known {
        Some(known) if step != Step::Build && failed == Some(step) => Some(known.detail),
        Some(known) if step != Step::Build && known.convertible => None,
        // The conversion is only tried on a source the analysis accepted.
        Some(_) if step == Step::Analysis && failed == Some(Step::Conversion) => None,
        _ => base_fails(lease, root, prepared, document, step, stop),
    };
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
    document: &str,
    step: Step,
    stop: &dyn Fn() -> bool,
) -> Option<Option<String>> {
    let base = {
        let _guard = lease.lock().ok()?;
        let base = source::Staging::new(root.parent()?).ok()?;
        source::copy_folder(root, base.path()).ok()?;
        let revision = reader::source_revision(base.path(), document).ok()?;
        (revision == prepared.before.revision).then_some(base)?
    };
    match step {
        Step::Analysis => match reader_annotations::check_source(base.path(), document) {
            Err(reader_annotations::Refusal::Source(detail)) => Some(Some(detail)),
            _ => None,
        },
        Step::Build => compile::build(base.path(), document, stop)
            .ok()
            .filter(|build| !build.success)
            .map(|build| compile::tex_error(&build.log)),
        // Drawings take time and decide nothing: one that is missing never fails a conversion.
        Step::Conversion => {
            match reader_latex::convert(base.path(), document, &reader_latex::NoDrawings, stop) {
                Err(failure) if failure.template => Some(Some(failure.message)),
                _ => None,
            }
        }
    }
}

/// The edits a request makes to the project that `document` heads.
struct Proposal<'a> {
    request_id: &'a str,
    document: &'a str,
    edits: &'a [PlannedReplacement],
}

/// Publication without the app's events. `root` resolves the project folder and
/// runs under the operations lock. `known` returns the remembered preflight verdict
/// for a source revision. `progress` hears each stage as it begins: `compiling`,
/// `converting`, then `saving`. `stop` cancels the publication until `saving` begins.
/// A record must extend the selected text even when it is only a fallback. A repeated
/// request is answered from its receipt whatever record it carries.
fn publish_project(
    lease: &Session,
    root: impl FnOnce() -> Result<PathBuf>,
    known: impl FnOnce(&str) -> Option<reader_preflight::Preflight>,
    proposal: Proposal,
    passages: Option<Record>,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&'static str),
) -> Publication<Published> {
    let Proposal {
        request_id,
        document,
        edits,
    } = proposal;
    let plan_hash = request_hash(request_id, document, edits)?;
    lease.check()?;
    let _compile = COMPILES.lock().map_err(|_| {
        String::from("A prior build stopped unexpectedly. Restart PaperTok before compiling again.")
    })?;
    let fallback = passages.as_ref().is_some_and(|record| record.fallback);
    let (root, passages, prepared, analysis) = {
        let _guard = lease.lock()?;
        let root = root()?;
        unlinked(&root)?;
        if let Some(replayed) = lease.commit(|| Ok(retry(&root, request_id, &plan_hash)))?? {
            return Ok(replayed);
        }
        let passages = passages
            .map(|record| passages_record(record.value))
            .transpose()?;
        let prepared = prepare(&root, document, edits)?;
        if let Some(passages) = &passages {
            extends_shown(&root, &prepared.before, passages)?;
        }
        let analysis = reader_annotations::check_current(&root, prepared.source.path(), document);
        (root, passages, prepared, analysis)
    };
    let unplaced_annotations = match analysis {
        Ok(unplaced) => unplaced,
        Err(reader_annotations::Refusal::Source(detail)) => {
            let known = known(&prepared.before.revision);
            let paper = blame(
                lease,
                &root,
                &prepared,
                document,
                Step::Analysis,
                known,
                stop,
            )?;
            return Err(match paper {
                Some(paper) => PublicationError::source_unsupported(paper),
                None => PublicationError::change_failed(Some(detail)),
            });
        }
        Err(reader_annotations::Refusal::Other(message)) => return Err(message.into()),
    };
    let compiler = source::Staging::new(
        root.parent()
            .ok_or_else(|| String::from("Missing account folder"))?,
    )?;
    source::copy_folder(prepared.source.path(), compiler.path())?;
    if stop() {
        return Err(PublicationError::cancelled());
    }
    progress("compiling");
    let build =
        compile::build(compiler.path(), document, stop).map_err(PublicationError::compiler)?;
    lease.check()?;
    if !build.success {
        let known = known(&prepared.before.revision);
        let paper = blame(lease, &root, &prepared, document, Step::Build, known, stop)?;
        return Err(match paper {
            Some(paper) => PublicationError::paper_does_not_build(paper),
            None => PublicationError::build_failed(&build.log),
        });
    }
    let text = match passages {
        Some(record) if !fallback => reader::Text::Passages(record),
        fallback => convert(lease, &root, &prepared, known, fallback, stop, progress)?,
    };
    let composed = matches!(text, reader::Text::Passages(_));
    if stop() {
        return Err(PublicationError::cancelled());
    }
    progress("saving");
    let metadata = {
        let _guard = lease.lock()?;
        // Check that the source has not moved before checking the Reader selection, so a
        // concurrent edit answers `conflict` rather than `passages_refused`.
        if let reader::Text::Passages(passages) = &text {
            unchanged(&root, &prepared)?;
            extends_shown(&root, &prepared.before, passages)?;
        }
        finish(
            &root, lease, &prepared, request_id, &plan_hash, &build, text,
        )?
    };
    // `finish` checks the copy again against the same source and saved highlights, so the
    // count from the first check still holds.
    Ok(Published {
        metadata,
        composed,
        replayed: false,
        unplaced_annotations,
    })
}

/// The passages record a publication carries, as the frontend sent it, parsed and checked.
fn passages_record(value: serde_json::Value) -> Publication<reader_passages::Passages> {
    let passages = serde_json::from_value(value).map_err(|error| {
        PublicationError::passages_refused(format!("The accepted passages are malformed: {error}"))
    })?;
    reader_passages::validate(&passages).map_err(PublicationError::passages_refused)?;
    Ok(passages)
}

/// A record may be a version's Reader text only when it extends the text the Reader shows
/// over the source as it is before the publication's edits: with nothing selected, no build
/// at all and only annotations since the original arXiv import, the Original with one change.
/// With a composed build selected whose source only highlights and notes have changed since,
/// it must extend that build's record by one change.
/// Otherwise the Reader could show the record without a change the PDF has, and the
/// publication is refused before anything is written.
fn extends_shown(
    root: &Path,
    current: &SourceState,
    passages: &reader_passages::Passages,
) -> Publication<()> {
    let document = &current.root_file;
    let extends = carried_passages(root, document).and_then(|shown| match shown {
        Some(shown) => Ok(reader_passages::extends(&shown, passages)),
        None if passages.changes.len() == 1 && !reader::has_build(root)? => {
            let Some(original) = history::original_reader_revision(root, document)? else {
                return Ok(false);
            };
            reader_change::no_applied_change(root, current, &original)
        }
        None => Ok(false),
    });
    match extends {
        Ok(true) => Ok(()),
        Ok(false) | Err(_) => Err(PublicationError::passages_refused(
            "The accepted passages do not extend the Reader text of the version shown.".into(),
        )),
    }
}

/// With a checked fallback, the cause of a conversion failure cannot change the
/// result. Skip the extra conversion of the original that would assign blame.
fn convert(
    lease: &Session,
    root: &Path,
    prepared: &Prepared,
    known: impl FnOnce(&str) -> Option<reader_preflight::Preflight>,
    fallback: Option<reader_passages::Passages>,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&'static str),
) -> Publication<reader::Text> {
    let document = &prepared.before.root_file;
    let known = known(&prepared.before.revision);
    let unconvertible = known
        .as_ref()
        .filter(|known| Step::failed(known.reason) == Some(Step::Conversion))
        .map(|known| known.detail.clone().unwrap_or_else(|| UNCONVERTIBLE.into()));
    let reason = if let Some(reason) = unconvertible {
        reason
    } else {
        if stop() {
            return Err(PublicationError::cancelled());
        }
        progress("converting");
        let account = root
            .parent()
            .ok_or_else(|| String::from("Missing account folder"))?;
        let source = prepared.source.path();
        match reader_conversions::convert(account, source, document, &prepared.revision, stop) {
            Ok(converted) => return Ok(reader::Text::Converted(Ok(converted))),
            Err(failure) if failure.message == compile::CANCELLED => {
                return Err(PublicationError::cancelled())
            }
            Err(failure) if fallback.is_some() => failure.message,
            Err(failure) if failure.template => {
                let paper = blame(
                    lease,
                    root,
                    prepared,
                    document,
                    Step::Conversion,
                    known,
                    stop,
                )?;
                match paper {
                    // The paper does not convert without the change either.
                    Some(_) => failure.message,
                    None => return Err(PublicationError::change_failed(Some(failure.message))),
                }
            }
            Err(failure) => return Err(PublicationError::conversion(failure)),
        }
    };
    Ok(match fallback {
        Some(record) => reader::Text::Passages(record),
        None => reader::Text::Converted(Err(reader_document::ConversionFailure {
            message: reason,
            template: true,
        })),
    })
}

/// Attaching text leaves the source transaction, its receipt and annotation placement intact.
/// Recovery must cover every difference from the original checkpoint. The caller plans
/// from complete editor_reader_original_units at this same sourceRevision. Attachment
/// checks the revision and record shape but cannot prove that coverage.
pub(super) fn attach(
    root: &Path,
    lease: &Session,
    build_id: &str,
    revision: &str,
    value: serde_json::Value,
) -> Publication<ReaderBuild> {
    let passages = passages_record(value)?;
    let before = reader_change::guard(root)?;
    if passages.changes.len() != 1 || history::arxiv_original(root)?.is_none() {
        return Err(PublicationError::passages_refused(
            "Recovery needs one change from the original arXiv source.".into(),
        ));
    }
    reader::require_current_build(root, Some(build_id), revision)
        .map_err(|_| PublicationError::conflict())?;
    let candidate = source::Staging::new(
        root.parent()
            .ok_or_else(|| "Missing account folder".to_string())?,
    )?;
    copy_project(root, candidate.path())?;
    let (metadata, changed) = reader::attach(candidate.path(), build_id, passages)?;
    if changed {
        exchange_unchanged(root, lease, candidate.path(), &before)?;
    } else {
        lease.check()?;
    }
    Ok(metadata)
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

fn valid_hex_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn native_plan_hash(
    request_id: &str,
    expected_source_revision: &str,
    expected_base: Option<&reader::NativeBase>,
    next_revision: &str,
) -> Result<String> {
    if request_id.is_empty() || request_id.len() > 256 || request_id.contains('\0') {
        return Err("This Reader version has no valid request identifier.".into());
    }
    if !valid_hex_id(expected_source_revision) || !valid_hex_id(next_revision) {
        return Err("This Reader version has an invalid revision hash.".into());
    }
    let plan = (
        reader::READER_NATIVE_ROOT,
        expected_source_revision,
        next_revision,
    );
    // Keep receipts from earlier versions valid for requests without a build ID.
    let bytes = match expected_base {
        Some(reader::NativeBase::Saved(id) | reader::NativeBase::Original(Some(id)))
            if !valid_hex_id(id) =>
        {
            return Err("This Reader version has an invalid build ID.".into())
        }
        Some(base) => serde_json::to_vec(&(plan, base)),
        None => serde_json::to_vec(&plan),
    }
    .map_err(|error| error.to_string())?;
    Ok(digest(&bytes))
}

/// Persists and selects a complete Reader-native My version directly from structured FullText.
/// Requires neither a LaTeX project nor compilation, and records an Undo checkpoint.
pub(super) fn publish_native(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    request: NativeRequest,
) -> Publication<ReaderPublication> {
    let published = {
        let _guard = lease.lock()?;
        let root = root(app, &lease.uid, paper_key)?;
        let published = publish_native_at(
            &root,
            lease,
            &request.request_id,
            &request.expected_source_revision,
            request.expected_base.as_ref(),
            &request.next_revision,
            request.document,
        )?;
        if !published.replayed {
            library::record_activity(app, lease, paper_key);
        }
        published
    };
    let metadata = published.metadata;
    let _ = app.emit(
        "editor-reader-opened",
        serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"buildId":metadata.build_id}),
    );
    reader_change::emit(app, lease, paper_key, &metadata, false);
    Ok(ReaderPublication {
        build: metadata,
        composed: false,
        unplaced_annotations: 0,
    })
}

fn publish_native_at(
    root: &Path,
    lease: &Session,
    request_id: &str,
    expected_source_revision: &str,
    expected_base: Option<&reader::NativeBase>,
    next_revision: &str,
    document: serde_json::Value,
) -> Publication<Published> {
    let plan_hash = native_plan_hash(
        request_id,
        expected_source_revision,
        expected_base,
        next_revision,
    )?;
    lease.commit(|| {
        files::private_dir(root)?;
        files::private_dir(&root.join(".research"))
    })?;
    files::validate_tree(root)?;
    let receipt_path = root.join(RECEIPT);
    if receipt_path.exists() {
        if let Some(receipt) = files::read_bytes(&receipt_path, 4096)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
        {
            if receipt.request_id == request_id {
                if receipt.plan_hash != plan_hash {
                    return Err(String::from(
                        "This Reader request was already used for a different version.",
                    )
                    .into());
                }
                let latest = reader::latest(root)?.ok_or_else(PublicationError::already_added)?;
                if latest.build_id != receipt.build_id || latest.source != "reader" {
                    return Err(PublicationError::already_added());
                }
                let selected = lease.commit(|| reader::select(root, Some(&receipt.build_id)))?;
                return Ok(Published {
                    composed: false,
                    metadata: selected,
                    replayed: true,
                    unplaced_annotations: 0,
                });
            }
        }
    }
    reader_source::ensure_clean(root)
        .map_err(|message| PublicationError::new("conflict", message, None))?;
    let previous = reader::saved_selection(root)?;
    if !previous.matches_native_base(expected_source_revision, expected_base) {
        return Err(PublicationError::conflict());
    }
    let metadata = lease.commit(|| {
        let saved = reader::persist_native(root, next_revision, document)?;
        // Record the Undo checkpoint before `select` prunes older builds so the previous native
        // build remains retained on disk for Undo.
        reader_change::published_native(root, previous, expected_source_revision, &saved)?;
        let selected = reader::select(root, Some(&saved.build_id))?;
        let receipt = serde_json::to_vec(&Receipt {
            request_id: request_id.into(),
            plan_hash,
            build_id: selected.build_id.clone(),
        })
        .map_err(|error| error.to_string())?;
        history::atomic_write(&receipt_path, &receipt)?;
        reader::selected(root)?.ok_or_else(|| CONFLICT.into())
    })?;
    Ok(Published {
        composed: false,
        metadata,
        replayed: false,
        unplaced_annotations: 0,
    })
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

    const ORIGINAL: &str = "\\documentclass{article}\n\\begin{document}\nOriginal paragraph.\n\\input{results}\n\\end{document}";

    fn fixture() -> session_tests::Project {
        fixture_with(session_tests::Project::new(), |_| {})
    }

    /// The fixture in `project`, with `setup` run on it before its first history capture and
    /// Reader build.
    fn fixture_with(
        project: session_tests::Project,
        setup: impl FnOnce(&Path),
    ) -> session_tests::Project {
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
        setup(project.path());
        let kind = fs::read_to_string(project.path().join(".research/papertok-source")).unwrap();
        history::capture(
            project.path(),
            if kind == "arxiv" {
                history::ARXIV_ORIGINAL
            } else {
                "Imported source"
            },
        )
        .unwrap();
        let revision = reader::source_revision(project.path(), "main.tex").unwrap();
        let saved = reader::persist(
            project.path(),
            "main.tex",
            &revision,
            &kind,
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        reader::select(project.path(), Some(&saved.build_id)).unwrap();
        project
    }

    fn edit(root: &Path) -> Vec<PlannedReplacement> {
        vec![PlannedReplacement {
            path: "main.tex".into(),
            expected_revision: files::read(root, "main.tex").unwrap().revision,
            old_text: "Original paragraph.".into(),
            new_text: "Translated paragraph.".into(),
        }]
    }

    fn build() -> Build {
        Build {
            success: true,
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
        let edits = edit(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let hash = request_hash("undo-offer", "main.tex", &edits).unwrap();
        let metadata = finish(
            root,
            &lease,
            &prepared,
            "undo-offer",
            &hash,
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
        let edits = edit(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let hash = request_hash("undo-offer", "main.tex", &edits).unwrap();
        finish(
            root,
            lease,
            &prepared,
            "undo-offer",
            &hash,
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

        let edits = edit(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let hash = request_hash("figures", "main.tex", &edits).unwrap();
        let after = b"%PDF-1.7\nfigure after";
        let published = finish(
            root,
            &lease,
            &prepared,
            "figures",
            &hash,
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
        let unselected = reader::persist(
            root,
            "main.tex",
            &prior.source_revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        let edits = edit(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let hash = request_hash("cold-comparison", "main.tex", &edits).unwrap();
        let updated = reader_conversions::Conversion::paragraph("New text with an explanation.");
        let published = finish(
            root,
            &lease,
            &prepared,
            "cold-comparison",
            &hash,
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
        let built = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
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
            reader::persist(
                root,
                &state.root_file,
                &state.revision,
                "import",
                None,
                &build(),
                reader::Text::Converted(converted()),
            )
            .unwrap()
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
        let built = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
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
        let built = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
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
        let edits = edit(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let path = root.join(".research/papertok-reader-annotations.json");
        let mut state: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        state["paperId"] = "different-paper".into();
        fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
        let before = tree(root);
        let hash = request_hash("annotation-conflict", "main.tex", &edits).unwrap();
        assert!(finish(
            root,
            &lease,
            &prepared,
            "annotation-conflict",
            &hash,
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
            let built = reader::persist(
                root,
                "main.tex",
                &revision,
                "import",
                None,
                &build(),
                reader::Text::Converted(converted()),
            )
            .unwrap();
            let published = select_with_change(root, &lease, Some(&built.build_id), None).unwrap();
            let change = published.publication.unwrap();
            assert!(!change.can_undo);
            assert!(change.reason.unwrap().contains("saved notes or highlights"));
            let before = tree(root);
            assert!(undo_project(root, &lease, "paper-1", &change.change_id, &revision).is_err());
            assert_eq!(tree(root), before);
        }
    }

    /// A failed PDF build, or a conversion the change broke, never reaches `finish`; the
    /// `publish_project` tests show that it leaves the project as it was.
    #[test]
    fn an_invalid_reader_document_never_changes_source_or_selection_and_retries_once() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let edits = edit(root);
        let plan_hash = request_hash("reply-1", "main.tex", &edits).unwrap();
        let before = tree(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let mut invalid = converted().ok().unwrap();
        invalid.document.full_text["body"] = serde_json::json!([]);
        assert!(finish(
            root,
            &lease,
            &prepared,
            "reply-1",
            &plan_hash,
            &build(),
            reader::Text::Converted(Ok(invalid))
        )
        .is_err());
        assert_eq!(tree(root), before);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        let saved = finish(
            root,
            &lease,
            &prepared,
            "reply-1",
            &plan_hash,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
        let source = fs::read_to_string(root.join("main.tex")).unwrap();
        assert_eq!(source.matches("Translated paragraph.").count(), 1);
        assert!(!source.contains("Original paragraph."));
        assert!(!saved.stale);
        let replay = retry(root, "reply-1", &plan_hash).unwrap().unwrap();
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
        let edits = edit(root);
        let plan_hash = request_hash("reply-unsaved", "main.tex", &edits).unwrap();
        let before = tree(root);
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        // Each newline doubles when the text is stored as JSON, which then exceeds the limit.
        let text = "\n".repeat(reader_document::DOCUMENT_LIMIT as usize / 2);
        let oversized = reader_conversions::Conversion::paragraph(&text);
        oversized.document.validate().unwrap();
        let error = finish(
            root,
            &lease,
            &prepared,
            "reply-unsaved",
            &plan_hash,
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
            let prepared = prepare(root, "main.tex", &edit(root)).unwrap();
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
                let prepared = prepare(root, "main.tex", &edit(root)).unwrap();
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
                "hash",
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
        let prepared = prepare(root, "main.tex", &edit(root)).unwrap();
        let before = tree(root);
        set_account(None).unwrap();
        set_account(Some("another-reader-account".into())).unwrap();
        set_account(Some("reader-publication-test".into())).unwrap();
        assert!(finish(
            root,
            &lease,
            &prepared,
            "old-reply",
            "hash",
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
    fn all_replacements_are_resolved_against_one_snapshot_before_any_source_write() {
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let mut edits = edit(root);
        edits.push(PlannedReplacement {
            path: "results.tex".into(),
            expected_revision: "stale".into(),
            old_text: "Second file".into(),
            new_text: "Other file".into(),
        });
        assert!(prepare(root, "main.tex", &edits).is_err());
        assert_eq!(tree(root), before);

        let mut edits = edit(root);
        edits.push(PlannedReplacement {
            path: "main.tex".into(),
            expected_revision: edits[0].expected_revision.clone(),
            old_text: "paragraph.".into(),
            new_text: "overlapping".into(),
        });
        assert!(prepare(root, "main.tex", &edits).is_err());
        assert_eq!(tree(root), before);

        fs::write(root.join("results.tex"), "ababa repeated; repeated").unwrap();
        for old_text in ["aba", "repeated"] {
            let edits = vec![PlannedReplacement {
                path: "results.tex".into(),
                expected_revision: files::read(root, "results.tex").unwrap().revision,
                old_text: old_text.into(),
                new_text: "replacement".into(),
            }];
            assert!(prepare(root, "main.tex", &edits)
                .err()
                .unwrap()
                .message
                .contains("more than once"));
        }
    }

    #[test]
    fn multifile_replacements_preserve_untargeted_source_and_cannot_retarget_new_text() {
        let project = fixture();
        let root = project.path();
        let mut edits = edit(root);
        edits[0].new_text = "Translated paragraph with Original inside it.".into();
        edits.push(PlannedReplacement {
            path: "main.tex".into(),
            expected_revision: edits[0].expected_revision.clone(),
            old_text: "\\input{results}".into(),
            new_text: "\\input{results}\nAdded explanation.".into(),
        });
        edits.push(PlannedReplacement {
            path: "results.tex".into(),
            expected_revision: files::read(root, "results.tex").unwrap().revision,
            old_text: "Second file, unchanged.".into(),
            new_text: "Segundo fichero.".into(),
        });
        let prepared = prepare(root, "main.tex", &edits).unwrap();
        assert_eq!(fs::read_to_string(prepared.source.path().join("main.tex")).unwrap(),
            "\\documentclass{article}\n\\begin{document}\nTranslated paragraph with Original inside it.\n\\input{results}\nAdded explanation.\n\\end{document}");
        assert_eq!(
            fs::read_to_string(prepared.source.path().join("results.tex")).unwrap(),
            "Segundo fichero."
        );
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), ORIGINAL);
        assert_eq!(
            fs::read_to_string(root.join("results.tex")).unwrap(),
            "Second file, unchanged."
        );
    }

    #[test]
    fn publication_requests_are_bounded_before_serializing_the_complete_plan() {
        let project = fixture();
        let mut edits = edit(project.path());
        assert!(request_hash("reply-1", "main.tex", &edits).is_ok());
        assert!(request_hash("", "main.tex", &edits).is_err());
        assert!(request_hash("reply-1", "", &edits).is_err());
        assert!(request_hash("reply-1", &"x".repeat(1025), &edits).is_err());
        edits[0].expected_revision = "invalid revision".into();
        assert!(request_hash("reply-1", "main.tex", &edits).is_err());
        edits[0].expected_revision = files::read(project.path(), "main.tex").unwrap().revision;
        edits[0].new_text = "x".repeat(TEXT_LIMIT + 1);
        assert!(request_hash("reply-1", "main.tex", &edits).is_err());
    }

    fn publish_text(
        lease: &Session,
        root: &Path,
        new_text: &str,
    ) -> std::result::Result<ReaderBuild, PublicationError> {
        publish_known(lease, root, new_text, None)
    }

    /// Publishes with `known` as the preflight verdict for the source before the change.
    fn publish_known(
        lease: &Session,
        root: &Path,
        new_text: &str,
        known: Option<reader_preflight::Preflight>,
    ) -> std::result::Result<ReaderBuild, PublicationError> {
        let mut edits = edit(root);
        edits[0].new_text = new_text.into();
        let base = source_state(root).unwrap().unwrap().revision;
        publish_project(
            lease,
            || Ok(root.to_path_buf()),
            move |revision| known.filter(|_| revision == base),
            Proposal {
                request_id: "reply-error",
                document: "main.tex",
                edits: &edits,
            },
            None,
            &|| false,
            &|_| {},
        )
        .map(|published| published.metadata)
    }

    /// Publishes `new_text` with `stop` as the reader's cancel and `progress` as the
    /// stage listener.
    fn publish_watched(
        lease: &Session,
        root: &Path,
        new_text: &str,
        stop: &dyn Fn() -> bool,
        progress: &dyn Fn(&'static str),
    ) -> std::result::Result<Published, PublicationError> {
        let mut edits = edit(root);
        edits[0].new_text = new_text.into();
        publish_project(
            lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id: "reply-watched",
                document: "main.tex",
                edits: &edits,
            },
            None,
            stop,
            progress,
        )
    }

    const CANCELLED_MESSAGE: &str = "Adding this version was cancelled. My version is unchanged.";

    #[test]
    fn a_cancelled_publication_leaves_the_source_unchanged() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let stages = std::cell::RefCell::new(Vec::new());
        let error = publish_watched(&lease, root, "Translated paragraph.", &|| true, &|stage| {
            stages.borrow_mut().push(stage)
        })
        .err()
        .unwrap();
        assert_eq!(error.code, "cancelled", "{error:?}");
        assert_eq!(error.message, CANCELLED_MESSAGE);
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert!(!root.join(RECEIPT).exists());
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_cancel_after_saving_started_is_ignored() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let saving = std::cell::Cell::new(false);
        let published = publish_watched(
            &lease,
            root,
            "Translated paragraph.",
            &|| saving.get(),
            &|stage| saving.set(saving.get() || stage == "saving"),
        )
        .unwrap();
        assert!(saving.get());
        assert!(!published.replayed);
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(root.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt.build_id, published.metadata.build_id);
        set_account(None).unwrap();
    }

    #[test]
    fn a_publication_cancelled_while_compiling_stops_the_compiler() {
        let (_account, lease) = account();
        // Publication stages its copies beside the project, so this folder holds only
        // this test's files and processes.
        let parent = source::Staging::new(&std::env::temp_dir()).unwrap();
        let parent_path = platform::canonicalize(parent.path()).unwrap();
        let project = fixture_with(session_tests::Project::within(&parent_path), |_| {});
        let root = project.path();
        let before = tree(root);
        // About 15 seconds of pdflatex per pass, below the pass limit, so the build still
        // ends by itself if the cancel is not honoured.
        let slow = "Translated \\def\\slow{\\advance\\count255 by 1 \\ifnum\\count255<60000000 \\expandafter\\slow\\fi}\\count255=0 \\slow paragraph.";
        let compiling = std::cell::Cell::new(None::<std::time::Instant>);
        let started = std::time::Instant::now();
        let error = publish_watched(
            &lease,
            root,
            slow,
            &|| {
                compiling
                    .get()
                    .is_some_and(|at| at.elapsed() > Duration::from_millis(500))
            },
            &|stage| {
                if compiling.get().is_none() {
                    assert_eq!(stage, "compiling");
                    compiling.set(Some(std::time::Instant::now()));
                }
            },
        )
        .err()
        .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(error.code, "cancelled", "{error:?}");
        assert_eq!(error.message, CANCELLED_MESSAGE);
        assert!(elapsed < Duration::from_secs(8), "{elapsed:?}");
        #[cfg(unix)]
        {
            let running = std::process::Command::new("pgrep")
                .args(["-f", &parent_path.display().to_string()])
                .output()
                .unwrap();
            assert!(
                running.stdout.is_empty(),
                "{}",
                String::from_utf8_lossy(&running.stdout)
            );
        }
        // Only the project remains: every staged copy was removed.
        let left = fs::read_dir(&parent_path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(left, [platform::canonicalize(root).unwrap()]);
        assert!(!root.join(RECEIPT).exists());
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn stages_are_reported_in_order() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let edits = edit(root);
        let stages = std::cell::RefCell::new(Vec::new());
        let publish = || {
            publish_project(
                &lease,
                || Ok(root.to_path_buf()),
                |_| None,
                Proposal {
                    request_id: "reply-stages",
                    document: "main.tex",
                    edits: &edits,
                },
                None,
                &|| false,
                &|stage| stages.borrow_mut().push(stage),
            )
            .unwrap()
        };
        assert!(!publish().replayed);
        assert_eq!(*stages.borrow(), ["compiling", "converting", "saving"]);
        // A request answered from its receipt does no work to report.
        stages.borrow_mut().clear();
        assert!(publish().replayed);
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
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

    fn verdict(root: &Path, reason: Option<&'static str>) -> reader_preflight::Preflight {
        reader_preflight::Preflight {
            source_revision: source_state(root).unwrap().unwrap().revision,
            convertible: reason.is_none(),
            detail: None,
            reason,
        }
    }

    /// The fixture with an error of its own, so it never builds.
    fn never_built() -> session_tests::Project {
        let project = fixture();
        fs::write(
            project.path().join("main.tex"),
            ORIGINAL.replace(
                "\\begin{document}\n",
                "\\begin{document}\n\\undefinedcommandxyz\n",
            ),
        )
        .unwrap();
        project
    }

    #[test]
    fn a_change_to_a_paper_that_never_built_reports_paper_does_not_build() {
        let (_account, lease) = account();
        let project = never_built();
        let root = project.path();
        let before = tree(root);
        // The preflight never builds the PDF, so no verdict of it says that the paper does.
        for known in [
            None,
            Some(verdict(root, None)),
            Some(verdict(root, Some("template_unsupported"))),
            Some(verdict(root, Some("source_unsupported"))),
        ] {
            let error = publish_known(&lease, root, "Translated paragraph.", known)
                .err()
                .unwrap();
            assert_eq!(error.code, "paper_does_not_build", "{error:?}");
            assert_eq!(
                error.message,
                concat!(
                    "This paper's LaTeX source does not compile on ",
                    this_computer!(),
                    ". My version is unchanged."
                )
            );
            assert!(
                error
                    .detail
                    .as_deref()
                    .is_none_or(|detail| detail.contains("undefinedcommandxyz")),
                "{error:?}"
            );
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_change_that_breaks_a_building_paper_still_reports_build_failed() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        for known in [
            None,
            Some(verdict(root, None)),
            Some(verdict(root, Some("template_unsupported"))),
        ] {
            let error = publish_known(&lease, root, "\\undefinedcommandxyz", known)
                .err()
                .unwrap();
            assert_eq!(error.code, "build_failed", "{error:?}");
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_change_that_breaks_latex_reports_build_failed_with_the_tex_line() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let error = publish_text(&lease, root, "\\undefinedcommandxyz")
            .err()
            .unwrap();
        assert_eq!(error.code, "build_failed", "{error:?}");
        assert!(
            error
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("undefinedcommandxyz")),
            "{error:?}"
        );
        assert_eq!(files::read(root, "main.tex").unwrap().content, ORIGINAL);
        set_account(None).unwrap();
    }

    #[test]
    fn text_in_an_unset_script_reports_script_unsupported() {
        let (_account, lease) = account();
        let project = fixture();
        let error = publish_text(&lease, project.path(), "Мы").err().unwrap();
        assert_eq!(error.code, "script_unsupported", "{error:?}");
        set_account(None).unwrap();
    }

    /// What the converter says of a paper without a body.
    const NO_TEXT: &str = "no text the Reader can show";

    /// `text` that pdfTeX prints and the converter leaves out, since only pdfTeX has the
    /// command it asks for. Alone in the paper, it leaves the Reader no body to show.
    fn pdf_text(text: &str) -> String {
        format!("\\ifdefined\\pdftexversion {text}\\fi")
    }

    /// Leaves the original paragraph as the only text of the fixture's paper.
    fn keep_one_paragraph(root: &Path) {
        fs::write(root.join("results.tex"), "% Nothing.").unwrap();
    }

    /// Hides all the text of the fixture's paper from the converter, so it builds but never
    /// converts.
    fn hide_text(root: &Path) {
        let text = "Original paragraph.\n\\input{results}\n";
        fs::write(
            root.join("main.tex"),
            ORIGINAL.replace(text, &pdf_text(text)),
        )
        .unwrap();
    }

    fn never_converted() -> session_tests::Project {
        let project = fixture();
        hide_text(project.path());
        project
    }

    /// `published` is the change saved as a PDF without Reader text, selected, with the
    /// receipt of `request_id`.
    fn assert_pdf_only(root: &Path, published: &ReaderBuild, request_id: &str) {
        assert!(!published.text_available, "{:?}", published.reader_error);
        assert!(published.pdf_only);
        assert!(!published.stale);
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        assert_eq!(
            reader::selected(root).unwrap().unwrap().build_id,
            published.build_id
        );
        assert!(reader::pdf(root, Some(&published.build_id))
            .unwrap()
            .is_some());
        assert!(reader::document(root, Some(&published.build_id))
            .unwrap()
            .is_none());
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(root.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt.request_id, request_id);
        assert_eq!(receipt.build_id, published.build_id);
    }

    #[test]
    fn a_paper_that_cannot_convert_is_published_as_pdf_only() {
        let (_account, lease) = account();
        // Without a verdict, the paper is converted once without the change and fails too.
        let project = never_converted();
        let root = project.path();
        let published = publish_text(&lease, root, "Translated paragraph.").unwrap();
        assert_pdf_only(root, &published, "reply-error");
        assert!(
            published
                .reader_error
                .as_deref()
                .is_some_and(|error| error.contains(NO_TEXT)),
            "{:?}",
            published.reader_error
        );
        // A known verdict gives its own reason, or a fixed one when it has none.
        for detail in [None, Some("! Refused by the preflight.")] {
            let project = never_converted();
            let root = project.path();
            let known = reader_preflight::Preflight {
                detail: detail.map(String::from),
                ..verdict(root, Some("template_unsupported"))
            };
            let published =
                publish_known(&lease, root, "Translated paragraph.", Some(known)).unwrap();
            assert_pdf_only(root, &published, "reply-error");
            assert_eq!(
                published.reader_error.as_deref(),
                Some(detail.unwrap_or(UNCONVERTIBLE))
            );
        }
        set_account(None).unwrap();
    }

    #[test]
    fn assigning_blame_for_a_conversion_renders_no_drawing() {
        let (_account, lease) = account();
        let project = fixture_with(session_tests::Project::new(), |root| {
            let source = ORIGINAL.replace("{article}", "{article}\\usepackage{tikz}");
            fs::write(root.join("main.tex"), source).unwrap();
            let line = "\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}";
            fs::write(root.join("results.tex"), line).unwrap();
        });
        let root = project.path();
        let prepared = prepare(root, "main.tex", &edit(root)).unwrap();
        let step = Step::Conversion;
        let paper = blame(&lease, root, &prepared, "main.tex", step, None, &|| false).unwrap();
        assert_eq!(paper, None);
        assert!(!root.parent().unwrap().join(".reader-drawings").exists());
        set_account(None).unwrap();
    }

    #[test]
    fn a_known_unconvertible_paper_skips_the_conversion() {
        let (_account, lease) = account();
        // The paper converts, so the version would have text if the conversion ran.
        let project = fixture();
        let root = project.path();
        let edits = edit(root);
        let known = verdict(root, Some("template_unsupported"));
        let stages = std::cell::RefCell::new(Vec::new());
        let published = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            move |_| Some(known),
            Proposal {
                request_id: "reply-known",
                document: "main.tex",
                edits: &edits,
            },
            None,
            &|| false,
            &|stage| stages.borrow_mut().push(stage),
        )
        .unwrap();
        assert!(!published.replayed);
        assert_eq!(*stages.borrow(), ["compiling", "saving"]);
        assert_pdf_only(root, &published.metadata, "reply-known");
        assert_eq!(
            published.metadata.reader_error.as_deref(),
            Some(UNCONVERTIBLE)
        );
        // The verdict is trusted for a change that would not convert either.
        let project = fixture();
        let root = project.path();
        keep_one_paragraph(root);
        let known = verdict(root, Some("template_unsupported"));
        let changed = pdf_text("Translated paragraph.");
        let published = publish_known(&lease, root, &changed, Some(known)).unwrap();
        assert_pdf_only(root, &published, "reply-error");
        set_account(None).unwrap();
    }

    #[test]
    fn a_cancel_after_the_build_stops_a_known_unconvertible_publication() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let edits = edit(root);
        let known = verdict(root, Some("template_unsupported"));
        // The verdict is read once the PDF has built; the reader cancels then.
        let built = std::cell::Cell::new(false);
        let stages = std::cell::RefCell::new(Vec::new());
        let error = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            |_| {
                built.set(true);
                Some(known)
            },
            Proposal {
                request_id: "reply-known-cancel",
                document: "main.tex",
                edits: &edits,
            },
            None,
            &|| built.get(),
            &|stage| stages.borrow_mut().push(stage),
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "cancelled", "{error:?}");
        assert_eq!(*stages.borrow(), ["compiling"]);
        assert!(!root.join(RECEIPT).exists());
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_repeat_of_a_pdf_only_publication_is_answered_from_its_receipt() {
        let (_account, lease) = account();
        let project = never_converted();
        let root = project.path();
        let edits = edit(root);
        let stages = std::cell::RefCell::new(Vec::new());
        let publish = || {
            publish_project(
                &lease,
                || Ok(root.to_path_buf()),
                |_| None,
                Proposal {
                    request_id: "reply-pdf-only",
                    document: "main.tex",
                    edits: &edits,
                },
                None,
                &|| false,
                &|stage| stages.borrow_mut().push(stage),
            )
            .unwrap()
        };
        let first = publish();
        assert!(!first.replayed);
        assert_pdf_only(root, &first.metadata, "reply-pdf-only");
        let after = tree(root);
        stages.borrow_mut().clear();
        let again = publish();
        assert!(again.replayed);
        assert_eq!(again.metadata.build_id, first.metadata.build_id);
        assert!(!again.metadata.text_available);
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert_eq!(tree(root), after);
        set_account(None).unwrap();
    }

    #[test]
    fn undoing_a_pdf_only_publication_restores_source_and_selection() {
        let (_account, lease) = account();
        let project = never_converted();
        let root = project.path();
        let source = files::read(root, "main.tex").unwrap().content;
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let published = publish_text(&lease, root, "Translated paragraph.").unwrap();
        assert!(!published.text_available);
        let change = published.publication.clone().unwrap();
        assert!(change.can_undo);
        assert_eq!(change.previous_build_id.as_deref(), Some(prior.as_str()));
        let undone = undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(files::read(root, "main.tex").unwrap().content, source);
        let selected = undone.selected.unwrap();
        assert_eq!(selected.build_id, prior);
        assert!(selected.text_available);
        assert_eq!(reader::selected(root).unwrap().unwrap().build_id, prior);
        set_account(None).unwrap();
    }

    #[test]
    fn a_change_that_only_breaks_the_conversion_still_reports_build_failed() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        keep_one_paragraph(root);
        let before = tree(root);
        let changed = pdf_text("Translated paragraph.");
        for known in [None, Some(verdict(root, None))] {
            let error = publish_known(&lease, root, &changed, known).err().unwrap();
            assert_eq!(error.code, "build_failed", "{error:?}");
            assert_eq!(
                error.message,
                "The paper did not compile with this change. My version is unchanged."
            );
            assert!(
                error
                    .detail
                    .as_deref()
                    .is_some_and(|detail| detail.contains(NO_TEXT)),
                "{error:?}"
            );
            assert!(!root.join(RECEIPT).exists());
            assert_eq!(tree(root), before);
        }
        // A known verdict that the paper converts is trusted without converting it again.
        let project = never_converted();
        let root = project.path();
        let known = verdict(root, None);
        let error = publish_known(&lease, root, "Translated paragraph.", Some(known))
            .err()
            .unwrap();
        assert_eq!(error.code, "build_failed", "{error:?}");
        set_account(None).unwrap();
    }

    #[test]
    fn a_change_that_introduces_refused_commands_reports_build_failed() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        for (command, known) in [
            ("\\catcode`\\@=11", None),
            ("\\catcode`\\@=11", Some(verdict(root, None))),
            ("\\let\\papertokalias\\verb", None),
            ("\\csname relax\\endcsname", None),
            ("\\makeatletter", None),
        ] {
            let changed = format!("{command} Translated paragraph.");
            let error = publish_known(&lease, root, &changed, known).err().unwrap();
            assert_eq!(error.code, "build_failed", "{command}: {error:?}");
            assert_eq!(
                error.message,
                "The paper did not compile with this change. My version is unchanged."
            );
            assert!(error.detail.is_some(), "{command}: {error:?}");
            assert!(!root.join(RECEIPT).exists());
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_changed_source_reports_conflict() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let mut edits = edit(root);
        edits[0].expected_revision = "0".repeat(64);
        let error = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id: "reply-conflict",
                document: "main.tex",
                edits: &edits,
            },
            None,
            &|| false,
            &|_| {},
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "conflict", "{error:?}");
        assert_eq!(error.message, CONFLICT);
        set_account(None).unwrap();
    }

    #[test]
    fn a_damaged_receipt_does_not_block_a_publication() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        fs::write(root.join(RECEIPT), b"{not a receipt").unwrap();
        let saved = publish_text(&lease, root, "Translated paragraph.").unwrap();
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(root.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt.request_id, "reply-error");
        assert_eq!(receipt.build_id, saved.build_id);
        set_account(None).unwrap();
    }

    #[test]
    fn a_repeat_after_the_paper_changed_says_it_was_already_added() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let edits = edit(root);
        let publish = || {
            publish_project(
                &lease,
                || Ok(root.to_path_buf()),
                |_| None,
                Proposal {
                    request_id: "reply-repeat",
                    document: "main.tex",
                    edits: &edits,
                },
                None,
                &|| false,
                &|_| {},
            )
        };
        publish().unwrap();
        let changed = files::read(root, "main.tex")
            .unwrap()
            .content
            .replace("Translated paragraph.", "Edited again by hand.");
        fs::write(root.join("main.tex"), &changed).unwrap();
        let before = tree(root);
        let error = publish().err().unwrap();
        assert_eq!(error.code, "already_added", "{error:?}");
        assert_eq!(
            error.message,
            "This version was already added to My version. The paper has changed since; nothing was replaced again."
        );
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_source_the_analysis_refuses_reports_source_unsupported() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let source = ORIGINAL.replace(
            "\\begin{document}\n",
            "\\begin{document}\n\\catcode`\\@=11\n",
        );
        fs::write(root.join("main.tex"), &source).unwrap();
        let known = verdict(root, Some("source_unsupported"));
        for known in [None, Some(known)] {
            let error = publish_known(&lease, root, "Translated paragraph.", known.clone())
                .err()
                .unwrap();
            assert_eq!(error.code, "source_unsupported", "{error:?}");
            // Analysed once without the change, the paper says why itself.
            assert!(
                known.is_some()
                    || error
                        .detail
                        .as_deref()
                        .is_some_and(|detail| detail.contains("catcode")),
                "{error:?}"
            );
            assert_eq!(files::read(root, "main.tex").unwrap().content, source);
            assert!(!root.join(RECEIPT).exists());
        }
        // A known verdict is trusted without analysing the paper again.
        let project = fixture();
        let root = project.path();
        let known = verdict(root, Some("source_unsupported"));
        let error = publish_known(
            &lease,
            root,
            "\\catcode`\\@=11 Translated paragraph.",
            Some(known),
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "source_unsupported", "{error:?}");
        set_account(None).unwrap();
    }

    #[test]
    fn a_paper_with_closed_blocks_and_an_inline_bibliography_is_published() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let source = ORIGINAL
            .replace(
                "\\begin{document}\n",
                concat!(
                    "\\makeatletter\n\\let\\papertok@old\\relax\n\\makeatother\n",
                    "\\begin{document}\n",
                ),
            )
            .replace(
                "\\end{document}",
                concat!(
                    "\\begin{thebibliography}{9}\n",
                    "\\makeatletter\n",
                    "\\providecommand \\@cleanlink [0]{\\catcode `\\%12\\relax}\n",
                    "\\let\\inner@list\\@empty\n",
                    "\\bibitem{key} A.~Author, Title in the references (2020).\n",
                    "\\end{thebibliography}\n\n",
                    "A paragraph after the references.\n",
                    "\\end{document}",
                ),
            );
        fs::write(root.join("main.tex"), &source).unwrap();
        publish_text(&lease, root, "Translated paragraph.").unwrap();
        assert_eq!(
            files::read(root, "main.tex").unwrap().content,
            source.replace("Original paragraph.", "Translated paragraph.")
        );
        set_account(None).unwrap();
    }

    #[test]
    fn an_annotation_state_the_reader_can_fix_reports_other() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let path = root.join(".research/papertok-reader-annotations.json");
        let mut state: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        state["hasVerifiedSnapshot"] = false.into();
        fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
        let before = tree(root);
        let error = publish_text(&lease, root, "Translated paragraph.")
            .err()
            .unwrap();
        assert_eq!(error.code, "other", "{error:?}");
        assert_eq!(tree(root), before);
        assert!(!root.join(RECEIPT).exists());
        set_account(None).unwrap();
    }

    /// The fixture with two highlights: one on the second file's sentence, placed in the
    /// source, and one that spans two paragraphs, which is never placed automatically.
    fn highlighted() -> session_tests::Project {
        fixture_with(session_tests::Project::new(), |root| {
            let row = |id: &str, quote: &str| {
                serde_json::json!({
                    "id": id, "quote": quote, "color": "yellow", "kind": "user",
                    "level": "full-text", "language": "en", "sectionId": "body",
                    "paragraphIndex": 0,
                })
            };
            let mut across = row("across", "Original paragraph");
            across["endParagraphIndex"] = 1.into();
            across["endQuote"] = "Second file".into();
            let statuses = reader_annotations::sync_for_tests(
                root,
                serde_json::json!([row("placed", "Second file, unchanged"), across]),
            );
            assert_eq!(
                statuses,
                [
                    ("across".to_string(), "needs-placement".to_string()),
                    ("placed".to_string(), "applied".to_string()),
                ]
            );
        })
    }

    /// Publishes `edits` under `request_id`, without a preflight verdict.
    fn publish_edits(
        lease: &Session,
        root: &Path,
        request_id: &str,
        edits: &[PlannedReplacement],
    ) -> Publication<Published> {
        publish_project(
            lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id,
                document: "main.tex",
                edits,
            },
            None,
            &|| false,
            &|_| {},
        )
    }

    #[test]
    fn a_version_is_added_without_a_highlight_that_has_no_place_and_can_be_undone() {
        let (_account, lease) = account();
        let project = highlighted();
        let root = project.path();
        let marked = fs::read_to_string(root.join("results.tex")).unwrap();
        assert!(marked.contains("\\PaperTokPassage{"), "{marked}");
        let before = fs::read_to_string(root.join("main.tex")).unwrap();
        let edits = edit(root);

        let published = publish_edits(&lease, root, "left-out", &edits).unwrap();
        assert!(!published.replayed);
        assert_eq!(published.unplaced_annotations, 1);
        assert_eq!(
            fs::read_to_string(root.join("results.tex")).unwrap(),
            marked
        );
        assert!(fs::read_to_string(root.join("main.tex"))
            .unwrap()
            .contains("Translated paragraph."));
        let build_id = published.metadata.build_id.clone();
        let source_revision = published.metadata.source_revision.clone();
        let change_id = published
            .metadata
            .publication
            .as_ref()
            .unwrap()
            .change_id
            .clone();
        let answer = serde_json::to_value(ReaderPublication {
            build: published.metadata,
            composed: published.composed,
            unplaced_annotations: published.unplaced_annotations,
        })
        .unwrap();
        assert_eq!(answer["unplacedAnnotations"], 1);
        assert_eq!(answer["composed"], false);
        assert_eq!(answer["buildId"], build_id);
        assert!(answer.get("build").is_none());

        // A repeat of the same request is answered from its receipt with the same count.
        let replay = publish_edits(&lease, root, "left-out", &edits).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.unplaced_annotations, 1);

        undo_project(root, &lease, "paper-1", &change_id, &source_revision).unwrap();
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), before);
        assert_eq!(
            fs::read_to_string(root.join("results.tex")).unwrap(),
            marked
        );
        set_account(None).unwrap();
    }

    #[test]
    fn a_version_that_removes_a_placed_highlight_mark_is_refused_and_changes_nothing() {
        let (_account, lease) = account();
        let project = highlighted();
        let root = project.path();
        let results = files::read(root, "results.tex").unwrap();
        let edits = vec![PlannedReplacement {
            path: "results.tex".into(),
            expected_revision: results.revision,
            old_text: results.content,
            new_text: "Second file, unchanged.".into(),
        }];
        let before = tree(root);
        let error = publish_edits(&lease, root, "drops-mark", &edits)
            .err()
            .unwrap();
        assert_eq!(error.code, "other", "{error:?}");
        assert_eq!(tree(root), before);
        assert!(!root.join(RECEIPT).exists());
        set_account(None).unwrap();
    }

    #[test]
    fn a_version_of_a_source_with_a_damaged_mark_is_refused_and_changes_nothing() {
        let (_account, lease) = account();
        let project = highlighted();
        let root = project.path();
        let results = fs::read_to_string(root.join("results.tex")).unwrap();
        let start = results.find("\\PaperTokPassage{").unwrap();
        let mark = &results[start..];
        // The same mark copied into the main file: a highlight marked twice.
        let main = fs::read_to_string(root.join("main.tex")).unwrap();
        fs::write(
            root.join("main.tex"),
            main.replace("\\end{document}", &format!("{mark}\n\\end{{document}}")),
        )
        .unwrap();
        let before = tree(root);
        let error = publish_edits(&lease, root, "damaged", &edit(root))
            .err()
            .unwrap();
        assert_eq!(error.code, "other", "{error:?}");
        assert_eq!(tree(root), before);
        assert!(!root.join(RECEIPT).exists());
        set_account(None).unwrap();
    }

    #[test]
    fn publication_preserves_current_private_metadata_history_and_annotation_ownership() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let annotation_state =
            fs::read(root.join(".research/papertok-reader-annotations.json")).unwrap();
        let prepared = prepare(root, "main.tex", &edit(root)).unwrap();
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
            "hash",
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
        let built = reader::persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(),
            reader::Text::Converted(converted()),
        )
        .unwrap();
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

    /// A passages record as the frontend sends it, with `document` as the published text.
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

    /// `record` with one more accepted change, `id`, after its own.
    fn extended(record: &serde_json::Value, id: &str) -> serde_json::Value {
        let mut next = record.clone();
        let mut change = record["changes"][0].clone();
        change["id"] = id.into();
        change["operations"][0]["latex"] = format!("Change {id}.").into();
        next["changes"].as_array_mut().unwrap().push(change);
        next
    }

    /// `project` without any Reader build, as a paper is before its first version.
    fn without_builds(project: session_tests::Project) -> session_tests::Project {
        fs::remove_dir_all(project.path().join(".research/papertok-reader")).unwrap();
        project
    }

    /// The replacement of `old_text` with `new_text` in the main file.
    fn replace(root: &Path, old_text: &str, new_text: &str) -> Vec<PlannedReplacement> {
        vec![PlannedReplacement {
            path: "main.tex".into(),
            expected_revision: files::read(root, "main.tex").unwrap().revision,
            old_text: old_text.into(),
            new_text: new_text.into(),
        }]
    }

    /// Publishes `edits` under `request_id` with `record` as its passages, if any, without a
    /// preflight verdict, and records each stage in `stages`.
    fn publish_composed(
        lease: &Session,
        root: &Path,
        request_id: &str,
        edits: &[PlannedReplacement],
        record: Option<&serde_json::Value>,
        stages: &std::cell::RefCell<Vec<&'static str>>,
    ) -> Publication<Published> {
        publish_project(
            lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id,
                document: "main.tex",
                edits,
            },
            record.cloned().map(|value| Record {
                value,
                fallback: false,
            }),
            &|| false,
            &|stage| stages.borrow_mut().push(stage),
        )
    }

    /// The selected build's Reader text as the frontend reads it.
    fn selected_text(root: &Path) -> serde_json::Value {
        serde_json::to_value(reader::document(root, None).unwrap().unwrap()).unwrap()
    }

    #[test]
    fn title_only_changes_bound_latex_and_both_readings_and_keep_old_records_valid() {
        let mut sent = record("Original.");
        let old = passages_record(sent.clone()).unwrap();
        assert_eq!(serde_json::to_value(old).unwrap(), sent);
        sent["changes"][0]["operations"] = serde_json::json!([]);
        assert!(passages_record(sent.clone()).is_err());
        let reading = serde_json::json!({"letters":24,"start":"é".repeat(24),"end":"é".repeat(24)});
        sent["changes"][0]["title"] =
            serde_json::json!({"latex":"é".repeat(1000),"was":reading,"shown":reading});
        assert_eq!(
            serde_json::to_value(passages_record(sent.clone()).unwrap()).unwrap(),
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
            assert!(passages_record(bad).is_err());
        }
        for which in ["was", "shown"] {
            let mut bad = sent.clone();
            bad["changes"][0]["title"][which]["end"] = "é".repeat(25).into();
            assert!(passages_record(bad).is_err());
        }
    }

    fn recovery_project(refuses_conversion: bool) -> session_tests::Project {
        fixture_with(session_tests::Project::new(), |root| {
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            if refuses_conversion {
                hide_text(root);
            }
        })
    }

    #[test]
    fn attaching_requires_the_original_arxiv_checkpoint() {
        let (_account, lease) = account();
        let project = never_converted();
        let root = project.path();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        let built = publish_edits(&lease, root, "missing-original", &edit(root))
            .unwrap()
            .metadata;
        assert!(built.pdf_only);
        let before = tree(root);
        let error = attach(
            root,
            &lease,
            &built.build_id,
            &built.source_revision,
            record("Original."),
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "passages_refused");
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_first_record_requires_the_original_arxiv_checkpoint() {
        let (_account, lease) = account();
        for fallback in [false, true] {
            for arxiv in [false, true] {
                let project = without_builds(if arxiv {
                    recovery_project(true)
                } else {
                    fixture()
                });
                let root = project.path();
                let before = tree(root);
                let result = publish_project(
                    &lease,
                    || Ok(root.into()),
                    |_| None,
                    Proposal {
                        request_id: "first",
                        document: "main.tex",
                        edits: &edit(root),
                    },
                    Some(Record {
                        value: record("Original."),
                        fallback,
                    }),
                    &|| false,
                    &|_| {},
                );
                if arxiv {
                    assert!(result.unwrap().composed);
                } else {
                    assert_eq!(result.err().unwrap().code, "passages_refused");
                    assert_eq!(tree(root), before);
                }
            }
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_first_record_refuses_an_uncheckpointed_disk_edit_without_writing() {
        let (_account, lease) = account();
        for fallback in [false, true] {
            let project = without_builds(recovery_project(true));
            let root = project.path();
            fs::write(root.join("results.tex"), "Outside edit.").unwrap();
            let before = tree(root);
            let error = publish_project(
                &lease,
                || Ok(root.into()),
                |_| None,
                Proposal {
                    request_id: "first",
                    document: "main.tex",
                    edits: &edit(root),
                },
                Some(Record {
                    value: record("Original."),
                    fallback,
                }),
                &|| false,
                &|stage| panic!("Unexpected stage {stage}"),
            )
            .err()
            .unwrap();
            assert_eq!(error.code, "passages_refused");
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_fallback_record_must_include_pending_source_edits_before_any_build() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        edit_by_hand(root);
        let before = tree(root);
        let error = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id: "pending",
                document: "main.tex",
                edits: &edit(root),
            },
            Some(Record {
                value: record("Original."),
                fallback: true,
            }),
            &|| false,
            &|stage| panic!("Unexpected stage {stage}"),
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "passages_refused");
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn cancellation_during_conversion_never_saves_the_fallback() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        let before = tree(root);
        let stopped = std::cell::Cell::new(false);
        let error = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id: "cancel-fallback",
                document: "main.tex",
                edits: &edit(root),
            },
            Some(Record {
                value: record("Original."),
                fallback: true,
            }),
            &|| stopped.get(),
            &|stage| {
                assert_ne!(stage, "saving");
                stopped.set(stage == "converting");
            },
        )
        .err()
        .unwrap();
        assert!(stopped.get());
        assert_eq!(error.code, "cancelled");
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_non_template_conversion_failure_saves_the_fallback() {
        let (_account, lease) = account();

        let project = without_builds(fixture_with(session_tests::Project::new(), |root| {
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            fs::write(root.join("results.tex"), reader_conversions::growing_text()).unwrap();
        }));
        let root = project.path();
        let account = root.parent().unwrap();
        let revision = reader::source_revision(root, "main.tex").unwrap();
        let failure = reader_conversions::convert(account, root, "main.tex", &revision, &|| false)
            .err()
            .unwrap();
        assert!(!failure.template);
        let edits = edit(root);
        let sent = record("Original.");
        let saved = publish_project(
            &lease,
            || Ok(root.into()),
            |_| None,
            Proposal {
                request_id: "non-template",
                document: "main.tex",
                edits: &edits,
            },
            Some(Record {
                value: sent.clone(),
                fallback: true,
            }),
            &|| false,
            &|_| {},
        )
        .unwrap();
        assert!(saved.composed);
        assert_eq!(selected_text(root)["passages"], sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_fallback_record_is_saved_only_when_conversion_gives_no_text() {
        let (_account, lease) = account();
        for case in ["converted", "template", "change", "cached"] {
            let project = without_builds(if case == "change" {
                fixture_with(session_tests::Project::new(), |root| {
                    fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
                    keep_one_paragraph(root);
                })
            } else {
                recovery_project(case == "template")
            });
            let root = project.path();
            let mut edits = edit(root);
            if case == "change" {
                edits[0].new_text = pdf_text("Translated paragraph.");
            }
            let sent = record("Original.");
            let stages = std::cell::RefCell::new(Vec::new());
            let saved = publish_project(
                &lease,
                || Ok(root.to_path_buf()),
                |_| (case == "cached").then(|| verdict(root, Some("template_unsupported"))),
                Proposal {
                    request_id: case,
                    document: "main.tex",
                    edits: &edits,
                },
                Some(Record {
                    value: sent.clone(),
                    fallback: true,
                }),
                &|| false,
                &|stage| stages.borrow_mut().push(stage),
            )
            .unwrap();
            assert!(saved.metadata.text_available);
            assert_eq!(saved.composed, case != "converted");
            if case == "cached" {
                assert_eq!(*stages.borrow(), ["compiling", "saving"]);
            } else {
                assert_eq!(*stages.borrow(), ["compiling", "converting", "saving"]);
            }
            let text = selected_text(root);
            if saved.composed {
                assert_eq!(text["passages"], sent);
            } else {
                assert!(text.get("passages").is_none());
                assert!(body_has(&text, "Translated paragraph."));
            }
            let flagged = publish_project(
                &lease,
                || Ok(root.into()),
                |_| panic!(),
                Proposal {
                    request_id: case,
                    document: "main.tex",
                    edits: &edits,
                },
                Some(Record {
                    value: serde_json::json!({}),
                    fallback: true,
                }),
                &|| false,
                &|_| panic!(),
            )
            .unwrap();
            assert!(flagged.replayed);
            assert_eq!(flagged.composed, saved.composed);
            assert_eq!(flagged.metadata.build_id, saved.metadata.build_id);
            let replay = publish_composed(&lease, root, case, &edits, None, &stages).unwrap();
            assert!(replay.replayed);
            assert_eq!(replay.composed, saved.composed);
            assert_eq!(replay.metadata.build_id, saved.metadata.build_id);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn attaching_passages_keeps_the_receipt_highlights_and_undo() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        let stages = std::cell::RefCell::new(Vec::new());
        sync_highlight(root);
        let marked = files::read(root, "results.tex").unwrap().content;
        let edits = edit(root);
        let source = files::read(root, "main.tex").unwrap().content;
        // The verdict, since text the converter cannot read could not be highlighted either.
        let known = verdict(root, Some("template_unsupported"));
        let built = publish_known(&lease, root, &edits[0].new_text, Some(known)).unwrap();
        assert!(built.pdf_only);
        let id = &built.build_id;
        let revision = &built.source_revision;
        let change = built.publication.unwrap();
        let sent = record("Original.");
        let attached = attach(root, &lease, id, revision, sent.clone()).unwrap();
        for build in [
            attached,
            reader::latest(root).unwrap().unwrap(),
            reader::selected(root).unwrap().unwrap(),
        ] {
            assert!(build.text_available && !build.pdf_only && build.reader_error.is_none());
            assert_eq!(build.annotations_revision, built.annotations_revision);
            let publication = build.publication.unwrap();
            assert_eq!(publication.change_id, change.change_id);
            assert!(publication.can_undo);
        }
        assert_eq!(selected_text(root)["passages"], sent);
        assert!(carried_passages(root, "main.tex").unwrap().is_some());
        let before = tree(root);
        attach(root, &lease, id, revision, sent.clone()).unwrap();
        assert_eq!(tree(root), before);
        assert!(attach(root, &lease, id, revision, record("Different.")).is_err());
        assert_eq!(tree(root), before);
        let replay = publish_composed(&lease, root, "reply-error", &edits, None, &stages).unwrap();
        assert!(replay.replayed && replay.metadata.text_available && replay.composed);
        undo_project(root, &lease, "paper-1", &change.change_id, revision).unwrap();
        assert_eq!(files::read(root, "main.tex").unwrap().content, source);
        assert_eq!(files::read(root, "results.tex").unwrap().content, marked);
        set_account(None).unwrap();
    }

    #[test]
    fn attaching_to_a_pinned_selection_survives_the_next_undo() {
        let (_account, lease) = account();
        let project = recovery_project(false);
        let root = project.path();
        let revision = source_state(root).unwrap().unwrap().revision;
        let pdf = || {
            reader::persist(
                root,
                "main.tex",
                &revision,
                "arxiv",
                None,
                &build(),
                reader::Text::Converted(Err(reader_document::ConversionFailure {
                    message: "Template refused.".into(),
                    template: true,
                })),
            )
            .unwrap()
        };
        let selected = pdf();
        reader::select(root, Some(&selected.build_id)).unwrap();
        let latest = pdf();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        let sent = record("Original.");
        attach(root, &lease, &selected.build_id, &revision, sent.clone()).unwrap();
        assert_eq!(selected_text(root)["passages"], sent);
        assert!(reader::latest(root).unwrap().unwrap().pdf_only);
        attach(root, &lease, &latest.build_id, &revision, record("Latest.")).unwrap();
        assert_eq!(selected_text(root)["passages"], sent);
        let published = accepted(root, &lease);
        let change = published.publication.unwrap();
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &published.source_revision,
        )
        .unwrap();
        assert_eq!(selected_text(root)["passages"], sent);
        assert!(reader::latest(root).unwrap().unwrap().text_available);
        add_highlight(root);
        assert_eq!(
            serde_json::to_value(carried_passages(root, "main.tex").unwrap()).unwrap(),
            sent
        );
        set_account(None).unwrap();
    }

    #[test]
    fn refusing_attachment_preserves_every_file() {
        let (_account, lease) = account();
        let refuse = |root: &Path, id: &str, revision: &str, value| {
            let before = tree(root);
            assert!(attach(root, &lease, id, revision, value).is_err());
            assert_eq!(tree(root), before);
        };
        let project = recovery_project(false);
        let root = project.path();
        let converted = reader::selected(root).unwrap().unwrap();
        assert!(converted.text_available);
        refuse(
            root,
            &converted.build_id,
            &converted.source_revision,
            record("Original."),
        );
        let project = recovery_project(true);
        let root = project.path();
        let stages = std::cell::RefCell::new(Vec::new());
        let built = publish_composed(&lease, root, "plain", &edit(root), None, &stages)
            .unwrap()
            .metadata;
        assert!(built.pdf_only);
        let id = &built.build_id;
        let revision = &built.source_revision;
        let before = tree(root);
        let sent = record("Original.");
        let mut empty = sent.clone();
        empty["changes"] = serde_json::json!([]);
        for invalid in [empty, extended(&sent, "fedcba9876543210")] {
            let error = attach(root, &lease, id, revision, invalid).err().unwrap();
            assert_eq!(error.code, "passages_refused");
            assert_eq!(tree(root), before);
        }
        refuse(root, &"0".repeat(64), revision, record("Original."));
        refuse(root, id, &"0".repeat(64), record("Original."));
        let mut invalid = record("Original.");
        invalid["changes"][0]["operations"] = serde_json::json!([]);
        refuse(root, id, revision, invalid);
        // Fail after saving the shared base on the candidate.
        let blocked = root.join(format!(".research/papertok-reader/{id}.passages.json"));
        fs::create_dir(&blocked).unwrap();
        refuse(root, id, revision, record("Original."));
        fs::remove_dir(blocked).unwrap();
        let pdf = root.join(format!(".research/papertok-reader/{id}.pdf"));
        let bytes = fs::read(&pdf).unwrap();
        fs::write(&pdf, b"%PDF-altered").unwrap();
        refuse(root, id, revision, record("Original."));
        fs::write(pdf, bytes).unwrap();
        fs::write(root.join("results.tex"), "Edited again.").unwrap();
        refuse(root, id, revision, record("Original."));
        set_account(None).unwrap();
    }

    #[test]
    fn a_publication_with_passages_never_runs_the_conversion_and_has_reader_text() {
        let (_account, lease) = account();
        // Without passages this paper is published as a PDF only.
        let project = without_builds(recovery_project(true));
        let root = project.path();
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        let published =
            publish_composed(&lease, root, "composed", &edit(root), Some(&sent), &stages).unwrap();
        assert!(!published.replayed);
        assert_eq!(*stages.borrow(), ["compiling", "saving"]);
        let metadata = published.metadata;
        assert!(metadata.text_available);
        assert!(!metadata.pdf_only);
        assert!(
            metadata.reader_error.is_none(),
            "{:?}",
            metadata.reader_error
        );
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        assert_eq!(
            reader::selected(root).unwrap().unwrap().build_id,
            metadata.build_id
        );
        assert!(reader::pdf(root, Some(&metadata.build_id))
            .unwrap()
            .is_some());
        let text = selected_text(root);
        assert_eq!(text["buildId"], metadata.build_id.as_str());
        assert_eq!(text["passages"], sent);
        assert!(text.get("html").is_none());
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(root.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt.build_id, metadata.build_id);
        set_account(None).unwrap();
    }

    #[test]
    fn a_publication_with_passages_over_a_limit_is_refused_and_leaves_source_and_selection_untouched(
    ) {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let before = tree(root);
        let mut too_many = record("<html>Published text.</html>");
        let change = too_many["changes"][0].clone();
        too_many["changes"] = vec![change; 65].into();
        let mut insecure = record("<html>Published text.</html>");
        insecure["base"]["url"] = "http://arxiv.org/html/2401.00001".into();
        for (sent, message) in [
            (
                too_many,
                "A Reader version holds at most 64 accepted changes.",
            ),
            (insecure, "The published paper's address must use HTTPS."),
        ] {
            let stages = std::cell::RefCell::new(Vec::new());
            let error =
                publish_composed(&lease, root, "composed", &edit(root), Some(&sent), &stages)
                    .err()
                    .unwrap();
            assert_eq!(error.code, "passages_refused", "{error:?}");
            assert_eq!(error.message, message);
            assert_eq!(
                serde_json::to_value(&error).unwrap(),
                serde_json::json!({ "code": "passages_refused", "message": message })
            );
            assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
            assert_eq!(tree(root), before);
            assert!(!root.join(RECEIPT).exists());
            assert_eq!(reader::selected(root).unwrap().unwrap().build_id, prior);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn only_a_refused_passages_record_fails_as_passages_refused() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let sent = record("<html>Published text.</html>");
        let mut stale = edit(root);
        stale[0].expected_revision = "0".repeat(64);
        for (request_id, edits, record, code) in [
            ("", edit(root), None, "other"),
            ("", edit(root), Some(&sent), "other"),
            ("stale", stale.clone(), None, "conflict"),
            ("stale", stale, Some(&sent), "conflict"),
        ] {
            let stages = std::cell::RefCell::new(Vec::new());
            let error = publish_composed(&lease, root, request_id, &edits, record, &stages)
                .err()
                .unwrap();
            assert_eq!(
                error.code,
                code,
                "{request_id:?} {:?}: {error:?}",
                record.is_some()
            );
            assert_eq!(tree(root), before);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_malformed_passages_record_is_refused_as_passages_refused() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let prior = reader::selected(root).unwrap().unwrap().build_id;
        let before = tree(root);
        type Damage = Box<dyn Fn(&mut serde_json::Value)>;
        let malformed: [(&str, Damage); 6] = [
            (
                "an unknown field",
                Box::new(|sent| sent["changes"][0]["extra"] = true.into()),
            ),
            (
                "a negative count",
                Box::new(|sent| sent["changes"][0]["operations"][0]["head"] = (-1).into()),
            ),
            (
                "a number above u32",
                Box::new(|sent| {
                    sent["changes"][0]["operations"][0]["was"]["letters"] =
                        (u64::from(u32::MAX) + 1).into()
                }),
            ),
            (
                "a heading level above 255",
                Box::new(|sent| {
                    sent["changes"][0]["heading"] =
                        serde_json::json!({ "title": "T", "level": 256, "author": "A" })
                }),
            ),
            (
                "an operation without shown",
                Box::new(|sent| {
                    sent["changes"][0]["operations"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("shown");
                }),
            ),
            (
                "a record that is not an object",
                Box::new(|sent| *sent = "record".into()),
            ),
        ];
        for (case, damage) in malformed {
            let mut sent = record("<html>Published text.</html>");
            damage(&mut sent);
            let stages = std::cell::RefCell::new(Vec::new());
            let error =
                publish_composed(&lease, root, "malformed", &edit(root), Some(&sent), &stages)
                    .err()
                    .unwrap();
            assert_eq!(error.code, "passages_refused", "{case}: {error:?}");
            assert!(stages.borrow().is_empty(), "{case}");
            assert_eq!(tree(root), before, "{case}");
            assert_eq!(reader::selected(root).unwrap().unwrap().build_id, prior);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_repeat_of_a_publication_with_passages_is_answered_from_its_receipt() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(true));
        let root = project.path();
        let edits = edit(root);
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        let first = publish_composed(
            &lease,
            root,
            "composed-repeat",
            &edits,
            Some(&sent),
            &stages,
        )
        .unwrap();
        let after = tree(root);

        // The record takes no part in what the request did: the same edits are answered from
        // the receipt with the first build and its text, whatever record the repeat carries.
        let other = record("<html>Other published text.</html>");
        for record in [Some(&sent), Some(&other), None] {
            stages.borrow_mut().clear();
            let again =
                publish_composed(&lease, root, "composed-repeat", &edits, record, &stages).unwrap();
            assert!(again.replayed);
            assert_eq!(again.metadata.build_id, first.metadata.build_id);
            assert!(again.metadata.text_available);
            assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
            assert_eq!(tree(root), after);
            assert_eq!(selected_text(root)["passages"], sent);
        }

        // So is a repeat whose record is invalid or malformed.
        let mut insecure = sent.clone();
        insecure["base"]["url"] = "http://arxiv.org/html/2401.00001".into();
        let mut unknown = sent.clone();
        unknown["changes"][0]["extra"] = true.into();
        for record in [insecure, unknown, serde_json::json!("not a record")] {
            let again = publish_composed(
                &lease,
                root,
                "composed-repeat",
                &edits,
                Some(&record),
                &stages,
            )
            .unwrap();
            assert!(again.replayed);
            assert_eq!(again.metadata.build_id, first.metadata.build_id);
            assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
            assert_eq!(tree(root), after);
            assert_eq!(selected_text(root)["passages"], sent);
        }

        // Other edits under the same request id are another version.
        let mut changed = edits.clone();
        changed[0].new_text = "Another paragraph.".into();
        for record in [Some(&sent), None] {
            let error =
                publish_composed(&lease, root, "composed-repeat", &changed, record, &stages)
                    .err()
                    .unwrap();
            assert_eq!(error.code, "other", "{error:?}");
            assert_eq!(
                error.message,
                "This Reader request was already used for a different version."
            );
            assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
            assert_eq!(tree(root), after);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_repeat_with_passages_of_a_publication_without_them_is_answered_from_its_receipt() {
        let (_account, lease) = account();
        // Without passages this paper is published as a PDF only.
        let project = never_converted();
        let root = project.path();
        let edits = edit(root);
        let stages = std::cell::RefCell::new(Vec::new());
        let first = publish_composed(&lease, root, "plain-repeat", &edits, None, &stages).unwrap();
        assert!(first.metadata.pdf_only);
        let after = tree(root);
        stages.borrow_mut().clear();
        let sent = record("<html>Published text.</html>");
        let again =
            publish_composed(&lease, root, "plain-repeat", &edits, Some(&sent), &stages).unwrap();
        assert!(again.replayed);
        assert_eq!(again.metadata.build_id, first.metadata.build_id);
        assert!(again.metadata.pdf_only);
        assert!(!again.metadata.text_available);
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert_eq!(tree(root), after);
        assert!(reader::passages(root, &first.metadata.build_id)
            .unwrap()
            .unwrap()
            .is_none());
        set_account(None).unwrap();
    }

    /// Receipts written before passages records existed hold this hash, so their repeats are
    /// still answered.
    #[test]
    fn a_request_hash_is_the_one_receipts_already_hold() {
        let edits = vec![PlannedReplacement {
            path: "main.tex".into(),
            expected_revision: "a".repeat(64),
            old_text: "Original paragraph.".into(),
            new_text: "Translated paragraph.".into(),
        }];
        assert_eq!(
            request_hash("reply-1", "main.tex", &edits).unwrap(),
            "060bdb4d5583465c69fbfb206f90c6a9065f602eb4ee27907a7e03d44ae2ece2"
        );
    }

    #[test]
    fn undoing_a_publication_with_passages_restores_the_previous_passages() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        let stages = std::cell::RefCell::new(Vec::new());
        let first_record = record("<html>First published text.</html>");
        let first = publish_composed(
            &lease,
            root,
            "composed-first",
            &edit(root),
            Some(&first_record),
            &stages,
        )
        .unwrap()
        .metadata;
        let source = files::read(root, "main.tex").unwrap().content;
        let second_record = extended(&first_record, "1111111111111111");
        let second = publish_composed(
            &lease,
            root,
            "composed-second",
            &replace(root, "Translated paragraph.", "Retranslated paragraph."),
            Some(&second_record),
            &stages,
        )
        .unwrap()
        .metadata;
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
        sync_highlight(root);
    }

    fn sync_highlight(root: &Path) {
        let statuses = reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
                "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            }]),
        );
        assert_eq!(statuses, [("placed".to_string(), "applied".to_string())]);
        assert!(fs::read_to_string(root.join("results.tex"))
            .unwrap()
            .contains("\\PaperTokPassage{"));
    }

    /// The fixture with a composed version of the main file selected, and its record.
    fn composed_version(lease: &Session) -> (session_tests::Project, serde_json::Value) {
        let project = without_builds(recovery_project(false));
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        publish_composed(
            lease,
            project.path(),
            "composed",
            &edit(project.path()),
            Some(&sent),
            &stages,
        )
        .unwrap();
        (project, sent)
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
        let text = reader_text(account, input, "main.tex", &revision);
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
            let text = reader_text(account, input, "main.tex", &revision);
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

    /// Publishes the retranslation of the composed version's paragraph with `sent`, and
    /// asserts it is refused as `passages_refused` with nothing written.
    fn assert_extension_refused(lease: &Session, root: &Path, sent: &serde_json::Value) {
        let before = tree(root);
        let stages = std::cell::RefCell::new(Vec::new());
        let edits = replace(root, "Translated paragraph.", "Retranslated paragraph.");
        let error = publish_composed(lease, root, "next", &edits, Some(sent), &stages)
            .err()
            .unwrap();
        assert_eq!(error.code, "passages_refused", "{error:?}");
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert_eq!(tree(root), before);
    }

    #[test]
    fn a_record_over_the_original_is_refused_once_a_version_exists() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        // The reader chose the Original, but the source carries the composed version's change.
        reader::original(root).unwrap();
        assert!(reader::selected(root).unwrap().is_none());
        let mut over_original = record("<html>Published text.</html>");
        over_original["changes"][0]["id"] = "2222222222222222".into();
        assert_extension_refused(&lease, root, &over_original);
        assert_extension_refused(&lease, root, &extended(&sent, "2222222222222222"));
        set_account(None).unwrap();
    }

    #[test]
    fn a_record_over_a_composed_version_edited_since_is_refused() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        edit_by_hand(project.path());
        assert_extension_refused(&lease, project.path(), &extended(&sent, "2222222222222222"));
        // A write that records no checkpoint, after a highlight.
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        add_highlight(root);
        let file = files::read(root, "results.tex").unwrap();
        files::write(root, "results.tex", "Changed elsewhere.", &file.revision).unwrap();
        assert_extension_refused(&lease, root, &extended(&sent, "2222222222222222"));
        set_account(None).unwrap();
    }

    #[test]
    fn a_record_extending_a_highlighted_composed_version_is_accepted() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        add_highlight(root);
        let next = extended(&sent, "2222222222222222");
        let stages = std::cell::RefCell::new(Vec::new());
        let edits = replace(root, "Translated paragraph.", "Retranslated paragraph.");
        let published =
            publish_composed(&lease, root, "next", &edits, Some(&next), &stages).unwrap();
        assert_eq!(*stages.borrow(), ["compiling", "saving"]);
        assert!(published.metadata.text_available);
        assert_eq!(selected_text(root)["passages"], next);
        set_account(None).unwrap();
    }

    #[test]
    fn a_record_over_a_converted_or_pdf_only_version_is_refused() {
        let (_account, lease) = account();
        // The fixture's selected build has converted text.
        let project = fixture();
        let root = project.path();
        let before = tree(root);
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        let error = publish_composed(&lease, root, "first", &edit(root), Some(&sent), &stages)
            .err()
            .unwrap();
        assert_eq!(error.code, "passages_refused", "{error:?}");
        assert_eq!(tree(root), before);

        // A version published as a PDF only.
        let project = without_builds(never_converted());
        let root = project.path();
        let plain = publish_composed(&lease, root, "plain", &edit(root), None, &stages).unwrap();
        assert!(plain.metadata.pdf_only);
        assert_extension_refused(&lease, root, &sent);
        assert_extension_refused(&lease, root, &extended(&sent, "2222222222222222"));

        // A composed version whose record can no longer be read is shown as its PDF.
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        let id = reader::selected(root).unwrap().unwrap().build_id;
        fs::remove_file(root.join(format!(".research/papertok-reader/{id}.passages.json")))
            .unwrap();
        assert!(reader::selected(root).unwrap().unwrap().pdf_only);
        assert_extension_refused(&lease, root, &extended(&sent, "2222222222222222"));
        set_account(None).unwrap();
    }

    #[test]
    fn a_first_record_needs_exactly_one_change() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        let before = tree(root);
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        for (case, changes) in [
            ("no change", vec![]),
            ("two changes", {
                extended(&sent, "2222222222222222")["changes"]
                    .as_array()
                    .unwrap()
                    .clone()
            }),
        ] {
            let mut other = sent.clone();
            other["changes"] = changes.into();
            let error = publish_composed(&lease, root, "first", &edit(root), Some(&other), &stages)
                .err()
                .unwrap();
            assert_eq!(error.code, "passages_refused", "{case}: {error:?}");
            assert_eq!(tree(root), before, "{case}");
        }
        let published =
            publish_composed(&lease, root, "first", &edit(root), Some(&sent), &stages).unwrap();
        assert!(published.metadata.text_available);
        assert_eq!(selected_text(root)["passages"], sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_record_that_does_not_continue_the_stored_one_is_refused() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        let next = extended(&sent, "2222222222222222");
        let mut earlier_differs = next.clone();
        earlier_differs["changes"][0]["operations"][0]["latex"] = "Another translation.".into();
        let mut base_differs = next.clone();
        base_differs["base"]["document"] = "<html>Other published text.</html>".into();
        let only_stored = sent.clone();
        let two_more = extended(&next, "3333333333333333");
        for record in [earlier_differs, base_differs, only_stored, two_more] {
            assert_extension_refused(&lease, root, &record);
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_first_record_is_accepted_again_after_its_version_is_undone() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        let selected = reader::selected(root).unwrap().unwrap();
        let change = selected.publication.unwrap();
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &selected.source_revision,
        )
        .unwrap();
        assert!(reader::latest(root).unwrap().is_none());
        let stages = std::cell::RefCell::new(Vec::new());
        let published =
            publish_composed(&lease, root, "again", &edit(root), Some(&sent), &stages).unwrap();
        assert!(published.metadata.text_available);
        assert_eq!(selected_text(root)["passages"], sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_first_record_is_refused_after_an_undone_change_is_restored_from_history() {
        let (_account, lease) = account();
        let (project, _sent) = composed_version(&lease);
        let root = project.path();
        let selected = reader::selected(root).unwrap().unwrap();
        let change = selected.publication.unwrap();
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &selected.source_revision,
        )
        .unwrap();
        assert!(!reader::has_build(root).unwrap());
        // Restore the accepted change from source history; no build is created.
        let versions = serde_json::to_value(history::list(root).unwrap()).unwrap();
        let accepted_entry = versions["versions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["reason"] == "Reader version")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        history::restore(root, &accepted_entry).unwrap();
        assert!(!reader::has_build(root).unwrap());
        assert!(files::read(root, "main.tex")
            .unwrap()
            .content
            .contains("Translated paragraph."));
        let before = tree(root);
        let edits = vec![PlannedReplacement {
            path: "results.tex".into(),
            expected_revision: files::read(root, "results.tex").unwrap().revision,
            old_text: "Second file, unchanged.".into(),
            new_text: "Second file, translated.".into(),
        }];
        let mut next = record("<html>Published text.</html>");
        next["changes"][0]["id"] = "2222222222222222".into();
        let stages = std::cell::RefCell::new(Vec::new());
        let error = publish_composed(&lease, root, "after-restore", &edits, Some(&next), &stages)
            .err()
            .unwrap();
        assert_eq!(error.code, "passages_refused", "{error:?}");
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn undo_then_highlight_then_add_composes_the_new_first_record() {
        let (_account, lease) = account();
        let (project, _sent) = composed_version(&lease);
        let root = project.path();
        let selected = reader::selected(root).unwrap().unwrap();
        let change = selected.publication.unwrap();
        undo_project(
            root,
            &lease,
            "paper-1",
            &change.change_id,
            &selected.source_revision,
        )
        .unwrap();
        assert!(!reader::has_build(root).unwrap());
        add_highlight(root);
        let mut next = record("<html>Published text.</html>");
        next["changes"][0]["id"] = "2222222222222222".into();
        let stages = std::cell::RefCell::new(Vec::new());
        let published = publish_composed(
            &lease,
            root,
            "after-undo-highlight",
            &edit(root),
            Some(&next),
            &stages,
        )
        .unwrap();
        assert_eq!(*stages.borrow(), ["compiling", "saving"]);
        assert!(published.metadata.text_available);
        assert_eq!(selected_text(root)["passages"], next);
        set_account(None).unwrap();
    }

    #[test]
    fn an_unpublished_source_edit_before_any_build_refuses_a_first_record() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        assert!(!reader::has_build(root).unwrap());
        edit_by_hand(root);
        let before = tree(root);
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        let error = publish_composed(
            &lease,
            root,
            "first-after-edit",
            &edit(root),
            Some(&sent),
            &stages,
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "passages_refused", "{error:?}");
        assert!(stages.borrow().is_empty(), "{:?}", stages.borrow());
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_highlight_before_any_build_still_allows_a_first_record() {
        let (_account, lease) = account();
        let project = without_builds(recovery_project(false));
        let root = project.path();
        assert!(!reader::has_build(root).unwrap());
        add_highlight(root);
        let sent = record("<html>Published text.</html>");
        let stages = std::cell::RefCell::new(Vec::new());
        let published = publish_composed(
            &lease,
            root,
            "first-after-highlight",
            &edit(root),
            Some(&sent),
            &stages,
        )
        .unwrap();
        assert_eq!(*stages.borrow(), ["compiling", "saving"]);
        assert!(published.metadata.text_available);
        assert_eq!(selected_text(root)["passages"], sent);
        set_account(None).unwrap();
    }

    #[test]
    fn a_selection_changed_while_compiling_refuses_the_record_before_saving() {
        let (_account, lease) = account();
        for (stage_to_change, fallback) in [("compiling", false), ("saving", true)] {
            let project = without_builds(recovery_project(fallback));
            let root = project.path();
            // Another version is built and selected during publication.
            let built = std::cell::Cell::new(false);
            let error = publish_project(
                &lease,
                || Ok(root.to_path_buf()),
                |_| None,
                Proposal {
                    request_id: "raced",
                    document: "main.tex",
                    edits: &edit(root),
                },
                Some(Record {
                    value: record("<html>Published text.</html>"),
                    fallback,
                }),
                &|| false,
                &|stage| {
                    if stage == stage_to_change && !built.replace(true) {
                        let revision = reader::source_revision(root, "main.tex").unwrap();
                        let other = reader::persist(
                            root,
                            "main.tex",
                            &revision,
                            "arxiv",
                            None,
                            &build(),
                            reader::Text::Converted(converted()),
                        )
                        .unwrap();
                        reader::select(root, Some(&other.build_id)).unwrap();
                    }
                },
            )
            .err()
            .unwrap();
            assert!(built.get());
            assert_eq!(error.code, "passages_refused", "{error:?}");
            assert!(files::read(root, "main.tex")
                .unwrap()
                .content
                .contains("Original paragraph."));
            assert!(!root.join(RECEIPT).exists());
        }
        set_account(None).unwrap();
    }

    #[test]
    fn a_source_moved_while_compiling_a_record_answers_conflict_before_saving() {
        let (_account, lease) = account();
        let (project, sent) = composed_version(&lease);
        let root = project.path();
        let next = extended(&sent, "2222222222222222");
        let edits = replace(root, "Translated paragraph.", "Retranslated paragraph.");
        let moved = std::cell::RefCell::new(None);
        let error = publish_project(
            &lease,
            || Ok(root.to_path_buf()),
            |_| None,
            Proposal {
                request_id: "raced-source",
                document: "main.tex",
                edits: &edits,
            },
            Some(Record {
                value: next,
                fallback: false,
            }),
            &|| false,
            &|stage| {
                if stage == "compiling" && moved.borrow().is_none() {
                    let file = files::read(root, "results.tex").unwrap();
                    files::write(root, "results.tex", "Changed elsewhere.", &file.revision)
                        .unwrap();
                    *moved.borrow_mut() = Some(tree(root));
                }
            },
        )
        .err()
        .unwrap();
        let expected_tree = moved.into_inner().unwrap();
        assert_eq!(error.code, "conflict", "{error:?}");
        assert_eq!(tree(root), expected_tree);
        set_account(None).unwrap();
    }

    #[test]
    fn a_publication_without_passages_behaves_as_before() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let stages = std::cell::RefCell::new(Vec::new());
        let published =
            publish_composed(&lease, root, "converted", &edit(root), None, &stages).unwrap();
        assert_eq!(*stages.borrow(), ["compiling", "converting", "saving"]);
        assert!(published.metadata.text_available);
        let text = selected_text(root);
        assert!(text.get("passages").is_none());
        assert!(body_has(&text, "Translated paragraph."));
        assert!(reader::passages(root, &published.metadata.build_id)
            .unwrap()
            .unwrap()
            .is_none());
        set_account(None).unwrap();
    }

    #[test]
    fn an_original_offer_cannot_overwrite_a_save_made_while_it_waited() {
        let (_account, lease) = account();
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let revision = "a".repeat(64);
        let save = |request, latest| {
            publish_native_at(
                root,
                &lease,
                request,
                &revision,
                Some(&reader::NativeBase::Original(latest)),
                &"b".repeat(64),
                serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]}),
            )
        };
        let first = save("first", None).unwrap().metadata;
        reader::original(root).unwrap();
        assert_eq!(save("late-first", None).err().unwrap().code, "conflict");
        let second = save("second", Some(first.build_id.clone()))
            .unwrap()
            .metadata;
        reader::original(root).unwrap();
        let stale = save("late-second", Some(first.build_id)).err().unwrap();
        assert_eq!(stale.code, "conflict");
        assert_eq!(
            reader::saved_selection(root).unwrap().latest_build_id(),
            Some(second.build_id.as_str())
        );
        assert!(reader::saved_selection(root)
            .unwrap()
            .selected_build_id()
            .is_none());
    }

    #[test]
    fn editing_my_version_checks_the_build_even_after_switching_to_original() {
        let (_account, lease) = account();
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let c = "c".repeat(64);
        let save = |request, revision, base: Option<&str>, next| {
            publish_native_at(
                root,
                &lease,
                request,
                revision,
                base.map(|id| reader::NativeBase::Saved(id.to_string()))
                    .as_ref(),
                next,
                serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Text."}]}]}),
            )
        };
        let first = save("first", &a, None, &b).unwrap().metadata;
        // Whitespace edits can leave the text hash unchanged.
        let second = save("second", &b, Some(&first.build_id), &b)
            .unwrap()
            .metadata;
        assert_ne!(second.build_id, first.build_id);
        let stale = || save("stale", &b, Some(&first.build_id), &c).err().unwrap();
        assert_eq!(stale().code, "conflict");
        reader::original(root).unwrap();
        assert_eq!(stale().code, "conflict");
        assert_eq!(
            save("wrong-revision", &a, Some(&second.build_id), &c)
                .err()
                .unwrap()
                .code,
            "conflict"
        );
        assert!(reader::selected(root).unwrap().is_none());
        let edit = || save("edit", &b, Some(&second.build_id), &c);
        let edited = edit().unwrap().metadata;
        // Restart before the chat recorded success. The idempotent retry reads the earlier text.
        let prior = reader::document(root, Some(&second.build_id))
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::to_value(prior).unwrap()["buildId"],
            second.build_id
        );
        assert!(reader::document(root, Some(&first.build_id)).is_err());
        let replay = edit().unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.metadata.build_id, edited.build_id);
        assert!(save("edit", &b, Some(&first.build_id), &c).is_err());
        let undone = undo_native(root, &lease, &edited.publication.unwrap().change_id, &c).unwrap();
        assert!(undone.selected.is_none());
        assert_eq!(undone.latest.unwrap().build_id, second.build_id);
        assert_eq!(edit().err().unwrap().code, "already_added");
    }

    #[test]
    fn undoing_a_latex_publication_keeps_native_edits_made_after_the_source_draft() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        fs::write(root.join("results.tex"), "Unpublished draft.").unwrap();
        let doc = serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]});
        let native = publish_native_at(
            root,
            &lease,
            "my-edit",
            &"a".repeat(64),
            None,
            &"b".repeat(64),
            doc.clone(),
        )
        .unwrap()
        .metadata;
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
    fn a_new_native_edit_and_its_undo_each_discard_the_previous_latex_preview() {
        let (_account, lease) = account();
        let project = fixture();
        let root = project.path();
        let source = source_state(root).unwrap().unwrap();
        let preview = || {
            reader::persist(
                root,
                &source.root_file,
                &source.revision,
                "import",
                None,
                &build(),
                reader::Text::Converted(converted()),
            )
            .unwrap()
        };
        let doc = serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]});
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let c = "c".repeat(64);
        let first = publish_native_at(root, &lease, "first", &a, None, &b, doc.clone())
            .unwrap()
            .metadata;
        let before_edit = reader::saved_selection(root).unwrap();
        let compiled = preview();
        let base = reader::NativeBase::Saved(first.build_id.clone());
        let second = publish_native_at(root, &lease, "second", &b, Some(&base), &c, doc)
            .unwrap()
            .metadata;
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
    fn publish_native_and_undo_work_without_latex_project_and_replay_idempotently() {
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

        let first =
            publish_native_at(&root, &lease, "req-1", &rev0, None, &rev1, doc1.clone()).unwrap();
        assert!(!first.replayed);
        assert_eq!(first.metadata.source, "reader");
        assert!(first.metadata.text_available);
        assert!(!first.metadata.pdf_only);
        assert!(!first.metadata.has_pdf);
        assert!(!has_source_project(&root));
        let first_change = first.metadata.publication.clone().unwrap();
        assert!(first_change.can_undo);

        // Idempotent replay with the same requestId and plan hash returns the same build.
        let replay =
            publish_native_at(&root, &lease, "req-1", &rev0, None, &rev1, doc1.clone()).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.metadata.build_id, first.metadata.build_id);

        // Reusing requestId with a different plan hash is refused.
        assert!(
            publish_native_at(&root, &lease, "req-1", &rev0, None, &rev2, doc2.clone()).is_err()
        );

        // Stale offer prepared against rev0 is refused once rev1 is selected.
        let stale_err =
            publish_native_at(&root, &lease, "req-stale", &rev0, None, &rev2, doc2.clone())
                .err()
                .unwrap();
        assert_eq!(stale_err.code, "conflict");

        // Second sequential Reader-native version stacks cleanly on top of the first.
        let second =
            publish_native_at(&root, &lease, "req-2", &rev1, None, &rev2, doc2.clone()).unwrap();
        assert_ne!(second.metadata.build_id, first.metadata.build_id);
        let second_change = second.metadata.publication.clone().unwrap();
        assert!(second_change.can_undo);
        assert_eq!(
            second_change.previous_build_id.as_deref(),
            Some(first.metadata.build_id.as_str())
        );

        // Undo of second restores first Reader-native build without any LaTeX project.
        let undone2 = undo_native(&root, &lease, &second_change.change_id, &rev2).unwrap();
        assert!(undone2.project.is_none());
        assert_eq!(
            undone2
                .selected
                .as_ref()
                .map(|build| build.build_id.as_str()),
            Some(first.metadata.build_id.as_str())
        );
        assert_eq!(
            serde_json::to_value(reader::document(&root, None).unwrap().unwrap()).unwrap()
                ["native"],
            doc1
        );

        // Publishing while Original is selected (latest == first, selected == None) retains `first`
        // so Undo restores Original AND keeps `first` intact as latest.
        reader::original(&root).unwrap();
        let third = publish_native_at(&root, &lease, "req-3", &rev0, None, &rev2, doc2).unwrap();
        let third_change = third.metadata.publication.unwrap();
        let undone3 = undo_native(&root, &lease, &third_change.change_id, &rev2).unwrap();
        assert!(undone3.selected.is_none());
        assert_eq!(
            undone3.latest.as_ref().map(|build| build.build_id.as_str()),
            Some(first.metadata.build_id.as_str())
        );
        assert_eq!(
            serde_json::to_value(
                reader::document(&root, Some(&first.metadata.build_id))
                    .unwrap()
                    .unwrap()
            )
            .unwrap()["native"],
            doc1
        );

        // Undo from first back to Original (using a fresh first build) clears selection cleanly.
        let fresh_root = parent.path().join("pmc-paper-undo-original");
        let only = publish_native_at(
            &fresh_root,
            &lease,
            "req-only",
            &rev0,
            None,
            &rev1,
            doc1.clone(),
        )
        .unwrap();
        let only_change = only.metadata.publication.unwrap();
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
        let native_live = publish_native_at(
            &superseded_root,
            &lease,
            "req-live",
            &rev0,
            None,
            &rev1,
            doc1,
        )
        .unwrap();
        let live_change = native_live.metadata.publication.unwrap();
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

        // Nested `pdf-only` inside `list.itemBlocks` is refused at persist_native.
        let nested_pdf_only = serde_json::json!({
            "abstract": [],
            "body": [{
                "t": "list",
                "ordered": false,
                "items": [[{"t": "text", "text": "item"}]],
                "itemBlocks": [[{"t": "pdf-only", "passages": 1}]]
            }],
            "references": [],
            "notes": [],
            "conversionErrors": 0
        });
        assert!(publish_native_at(
            &parent.path().join("nested-pdf-only"),
            &lease,
            "req-nested",
            &rev0,
            None,
            &rev1,
            nested_pdf_only
        )
        .is_err());
        set_account(None).unwrap();
    }
}
