//! Projects and threads on disk, one folder per account under the app's data
//! directory: `agent/<uid>/projects/<projectId>/`. A project's folder is also
//! its agent's working directory.

use super::{
    clock::{iso_from_text, iso_from_unix, now_iso},
    contract::{
        AgentDocument, AgentDocumentKind, AgentPaperContext, AgentProject, AgentProjectDocuments,
        AgentThread, AgentThreadSummary,
    },
    random_id,
    validate::{self, NO_PROJECT_ID},
};
use crate::platform::{
    canonicalize, new_private_file, open_resolved, private_folder, rename_exclusive,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, Metadata},
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, PoisonError, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const NOT_FOUND: &str = "agent/not-found";
pub(crate) const STORAGE: &str = "agent/storage-failed";
pub(crate) const TOO_LARGE: &str = "agent/too-large";
pub(crate) const NOT_EDITABLE: &str = "agent/not-editable";
pub(crate) const INVALID_THREAD: &str = "agent/invalid-thread";
pub(crate) const ACCOUNT_DELETED: &str = "agent/account-deleted";

/// Accounts deleted while the app runs. A turn of one can still end, and its
/// chat be saved, after the account's folder is gone: the store refuses every
/// such write, so nothing of the account is written again.
static DELETED_ACCOUNTS: LazyLock<RwLock<HashSet<String>>> = LazyLock::new(Default::default);

/// Hold the read lock until the entire file operation or turn registration finishes.
pub(crate) fn while_active<T>(uid: &str, action: impl FnOnce() -> Stored<T>) -> Stored<T> {
    validate::uid(uid)?;
    let deleted = DELETED_ACCOUNTS
        .read()
        .unwrap_or_else(PoisonError::into_inner);
    if deleted.contains(uid) {
        return Err(ACCOUNT_DELETED);
    }
    action()
}

const NO_PROJECT_NAME: &str = "No project";
const THREAD_BYTES: u64 = 4 * 1024 * 1024;
const NOTES_BYTES: u64 = 1024 * 1024;
const PROJECT_BYTES: u64 = 64 * 1024;
const TITLE_CHARS: usize = 200;
const PAPER_KEY_CHARS: usize = 300;
/// Each paper copy can hold a million characters; a project keeps the latest ones.
const PAPERS_KEPT: usize = 50;
/// The files the reader adds to a project, inside the project's folder.
const DOCUMENTS: &str = "documents";
/// The webview reads at most this many entries of a listing.
const DOCUMENTS_LISTED: usize = 500;
/// A listing stops totalling its folders past this many entries in all of
/// them, so a listing costs no more than this many reads however many
/// folders it holds. Folders past the bound show partial totals.
const DOCUMENT_ENTRIES_COUNTED: usize = 10_000;
/// One add copies at most this much, measured before anything is copied.
const ADD_FILES: u64 = 1_000;
const ADD_BYTES: u64 = 500 * 1024 * 1024;
/// The walk of a pick also stops here, so that a tree of empty folders or
/// hidden entries is not walked without end.
const ADD_ENTRIES: u64 = 10_000;
/// A copy waits in `documents/<STAGING_PREFIX><random>` until it is whole.
const STAGING_PREFIX: &str = ".import-";
/// How many numbered names an add tries before it gives up on a clash.
const NAME_TRIES: u32 = 10_000;

/// One add at a time: an add removes the staging folders that an interrupted
/// add left behind, which must never be the folder of one still copying.
static ADDING: Mutex<()> = Mutex::new(());

type Stored<T> = Result<T, &'static str>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFile {
    id: String,
    name: String,
    created_at: String,
    updated_at: String,
}

impl ProjectFile {
    fn into_project(self) -> AgentProject {
        let editable = self.id != NO_PROJECT_ID;
        AgentProject {
            // The fixed project keeps its name whatever its file says.
            name: if editable {
                self.name
            } else {
                NO_PROJECT_NAME.to_owned()
            },
            id: self.id,
            created_at: self.created_at,
            updated_at: self.updated_at,
            editable,
        }
    }
}

fn failure(error: &std::io::Error) -> &'static str {
    if error.kind() == ErrorKind::NotFound {
        NOT_FOUND
    } else {
        STORAGE
    }
}

/// `parent/name` resolved, and accepted only when it still is that entry of
/// that folder. A link that leads elsewhere resolves to another parent, and
/// on a volume that folds case another spelling resolves to another name.
fn child(parent: &Path, name: &str) -> Stored<PathBuf> {
    let resolved = canonicalize(parent.join(name)).map_err(|error| failure(&error))?;
    (resolved.parent() == Some(parent) && resolved.file_name() == Some(OsStr::new(name)))
        .then_some(resolved)
        .ok_or(NOT_FOUND)
}

fn folder(parent: &Path, name: &str) -> Stored<PathBuf> {
    match private_folder().create(parent.join(name)) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => Err(STORAGE),
        _ => {
            let resolved = child(parent, name)?;
            resolved.is_dir().then_some(resolved).ok_or(STORAGE)
        }
    }
}

fn read_bounded(path: &Path, limit: u64) -> Stored<Option<Vec<u8>>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(STORAGE),
    };
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| STORAGE)?;
    (bytes.len() as u64 <= limit)
        .then_some(Some(bytes))
        .ok_or(TOO_LARGE)
}

/// Readers of the file see the old content or the new, never half of either.
fn write_atomic(target: &Path, bytes: &[u8]) -> Stored<()> {
    let directory = target.parent().ok_or(STORAGE)?;
    let temporary = directory.join(format!(".{}.tmp", random_id()?));
    let written = new_private_file()
        .open(&temporary)
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temporary, target));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written.map_err(|_| STORAGE)
}

fn read_project(directory: &Path, id: &str) -> Stored<ProjectFile> {
    let bytes = read_bounded(&directory.join("project.json"), PROJECT_BYTES)?.ok_or(NOT_FOUND)?;
    let project: ProjectFile = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
    (project.id == id).then_some(project).ok_or(STORAGE)
}

fn write_project(directory: &Path, project: &ProjectFile) -> Stored<()> {
    let bytes = serde_json::to_vec_pretty(project).map_err(|_| STORAGE)?;
    write_atomic(&directory.join("project.json"), &bytes)
}

fn touch(directory: &Path, id: &str) -> Stored<()> {
    let mut project = read_project(directory, id)?;
    project.updated_at = now_iso();
    write_project(directory, &project)
}

fn one_line(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    flat.trim().to_owned()
}

/// The paper as the agent finds it. The header says which text this is: an
/// agent given an abstract must not take it for the paper.
fn paper_file(paper: &AgentPaperContext) -> String {
    let scope = if paper.full_text {
        "The text of the paper follows."
    } else {
        "The full text of the paper is not in this file. What follows is its abstract, if one was available."
    };
    format!(
        "Title: {}\nPaper key: {}\nText: {scope}\n\n---\n\n{}\n",
        one_line(&paper.title),
        one_line(&paper.key),
        paper.markdown
    )
}

/// Keeps the `PAPERS_KEPT` paper files written last in a project's `papers`
/// folder, `kept` among them, and removes the rest. Only regular files directly
/// in the folder count; a link, a folder or the temporary file of a write under
/// way is left alone. A file that cannot be removed now is removed by a later turn.
fn prune_papers(papers: &Path, kept: &OsStr) {
    let Ok(entries) = fs::read_dir(papers) else {
        eprintln!("[agent] The papers folder could not be read to remove old copies");
        return;
    };
    let mut older = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == kept || !name.to_str().is_some_and(validate::is_paper_file_name) {
            continue;
        }
        // An entry's own metadata: a link is not followed.
        match entry.metadata() {
            Ok(metadata) if metadata.is_file() => {
                let written = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                older.push((written, name));
            }
            _ => {}
        }
    }
    older.sort_by(|a, b| b.cmp(a));
    for (_, name) in older.into_iter().skip(PAPERS_KEPT - 1) {
        if fs::remove_file(papers.join(&name)).is_err() {
            eprintln!("[agent] An old paper copy could not be removed");
        }
    }
}

fn check_thread(thread: &AgentThread) -> Stored<()> {
    let summary = &thread.summary;
    validate::thread_id(&summary.id)?;
    let title_fits = summary.title.chars().count() <= TITLE_CHARS
        && !summary.title.chars().any(char::is_control);
    let key_fits = summary
        .paper_key
        .as_ref()
        .is_none_or(|key| key.chars().count() <= PAPER_KEY_CHARS);
    let session_fits = thread
        .session_id
        .as_ref()
        .is_none_or(|id| validate::session_id(id).is_ok());
    (title_fits && key_fits && session_fits && iso_from_text(&summary.updated_at).is_some())
        .then_some(())
        .ok_or(INVALID_THREAD)
}

fn thread_bytes(thread: &AgentThread) -> Stored<Vec<u8>> {
    check_thread(thread)?;
    let bytes = serde_json::to_vec(thread).map_err(|_| STORAGE)?;
    if bytes.len() as u64 > THREAD_BYTES {
        return Err(TOO_LARGE);
    }
    Ok(bytes)
}

fn is_hidden(name: &OsStr) -> bool {
    name.as_encoded_bytes().first() == Some(&b'.')
}

/// A name the listing can show: visible, and on one line. The webview drops
/// a name with a control character, so such an entry is never listed or added.
fn is_listable(name: &str) -> bool {
    !name.starts_with('.') && !name.chars().any(char::is_control)
}

fn modified_at(metadata: &Metadata) -> String {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|age| i64::try_from(age.as_secs()).ok())
        .and_then(iso_from_unix)
        // A time before 1970 or past the clock's range is shown as the epoch.
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned())
}

/// The regular files under `root` and their bytes, or `None` when `budget`
/// runs out first. Links are not followed, and each entry read spends one of it.
fn folder_totals(root: &Path, budget: &mut usize) -> Option<(u64, u64)> {
    let (mut files, mut bytes) = (0, 0);
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            // Past the listing's budget the totals are unknown, not a smaller count.
            let left = budget.checked_sub(1)?;
            *budget = left;
            // An entry's own metadata: a link is neither a file nor a folder here.
            match entry.metadata() {
                Ok(metadata) if metadata.is_file() => {
                    files += 1;
                    bytes += metadata.len();
                }
                Ok(metadata) if metadata.is_dir() => pending.push(entry.path()),
                _ => {}
            }
        }
    }
    Some((files, bytes))
}

/// The visible files and folders at the top of `documents`, by name.
fn documents_in(documents: &Path) -> Stored<Vec<AgentDocument>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(documents).map_err(|_| STORAGE)?.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let kind = if metadata.is_file() {
            AgentDocumentKind::File
        } else if metadata.is_dir() {
            AgentDocumentKind::Folder
        } else {
            continue;
        };
        if is_listable(&name) {
            found.push((name, kind, metadata));
        }
    }
    found.sort_by_cached_key(|(name, ..)| (name.to_lowercase(), name.clone()));
    found.truncate(DOCUMENTS_LISTED);
    let mut budget = DOCUMENT_ENTRIES_COUNTED;
    Ok(found
        .into_iter()
        .map(|(name, kind, metadata)| {
            let (files, bytes) = match kind {
                AgentDocumentKind::File => (None, Some(metadata.len())),
                AgentDocumentKind::Folder => {
                    match folder_totals(&documents.join(&name), &mut budget) {
                        Some((files, bytes)) => (Some(files), Some(bytes)),
                        None => (None, None),
                    }
                }
            };
            AgentDocument {
                modified_at: modified_at(&metadata),
                name,
                kind,
                bytes,
                files,
            }
        })
        .collect())
}

/// What one add copies, found by walking the picks before anything is written.
#[derive(Default)]
struct Import {
    /// Each pick that is copied: the name it asks for, and whether it is a folder.
    /// The pick at index `i` is copied to `<staging>/<i>`.
    picks: Vec<(String, bool)>,
    /// Folders to create and files to copy, a folder before what it holds.
    /// Targets are relative to the staging folder.
    steps: Vec<(PathBuf, PathBuf, bool)>,
    files: u64,
    bytes: u64,
    entries: u64,
    skipped: u64,
}

impl Import {
    /// Walks the picks without following a link. Hidden entries, links and
    /// anything that is neither a file nor a folder are left out and counted.
    fn plan(picked: &[PathBuf]) -> Stored<Self> {
        let mut import = Self::default();
        for source in picked {
            let metadata = fs::symlink_metadata(source).map_err(|error| failure(&error))?;
            let name = source.file_name().and_then(OsStr::to_str);
            let Some(name) = name.filter(|name| is_listable(name)) else {
                import.skipped += 1;
                continue;
            };
            if !import.include(&metadata) {
                continue;
            }
            let target = PathBuf::from(import.picks.len().to_string());
            import.picks.push((name.to_owned(), metadata.is_dir()));
            import.walk(source.clone(), target, &metadata)?;
        }
        Ok(import)
    }

    fn include(&mut self, metadata: &Metadata) -> bool {
        let copied = metadata.is_file() || metadata.is_dir();
        if !copied {
            self.skipped += 1;
        }
        copied
    }

    fn walk(&mut self, source: PathBuf, target: PathBuf, metadata: &Metadata) -> Stored<()> {
        let mut pending = vec![(source, target, metadata.is_dir(), metadata.len())];
        while let Some((source, target, is_folder, length)) = pending.pop() {
            if is_folder {
                for entry in fs::read_dir(&source).map_err(|_| STORAGE)? {
                    let entry = entry.map_err(|_| STORAGE)?;
                    self.entries += 1;
                    if self.entries > ADD_ENTRIES {
                        return Err(TOO_LARGE);
                    }
                    let name = entry.file_name();
                    if is_hidden(&name) {
                        self.skipped += 1;
                        continue;
                    }
                    // An entry's own metadata: a link is not followed.
                    let metadata = entry.metadata().map_err(|_| STORAGE)?;
                    if self.include(&metadata) {
                        let target = target.join(&name);
                        pending.push((entry.path(), target, metadata.is_dir(), metadata.len()));
                    }
                }
            } else {
                self.files += 1;
                self.bytes = self.bytes.saturating_add(length);
                if self.files > ADD_FILES || self.bytes > ADD_BYTES {
                    return Err(TOO_LARGE);
                }
            }
            self.steps.push((source, target, is_folder));
        }
        Ok(())
    }
}

/// The staging folder of one add, removed with whatever is still in it.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        if fs::remove_dir_all(&self.0).is_err() {
            eprintln!("[agent] A staging folder of an add could not be removed");
        }
    }
}

/// Copies one regular file's bytes. A link or a pipe put in the file's place
/// after the walk is refused; a folder of the path swapped for a link in that
/// moment is still followed.
fn copy_file(source: &Path, target: &Path, budget: &mut u64) -> Stored<()> {
    let input = open_resolved(source).map_err(|_| STORAGE)?;
    let metadata = input.metadata().map_err(|_| STORAGE)?;
    if !metadata.is_file() {
        return Err(STORAGE);
    }
    // A file that grew after the walk still counts against the limit.
    *budget = budget.checked_sub(metadata.len()).ok_or(TOO_LARGE)?;
    let mut output = new_private_file().open(target).map_err(|_| STORAGE)?;
    io::copy(&mut input.take(metadata.len()), &mut output).map_err(|_| STORAGE)?;
    Ok(())
}

/// Finder's name for the `number`th item called `name`: `report 2.pdf`, `Thesis 2`.
fn numbered(name: &str, number: u32, folder: bool) -> String {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !folder && !stem.is_empty() => {
            format!("{stem} {number}.{extension}")
        }
        _ => format!("{name} {number}"),
    }
}

/// Moves a staged copy into `documents` under its name, or the first
/// numbered name that is free, and answers the name it took.
fn place(staged: &Path, documents: &Path, name: &str, folder: bool) -> Stored<String> {
    for number in 1..=NAME_TRIES {
        let candidate = if number == 1 {
            name.to_owned()
        } else {
            numbered(name, number, folder)
        };
        match rename_exclusive(staged, &documents.join(&candidate)) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => return Err(STORAGE),
        }
    }
    Err(STORAGE)
}

/// Removes the staging folders of adds that ended before they could clean up.
fn remove_old_staging(documents: &Path) {
    let Ok(entries) = fs::read_dir(documents) else {
        return;
    };
    for entry in entries.flatten() {
        let staging = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(STAGING_PREFIX));
        if staging && entry.metadata().is_ok_and(|metadata| metadata.is_dir()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

pub(crate) struct Store {
    /// The app's data directory, resolved.
    root: PathBuf,
}

impl Store {
    pub(crate) fn open(app_data: &Path) -> Stored<Self> {
        fs::create_dir_all(app_data).map_err(|_| STORAGE)?;
        let root = canonicalize(app_data).map_err(|_| STORAGE)?;
        Ok(Self { root })
    }

    fn projects(&self, uid: &str) -> Stored<PathBuf> {
        validate::uid(uid)?;
        let accounts = folder(&self.root, "agent")?;
        folder(&folder(&accounts, uid)?, "projects")
    }

    fn fixed_project(projects: &Path) -> Stored<PathBuf> {
        let directory = folder(projects, NO_PROJECT_ID)?;
        if read_project(&directory, NO_PROJECT_ID).is_err() {
            let now = now_iso();
            let project = ProjectFile {
                id: NO_PROJECT_ID.to_owned(),
                name: NO_PROJECT_NAME.to_owned(),
                created_at: now.clone(),
                updated_at: now,
            };
            write_project(&directory, &project)?;
        }
        Ok(directory)
    }

    /// The folder of an existing project, or of the fixed one, which exists
    /// from its first use.
    pub(crate) fn project_path(&self, uid: &str, project_id: &str) -> Stored<PathBuf> {
        validate::project_id(project_id)?;
        let projects = self.projects(uid)?;
        if project_id == NO_PROJECT_ID {
            return Self::fixed_project(&projects);
        }
        let directory = child(&projects, project_id)?;
        read_project(&directory, project_id)?;
        Ok(directory)
    }

    pub(crate) fn list_projects(&self, uid: &str) -> Stored<Vec<AgentProject>> {
        let projects = self.projects(uid)?;
        Self::fixed_project(&projects)?;
        let mut listed = Vec::new();
        for entry in fs::read_dir(&projects).map_err(|_| STORAGE)?.flatten() {
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if validate::project_id(&id).is_err() {
                continue;
            }
            let project = child(&projects, &id).and_then(|directory| read_project(&directory, &id));
            match project {
                Ok(project) => listed.push(project.into_project()),
                // The folder stays where it is; a project that cannot be read is not shown as empty.
                Err(code) => eprintln!("[agent] A project folder was skipped: {code}"),
            }
        }
        listed.sort_by(|a, b| {
            (a.editable, &b.updated_at, &a.id).cmp(&(b.editable, &a.updated_at, &b.id))
        });
        Ok(listed)
    }

    pub(crate) fn create_project(&self, uid: &str, name: &str) -> Stored<AgentProject> {
        let name = validate::name(name)?;
        let projects = self.projects(uid)?;
        let id = random_id()?;
        let directory = projects.join(&id);
        private_folder().create(&directory).map_err(|_| STORAGE)?;
        let now = now_iso();
        let project = ProjectFile {
            id,
            name,
            created_at: now.clone(),
            updated_at: now,
        };
        write_project(&directory, &project)?;
        Ok(project.into_project())
    }

    pub(crate) fn rename_project(
        &self,
        uid: &str,
        project_id: &str,
        name: &str,
    ) -> Stored<AgentProject> {
        let name = validate::name(name)?;
        let directory = self.project_path(uid, project_id)?;
        if project_id == NO_PROJECT_ID {
            return Err(NOT_EDITABLE);
        }
        let mut project = read_project(&directory, project_id)?;
        project.name = name;
        project.updated_at = now_iso();
        write_project(&directory, &project)?;
        Ok(project.into_project())
    }

    /// Removes one project's folder. The path removed is the resolved entry of
    /// this account's projects folder, so a link is never followed out of it.
    pub(crate) fn delete_project(&self, uid: &str, project_id: &str) -> Stored<()> {
        validate::project_id(project_id)?;
        if project_id == NO_PROJECT_ID {
            return Err(NOT_EDITABLE);
        }
        let directory = child(&self.projects(uid)?, project_id)?;
        fs::remove_dir_all(directory).map_err(|_| STORAGE)
    }

    /// Removes everything this Mac keeps for a deleted account, `agent/<uid>/`,
    /// and refuses every later write for it while the app runs. The path
    /// removed is the resolved entry of the `agent` folder, so a link is never
    /// followed out of it; an account with no folder has nothing to remove.
    pub(crate) fn delete_account(&self, uid: &str, stop_turns: impl FnOnce()) -> Stored<()> {
        validate::uid(uid)?;
        DELETED_ACCOUNTS
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(uid.to_owned());
        stop_turns();
        match fs::symlink_metadata(self.root.join("agent").join(uid)) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(STORAGE),
            Ok(_) => {}
        }
        let account = child(&child(&self.root, "agent")?, uid)?;
        if !account.is_dir() {
            return Err(STORAGE);
        }
        fs::remove_dir_all(account).map_err(|_| STORAGE)
    }

    pub(crate) fn read_notes(&self, uid: &str, project_id: &str) -> Stored<String> {
        let directory = self.project_path(uid, project_id)?;
        let bytes = read_bounded(&directory.join("notes.md"), NOTES_BYTES)?.unwrap_or_default();
        String::from_utf8(bytes).map_err(|_| STORAGE)
    }

    pub(crate) fn write_notes(&self, uid: &str, project_id: &str, notes: &str) -> Stored<()> {
        if notes.len() as u64 > NOTES_BYTES {
            return Err(TOO_LARGE);
        }
        let directory = self.project_path(uid, project_id)?;
        write_atomic(&directory.join("notes.md"), notes.as_bytes())?;
        touch(&directory, project_id)
    }

    fn threads(&self, uid: &str, project_id: &str) -> Stored<PathBuf> {
        folder(&self.project_path(uid, project_id)?, "threads")
    }

    pub(crate) fn list_threads(
        &self,
        uid: &str,
        project_id: &str,
    ) -> Stored<Vec<AgentThreadSummary>> {
        let threads = self.threads(uid, project_id)?;
        let mut listed = Vec::new();
        for entry in fs::read_dir(&threads).map_err(|_| STORAGE)?.flatten() {
            let path = entry.path();
            let id = path.file_stem().and_then(OsStr::to_str).unwrap_or_default();
            if path.extension() != Some(OsStr::new("json")) || validate::thread_id(id).is_err() {
                continue;
            }
            let summary = read_bounded(&path, THREAD_BYTES).and_then(|bytes| {
                let bytes = bytes.ok_or(NOT_FOUND)?;
                serde_json::from_slice::<AgentThreadSummary>(&bytes).map_err(|_| STORAGE)
            });
            match summary {
                Ok(summary) if summary.id == id => listed.push(summary),
                Ok(_) => eprintln!("[agent] A thread file was skipped: its id is not its name"),
                Err(code) => eprintln!("[agent] A thread file was skipped: {code}"),
            }
        }
        listed.sort_by(|a, b| (&b.updated_at, &a.id).cmp(&(&a.updated_at, &b.id)));
        Ok(listed)
    }

    pub(crate) fn read_thread(
        &self,
        uid: &str,
        project_id: &str,
        thread_id: &str,
    ) -> Stored<Option<AgentThread>> {
        validate::thread_id(thread_id)?;
        let path = self
            .threads(uid, project_id)?
            .join(format!("{thread_id}.json"));
        let Some(bytes) = read_bounded(&path, THREAD_BYTES)? else {
            return Ok(None);
        };
        let thread: AgentThread = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
        (thread.summary.id == thread_id)
            .then_some(Some(thread))
            .ok_or(STORAGE)
    }

    pub(crate) fn write_thread(
        &self,
        uid: &str,
        project_id: &str,
        thread: &AgentThread,
    ) -> Stored<()> {
        let bytes = thread_bytes(thread)?;
        let directory = self.project_path(uid, project_id)?;
        let threads = folder(&directory, "threads")?;
        write_atomic(&threads.join(format!("{}.json", thread.summary.id)), &bytes)?;
        touch(&directory, project_id)
    }

    /// Gives a stored thread a new title and changes nothing else, not even
    /// its `updatedAt`: a rename does not move a chat up the history.
    pub(crate) fn rename_thread(
        &self,
        uid: &str,
        project_id: &str,
        thread_id: &str,
        title: &str,
    ) -> Stored<AgentThreadSummary> {
        let title = title.trim();
        if title.is_empty() {
            return Err(INVALID_THREAD);
        }
        let mut thread = self
            .read_thread(uid, project_id, thread_id)?
            .ok_or(NOT_FOUND)?;
        title.clone_into(&mut thread.summary.title);
        let bytes = thread_bytes(&thread)?;
        let threads = self.threads(uid, project_id)?;
        write_atomic(&threads.join(format!("{thread_id}.json")), &bytes)?;
        Ok(thread.summary)
    }

    pub(crate) fn delete_thread(&self, uid: &str, project_id: &str, thread_id: &str) -> Stored<()> {
        validate::thread_id(thread_id)?;
        let path = self
            .threads(uid, project_id)?
            .join(format!("{thread_id}.json"));
        match fs::remove_file(path) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(STORAGE),
            _ => Ok(()),
        }
    }

    /// The folder of a project that holds documents. "No project" holds none.
    pub(crate) fn documents_project(&self, uid: &str, project_id: &str) -> Stored<PathBuf> {
        validate::project_id(project_id)?;
        if project_id == NO_PROJECT_ID {
            return Err(NOT_EDITABLE);
        }
        self.project_path(uid, project_id)
    }

    /// The project's folder and the entries of its `documents/`, which need
    /// not exist yet. A `documents` that links elsewhere is refused.
    pub(crate) fn list_documents(
        &self,
        uid: &str,
        project_id: &str,
    ) -> Stored<AgentProjectDocuments> {
        let directory = self.documents_project(uid, project_id)?;
        let documents = match fs::symlink_metadata(directory.join(DOCUMENTS)) {
            Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err(STORAGE),
            Ok(_) => documents_in(&child(&directory, DOCUMENTS)?)?,
        };
        Ok(AgentProjectDocuments {
            directory: directory.to_str().ok_or(STORAGE)?.to_owned(),
            documents,
        })
    }

    /// Copies what the reader picked into the project's `documents/` and
    /// answers the names the picks took and how many entries were left out.
    /// The picks are measured first, and past a limit nothing is copied. The
    /// copies are made in a hidden staging folder and moved into place only
    /// when every one is whole; on a failure, those already moved go back
    /// and the staging folder is removed with them.
    pub(crate) fn add_documents(
        &self,
        uid: &str,
        project_id: &str,
        picked: &[PathBuf],
    ) -> Stored<(Vec<String>, u64)> {
        let directory = self.documents_project(uid, project_id)?;
        let import = Import::plan(picked)?;
        if import.picks.is_empty() {
            return Ok((Vec::new(), import.skipped));
        }
        let _adding = ADDING.lock().unwrap_or_else(PoisonError::into_inner);
        let documents = folder(&directory, DOCUMENTS)?;
        remove_old_staging(&documents);
        let staging = documents.join(format!("{STAGING_PREFIX}{}", random_id()?));
        private_folder().create(&staging).map_err(|_| STORAGE)?;
        let staging = Staging(staging);

        let mut budget = ADD_BYTES;
        for (source, target, is_folder) in &import.steps {
            let target = staging.0.join(target);
            if *is_folder {
                private_folder().create(&target).map_err(|_| STORAGE)?;
            } else {
                copy_file(source, &target, &mut budget)?;
            }
        }

        let mut added: Vec<String> = Vec::new();
        for (index, (name, is_folder)) in import.picks.iter().enumerate() {
            let staged = staging.0.join(index.to_string());
            match place(&staged, &documents, name, *is_folder) {
                Ok(placed) => added.push(placed),
                Err(code) => {
                    for (index, placed) in added.iter().enumerate() {
                        let _ =
                            fs::rename(documents.join(placed), staging.0.join(index.to_string()));
                    }
                    return Err(code);
                }
            }
        }
        drop(staging);
        // The copies are in place: the add has succeeded whatever happens here.
        if let Err(code) = touch(&directory, project_id) {
            eprintln!("[agent] The project's update time was not changed: {code}");
        }
        Ok((added, import.skipped))
    }

    /// Hands one top-level entry of the project's `documents/` to `trash`.
    /// `name` must be a plain, visible entry of that folder: never a path, a
    /// link or anything the resolved path places outside it.
    pub(crate) fn remove_document(
        &self,
        uid: &str,
        project_id: &str,
        name: &str,
        trash: impl FnOnce(&Path) -> Stored<()>,
    ) -> Stored<()> {
        validate::document_name(name)?;
        let directory = self.documents_project(uid, project_id)?;
        let documents = child(&directory, DOCUMENTS)?;
        let metadata =
            fs::symlink_metadata(documents.join(name)).map_err(|error| failure(&error))?;
        if !(metadata.is_file() || metadata.is_dir()) {
            return Err(NOT_FOUND);
        }
        trash(&child(&documents, name)?)?;
        // The entry is in the Trash: the removal has succeeded whatever happens here.
        if let Err(code) = touch(&directory, project_id) {
            eprintln!("[agent] The project's update time was not changed: {code}");
        }
        Ok(())
    }

    /// Writes the open paper to `papers/<paper_file_name>` in the project. The
    /// webview computes the same name to tell the agent which file to read.
    pub(crate) fn write_paper(&self, project: &Path, paper: &AgentPaperContext) -> Stored<()> {
        let papers = folder(project, "papers")?;
        let name = validate::paper_file_name(&paper.key);
        write_atomic(&papers.join(&name), paper_file(paper).as_bytes())?;
        prune_papers(&papers, OsStr::new(&name));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent::{contract::AgentId, testing::Scratch},
        platform::symlink,
    };
    use serde_json::json;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    const UID: &str = "user_1";

    fn thread(id: &str, updated_at: &str) -> AgentThread {
        AgentThread {
            summary: AgentThreadSummary {
                id: id.into(),
                title: "What does it prove?".into(),
                agent: AgentId::Codex,
                updated_at: updated_at.into(),
                paper_key: Some("arxiv:2401.12345".into()),
                pending_reader_offer: false,
            },
            session_id: Some("01a2154c-a159-7f70-8712-206ca23616a5".into()),
            messages: vec![json!({"parts": [{"text": "Hi", "type": "text"}], "role": "user"})],
        }
    }

    fn files_under(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn the_fixed_project_exists_from_its_first_use_and_cannot_be_changed() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let listed = store.list_projects(UID).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (
                listed[0].id.as_str(),
                listed[0].name.as_str(),
                listed[0].editable
            ),
            ("none", "No project", false)
        );
        let again = store.list_projects(UID).unwrap();
        assert_eq!(again, listed, "listing twice does not recreate it");
        assert_eq!(store.rename_project(UID, "none", "Mine"), Err(NOT_EDITABLE));
        assert_eq!(store.delete_project(UID, "none"), Err(NOT_EDITABLE));
        for alias in ["NONE", "None"] {
            assert_eq!(
                store.delete_project(UID, alias),
                Err(validate::INVALID_PROJECT)
            );
        }
        assert!(store.project_path(UID, "none").unwrap().is_dir());
    }

    #[test]
    fn a_project_is_created_renamed_listed_and_deleted() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let thesis = store.create_project(UID, "  Thesis  ").unwrap();
        assert_eq!(thesis.name, "Thesis");
        assert!(thesis.editable && validate::project_id(&thesis.id).is_ok());
        assert_eq!(thesis.created_at, thesis.updated_at);
        let reading = store.create_project(UID, "Reading group").unwrap();
        assert_ne!(reading.id, thesis.id);

        let renamed = store
            .rename_project(UID, &thesis.id, "Thesis, chapter 2")
            .unwrap();
        assert_eq!(renamed.name, "Thesis, chapter 2");
        assert_eq!(renamed.created_at, thesis.created_at);
        assert!(renamed.updated_at >= thesis.updated_at);
        assert_eq!(
            store.rename_project(UID, &thesis.id, "a\nb"),
            Err(validate::INVALID_NAME)
        );
        assert_eq!(store.create_project(UID, " "), Err(validate::INVALID_NAME));

        let listed = store.list_projects(UID).unwrap();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].id, "none", "the fixed project comes first");
        assert!(listed.contains(&renamed) && listed.contains(&reading));

        let directory = store.project_path(UID, &thesis.id).unwrap();
        fs::create_dir(directory.join("papers")).unwrap();
        fs::write(directory.join("papers/a.md"), "text").unwrap();
        store.delete_project(UID, &thesis.id).unwrap();
        assert!(!directory.exists());
        assert_eq!(store.delete_project(UID, &thesis.id), Err(NOT_FOUND));
        assert_eq!(store.project_path(UID, &thesis.id), Err(NOT_FOUND));
        assert_eq!(store.list_projects(UID).unwrap().len(), 2);
        assert_eq!(
            store.list_projects("another_user").unwrap().len(),
            1,
            "another account sees only its own fixed project"
        );
    }

    #[test]
    fn nothing_reaches_outside_the_account_s_projects_folder() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Real").unwrap();
        let projects = store.projects(UID).unwrap();

        let outside = scratch.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "the reader's own file").unwrap();
        fs::write(
            outside.join("project.json"),
            r#"{"id":"linked","name":"Linked","createdAt":"2026-11-26T10:00:00.000Z","updatedAt":"2026-11-26T10:00:00.000Z"}"#,
        )
        .unwrap();
        symlink(&outside, projects.join("linked")).unwrap();
        symlink(projects.join(&project.id), projects.join("alias")).unwrap();

        for id in ["linked", "alias"] {
            assert_eq!(store.delete_project(UID, id), Err(NOT_FOUND), "{id}");
            assert_eq!(store.project_path(UID, id), Err(NOT_FOUND), "{id}");
            assert_eq!(store.read_notes(UID, id), Err(NOT_FOUND), "{id}");
            assert_eq!(
                store.write_thread(UID, id, &thread("t1", "2026-11-26T10:00:00.000Z")),
                Err(NOT_FOUND),
                "{id}"
            );
        }
        assert!(outside.join("keep.txt").exists());
        assert!(store.project_path(UID, &project.id).is_ok());
        let listed = store.list_projects(UID).unwrap();
        assert_eq!(listed.len(), 2, "the links are not listed as projects");

        for id in ["..", ".", "a/b", "", "../../outside"] {
            assert_eq!(
                store.delete_project(UID, id),
                Err(validate::INVALID_PROJECT),
                "{id}"
            );
        }
        for uid in ["..", "a/b", ""] {
            assert_eq!(
                store.list_projects(uid),
                Err(validate::INVALID_UID),
                "{uid}"
            );
        }
        assert_eq!(
            store.read_thread(UID, "none", "../project"),
            Err(validate::INVALID_THREAD)
        );

        let threads = store.threads(UID, &project.id).unwrap();
        fs::remove_dir(&threads).unwrap();
        symlink(&outside, &threads).unwrap();
        assert_eq!(
            store.write_thread(UID, &project.id, &thread("t1", "2026-11-26T10:00:00.000Z")),
            Err(NOT_FOUND),
            "a linked threads folder is not written through"
        );
        assert_eq!(files_under(&outside), ["keep.txt", "project.json"]);
    }

    #[test]
    fn deleting_an_account_removes_its_folder_alone_and_refuses_it_afterwards() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let (deleted, kept) = ("deleted_user_1", "kept_user_1");
        let project = store.create_project(deleted, "Thesis").unwrap();
        store.write_notes(deleted, &project.id, "mine").unwrap();
        store
            .write_thread(deleted, "none", &thread("t1", "2026-11-26T10:00:00.000Z"))
            .unwrap();
        store.create_project(kept, "Theirs").unwrap();
        let accounts = store.root.join("agent");

        store
            .delete_account(deleted, || {
                // Even before the files are removed, a late start cannot register a turn.
                assert_eq!(while_active(deleted, || Ok(())), Err(ACCOUNT_DELETED));
                assert!(accounts.join(deleted).exists());
            })
            .unwrap();
        assert_eq!(files_under(&accounts), [kept]);
        assert_eq!(store.list_projects(kept).unwrap().len(), 2);
        for refused in [
            while_active(deleted, || store.list_projects(deleted).map(drop)),
            while_active(deleted, || store.create_project(deleted, "Again").map(drop)),
            while_active(deleted, || {
                store.write_thread(deleted, "none", &thread("t2", "2026-11-26T11:00:00.000Z"))
            }),
            while_active(deleted, || store.write_notes(deleted, "none", "again")),
        ] {
            assert_eq!(refused, Err(ACCOUNT_DELETED));
        }
        assert_eq!(
            files_under(&accounts),
            [kept],
            "a save that arrives late writes nothing"
        );
        assert_eq!(
            store.delete_account(deleted, || {}),
            Ok(()),
            "deleting twice is not an error"
        );
        assert_eq!(
            store.delete_account("never_used_1", || {}),
            Ok(()),
            "an account with nothing here has nothing to remove"
        );
        for uid in ["..", "a/b", "", "."] {
            assert_eq!(
                store.delete_account(uid, || {}),
                Err(validate::INVALID_UID),
                "{uid}"
            );
        }
        assert_eq!(files_under(&accounts), [kept]);
    }

    #[test]
    fn deleting_an_account_waits_for_a_write_that_already_has_its_directory() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let uid = "deleting_after_write";
        std::thread::scope(|scope| {
            let (ready, started) = std::sync::mpsc::sync_channel(0);
            let (finish, resume) = std::sync::mpsc::sync_channel(0);
            let writer = &store;
            scope.spawn(move || {
                while_active(uid, || {
                    let path = writer.project_path(uid, "none")?;
                    ready.send(()).unwrap();
                    resume.recv().unwrap();
                    write_atomic(&path.join("notes.md"), b"last write")
                })
                .unwrap()
            });
            started.recv().unwrap();
            assert!(DELETED_ACCOUNTS.try_write().is_err());
            scope.spawn(|| store.delete_account(uid, || {}).unwrap());
            finish.send(()).unwrap();
        });
        assert!(!store.root.join("agent").join(uid).exists());
    }

    #[test]
    fn deleting_an_account_never_follows_a_link_out_of_the_agent_folder() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let outside = scratch.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "the reader's own file").unwrap();
        store.create_project("linked_user_0", "Real").unwrap();
        let accounts = store.root.join("agent");
        symlink(&outside, accounts.join("linked_user_1")).unwrap();
        symlink(
            accounts.join("linked_user_0"),
            accounts.join("linked_user_2"),
        )
        .unwrap();

        for uid in ["linked_user_1", "linked_user_2"] {
            assert_eq!(store.delete_account(uid, || {}), Err(NOT_FOUND), "{uid}");
        }
        assert_eq!(files_under(&outside), ["keep.txt"]);
        assert!(accounts.join("linked_user_0/projects").is_dir());
    }

    #[test]
    fn notes_round_trip_and_start_empty() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let project = store.create_project(UID, "Notes").unwrap();
        assert_eq!(store.read_notes(UID, &project.id).unwrap(), "");
        store
            .write_notes(UID, &project.id, "# Plan\n\nRead §3 — twice.\n")
            .unwrap();
        assert_eq!(
            store.read_notes(UID, &project.id).unwrap(),
            "# Plan\n\nRead §3 — twice.\n"
        );
        store.write_notes(UID, "none", "loose").unwrap();
        assert_eq!(store.read_notes(UID, "none").unwrap(), "loose");
        assert_eq!(
            store.write_notes(UID, &project.id, &"x".repeat(1024 * 1024 + 1)),
            Err(TOO_LARGE)
        );
        assert_eq!(store.read_notes(UID, "missing"), Err(NOT_FOUND));
        let directory = store.project_path(UID, &project.id).unwrap();
        assert_eq!(files_under(&directory), ["notes.md", "project.json"]);
        #[cfg(unix)]
        {
            let notes = fs::metadata(directory.join("notes.md")).unwrap();
            assert_eq!(notes.permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn threads_round_trip_with_their_messages_untouched() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let project = store.create_project(UID, "Threads").unwrap();
        assert_eq!(store.list_threads(UID, &project.id).unwrap(), []);
        assert_eq!(store.read_thread(UID, &project.id, "t1").unwrap(), None);

        let older = thread("t1", "2026-11-26T10:00:00.000Z");
        let mut newer = thread("t2", "2026-11-26T11:30:00.000Z");
        newer.summary.paper_key = None;
        newer.session_id = None;
        newer.messages = vec![
            json!({"anything": {"nested": [1, 2.5, null, true]}}),
            json!("a bare string"),
        ];
        store.write_thread(UID, &project.id, &older).unwrap();
        store.write_thread(UID, &project.id, &newer).unwrap();
        assert_eq!(
            store.read_thread(UID, &project.id, "t1").unwrap(),
            Some(older.clone())
        );
        assert_eq!(
            store.read_thread(UID, &project.id, "t2").unwrap(),
            Some(newer.clone())
        );
        assert_eq!(
            store.list_threads(UID, &project.id).unwrap(),
            [newer.summary.clone(), older.summary.clone()],
            "the most recently updated thread comes first"
        );

        let mut rewritten = older.clone();
        rewritten.summary.updated_at = "2026-11-26T12:00:00.000Z".into();
        rewritten.messages.push(json!({"role": "assistant"}));
        store.write_thread(UID, &project.id, &rewritten).unwrap();
        assert_eq!(
            store.list_threads(UID, &project.id).unwrap()[0],
            rewritten.summary
        );
        let threads = store.threads(UID, &project.id).unwrap();
        assert_eq!(
            files_under(&threads),
            ["t1.json", "t2.json"],
            "no temporary file is left"
        );

        store.delete_thread(UID, &project.id, "t1").unwrap();
        store.delete_thread(UID, &project.id, "t1").unwrap();
        assert_eq!(store.read_thread(UID, &project.id, "t1").unwrap(), None);
        assert_eq!(store.list_threads(UID, &project.id).unwrap().len(), 1);
        assert_eq!(
            store.list_threads(UID, "none").unwrap(),
            [],
            "threads belong to their project"
        );
    }

    #[test]
    fn a_thread_whose_version_waits_for_the_reader_is_read_and_listed_with_it() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let mut waiting = thread("t1", "2026-11-26T10:00:00.000Z");
        waiting.summary.pending_reader_offer = true;
        store.write_thread(UID, "none", &waiting).unwrap();
        assert_eq!(
            store.read_thread(UID, "none", "t1").unwrap(),
            Some(waiting.clone())
        );
        assert_eq!(
            store.list_threads(UID, "none").unwrap(),
            [waiting.summary.clone()]
        );
        let file = store.threads(UID, "none").unwrap().join("t1.json");
        let stored: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(stored["pendingReaderOffer"], json!(true));

        // Once answered, the file no longer carries the field at all.
        waiting.summary.pending_reader_offer = false;
        store.write_thread(UID, "none", &waiting).unwrap();
        let stored: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(stored.get("pendingReaderOffer"), None);
        assert!(!store.list_threads(UID, "none").unwrap()[0].pending_reader_offer);
    }

    #[test]
    fn a_thread_saved_before_the_field_existed_reads_as_it_did() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let old = json!({
            "id": "t1",
            "title": "What does it prove?",
            "agent": "codex",
            "updatedAt": "2026-11-26T10:00:00.000Z",
            "paperKey": "arxiv:2401.12345",
            "sessionId": "01a2154c-a159-7f70-8712-206ca23616a5",
            "messages": [{"parts": [{"text": "Hi", "type": "text"}], "role": "user"}],
        });
        let threads = store.threads(UID, "none").unwrap();
        fs::write(threads.join("t1.json"), serde_json::to_vec(&old).unwrap()).unwrap();
        let expected = thread("t1", "2026-11-26T10:00:00.000Z");
        let read = store.read_thread(UID, "none", "t1").unwrap();
        assert_eq!(read, Some(expected.clone()));
        assert_eq!(store.list_threads(UID, "none").unwrap(), [expected.summary]);
        assert_eq!(
            serde_json::to_value(read.unwrap()).unwrap(),
            old,
            "handed to the webview, it has gained nothing"
        );
    }

    #[test]
    fn a_thread_that_is_too_large_or_malformed_is_refused() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let mut large = thread("big", "2026-11-26T10:00:00.000Z");
        large.messages = vec![json!("x".repeat(4 * 1024 * 1024))];
        assert_eq!(store.write_thread(UID, "none", &large), Err(TOO_LARGE));
        assert_eq!(store.read_thread(UID, "none", "big").unwrap(), None);

        type Change = fn(&mut AgentThread);
        let cases: [(&str, Change); 6] = [
            (validate::INVALID_THREAD, |t| t.summary.id = "../x".into()),
            (INVALID_THREAD, |t| t.summary.title = "t".repeat(201)),
            (INVALID_THREAD, |t| t.summary.title = "a\nb".into()),
            (INVALID_THREAD, |t| {
                t.summary.updated_at = "yesterday".into()
            }),
            (INVALID_THREAD, |t| {
                t.summary.paper_key = Some("k".repeat(301))
            }),
            (INVALID_THREAD, |t| t.session_id = Some("--resume".into())),
        ];
        for (expected, change) in cases {
            let mut changed = thread("t1", "2026-11-26T10:00:00.000Z");
            change(&mut changed);
            assert_eq!(store.write_thread(UID, "none", &changed), Err(expected));
        }

        let threads = store.threads(UID, "none").unwrap();
        fs::write(threads.join("broken.json"), "{ not json").unwrap();
        fs::write(threads.join("notes.txt"), "not a thread").unwrap();
        fs::write(
            threads.join("renamed.json"),
            serde_json::to_vec(&thread("original", "2026-11-26T10:00:00.000Z")).unwrap(),
        )
        .unwrap();
        assert_eq!(store.read_thread(UID, "none", "broken"), Err(STORAGE));
        assert_eq!(store.read_thread(UID, "none", "renamed"), Err(STORAGE));
        assert_eq!(store.list_threads(UID, "none").unwrap(), []);
    }

    #[test]
    fn the_paper_is_written_under_a_safe_name_and_says_what_text_it_holds() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let project = store.project_path(UID, "none").unwrap();
        let mut paper = AgentPaperContext {
            arxiv_id: None,
            key: "../../../etc/passwd".into(),
            title: "A title\nwith a second line".into(),
            full_text: false,
            markdown: "## Abstract\n\nWe show X.".into(),
            reader_source: None,
            source_id: None,
        };
        store.write_paper(&project, &paper).unwrap();
        let name = validate::paper_file_name(&paper.key);
        let file = project.join("papers").join(&name);
        assert_eq!(files_under(&project.join("papers")), [name.as_str()]);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "Title: A title with a second line\nPaper key: ../../../etc/passwd\n\
             Text: The full text of the paper is not in this file. What follows is its abstract, if one was available.\n\n\
             ---\n\n## Abstract\n\nWe show X.\n"
        );
        paper.full_text = true;
        paper.markdown = "# A title\n\n## 1. Introduction".into();
        store.write_paper(&project, &paper).unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains("\nText: The text of the paper follows.\n"));
        assert_eq!(
            files_under(&project.join("papers")),
            [name.as_str()],
            "the same key overwrites its file"
        );
    }

    #[test]
    fn a_project_keeps_only_the_paper_copies_written_last() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let project = store.project_path(UID, "none").unwrap();
        let papers = project.join("papers");
        fs::create_dir(&papers).unwrap();
        let outside = scratch.path().join("outside.md");
        fs::write(&outside, "the reader's own file").unwrap();
        // 55 older copies, the oldest first, then what pruning must leave alone.
        let start = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_790_000_000);
        for index in 0..55u64 {
            let path = papers.join(validate::paper_file_name(&format!("old-{index:02}")));
            fs::write(&path, "text").unwrap();
            let written = start + std::time::Duration::from_secs(index);
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(written)
                .unwrap();
        }
        fs::write(papers.join("notes.md"), "My notes").unwrap();
        symlink(&outside, papers.join(validate::paper_file_name("a-link"))).unwrap();
        fs::create_dir(papers.join("a-folder")).unwrap();
        fs::write(papers.join(".write-under-way.tmp"), "half").unwrap();

        let paper = AgentPaperContext {
            arxiv_id: None,
            key: "arxiv:2401.12345".into(),
            title: "A title".into(),
            full_text: true,
            markdown: "# A title".into(),
            reader_source: None,
            source_id: None,
        };
        store.write_paper(&project, &paper).unwrap();

        let name = validate::paper_file_name(&paper.key);
        let mut expected: Vec<String> = (6..55)
            .map(|index| validate::paper_file_name(&format!("old-{index:02}")))
            .collect();
        expected.extend([
            ".write-under-way.tmp".into(),
            "a-folder".into(),
            "notes.md".into(),
            validate::paper_file_name("a-link"),
            name,
        ]);
        expected.sort();
        assert_eq!(
            files_under(&papers),
            expected,
            "49 older copies and the new one"
        );
        assert_eq!(
            fs::read_to_string(&outside).unwrap(),
            "the reader's own file"
        );
    }

    /// A folder outside the account with a file the reader owns.
    fn outside(scratch: &Scratch) -> PathBuf {
        let outside = scratch.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "the reader's own file").unwrap();
        outside
    }

    fn names(listing: &AgentProjectDocuments) -> Vec<&str> {
        listing
            .documents
            .iter()
            .map(|document| document.name.as_str())
            .collect()
    }

    #[test]
    fn documents_are_listed_by_name_without_hidden_entries_or_links() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let directory = store.project_path(UID, &project.id).unwrap();
        let empty = store.list_documents(UID, &project.id).unwrap();
        assert_eq!(empty.directory, directory.to_str().unwrap());
        assert_eq!(empty.documents, []);
        assert!(
            !directory.join("documents").exists(),
            "listing creates nothing"
        );

        let outside = outside(&scratch);
        let documents = directory.join("documents");
        fs::create_dir_all(documents.join("Thesis/figures")).unwrap();
        fs::write(documents.join("b.pdf"), "12345").unwrap();
        fs::write(documents.join("A notes.txt"), "").unwrap();
        fs::write(documents.join(".DS_Store"), "hidden").unwrap();
        fs::write(documents.join("two\nlines.txt"), "unlistable").unwrap();
        fs::write(documents.join("Thesis/chapter.md"), "abc").unwrap();
        fs::write(documents.join("Thesis/figures/plot.svg"), "abcd").unwrap();
        symlink(
            outside.join("keep.txt"),
            documents.join("Thesis/linked.txt"),
        )
        .unwrap();
        symlink(&outside, documents.join("Thesis/linked folder")).unwrap();
        symlink(outside.join("keep.txt"), documents.join("linked.pdf")).unwrap();
        symlink(&outside, documents.join("Elsewhere")).unwrap();

        let listing = store.list_documents(UID, &project.id).unwrap();
        assert_eq!(names(&listing), ["A notes.txt", "b.pdf", "Thesis"]);
        let file = &listing.documents[1];
        assert_eq!(
            (file.kind, file.bytes, file.files),
            (AgentDocumentKind::File, Some(5), None)
        );
        assert!(iso_from_text(&file.modified_at).is_some());
        let thesis = &listing.documents[2];
        assert_eq!(
            (thesis.kind, thesis.bytes, thesis.files),
            (AgentDocumentKind::Folder, Some(7), Some(2)),
            "a folder's totals count its own regular files, not what its links lead to"
        );

        assert_eq!(store.list_documents(UID, "none"), Err(NOT_EDITABLE));
        assert_eq!(store.list_documents(UID, "missing"), Err(NOT_FOUND));
        fs::remove_dir_all(&documents).unwrap();
        symlink(&outside, &documents).unwrap();
        assert_eq!(
            store.list_documents(UID, &project.id),
            Err(NOT_FOUND),
            "a documents folder that links elsewhere is not read"
        );
    }

    #[test]
    fn a_listing_stops_totalling_folders_past_its_entries_in_all() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let documents = store
            .project_path(UID, &project.id)
            .unwrap()
            .join("documents");
        for (folder, count) in [("a", 6_000), ("b", 6_000), ("c", 1)] {
            fs::create_dir_all(documents.join(folder)).unwrap();
            for index in 0..count {
                fs::write(documents.join(folder).join(format!("{index}.txt")), "x").unwrap();
            }
        }
        let listing = store.list_documents(UID, &project.id).unwrap();
        let totals: Vec<_> = listing
            .documents
            .iter()
            .map(|document| (document.name.as_str(), document.files))
            .collect();
        assert_eq!(
            totals,
            [("a", Some(6_000)), ("b", None), ("c", None)],
            "the 10,000 entries are shared by every folder of the listing, and a folder they do not cover has no count"
        );
    }

    #[test]
    fn adding_copies_files_and_folders_under_free_names() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let outside = outside(&scratch);
        let picks = scratch.path().join("picks");
        fs::create_dir_all(picks.join("Thesis/nested/.git")).unwrap();
        fs::write(picks.join("report.pdf"), "%PDF").unwrap();
        fs::write(picks.join("README"), "read me").unwrap();
        fs::write(picks.join("Thesis/chapter.md"), "# One").unwrap();
        fs::write(picks.join("Thesis/nested/fig.png"), "png").unwrap();
        fs::write(picks.join("Thesis/.env"), "SECRET=1").unwrap();
        fs::write(picks.join("Thesis/nested/.git/HEAD"), "ref").unwrap();
        symlink(outside.join("keep.txt"), picks.join("Thesis/linked.txt")).unwrap();
        symlink(&outside, picks.join("Thesis/nested/linked folder")).unwrap();
        fs::write(picks.join(".hidden pick"), "hidden").unwrap();
        symlink(outside.join("keep.txt"), picks.join("linked pick")).unwrap();
        fs::write(picks.join("two\nlines.txt"), "unlistable").unwrap();

        let all = [
            picks.join("report.pdf"),
            picks.join("Thesis"),
            picks.join("README"),
            picks.join(".hidden pick"),
            picks.join("linked pick"),
            picks.join("two\nlines.txt"),
        ];
        let (added, skipped) = store.add_documents(UID, &project.id, &all).unwrap();
        assert_eq!(added, ["report.pdf", "Thesis", "README"]);
        assert_eq!(
            skipped, 7,
            "two hidden entries and two links in the folder, then a hidden, a linked and a two-line pick"
        );
        let documents = store
            .project_path(UID, &project.id)
            .unwrap()
            .join("documents");
        assert_eq!(fs::read(documents.join("report.pdf")).unwrap(), b"%PDF");
        assert_eq!(
            files_under(&documents.join("Thesis")),
            ["chapter.md", "nested"]
        );
        assert_eq!(files_under(&documents.join("Thesis/nested")), ["fig.png"]);
        assert_eq!(
            fs::read(documents.join("Thesis/nested/fig.png")).unwrap(),
            b"png"
        );

        let (again, _) = store.add_documents(UID, &project.id, &all[..3]).unwrap();
        assert_eq!(again, ["report 2.pdf", "Thesis 2", "README 2"]);
        let (third, _) = store.add_documents(UID, &project.id, &all[..1]).unwrap();
        assert_eq!(third, ["report 3.pdf"]);
        assert_eq!(fs::read(documents.join("report 3.pdf")).unwrap(), b"%PDF");
        assert_eq!(
            files_under(&documents),
            [
                "README",
                "README 2",
                "Thesis",
                "Thesis 2",
                "report 2.pdf",
                "report 3.pdf",
                "report.pdf"
            ],
            "no staging folder is left"
        );
        assert!(picks.join("report.pdf").exists(), "the originals stay");
        assert_eq!(files_under(&outside), ["keep.txt"]);

        let (nothing, skipped) = store.add_documents(UID, &project.id, &all[3..]).unwrap();
        assert_eq!((nothing.len(), skipped), (0, 3));
        assert_eq!(
            store.add_documents(UID, "none", &all[..1]),
            Err(NOT_EDITABLE)
        );
    }

    #[test]
    fn an_add_past_the_limits_copies_nothing() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let documents = store
            .project_path(UID, &project.id)
            .unwrap()
            .join("documents");
        let picks = scratch.path().join("picks");
        let many = picks.join("Many");
        fs::create_dir_all(&many).unwrap();
        for index in 0..1_001 {
            fs::write(many.join(format!("{index}.txt")), "").unwrap();
        }
        // Sparse files: their length counts, and they take no room on disk.
        let large = |name: &str, length: u64| {
            let path = picks.join(name);
            fs::File::create(&path).unwrap().set_len(length).unwrap();
            path
        };
        let huge = large("huge.bin", 500 * 1024 * 1024 + 1);
        let half = large("half.bin", 300 * 1024 * 1024);
        let other_half = large("other half.bin", 300 * 1024 * 1024);
        let small = picks.join("small.txt");
        fs::write(&small, "fits").unwrap();

        for picked in [
            vec![small.clone(), many.clone()],
            vec![small.clone(), huge],
            vec![half, other_half],
        ] {
            assert_eq!(
                store.add_documents(UID, &project.id, &picked),
                Err(TOO_LARGE)
            );
            assert!(
                !documents.exists(),
                "nothing is copied, not even the small file"
            );
        }
        fs::remove_file(many.join("0.txt")).unwrap();
        let (added, _) = store.add_documents(UID, &project.id, &[many]).unwrap();
        assert_eq!(added, ["Many"], "a thousand files fit");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_add_leaves_nothing_behind() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let documents = store
            .project_path(UID, &project.id)
            .unwrap()
            .join("documents");
        let picks = scratch.path().join("picks");
        fs::create_dir_all(picks.join("Folder")).unwrap();
        fs::write(picks.join("first.txt"), "copied first").unwrap();
        fs::write(picks.join("Folder/readable.txt"), "fine").unwrap();
        let unreadable = picks.join("Folder/unreadable.txt");
        fs::write(&unreadable, "locked").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();

        let picked = [picks.join("first.txt"), picks.join("Folder")];
        assert_eq!(store.add_documents(UID, &project.id, &picked), Err(STORAGE));
        assert_eq!(
            files_under(&documents),
            Vec::<String>::new(),
            "neither the whole first file nor the half-copied folder is kept"
        );

        // A clash that no numbered name can solve fails after the first pick is in place.
        let long = "n".repeat(255);
        fs::write(picks.join(&long), "new").unwrap();
        fs::write(documents.join(&long), "already here").unwrap();
        assert_eq!(
            store.add_documents(
                UID,
                &project.id,
                &[picks.join("first.txt"), picks.join(&long)]
            ),
            Err(STORAGE)
        );
        assert_eq!(
            files_under(&documents),
            [long.as_str()],
            "the first pick goes back out with the staging folder"
        );
        assert_eq!(fs::read(documents.join(&long)).unwrap(), b"already here");
        fs::remove_file(documents.join(&long)).unwrap();

        // An add that ended without cleaning up leaves its staging folder; the next add removes it.
        fs::create_dir_all(documents.join(".import-interrupted/0")).unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o600)).unwrap();
        let (added, _) = store.add_documents(UID, &project.id, &picked).unwrap();
        assert_eq!(added, ["first.txt", "Folder"]);
        assert_eq!(files_under(&documents), ["Folder", "first.txt"]);
    }

    #[test]
    fn removing_a_document_never_leaves_the_documents_folder() {
        let scratch = Scratch::new();
        let store = Store::open(&scratch.path().join("data")).unwrap();
        let project = store.create_project(UID, "Thesis").unwrap();
        let directory = store.project_path(UID, &project.id).unwrap();
        let never = |path: &Path| -> Stored<()> { panic!("{} reached the Trash", path.display()) };
        assert_eq!(
            store.remove_document(UID, &project.id, "report.pdf", never),
            Err(NOT_FOUND),
            "a project with no documents folder has nothing to remove"
        );

        let outside = outside(&scratch);
        let documents = directory.join("documents");
        fs::create_dir_all(documents.join("Thesis")).unwrap();
        fs::write(documents.join("report.pdf"), "%PDF").unwrap();
        fs::write(documents.join(".hidden"), "hidden").unwrap();
        symlink(outside.join("keep.txt"), documents.join("linked.pdf")).unwrap();
        symlink(&outside, documents.join("Elsewhere")).unwrap();

        for name in [
            "",
            ".",
            "..",
            ".hidden",
            "../project.json",
            "Thesis/x",
            "a\0b",
            &"é".repeat(256),
        ] {
            assert_eq!(
                store.remove_document(UID, &project.id, name, never),
                Err(validate::INVALID_NAME),
                "{name:?}"
            );
        }
        for name in ["missing.pdf", "linked.pdf", "Elsewhere", "REPORT.PDF"] {
            assert_eq!(
                store.remove_document(UID, &project.id, name, never),
                Err(NOT_FOUND),
                "{name}"
            );
        }
        assert_eq!(
            store.remove_document(UID, "none", "report.pdf", never),
            Err(NOT_EDITABLE)
        );

        let accented = "é".repeat(255);
        fs::write(documents.join(&accented), "510 bytes of name").unwrap();
        let mut trashed = Vec::new();
        for name in ["report.pdf", "Thesis", accented.as_str()] {
            store
                .remove_document(UID, &project.id, name, |path| {
                    trashed.push(path.to_path_buf());
                    fs::rename(path, scratch.path().join(name)).map_err(|_| STORAGE)
                })
                .unwrap();
        }
        assert_eq!(
            trashed,
            [
                documents.join("report.pdf"),
                documents.join("Thesis"),
                documents.join(&accented)
            ]
        );
        assert_eq!(
            files_under(&documents),
            [".hidden", "Elsewhere", "linked.pdf"]
        );
        assert_eq!(files_under(&outside), ["keep.txt"]);
        assert_eq!(
            store.remove_document(UID, &project.id, "report.pdf", never),
            Err(NOT_FOUND)
        );

        fs::remove_dir_all(&documents).unwrap();
        symlink(&outside, &documents).unwrap();
        assert_eq!(
            store.remove_document(UID, &project.id, "keep.txt", never),
            Err(NOT_FOUND),
            "a documents folder that links elsewhere is not reached through"
        );
    }

    #[test]
    fn renaming_a_thread_changes_its_title_alone() {
        let scratch = Scratch::new();
        let store = Store::open(scratch.path()).unwrap();
        let project = store.create_project(UID, "Threads").unwrap();
        let original = thread("t1", "2026-11-26T10:00:00.000Z");
        store.write_thread(UID, &project.id, &original).unwrap();

        let renamed = store
            .rename_thread(UID, &project.id, "t1", "  Chapter 3, proofs  ")
            .unwrap();
        let mut expected = original.clone();
        expected.summary.title = "Chapter 3, proofs".into();
        assert_eq!(renamed, expected.summary);
        assert_eq!(
            store.read_thread(UID, &project.id, "t1").unwrap(),
            Some(expected.clone()),
            "the messages, session and update time stay"
        );

        let longest = "t".repeat(200);
        let summary = store
            .rename_thread(UID, &project.id, "t1", &longest)
            .unwrap();
        assert_eq!(summary.title, longest);
        for title in ["", "   ", "a\nb", "tab\there", &"t".repeat(201)] {
            assert_eq!(
                store.rename_thread(UID, &project.id, "t1", title),
                Err(INVALID_THREAD),
                "{title:?}"
            );
        }
        assert_eq!(
            store
                .read_thread(UID, &project.id, "t1")
                .unwrap()
                .unwrap()
                .summary
                .title,
            longest,
            "a refused title writes nothing"
        );
        assert_eq!(
            store.rename_thread(UID, &project.id, "t2", "Title"),
            Err(NOT_FOUND)
        );
        assert_eq!(
            store.rename_thread(UID, "none", "t1", "Title"),
            Err(NOT_FOUND),
            "a thread belongs to its project"
        );
        assert_eq!(
            store.rename_thread(UID, &project.id, "../t1", "Title"),
            Err(validate::INVALID_THREAD)
        );
        assert_eq!(
            files_under(&store.threads(UID, &project.id).unwrap()),
            ["t1.json"]
        );
    }
}
