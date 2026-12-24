use super::*;
use std::io::{Cursor, Read};

pub(super) struct Staging(PathBuf);
impl Staging {
    pub(super) fn new(parent: &Path) -> Result<Self> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let path = parent.join(format!(".import-{}", digest(&random)));
        fs::create_dir(&path).map_err(|e| e.to_string())?;
        files::private_dir(&path)?;
        Ok(Self(path))
    }
    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
/// Removes staging folders that a crash left directly inside `account`: real directories
/// named `.import-` and 64 lowercase hexadecimal characters, last modified more than
/// `older_than` ago. Returns how many it removed; an entry it cannot inspect or remove stays.
pub(super) fn sweep_staging(account: &Path, older_than: Duration) -> Result<usize> {
    let Some(cutoff) = std::time::SystemTime::now().checked_sub(older_than) else {
        return Ok(0);
    };
    let mut removed = 0;
    for entry in fs::read_dir(account).map_err(|e| e.to_string())? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let Some(hex) = name.to_str().and_then(|name| name.strip_prefix(".import-")) else {
            continue;
        };
        if hex.len() != 64 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            continue;
        }
        let path = entry.path();
        // symlink_metadata does not follow a link, so a link to a folder is not a directory here.
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_dir()
            && metadata.modified().is_ok_and(|modified| modified < cutoff)
            && fs::remove_dir_all(&path).is_ok()
        {
            removed += 1;
        }
    }
    Ok(removed)
}
pub(super) fn valid_arxiv_id(id: &str) -> bool {
    if id.len() > 64 {
        return false;
    }
    let (base, version) = id
        .rsplit_once('v')
        .map_or((id, None), |(base, v)| (base, Some(v)));
    if version
        .is_some_and(|v| v.is_empty() || v.len() > 4 || !v.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if let Some((category, number)) = base.split_once('/') {
        return !category.is_empty()
            && category
                .bytes()
                .all(|b| b.is_ascii_alphabetic() || b == b'-' || b == b'.')
            && number.len() == 7
            && number.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some((date, number)) = base.split_once('.') {
        return date.len() == 4
            && (4..=5).contains(&number.len())
            && date
                .bytes()
                .chain(number.bytes())
                .all(|b| b.is_ascii_digit());
    }
    false
}
pub(super) fn download(id: &str, destination: &Path) -> Result<bool> {
    if !valid_arxiv_id(id) {
        return Err("The arXiv source identifier is invalid.".into());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("PaperTok/0.1 (LaTeX source editor)")
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(format!("https://arxiv.org/src/{id}"))
        .send()
        .map_err(|_| "arXiv could not be reached. Try again later.")?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(false);
    }
    if !response.status().is_success() {
        return Err(format!(
            "arXiv refused the source request ({}). Try again later or import a source ZIP.",
            response.status().as_u16()
        ));
    }
    if response.content_length().is_some_and(|n| n > PROJECT_LIMIT) {
        return Err("The arXiv source exceeds 128 MB.".into());
    }
    let mut bytes = Vec::new();
    response
        .take(PROJECT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    unpack_source(&bytes, destination)
}
fn unpack_source(bytes: &[u8], destination: &Path) -> Result<bool> {
    if bytes.len() as u64 > PROJECT_LIMIT {
        return Err("The source exceeds 128 MB.".into());
    }
    if bytes.starts_with(b"%PDF") {
        return Ok(false);
    }
    let bytes = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(bytes)
            .take(PROJECT_LIMIT + 1)
            .read_to_end(&mut decoded)
            .map_err(|_| "The source archive is damaged.")?;
        if decoded.len() as u64 > PROJECT_LIMIT {
            return Err("The expanded source exceeds 128 MB.".into());
        }
        decoded
    } else {
        bytes.to_vec()
    };
    if bytes.starts_with(b"%PDF") {
        return Ok(false);
    }
    let mut archive = tar::Archive::new(Cursor::new(&bytes));
    let tar_entries = archive.entries().map_err(|e| e.to_string())?;
    let mut count = 0;
    let mut total = 0u64;
    for result in tar_entries {
        let mut entry = match result {
            Ok(entry) => entry,
            Err(_) if count == 0 => break,
            Err(_) => return Err("The source archive is damaged.".into()),
        };
        let path = entry
            .path()
            .map_err(|_| "The source archive has an invalid filename.")?
            .components()
            .filter(|part| !matches!(part, std::path::Component::CurDir))
            .collect::<PathBuf>();
        if path
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err("The source archive contains an unsafe path.".into());
        }
        if path
            .components()
            .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
        {
            return Err("The source archive contains hidden configuration files.".into());
        }
        if entry.header().entry_type().is_dir() {
            fs::create_dir_all(destination.join(path)).map_err(|e| e.to_string())?;
            continue;
        }
        if !entry.header().entry_type().is_file() {
            return Err("Source archives cannot contain symbolic links or special files.".into());
        }
        count += 1;
        total = total.saturating_add(entry.size());
        if count > FILE_LIMIT || total > PROJECT_LIMIT {
            return Err("The source archive exceeds 5,000 files or 128 MB.".into());
        }
        let target = destination.join(path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    }
    if count > 0 {
        return Ok(true);
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| "The source is neither a LaTeX file nor a supported archive.")?;
    if !text.contains("\\documentclass") && !text.contains("\\documentstyle") {
        return Ok(false);
    }
    fs::write(destination.join("main.tex"), bytes).map_err(|e| e.to_string())?;
    Ok(true)
}
pub(super) fn copy_folder(from: &Path, to: &Path) -> Result<()> {
    files::validate_tree(from)?;
    for entry in walkdir::WalkDir::new(from)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.'))
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let relative = entry.path().strip_prefix(from).map_err(|e| e.to_string())?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        let destination = to.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir(&destination).map_err(|e| e.to_string())?;
        } else {
            fs::copy(entry.path(), &destination).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn validate_zip(path: &Path) -> Result<()> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > PROJECT_LIMIT {
        return Err("The source ZIP exceeds 128 MB.".into());
    }
    let mut zip =
        zip::ZipArchive::new(file).map_err(|_| "The selected file is not a valid ZIP archive.")?;
    if zip.len() > FILE_LIMIT {
        return Err("The source ZIP exceeds 5,000 entries.".into());
    }
    let mut total = 0u64;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_symlink()
            || entry.enclosed_name().is_none()
            || entry.enclosed_name().is_some_and(|path| {
                path.components().any(|part| {
                    part.as_os_str().to_str().is_some_and(|part| {
                        let folded = part.to_uppercase();
                        [".research", ".git", ".omp"]
                            .iter()
                            .any(|private| folded.eq_ignore_ascii_case(private))
                    })
                })
            })
        {
            return Err("The source ZIP contains unsafe paths or symbolic links.".into());
        }
        total = total.saturating_add(entry.size());
        if total > PROJECT_LIMIT {
            return Err("The expanded ZIP exceeds 128 MB.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_canonical_arxiv_ids_without_arbitrary_urls() {
        for id in [
            "2301.00001",
            "2312.00752v2",
            "hep-th/9901001",
            "math.GT/0309136v1",
        ] {
            assert!(valid_arxiv_id(id), "{id}");
        }
        for id in [
            "https://arxiv.org/abs/2301.00001",
            "../../etc/passwd",
            "2301.00001?x=1",
            "2301.00001v",
            "hep-th/../x",
        ] {
            assert!(!valid_arxiv_id(id), "{id}");
        }
    }
    #[test]
    fn refuses_pdf_as_original_source() {
        let path = std::env::temp_dir();
        assert!(!unpack_source(b"%PDF-1.7", &path).unwrap());
    }
    #[test]
    fn preserves_figure_bytes_from_source_pack() {
        let staged = Staging::new(&std::env::temp_dir()).unwrap();
        let mut archive = tar::Builder::new(Vec::new());
        for (path, bytes) in [
            ("main.tex", b"\\documentclass{article}".as_slice()),
            ("figures/plot.png", b"\x89PNG\r\n\x1a\n".as_slice()),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            archive.append_data(&mut header, path, bytes).unwrap();
        }
        let bytes = archive.into_inner().unwrap();
        assert!(unpack_source(&bytes, staged.path()).unwrap());
        assert_eq!(
            fs::read(staged.path().join("figures/plot.png")).unwrap(),
            b"\x89PNG\r\n\x1a\n"
        );
    }

    #[test]
    fn sweep_removes_only_old_staging_folders() {
        use std::time::SystemTime;
        let age = |path: &Path| {
            fs::File::open(path)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(2 * 60 * 60))
                .unwrap();
        };
        let account = Staging::new(&std::env::temp_dir()).unwrap();
        let outside = Staging::new(&std::env::temp_dir()).unwrap();
        let name = |seed: &[u8]| format!(".import-{}", digest(seed));
        let old = account.path().join(name(b"old"));
        fs::create_dir(&old).unwrap();
        fs::write(old.join("main.tex"), "left by a crash").unwrap();
        age(&old);
        let recent = account.path().join(name(b"recent"));
        fs::create_dir(&recent).unwrap();
        let project = account.path().join(digest(b"paper"));
        fs::create_dir(&project).unwrap();
        let nested = project.join(name(b"nested"));
        fs::create_dir(&nested).unwrap();
        age(&nested);
        age(&project);
        let file = account.path().join(name(b"file"));
        fs::write(&file, "not a folder").unwrap();
        age(&file);
        let target = outside.path().join("kept");
        fs::create_dir(&target).unwrap();
        age(&target);
        let link = account.path().join(name(b"link"));
        platform::symlink(&target, &link).unwrap();
        let short = account.path().join(&name(b"short")[..71]);
        fs::create_dir(&short).unwrap();
        age(&short);
        let upper = account.path().join(
            name(b"upper")
                .to_uppercase()
                .replace(".IMPORT-", ".import-"),
        );
        fs::create_dir(&upper).unwrap();
        age(&upper);

        assert_eq!(
            sweep_staging(account.path(), Duration::from_secs(60 * 60)).unwrap(),
            1
        );
        assert!(!old.exists());
        for kept in [&recent, &project, &nested, &short, &upper, &target] {
            assert!(kept.is_dir(), "{}", kept.display());
        }
        assert!(file.is_file());
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn zip_import_rejects_private_metadata_with_case_aliases() {
        use std::io::Write;
        let staged = Staging::new(&std::env::temp_dir()).unwrap();
        let path = staged.path().join("project.zip");
        for folder in [
            ".research",
            ".reſearch",
            ".RESEARCH",
            ".Research",
            ".git",
            ".GIT",
            ".omp",
            ".OMP",
        ] {
            for separator in ["/", "\\"] {
                let mut archive = zip::ZipWriter::new(fs::File::create(&path).unwrap());
                archive
                    .start_file(
                        format!("{folder}{separator}state.json"),
                        zip::write::SimpleFileOptions::default(),
                    )
                    .unwrap();
                archive.write_all(b"forged private state").unwrap();
                archive.finish().unwrap();
                assert!(
                    validate_zip(&path).is_err(),
                    "{folder}{separator}state.json"
                );
            }
        }
        let mut archive = zip::ZipWriter::new(fs::File::create(&path).unwrap());
        archive
            .start_file("main.tex", zip::write::SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"\\documentclass{article}").unwrap();
        archive
            .start_file("figures/plot.png", zip::write::SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"original figure bytes").unwrap();
        archive.finish().unwrap();
        validate_zip(&path).unwrap();
    }
}
