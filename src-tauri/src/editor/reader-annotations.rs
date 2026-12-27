//! Reader annotations keep their identity when an agent translates the wrapped prose.
//! Source changes use the same CAS, history and live OT path as ordinary editor writes.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::sync::LazyLock;

#[path = "note-candidates.rs"]
mod candidates;
pub(crate) use candidates::{note_candidate, NoteCandidate};

pub(super) const SUPPORT: &str = "papertok-reader-annotations.tex";
const STATE: &str = ".research/papertok-reader-annotations.json";
const INPUT: &str = "\\input{papertok-reader-annotations.tex}";
const LIMIT: usize = 1000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Annotation {
    id: String,
    quote: String,
    note: Option<String>,
    color: String,
    kind: String,
    level: String,
    language: String,
    section_id: String,
    paragraph_index: u32,
    occurrence: Option<u32>,
    end_section_id: Option<String>,
    end_paragraph_index: Option<u32>,
    end_quote: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Snapshot {
    paper_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canonical_revision: Option<String>,
    complete: bool,
    annotations: Vec<Annotation>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Group {
    token: String,
    ids: Vec<String>,
    path: String,
    installed: bool,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct State {
    paper_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canonical_revision: Option<String>,
    #[serde(default)]
    has_verified_snapshot: bool,
    annotations: BTreeMap<String, Annotation>,
    groups: Vec<Group>,
    support: Option<String>,
    planned_support: Option<String>,
    #[serde(default)]
    owned_support: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    id: String,
    quote: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    color: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    passage_token: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderAnnotations {
    pub project: Option<EditorProject>,
    pub annotations: Vec<Status>,
    pub revision: String,
    pub has_verified_snapshot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconciliation_error: Option<String>,
    /// Present exactly when `reconciliation_error` is, so the interface can choose its
    /// advice without reading the message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconciliation_error_kind: Option<ReconciliationErrorKind>,
}
/// Why no highlight could be placed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReconciliationErrorKind {
    /// The source, or the highlight marks in it, cannot be read or do not match the saved
    /// highlights. Editing the source, or restoring an earlier version, repairs it.
    Source,
    /// Finding the highlights in the source ran out of time. Nothing is damaged; each
    /// highlight can still be placed by hand.
    TimeLimit,
    /// Live Overleaf editing cannot read the source or take the highlight changes now; the
    /// message says why (for example, it must be paused, or a document cannot be joined).
    LiveCollaboration,
}
const MATCHING_TIME_LIMIT: &str = "Finding your highlights in the source took too long. Highlights already marked there keep their place. The PDF cannot be built until you place each of the others by selecting its passage, or remove it in the Reader.";
/// Why `plan` stopped. Running out of time is the one failure that says nothing about the
/// source, so it is a variant of its own.
#[derive(Debug)]
enum PlanError {
    TimeLimit,
    Refused(String),
}
impl PlanError {
    fn kind(&self) -> ReconciliationErrorKind {
        match self {
            Self::TimeLimit => ReconciliationErrorKind::TimeLimit,
            Self::Refused(_) => ReconciliationErrorKind::Source,
        }
    }
}
impl From<String> for PlanError {
    fn from(message: String) -> Self {
        Self::Refused(message)
    }
}
impl From<&str> for PlanError {
    fn from(message: &str) -> Self {
        Self::Refused(message.into())
    }
}
impl From<PlanError> for String {
    fn from(error: PlanError) -> Self {
        match error {
            PlanError::TimeLimit => MATCHING_TIME_LIMIT.into(),
            PlanError::Refused(message) => message,
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Placement {
    pub id: String,
    pub path: String,
    pub start_utf16: usize,
    pub end_utf16: usize,
    pub expected_revision: String,
    pub expected_annotations_revision: String,
    #[serde(default)]
    pub suggested: bool,
}
/// How many papers without a project keep their last snapshot in memory.
const PENDING_PAPERS: usize = 16;
struct Pending {
    generation: u64,
    uid: String,
    /// The last snapshot of each paper without a project, least recently synced first.
    papers: Vec<(String, State)>,
}
static PENDING: LazyLock<Mutex<Option<Pending>>> = LazyLock::new(|| Mutex::new(None));
fn pending_scope<'a>(pending: &'a mut Option<Pending>, lease: &Session) -> &'a mut Pending {
    if pending
        .as_ref()
        .is_none_or(|p| p.generation != lease.generation || p.uid != lease.uid)
    {
        *pending = Some(Pending {
            uid: lease.uid.clone(),
            generation: lease.generation,
            papers: Vec::new(),
        });
    }
    pending.as_mut().expect("pending scope initialized")
}
pub(super) fn invalidate() {
    if let Ok(mut pending) = PENDING.lock() {
        *pending = None;
    }
}
pub(super) enum Author {
    Reader,
    Explanation,
    Agent,
}
/// A highlight and its note, as they are read outside PaperTok.
pub(super) struct Mark {
    pub quote: String,
    pub note: Option<String>,
    pub author: Author,
}
/// The highlights last synced for a paper, in the order of its text.
pub(super) fn marks(root: &Path, lease: &Session, paper_key: &str) -> Result<Vec<Mark>> {
    let pending = PENDING
        .lock()
        .map_err(|_| "Reader annotations are unavailable.")?
        .as_mut()
        .filter(|pending| pending.generation == lease.generation && pending.uid == lease.uid)
        .and_then(|pending| pending.papers.iter().find(|(key, _)| key == paper_key))
        .map(|(_, state)| state.clone());
    let state = match pending {
        Some(state) => state,
        None if has_source_project(root) => load(root)?,
        None => State::default(),
    };
    let mut rows: Vec<_> = state.annotations.into_values().collect();
    rows.sort_by_cached_key(|row| {
        (
            natural(&row.section_id),
            row.paragraph_index,
            row.occurrence,
        )
    });
    Ok(rows
        .into_iter()
        .map(|row| Mark {
            quote: match row.end_quote {
                Some(end) => format!("{} … {end}", row.quote.trim()),
                None => row.quote,
            },
            note: row.note,
            author: match row.kind.as_str() {
                "ai" => Author::Explanation,
                "agent" => Author::Agent,
                _ => Author::Reader,
            },
        })
        .collect())
}
/// `b10` after `b9`: passages are numbered in the order of the text.
fn natural(id: &str) -> Vec<(String, u64)> {
    let mut parts = vec![(String::new(), 0u64)];
    let mut in_number = false;
    for letter in id.chars() {
        if in_number && !letter.is_ascii_digit() {
            parts.push((String::new(), 0));
        }
        in_number = letter.is_ascii_digit();
        let last = parts.last_mut().expect("a part exists");
        match letter.to_digit(10) {
            Some(digit) => last.1 = last.1.saturating_mul(10).saturating_add(digit.into()),
            None => last.0.push(letter),
        }
    }
    parts
}
fn validate(snapshot: &Snapshot) -> Result<()> {
    if snapshot
        .canonical_revision
        .as_ref()
        .is_some_and(|revision| {
            revision.len() != 64
                || !revision
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
    {
        return Err("The canonical Reader annotation revision is invalid.".into());
    }
    if snapshot.paper_id.is_empty()
        || snapshot.paper_id.len() > 2048
        || snapshot.annotations.len() > LIMIT
    {
        return Err(
            "The Reader annotation snapshot is too large or has no paper identifier.".into(),
        );
    }
    let mut ids = BTreeSet::new();
    for row in &snapshot.annotations {
        if row.id.is_empty()
            || row.id.len() > 256
            || !ids.insert(&row.id)
            || row.quote.trim().is_empty()
            || row.quote.len() > 32000
            || row.note.as_ref().is_some_and(|v| v.len() > 32000)
            || !matches!(
                row.color.as_str(),
                "yellow" | "teal" | "sky" | "violet" | "rose"
            )
            || !matches!(row.kind.as_str(), "user" | "ai" | "agent")
            || row.level.len() > 64
            || row.language.len() > 64
            || row.section_id.len() > 1024
            || row.end_section_id.as_ref().is_some_and(|v| v.len() > 1024)
            || row.end_quote.as_ref().is_some_and(|v| v.len() > 32000)
            || row.quote.contains('\0')
            || row.note.as_ref().is_some_and(|v| v.contains('\0'))
        {
            return Err("A Reader annotation is invalid, duplicated or too long.".into());
        }
    }
    if serde_json::to_vec(snapshot)
        .map_err(|e| e.to_string())?
        .len()
        > TEXT_LIMIT
    {
        return Err("Reader annotations exceed the 8 MB limit.".into());
    }
    Ok(())
}
fn merge(state: &mut State, snapshot: Snapshot) -> Result<()> {
    validate(&snapshot)?;
    if !state.paper_id.is_empty() && state.paper_id != snapshot.paper_id {
        return Err("These Reader annotations belong to a different paper.".into());
    }
    state.canonical_revision = snapshot
        .complete
        .then_some(snapshot.canonical_revision)
        .flatten();
    state.paper_id = snapshot.paper_id;
    state.has_verified_snapshot = true;
    if snapshot.complete {
        state.annotations.clear();
    }
    for annotation in snapshot.annotations {
        state.annotations.insert(annotation.id.clone(), annotation);
    }
    if state.annotations.len() > LIMIT {
        return Err("A paper supports up to 1,000 saved Reader annotations.".into());
    }
    Ok(())
}
fn load(root: &Path) -> Result<State> {
    let path = root.join(STATE);
    if !path.exists() {
        return Ok(State::default());
    }
    if fs::symlink_metadata(&path)
        .map_err(|e| e.to_string())?
        .is_symlink()
    {
        return Err("The Reader annotation metadata cannot be a symbolic link.".into());
    }
    let state: State = serde_json::from_slice(&files::read_bytes(&path, TEXT_LIMIT as u64)?)
        .map_err(|_| "Reader annotation metadata is damaged. Restore it from a backup before applying annotations.")?;
    if state.annotations.len() > LIMIT
        || state.groups.len() > LIMIT * 2
        || state.owned_support.len() > 64
    {
        return Err("Reader annotation metadata exceeds its limit.".into());
    }
    validate(&Snapshot {
        paper_id: state.paper_id.clone(),
        canonical_revision: state.canonical_revision.clone(),
        complete: false,
        annotations: state.annotations.values().cloned().collect(),
    })?;
    let mut tokens = BTreeSet::new();
    let mut assigned = BTreeSet::new();
    if state.owned_support.iter().any(|hash| {
        hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) || state.annotations.iter().any(|(id, row)| id != &row.id)
        || state.groups.iter().any(|group| {
            group.token.len() != 64
                || !group
                    .token
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                || !tokens.insert(&group.token)
                || group.ids.iter().any(|id| !assigned.insert(id))
        })
    {
        return Err("Reader annotation identifiers are damaged. Restore their metadata before applying annotations.".into());
    }
    Ok(state)
}
fn save(root: &Path, state: &State) -> Result<()> {
    files::private_dir(&root.join(".research"))?;
    let destination = root.join(STATE);
    if fs::symlink_metadata(&destination).is_ok_and(|m| m.is_symlink()) {
        return Err("The Reader annotation metadata cannot be a symbolic link.".into());
    }
    let temporary = root.join(".research/papertok-reader-annotations.tmp");
    // OPERATIONS excludes another writer. A prior crash can leave only this
    // uncommitted regular file; the renamed destination remains authoritative.
    match fs::symlink_metadata(&temporary) {
        Ok(metadata) if metadata.is_file() => {
            fs::remove_file(&temporary).map_err(|e| e.to_string())?
        }
        Ok(_) => return Err("The Reader annotation temporary path is not a regular file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    let bytes = serde_json::to_vec(state).map_err(|e| e.to_string())?;
    if bytes.len() > TEXT_LIMIT {
        return Err("Reader annotation metadata exceeds 8 MB.".into());
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    let written = file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::rename(&temporary, &destination));
    if written.is_err() {
        let _ = fs::remove_file(temporary);
    }
    written.map_err(|e| e.to_string())
}
pub(super) fn snapshot_revision(root: &Path) -> Result<Option<String>> {
    root.join(STATE)
        .exists()
        .then(|| revision(&load(root)?))
        .transpose()
}

fn revision(state: &State) -> Result<String> {
    Ok(digest(
        &serde_json::to_vec(state).map_err(|e| e.to_string())?,
    ))
}
fn status(row: &Annotation, value: &str, path: Option<&str>, reason: Option<&str>) -> Status {
    Status {
        id: row.id.clone(),
        quote: row.quote.clone(),
        note: row.note.clone(),
        color: row.color.clone(),
        status: value.into(),
        path: path.map(str::to_string),
        reason: reason.map(str::to_string),
        passage_token: None,
    }
}

fn with_passage_tokens(state: &State, mut statuses: Vec<Status>) -> Vec<Status> {
    let tokens: BTreeMap<_, _> = state
        .groups
        .iter()
        .filter(|group| group.installed)
        .flat_map(|group| {
            group
                .ids
                .iter()
                .map(|id| (id.as_str(), group.token.as_str()))
        })
        .collect();
    for row in &mut statuses {
        row.passage_token = tokens
            .get(row.id.as_str())
            .map(|token| (*token).to_string());
    }
    statuses
}
struct Document {
    file: EditorFile,
    parsed: annotation_tex::Document,
    is_root: bool,
}
/// Why a candidate source cannot be checked against the saved annotations.
#[derive(Debug)]
pub(super) enum Refusal {
    /// The LaTeX analysis refused the source's structure.
    Source(String),
    Other(String),
}

impl From<String> for Refusal {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<PlanError> for Refusal {
    fn from(error: PlanError) -> Self {
        Self::Other(error.into())
    }
}

impl From<Refusal> for String {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Source(message) | Refusal::Other(message) => message,
        }
    }
}

/// How a version added to the Reader changes the highlight marks of the current source.
/// The reader cannot repair it; the agent prepares the version again.
#[derive(Debug, PartialEq, Eq)]
enum VersionRefusal {
    /// It removes the marks of this many highlights placed in the current source.
    RemovesMarks(usize),
    /// It marks a highlight more than once in a file.
    RepeatsMark,
    /// A highlight without a place in the current source would be placed automatically.
    PlacesByGuess,
    /// Its marks, or the line that loads them, would have to be written again.
    ChangesMarks,
    /// Its marks cannot be matched to the highlights.
    DamagesMarks,
}

impl VersionRefusal {
    fn message(&self) -> String {
        const CHANGES: &str = "This version was not added: it changes how your highlights are marked in the source. Ask your agent to prepare it again without changing highlight marks or the line that loads them.";
        match self {
            Self::RemovesMarks(1) => "This version was not added: it removes the mark of a highlight from the source. Ask your agent to prepare it again without removing highlight marks. If you asked for that passage to be deleted, remove its highlight in the Reader first, then ask your agent to prepare it again.".into(),
            Self::RemovesMarks(count) => format!("This version was not added: it removes the marks of {count} highlights from the source. Ask your agent to prepare it again without removing highlight marks. If you asked for those passages to be deleted, remove their highlights in the Reader first, then ask your agent to prepare it again."),
            Self::RepeatsMark => "This version was not added: it marks a highlight more than once. Ask your agent to prepare it again without copying highlight marks.".into(),
            Self::PlacesByGuess => "This version was not added: with it, a highlight that has no place yet would be placed automatically, possibly on the wrong passage. Place that highlight in Editor, then ask your agent to prepare the version again.".into(),
            // What the planner found is worded for a source the reader can repair; a
            // version is the agent's to prepare again.
            Self::ChangesMarks | Self::DamagesMarks => CHANGES.into(),
        }
    }
}

/// A refusal of `check_current`, keeping how a version changes the marks typed until it is
/// worded for the reader.
#[derive(Debug)]
enum Checked {
    Refused(Refusal),
    Version(VersionRefusal),
}

impl From<Refusal> for Checked {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<String> for Checked {
    fn from(message: String) -> Self {
        Self::Refused(message.into())
    }
}

impl From<PlanError> for Checked {
    fn from(error: PlanError) -> Self {
        Self::Refused(error.into())
    }
}

fn collect(
    root: &Path,
    root_path: &str,
    read: impl FnMut(&str) -> Result<EditorFile>,
) -> Result<BTreeMap<String, Document>> {
    analysed(root, root_path, read).map_err(String::from)
}

/// The file an `\input` or `\include` names.
fn source_path(input: &str) -> String {
    if Path::new(input).extension().is_none() {
        format!("{input}.tex")
    } else {
        input.into()
    }
}

// A file is read once but TeX prints every inclusion, including the children
// of a repeated chapter. Only reachable files can receive a new annotation.
fn repeated_sources(documents: &BTreeMap<String, Document>) -> BTreeSet<&str> {
    // Compare aliases only for the veto. Reads still use the original project path.
    let files: BTreeMap<_, _> = documents
        .keys()
        .map(|path| (Path::new(path), path.as_str()))
        .collect();
    let resolve = |input: &str| {
        use std::path::Component;
        let mut path = PathBuf::new();
        for part in Path::new(&source_path(input)).components() {
            match part {
                Component::CurDir => {}
                Component::Normal(name) => path.push(name),
                Component::ParentDir if path.pop() => {}
                _ => return None,
            }
        }
        files.get(path.as_path()).copied()
    };
    let mut seen: BTreeSet<&str> = documents
        .iter()
        .filter(|(_, file)| file.is_root)
        .map(|(path, _)| path.as_str())
        .collect();
    let mut repeated = BTreeSet::new();
    let mut pending = Vec::new();
    for doc in documents.values() {
        for input in &doc.parsed.literal_inputs {
            if let Some(path) = resolve(input) {
                if !seen.insert(path) && repeated.insert(path) {
                    pending.push(path);
                }
            }
        }
    }
    while let Some(path) = pending.pop() {
        for input in &documents[path].parsed.literal_inputs {
            if let Some(child) = resolve(input) {
                if repeated.insert(child) {
                    pending.push(child);
                }
            }
        }
    }
    repeated
}

/// The LaTeX files that the document at `root_path` reaches from its text, analysed.
/// `read` answers a file of the project at `root`.
fn analysed(
    root: &Path,
    root_path: &str,
    mut read: impl FnMut(&str) -> Result<EditorFile>,
) -> std::result::Result<BTreeMap<String, Document>, Refusal> {
    let mut files = BTreeMap::new();
    let mut pending = vec![root_path.to_string()];
    let mut total = 0;
    while let Some(path) = pending.pop() {
        if files.contains_key(&path) {
            continue;
        }
        if files.len() == 64 {
            return Err(Refusal::Other(
                "Annotation matching supports at most 64 included LaTeX files.".into(),
            ));
        }
        let file = read(&path)?;
        total += file.content.len();
        if total > 32 * 1024 * 1024 {
            return Err(Refusal::Other(
                "The annotation source exceeds 32 MB.".into(),
            ));
        }
        let is_root = path == root_path;
        let parsed = annotation_tex::analyze(&file.content, is_root)
            .map_err(|error| Refusal::Source(format!("{path}: {error}")))?;
        for input in &parsed.inputs {
            let path = source_path(input);
            if path == SUPPORT {
                return Err(Refusal::Other(
                    "The main file must load papertok-reader-annotations.tex in its preamble, not in the text.".into(),
                ));
            }
            pending.push(path);
        }
        files.insert(
            path,
            Document {
                file,
                parsed,
                is_root,
            },
        );
    }
    // A skipped environment keeps a listed command only as long as nothing the project
    // reads can carry an effect out of a group, in whichever file it is.
    if let Some(relied) = files
        .values()
        .find_map(|document| annotation_tex::relies_on_group(&document.parsed))
    {
        for (path, document) in &files {
            annotation_tex::keeps_groups(&document.file.content, Some(&document.parsed), relied)
                .map_err(|error| Refusal::Source(format!("{path}: {error}")))?;
        }
        // The files the root's preamble loads are not analysed, and one of them could
        // hold that command, or another name for it. They are read for this search only,
        // with the files they load in turn.
        let unread = |path: &str, error: String| {
            Refusal::Source(format!(
                "{path}: {error} So PaperTok cannot tell that \\{} stops at the end of the {} environment.",
                relied.0, relied.1
            ))
        };
        let document = &files[root_path];
        let preamble = &document.file.content[..document.parsed.preamble_end.unwrap_or(0)];
        let mut pending =
            annotation_tex::loaded(preamble).map_err(|error| unread(root_path, error))?;
        let mut seen = BTreeSet::new();
        while let Some(input) = pending.pop() {
            let path = source_path(&input);
            // The support file is PaperTok's own; the analysed files were searched above.
            if path == SUPPORT || files.contains_key(&path) || !seen.insert(path.clone()) {
                continue;
            }
            if Path::new(&path)
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
            {
                return Err(unread(
                    &path,
                    "The preamble loads this file from outside the project.".into(),
                ));
            }
            // A file that is not in the project comes from the TeX distribution, as a
            // package does, and is trusted as one.
            if fs::symlink_metadata(root.join(&path)).is_err() {
                continue;
            }
            if files.len() + seen.len() > 64 {
                return Err(Refusal::Other(
                    "Annotation matching supports at most 64 included LaTeX files.".into(),
                ));
            }
            let file = read(&path).map_err(|error| {
                unread(
                    &path,
                    format!("The preamble loads this file and it cannot be read. {error}"),
                )
            })?;
            total += file.content.len();
            if total > 32 * 1024 * 1024 {
                return Err(Refusal::Other(
                    "The annotation source exceeds 32 MB.".into(),
                ));
            }
            annotation_tex::keeps_groups(&file.content, None, relied)
                .map_err(|error| Refusal::Source(format!("{path}: {error}")))?;
            pending.extend(
                annotation_tex::loaded(&file.content).map_err(|error| unread(&path, error))?,
            );
        }
    }
    Ok(files)
}
fn escape_note(note: &str) -> String {
    escape_tex(note, |c| matches!(c, '\n' | '\r' | '\t'))
}
pub(super) fn generated_support(root: &Path, content: &str) -> bool {
    support_owner(root, content).is_some()
}

fn support_owner(root: &Path, content: &str) -> Option<State> {
    load(root)
        .ok()
        .filter(|state| state.support.as_deref() == Some(content) && support(state) == content)
}

// TeX reads a form feed as a paragraph. Newlines separate the definitions.
fn note_control(c: char) -> bool {
    c.is_control() && !matches!(c, '\n' | '\u{c}')
}

pub(super) fn repaired_support(root: &Path, source: &Path) -> Option<String> {
    let file = files::read(source, SUPPORT).ok()?;
    if !file.content.contains(note_control) {
        return None;
    }
    let mut state = support_owner(root, &file.content)?;
    for note in state
        .annotations
        .values_mut()
        .filter_map(|row| row.note.as_mut())
    {
        *note = note.replace(note_control, " ");
    }
    Some(support(&state))
}

pub(super) fn added_input(before: &str, after: &str) -> bool {
    after.strip_suffix(&format!("{INPUT}\n")) == Some(before)
}

fn support(state: &State) -> String {
    let mut text = String::from("% Generated by PaperTok from saved Reader annotations.\n\\RequirePackage{xcolor}\n\\RequirePackage{soul}\n\\definecolor{PaperTokyellow}{HTML}{FFF1A8}\n\\definecolor{PaperTokteal}{HTML}{B9E6DA}\n\\definecolor{PaperToksky}{HTML}{CAE8FA}\n\\definecolor{PaperTokviolet}{HTML}{E0D4F5}\n\\definecolor{PaperTokrose}{HTML}{F7CDDB}\n");
    for font in [
        "emph",
        "textbf",
        "textit",
        "textmd",
        "textnormal",
        "textrm",
        "textsf",
        "texttt",
        "textup",
        "textsl",
        "textsc",
    ] {
        text.push_str(&format!("\\soulregister\\{font}7\n"));
    }
    text.push_str("\\newcommand{\\PaperTokPassage}[2]{\\begingroup\\sethlcolor{\\csname PaperTokColor:#1\\endcsname}\\hl{#2}\\endgroup\\csname PaperTokNotes:#1\\endcsname}\n");
    for group in &state.groups {
        let rows: Vec<_> = group
            .ids
            .iter()
            .filter_map(|id| state.annotations.get(id))
            .collect();
        let Some(first) = rows.first() else {
            continue;
        };
        text.push_str(&format!(
            "\\expandafter\\def\\csname PaperTokColor:{}\\endcsname{{PaperTok{}}}\n",
            group.token, first.color
        ));
        let notes: String = rows
            .iter()
            .filter_map(|row| row.note.as_deref())
            .filter(|note| !note.trim().is_empty())
            .map(|note| format!("\\footnote{{{}}}", escape_note(note)))
            .collect();
        text.push_str(&format!(
            "\\expandafter\\def\\csname PaperTokNotes:{}\\endcsname{{{notes}}}\n",
            group.token
        ));
    }
    text
}
struct Edit {
    path: String,
    after: String,
    revision: String,
}
struct Plan {
    edits: Vec<Edit>,
    statuses: Vec<Status>,
    support: Option<String>,
}
impl Plan {
    fn revisions(&self, root: &Path, document: &str) -> Result<(String, String)> {
        let mut files = reader::source_hashes(root)?;
        let before = reader::source_digest(document, files.clone());
        let writes: BTreeMap<_, _> = self
            .edits
            .iter()
            .map(|edit| (edit.path.as_str(), edit.after.as_str()))
            .chain(self.support.as_deref().map(|text| (SUPPORT, text)))
            .collect();
        files.retain(|(path, _)| !writes.contains_key(path.as_str()));
        files.extend(
            writes
                .into_iter()
                .map(|(path, text)| (path.to_owned(), Sha256::digest(text.as_bytes()).into())),
        );
        Ok((before, reader::source_digest(document, files)))
    }
}

fn plan(
    state: &mut State,
    documents: &BTreeMap<String, Document>,
    root_file: &str,
    placement: Option<&Placement>,
) -> std::result::Result<Plan, PlanError> {
    let mut located = BTreeMap::new();
    for (path, document) in documents {
        for wrapper in &document.parsed.wrappers {
            if located
                .insert(wrapper.token.clone(), (path, wrapper))
                .is_some()
            {
                return Err(annotation_tex::REPEATED_MARK.into());
            }
            if !state
                .groups
                .iter()
                .any(|group| group.token == wrapper.token)
            {
                return Err("The source has a highlight mark that none of your highlights match. Delete that mark, or restore an earlier version from History.".into());
            }
        }
    }
    let mut replacements: BTreeMap<String, Vec<(usize, usize, String)>> = BTreeMap::new();
    let mut statuses = BTreeMap::new();
    let mut occupied: BTreeMap<String, Vec<(usize, usize, String)>> = BTreeMap::new();
    let mut remove = BTreeSet::new();
    for group in &mut state.groups {
        group.ids.retain(|id| state.annotations.contains_key(id));
        if let Some((path, wrapper)) = located.get(&group.token) {
            group.installed = true;
            group.path = (*path).clone();
            occupied.entry((*path).clone()).or_default().push((
                wrapper.body_start,
                wrapper.body_end,
                group.token.clone(),
            ));
            for id in &group.ids {
                statuses.insert(
                    id.clone(),
                    status(&state.annotations[id], "applied", Some(path), None),
                );
            }
        } else if group.ids.is_empty() {
            remove.insert(group.token.clone());
        } else if group.installed {
            for id in &group.ids {
                statuses.insert(id.clone(), status(&state.annotations[id], "needs-placement", Some(&group.path), Some("Its mark is no longer in the source. Select its passage to place it again, or remove the highlight in the Reader if the passage was deleted.")));
            }
        }
    }
    state.groups.retain(|group| !remove.contains(&group.token));
    if let Some(placement) = placement {
        if !state.annotations.contains_key(&placement.id) {
            return Err("This Reader annotation no longer exists. Reload annotations.".into());
        }
        if statuses
            .get(&placement.id)
            .is_some_and(|row| row.status == "applied")
        {
            return Err("This annotation is already placed. Its existing wrapper must remain in the source.".into());
        }
    }
    let started = std::time::Instant::now();
    // A sync can place hundreds of notes. Only inspect the include graph and
    // skipped captions once, and only if a new automatic match needs them.
    let mut printed = None;
    let mut unique = |path: &str, quote: &str| {
        let (repeated, skipped) = printed.get_or_insert_with(|| {
            let skipped = documents
                .values()
                .flat_map(|doc| annotation_tex::skipped_prose(&doc.file.content, &doc.parsed))
                .collect::<Vec<_>>();
            (repeated_sources(documents), skipped)
        });
        if repeated.contains(path) {
            return false;
        }
        let wording = annotation_tex::normalized(quote);
        !skipped.iter().any(|text| text.contains(&wording))
    };
    let mut candidates: BTreeMap<(String, usize, usize), Vec<String>> = BTreeMap::new();
    for (id, row) in &state.annotations {
        let manual = placement.filter(|p| p.id == *id);
        if statuses.contains_key(id) && manual.is_none() {
            continue;
        }
        if started.elapsed() > Duration::from_secs(5) {
            return Err(PlanError::TimeLimit);
        }
        if placement.is_some() && manual.is_none() {
            statuses.entry(id.clone()).or_insert_with(|| {
                status(
                    row,
                    "needs-placement",
                    None,
                    Some("Not placed yet. Select its passage in the source."),
                )
            });
            continue;
        }
        let spans_paragraphs = row.end_quote.is_some()
            || row
                .end_section_id
                .as_ref()
                .is_some_and(|end| end != &row.section_id)
            || row
                .end_paragraph_index
                .is_some_and(|end| end != row.paragraph_index);
        let hits = if let Some(p) = manual {
            let document = documents
                .get(&p.path)
                .ok_or("Choose a reachable LaTeX source file for this annotation.")?;
            if document.file.revision != p.expected_revision {
                return Err(
                    "The selected source changed. Reload it before placing the annotation.".into(),
                );
            }
            if p.suggested
                && (spans_paragraphs || !candidates::still_unique(documents, state, row, p)?)
            {
                return Err("The editor could not confirm a unique passage for this note. Select the passage in Editor.".into());
            }
            let start = utf16_byte(&document.file.content, p.start_utf16)?;
            let end = utf16_byte(&document.file.content, p.end_utf16)?;
            annotation_tex::safe_range(&document.file.content, document.is_root, start, end)?;
            vec![(p.path.clone(), start, end)]
        } else if spans_paragraphs {
            statuses.insert(id.clone(), status(row, "needs-placement", None, Some("It spans more than one paragraph. Select one passage in the source for it.")));
            continue;
        } else {
            let mut found = Vec::new();
            for (path, document) in documents {
                for (start, end) in
                    annotation_tex::matches(&document.file.content, &document.parsed, &row.quote)?
                {
                    found.push((path.clone(), start, end));
                }
            }
            found
        };
        match hits.as_slice() {
            [] => {
                let unmarkable = documents.values().any(|document| {
                    annotation_tex::unmarkable(&document.file.content, &document.parsed, &row.quote)
                });
                let reason = if unmarkable {
                    "Its text is in a part of the source that cannot be marked, such as a figure, a table or the references. The PDF is built without it."
                } else {
                    "Its text was not found in the source. Select its passage to place it."
                };
                statuses.insert(id.clone(), status(row, "unmatched", None, Some(reason)));
            }
            [(path, start, end)] if manual.is_some() || unique(path, &row.quote) => {
                candidates
                    .entry((path.clone(), *start, *end))
                    .or_default()
                    .push(id.clone());
            }
            _ => {
                statuses.insert(id.clone(), status(row, "ambiguous", None, Some("Its text appears more than once in the source. Select the right passage.")));
            }
        }
    }
    let ranges: Vec<_> = candidates.keys().cloned().collect();
    for ((path, start, end), ids) in candidates {
        let overlap = ranges.iter().any(|(other_path, other_start, other_end)| {
            other_path == &path
                && (*other_start, *other_end) != (start, end)
                && start < *other_end
                && *other_start < end
        });
        let existing = occupied
            .get(&path)
            .into_iter()
            .flatten()
            .find(|(a, b, _)| start < *b && *a < end);
        if overlap || existing.is_some_and(|(a, b, _)| (*a, *b) != (start, end)) {
            for id in ids {
                statuses.insert(id.clone(), status(&state.annotations[&id], "needs-placement", Some(&path), Some("It overlaps another highlight. Select exactly the same passage, or one that does not overlap.")));
            }
            continue;
        }
        if let Some((_, _, token)) = existing {
            for group in &mut state.groups {
                if group.token != *token {
                    group.ids.retain(|id| !ids.contains(id));
                }
            }
            let group = state
                .groups
                .iter_mut()
                .find(|group| group.token == *token)
                .ok_or("Missing annotation group")?;
            for id in &ids {
                if !group.ids.contains(id) {
                    group.ids.push(id.clone());
                }
            }
        } else {
            let token = state
                .groups
                .iter()
                .find(|group| !group.ids.is_empty() && group.ids.iter().all(|id| ids.contains(id)))
                .map(|group| group.token.clone())
                .unwrap_or_else(|| digest(ids.join("\0").as_bytes()));
            for group in &mut state.groups {
                group.ids.retain(|id| !ids.contains(id));
            }
            state
                .groups
                .retain(|group| !group.ids.is_empty() || located.contains_key(&group.token));
            state.groups.push(Group {
                token: token.clone(),
                ids: ids.clone(),
                path: path.clone(),
                installed: false,
            });
            let body = &documents[&path].file.content[start..end];
            replacements.entry(path.clone()).or_default().push((
                start,
                end,
                format!("\\PaperTokPassage{{{token}}}{{{body}}}"),
            ));
        }
        for id in ids {
            statuses.insert(
                id.clone(),
                status(&state.annotations[&id], "applied", Some(&path), None),
            );
        }
    }
    for group in state.groups.iter().filter(|group| group.ids.is_empty()) {
        if let Some((path, wrapper)) = located.get(&group.token) {
            let body = &documents[*path].file.content[wrapper.body_start..wrapper.body_end];
            replacements.entry((*path).clone()).or_default().push((
                wrapper.start,
                wrapper.end,
                body.to_string(),
            ));
        }
    }
    let need_support =
        !state.groups.is_empty() || state.support.is_some() || state.planned_support.is_some();
    if need_support {
        let document = &documents[root_file];
        let count = document
            .parsed
            .preamble_inputs
            .iter()
            .filter(|path| path.as_str() == SUPPORT || format!("{path}.tex") == SUPPORT)
            .count();
        if count == 0 {
            let at = document.parsed.preamble_end.ok_or(
                "Highlights need the main file to have a preamble before \\begin{document}.",
            )?;
            replacements
                .entry(root_file.into())
                .or_default()
                .push((at, at, format!("{INPUT}\n")));
        } else if count != 1 {
            // Earlier versions did not see the line after some commands and added it again
            // at every pass: those copies are whole lines, together, right before
            // \begin{document}. Any other repetition is the author's to repair.
            let line = format!("{INPUT}\n");
            let copies = line.repeat(count);
            let at = document
                .parsed
                .preamble_end
                .filter(|at| document.file.content[..*at].ends_with(&copies))
                .ok_or(
                    "The main file must load papertok-reader-annotations.tex exactly once, in its preamble.",
                )?;
            replacements.entry(root_file.into()).or_default().push((
                at - copies.len() + line.len(),
                at,
                String::new(),
            ));
        }
    }
    let mut edits = Vec::new();
    for (path, mut changes) in replacements {
        changes.sort_by_key(|(start, _, _)| *start);
        for pair in changes.windows(2) {
            if pair[0].1 > pair[1].0 {
                return Err(
                    "Two highlights would overlap in the source. Place them on separate passages."
                        .into(),
                );
            }
        }
        let file = &documents[&path].file;
        let mut after = file.content.clone();
        for (start, end, replacement) in changes.into_iter().rev() {
            after.replace_range(start..end, &replacement);
        }
        if after != file.content {
            edits.push(Edit {
                path,
                after,
                revision: file.revision.clone(),
            });
        }
    }
    Ok(Plan {
        edits,
        statuses: statuses.into_values().collect(),
        support: need_support.then(|| support(state)),
    })
}
fn utf16_byte(value: &str, offset: usize) -> Result<usize> {
    let mut units = 0;
    for (byte, ch) in value.char_indices() {
        if units == offset {
            return Ok(byte);
        }
        units += ch.len_utf16();
        if units > offset {
            return Err("The selected range splits a Unicode character.".into());
        }
    }
    if units == offset {
        Ok(value.len())
    } else {
        Err("The selected range is outside the source.".into())
    }
}
fn remember_support(state: &mut State, content: &str) {
    remember_support_hash(state, digest(content.as_bytes()));
}
fn remember_support_hash(state: &mut State, hash: String) {
    state.owned_support.retain(|known| known != &hash);
    state.owned_support.push(hash);
    // More than the forty retained source revisions; imports pin the unmodified source.
    if state.owned_support.len() > 64 {
        state.owned_support.remove(0);
    }
}

/// Explicit history restoration may rematch missing wrappers. Ordinary edits never do.
pub(super) fn after_restore(root: &Path) -> Result<()> {
    if !root.join(STATE).exists() {
        return Ok(());
    }
    let mut state = load(root)?;
    // Older editor metadata has no ownership hashes. Successful annotation
    // checkpoints provide the same evidence without trusting imported filenames.
    for hash in history::reader_annotation_support_hashes(root)? {
        remember_support_hash(&mut state, hash);
    }
    if let Some(content) = state.support.clone() {
        remember_support(&mut state, &content);
    }
    if let Some(content) = state.planned_support.clone() {
        remember_support(&mut state, &content);
    }
    for group in &mut state.groups {
        group.ids.retain(|id| state.annotations.contains_key(id));
        group.installed = false;
    }
    state.groups.retain(|group| !group.ids.is_empty());
    if root.join(SUPPORT).exists() {
        let content = files::read(root, SUPPORT)?.content;
        if state.owned_support.contains(&digest(content.as_bytes())) {
            // These definitions come from an exact, previously generated artifact.
            // Retired passages can therefore be unwrapped when their Reader note was removed.
            for line in content.lines() {
                if let Some((token, _)) = line
                    .strip_prefix("\\expandafter\\def\\csname PaperTokColor:")
                    .and_then(|line| line.split_once("\\endcsname"))
                {
                    if !state.groups.iter().any(|group| group.token == token) {
                        state.groups.push(Group {
                            token: token.into(),
                            ids: Vec::new(),
                            path: String::new(),
                            installed: false,
                        });
                    }
                }
            }
        }
    }
    save(root, &state)
}

fn apply_plan(
    root: &Path,
    state: &mut State,
    plan: &Plan,
    mut write: impl FnMut(&str, &str, &str) -> Result<()>,
    mut create: impl FnMut(&str) -> Result<()>,
    mut persist: impl FnMut(&State) -> Result<()>,
) -> Result<()> {
    if let Some(content) = &plan.support {
        let existing = if root.join(SUPPORT).exists() {
            Some(files::read(root, SUPPORT)?)
        } else {
            None
        };
        if let Some(existing) = &existing {
            if state.support.as_deref() != Some(&existing.content)
                && state.planned_support.as_deref() != Some(&existing.content)
                && content != &existing.content
                && !state.owned_support.contains(&existing.revision)
            {
                return Err("The Reader annotation support filename is already used or its generated contents changed. Restore it before applying annotations.".into());
            }
            if state.support.is_none()
                && state.planned_support.is_none()
                && !state.owned_support.contains(&existing.revision)
            {
                return Err("The Reader annotation support filename already exists. Rename that source file before applying annotations.".into());
            }
        }
        if let Some(previous) = state.support.clone() {
            remember_support(state, &previous);
        }
        remember_support(state, content);
        state.planned_support = Some(content.clone());
        persist(state)?;
        match existing {
            Some(existing) if existing.content != *content => {
                write(SUPPORT, content, &existing.revision)?
            }
            None => create(content)?,
            _ => {}
        }
        state.support = Some(content.clone());
        state.planned_support = None;
        persist(state)?;
    } else {
        persist(state)?;
    }
    for edit in &plan.edits {
        write(&edit.path, &edit.after, &edit.revision)?;
    }
    for group in &mut state.groups {
        if plan
            .statuses
            .iter()
            .any(|row| group.ids.contains(&row.id) && row.status == "applied")
        {
            group.installed = true;
        }
    }
    state.groups.retain(|group| !group.ids.is_empty());
    persist(state)
}

fn reconciliation_failure(
    project: Option<EditorProject>,
    state: &State,
    error: &str,
    kind: ReconciliationErrorKind,
) -> Result<ReaderAnnotations> {
    Ok(ReaderAnnotations {
        project,
        annotations: with_passage_tokens(
            state,
            state
                .annotations
                .values()
                .map(|row| status(row, "needs-placement", None, Some(error)))
                .collect(),
        ),
        revision: revision(state)?,
        has_verified_snapshot: state.has_verified_snapshot,
        reconciliation_error: Some(error.into()),
        reconciliation_error_kind: Some(kind),
    })
}

/// Matching ran out of time, so nothing was placed; the highlights whose marks are already
/// in `documents` keep their place and are answered as applied.
fn time_limit_failure(
    project: Option<EditorProject>,
    state: &State,
    documents: &BTreeMap<String, Document>,
) -> Result<ReaderAnnotations> {
    let mut failure = reconciliation_failure(
        project,
        state,
        MATCHING_TIME_LIMIT,
        ReconciliationErrorKind::TimeLimit,
    )?;
    let located: BTreeMap<&str, &str> = documents
        .iter()
        .flat_map(|(path, document)| {
            document
                .parsed
                .wrappers
                .iter()
                .map(move |wrapper| (wrapper.token.as_str(), path.as_str()))
        })
        .collect();
    for group in &state.groups {
        let Some(path) = located.get(group.token.as_str()) else {
            continue;
        };
        for row in &mut failure.annotations {
            if group.ids.contains(&row.id) {
                row.status = "applied".into();
                row.path = Some((*path).to_string());
                row.reason = None;
            }
        }
    }
    Ok(failure)
}

/// What reconciliation needs from the running app besides the project folder.
trait Host {
    /// The live collaboration copy of a source file, when the project has one.
    fn join(&self, path: &str) -> Result<Option<EditorFile>>;
    /// Writes reconciled source through the editor's ordinary write path.
    fn write(&self, path: &str, content: &str, expected_revision: &str) -> Result<()>;
    /// Records and announces that reconciliation changed the source.
    fn source_changed(&self);
}
struct App<'a> {
    app: &'a AppHandle,
    lease: &'a Session,
    paper_key: &'a str,
}
impl Host for App<'_> {
    fn join(&self, path: &str) -> Result<Option<EditorFile>> {
        realtime::join_document(self.app, &self.lease.uid, self.paper_key, path)
    }
    fn write(&self, path: &str, content: &str, expected_revision: &str) -> Result<()> {
        write_file_locked(
            self.app,
            self.lease,
            self.paper_key,
            path,
            content,
            expected_revision,
            "Reader annotations",
        )
        .map(|_| ())
    }
    fn source_changed(&self) {
        library::record_activity(self.app, self.lease, self.paper_key);
        changed(self.app, &self.lease.uid, self.paper_key);
    }
}

/// The caller holds OPERATIONS. An optional snapshot updates saved desired state first.
pub(super) fn reconcile(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    incoming: Option<Snapshot>,
    placement: Option<&Placement>,
    root_override: Option<&str>,
) -> Result<ReaderAnnotations> {
    lease.check()?;
    let root = root(app, &lease.uid, paper_key)?;
    let host = App {
        app,
        lease,
        paper_key,
    };
    reconcile_at(
        &host,
        &root,
        lease,
        paper_key,
        incoming,
        placement,
        root_override,
    )
}

fn reconcile_at(
    host: &dyn Host,
    root: &Path,
    lease: &Session,
    paper_key: &str,
    incoming: Option<Snapshot>,
    placement: Option<&Placement>,
    root_override: Option<&str>,
) -> Result<ReaderAnnotations> {
    let mut state = if has_source_project(root) {
        load(root)?
    } else {
        State::default()
    };
    {
        let mut pending_guard = PENDING
            .lock()
            .map_err(|_| "Reader annotations are unavailable.")?;
        let pending = pending_scope(&mut pending_guard, lease);
        if let Some((_, previous)) = pending.papers.iter().find(|(key, _)| key == paper_key) {
            state = previous.clone();
        }
        let synced = incoming.is_some();
        if let Some(incoming) = incoming {
            merge(&mut state, incoming)?;
        }
        if !has_source_project(root) {
            let result = ReaderAnnotations {
                project: None,
                annotations: state
                    .annotations
                    .values()
                    .map(|row| {
                        status(
                            row,
                            "unmatched",
                            None,
                            Some(
                                "This paper has no source in Editor yet. Open or import it to place this highlight.",
                            ),
                        )
                    })
                    .collect(),
                revision: revision(&state)?,
                has_verified_snapshot: state.has_verified_snapshot,
                reconciliation_error: None,
                reconciliation_error_kind: None,
            };
            // A read keeps the table as it is: only a sync stores a snapshot.
            if !synced {
                drop(pending_guard);
                lease.check()?;
                return Ok(result);
            }
            // A full table lets go of the least recently synced paper; its Reader
            // stores it again on its next sync.
            let others = pending
                .papers
                .iter()
                .filter(|(key, _)| key.as_str() != paper_key);
            let evicted = others.clone().count().saturating_sub(PENDING_PAPERS - 1);
            let pending_bytes = others.skip(evicted).try_fold(0usize, |total, (_, state)| {
                serde_json::to_vec(state)
                    .map(|bytes| total.saturating_add(bytes.len()))
                    .map_err(|e| e.to_string())
            })?;
            if pending_bytes
                .saturating_add(serde_json::to_vec(&state).map_err(|e| e.to_string())?.len())
                > 32 * 1024 * 1024
            {
                return Err("Highlights waiting for papers without a source exceed 32 MB. Open one of those papers in Editor first.".into());
            }
            pending.papers.retain(|(key, _)| key != paper_key);
            pending.papers.drain(..evicted);
            pending.papers.push((paper_key.into(), state));
            drop(pending_guard);
            lease.check()?;
            return Ok(result);
        }
        pending.papers.retain(|(key, _)| key != paper_key);
    }
    if let Some(placement) = placement {
        if placement.expected_annotations_revision != revision(&state)? {
            return Err(
                "Reader annotations changed. Reload them before placing this passage.".into(),
            );
        }
        if placement.suggested
            && (realtime::is_connected_locked(&lease.uid, paper_key)?
                || !candidates::has_write_access(root)?)
        {
            return Err("Automatic placement needs a writable local project.".into());
        }
    }
    if state.annotations.is_empty()
        && state.groups.is_empty()
        && state.support.is_none()
        && state.planned_support.is_none()
    {
        if !state.paper_id.is_empty() {
            lease.commit(|| save(root, &state))?;
        }
        return Ok(ReaderAnnotations {
            project: Some(lease.commit(|| snapshot(root, paper_key))?),
            annotations: Vec::new(),
            revision: revision(&state)?,
            has_verified_snapshot: state.has_verified_snapshot,
            reconciliation_error: None,
            reconciliation_error_kind: None,
        });
    }
    let project = lease.commit(|| snapshot(root, paper_key))?;
    let document = root_override
        .map(str::to_string)
        .or(project.root_file.clone())
        .ok_or("Choose a LaTeX root document before applying Reader annotations.")?;
    // Joining a live document can fail for reasons that say nothing about the source.
    let mut live_failed = false;
    let documents = match collect(root, &document, |path| match host.join(path) {
        Ok(Some(file)) => Ok(file),
        Ok(None) => files::read(root, path),
        Err(error) => {
            live_failed = true;
            Err(error)
        }
    }) {
        Ok(documents) => documents,
        Err(error) => {
            lease.commit(|| save(root, &state))?;
            let kind = if live_failed {
                ReconciliationErrorKind::LiveCollaboration
            } else {
                ReconciliationErrorKind::Source
            };
            return reconciliation_failure(Some(project), &state, &error, kind);
        }
    };
    lease.commit(|| save(root, &state))?;
    let mut planned_state = state.clone();
    let plan = match plan(&mut planned_state, &documents, &document, placement) {
        Ok(plan) => plan,
        Err(PlanError::TimeLimit) if placement.is_none() => {
            return time_limit_failure(Some(project), &state, &documents);
        }
        Err(error) if placement.is_none() => {
            let kind = error.kind();
            return reconciliation_failure(Some(project), &state, &String::from(error), kind);
        }
        Err(error) => return Err(error.into()),
    };
    if realtime::is_connected_locked(&lease.uid, paper_key)? {
        let mut paths: Vec<&str> = plan.edits.iter().map(|edit| edit.path.as_str()).collect();
        if plan.support.is_some() {
            paths.push(SUPPORT);
        }
        for path in paths {
            if !root.join(path).exists() || host.join(path)?.is_none() {
                lease.commit(|| save(root, &state))?;
                return reconciliation_failure(Some(project), &state, "Your highlights cannot be added while live Overleaf editing is on. Pause it, sync the project, then reconnect.", ReconciliationErrorKind::LiveCollaboration);
            }
        }
    }
    let current_support = if plan.support.is_some() && root.join(SUPPORT).exists() {
        Some(files::read(root, SUPPORT)?)
    } else {
        None
    };
    let mut writes = Vec::new();
    if let (Some(content), Some(current)) = (&plan.support, &current_support) {
        if content != &current.content {
            writes.push((SUPPORT, content.as_str(), current.revision.as_str()));
        }
    }
    writes.extend(plan.edits.iter().map(|edit| {
        (
            edit.path.as_str(),
            edit.after.as_str(),
            edit.revision.as_str(),
        )
    }));
    if let Err(error) = realtime::preflight_writes(&lease.uid, paper_key, &writes) {
        return reconciliation_failure(
            Some(project),
            &state,
            &error,
            ReconciliationErrorKind::LiveCollaboration,
        );
    }
    let source_changed = !plan.edits.is_empty()
        || plan
            .support
            .as_ref()
            .is_some_and(|content| state.support.as_ref() != Some(content));
    let revisions = if source_changed {
        lease.commit(|| reader_change::begin(root, reader_change::Kind::Annotations))?;
        lease.commit(|| history::capture(root, "Before Reader annotations"))?;
        Some(plan.revisions(root, &document)?)
    } else {
        None
    };
    // Metadata saves are guarded individually; OT itself also checks the captured account lease.
    let result = apply_plan(
        root,
        &mut planned_state,
        &plan,
        |path, content, expected| host.write(path, content, expected),
        |content| {
            lease.commit(|| {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(root.join(SUPPORT))
                    .map_err(|e| e.to_string())?;
                file.write_all(content.as_bytes())
                    .and_then(|_| file.sync_all())
                    .map_err(|e| e.to_string())
            })
        },
        |state| lease.commit(|| save(root, state)),
    );
    result?;
    lease.check()?;
    if let Some((before, expected)) = revisions {
        lease.commit(|| reader_change::annotated(root, &before, &expected))?;
        lease.commit(|| history::capture(root, "Reader annotations"))?;
        host.source_changed();
    }
    Ok(ReaderAnnotations {
        project: Some(lease.commit(|| snapshot(root, paper_key))?),
        annotations: with_passage_tokens(&planned_state, plan.statuses),
        revision: revision(&planned_state)?,
        has_verified_snapshot: planned_state.has_verified_snapshot,
        reconciliation_error: None,
        reconciliation_error_kind: None,
    })
}
/// A proposed Reader version keeps every highlight already placed in the source.
/// Inspect candidate source against the current trusted metadata without writing either.
/// Answers how many highlights the candidate leaves out because they have no place in it.
pub(super) fn require_current(
    metadata_root: &Path,
    source_root: &Path,
    document: &str,
) -> Result<usize> {
    check_current(metadata_root, source_root, document).map_err(String::from)
}

/// `require_current`, telling a source the LaTeX analysis refuses apart from
/// annotation states the Reader can repair.
///
/// A highlight placed in the source at `metadata_root` must stay placed in `source_root`.
/// One without a place there may stay without one, and is counted in the answer. When both
/// roots are the same folder, the candidate is its own baseline: nothing it leaves out
/// can have been placed before.
pub(super) fn check_current(
    metadata_root: &Path,
    source_root: &Path,
    document: &str,
) -> std::result::Result<usize, Refusal> {
    checked(metadata_root, source_root, document).map_err(|refusal| match refusal {
        Checked::Refused(refusal) => refusal,
        Checked::Version(change) => Refusal::Other(change.message()),
    })
}

fn checked(
    metadata_root: &Path,
    source_root: &Path,
    document: &str,
) -> std::result::Result<usize, Checked> {
    let mut state = load(metadata_root)?;
    let version = metadata_root != source_root;
    let trusted = version.then(|| state.clone());
    let documents = match analysed(source_root, document, |path| files::read(source_root, path)) {
        Err(Refusal::Source(detail)) => {
            return Err(if version && repeats_a_mark(metadata_root, source_root)? {
                Checked::Version(VersionRefusal::RepeatsMark)
            } else {
                Refusal::Source(detail).into()
            });
        }
        documents => documents?,
    };
    let planned = match plan(&mut state, &documents, document, None) {
        Ok(planned) => planned,
        // The version's marks do not match the highlights. The live source's own error, or
        // its pending updates, are said first.
        Err(PlanError::Refused(error)) => match trusted {
            Some(live_state) => {
                placed_before(live_state, metadata_root, document)?;
                return Err(Checked::Version(VersionRefusal::DamagesMarks));
            }
            None => return Err(Refusal::Other(error).into()),
        },
        Err(error) => return Err(error.into()),
    };
    if !state.has_verified_snapshot {
        return Err(Refusal::Other("Your highlights and notes have not reached Editor yet. Open the paper in the Reader while online, then try again.".into()).into());
    }
    let now = applied(&planned.statuses);
    let before = match trusted {
        Some(live_state) => placed_before(live_state, metadata_root, document)?,
        None => now.clone(),
    };
    let dropped = before.difference(&now).count();
    if dropped > 0 {
        return Err(Checked::Version(VersionRefusal::RemovesMarks(dropped)));
    }
    // A version cannot change the support file (`check_target`): its copy is the current
    // source's. When that one is stale, `placed_before` has said so if Editor can update
    // it; when the current source cannot be analysed, only the version can repair it.
    let stale = !version
        && planned.support.as_ref().is_some_and(|expected| {
            files::read(source_root, SUPPORT).map_or(true, |file| file.content != *expected)
        });
    if !planned.edits.is_empty() || stale {
        if !planned.edits.is_empty() && now.difference(&before).next().is_some() {
            return Err(Checked::Version(VersionRefusal::PlacesByGuess));
        }
        // The live source needs no update (`placed_before`), so the version is what would
        // have to be written again.
        return Err(if version {
            Checked::Version(VersionRefusal::ChangesMarks)
        } else {
            Refusal::Other(OUT_OF_DATE.into()).into()
        });
    }
    Ok(planned.statuses.len() - now.len())
}

const OUT_OF_DATE: &str = "Your highlights in the source need updating first. Open the paper in Editor to update them, then try again.";

fn applied(statuses: &[Status]) -> BTreeSet<String> {
    statuses
        .iter()
        .filter(|row| row.status == "applied")
        .map(|row| row.id.clone())
        .collect()
}

/// The ids of the highlights placed in the live source at `metadata_root`, planned with the
/// saved state `live_state`.
fn placed_before(
    mut live_state: State,
    metadata_root: &Path,
    document: &str,
) -> std::result::Result<BTreeSet<String>, Refusal> {
    match analysed(metadata_root, document, |path| {
        files::read(metadata_root, path)
    }) {
        Ok(live_documents) => {
            let live = plan(&mut live_state, &live_documents, document, None)?;
            // Until the source has every mark the saved highlights plan, what is placed in
            // it is not known. Its support file is the current source's too: a version
            // cannot change it, so one that is missing or stale is not the version's doing.
            if !live.edits.is_empty()
                || live.support.as_ref().is_some_and(|expected| {
                    files::read(metadata_root, SUPPORT)
                        .map_or(true, |file| file.content != *expected)
                })
            {
                return Err(Refusal::Other(OUT_OF_DATE.into()));
            }
            Ok(applied(&live.statuses))
        }
        // The version may repair a live source the analysis refuses. The marks of that
        // source are then found lexically in every LaTeX file of the project, and each
        // highlight marked there must stay placed.
        Err(Refusal::Source(_)) => {
            let mut marked = BTreeSet::new();
            for file in tex_files(metadata_root)? {
                marked.extend(marks_in(&file.content, &live_state));
            }
            Ok(live_state
                .groups
                .iter()
                .filter(|group| marked.contains(&group.token))
                .flat_map(|group| &group.ids)
                .filter(|id| live_state.annotations.contains_key(*id))
                .cloned()
                .collect())
        }
        Err(refusal) => Err(refusal),
    }
}

/// Whether a LaTeX file of the version at `source_root` marks a highlight more than once
/// while the same file of the live source at `metadata_root` does not.
fn repeats_a_mark(metadata_root: &Path, source_root: &Path) -> Result<bool> {
    let repeats = |source: &str| {
        let mut seen = BTreeSet::new();
        annotation_tex::scanned_tokens(source)
            .into_iter()
            .any(|token| !seen.insert(token))
    };
    for file in tex_files(source_root)? {
        if repeats(&file.content)
            && !(metadata_root.join(&file.path).is_file()
                && repeats(&files::read(metadata_root, &file.path)?.content))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Every `.tex` file of the project at `root` but the generated support file, outside the
/// project's metadata folders.
fn tex_files(root: &Path) -> Result<Vec<EditorFile>> {
    let mut found = Vec::new();
    let mut total = 0;
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() != 1 || !matches!(entry.file_name().to_str(), Some(".research" | ".git"))
        })
    {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_type().is_file()
            || entry.path().extension().and_then(|value| value.to_str()) != Some("tex")
        {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|error| error.to_string())?;
        let path = platform::slashed(relative).ok_or("Source filenames must be valid UTF-8.")?;
        if path == SUPPORT {
            continue;
        }
        let file = files::read(root, &path)?;
        total += file.content.len();
        if total > 32 * 1024 * 1024 {
            return Err("The annotation source exceeds 32 MB.".into());
        }
        found.push(file);
    }
    Ok(found)
}

/// The LaTeX analysis `check_current` starts with, without the saved annotations.
pub(super) fn check_source(source_root: &Path, document: &str) -> std::result::Result<(), Refusal> {
    analysed(source_root, document, |path| files::read(source_root, path)).map(|_| ())
}

/// What an agent's text would do to the passage marks of a file, when PaperTok refuses it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MarkChange {
    /// It loses the mark with this token.
    Removed(String),
    /// It has the mark with this token more than once.
    Repeated(String),
    /// It adds a mark with this token that the file did not have.
    Added(String),
    /// It removes or repeats the root file's line that loads the support file.
    SupportInput,
    /// It cannot be analysed for passage marks; the analysis error.
    Unreadable(String),
    /// The file could not be analysed before the edit either, and the edit does not
    /// repair it; the analysis error.
    StillUnreadable(String),
}

impl MarkChange {
    /// What a prepared passage does and what to do instead, for the agent, after "Not
    /// prepared:". A passage is checked alone, so a mark cannot move from one to another.
    pub(crate) fn passage_message(&self, path: &str) -> String {
        let message = self.message(path);
        match self {
            Self::Removed(_) | Self::Repeated(_) => format!(
                "{message} To move it to another passage, prepare one passage that contains both places."
            ),
            _ => message,
        }
    }

    /// What the edit does and what to do instead, for the agent, after "Not saved:".
    pub(crate) fn message(&self, path: &str) -> String {
        match self {
            Self::Removed(token) => format!("this edit removes the passage mark \\PaperTokPassage{{{token}}}{{...}} from {path}. Keep that wrapper around the passage it marks, in this file: a mark cannot move to another file. You may move it within {path}, change or translate the text inside it, and edit the text around it. If the reader asked you to delete that passage, tell them to remove its highlight in the Reader first."),
            Self::Repeated(token) => format!("after this edit the passage mark \\PaperTokPassage{{{token}}}{{...}} appears more than once in {path}. Keep it exactly once and delete the extra copy."),
            Self::Added(token) => format!("this edit adds the passage mark \\PaperTokPassage{{{token}}}{{...}}, which {path} did not have. Only PaperTok places passage marks, from the reader's highlights; remove it. If a highlight is missing from the source, tell the reader to place it in Editor."),
            Self::SupportInput => format!("this edit removes or repeats the line {INPUT} in {path}. It loads the reader's highlights; keep it exactly once, in the preamble."),
            Self::Unreadable(error) => format!("after this edit, {path} cannot be checked for passage marks. {error} Write that LaTeX another way, or leave it as it was."),
            Self::StillUnreadable(error) => format!("{path} already cannot be checked for passage marks, and this edit does not repair it. {error} Repair that LaTeX in this edit, keeping every \\PaperTokPassage{{token}}{{text}} wrapper of the file."),
        }
    }
}

/// The marks a source has, when the analysis refuses it: the lexical scan's, and every
/// saved highlight's mark the text names literally, which the scan's mask can hide.
fn marks_in(source: &str, state: &State) -> BTreeSet<String> {
    let mut marks: BTreeSet<String> = annotation_tex::scanned_tokens(source).into_iter().collect();
    marks.extend(
        state
            .groups
            .iter()
            .filter(|group| annotation_tex::names_mark(source, &group.token))
            .map(|group| group.token.clone()),
    );
    marks
}

/// Refuses an agent's write to `path` that would lose a passage mark, repeat one or add
/// one the file did not have. See `kept_marks`.
pub(super) fn require_kept_marks(root: &Path, path: &str, before: &str, after: &str) -> Result<()> {
    match kept_marks(root, path, before, after, true)? {
        Some(change) => Err(format!("Not saved: {}", change.message(path))),
        None => Ok(()),
    }
}

/// Whether `after`, which replaces `before` as the text of `path`, keeps every passage mark
/// and the root file's line that loads the support file. Moving a mark within the file,
/// changing the text inside it and editing around it are accepted. Only PaperTok places
/// marks, so an added one is refused even when its token is well formed: reconciliation
/// would refuse a token it did not record, and a token it did record already belongs to a
/// passage elsewhere. Losing a mark is accepted where reconciliation asks for its deletion:
/// no saved highlight records it, or another file the root document reaches has it too.
///
/// `whole` says that `after` is what the file will be. A prepared passage is not: other
/// passages of the same version may still repair a file the analysis refuses, so its marks
/// are then compared by the lexical scan.
pub(crate) fn kept_marks(
    root: &Path,
    path: &str,
    before: &str,
    after: &str,
    whole: bool,
) -> Result<Option<MarkChange>> {
    let stem = SUPPORT.trim_end_matches(".tex");
    if !annotation_tex::mentions_passages(before)
        && !annotation_tex::mentions_passages(after)
        && !before.contains(stem)
    {
        return Ok(None);
    }
    let root_file = selected_root(&project::read_manifest(root)?);
    let is_root = root_file.as_deref() == Some(path);
    let analysis = |source: &str| {
        (annotation_tex::mentions_passages(source) || (is_root && source.contains(stem)))
            .then(|| annotation_tex::analyze(source, is_root))
    };
    let (before_analysis, after_analysis) = (analysis(before), analysis(after));
    let loads_support = |document: &annotation_tex::Document| {
        document
            .preamble_inputs
            .iter()
            .filter(|input| input.as_str() == SUPPORT || input.as_str() == stem)
            .count()
    };
    if let Some(Ok(document)) = &before_analysis {
        if is_root && loads_support(document) == 1 {
            let kept = match &after_analysis {
                Some(Ok(document)) => loads_support(document) == 1,
                // The written text cannot be analysed; the marks below say why, if it has any.
                Some(Err(_)) => true,
                None => false,
            };
            if !kept {
                return Ok(Some(MarkChange::SupportInput));
            }
        }
    }
    if !annotation_tex::mentions_passages(before) && !annotation_tex::mentions_passages(after) {
        return Ok(None);
    }
    let tokens = |analysis: &Option<Result<annotation_tex::Document>>| match analysis {
        Some(Ok(document)) => document
            .wrappers
            .iter()
            .map(|wrapper| wrapper.token.clone())
            .collect(),
        _ => BTreeSet::new(),
    };
    // The marks of a file the analysis refuses are still kept, known lexically: the agent
    // may repair the file, but not by deleting them.
    let saved = match &before_analysis {
        Some(Err(_)) => Some(load(root)?),
        _ => None,
    };
    let kept = match &saved {
        Some(state) => marks_in(before, state),
        None => tokens(&before_analysis),
    };
    let written = match &after_analysis {
        Some(Err(error)) => {
            let mut seen = BTreeSet::new();
            if let Some(token) = annotation_tex::scanned_tokens(after)
                .into_iter()
                .find(|token| !seen.insert(token.clone()))
            {
                return Ok(Some(MarkChange::Repeated(token)));
            }
            match &saved {
                Some(state) if !whole => marks_in(after, state),
                Some(_) => return Ok(Some(MarkChange::StillUnreadable(error.clone()))),
                None => return Ok(Some(MarkChange::Unreadable(error.clone()))),
            }
        }
        analysis => tokens(analysis),
    };
    let lost: Vec<&String> = kept.difference(&written).collect();
    if !lost.is_empty() {
        let state = match saved {
            Some(state) => state,
            None => load(root)?,
        };
        let elsewhere: BTreeSet<String> = root_file
            .and_then(|root_file| collect(root, &root_file, |file| files::read(root, file)).ok())
            .into_iter()
            .flatten()
            .filter(|(file, _)| file != path)
            .flat_map(|(_, document)| document.parsed.wrappers)
            .map(|wrapper| wrapper.token)
            .collect();
        if let Some(token) = lost.into_iter().find(|token| {
            state.groups.iter().any(|group| &&group.token == token) && !elsewhere.contains(*token)
        }) {
            return Ok(Some(MarkChange::Removed(token.clone())));
        }
    }
    if let Some(token) = written.difference(&kept).next() {
        return Ok(Some(MarkChange::Added(token.clone())));
    }
    Ok(None)
}

/// Whether the source can be built for the reader's highlights: their marks are readable
/// and a confirmed set of them has arrived. Answers how many highlights the build leaves
/// out because they have no place in the source yet.
pub(super) fn require_buildable(state: &ReaderAnnotations) -> Result<usize> {
    if let Some(error) = &state.reconciliation_error {
        return Err(format!("The PDF was not built. {error}"));
    }
    if !state.has_verified_snapshot {
        return Err("The PDF was not built because your highlights and notes have not reached Editor yet. Open the paper in the Reader while online, then build again.".into());
    }
    Ok(state
        .annotations
        .iter()
        .filter(|row| row.status != "applied")
        .count())
}

/// Saves `rows`, in the shape the Reader sends, as the paper's confirmed highlights and
/// places the ones that match in the source of `root`, as a sync does. Answers each
/// highlight's id and status.
#[cfg(test)]
pub(super) fn sync_for_tests(root: &Path, rows: serde_json::Value) -> Vec<(String, String)> {
    let snapshot: Snapshot = serde_json::from_value(serde_json::json!({
        "paperId": "paper-1", "complete": true, "annotations": rows,
    }))
    .unwrap();
    let mut state = load(root).unwrap();
    merge(&mut state, snapshot).unwrap();
    let document = selected_root(&project::read_manifest(root).unwrap()).unwrap();
    let documents = collect(root, &document, |path| files::read(root, path)).unwrap();
    let plan = plan(&mut state, &documents, &document, None).unwrap();
    let source_changed = !plan.edits.is_empty()
        || plan
            .support
            .as_ref()
            .is_some_and(|content| state.support.as_ref() != Some(content));
    let (before, expected) = plan.revisions(root, &document).unwrap();
    apply_plan(
        root,
        &mut state,
        &plan,
        |path, text, revision| files::write(root, path, text, revision).map(|_| ()),
        |text| fs::write(root.join(SUPPORT), text).map_err(|e| e.to_string()),
        |state| save(root, state),
    )
    .unwrap();
    if source_changed {
        reader_change::annotated(root, &before, &expected).unwrap();
    }
    plan.statuses
        .into_iter()
        .map(|row| (row.id, row.status))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn row(id: &str, quote: &str, note: Option<&str>) -> Annotation {
        Annotation {
            id: id.into(),
            quote: quote.into(),
            note: note.map(str::to_string),
            color: "yellow".into(),
            kind: "user".into(),
            level: "passage".into(),
            language: "en".into(),
            section_id: "body".into(),
            paragraph_index: 0,
            occurrence: None,
            end_section_id: None,
            end_paragraph_index: None,
            end_quote: None,
        }
    }
    fn snapshot(rows: Vec<Annotation>, complete: bool) -> Snapshot {
        Snapshot {
            paper_id: "paper-1".into(),
            canonical_revision: None,
            complete,
            annotations: rows,
        }
    }
    pub(super) fn fixture(body: &str) -> source::Staging {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            staged.path().join("main.tex"),
            format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n"),
        )
        .unwrap();
        project::open(staged.path()).unwrap();
        fs::write(staged.path().join(".research/papertok-source"), "import").unwrap();
        history::capture(staged.path(), "Imported source").unwrap();
        staged
    }
    fn documents(root: &Path) -> BTreeMap<String, Document> {
        collect(root, "main.tex", |path| files::read(root, path)).unwrap()
    }
    fn apply(root: &Path, state: &mut State, plan: &Plan) -> Result<()> {
        apply_plan(
            root,
            state,
            plan,
            |path, text, revision| files::write(root, path, text, revision).map(|_| ()),
            |text| fs::write(root.join(SUPPORT), text).map_err(|e| e.to_string()),
            |state| save(root, state),
        )
    }
    fn reconcile_fixture(root: &Path, state: &mut State) -> Plan {
        let plan = plan(state, &documents(root), "main.tex", None).unwrap();
        apply(root, state, &plan).unwrap();
        plan
    }
    fn report(state: &State, statuses: Vec<Status>) -> ReaderAnnotations {
        ReaderAnnotations {
            project: None,
            annotations: with_passage_tokens(state, statuses),
            revision: revision(state).unwrap(),
            has_verified_snapshot: state.has_verified_snapshot,
            reconciliation_error: None,
            reconciliation_error_kind: None,
        }
    }

    /// Saves highlights whose marks carry `tokens`, as reconciliation records them.
    fn record_marks(root: &Path, tokens: &[&str]) {
        let mut state = State {
            paper_id: "paper-1".into(),
            ..State::default()
        };
        for (index, token) in tokens.iter().enumerate() {
            let id = format!("h{index}");
            state
                .annotations
                .insert(id.clone(), row(&id, "marked words", None));
            state.groups.push(Group {
                token: (*token).into(),
                ids: vec![id],
                path: "main.tex".into(),
                installed: true,
            });
        }
        save(root, &state).unwrap();
    }
    fn document(body: &str) -> String {
        format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n")
    }
    fn mark(token: &str, text: &str) -> String {
        format!("\\PaperTokPassage{{{token}}}{{{text}}}")
    }

    #[test]
    fn an_agent_write_keeps_each_passage_mark_once_wherever_it_moves() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        record_marks(root, &[&a, &b]);
        let before = document(&format!(
            "First {} here.\n\nSecond {} there.",
            mark(&a, "marked words"),
            mark(&b, "other words")
        ));
        let check = |after: String| require_kept_marks(root, "main.tex", &before, &after);

        // Moving a mark, translating its text and writing around it keep every token once.
        check(document(&format!(
            "New opening.\n\nSecond {} there.\n\nFirst {} here, and more.",
            mark(&b, "other words"),
            mark(&a, "palabras marcadas")
        )))
        .unwrap();

        let lost = check(document(&format!(
            "First marked words here.\n\nSecond {} there.",
            mark(&b, "other words")
        )))
        .unwrap_err();
        assert!(lost.starts_with("Not saved"), "{lost}");
        assert!(lost.contains(&a) && !lost.contains(&b), "{lost}");
        assert!(
            lost.contains("remove its highlight in the Reader"),
            "{lost}"
        );
        assert!(lost.contains("cannot move to another file"), "{lost}");

        let repeated = check(document(&format!(
            "First {} here.\n\nSecond {} there. {}",
            mark(&a, "marked words"),
            mark(&b, "other words"),
            mark(&a, "copied words")
        )))
        .unwrap_err();
        assert!(repeated.starts_with("Not saved"), "{repeated}");
        assert!(
            repeated.contains(&a) && !repeated.contains(&b),
            "{repeated}"
        );

        let invented = "c".repeat(64);
        let added = check(document(&format!(
            "First {} here.\n\nSecond {} there. {}",
            mark(&a, "marked words"),
            mark(&b, "other words"),
            mark(&invented, "new words")
        )))
        .unwrap_err();
        assert!(added.starts_with("Not saved"), "{added}");
        assert!(added.contains(&invented), "{added}");
    }

    /// A project whose main file has the two shapes that used to refuse a whole paper:
    /// closed `\makeatletter` blocks in the preamble, and an inline bibliography whose
    /// head changes category codes and never closes `\makeatletter`, with text after it.
    fn shaped() -> source::Staging {
        let staged = fixture("Replaced below.");
        fs::write(
            staged.path().join("main.tex"),
            concat!(
                "\\documentclass{article}\n",
                "\\makeatletter\n",
                "\\def\\input@path{{figures/}}\n",
                "\\makeatother\n",
                "\\makeatletter\n",
                "\\let\\newthing\\newthing@old\n",
                "\\makeatother\n",
                "\\begin{document}\n",
                "A sentence before the references.\n\n",
                "\\begin{thebibliography}{9}%\n",
                "\\makeatletter\n",
                "\\providecommand \\@cleanlink [0]{\\catcode `\\\\12\\catcode `\\%12\\relax}%\n",
                "\\providecommand \\Shut [1]{\\csname item#1\\endcsname}%\n",
                "\\let\\inner@list\\@empty\n",
                "\\bibitem [{Author(2020)}]{key}%\n",
                "  A.~Author, \\emph {Title in the references} (2020)\\Shut {Stop}%\n",
                "\\end{thebibliography}\n\n",
                "\\appendix\n\\section{Proof}\n",
                "A sentence after the references.\n",
                "\\end{document}\n",
            ),
        )
        .unwrap();
        staged
    }

    #[test]
    fn closed_blocks_and_an_inline_bibliography_no_longer_refuse_the_paper() {
        let staged = shaped();
        let root = staged.path();
        check_source(root, "main.tex").unwrap();
        let highlight = |id: &str, quote: &str| {
            serde_json::json!({
                "id": id, "quote": quote, "color": "yellow", "kind": "user",
                "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            })
        };
        // Highlights are placed before and after the bibliography, never inside it.
        let statuses = sync_for_tests(
            root,
            serde_json::json!([
                highlight("after", "after the references"),
                highlight("before", "before the references"),
                highlight("inside", "Title in the references"),
            ]),
        );
        assert_eq!(
            statuses,
            [
                ("after".to_string(), "applied".to_string()),
                ("before".to_string(), "applied".to_string()),
                ("inside".to_string(), "unmatched".to_string()),
            ]
        );
        let placed = files::read(root, "main.tex").unwrap().content;
        let parsed = annotation_tex::analyze(&placed, true).unwrap();
        let bodies: Vec<&str> = parsed
            .wrappers
            .iter()
            .map(|wrapper| &placed[wrapper.body_start..wrapper.body_end])
            .collect();
        assert_eq!(bodies, ["before the references", "after the references"]);
        assert!(placed.contains("\\emph {Title in the references}"));
        assert_eq!(check_current(root, root, "main.tex").unwrap(), 1);
        // The highlight inside the bibliography is told apart from one whose text is
        // nowhere in the source.
        let mut state = load(root).unwrap();
        merge(
            &mut state,
            snapshot(
                vec![
                    row("inside", "Title in the references", None),
                    row("nowhere", "Words that are nowhere", None),
                ],
                false,
            ),
        )
        .unwrap();
        let planned = plan(&mut state, &documents(root), "main.tex", None).unwrap();
        let reason = |id: &str| {
            let row = planned.statuses.iter().find(|row| row.id == id).unwrap();
            assert_eq!(row.status, "unmatched");
            row.reason.clone().unwrap()
        };
        assert_ne!(reason("inside"), reason("nowhere"));
        // A version that edits around the marks is accepted; one that drops the mark
        // after the bibliography is refused.
        let edited = candidate(root, "\\section{Proof}", "\\section{Demostración}");
        assert_eq!(check_current(root, edited.path(), "main.tex").unwrap(), 1);
        let after = &placed[parsed.wrappers[1].start..parsed.wrappers[1].end];
        let dropped = candidate(root, after, "after the references");
        assert_eq!(
            version_refusal(root, dropped.path()),
            Some(VersionRefusal::RemovesMarks(1))
        );
    }

    #[test]
    fn an_agent_write_keeps_the_marks_around_blocks_and_an_inline_bibliography() {
        let staged = shaped();
        let root = staged.path();
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        record_marks(root, &[&a, &b]);
        let (first, second) = (
            mark(&a, "before the references"),
            mark(&b, "after the references"),
        );
        let before = files::read(root, "main.tex")
            .unwrap()
            .content
            .replace("before the references", &first)
            .replace("after the references", &second);
        assert_eq!(
            annotation_tex::analyze(&before, true)
                .unwrap()
                .wrappers
                .len(),
            2
        );
        // The same answers for a write of the whole file and for a prepared passage.
        for whole in [true, false] {
            let change =
                |after: String| kept_marks(root, "main.tex", &before, &after, whole).unwrap();
            // Edits before and after the bibliography, and inside it, keep both marks.
            assert_eq!(
                change(
                    before
                        .replace("A sentence", "Una frase")
                        .replace("\\section{Proof}", "\\section{Demostración}")
                        .replace("A.~Author", "B.~Author")
                ),
                None
            );
            assert_eq!(
                change(before.replace(&second, "after the references")),
                Some(MarkChange::Removed(b.clone()))
            );
            // A mark cannot be kept where the analysis does not read: inside the
            // bibliography, inside a block, or after a command that would outlast one.
            for unread in [
                before
                    .replace(&second, "after the references")
                    .replace("Title in the references", &mark(&b, "Title")),
                before.replace(&second, &format!("\\makeatletter {second} \\makeatother")),
                before.replace("\\bibitem", "\\global\\relax\n\\bibitem"),
                before.replace("\\appendix", "\\makeatletter\n\\appendix"),
            ] {
                assert!(
                    matches!(change(unread.clone()), Some(MarkChange::Unreadable(_))),
                    "{unread}"
                );
            }
        }
    }

    #[test]
    fn the_line_that_loads_the_highlights_is_added_once_whatever_ends_the_preamble() {
        let highlight = serde_json::json!([{
            "id": "a", "quote": "precise scientific observation", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0,
        }]);
        for preamble in [
            "\\usepackage{graphicx}\n\\graphicspath{{figures/}}\n",
            "\\hyphenation{pa-per}\n",
            "\\setlength{\\parindent}{0pt}\n",
            "\\newtheorem{theorem}{Theorem}\n",
            "\\DeclareMathOperator{\\tr}{tr}\n",
            "\\author{A. Author}\n\\affiliation{A place}\n",
            "\\unknown{x}\n\\newcommand{\\cR}{R}\n",
            "\\unknown{x}\n\\let\\papertokalias\\relax\n",
            "\\unknown{x}\n\\makeatletter\\def\\papertok@name{}\\makeatother\n",
            "\\unknown{x} ",
        ] {
            let staged = fixture("Replaced below.");
            let root = staged.path();
            fs::write(
                root.join("main.tex"),
                format!(
                    "\\documentclass{{article}}\n{preamble}\\begin{{document}}\nA precise scientific observation.\n\\end{{document}}\n"
                ),
            )
            .unwrap();
            for _ in 0..3 {
                assert_eq!(
                    sync_for_tests(root, highlight.clone()),
                    [("a".to_string(), "applied".to_string())],
                    "{preamble}"
                );
            }
            let source = files::read(root, "main.tex").unwrap().content;
            assert_eq!(source.matches(INPUT).count(), 1, "{source}");
            assert_eq!(
                check_current(root, root, "main.tex").unwrap(),
                0,
                "{source}"
            );
        }
    }

    #[test]
    fn copies_of_the_loading_line_left_by_earlier_versions_are_removed() {
        let highlight = serde_json::json!([{
            "id": "a", "quote": "precise scientific observation", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0,
        }]);
        let source = |preamble: &str| {
            format!(
                "\\documentclass{{article}}\n\\graphicspath{{{{figures/}}}}\n{preamble}\\begin{{document}}\nA precise scientific observation.\n\\end{{document}}\n"
            )
        };
        let staged = fixture("Replaced below.");
        let root = staged.path();
        fs::write(root.join("main.tex"), source("")).unwrap();
        sync_for_tests(root, highlight.clone());
        // What three passes of an earlier version left: the line, three times.
        let placed = files::read(root, "main.tex").unwrap();
        let line = format!("{INPUT}\n");
        let tripled = placed.content.replace(&line, &line.repeat(3));
        files::write(root, "main.tex", &tripled, &placed.revision).unwrap();
        assert!(matches!(
            check_current(root, root, "main.tex"),
            Err(Refusal::Other(_))
        ));
        sync_for_tests(root, highlight.clone());
        assert_eq!(
            files::read(root, "main.tex").unwrap().content,
            placed.content
        );
        assert_eq!(check_current(root, root, "main.tex").unwrap(), 0);
        // A second copy the passes did not write stays, and is refused as before.
        let apart = placed
            .content
            .replace("\\graphicspath", &format!("{INPUT}\n\\graphicspath"));
        let current = files::read(root, "main.tex").unwrap();
        files::write(root, "main.tex", &apart, &current.revision).unwrap();
        let mut state = load(root).unwrap();
        assert!(matches!(
            plan(&mut state, &documents(root), "main.tex", None),
            Err(PlanError::Refused(_))
        ));
        assert_eq!(files::read(root, "main.tex").unwrap().content, apart);
    }

    #[test]
    fn only_a_prepared_passage_is_told_how_to_move_a_mark_to_another_passage() {
        let token = "a".repeat(64);
        for change in [
            MarkChange::Removed(token.clone()),
            MarkChange::Repeated(token.clone()),
        ] {
            // A write holds the whole file and can move the mark; a passage cannot.
            let written = change.message("main.tex");
            let prepared = change.passage_message("main.tex");
            assert!(prepared.starts_with(&written) && prepared != written);
        }
        for change in [MarkChange::Added(token), MarkChange::SupportInput] {
            assert_eq!(
                change.passage_message("main.tex"),
                change.message("main.tex")
            );
        }
    }

    #[test]
    fn a_group_escape_in_another_file_of_the_project_refuses_a_contained_command() {
        let project = |main: &str, included: &str| {
            let staged = fixture(main);
            fs::write(staged.path().join("aliases.tex"), included).unwrap();
            staged
        };
        let contained = "\\begin{figure}\\papertokg\\def\\papertoky{\\catcode`\\|=0 }\\end{figure}\n\n\\papertoky\n\nVisible text here.";
        // The escape is named in a file the body inputs; the environment is in the root.
        let aliased = project(
            &format!("\\input{{aliases}}\n\n{contained}"),
            "\\newcommand\\papertokg{\\global}\n",
        );
        assert!(matches!(
            check_source(aliased.path(), "main.tex"),
            Err(Refusal::Source(_))
        ));
        // The other way round, and an \endgroup defined in the other file.
        let reversed = project(
            "\\newcommand\\papertokg{\\global}\n\n\\input{aliases}",
            contained,
        );
        assert!(matches!(
            check_source(reversed.path(), "main.tex"),
            Err(Refusal::Source(_))
        ));
        let closed = project(
            &format!("\\input{{aliases}}\n\n{contained}"),
            "\\newcommand\\papertokg{\\endgroup}\n",
        );
        assert!(matches!(
            check_source(closed.path(), "main.tex"),
            Err(Refusal::Source(_))
        ));
        // Without one, the same two files are analysed.
        let plain = project(
            &format!("\\input{{aliases}}\n\n{contained}"),
            "\\newcommand\\papertokg{\\relax}\n",
        );
        check_source(plain.path(), "main.tex").unwrap();
    }

    #[test]
    fn a_group_escape_in_a_file_the_preamble_loads_refuses_a_contained_command() {
        // A project whose preamble is `preamble`, with a skipped environment that holds
        // a listed command, and the other files given.
        let project = |preamble: &str, others: &[(&str, &[u8])]| {
            let staged = fixture("Replaced below.");
            fs::write(
                staged.path().join("main.tex"),
                format!(
                    "\\documentclass{{article}}\n{preamble}\n\\begin{{document}}\nIntro words.\n\n\\begin{{figure}}\\papertokg\\def\\papertoky{{\\catcode`\\|=0 \\catcode`\\\\=12 }}\\end{{figure}}\n\n\\papertoky\n\nVisible text here.\n\\end{{document}}\n"
                ),
            )
            .unwrap();
            for (path, content) in others {
                fs::write(staged.path().join(path), content).unwrap();
            }
            staged
        };
        let escape: &[u8] = b"\\newcommand\\papertokg{\\global}\n";
        let plain: &[u8] =
            b"\\newcommand{\\papertokg}{\\relax}\n\\def\\half{\\frac12}\nWords of a macro file.\n";
        for (preamble, others) in [
            ("\\input{aliases}", vec![("aliases.tex", escape)]),
            ("\\include{aliases}", vec![("aliases.tex", escape)]),
            ("\\input aliases.tex ", vec![("aliases.tex", escape)]),
            ("\\InputIfFileExists{aliases}{}{}", vec![("aliases.tex", escape)]),
            // Loaded later by a hook, or only in one branch.
            ("\\AtBeginDocument{\\input{aliases}}", vec![("aliases.tex", escape)]),
            ("\\iftrue\\input{aliases}\\fi", vec![("aliases.tex", escape)]),
            // Through a file that loads it.
            (
                "\\input{macros}",
                vec![("macros.tex", b"\\input{aliases}\n" as &[u8]), ("aliases.tex", escape)],
            ),
            // The group closed by a command of the loaded file.
            (
                "\\input{aliases}",
                vec![("aliases.tex", b"\\newcommand\\papertokg{\\endgroup}\n" as &[u8])],
            ),
            // A file that cannot be searched: computed name, outside the project, not text.
            (
                "\\def\\papertokfile{aliases}\\newcommand{\\loadit}{\\input{\\papertokfile}}\\loadit",
                vec![("aliases.tex", escape)],
            ),
            ("\\input{../aliases}", vec![]),
            ("\\input{aliases}", vec![("aliases.tex", b"\xff\xfe not text" as &[u8])]),
            (
                "\\input{macros}",
                vec![("macros.tex", b"\\newcommand{\\loadit}[1]{\\input{#1}}\n" as &[u8])],
            ),
        ] {
            let staged = project(preamble, &others);
            assert!(
                matches!(
                    check_source(staged.path(), "main.tex"),
                    Err(Refusal::Source(_))
                ),
                "{preamble}"
            );
        }
        // A macro file without an escape, and a file of the TeX distribution, which is
        // not in the project: accepted, and never read as text of the paper.
        for (preamble, others) in [
            ("\\input{macros}", vec![("macros.tex", plain)]),
            (
                "\\input{macros}",
                vec![
                    ("macros.tex", b"\\input{more}\n" as &[u8]),
                    ("more.tex", plain),
                ],
            ),
            ("\\input{glyphtounicode}", vec![]),
        ] {
            let staged = project(preamble, &others);
            let root = staged.path();
            check_source(root, "main.tex").unwrap();
            assert_eq!(
                documents(root).keys().collect::<Vec<_>>(),
                ["main.tex"],
                "{preamble}"
            );
        }
        // Without a listed command in a skipped environment nothing is searched, as before.
        let staged = project("\\input{aliases}", &[("aliases.tex", escape)]);
        let root = staged.path();
        let source = fs::read_to_string(root.join("main.tex")).unwrap();
        fs::write(
            root.join("main.tex"),
            source.replace("\\catcode`\\|=0 \\catcode`\\\\=12 ", "x"),
        )
        .unwrap();
        check_source(root, "main.tex").unwrap();
    }

    #[test]
    fn an_agent_write_to_a_file_without_passage_marks_is_not_analysed() {
        let staged = fixture("Unmarked.");
        // The analysis refuses this source, but it has no marks to keep.
        let unsupported =
            "\\documentclass{article}\n\\begin{document}\nText \\fi\n\\end{document}\n";
        let plain = "\\documentclass{article}\n\\begin{document}\nUnmarked.\n\\end{document}\n";
        assert!(annotation_tex::analyze(unsupported, true).is_err());
        assert!(annotation_tex::analyze(plain, true).is_ok());
        require_kept_marks(staged.path(), "main.tex", plain, unsupported).unwrap();
        require_kept_marks(staged.path(), "notes.md", unsupported, "Rewritten.").unwrap();
    }

    #[test]
    fn an_agent_write_keeps_the_marks_of_a_file_the_analysis_refuses() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        record_marks(root, &[&a, &b]);
        let marked = format!("First {} here.", mark(&a, "marked words"));
        let other = format!("Second {} there.", mark(&b, "other words"));
        for (damaged, repaired) in [
            (
                format!("{marked} Stray \\fi.\n\n{other}"),
                format!("{marked}\n\n{other}"),
            ),
            (
                format!("{marked}\n\nSee \\url{{http://x.org/a%20b}}.\n\n{other}"),
                format!("{marked}\n\nSee \\url{{http://x.org/a\\%20b}}.\n\n{other}"),
            ),
            (
                format!("{marked}\n\n{other} {}", mark(&a, "copied words")),
                format!("{marked}\n\n{other} Copied words."),
            ),
        ] {
            let before = document(&damaged);
            assert!(annotation_tex::analyze(&before, true).is_err(), "{before}");
            let check = |after: &str| require_kept_marks(root, "main.tex", &before, after);

            let emptied = check(&document("Rewritten without marks.")).unwrap_err();
            assert!(emptied.contains(&a), "{emptied}");
            let one_left =
                check(&document(&format!("{marked}\n\nSecond other words there."))).unwrap_err();
            assert!(one_left.contains(&b), "{one_left}");
            check(&document(&repaired)).unwrap();
        }
        // Both copies of a repeated mark deleted.
        let repeated = document(&format!("{marked}\n\n{other} {}", mark(&a, "copied")));
        let deleted = require_kept_marks(
            root,
            "main.tex",
            &repeated,
            &document(&format!("First marked words here.\n\n{other} Copied.")),
        )
        .unwrap_err();
        assert!(deleted.contains(&a), "{deleted}");
        // Keeping both copies names the repeated mark for the agent.
        let kept_twice = require_kept_marks(
            root,
            "main.tex",
            &repeated,
            &format!("{repeated}% edited\n"),
        )
        .unwrap_err();
        assert!(
            kept_twice.contains(&a) && kept_twice.contains("more than once"),
            "{kept_twice}"
        );
    }

    #[test]
    fn an_agent_edit_the_analysis_cannot_read_is_refused_for_its_latex_not_its_marks() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let a = "a".repeat(64);
        record_marks(root, &[&a]);
        let before = document(&format!("First {} here.", mark(&a, "marked words")));
        let error = require_kept_marks(
            root,
            "main.tex",
            &before,
            &document(&format!(
                "First {} here.\n\nSee \\url{{http://x.org/a%20b}}.",
                mark(&a, "marked words")
            )),
        )
        .unwrap_err();
        assert!(
            error.starts_with("Not saved: after this edit, main.tex cannot be checked for passage marks. A LaTeX argument is not closed."),
            "{error}"
        );
        assert!(!error.contains("Keep each"), "{error}");
    }

    #[test]
    fn an_agent_may_delete_a_mark_reconciliation_asks_to_delete() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let (a, b, orphan) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
        record_marks(root, &[&a, &b]);

        // A mark no saved highlight records.
        let before = document(&format!(
            "First {} here.\n\nSecond {} there.",
            mark(&a, "marked words"),
            mark(&orphan, "orphan words")
        ));
        require_kept_marks(
            root,
            "main.tex",
            &before,
            &document(&format!(
                "First {} here.\n\nSecond orphan words there.",
                mark(&a, "marked words")
            )),
        )
        .unwrap();

        // A mark repeated in two files: either copy may go while the other stays.
        let main = document(&format!(
            "First {} here.\n\n\\input{{section}}",
            mark(&a, "marked words")
        ));
        let section = format!(
            "Section {} text.\n\nMore {}.\n",
            mark(&a, "copied"),
            mark(&b, "b")
        );
        fs::write(root.join("main.tex"), &main).unwrap();
        fs::write(root.join("section.tex"), &section).unwrap();
        let section_without = format!("Section copied text.\n\nMore {}.\n", mark(&b, "b"));
        require_kept_marks(root, "section.tex", &section, &section_without).unwrap();
        let main_without = document("First marked words here.\n\n\\input{section}");
        require_kept_marks(root, "main.tex", &main, &main_without).unwrap();
        // Once the other copy is gone, the last one stays.
        fs::write(root.join("section.tex"), &section_without).unwrap();
        let last = require_kept_marks(root, "main.tex", &main, &main_without).unwrap_err();
        assert!(last.contains(&a), "{last}");
        // A mark only this file has.
        let only = require_kept_marks(
            root,
            "section.tex",
            &section_without,
            "Section copied text.\n\nMore b.\n",
        )
        .unwrap_err();
        assert!(only.contains(&b), "{only}");
    }

    #[test]
    fn an_agent_write_keeps_a_saved_mark_the_lexical_scan_cannot_see() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let a = "a".repeat(64);
        record_marks(root, &[&a]);
        // LaTeX does not read this % as a comment, but the scan's mask hides the rest of
        // the line, mark included.
        let before = document(&format!(
            "See \\url{{http://x.org/a%20b}} {}.",
            mark(&a, "precise scientific observation")
        ));
        assert!(annotation_tex::analyze(&before, true).is_err());
        assert!(annotation_tex::scanned_tokens(&before).is_empty());
        let check = |after: &str| kept_marks(root, "main.tex", &before, after, true).unwrap();
        assert_eq!(
            check(&document(
                "See \\url{http://x.org/a\\%20b} precise scientific observation."
            )),
            Some(MarkChange::Removed(a.clone()))
        );
        assert_eq!(
            check(&document(&format!(
                "See \\url{{http://x.org/a\\%20b}}.\n\n{}.",
                mark(&a, "observación científica precisa")
            ))),
            None
        );
    }

    #[test]
    fn an_agent_write_to_a_file_the_analysis_already_refuses_must_repair_it() {
        let staged = fixture("Unmarked.");
        let root = staged.path();
        let a = "a".repeat(64);
        record_marks(root, &[&a]);
        let before = document(&format!(
            "First {} here. Stray \\fi.",
            mark(&a, "marked words")
        ));
        assert!(annotation_tex::analyze(&before, true).is_err());
        let translated = document(&format!(
            "Primero {} aquí. Stray \\fi.",
            mark(&a, "palabras marcadas")
        ));
        assert!(matches!(
            kept_marks(root, "main.tex", &before, &translated, true).unwrap(),
            Some(MarkChange::StillUnreadable(_))
        ));
        // A prepared passage is not the whole file: another passage of the version may
        // repair it, so its marks are compared lexically.
        assert_eq!(
            kept_marks(root, "main.tex", &before, &translated, false).unwrap(),
            None
        );
        assert_eq!(
            kept_marks(
                root,
                "main.tex",
                &before,
                &document("Primero palabras marcadas aquí. Stray \\fi."),
                false
            )
            .unwrap(),
            Some(MarkChange::Removed(a.clone()))
        );
        let repaired = document(&format!("Primero {} aquí.", mark(&a, "palabras marcadas")));
        assert_eq!(
            kept_marks(root, "main.tex", &before, &repaired, true).unwrap(),
            None
        );
    }

    #[test]
    fn an_agent_edit_keeps_the_line_that_loads_the_highlights() {
        let staged = fixture("A precise scientific observation.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let before = files::read(root, "main.tex").unwrap().content;
        assert_eq!(before.matches(INPUT).count(), 1, "{before}");
        for whole in [true, false] {
            let check =
                |after: String| kept_marks(root, "main.tex", &before, &after, whole).unwrap();
            assert_eq!(
                check(before.replace(INPUT, "\\usepackage[spanish]{babel}")),
                Some(MarkChange::SupportInput)
            );
            assert_eq!(
                check(before.replace(INPUT, &format!("{INPUT}\n{INPUT}"))),
                Some(MarkChange::SupportInput)
            );
            assert_eq!(
                check(before.replace(INPUT, &format!("\\usepackage[spanish]{{babel}}\n{INPUT}"))),
                None
            );
        }
    }

    #[test]
    fn a_version_keeps_the_marks_of_a_source_the_analysis_refuses_wherever_they_are() {
        // A mark after a % that LaTeX does not read as a comment, on the same line.
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        assert_eq!(
            reconcile_fixture(root, &mut state).statuses[0].status,
            "applied"
        );
        let current = files::read(root, "main.tex").unwrap();
        let wrapper = annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .remove(0);
        let mark = current.content[wrapper.start..wrapper.end].to_string();
        let body = current.content[wrapper.body_start..wrapper.body_end].to_string();
        let damaged = current.content.replace(
            &format!("A {mark}"),
            &format!("See \\url{{http://x.org/a%20b}} {mark}"),
        );
        assert_ne!(damaged, current.content);
        files::write(root, "main.tex", &damaged, &current.revision).unwrap();
        assert!(matches!(
            check_source(root, "main.tex"),
            Err(Refusal::Source(_))
        ));
        let url = "See \\url{http://x.org/a%20b} ";
        let repaired = candidate(root, url, "A ");
        assert_eq!(
            require_current(root, repaired.path(), "main.tex").unwrap(),
            0
        );
        let unmarked = candidate(root, &format!("{url}{mark}"), &format!("A {body}"));
        assert_eq!(
            version_refusal(root, unmarked.path()),
            Some(VersionRefusal::RemovesMarks(1))
        );

        // A mark in a file the saved highlight no longer names, which the version stops
        // loading.
        let staged = fixture("\\input{other}\n\nAnother paragraph.");
        let root = staged.path();
        fs::write(
            root.join("other.tex"),
            "A precise scientific observation.\n",
        )
        .unwrap();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        assert_eq!(
            reconcile_fixture(root, &mut state).statuses[0].status,
            "applied"
        );
        let mut saved = load(root).unwrap();
        assert_eq!(saved.groups[0].path, "other.tex");
        saved.groups[0].path = "main.tex".into();
        save(root, &saved).unwrap();
        let current = files::read(root, "main.tex").unwrap();
        files::write(
            root,
            "main.tex",
            &current
                .content
                .replace("Another paragraph.", "Another paragraph. \\fi"),
            &current.revision,
        )
        .unwrap();
        let repaired = candidate(root, "Another paragraph. \\fi", "Another paragraph.");
        assert_eq!(
            require_current(root, repaired.path(), "main.tex").unwrap(),
            0
        );
        let inlined = repaired.path().join("main.tex");
        let text = fs::read_to_string(&inlined).unwrap();
        fs::write(
            &inlined,
            text.replace("\\input{other}", "A precise scientific observation."),
        )
        .unwrap();
        assert_eq!(
            version_refusal(root, repaired.path()),
            Some(VersionRefusal::RemovesMarks(1))
        );
    }

    #[test]
    fn canonical_saved_row_identity_changes_revision_without_changing_latex() {
        let staged = fixture("A precise scientific observation.");
        let root = staged.path();
        let rows = snapshot(
            vec![row("a", "precise scientific observation", Some("A note"))],
            true,
        );
        let mut incoming = serde_json::to_value(rows).unwrap();
        incoming["canonicalRevision"] = "0".repeat(64).into();
        let mut state = State::default();
        merge(
            &mut state,
            serde_json::from_value(incoming.clone()).unwrap(),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let first = revision(&state).unwrap();
        let source = fs::read(root.join("main.tex")).unwrap();
        incoming["canonicalRevision"] = "a".repeat(64).into();
        merge(&mut state, serde_json::from_value(incoming).unwrap()).unwrap();
        let plan = reconcile_fixture(root, &mut state);
        assert!(plan.edits.is_empty());
        assert_eq!(fs::read(root.join("main.tex")).unwrap(), source);
        let second = revision(&state).unwrap();
        assert_ne!(
            first, second,
            "A same-content canonical save with a new stamp is a different snapshot"
        );
        assert_eq!(revision(&load(root).unwrap()).unwrap(), second);
    }

    #[test]
    fn canonical_annotation_identity_is_bounded_and_never_reused_by_legacy_or_partial_snapshots() {
        let mut state = State::default();
        let mut complete = snapshot(vec![row("a", "Words", None)], true);
        complete.canonical_revision = Some("b".repeat(64));
        merge(&mut state, complete.clone()).unwrap();
        assert_eq!(state.canonical_revision, complete.canonical_revision);
        let bound = revision(&state).unwrap();
        merge(&mut state, snapshot(vec![row("a", "Words", None)], true)).unwrap();
        assert!(state.canonical_revision.is_none());
        assert_ne!(revision(&state).unwrap(), bound);
        merge(&mut state, complete.clone()).unwrap();
        let mut partial = complete.clone();
        partial.complete = false;
        merge(&mut state, partial).unwrap();
        assert!(state.canonical_revision.is_none());
        for invalid in [
            "".into(),
            "a".repeat(63),
            "a".repeat(65),
            "A".repeat(64),
            "g".repeat(64),
        ] {
            let before = revision(&state).unwrap();
            complete.canonical_revision = Some(invalid);
            assert!(merge(&mut state, complete.clone()).is_err());
            assert_eq!(revision(&state).unwrap(), before);
        }
        let staged = fixture("Words");
        state.canonical_revision = Some("invalid".into());
        save(staged.path(), &state).unwrap();
        assert!(load(staged.path()).is_err());
    }

    #[test]
    fn proposed_reader_versions_keep_applied_passages_and_refuse_changed_note_metadata() {
        let staged = fixture("A precise scientific observation.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row(
                    "a",
                    "precise scientific observation",
                    Some("Original note"),
                )],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let candidate = source::Staging::new(&std::env::temp_dir()).unwrap();
        source::copy_folder(root, candidate.path()).unwrap();
        let source = fs::read_to_string(candidate.path().join("main.tex")).unwrap();
        fs::write(
            candidate.path().join("main.tex"),
            source.replace(
                "precise scientific observation",
                "observación científica precisa",
            ),
        )
        .unwrap();
        require_current(root, candidate.path(), "main.tex").unwrap();
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), source);

        state.annotations.get_mut("a").unwrap().note = Some("A newly saved note".into());
        save(root, &state).unwrap();
        assert!(require_current(root, candidate.path(), "main.tex").is_err());
        state.annotations.get_mut("a").unwrap().note = Some("Original note".into());
        save(root, &state).unwrap();
        fs::write(
            candidate.path().join("main.tex"),
            "\\documentclass{article}\\begin{document}Missing wrapper.\\end{document}",
        )
        .unwrap();
        assert!(require_current(root, candidate.path(), "main.tex").is_err());
    }

    #[test]
    fn server_partial_snapshot_is_verified_without_pruning_prior_notes() {
        let mut state = State::default();
        assert!(!state.has_verified_snapshot);
        assert!(require_buildable(&report(&state, vec![])).is_err());
        merge(&mut state, snapshot(vec![row("a", "First", None)], false)).unwrap();
        assert!(state.has_verified_snapshot);
        merge(&mut state, snapshot(vec![row("b", "Second", None)], false)).unwrap();
        assert_eq!(state.annotations.len(), 2);
        merge(&mut state, snapshot(vec![], true)).unwrap();
        assert!(state.annotations.is_empty());
        assert!(require_buildable(&report(&state, vec![])).is_ok());
    }

    #[test]
    fn automatic_placement_requires_a_single_printed_passage() {
        let text = "The field strength reached 1 sample.";
        let quote = "The ﬁeld strength reached 1 sample.";
        for body in [
            r"\input{results}\input{results.tex}",
            r"\input{chapter}\input{chapter}",
            "\\input{results}\n\n\\noindent\\input{results}",
            "\\input{results}\n\n\\noindent\\input{./results.tex}",
            "\\input{results}\n\n\\noindent The field strength reached 1 sample.",
            "\\input{results}\n\n\\noindent\\begin{equation}x=1\\end{equation}See here\\footnote{The field strength reached 1 sample.}",
            "\\input{results}\n\n\\raggedright The \\emph{field} strength reached 1 sample.",
            "\\input{chapter}\n\n\\noindent\\input{chapter}",
            r"\input{results}\begin{figure}\caption{The \emph{field} strength reached 1 sample.}\end{figure}",
            r"\input{results}\footnote{The \emph{field} strength reached 1 sample.}",
        ] {
            let staged = fixture(body);
            let root = staged.path();
            fs::write(root.join("results.tex"), text).unwrap();
            fs::write(root.join("chapter.tex"), r"\input{results}").unwrap();
            let docs = documents(root);
            let mut note = row("note", quote, Some("A private explanation."));
            note.kind = "ai".into();
            let mut state = State::default();
            merge(
                &mut state,
                snapshot(vec![row("mark", quote, None), note], true),
            )
            .unwrap();
            let automatic = plan(&mut state, &docs, "main.tex", None).unwrap();
            assert_eq!(automatic.statuses.len(), 2);
            assert!(
                automatic
                    .statuses
                    .iter()
                    .all(|status| status.status == "ambiguous"),
                "{body}"
            );
            assert!(automatic.edits.is_empty());
            assert!(automatic.support.is_none());
            let manual = Placement {
                id: "note".into(),
                path: "results.tex".into(),
                start_utf16: 0,
                end_utf16: text.encode_utf16().count(),
                expected_revision: docs["results.tex"].file.revision.clone(),
                expected_annotations_revision: revision(&state).unwrap(),
                suggested: false,
            };
            let selected = plan(&mut state, &docs, "main.tex", Some(&manual)).unwrap();
            assert!(selected.edits.iter().any(|edit| edit.path == "results.tex"));
        }
    }

    #[test]
    fn unrelated_repetitions_do_not_hide_a_unique_printed_passage() {
        let staged = fixture(concat!(
            "\\input{results}\\input{other}\\input{other}\n",
            "% \\input{results}\n",
            "\\begin{figure}\\caption{Another measurement.}\n",
            "% The field strength reached 1 sample.\n",
            "\\end{figure}",
        ));
        let root = staged.path();
        fs::write(
            root.join("results.tex"),
            "The field strength reached 1 sample.",
        )
        .unwrap();
        fs::write(root.join("other.tex"), "Independent appendix.").unwrap();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "The ﬁeld strength reached 1 sample.", None)],
                true,
            ),
        )
        .unwrap();
        let first = reconcile_fixture(root, &mut state);
        assert_eq!(first.statuses[0].status, "applied");
        assert_eq!(first.statuses[0].path.as_deref(), Some("results.tex"));
    }

    #[test]
    fn unique_prose_in_reachable_input_gets_one_stable_wrapper_and_notes() {
        let staged = fixture("\\input{section}");
        let root = staged.path();
        fs::write(
            root.join("section.tex"),
            "A precise scientific observation.",
        )
        .unwrap();
        fs::write(root.join("unused.tex"), "A precise scientific observation.").unwrap();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row(
                    "a",
                    "precise scientific observation",
                    Some("Check 50% & x_y"),
                )],
                true,
            ),
        )
        .unwrap();
        let first = reconcile_fixture(root, &mut state);
        assert_eq!(first.statuses[0].status, "applied");
        assert_eq!(first.statuses[0].path.as_deref(), Some("section.tex"));
        let published = report(&state, first.statuses);
        assert_eq!(
            published.annotations[0].passage_token.as_deref(),
            Some(state.groups[0].token.as_str())
        );
        let serialized = serde_json::to_value(&published).unwrap();
        assert_eq!(
            serialized["annotations"][0]["passageToken"],
            state.groups[0].token
        );
        let original = fs::read_to_string(root.join("section.tex")).unwrap();
        let second = reconcile_fixture(root, &mut state);
        assert!(second.edits.is_empty());
        assert_eq!(
            fs::read_to_string(root.join("section.tex")).unwrap(),
            original
        );
        assert_eq!(
            annotation_tex::analyze(&original, false)
                .unwrap()
                .wrappers
                .len(),
            1
        );
        assert!(support(&state).contains("\\footnote{Check 50\\% \\& x\\_y}"));
        assert_eq!(load(root).unwrap().groups[0].token, state.groups[0].token);
    }

    #[test]
    fn co_located_annotations_share_wrapper_and_removal_preserves_translation() {
        let staged = fixture("A unique observation.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![
                    row("a", "unique observation", Some("First note")),
                    row("b", "unique observation", Some("Second note")),
                ],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        assert_eq!(state.groups.len(), 1);
        let token = state.groups[0].token.clone();
        let current = files::read(root, "main.tex").unwrap();
        files::write(
            root,
            "main.tex",
            &current
                .content
                .replace("unique observation", "observacion unica"),
            &current.revision,
        )
        .unwrap();
        merge(
            &mut state,
            snapshot(
                vec![row("b", "unique observation", Some("Updated note"))],
                true,
            ),
        )
        .unwrap();
        let plan = reconcile_fixture(root, &mut state);
        assert_eq!(plan.statuses[0].status, "applied");
        assert_eq!(state.groups[0].token, token);
        assert!(support(&state).contains("Updated note"));
        assert!(!support(&state).contains("First note"));
        merge(&mut state, snapshot(vec![], true)).unwrap();
        reconcile_fixture(root, &mut state);
        let current = files::read(root, "main.tex").unwrap();
        assert!(current.content.contains("observacion unica"));
        assert!(annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .is_empty());
        assert!(state.groups.is_empty());
    }

    #[test]
    fn added_co_located_note_joins_existing_translated_wrapper_by_exact_current_text() {
        let staged = fixture("One observation.");
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "One observation", None)], true),
        )
        .unwrap();
        reconcile_fixture(staged.path(), &mut state);
        merge(
            &mut state,
            snapshot(
                vec![row("b", "One observation", Some("Another note"))],
                false,
            ),
        )
        .unwrap();
        let planned = reconcile_fixture(staged.path(), &mut state);
        assert!(planned.statuses.iter().all(|row| row.status == "applied"));
        assert_eq!(state.groups.len(), 1);
        assert_eq!(state.groups[0].ids.len(), 2);
    }

    #[test]
    fn ambiguous_math_and_overlapping_quotes_never_guess_placement_and_are_left_out_of_the_build() {
        let staged = fixture("Duplicate text. Duplicate text.\n\nA long passage appears here.\n\n$x+y$ is a formula.");
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![
                    row("a", "Duplicate text", None),
                    row("b", "long passage", None),
                    row("c", "passage appears", None),
                    row("d", "x+y", None),
                ],
                true,
            ),
        )
        .unwrap();
        let planned = plan(&mut state, &documents(staged.path()), "main.tex", None).unwrap();
        let values: BTreeMap<_, _> = planned
            .statuses
            .iter()
            .map(|row| (row.id.as_str(), row.status.as_str()))
            .collect();
        assert_eq!(values["a"], "ambiguous");
        assert_eq!(values["b"], "needs-placement");
        assert_eq!(values["c"], "needs-placement");
        assert_eq!(values["d"], "unmatched");
        assert!(planned.edits.is_empty());
        // The build goes ahead without them and says how many it left out.
        assert_eq!(
            require_buildable(&report(&state, planned.statuses)).unwrap(),
            4
        );
    }

    /// A copy of the project's source at `root` with `from` replaced by `to` in `main.tex`.
    fn candidate(root: &Path, from: &str, to: &str) -> source::Staging {
        let candidate = source::Staging::new(&std::env::temp_dir()).unwrap();
        source::copy_folder(root, candidate.path()).unwrap();
        let source = fs::read_to_string(candidate.path().join("main.tex")).unwrap();
        assert!(source.contains(from), "{source}");
        fs::write(candidate.path().join("main.tex"), source.replace(from, to)).unwrap();
        candidate
    }

    /// How the version at `candidate` changes the marks of the source at `root`, if that
    /// is why it is refused.
    fn version_refusal(root: &Path, candidate: &Path) -> Option<VersionRefusal> {
        match checked(root, candidate, "main.tex") {
            Err(Checked::Version(change)) => Some(change),
            _ => None,
        }
    }

    #[test]
    fn a_version_added_to_the_reader_may_leave_out_a_highlight_that_never_had_a_place() {
        let staged = fixture("Text the highlight never matches.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "An absent quote", None)], true),
        )
        .unwrap();
        let planned = reconcile_fixture(root, &mut state);
        assert_eq!(planned.statuses[0].status, "unmatched");
        assert_eq!(
            require_buildable(&report(&state, planned.statuses)).unwrap(),
            1
        );
        let edited = candidate(root, "Text the", "Texto que el");
        assert_eq!(require_current(root, edited.path(), "main.tex").unwrap(), 1);
        assert_eq!(require_current(root, root, "main.tex").unwrap(), 1);
    }

    #[test]
    fn a_version_added_to_the_reader_keeps_every_placed_highlight_mark() {
        let staged = fixture(
            "A precise scientific observation.\n\nRepeated words here. Repeated words there.",
        );
        let root = staged.path();
        let mut state = State::default();
        let mut across = row("b", "precise scientific", None);
        across.end_paragraph_index = Some(1);
        across.end_quote = Some("Repeated".into());
        merge(
            &mut state,
            snapshot(
                vec![
                    row("a", "precise scientific observation", None),
                    across,
                    row("c", "Repeated words", None),
                ],
                true,
            ),
        )
        .unwrap();
        let planned = reconcile_fixture(root, &mut state);
        let values: BTreeMap<_, _> = planned
            .statuses
            .iter()
            .map(|row| (row.id.as_str(), row.status.as_str()))
            .collect();
        assert_eq!(values["a"], "applied");
        assert_eq!(values["b"], "needs-placement");
        assert_eq!(values["c"], "ambiguous");
        let source = fs::read_to_string(root.join("main.tex")).unwrap();

        // Editing around the placed mark keeps it; the two others stay left out.
        let kept = candidate(root, "\\begin{document}", "\\begin{document}\nNew opening.");
        assert_eq!(require_current(root, kept.path(), "main.tex").unwrap(), 2);

        // Removing the placed highlight's mark, keeping its words.
        let parsed = annotation_tex::analyze(&source, true).unwrap();
        let wrapper = &parsed.wrappers[0];
        let mark = &source[wrapper.start..wrapper.end];
        let body = &source[wrapper.body_start..wrapper.body_end];
        let dropped = candidate(root, mark, body);
        assert_eq!(
            version_refusal(root, dropped.path()),
            Some(VersionRefusal::RemovesMarks(1))
        );

        // Repeating it, which the analysis of the version refuses.
        let repeated = candidate(root, "Repeated words there.", mark);
        assert_eq!(
            version_refusal(root, repeated.path()),
            Some(VersionRefusal::RepeatsMark)
        );

        // Changing its token.
        let token = &parsed.wrappers[0].token;
        let altered = candidate(root, mark, &mark.replace(token.as_str(), &"f".repeat(64)));
        assert!(matches!(
            version_refusal(root, altered.path()),
            Some(VersionRefusal::DamagesMarks)
        ));

        // Leaving one occurrence of an ambiguous highlight, which would then be placed by
        // guessing, without the reader choosing its passage.
        let guessed = candidate(root, "Repeated words there.", "Otras palabras.");
        assert_eq!(
            version_refusal(root, guessed.path()),
            Some(VersionRefusal::PlacesByGuess)
        );

        // Replacing the line that loads the highlights; then changing the loaded file.
        let unloaded = candidate(root, INPUT, "\\usepackage[spanish]{babel}");
        assert_eq!(
            version_refusal(root, unloaded.path()),
            Some(VersionRefusal::ChangesMarks)
        );
        // The current source's own support file, stale or missing, is not the version's
        // doing: Editor updates it, whatever the version changes.
        let support = fs::read_to_string(root.join(SUPPORT)).unwrap();
        for stale in [Some("% stale\n"), None] {
            match stale {
                Some(content) => fs::write(root.join(SUPPORT), content).unwrap(),
                None => fs::remove_file(root.join(SUPPORT)).unwrap(),
            }
            let opened = candidate(root, "\\begin{document}", "\\begin{document}\nNew opening.");
            fs::write(opened.path().join(SUPPORT), &support).unwrap();
            assert!(matches!(
                checked(root, opened.path(), "main.tex"),
                Err(Checked::Refused(Refusal::Other(message))) if message == OUT_OF_DATE
            ));
        }
        fs::write(root.join(SUPPORT), &support).unwrap();

        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), source);

        // The same change in the current source itself is an update the Editor makes.
        let current = files::read(root, "main.tex").unwrap();
        files::write(
            root,
            "main.tex",
            &source.replace(INPUT, "\\usepackage[spanish]{babel}"),
            &current.revision,
        )
        .unwrap();
        assert!(matches!(
            checked(root, root, "main.tex"),
            Err(Checked::Refused(Refusal::Other(message))) if message == OUT_OF_DATE
        ));
    }

    #[test]
    fn a_damaged_mark_the_current_source_already_has_is_not_blamed_on_the_version() {
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let current = files::read(root, "main.tex").unwrap();
        let unknown = mark(&"e".repeat(64), "Another paragraph.");
        files::write(
            root,
            "main.tex",
            &current.content.replace("Another paragraph.", &unknown),
            &current.revision,
        )
        .unwrap();
        let translated = candidate(
            root,
            "precise scientific observation",
            "observación precisa",
        );
        assert!(matches!(
            checked(root, translated.path(), "main.tex"),
            Err(Checked::Refused(Refusal::Other(_)))
        ));
    }

    #[test]
    fn a_version_may_repair_a_source_the_analysis_refuses_if_it_keeps_every_mark() {
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        assert_eq!(
            reconcile_fixture(root, &mut state).statuses[0].status,
            "applied"
        );
        // The reader leaves a stray \fi in the live source.
        let current = files::read(root, "main.tex").unwrap();
        let damaged = current
            .content
            .replace("Another paragraph.", "Another paragraph. \\fi");
        files::write(root, "main.tex", &damaged, &current.revision).unwrap();
        assert!(matches!(
            check_source(root, "main.tex"),
            Err(Refusal::Source(_))
        ));

        let repaired = candidate(root, "Another paragraph. \\fi", "Another paragraph.");
        assert_eq!(
            require_current(root, repaired.path(), "main.tex").unwrap(),
            0
        );

        let wrapper = annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .remove(0);
        let mark = &current.content[wrapper.start..wrapper.end];
        let unmarked = repaired.path().join("main.tex");
        let text = fs::read_to_string(&unmarked).unwrap();
        assert!(text.contains(mark));
        fs::write(
            &unmarked,
            text.replace(mark, &current.content[wrapper.body_start..wrapper.body_end]),
        )
        .unwrap();
        assert!(require_current(root, repaired.path(), "main.tex").is_err());
        assert_eq!(files::read(root, "main.tex").unwrap().content, damaged);
    }

    #[test]
    fn a_version_repairs_a_source_whose_highlights_file_could_not_be_updated() {
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "precise scientific observation", None)], true),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        // The reader types a stray \fi, then adds a note in the Reader: the note is
        // saved, but the source can no longer be reconciled, so its highlights file
        // keeps the old content.
        let current = files::read(root, "main.tex").unwrap();
        let damaged = current
            .content
            .replace("Another paragraph.", "Another paragraph. \\fi");
        files::write(root, "main.tex", &damaged, &current.revision).unwrap();
        let support = fs::read_to_string(root.join(SUPPORT)).unwrap();
        merge(
            &mut state,
            snapshot(
                vec![row(
                    "a",
                    "precise scientific observation",
                    Some("A new note"),
                )],
                true,
            ),
        )
        .unwrap();
        save(root, &state).unwrap();
        assert!(collect(root, "main.tex", |path| files::read(root, path)).is_err());
        assert_eq!(fs::read_to_string(root.join(SUPPORT)).unwrap(), support);
        // The agent's version removes the \fi. Its copy of the highlights file is the
        // current source's: that is not the version's doing, and the version is the only
        // way out.
        let repaired = candidate(root, "Another paragraph. \\fi", "Another paragraph.");
        assert!(matches!(checked(root, repaired.path(), "main.tex"), Ok(0)));
        // The same file in the current source checked against itself is out of date.
        files::write(
            root,
            "main.tex",
            &current.content,
            &files::read(root, "main.tex").unwrap().revision,
        )
        .unwrap();
        assert!(matches!(
            checked(root, root, "main.tex"),
            Err(Checked::Refused(Refusal::Other(message))) if message == OUT_OF_DATE
        ));
    }

    #[test]
    fn a_missing_marker_is_left_out_of_the_build_even_if_its_original_quote_still_matches() {
        let staged = fixture("Preserve this passage.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "Preserve this passage", None)], true),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let current = files::read(root, "main.tex").unwrap();
        let parsed = annotation_tex::analyze(&current.content, true).unwrap();
        let wrapper = &parsed.wrappers[0];
        let mut removed = current.content.clone();
        removed.replace_range(
            wrapper.start..wrapper.end,
            &current.content[wrapper.body_start..wrapper.body_end],
        );
        files::write(root, "main.tex", &removed, &current.revision).unwrap();
        let planned = plan(&mut state, &documents(root), "main.tex", None).unwrap();
        assert!(planned.edits.is_empty());
        assert_eq!(planned.statuses[0].status, "needs-placement");
        let unplaced = report(&state, planned.statuses);
        assert_eq!(require_buildable(&unplaced).unwrap(), 1);
        // A version added to the Reader may leave it out too: it had no place already.
        let edited = candidate(root, "\\begin{document}", "\\begin{document}\nNew opening.");
        assert_eq!(require_current(root, edited.path(), "main.tex").unwrap(), 1);
    }

    #[test]
    fn manual_placement_resolves_duplicate_unicode_offsets_and_rejects_stale_or_math() {
        let staged = fixture("Emoji 😀 Duplicate text. Duplicate text. $x+y$");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "Duplicate text", None)], true),
        )
        .unwrap();
        let doc = files::read(root, "main.tex").unwrap();
        let from = doc.content.rfind("Duplicate text").unwrap();
        let mut placement = Placement {
            id: "a".into(),
            path: "main.tex".into(),
            start_utf16: doc.content[..from].encode_utf16().count(),
            end_utf16: doc.content[..from + 14].encode_utf16().count(),
            expected_revision: "stale".into(),
            expected_annotations_revision: revision(&state).unwrap(),
            suggested: false,
        };
        assert!(plan(
            &mut state.clone(),
            &documents(root),
            "main.tex",
            Some(&placement)
        )
        .is_err());
        placement.expected_revision = doc.revision.clone();
        let selected = plan(&mut state, &documents(root), "main.tex", Some(&placement)).unwrap();
        apply(root, &mut state, &selected).unwrap();
        assert_eq!(selected.statuses[0].status, "applied");
        let current = files::read(root, "main.tex").unwrap();
        let wrapper = annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .remove(0);
        assert_eq!(
            &current.content[wrapper.body_start..wrapper.body_end],
            "Duplicate text"
        );
        assert!(current.content[..wrapper.start].contains("Duplicate text"));
        assert!(utf16_byte("😀", 1).is_err());
        assert!(utf16_byte("abc", 10).is_err());
        let mut another = State::default();
        merge(&mut another, snapshot(vec![row("math", "x+y", None)], true)).unwrap();
        let from = current.content.find("x+y").unwrap();
        placement.id = "math".into();
        placement.start_utf16 = current.content[..from].encode_utf16().count();
        placement.end_utf16 = placement.start_utf16 + 3;
        placement.expected_revision = current.revision;
        assert!(plan(&mut another, &documents(root), "main.tex", Some(&placement)).is_err());
    }

    #[test]
    fn generated_support_collision_and_external_changes_do_not_overwrite_source() {
        let staged = fixture("A specific passage.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "specific passage", None)], true),
        )
        .unwrap();
        fs::write(root.join(SUPPORT), "% User-owned source").unwrap();
        let planned = plan(&mut state, &documents(root), "main.tex", None).unwrap();
        assert!(apply(root, &mut state, &planned).is_err());
        assert_eq!(
            fs::read_to_string(root.join(SUPPORT)).unwrap(),
            "% User-owned source"
        );
        fs::remove_file(root.join(SUPPORT)).unwrap();
        apply(root, &mut state, &planned).unwrap();
        fs::write(root.join(SUPPORT), "% Remote edit").unwrap();
        let planned = plan(&mut state, &documents(root), "main.tex", None).unwrap();
        assert!(apply(root, &mut state, &planned).is_err());
        assert_eq!(
            fs::read_to_string(root.join(SUPPORT)).unwrap(),
            "% Remote edit"
        );
    }

    #[test]
    fn interrupted_removal_is_retryable_and_source_cas_preserves_concurrent_edits() {
        let staged = fixture("A specific passage.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(vec![row("a", "specific passage", Some("Keep note"))], true),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        merge(&mut state, snapshot(vec![], true)).unwrap();
        let planned = plan(&mut state, &documents(root), "main.tex", None).unwrap();
        let result = apply_plan(
            root,
            &mut state,
            &planned,
            |path, text, revision| {
                if path == "main.tex" {
                    Err("Interrupted".into())
                } else {
                    files::write(root, path, text, revision).map(|_| ())
                }
            },
            |_| Err("Unexpected creation".into()),
            |state| save(root, state),
        );
        assert!(result.is_err());
        let mut recovered = load(root).unwrap();
        let retry = plan(&mut recovered, &documents(root), "main.tex", None).unwrap();
        let current = files::read(root, "main.tex").unwrap();
        files::write(
            root,
            "main.tex",
            &current.content.replace("specific", "revised"),
            &current.revision,
        )
        .unwrap();
        assert!(apply(root, &mut recovered, &retry).is_err());
        assert!(fs::read_to_string(root.join("main.tex"))
            .unwrap()
            .contains("revised"));
        reconcile_fixture(root, &mut recovered);
        let current = files::read(root, "main.tex").unwrap();
        assert!(annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .is_empty());
        assert!(current.content.contains("revised passage"));
    }

    #[test]
    fn numbered_escaped_notes_and_breakable_highlights_compile_with_real_tex() {
        let passage = "A deliberately long highlighted passage with ordinary words that continues across several lines while preserving scientific prose and common font styles.";
        let staged = fixture(&format!("\\raggedright\n\n{passage}"));
        let root = staged.path();
        let main = fs::read_to_string(root.join("main.tex")).unwrap().replace(
            "\\begin{document}",
            "\\setlength{\\textwidth}{160pt}\n\\begin{document}",
        );
        fs::write(root.join("main.tex"), main).unwrap();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![
                    row(
                        "a",
                        passage,
                        Some("Read 50% & $x_1$ # {note} \\input{secret} ~ ^"),
                    ),
                    row("ab", passage, Some("\u{7f}\u{1}")),
                    row("b", passage, Some("Second\u{7f}numbered\u{85}note.")),
                ],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let revision = reader::source_revision(root, "main.tex").unwrap();
        let compiler = reader_snapshot(root, root).unwrap();
        let (result, _) = build_for_reader(root, &compiler, None, "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(!result.log.contains("Overfull \\hbox"), "{}", result.log);
        assert_eq!(reader::source_revision(root, "main.tex").unwrap(), revision);
        assert!(fs::read_to_string(root.join(SUPPORT))
            .unwrap()
            .contains("Second\u{7f}numbered\u{85}note."));
        require_current(root, root, "main.tex").unwrap();
        let text = printed_text(compiler.path(), &result);
        let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(normalized.contains("1 Read 50%"), "{text}");
        assert!(normalized.contains("2 Second numbered note."), "{text}");
        assert!(normalized.contains("input{secret}"), "{text}");
        assert!(normalized.contains("highlighted passage"), "{text}");
        assert!(
            text.lines().take_while(|line| !line.is_empty()).count() >= 3,
            "Highlighted prose must wrap across lines: {text}"
        );
    }

    fn printed_text(folder: &Path, result: &Build) -> String {
        let pdf = folder.join("result.pdf");
        fs::write(
            &pdf,
            STANDARD
                .decode(result.pdf_base64.as_ref().unwrap())
                .unwrap(),
        )
        .unwrap();
        // Homebrew's folder is not on the PATH of every shell on a Mac.
        const PDFTOTEXT: &str = if cfg!(target_os = "macos") {
            "/opt/homebrew/bin/pdftotext"
        } else {
            "pdftotext"
        };
        let extracted = std::process::Command::new(PDFTOTEXT)
            .args([pdf.to_str().unwrap(), "-"])
            .output()
            .unwrap();
        assert!(extracted.status.success());
        String::from_utf8(extracted.stdout).unwrap()
    }

    #[test]
    fn only_the_generated_file_is_prepared_and_the_copy_keeps_form_feeds() {
        let project = fixture("A specific passage.");
        let root = project.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "specific passage", Some("See\u{1}the\u{c}note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        assert!(repaired_support(root, root)
            .unwrap()
            .contains("\\footnote{See the\u{c}note}"));
        let changed = format!("{}% edited\n", state.support.as_ref().unwrap());
        fs::write(root.join(SUPPORT), changed).unwrap();
        assert!(repaired_support(root, root).is_none());
    }

    #[test]
    fn a_paper_can_define_the_meaning_of_a_control_in_a_note() {
        let project = fixture("A specific passage.");
        let root = project.path();
        let main = root.join("main.tex");
        let text = fs::read_to_string(&main).unwrap().replace(
            "\\begin{document}",
            "\\DeclareUnicodeCharacter{0096}{definedhere}\n\\begin{document}",
        );
        fs::write(main, text).unwrap();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "specific passage", Some("Check\u{96}this"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let compiler = reader_snapshot(root, root).unwrap();
        let (result, retry) =
            build_for_reader(root, &compiler, Some(root), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(retry.is_none());
        let text = printed_text(compiler.path(), &result);
        assert!(text.contains("Checkdefinedherethis"), "{text}");
    }

    #[test]
    fn supported_font_commands_inside_highlights_compile_with_real_tex() {
        let fonts = [
            "emph",
            "textbf",
            "textit",
            "textmd",
            "textnormal",
            "textrm",
            "textsf",
            "texttt",
            "textup",
            "textsl",
            "textsc",
        ];
        let body = fonts
            .iter()
            .enumerate()
            .map(|(i, font)| format!("Passage {i} has \\{font}{{some words}} in its text."))
            .collect::<Vec<_>>()
            .join("\n\n");
        let staged = fixture(&body);
        let mut state = State::default();
        let rows = fonts
            .iter()
            .enumerate()
            .map(|(i, _)| {
                row(
                    &format!("a{i}"),
                    &format!("Passage {i} has some words in its text"),
                    None,
                )
            })
            .collect();
        merge(&mut state, snapshot(rows, true)).unwrap();
        let plan = reconcile_fixture(staged.path(), &mut state);
        assert!(plan.statuses.iter().all(|row| row.status == "applied"));
        let result = compile::build(staged.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
    }
    #[test]
    fn pending_snapshots_never_cross_account_or_same_uid_session_epochs() {
        let mut pending = None;
        let first = Session {
            uid: "first".into(),
            generation: 1,
        };
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("private-note", "A passage", Some("Private note"))],
                true,
            ),
        )
        .unwrap();
        pending_scope(&mut pending, &first)
            .papers
            .push(("paper".into(), state.clone()));
        assert_eq!(pending_scope(&mut pending, &first).papers.len(), 1);
        let next = Session {
            uid: "first".into(),
            generation: 2,
        };
        assert!(pending_scope(&mut pending, &next).papers.is_empty());
        pending_scope(&mut pending, &next)
            .papers
            .push(("paper".into(), state));
        let other = Session {
            uid: "other".into(),
            generation: 2,
        };
        assert!(pending_scope(&mut pending, &other).papers.is_empty());
    }
    #[test]
    fn review_restored_support_uses_current_saved_reader_note() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Earlier note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        history::capture(root, "Reader annotations").unwrap();
        let versions = serde_json::to_value(history::list(root).unwrap()).unwrap();
        let version = versions["versions"].as_array().unwrap().first().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Updated reader note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        history::capture(root, "Reader annotations").unwrap();
        history::restore(root, &version).unwrap();
        assert!(files::read(root, SUPPORT)
            .unwrap()
            .content
            .contains("Earlier note"));
        let mut restored = load(root).unwrap();
        reconcile_fixture(root, &mut restored);
        let generated = files::read(root, SUPPORT).unwrap().content;
        assert!(generated.contains("Updated reader note"));
        assert!(!generated.contains("Earlier note"));
    }

    #[test]
    fn review_last_note_removal_keeps_project_error_and_blocks_build() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Must not remain in PDF"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let file = files::read(root, "main.tex").unwrap();
        fs::write(
            root.join("main.tex"),
            file.content
                .replace("{Evidence remains}", "{Evidence remains $x$}"),
        )
        .unwrap();
        merge(&mut state, snapshot(vec![], true)).unwrap();
        let error = collect(root, "main.tex", |path| files::read(root, path))
            .err()
            .expect("unsafe marker must fail parsing");
        let result =
            reconciliation_failure(None, &state, &error, ReconciliationErrorKind::Source).unwrap();
        assert!(result.annotations.is_empty());
        assert!(require_buildable(&result).is_err(), "A source-wide reconciliation error must block compilation after the last note was removed");
    }

    #[test]
    fn review_abandoned_annotation_temp_does_not_block_next_saved_snapshot() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Committed note"))],
                true,
            ),
        )
        .unwrap();
        save(root, &state).unwrap();
        fs::write(
            root.join(".research/papertok-reader-annotations.tmp"),
            b"partial interrupted payload",
        )
        .unwrap();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("New saved note"))],
                true,
            ),
        )
        .unwrap();
        save(root, &state).expect("an abandoned temporary write must be recoverable");
        assert_eq!(
            load(root).unwrap().annotations["a"].note.as_deref(),
            Some("New saved note")
        );
        assert!(!root
            .join(".research/papertok-reader-annotations.tmp")
            .exists());
    }

    #[test]
    fn history_original_rematches_current_notes_and_retired_notes_stay_removed() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let original = serde_json::to_value(history::list(root).unwrap()).unwrap()["versions"][0]
            ["id"]
            .as_str()
            .unwrap()
            .to_string();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Current note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        history::capture(root, "Reader annotations").unwrap();
        let annotated = serde_json::to_value(history::list(root).unwrap()).unwrap()["versions"][0]
            ["id"]
            .as_str()
            .unwrap()
            .to_string();
        history::restore(root, &original).unwrap();
        after_restore(root).unwrap();
        state = load(root).unwrap();
        let mapped = reconcile_fixture(root, &mut state);
        assert_eq!(mapped.statuses[0].status, "applied");
        assert!(files::read(root, SUPPORT)
            .unwrap()
            .content
            .contains("Current note"));
        merge(&mut state, snapshot(vec![], true)).unwrap();
        reconcile_fixture(root, &mut state);
        history::restore(root, &annotated).unwrap();
        after_restore(root).unwrap();
        state = load(root).unwrap();
        let removed = reconcile_fixture(root, &mut state);
        assert!(removed.statuses.is_empty());
        assert!(require_buildable(&report(&state, removed.statuses)).is_ok());
        assert!(!files::read(root, SUPPORT)
            .unwrap()
            .content
            .contains("Current note"));
        assert!(
            annotation_tex::analyze(&files::read(root, "main.tex").unwrap().content, true)
                .unwrap()
                .wrappers
                .is_empty()
        );
    }

    #[test]
    fn annotation_temp_symlink_is_rejected_without_touching_target() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let mut state = State::default();
        merge(&mut state, snapshot(vec![], true)).unwrap();
        save(root, &state).unwrap();
        let target = root.join("must-stay.txt");
        fs::write(&target, "original bytes").unwrap();
        let temporary = root.join(".research/papertok-reader-annotations.tmp");
        platform::symlink(&target, &temporary).unwrap();
        assert!(save(root, &state).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "original bytes");
        assert!(fs::symlink_metadata(temporary).unwrap().is_symlink());
    }
    #[test]
    fn history_restore_recovers_generated_ownership_from_older_metadata() {
        let staged = fixture("Evidence remains.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Earlier note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        history::capture(root, "Reader annotations").unwrap();
        let version = serde_json::to_value(history::list(root).unwrap()).unwrap()["versions"][0]
            ["id"]
            .as_str()
            .unwrap()
            .to_string();
        merge(
            &mut state,
            snapshot(
                vec![row("a", "Evidence remains", Some("Current note"))],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        history::capture(root, "Reader annotations").unwrap();
        let mut legacy = serde_json::to_value(&state).unwrap();
        legacy.as_object_mut().unwrap().remove("ownedSupport");
        fs::write(root.join(STATE), serde_json::to_vec(&legacy).unwrap()).unwrap();
        history::restore(root, &version).unwrap();
        after_restore(root).unwrap();
        let mut restored = load(root).unwrap();
        let applied = reconcile_fixture(root, &mut restored);
        assert_eq!(applied.statuses[0].status, "applied");
        let generated = files::read(root, SUPPORT).unwrap().content;
        assert!(generated.contains("Current note"));
        assert!(!generated.contains("Earlier note"));
    }

    /// The project folder and announcements `reconcile` would get from the app.
    struct TestHost {
        root: PathBuf,
        writes: std::cell::Cell<usize>,
        changes: std::cell::Cell<usize>,
        external_write: bool,
        /// What joining a live document answers instead of the file, when it fails.
        join_error: Option<&'static str>,
    }
    impl TestHost {
        fn new(root: &Path) -> Self {
            Self {
                root: root.into(),
                writes: Default::default(),
                changes: Default::default(),
                external_write: false,
                join_error: None,
            }
        }
    }
    impl Host for TestHost {
        fn join(&self, _path: &str) -> Result<Option<EditorFile>> {
            self.join_error.map_or(Ok(None), |error| Err(error.into()))
        }
        fn write(&self, path: &str, content: &str, expected_revision: &str) -> Result<()> {
            self.writes.set(self.writes.get() + 1);
            files::write(&self.root, path, content, expected_revision)?;
            if self.external_write {
                fs::write(self.root.join(path), format!("{content} External edit.")).unwrap();
            }
            Ok(())
        }
        fn source_changed(&self) {
            self.changes.set(self.changes.get() + 1);
        }
    }
    fn signed_in(uid: &str) -> (std::sync::MutexGuard<'static, ()>, Session) {
        let guard = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some(uid.into())).unwrap();
        (guard, session(uid).unwrap())
    }
    fn sync(
        host: &TestHost,
        lease: &Session,
        paper_key: &str,
        rows: Vec<Annotation>,
    ) -> Result<ReaderAnnotations> {
        reconcile_at(
            host,
            &host.root,
            lease,
            paper_key,
            Some(snapshot(rows, true)),
            None,
            None,
        )
    }
    fn read(host: &TestHost, lease: &Session, paper_key: &str) -> ReaderAnnotations {
        reconcile_at(host, &host.root, lease, paper_key, None, None, None).unwrap()
    }

    #[test]
    fn a_snapshot_synced_before_the_project_exists_is_placed_once_the_project_is_created() {
        let (_account, lease) = signed_in("reconcile-adoption-test");
        let parent = source::Staging::new(&std::env::temp_dir()).unwrap();
        let host = TestHost::new(&parent.path().join("project"));
        let quote = "precise scientific observation";
        let waiting = sync(
            &host,
            &lease,
            "paper",
            vec![row("a", quote, Some("A note"))],
        )
        .unwrap();
        assert!(waiting.project.is_none());
        assert!(waiting.has_verified_snapshot);
        assert_eq!(waiting.annotations[0].status, "unmatched");
        assert!(!host.root.exists());

        let created = fixture("A precise scientific observation.");
        fs::rename(created.path(), &host.root).unwrap();
        let adopted = read(&host, &lease, "paper");
        assert!(adopted.project.is_some());
        assert!(adopted.has_verified_snapshot);
        assert_eq!(adopted.annotations[0].status, "applied");
        assert!(files::read(&host.root, "main.tex")
            .unwrap()
            .content
            .contains("\\PaperTokPassage{"));
        assert!(load(&host.root).unwrap().has_verified_snapshot);
        assert_eq!(host.changes.get(), 1);

        let again = read(&host, &lease, "paper");
        assert_eq!(again.annotations[0].status, "applied");
        assert_eq!(again.revision, adopted.revision);
        assert_eq!(
            host.changes.get(),
            1,
            "a read that leaves the source as it is announces nothing"
        );
        set_account(None).unwrap();
    }

    #[test]
    fn an_external_write_during_sync_is_not_an_annotation() {
        let (_account, lease) = signed_in("annotation-external-write");
        let project = fixture("A precise scientific observation.");
        let root = project.path();
        let mut host = TestHost::new(root);
        host.external_write = true;
        let before = source_state(root).unwrap().unwrap().revision;
        sync(
            &host,
            &lease,
            "paper",
            vec![row("a", "precise scientific observation", None)],
        )
        .unwrap();
        assert!(fs::read_to_string(root.join("main.tex"))
            .unwrap()
            .ends_with(" External edit."));
        assert!(!reader_change::only_annotations_since(root, &before).unwrap());
        set_account(None).unwrap();
    }

    #[test]
    fn a_synchronised_source_is_highlights_only_until_another_writer_moves_it() {
        let (_account, lease) = signed_in("reconcile-annotated-source-test");
        let project = fixture(
            "A precise scientific observation. A second careful claim. A third modest remark.",
        );
        let host = TestHost::new(project.path());
        let root = project.path();
        let built = source_state(root).unwrap().unwrap().revision;
        let first = row("a", "precise scientific observation", None);
        sync(&host, &lease, "paper", vec![first.clone()]).unwrap();
        assert_eq!(host.changes.get(), 1);
        assert!(reader_change::only_annotations_since(root, &built).unwrap());
        let both = vec![first, row("b", "second careful claim", None)];
        sync(&host, &lease, "paper", both.clone()).unwrap();
        assert_eq!(host.changes.get(), 2);
        assert!(reader_change::only_annotations_since(root, &built).unwrap());

        // A write that records no checkpoint, then a synchronisation on top of it.
        let file = files::read(root, "main.tex").unwrap();
        let moved = file
            .content
            .replace("\\end{document}", "% moved\n\\end{document}");
        files::write(root, "main.tex", &moved, &file.revision).unwrap();
        assert!(!reader_change::only_annotations_since(root, &built).unwrap());
        let mut third = both;
        third.push(row("c", "third modest remark", None));
        sync(&host, &lease, "paper", third).unwrap();
        assert_eq!(host.changes.get(), 3);
        assert!(!reader_change::only_annotations_since(root, &built).unwrap());
        set_account(None).unwrap();
    }

    #[test]
    fn a_full_table_of_unopened_papers_lets_go_of_the_least_recently_synced() {
        let (_account, lease) = signed_in("reconcile-pending-table-test");
        let parent = source::Staging::new(&std::env::temp_dir()).unwrap();
        let host = TestHost::new(&parent.path().join("never-created"));
        let key = |index: usize| format!("paper-{index}");
        for index in 0..PENDING_PAPERS {
            sync(&host, &lease, &key(index), vec![row("a", "Words", None)]).unwrap();
        }
        // Reading papers the Reader never synced takes no place in the table.
        for index in 0..3 {
            let unknown = read(&host, &lease, &format!("unknown-{index}"));
            assert!(unknown.project.is_none());
            assert!(!unknown.has_verified_snapshot);
            assert!(unknown.annotations.is_empty());
        }
        assert!(read(&host, &lease, &key(0)).has_verified_snapshot);

        // Paper 0 synced again, so paper 1 is now the least recently synced.
        sync(&host, &lease, &key(0), vec![row("a", "Words", None)]).unwrap();
        let newest = sync(&host, &lease, "newest", vec![row("a", "Words", None)]).unwrap();
        assert!(newest.has_verified_snapshot);
        let evicted = read(&host, &lease, &key(1));
        assert!(!evicted.has_verified_snapshot);
        assert!(evicted.annotations.is_empty());
        for kept in [0, 2, PENDING_PAPERS - 1] {
            let state = read(&host, &lease, &key(kept));
            assert!(state.has_verified_snapshot, "paper {kept} was evicted");
            assert_eq!(state.annotations.len(), 1);
        }
        // The evicted paper's next sync stores it again.
        assert!(
            sync(&host, &lease, &key(1), vec![row("a", "Words", None)])
                .unwrap()
                .has_verified_snapshot
        );
        assert!(read(&host, &lease, &key(1)).has_verified_snapshot);
        assert_eq!(host.changes.get(), 0);
        set_account(None).unwrap();
    }

    #[test]
    fn a_project_without_saved_highlights_answers_without_writing_or_announcing() {
        let (_account, lease) = signed_in("reconcile-empty-test");
        let staged = fixture("A precise scientific observation.");
        let host = TestHost::new(staged.path());
        let source = fs::read(host.root.join("main.tex")).unwrap();

        let unverified = read(&host, &lease, "paper");
        assert!(unverified.project.is_some());
        assert!(unverified.annotations.is_empty());
        assert!(!unverified.has_verified_snapshot);
        assert!(unverified.reconciliation_error.is_none());
        assert!(!host.root.join(STATE).exists());

        let verified = sync(&host, &lease, "paper", Vec::new()).unwrap();
        assert!(verified.project.is_some());
        assert!(verified.annotations.is_empty());
        assert!(verified.has_verified_snapshot);
        assert!(load(&host.root).unwrap().has_verified_snapshot);
        assert!(read(&host, &lease, "paper").has_verified_snapshot);
        assert_eq!(fs::read(host.root.join("main.tex")).unwrap(), source);
        assert_eq!(host.writes.get(), 0);
        assert_eq!(host.changes.get(), 0);
        set_account(None).unwrap();
    }

    #[test]
    fn running_out_of_time_keeps_the_highlights_already_marked_in_the_source() {
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let root = staged.path();
        let mut state = State::default();
        merge(
            &mut state,
            snapshot(
                vec![
                    row("placed", "precise scientific observation", None),
                    row("absent", "A quote the source never had", None),
                ],
                true,
            ),
        )
        .unwrap();
        reconcile_fixture(root, &mut state);
        let failure = time_limit_failure(None, &load(root).unwrap(), &documents(root)).unwrap();
        assert_eq!(
            failure.reconciliation_error_kind,
            Some(ReconciliationErrorKind::TimeLimit)
        );
        let rows: BTreeMap<_, _> = failure
            .annotations
            .iter()
            .map(|row| {
                (
                    row.id.as_str(),
                    (
                        row.status.as_str(),
                        row.path.as_deref(),
                        row.reason.as_deref(),
                    ),
                )
            })
            .collect();
        assert_eq!(rows["placed"], ("applied", Some("main.tex"), None));
        assert_eq!(
            rows["absent"],
            ("needs-placement", None, Some(MATCHING_TIME_LIMIT))
        );
    }

    #[test]
    fn a_damaged_mark_is_a_source_error_the_interface_can_tell_from_running_out_of_time() {
        let (_account, lease) = signed_in("reconcile-error-kind-test");
        let staged = fixture("A precise scientific observation.\n\nAnother paragraph.");
        let host = TestHost::new(staged.path());
        let rows = vec![row("a", "precise scientific observation", None)];
        let placed = serde_json::to_value(sync(&host, &lease, "paper", rows).unwrap()).unwrap();
        assert!(placed.get("reconciliationError").is_none());
        assert!(placed.get("reconciliationErrorKind").is_none());

        // A mark copied into another paragraph.
        let current = files::read(&host.root, "main.tex").unwrap();
        let wrapper = annotation_tex::analyze(&current.content, true)
            .unwrap()
            .wrappers
            .remove(0);
        let mark = &current.content[wrapper.start..wrapper.end];
        let repeated = current
            .content
            .replace("Another paragraph.", &format!("Another {mark}."));
        files::write(&host.root, "main.tex", &repeated, &current.revision).unwrap();
        let damaged = serde_json::to_value(read(&host, &lease, "paper")).unwrap();
        // The reader is told what to do, without the mark's internal token.
        assert_eq!(
            damaged["reconciliationError"],
            "main.tex: A highlight is marked more than once in the source. Delete the extra mark, or restore an earlier version from History."
        );
        assert_eq!(damaged["reconciliationErrorKind"], "source");
        assert!(require_buildable(&read(&host, &lease, "paper")).is_err());

        // The kind comes from the failure, not from its words.
        assert_eq!(
            PlanError::TimeLimit.kind(),
            ReconciliationErrorKind::TimeLimit
        );
        assert_eq!(
            PlanError::from(MATCHING_TIME_LIMIT).kind(),
            ReconciliationErrorKind::Source
        );
        let error = PlanError::TimeLimit;
        let kind = error.kind();
        let timed_out =
            reconciliation_failure(None, &State::default(), &String::from(error), kind).unwrap();
        let timed_out = serde_json::to_value(timed_out).unwrap();
        assert_eq!(timed_out["reconciliationErrorKind"], "timeLimit");
        assert_eq!(timed_out["reconciliationError"], MATCHING_TIME_LIMIT);
        set_account(None).unwrap();
    }

    #[test]
    fn a_live_document_that_cannot_be_joined_is_a_live_collaboration_error() {
        let (_account, lease) = signed_in("reconcile-live-join-test");
        let staged = fixture("A precise scientific observation.");
        let mut host = TestHost::new(staged.path());
        let rows = vec![row("a", "precise scientific observation", None)];
        assert_eq!(
            sync(&host, &lease, "paper", rows).unwrap().annotations[0].status,
            "applied"
        );
        let refusal = "Live editing supports eight open source files. Reconnect to switch files.";
        host.join_error = Some(refusal);
        let failed = serde_json::to_value(read(&host, &lease, "paper")).unwrap();
        assert_eq!(failed["reconciliationError"], refusal);
        assert_eq!(failed["reconciliationErrorKind"], "liveCollaboration");
        set_account(None).unwrap();
    }

    #[test]
    fn only_a_sync_that_changes_the_source_announces_the_change() {
        let (_account, lease) = signed_in("reconcile-announce-test");
        let staged = fixture("A precise scientific observation.");
        let host = TestHost::new(staged.path());
        let rows = || vec![row("a", "precise scientific observation", None)];
        assert_eq!(
            sync(&host, &lease, "paper", rows()).unwrap().annotations[0].status,
            "applied"
        );
        assert_eq!(host.changes.get(), 1);
        let writes = host.writes.get();
        assert!(writes > 0);

        // The same highlights again: already placed, nothing to write or announce.
        sync(&host, &lease, "paper", rows()).unwrap();
        // A highlight with no match in the source changes the saved set, not the source.
        let mut with_unmatched = rows();
        with_unmatched.push(row("b", "words the source does not contain", None));
        let unmatched = sync(&host, &lease, "paper", with_unmatched).unwrap();
        assert!(unmatched
            .annotations
            .iter()
            .any(|row| row.id == "b" && row.status == "unmatched"));
        assert_eq!(host.writes.get(), writes);
        assert_eq!(host.changes.get(), 1);
        set_account(None).unwrap();
    }
}
