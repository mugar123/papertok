use super::*;
use std::{
    io::{Read, Write},
    path::Component,
};

pub(super) fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    if fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("The editor folder must not be a symbolic link.".into());
    }
    platform::make_private(path).map_err(|e| e.to_string())
}
fn relative(path: &str) -> Result<&Path> {
    let value = Path::new(path);
    if path.is_empty() || path.len() > 1024 || path.contains('\\') || path.contains('\0') || value.components().any(|part| !matches!(part, Component::Normal(name) if !name.to_string_lossy().starts_with('.'))) {
        return Err("Choose a file inside this source project.".into());
    }
    Ok(value)
}
pub(super) fn safe_file(root: &Path, path: &str) -> Result<PathBuf> {
    resolve_file(root, path).map_err(|error| error.to_string())
}

fn resolve_file(root: &Path, path: &str) -> std::io::Result<PathBuf> {
    let relative = relative(path).map_err(std::io::Error::other)?;
    if fs::symlink_metadata(root)?.file_type().is_symlink() {
        return Err(std::io::Error::other(
            "The source folder must not be a symbolic link.",
        ));
    }
    let mut resolved = root.to_path_buf();
    for component in relative.components() {
        resolved.push(component);
        if fs::symlink_metadata(&resolved)?.file_type().is_symlink() {
            return Err(std::io::Error::other(
                "Symbolic links cannot be edited or exported.",
            ));
        }
    }
    if !resolved.is_file() {
        return Err(std::io::Error::other("The selected source is not a file."));
    }
    Ok(resolved)
}
/// `path` as a file system that ignores case compares it: APFS also takes `ſ` for `s` and the
/// Kelvin sign for `k`. For comparing with a name in lowercase ASCII.
pub(super) fn folded(path: &str) -> String {
    path.to_uppercase().to_lowercase()
}
/// Keep the spelling the filesystem resolves. Of a file that does not exist, such as a removed
/// checkpoint file, only its folders can have one.
pub(super) fn identity(root: &Path, path: &str) -> Option<String> {
    let name = match resolve_file(root, path) {
        Ok(file) => file
            .canonicalize()
            .ok()?
            .strip_prefix(root.canonicalize().ok()?)
            .ok()?
            .to_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let path: PathBuf = relative(path).ok()?.components().collect();
            let spelled = root.canonicalize().ok().and_then(|root| {
                path.ancestors().skip(1).find_map(|folder| {
                    let found = root.join(folder).canonicalize().ok()?;
                    let rest = path.strip_prefix(folder).ok()?;
                    Some(found.strip_prefix(&root).ok()?.join(rest))
                })
            });
            spelled.unwrap_or(path)
        }
        Err(_) => return None,
    };
    platform::slashed(&name).map(Into::into)
}

pub(super) fn validate_tree(root: &Path) -> Result<()> {
    let mut count = 0;
    let mut total = 0u64;
    for entry in walkdir::WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().is_symlink()
            || (!entry.file_type().is_dir() && !entry.file_type().is_file())
        {
            return Err("Source projects cannot contain symbolic links or special files.".into());
        }
        if entry.file_type().is_file() {
            if entry
                .path()
                .strip_prefix(root)
                .map(|path| path.starts_with(".research"))
                .unwrap_or(false)
            {
                continue;
            }
            count += 1;
            total = total.saturating_add(entry.metadata().map_err(|e| e.to_string())?.len());
            if count > FILE_LIMIT || total > PROJECT_LIMIT {
                return Err("The source project exceeds 5,000 files or 128 MB.".into());
            }
        }
    }
    Ok(())
}
pub(super) const TOO_LARGE: &str = "This file is too large to open in the editor.";
pub(super) fn read_bytes(path: &Path, limit: u64) -> Result<Vec<u8>> {
    read_open(fs::File::open(path).map_err(|e| e.to_string())?, limit)
}
/// Reads what a program nobody reviewed left at `path` inside the canonical folder `root`, or
/// `None` when it left nothing. The sandbox lets such a program make links to any file, and
/// PaperTok, which can open them all, must never follow one.
pub(super) fn read_output(root: &Path, path: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    let file = match resolve_file(root, path).and_then(|file| platform::open_unlinked(&file)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("The selected source is not a file.".into());
    }
    read_open(file, limit).map(Some)
}
fn read_open(file: fs::File, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(TOO_LARGE.into());
    }
    Ok(bytes)
}
pub(super) fn file_if_present(root: &Path, path: &str) -> Result<Option<PathBuf>> {
    match resolve_file(root, path) {
        Ok(selected) => Ok(Some(selected)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}
pub(super) fn read_if_present(root: &Path, path: &str) -> Result<Option<EditorFile>> {
    file_if_present(root, path)?
        .map(|selected| read_selected(&selected, path))
        .transpose()
}
pub(super) fn read(root: &Path, path: &str) -> Result<EditorFile> {
    read_selected(&safe_file(root, path)?, path)
}
fn read_selected(selected: &Path, path: &str) -> Result<EditorFile> {
    let bytes = read_bytes(selected, TEXT_LIMIT as u64)?;
    let revision = digest(&bytes);
    let content = String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text.")?;
    if content.contains('\0') {
        return Err("This file is binary, not editable text.".into());
    }
    Ok(EditorFile {
        path: path.into(),
        content,
        revision,
    })
}

pub(super) fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = fs::File::create_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

pub(super) fn write(root: &Path, path: &str, content: &str, expected: &str) -> Result<EditorFile> {
    write_with_reason(root, path, content, expected, "Edit source")
}

pub(super) fn write_with_reason(
    root: &Path,
    path: &str,
    content: &str,
    expected: &str,
    reason: &str,
) -> Result<EditorFile> {
    reconstruction::require_editable(root, path)?;
    if content.len() > TEXT_LIMIT || content.contains('\0') {
        return Err("Source must be UTF-8 text smaller than 8 MB.".into());
    }
    let previous = read(root, path)?;
    if previous.revision != expected {
        return Err("This file changed since you opened it. Reload before saving; your draft has not been overwritten.".into());
    }
    history::before_write(root, path, previous.content.as_bytes())?;
    project::apply_editor_transaction(
        root,
        path.into(),
        content.into(),
        Some(previous.content.clone()),
        Some(previous.content.clone()),
    )?;
    let saved = read(root, path)?;
    if let Err(error) = history::after_write(root, path, saved.content.as_bytes(), reason) {
        project::apply_editor_transaction(root, path.into(), previous.content, Some(saved.content.clone()), Some(saved.content))
            .map_err(|rollback| format!("Source history could not be saved ({error}), and the file changed before it could be restored ({rollback}). Reload the file before editing again."))?;
        return Err(format!(
            "The source was restored because its version could not be saved: {error}"
        ));
    }
    Ok(saved)
}
fn annotation_path(root: &Path) -> Result<PathBuf> {
    if !root.is_dir() {
        return Err("Open a source project before adding notes.".into());
    }
    let directory = root.join(".research");
    private_dir(&directory)?;
    let path = directory.join("papertok-annotations.json");
    if let Ok(metadata) = fs::symlink_metadata(&path) {
        if metadata.file_type().is_symlink() {
            return Err("The notes file must not be a symbolic link.".into());
        }
    }
    Ok(path)
}
pub(super) fn read_annotations(root: &Path) -> Result<AnnotationDocument> {
    let path = annotation_path(root)?;
    let bytes = match read_bytes(&path, TEXT_LIMIT as u64) {
        Ok(bytes) => bytes,
        Err(_) if !path.exists() => b"[]".to_vec(),
        Err(error) => return Err(error),
    };
    let annotations = serde_json::from_slice(&bytes).map_err(|_| {
        "The editor notes file is damaged. Restore it from a backup before editing notes."
    })?;
    Ok(AnnotationDocument {
        annotations,
        revision: digest(&bytes),
    })
}
pub(super) fn write_annotations(
    root: &Path,
    annotations: Vec<EditorAnnotation>,
    expected: &str,
) -> Result<AnnotationDocument> {
    let current = read_annotations(root)?;
    if current.revision != expected {
        return Err("Notes changed since you opened them. Reload before saving.".into());
    }
    if annotations.len() > 1000 {
        return Err("A source project supports up to 1,000 notes.".into());
    }
    let mut ids = std::collections::BTreeSet::new();
    for note in &annotations {
        if note.id.is_empty()
            || note.id.len() > 128
            || !ids.insert(&note.id)
            || note.note.is_empty()
            || note.note.len() > 32000
            || note.quote.len() > 32000
            || note.created_at.len() > 64
        {
            return Err("A note is empty, duplicated or too long.".into());
        }
        safe_file(root, &note.path)?;
    }
    let bytes = serde_json::to_vec(&annotations).map_err(|e| e.to_string())?;
    if bytes.len() > TEXT_LIMIT {
        return Err("Notes exceed the 8 MB limit.".into());
    }
    let path = annotation_path(root)?;
    history::atomic_write(&path, &bytes)?;
    Ok(AnnotationDocument {
        annotations,
        revision: digest(&bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "papertok-editor-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&path).unwrap();
        fs::write(
            path.join("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nOriginal.\n\\end{document}\n",
        )
        .unwrap();
        project::open(&path).unwrap();
        path
    }
    #[test]
    fn writes_original_revision_and_rejects_stale_draft() {
        let root = fixture();
        let first = read(&root, "main.tex").unwrap();
        let changed = write(&root, "main.tex", "Updated.", &first.revision).unwrap();
        assert_eq!(changed.content, "Updated.");
        assert!(write(&root, "main.tex", "Stale.", &first.revision).is_err());
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Updated."
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_history_storage_restores_source_before_reporting_save_failure() {
        let root = fixture();
        history::capture(&root, "Imported source").unwrap();
        let before = read(&root, "main.tex").unwrap();
        let content = "Edited source whose history cannot be stored.";
        fs::create_dir(
            root.join(".research/papertok-history/blobs")
                .join(digest(content.as_bytes())),
        )
        .unwrap();
        let error = write(&root, "main.tex", content, &before.revision)
            .err()
            .unwrap();
        assert!(error.contains("source was restored"));
        let after = read(&root, "main.tex").unwrap();
        assert_eq!(after.content, before.content);
        assert_eq!(after.revision, before.revision);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn translation_only_skips_absent_files() {
        let root = fixture();
        assert!(read_if_present(&root, "external/package.tex")
            .unwrap()
            .is_none());
        fs::write(root.join("invalid.tex"), [0xff]).unwrap();
        assert!(read_if_present(&root, "invalid.tex").is_err());
        assert!(read_if_present(&root, "../absent.tex").is_err());
        platform::symlink("missing", root.join("link")).unwrap();
        assert!(read_if_present(&root, "link/file.tex").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn only_a_real_file_inside_the_folder_is_read_as_output() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = platform::canonicalize(folder.path()).unwrap();
        let secret = root.join("secret");
        fs::write(&secret, "Private").unwrap();
        let output = root.join("output");
        fs::create_dir(&output).unwrap();
        fs::write(output.join("main.pdf"), "Written").unwrap();
        platform::symlink(&secret, output.join("link.pdf")).unwrap();
        platform::symlink(root.join("absent"), output.join("dangling.pdf")).unwrap();
        platform::symlink(&root, output.join("folder")).unwrap();
        let pipe = std::process::Command::new("mkfifo")
            .arg(output.join("pipe"))
            .status();
        assert!(pipe.unwrap().success());
        let read = |path: &str| read_output(&output, path, 100);
        assert_eq!(read("main.pdf").unwrap().unwrap(), b"Written");
        assert_eq!(read("absent.pdf").unwrap(), None);
        for path in [
            "link.pdf",
            "dangling.pdf",
            "folder/secret",
            "folder",
            "pipe",
            "../secret",
        ] {
            assert!(read(path).is_err(), "{path}");
        }
        assert!(read_output(&output, "main.pdf", 6).is_err());
    }

    #[test]
    fn blocks_parent_absolute_private_and_link_paths() {
        let root = fixture();
        for path in [
            "../main.tex",
            "/etc/passwd",
            ".research/project.json",
            "foo/../../main.tex",
        ] {
            assert!(read(&root, path).is_err());
        }
        platform::symlink("/etc/passwd", root.join("linked.tex")).unwrap();
        assert!(read(&root, "linked.tex").is_err());
        assert!(validate_tree(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn notes_preserve_quotes_and_reject_stale_updates() {
        let root = fixture();
        let first = read_annotations(&root).unwrap();
        let interrupted = root.join(".research/papertok-annotations.tmp");
        fs::write(&interrupted, b"unfinished notes").unwrap();
        let note = EditorAnnotation {
            id: "n1".into(),
            path: "main.tex".into(),
            quote: "Original.".into(),
            note: "Check this.".into(),
            created_at: "2026-12-02T10:00:00Z".into(),
        };
        let saved = write_annotations(&root, vec![note], &first.revision).unwrap();
        assert_eq!(fs::read(interrupted).unwrap(), b"unfinished notes");
        assert_eq!(saved.annotations[0].note, "Check this.");
        assert!(write_annotations(&root, vec![], &first.revision).is_err());
        assert_eq!(
            read_annotations(&root).unwrap().annotations[0].quote,
            "Original."
        );
        fs::remove_dir_all(root).unwrap();
    }
}
