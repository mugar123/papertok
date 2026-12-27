//! One guarded undo checkpoint per published source change. History owns source
//! blobs; the Reader owns its immutable documents, including the pinned prior choice.
use super::*;

const RECORD: &str = ".research/papertok-reader-change.json";
const ANNOTATIONS: &str = ".research/papertok-reader-annotations.json";
const CONFLICT: &str = "The paper changed after this version was published. Your newer changes were kept; use source history to review earlier versions.";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Source,
    Annotations,
    Mixed,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    history_id: String,
    source: SourceState,
    reader: reader::SavedSelection,
    kind: Kind,
    /// The publication was built on source edits that were never published, so
    /// undoing it takes them back as well. Records written before this field read as false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    earlier_edits: bool,
    /// The source revision the annotation synchronisation last left. Writers that record no
    /// checkpoint (Overleaf's sync, live remote edits, edits outside the app) move the source
    /// away from it. Records written before this field read as none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    annotated: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    id: String,
    before: Checkpoint,
    after: SourceState,
    tree_revision: String,
    build_id: String,
    annotations: Option<String>,
    undone: bool,
    /// True for a Reader-native My version that did not modify LaTeX source files.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    native: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct State {
    pending: Option<Checkpoint>,
    applied: Option<Change>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Publication {
    pub change_id: String,
    pub kind: Kind,
    pub previous_build_id: Option<String>,
    pub can_undo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub includes_earlier_edits: bool,
}

fn hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn read(root: &Path) -> Result<State> {
    let path = root.join(RECORD);
    if !path.exists() {
        return Ok(State::default());
    }
    let state: State = serde_json::from_slice(&files::read_bytes(&path, 64 * 1024)?)
        .map_err(|_| "The Reader change checkpoint is damaged.")?;
    for (checkpoint, allow_empty_history) in state
        .pending
        .iter()
        .map(|checkpoint| (checkpoint, false))
        .chain(
            state
                .applied
                .iter()
                .map(|change| (&change.before, change.native)),
        )
    {
        let history_ok = hash(&checkpoint.history_id)
            || (allow_empty_history && checkpoint.history_id.is_empty());
        if !history_ok
            || !hash(&checkpoint.source.revision)
            || checkpoint.source.root_file.is_empty()
            || checkpoint.source.root_file.len() > 1024
            || checkpoint
                .annotated
                .as_ref()
                .is_some_and(|value| !hash(value))
        {
            return Err("The Reader change checkpoint is invalid.".into());
        }
    }
    if state.applied.as_ref().is_some_and(|change| {
        !hash(&change.id)
            || !hash(&change.build_id)
            || !hash(&change.after.revision)
            || !hash(&change.tree_revision)
            || change.after.root_file.is_empty()
            || change.after.root_file.len() > 1024
            || change
                .annotations
                .as_ref()
                .is_some_and(|value| !hash(value))
    }) {
        return Err("The published Reader change is invalid.".into());
    }
    Ok(state)
}
fn save(root: &Path, state: &State) -> Result<()> {
    let bytes = serde_json::to_vec(state).map_err(|error| error.to_string())?;
    if bytes.len() > 64 * 1024 {
        return Err("The Reader change checkpoint is too large.".into());
    }
    history::atomic_write(&root.join(RECORD), &bytes)
}
fn annotations(root: &Path) -> Result<Option<String>> {
    let path = root.join(ANNOTATIONS);
    path.exists()
        .then(|| files::read_bytes(&path, 32 * 1024 * 1024).map(|bytes| digest(&bytes)))
        .transpose()
}

pub(super) fn begin(root: &Path, kind: Kind) -> Result<()> {
    start(root, kind, false)
}
/// Begins the checkpoint for a publication's own source write. A checkpoint that is
/// already pending holds unpublished edits, which undoing the publication also takes back.
pub(super) fn begin_publication(root: &Path) -> Result<()> {
    start(root, Kind::Source, true)
}
fn start(root: &Path, kind: Kind, publication: bool) -> Result<()> {
    let mut state = read(root)?;
    if let Some(pending) = &mut state.pending {
        if publication && pending.kind != Kind::Annotations {
            pending.earlier_edits = true;
        }
        if pending.kind != kind {
            pending.kind = Kind::Mixed;
        }
    } else {
        let Some(source) = source_state(root)? else {
            return Ok(());
        };
        state.pending = Some(Checkpoint {
            history_id: history::checkpoint(root)?,
            source,
            reader: reader::saved_selection(root)?,
            kind,
            earlier_edits: false,
            annotated: None,
        });
    }
    save(root, &state)
}
pub(super) fn has_pending(root: &Path) -> Result<bool> {
    Ok(read(root)?.pending.is_some())
}
/// Source edits can predate an independent edit to My version. Undoing their publication
/// must keep the newer text, even when the pending source has an older checkpoint.
pub(super) fn before_preview_selection(root: &Path) -> Result<()> {
    let mut state = read(root)?;
    if let Some(pending) = &mut state.pending {
        let current = reader::saved_selection(root)?;
        if pending.reader.latest_build_id() != current.latest_build_id() {
            pending.reader = current;
            save(root, &state)?;
        }
    }
    Ok(())
}
/// A writer outside the app can change the source even while the lease is held.
/// Trust only a chain of annotation plans whose exact results were observed.
pub(super) fn annotated(root: &Path, began: &str, expected: &str) -> Result<()> {
    let mut state = read(root)?;
    let Some(pending) = &mut state.pending else {
        return Ok(());
    };
    let chained = pending.source.revision == began || pending.annotated.as_deref() == Some(began);
    pending.annotated = if chained {
        source_state(root)?
            .filter(|current| current.revision == expected)
            .map(|current| current.revision)
    } else {
        None
    };
    save(root, &state)
}
/// Whether the source is still the one at `revision`, or only highlights and notes have
/// changed it since: the pending change holds nothing else, began at that revision, and the
/// source is exactly what the annotation synchronisation last left.
pub(super) fn only_annotations_since(root: &Path, revision: &str) -> Result<bool> {
    let Some(current) = source_state(root)? else {
        return Ok(false);
    };
    only_annotations_at(root, &current, revision)
}

fn only_annotations_at(root: &Path, current: &SourceState, revision: &str) -> Result<bool> {
    if current.revision == revision {
        return Ok(true);
    }
    Ok(read(root)?.pending.is_some_and(|pending| {
        pending.kind == Kind::Annotations
            && pending.source.revision == revision
            && pending.annotated.as_deref() == Some(current.revision.as_str())
    }))
}

/// A first record must cover both the tracked baseline and any edits made outside the app.
pub(super) fn no_applied_change(
    root: &Path,
    current: &SourceState,
    original: &str,
) -> Result<bool> {
    let state = read(root)?;
    let baseline = match state.applied {
        Some(change) if change.native && change.undone => {
            state.pending.map(|pending| pending.source)
        }
        Some(change) if change.undone => Some(change.before.source),
        Some(_) => return Ok(false),
        None => state.pending.map(|pending| pending.source),
    };
    if let Some(baseline) = baseline {
        if current.root_file != baseline.root_file
            || (baseline.revision != original
                && !only_annotations_at(root, current, &baseline.revision)?)
        {
            return Ok(false);
        }
    }
    only_annotations_at(root, current, original)
}
pub(super) fn guard(root: &Path) -> Result<String> {
    let has_source = has_source_project(root);
    let bytes = serde_json::to_vec(&(
        source_state(root)?,
        has_source
            .then(|| history::tree_revision(root))
            .transpose()?,
        annotations(root)?,
        read(root)?,
        reader::saved_selection(root)?,
        has_source && lattice_core::overleaf::project_link(root)?.is_some(),
    ))
    .map_err(|error| error.to_string())?;
    Ok(digest(&bytes))
}

pub(super) fn published_native(
    root: &Path,
    previous: reader::SavedSelection,
    previous_revision: &str,
    metadata: &ReaderBuild,
) -> Result<()> {
    if !hash(previous_revision) {
        return Err("The previous Reader-native revision is invalid.".into());
    }
    let mut state = read(root)?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| error.to_string())?;
    state.applied = Some(Change {
        id: digest(&random),
        before: Checkpoint {
            history_id: String::new(),
            source: SourceState {
                root_file: reader::READER_NATIVE_ROOT.into(),
                revision: previous_revision.into(),
            },
            reader: previous,
            kind: Kind::Source,
            earlier_edits: false,
            annotated: None,
        },
        after: SourceState {
            root_file: reader::READER_NATIVE_ROOT.into(),
            revision: metadata.source_revision.clone(),
        },
        tree_revision: metadata.source_revision.clone(),
        build_id: metadata.build_id.clone(),
        annotations: None,
        undone: false,
        native: true,
    });
    save(root, &state)
}

pub(super) fn is_native_change(root: &Path, change_id: &str) -> Result<bool> {
    Ok(read(root)?
        .applied
        .is_some_and(|change| change.id == change_id && change.native))
}

pub(super) fn published(root: &Path, metadata: &ReaderBuild) -> Result<()> {
    let mut state = read(root)?;
    let Some(before) = state.pending.take() else {
        return Ok(());
    };
    if metadata.stale {
        return Err(CONFLICT.into());
    }
    let after = source_state(root)?.ok_or(CONFLICT)?;
    if after.root_file != metadata.root_file || after.revision != metadata.source_revision {
        return Err(CONFLICT.into());
    }
    if before.source != after {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|error| error.to_string())?;
        state.applied = Some(Change {
            id: digest(&random),
            before,
            after,
            tree_revision: history::tree_revision(root)?,
            build_id: metadata.build_id.clone(),
            annotations: annotations(root)?,
            undone: false,
            native: false,
        });
    }
    save(root, &state)
}

pub(super) fn retained_history(root: &Path) -> Result<Vec<String>> {
    let state = read(root)?;
    Ok(state
        .pending
        .iter()
        .chain(state.applied.iter().map(|change| &change.before))
        .filter(|checkpoint| !checkpoint.history_id.is_empty())
        .map(|checkpoint| checkpoint.history_id.clone())
        .collect())
}
pub(super) fn retained_builds(root: &Path) -> Result<Vec<String>> {
    let state = read(root)?;
    Ok(state
        .pending
        .iter()
        .chain(state.applied.iter().map(|change| &change.before))
        .flat_map(|checkpoint| checkpoint.reader.build_ids())
        .collect())
}
/// Undo restores copies of the build metadata. Keep a pinned copy of this same PDF
/// readable after a restore without creating a new change or moving its checkpoint.
pub(super) fn attach(root: &Path, id: &str, revision: &str, hash: &str) -> Result<()> {
    let mut state = read(root)?;
    let mut changed = false;
    for checkpoint in state
        .pending
        .iter_mut()
        .chain(state.applied.iter_mut().map(|change| &mut change.before))
    {
        changed |= checkpoint.reader.attach(id, revision, hash)?;
    }
    if changed {
        save(root, &state)?;
    }
    Ok(())
}
pub(super) fn attach_pdf(root: &Path, id: &str, revision: &str, pdf_hash: &str) -> Result<()> {
    let mut state = read(root)?;
    let mut changed = false;
    for checkpoint in state
        .pending
        .iter_mut()
        .chain(state.applied.iter_mut().map(|change| &mut change.before))
    {
        changed |= checkpoint.reader.attach_pdf(id, revision, pdf_hash)?;
    }
    if changed {
        save(root, &state)?;
    }
    Ok(())
}
pub(super) fn previous_selection(root: &Path) -> Result<Option<reader::SavedSelection>> {
    Ok(read(root)?
        .applied
        .filter(|change| !change.undone)
        .map(|change| change.before.reader))
}
fn unavailable(root: &Path, change: &Change, revision: &str) -> Result<Option<String>> {
    if change.undone {
        return Ok(Some("This Reader change has already been undone.".into()));
    }
    if change.native {
        let saved = reader::saved_selection(root)?;
        if revision != change.after.revision
            || saved.latest_build_id() != Some(change.build_id.as_str())
            || saved
                .selected_build_id_ref()
                .is_some_and(|id| id != change.build_id)
        {
            return Ok(Some(CONFLICT.into()));
        }
        return Ok(None);
    }
    if change.before.kind != Kind::Source {
        return Ok(Some("This change includes saved notes or highlights. Undo them in the Reader so their saved copies stay consistent.".into()));
    }
    if revision != change.after.revision
        || history::tree_revision(root)? != change.tree_revision
        || selected_root(&project::read_manifest(root)?) != Some(change.after.root_file.clone())
        || annotations(root)? != change.annotations
    {
        return Ok(Some(CONFLICT.into()));
    }
    if lattice_core::overleaf::project_link(root)?.is_some() {
        return Ok(Some("This source is linked to Overleaf. Undo is unavailable to protect collaborators' changes.".into()));
    }
    Ok(None)
}
pub(super) fn publication(
    root: &Path,
    build_id: &str,
    revision: &str,
) -> Result<Option<Publication>> {
    let Some(change) = read(root)?
        .applied
        .filter(|change| change.build_id == build_id && !change.undone)
    else {
        return Ok(None);
    };
    let reason = unavailable(root, &change, revision)?;
    Ok(Some(Publication {
        change_id: change.id,
        kind: change.before.kind,
        previous_build_id: change.before.reader.selected_build_id(),
        can_undo: reason.is_none(),
        reason,
        includes_earlier_edits: change.before.earlier_edits,
    }))
}

pub(super) fn undo_candidate(root: &Path, change_id: &str, expected: &str) -> Result<Publication> {
    let mut state = read(root)?;
    let change = state
        .applied
        .as_mut()
        .filter(|change| change.id == change_id)
        .ok_or(CONFLICT)?;
    if expected != change.after.revision {
        return Err(CONFLICT.into());
    }
    if change.native {
        if change.undone {
            let saved = reader::saved_selection(root)?;
            if !saved.matches_build_ids(&change.before.reader) {
                return Err(CONFLICT.into());
            }
            return Ok(Publication {
                change_id: change.id.clone(),
                kind: change.before.kind,
                previous_build_id: change.before.reader.selected_build_id(),
                can_undo: false,
                reason: None,
                includes_earlier_edits: false,
            });
        }
        if let Some(reason) = unavailable(root, change, expected)? {
            return Err(reason);
        }
        reader::restore_selection(root, &change.before.reader)?;
        change.undone = true;
        let publication = Publication {
            change_id: change.id.clone(),
            kind: change.before.kind,
            previous_build_id: change.before.reader.selected_build_id(),
            can_undo: false,
            reason: None,
            includes_earlier_edits: false,
        };
        save(root, &state)?;
        return Ok(publication);
    }
    let current = source_state(root)?.ok_or(CONFLICT)?;
    if change.undone {
        if current != change.before.source || annotations(root)? != change.annotations {
            return Err(CONFLICT.into());
        }
        return Ok(Publication {
            change_id: change.id.clone(),
            kind: change.before.kind,
            previous_build_id: change.before.reader.selected_build_id(),
            can_undo: false,
            reason: None,
            includes_earlier_edits: change.before.earlier_edits,
        });
    }
    if let Some(reason) = unavailable(root, change, &current.revision)? {
        return Err(reason);
    }
    history::restore(root, &change.before.history_id)?;
    project::choose_root_document(root, &change.before.source.root_file)?;
    if source_state(root)?.as_ref() != Some(&change.before.source) {
        return Err(
            "The saved source checkpoint does not match the previous Reader version.".into(),
        );
    }
    reader_annotations::require_current(root, root, &change.before.source.root_file)?;
    reader::restore_selection(root, &change.before.reader)?;
    change.undone = true;
    let publication = Publication {
        change_id: change.id.clone(),
        kind: change.before.kind,
        previous_build_id: change.before.reader.selected_build_id(),
        can_undo: false,
        reason: None,
        includes_earlier_edits: change.before.earlier_edits,
    };
    state.pending = None;
    save(root, &state)?;
    Ok(publication)
}

pub(super) fn emit(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    metadata: &ReaderBuild,
    undone: bool,
) {
    if let Some(publication) = &metadata.publication {
        let _ = app.emit(
            "editor-reader-publication-changed",
            serde_json::json!({
                "uid":lease.uid,"paperKey":paper_key,"publication":publication,
                "buildId":metadata.build_id,"sourceRevision":metadata.source_revision,
                "annotationsRevision":metadata.annotations_revision,"undone":undone
            }),
        );
    }
}
