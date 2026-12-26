//! Project revisions supplement Lattice's text edit transactions with binary assets.
//! Callers hold OPERATIONS and the active account lease while changing source files.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::Component,
    time::{SystemTime, UNIX_EPOCH},
};

const RECENT_LIMIT: usize = 40;
const BYTE_LIMIT: u64 = 512 * 1024 * 1024;
const INDEX_LIMIT: u64 = 32 * 1024 * 1024;
const GROUP_MILLIS: u64 = 30_000;
const DIRECTORY: &str = ".research/papertok-history";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredFile {
    path: String,
    size: u64,
    hash: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Revision {
    id: String,
    created_at: String,
    reason: String,
    files: Vec<StoredFile>,
    total_bytes: u64,
    initial: bool,
    group_path: Option<String>,
    group_started: u64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Index {
    versions: Vec<Revision>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionFile {
    path: String,
    size: u64,
    /// The content's digest, so the editor can say which files of a version differ from the source.
    hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Version {
    id: String,
    created_at: String,
    reason: String,
    files: Vec<VersionFile>,
    total_bytes: u64,
    initial: bool,
    current: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Retention {
    recent_limit: usize,
    byte_limit: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionHistory {
    versions: Vec<Version>,
    retention: Retention,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

pub(super) fn identifier() -> Result<String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    Ok(digest(&random))
}

fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn relative(path: &str) -> Result<&Path> {
    let value = Path::new(path);
    if path.is_empty()
        || path.len() > 1024
        || path.contains(['\\', '\0'])
        || value.components().any(|component| {
            !matches!(component, Component::Normal(name) if name != ".research" && name != ".git")
        })
    {
        return Err("The saved version contains an unsafe source path.".into());
    }
    Ok(value)
}

fn directory(root: &Path) -> Result<PathBuf> {
    if !root.is_dir()
        || fs::symlink_metadata(root)
            .map_err(|e| e.to_string())?
            .is_symlink()
    {
        return Err("Open a source project before using its history.".into());
    }
    for path in [root.join(".research"), root.join(DIRECTORY)] {
        files::private_dir(&path)?;
    }
    let directory = root.join(DIRECTORY);
    files::private_dir(&directory.join("blobs"))?;
    Ok(directory)
}

fn regular_file(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !metadata.file_type().is_file() {
        return Err("Saved history must contain regular files, without symbolic links.".into());
    }
    Ok(())
}

fn load(root: &Path) -> Result<Index> {
    read_index(&directory(root)?.join("index.json"))
}

fn read_index(path: &Path) -> Result<Index> {
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(Index::default());
    }
    regular_file(path)?;
    let index: Index = serde_json::from_slice(&files::read_bytes(path, INDEX_LIMIT)?)
        .map_err(|_| "The source history index is damaged. Its saved files were kept.")?;
    let mut ids = BTreeSet::new();
    if index.versions.len() > RECENT_LIMIT + 1 {
        return Err("The source history index exceeds its revision limit.".into());
    }
    for (position, revision) in index.versions.iter().enumerate() {
        if !valid_hash(&revision.id)
            || !ids.insert(&revision.id)
            || revision.initial != (position == 0)
            || revision.reason.len() > 256
            || revision.files.len() > FILE_LIMIT
        {
            return Err("The source history contains an invalid revision.".into());
        }
        let mut paths = BTreeSet::new();
        let mut total = 0u64;
        for file in &revision.files {
            relative(&file.path)?;
            if !valid_hash(&file.hash) || !paths.insert(&file.path) {
                return Err("The source history contains an invalid file record.".into());
            }
            total = total.saturating_add(file.size);
        }
        if total != revision.total_bytes || total > PROJECT_LIMIT {
            return Err("The saved version exceeds the source project size limit.".into());
        }
    }
    Ok(index)
}

pub(super) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", identifier()?));
    write_then_rename(temporary, path, bytes)
}

pub(super) fn write_then_rename(temporary: PathBuf, path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    let result = file
        .write_all(bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|e| e.to_string())
}

fn blob(root: &Path, bytes: &[u8]) -> Result<String> {
    let hash = digest(bytes);
    let path = directory(root)?.join("blobs").join(&hash);
    if path.try_exists().map_err(|e| e.to_string())? {
        regular_file(&path)?;
        if path.metadata().map_err(|e| e.to_string())?.len() != bytes.len() as u64 {
            return Err("A saved source file is damaged. The current source was kept.".into());
        }
    } else {
        atomic_write(&path, bytes)?;
    }
    Ok(hash)
}

fn referenced(index: &Index) -> BTreeMap<&str, u64> {
    index
        .versions
        .iter()
        .flat_map(|revision| {
            revision
                .files
                .iter()
                .map(|file| (file.hash.as_str(), file.size))
        })
        .collect()
}

fn save(root: &Path, mut index: Index) -> Result<()> {
    save_retaining(root, &mut index, None)
}

fn save_retaining(root: &Path, index: &mut Index, retained_id: Option<&str>) -> Result<()> {
    let reader_pins = reader_change::retained_history(root)?;
    loop {
        let bytes = serde_json::to_vec(index).map_err(|e| e.to_string())?;
        let size: u64 = referenced(index).values().sum();
        if index.versions.len() <= RECENT_LIMIT + 1
            && size <= BYTE_LIMIT
            && bytes.len() as u64 <= INDEX_LIMIT
        {
            let directory = directory(root)?;
            atomic_write(&directory.join("index.json"), &bytes)?;
            let retained = referenced(index);
            for entry in fs::read_dir(directory.join("blobs")).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                if !retained.contains_key(entry.file_name().to_string_lossy().as_ref()) {
                    regular_file(&entry.path())?;
                    fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
                }
            }
            return Ok(());
        }
        // Keep the original and the two newest states, including the recovery
        // state of a restore. A selected older version survives its preparation.
        let prune = index
            .versions
            .iter()
            .enumerate()
            .find_map(|(position, revision)| {
                (position > 0
                    && position + 2 < index.versions.len()
                    && Some(revision.id.as_str()) != retained_id
                    && !reader_pins.contains(&revision.id))
                .then_some(position)
            })
            .ok_or("The source history is full. Export the project before continuing.")?;
        index.versions.remove(prune);
    }
}

/// Guard everything a source restore can replace, including hidden configuration
/// and assets that the compiler deliberately excludes from its source revision.
pub(super) fn tree_revision(root: &Path) -> Result<String> {
    files::validate_tree(root)?;
    let mut revision = Sha256::new();
    let mut total = 0u64;
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() != 1 || !matches!(entry.file_name().to_str(), Some(".research" | ".git"))
        })
    {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.depth() == 0 {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|error| error.to_string())?;
        let path = platform::slashed(relative).ok_or("Source filenames must be valid UTF-8.")?;
        revision.update((path.len() as u64).to_le_bytes());
        revision.update(path.as_bytes());
        revision.update([u8::from(entry.file_type().is_file())]);
        if entry.file_type().is_file() {
            let bytes = files::read_bytes(entry.path(), PROJECT_LIMIT)?;
            total += bytes.len() as u64;
            if total > PROJECT_LIMIT {
                return Err("The source project exceeds 128 MB.".into());
            }
            revision.update((bytes.len() as u64).to_le_bytes());
            revision.update(Sha256::digest(&bytes));
        }
    }
    Ok(format!("{:x}", revision.finalize()))
}

fn scan(
    root: &Path,
    snapshot: Option<&Path>,
    hash: impl Fn(&[u8]) -> Result<String>,
) -> Result<Vec<StoredFile>> {
    files::validate_tree(root)?;
    let mut stored = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !matches!(entry.file_name().to_str(), Some(".research" | ".git"))
        })
    {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.depth() == 0 {
            continue;
        }
        let path = platform::slashed(entry.path().strip_prefix(root).map_err(|e| e.to_string())?)
            .ok_or("Source filenames must be valid UTF-8.")?
            .to_string();
        relative(&path)?;
        if entry.file_type().is_dir() {
            if let Some(target) = snapshot {
                fs::create_dir(target.join(&path)).map_err(|e| e.to_string())?;
            }
            continue;
        }
        if !entry.file_type().is_file() {
            return Err("Expected a regular source file.".into());
        }
        let bytes = files::read_bytes(entry.path(), PROJECT_LIMIT)?;
        if let Some(target) = snapshot {
            fs::write(target.join(&path), &bytes).map_err(|e| e.to_string())?;
        }
        stored.push(StoredFile {
            hash: hash(&bytes)?,
            path,
            size: bytes.len() as u64,
        });
    }
    stored.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(stored)
}

fn revision(files: Vec<StoredFile>, reason: &str, initial: bool) -> Result<Revision> {
    if reason.is_empty() || reason.len() > 256 {
        return Err("The source history reason is invalid.".into());
    }
    Ok(Revision {
        id: identifier()?,
        created_at: crate::agent::now_iso(),
        reason: reason.into(),
        total_bytes: files.iter().map(|file| file.size).sum(),
        files,
        initial,
        group_path: None,
        group_started: now_millis(),
    })
}

pub(super) fn capture(root: &Path, reason: &str) -> Result<()> {
    capture_retaining(root, reason, None)
}

pub(super) fn latest_id(root: &Path) -> Result<Option<String>> {
    Ok(load(root)?.versions.pop().map(|revision| revision.id))
}

pub(super) fn checkpoint(root: &Path) -> Result<String> {
    capture(root, "Before Reader change")?;
    latest_id(root)?.ok_or_else(|| "The source checkpoint could not be saved.".into())
}

fn capture_retaining(root: &Path, reason: &str, retained_id: Option<&str>) -> Result<()> {
    recover(root)?;
    let mut index = load(root)?;
    let files = scan(root, None, |bytes| blob(root, bytes))?;
    if let Some(latest) = index.versions.last() {
        if latest.files == files {
            // An explicit checkpoint closes the current autosave group.
            if latest.group_path.is_some() && reason != "Current source" {
                let saved = revision(files, reason, false)?;
                index.versions.pop();
                index.versions.push(saved);
                return save_retaining(root, &mut index, retained_id);
            }
            return Ok(());
        }
    }
    index
        .versions
        .push(revision(files, reason, index.versions.is_empty())?);
    save_retaining(root, &mut index, retained_id)
}

pub(super) fn before_write(root: &Path, path: &str, before: &[u8]) -> Result<()> {
    relative(path)?;
    recover(root)?;
    let index = load(root)?;
    let current = index
        .versions
        .last()
        .and_then(|version| version.files.iter().find(|file| file.path == path));
    if current.is_none_or(|file| file.hash != digest(before)) {
        capture(
            root,
            if index.versions.is_empty() {
                "Initial source"
            } else {
                "Before edit"
            },
        )?;
    }
    Ok(())
}

pub(super) fn after_write(root: &Path, path: &str, after: &[u8], reason: &str) -> Result<()> {
    record_write(root, path, after, reason, now_millis())
}

fn record_write(root: &Path, path: &str, after: &[u8], reason: &str, now: u64) -> Result<()> {
    relative(path)?;
    let mut index = load(root)?;
    let latest = index
        .versions
        .last()
        .ok_or("Save the initial source before editing it.")?;
    let mut files = latest.files.clone();
    let hash = blob(root, after)?;
    if files
        .iter()
        .any(|file| file.path == path && file.hash == hash)
    {
        return Ok(());
    }
    let file = files
        .iter_mut()
        .find(|file| file.path == path)
        .ok_or("The edited file is missing from source history.")?;
    file.hash = hash;
    file.size = after.len() as u64;
    let mut saved = revision(files, reason, false)?;
    if saved.total_bytes > PROJECT_LIMIT {
        return Err("The source project exceeds 128 MB.".into());
    }
    if reason == "Edit source" {
        saved.group_path = Some(path.into());
        saved.group_started = now;
        if !latest.initial
            && latest.group_path.as_deref() == Some(path)
            && now.saturating_sub(latest.group_started) < GROUP_MILLIS
        {
            saved.group_started = latest.group_started;
            index.versions.pop();
        }
    }
    index.versions.push(saved);
    save(root, index)
}

pub(super) fn list(root: &Path) -> Result<VersionHistory> {
    capture(root, "Current source")?;
    let index = load(root)?;
    let last = index.versions.len().saturating_sub(1);
    Ok(VersionHistory {
        versions: index
            .versions
            .into_iter()
            .enumerate()
            .rev()
            .map(|(position, revision)| Version {
                id: revision.id,
                created_at: revision.created_at,
                reason: revision.reason,
                files: revision
                    .files
                    .into_iter()
                    .map(|file| VersionFile {
                        path: file.path,
                        size: file.size,
                        hash: file.hash,
                    })
                    .collect(),
                total_bytes: revision.total_bytes,
                initial: revision.initial,
                current: position == last,
            })
            .collect(),
        retention: Retention {
            recent_limit: RECENT_LIMIT,
            byte_limit: BYTE_LIMIT,
        },
    })
}

fn source_entries(root: &Path) -> Result<Vec<PathBuf>> {
    fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| match entry {
            Ok(entry) if matches!(entry.file_name().to_str(), Some(".research" | ".git")) => None,
            Ok(entry) => Some(Ok(entry.path())),
            Err(error) => Some(Err(error.to_string())),
        })
        .collect()
}

fn verified_blob(directory: &Path, file: &StoredFile) -> Result<Vec<u8>> {
    let stored = directory.join("blobs").join(&file.hash);
    regular_file(&stored)?;
    let bytes = files::read_bytes(&stored, PROJECT_LIMIT)?;
    if bytes.len() as u64 != file.size || digest(&bytes) != file.hash {
        return Err("A saved source file is damaged. The current source was kept.".into());
    }
    Ok(bytes)
}

pub(super) const ARXIV_ORIGINAL: &str = "Original arXiv source";

pub(super) fn arxiv_original(root: &Path) -> Result<Option<Revision>> {
    files::validate_tree(root)?;
    let source = root.join(".research/papertok-source");
    if !source.try_exists().map_err(|e| e.to_string())?
        || files::read_bytes(&source, 256)? != b"arxiv"
    {
        return Ok(None);
    }
    let directory = root.join(DIRECTORY);
    let index = read_index(&directory.join("index.json"))?;
    Ok(index
        .versions
        .into_iter()
        .next()
        .filter(|v| v.reason == ARXIV_ORIGINAL))
}

pub(super) fn original_reader_revision(root: &Path, document: &str) -> Result<Option<String>> {
    let Some(original) = arxiv_original(root)? else {
        return Ok(None);
    };
    reader_revision(document, &original.files).map(Some)
}

fn reader_revision(document: &str, files: &[StoredFile]) -> Result<String> {
    let mut sources = Vec::with_capacity(files.len());
    for file in files {
        // read_index validates every hash as 64 ASCII hex digits.
        let mut contents = [0; 32];
        for (i, byte) in contents.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&file.hash[2 * i..2 * i + 2], 16)
                .map_err(|_| "The saved source hash is invalid.")?;
        }
        sources.push((file.path.clone(), contents));
    }
    Ok(reader::source_digest(document, sources))
}

pub(super) struct ArxivSnapshot {
    pub(super) source: source::Staging,
    initial: Revision,
    current: Vec<StoredFile>,
}

/// Keep even unchanged inputs stable while recovery resolves the document's reading order.
pub(super) fn arxiv_snapshot(root: &Path) -> Result<Option<ArxivSnapshot>> {
    let Some(initial) = arxiv_original(root)? else {
        return Ok(None);
    };
    let source = source::Staging::new(&std::env::temp_dir())?;
    let current = scan(root, Some(source.path()), |bytes| Ok(digest(bytes)))?;
    Ok(Some(ArxivSnapshot {
        source,
        initial,
        current,
    }))
}

pub(super) fn arxiv_changes(
    root: &Path,
    snapshot: &ArxivSnapshot,
    document: &str,
    mut changed: impl FnMut(&str, Option<Vec<u8>>, Option<Vec<u8>>) -> Result<()>,
) -> Result<String> {
    let directory = root.join(DIRECTORY);
    let mut earlier: BTreeMap<_, _> = snapshot
        .initial
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    for file in &snapshot.current {
        let old = earlier.remove(file.path.as_str());
        if old == Some(file) {
            continue;
        }
        let bytes = files::read_bytes(&snapshot.source.path().join(&file.path), PROJECT_LIMIT)?;
        if digest(&bytes) != file.hash {
            return Err("The source changed while reading its history.".into());
        }
        changed(
            &file.path,
            old.map(|f| verified_blob(&directory, f)).transpose()?,
            Some(bytes),
        )?;
    }
    for (path, file) in earlier {
        changed(path, Some(verified_blob(&directory, file)?), None)?;
    }
    reader_revision(document, &snapshot.current)
}

fn write_files(directory: &Path, revision: &Revision, destination: &Path) -> Result<()> {
    for file in &revision.files {
        let relative = relative(&file.path)?;
        let bytes = verified_blob(directory, file)?;
        let target = destination.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(target, bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Copies the source as arXiv sent it to `destination`; `false` when the project came from elsewhere.
pub(super) fn write_arxiv_original(root: &Path, destination: &Path) -> Result<bool> {
    let Some(revision) = arxiv_original(root)? else {
        return Ok(false);
    };
    write_files(&root.join(DIRECTORY), &revision, destination)?;
    Ok(true)
}

fn materialize(root: &Path, revision: &Revision) -> Result<()> {
    let directory = directory(root)?;
    let staged = source::Staging::new(&directory)?;
    write_files(&directory, revision, staged.path())?;
    files::validate_tree(root)?;
    let backup = source::Staging::new(&directory)?;
    let result: Result<()> = (|| {
        for path in source_entries(root)? {
            fs::rename(
                &path,
                backup
                    .path()
                    .join(path.file_name().ok_or("Invalid source filename")?),
            )
            .map_err(|e| e.to_string())?;
        }
        for path in source_entries(staged.path())? {
            fs::rename(
                &path,
                root.join(path.file_name().ok_or("Invalid source filename")?),
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        // Retained blobs also allow recovery on the next open if a filesystem
        // error prevents this immediate rollback.
        for path in source_entries(backup.path())? {
            let target = root.join(path.file_name().ok_or("Invalid source filename")?);
            if target.is_dir() {
                fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
            } else if target.exists() {
                fs::remove_file(&target).map_err(|e| e.to_string())?;
            }
            fs::rename(path, target).map_err(|e| e.to_string())?;
        }
        return Err(error);
    }
    Ok(())
}

pub(super) fn restore_pending(root: &Path) -> Result<bool> {
    root.join(DIRECTORY)
        .join("restore.json")
        .try_exists()
        .map_err(|error| error.to_string())
}

pub(super) fn recover(root: &Path) -> Result<()> {
    let directory = directory(root)?;
    let journal = directory.join("restore.json");
    if !journal.try_exists().map_err(|e| e.to_string())? {
        return clean_staging(&directory);
    }
    regular_file(&journal)?;
    let id: String = serde_json::from_slice(&files::read_bytes(&journal, 1024)?)
        .map_err(|_| "The interrupted restore record is damaged. The source versions were kept.")?;
    let index = load(root)?;
    let current = index
        .versions
        .iter()
        .find(|version| version.id == id)
        .ok_or(
            "The recovery version is missing. Export the saved source history before continuing.",
        )?;
    materialize(root, current)?;
    fs::remove_file(journal).map_err(|e| e.to_string())?;
    clean_staging(&directory)
}

fn clean_staging(directory: &Path) -> Result<()> {
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if name
            .to_str()
            .and_then(|name| name.strip_prefix(".import-"))
            .is_some_and(valid_hash)
        {
            if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                return Err("The source history staging folder is damaged.".into());
            }
            fs::remove_dir_all(entry.path()).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Only successful annotation commits attest ownership of this generated file.
pub(super) fn reader_annotation_support_hashes(root: &Path) -> Result<Vec<String>> {
    Ok(load(root)?
        .versions
        .into_iter()
        .filter(|version| version.reason == "Reader annotations")
        .filter_map(|version| {
            version
                .files
                .into_iter()
                .find(|file| file.path == reader_annotations::SUPPORT)
                .map(|file| file.hash)
        })
        .collect())
}

pub(super) fn restore(root: &Path, version_id: &str) -> Result<()> {
    if !valid_hash(version_id) {
        return Err("Choose a version from this paper's history.".into());
    }
    recover(root)?;
    let mut selected = load(root)?
        .versions
        .into_iter()
        .find(|version| version.id == version_id)
        .ok_or("This version is no longer available. Reload the history list.")?;
    capture_retaining(root, "Before restore", Some(version_id))?;
    let mut index = load(root)?;
    let current = index
        .versions
        .last()
        .ok_or("There is no current source version.")?
        .clone();
    // Reconstruction input and original figures stay the imported evidence.
    if let Some(initial) = index.versions.first() {
        for original in &initial.files {
            if reconstruction::require_editable(root, &original.path).is_err() {
                selected.files.retain(|file| file.path != original.path);
                selected.files.push(original.clone());
            }
        }
        selected
            .files
            .sort_by(|left, right| left.path.cmp(&right.path));
    }
    if current.files == selected.files {
        return Ok(());
    }
    let directory = directory(root)?;
    let journal = directory.join("restore.json");
    atomic_write(
        &journal,
        &serde_json::to_vec(&current.id).map_err(|e| e.to_string())?,
    )?;
    let result = materialize(root, &selected);
    if let Err(error) = result {
        recover(root).map_err(|recovery| {
            format!("Restore failed: {error}. Recovery is pending: {recovery}")
        })?;
        return Err(error);
    }
    let saved = revision(selected.files, "Restored version", false)?;
    index.versions.push(saved);
    // The last two revisions are the recovery source and restored source.
    // Both fit with the original under the byte limit.
    if let Err(error) = save(root, index) {
        recover(root)?;
        return Err(error);
    }
    fs::remove_file(journal).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> source::Staging {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(staged.path().join("main.tex"), "original source").unwrap();
        fs::create_dir(staged.path().join("figures")).unwrap();
        fs::write(
            staged.path().join("figures/plot.png"),
            [137, 80, 78, 71, 0, 255],
        )
        .unwrap();
        staged
    }

    #[test]
    fn recovery_revision_identifies_the_compared_files_even_if_the_source_moves() {
        let staged = fixture();
        let root = staged.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        fs::write(root.join("results.tex"), "Old result.").unwrap();
        capture(root, ARXIV_ORIGINAL).unwrap();
        fs::write(root.join("main.tex"), "New paragraph.").unwrap();
        let compared = reader::source_revision(root, "main.tex").unwrap();
        let snapshot = arxiv_snapshot(root).unwrap().unwrap();
        let revision = arxiv_changes(root, &snapshot, "main.tex", |path, _, new| {
            assert_eq!(path, "main.tex");
            assert_eq!(new.unwrap(), b"New paragraph.");
            fs::write(root.join("results.tex"), "Corrected result.").unwrap();
            Ok(())
        })
        .unwrap();
        assert_eq!(revision, compared);
        assert_eq!(
            fs::read(snapshot.source.path().join("results.tex")).unwrap(),
            b"Old result."
        );
        assert_ne!(revision, reader::source_revision(root, "main.tex").unwrap());
    }

    #[test]
    fn original_reader_revision_matches_import_with_hidden_and_nested_files() {
        let staged = fixture();
        let root = staged.path();
        fs::create_dir(root.join(".research")).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        fs::create_dir_all(root.join("figures/sub")).unwrap();
        fs::create_dir(root.join("figures/.cache")).unwrap();
        fs::write(root.join("figures/.cache/file"), "hidden").unwrap();
        fs::write(root.join(".config"), "hidden").unwrap();
        fs::write(root.join("figures/sub/plot.tex"), "Nested.").unwrap();
        fs::write(root.join("figures.tex"), "Sibling.").unwrap();
        capture(root, ARXIV_ORIGINAL).unwrap();
        let imported = reader::source_revision(root, "main.tex").unwrap();
        // The Reader revision saved by the original sorted directory walk.
        assert_eq!(
            imported,
            "88ffdbfc963bcf8b0515592c7e721c2251e46d3610266f04648955877f435fbc"
        );
        assert_eq!(
            original_reader_revision(root, "main.tex").unwrap(),
            Some(imported.clone())
        );
        fs::write(root.join("figures/sub/plot.tex"), "Changed.").unwrap();
        assert_ne!(reader::source_revision(root, "main.tex").unwrap(), imported);
        assert_eq!(
            original_reader_revision(root, "main.tex").unwrap(),
            Some(imported)
        );
    }

    #[test]
    fn restores_source_and_binary_figures_and_keeps_current_for_recovery() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let original = list(root).unwrap().versions[0].id.clone();
        fs::write(root.join("main.tex"), "new draft").unwrap();
        fs::write(root.join("figures/plot.png"), [1, 2, 0, 3]).unwrap();
        fs::write(root.join("appendix.tex"), "later appendix").unwrap();
        restore(root, &original).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "original source"
        );
        assert_eq!(
            fs::read(root.join("figures/plot.png")).unwrap(),
            [137, 80, 78, 71, 0, 255]
        );
        assert!(!root.join("appendix.tex").exists());
        let recovery = list(root)
            .unwrap()
            .versions
            .into_iter()
            .find(|version| version.reason == "Before restore")
            .unwrap();
        restore(root, &recovery.id).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "new draft"
        );
        assert_eq!(
            fs::read(root.join("figures/plot.png")).unwrap(),
            [1, 2, 0, 3]
        );
        assert_eq!(
            fs::read_to_string(root.join("appendix.tex")).unwrap(),
            "later appendix"
        );
    }

    #[test]
    fn autosaves_group_without_replacing_original_or_explicit_checkpoint() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let original = list(root).unwrap().versions[0].id.clone();
        before_write(root, "main.tex", b"original source").unwrap();
        fs::write(root.join("main.tex"), "draft one").unwrap();
        record_write(root, "main.tex", b"draft one", "Edit source", 1_000).unwrap();
        let first = list(root).unwrap().versions[0].id.clone();
        fs::write(root.join("main.tex"), "draft two").unwrap();
        record_write(root, "main.tex", b"draft two", "Edit source", 2_000).unwrap();
        let history = list(root).unwrap();
        assert_eq!(history.versions.len(), 2);
        assert_ne!(history.versions[0].id, first);
        assert_eq!(history.versions[1].id, original);
        capture(root, "Agent edit").unwrap();
        let agent = list(root).unwrap().versions[0].id.clone();
        fs::write(root.join("main.tex"), "draft three").unwrap();
        record_write(root, "main.tex", b"draft three", "Edit source", 3_000).unwrap();
        let history = list(root).unwrap();
        assert_eq!(history.versions.len(), 3);
        assert_eq!(history.versions[1].id, agent);
        assert_eq!(history.versions[1].reason, "Agent edit");
        fs::write(root.join("main.tex"), "later draft").unwrap();
        record_write(root, "main.tex", b"later draft", "Edit source", 34_000).unwrap();
        assert_eq!(list(root).unwrap().versions.len(), 4);
    }

    #[test]
    fn agent_edit_keeps_the_user_draft_that_preceded_it() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        fs::write(root.join("main.tex"), "user draft").unwrap();
        record_write(root, "main.tex", b"user draft", "Edit source", 1_000).unwrap();
        capture(root, "Before agent edit").unwrap();
        let user = list(root).unwrap().versions[0].id.clone();
        fs::write(root.join("main.tex"), "agent translation").unwrap();
        record_write(root, "main.tex", b"agent translation", "Edit source", 2_000).unwrap();
        capture(root, "Agent edit").unwrap();
        assert_eq!(list(root).unwrap().versions.len(), 3);
        restore(root, &user).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "user draft"
        );
    }

    #[test]
    fn initial_survives_retention_and_unchanged_assets_are_stored_once() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let original = list(root).unwrap().versions[0].id.clone();
        for number in 0..50 {
            fs::write(root.join("main.tex"), format!("draft {number}")).unwrap();
            capture(root, "Agent edit").unwrap();
        }
        let history = list(root).unwrap();
        assert_eq!(history.versions.len(), 41);
        assert!(history
            .versions
            .iter()
            .any(|version| version.id == original && version.initial));
        assert_eq!(
            fs::read_dir(root.join(DIRECTORY).join("blobs"))
                .unwrap()
                .count(),
            42
        );
        restore(root, &original).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "original source"
        );
    }

    #[test]
    fn oldest_recent_version_survives_capture_of_current_unsaved_source() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        for number in 0..40 {
            fs::write(root.join("main.tex"), format!("draft {number}")).unwrap();
            capture(root, "Agent edit").unwrap();
        }
        let selected = load(root).unwrap().versions[1].id.clone();
        fs::write(root.join("main.tex"), "current external edit").unwrap();
        restore(root, &selected).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "draft 0"
        );
        let recovery = list(root)
            .unwrap()
            .versions
            .into_iter()
            .find(|version| version.reason == "Before restore")
            .unwrap();
        restore(root, &recovery.id).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "current external edit"
        );
    }

    #[test]
    fn corrupt_target_never_replaces_current_source() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let original = load(root).unwrap().versions[0].clone();
        fs::write(root.join("main.tex"), "keep this draft").unwrap();
        capture(root, "Agent edit").unwrap();
        let source = original
            .files
            .iter()
            .find(|file| file.path == "main.tex")
            .unwrap();
        fs::write(
            root.join(DIRECTORY).join("blobs").join(&source.hash),
            "damaged",
        )
        .unwrap();
        assert!(restore(root, &original.id).is_err());
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "keep this draft"
        );
    }

    #[test]
    fn interrupted_restore_recovers_before_next_open_and_keeps_private_data() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let current = load(root).unwrap().versions[0].id.clone();
        fs::write(root.join(".research/account-state"), "private metadata").unwrap();
        let abandoned = root
            .join(DIRECTORY)
            .join(format!(".import-{}", digest(b"abandoned restore")));
        fs::create_dir(&abandoned).unwrap();
        fs::write(abandoned.join("old-source.tex"), "interrupted copy").unwrap();
        fs::write(
            root.join(DIRECTORY).join("restore.json"),
            serde_json::to_vec(&current).unwrap(),
        )
        .unwrap();
        fs::remove_file(root.join("main.tex")).unwrap();
        list(root).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "original source"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/account-state")).unwrap(),
            "private metadata"
        );
        assert!(!root.join(DIRECTORY).join("restore.json").exists());
        assert!(!abandoned.exists());
    }

    #[test]
    fn reconstruction_provenance_and_original_figures_survive_restore() {
        let staged = fixture();
        let root = staged.path();
        fs::create_dir_all(root.join(".research/papertok-reconstruction")).unwrap();
        fs::write(root.join("source-material.md"), "original full paper").unwrap();
        capture(root, "Reconstruction source").unwrap();
        fs::write(root.join("main.tex"), "reconstructed source").unwrap();
        fs::write(root.join("figures/plot.png"), "changed remote image").unwrap();
        capture(root, "Overleaf sync").unwrap();
        let changed = list(root).unwrap().versions[0].id.clone();
        fs::write(root.join("main.tex"), "later source").unwrap();
        restore(root, &changed).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "reconstructed source"
        );
        assert_eq!(
            fs::read_to_string(root.join("source-material.md")).unwrap(),
            "original full paper"
        );
        assert_eq!(
            fs::read(root.join("figures/plot.png")).unwrap(),
            [137, 80, 78, 71, 0, 255]
        );
    }

    #[test]
    fn unsafe_history_paths_and_symlinked_blobs_are_rejected() {
        let staged = fixture();
        let root = staged.path();
        capture(root, "Imported source").unwrap();
        let mut index = load(root).unwrap();
        let original = index.versions[0].id.clone();
        let hash = index.versions[0].files[0].hash.clone();
        let stored = root.join(DIRECTORY).join("blobs").join(hash);
        fs::remove_file(&stored).unwrap();
        platform::symlink(root.join("main.tex"), &stored).unwrap();
        assert!(restore(root, &original).is_err());
        fs::remove_file(stored).unwrap();
        index.versions[0].files[0].path = "../outside.tex".into();
        fs::write(
            root.join(DIRECTORY).join("index.json"),
            serde_json::to_vec(&index).unwrap(),
        )
        .unwrap();
        assert!(list(root).is_err());
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "original source"
        );
    }
}
