//! My version in the paper's own LaTeX: the author's source with the passages the reader
//! changed, built with the class and macros the paper was written with. The caller decides
//! what each passage becomes. A version that does not build keeps no trace here, so it can
//! still be typeset from the Reader's text.
use super::*;

/// Beside the versions it is copied for; its name is no build's, so pruning them leaves it.
const ORIGINAL: &str = "original";
const PAPER: &str = ".research/papertok-original";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Template {
    root_file: String,
    files: Vec<TemplateFile>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct TemplateFile {
    path: String,
    content: String,
}

fn directory(root: &Path) -> PathBuf {
    reader::directory(root).join(ORIGINAL)
}

/// arXiv still holds sources from before UTF-8. A byte that is not UTF-8 reads as the
/// Latin-1 letter it most often is, and is written back as that same byte.
fn decode(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.into(),
        Err(_) => bytes.iter().map(|&byte| char::from(byte)).collect(),
    }
}

fn encode(original: &[u8], text: &str) -> Result<Vec<u8>> {
    if std::str::from_utf8(original).is_ok() {
        return Ok(text.as_bytes().to_vec());
    }
    text.chars()
        .map(|letter| {
            u8::try_from(u32::from(letter))
                .map_err(|_| "The paper's source cannot hold one of these characters.".to_string())
        })
        .collect()
}

fn is_tex(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            ["tex", "ltx", "bbl"]
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        })
}

fn read(dir: &Path) -> Result<Option<Template>> {
    files::validate_tree(dir)?;
    let Some(root_file) = selected_root(&project::read_manifest(dir)?) else {
        return Ok(None);
    };
    let mut files = Vec::new();
    let mut total = 0;
    for entry in walkdir::WalkDir::new(dir)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
        })
    {
        let entry = entry.map_err(|error| error.to_string())?;
        let relative = entry
            .path()
            .strip_prefix(dir)
            .map_err(|error| error.to_string())?;
        let Some(path) =
            platform::slashed(relative).filter(|path| entry.file_type().is_file() && is_tex(path))
        else {
            continue;
        };
        let bytes = files::read_bytes(entry.path(), TEXT_LIMIT as u64)?;
        total += bytes.len();
        if total > TEXT_LIMIT {
            return Ok(None);
        }
        files.push(TemplateFile {
            path: path.into(),
            content: decode(&bytes),
        });
    }
    if !files.iter().any(|file| file.path == root_file) {
        return Ok(None);
    }
    Ok(Some(Template { root_file, files }))
}

fn saved_for(dir: &Path, arxiv_id: &str) -> Result<bool> {
    let paper = dir.join(PAPER);
    Ok(paper.try_exists().map_err(|error| error.to_string())?
        && files::read_bytes(&paper, 64)? == arxiv_id.as_bytes())
}

/// The LaTeX the paper was published with, `None` when arXiv has none or it names no main file.
/// The copy is kept with the versions, so only the first one of a paper downloads it.
pub(super) fn original(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    arxiv_id: &str,
) -> Result<Option<Template>> {
    original_from(
        lease,
        &root_path(app, &lease.uid, paper_key)?,
        arxiv_id,
        |staged| source::download(arxiv_id, staged),
    )
}

fn original_from(
    lease: &Session,
    root: &Path,
    arxiv_id: &str,
    download: impl FnOnce(&Path) -> Result<bool>,
) -> Result<Option<Template>> {
    if !source::valid_arxiv_id(arxiv_id) {
        return Err("The arXiv source identifier is invalid.".into());
    }
    let dir = directory(root);
    let staged = {
        let _guard = lease.lock()?;
        if saved_for(&dir, arxiv_id)? {
            return read(&dir);
        }
        let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
        // The Editor's project can have changed since; its first version is what arXiv sent.
        if history::write_arxiv_original(root, staged.path())? {
            return install(lease, root, staged, arxiv_id);
        }
        staged
    };
    if !download(staged.path())? {
        return Ok(None);
    }
    let _guard = lease.lock()?;
    install(lease, root, staged, arxiv_id)
}

fn install(
    lease: &Session,
    root: &Path,
    staged: source::Staging,
    arxiv_id: &str,
) -> Result<Option<Template>> {
    files::validate_tree(staged.path())?;
    project::open(staged.path())?;
    fs::write(staged.path().join(PAPER), arxiv_id).map_err(|error| error.to_string())?;
    let template = read(staged.path())?;
    lease.commit(|| {
        let dir = directory(root);
        // The versions this copy is for were removed while it arrived.
        if !reader::directory(root).is_dir() {
            return Ok(());
        }
        if dir.try_exists().map_err(|error| error.to_string())? {
            reader_publication::exchange(staged.path(), &dir)
        } else {
            fs::rename(staged.path(), &dir).map_err(|error| error.to_string())
        }
    })?;
    Ok(template)
}

/// The paper's source under the name every version is built by, with `changed` written over it.
fn compose(dir: &Path, staged: &Path, changed: Vec<TemplateFile>) -> Result<()> {
    let root_file = selected_root(&project::read_manifest(dir)?)
        .ok_or("The paper's source has no main file.")?;
    let root_path = Path::new(&root_file);
    // TeX reads every path from the main file's folder, which becomes the version's own.
    let folder = root_path.parent().unwrap_or(Path::new(""));
    source::copy_folder(&dir.join(folder), staged)?;
    for file in changed {
        let original = files::read_bytes(&files::safe_file(dir, &file.path)?, TEXT_LIMIT as u64)?;
        if !is_tex(&file.path) || file.content.len() > TEXT_LIMIT || file.content.contains('\0') {
            return Err("This version exceeds the 8 MB LaTeX file limit.".into());
        }
        let relative = Path::new(&file.path)
            .strip_prefix(folder)
            .ok()
            .and_then(Path::to_str)
            .ok_or("The paper's main file reads text outside its folder.")?;
        fs::write(
            files::safe_file(staged, relative)?,
            encode(&original, &file.content)?,
        )
        .map_err(|error| error.to_string())?;
    }
    let name = root_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("The main file's name is invalid.")?;
    if name != reader_source::MAIN {
        fs::rename(
            files::safe_file(staged, name)?,
            staged.join(reader_source::MAIN),
        )
        .map_err(|error| error.to_string())?;
        let bibliography = Path::new(name).with_extension("bbl");
        if staged.join(&bibliography).is_file() {
            fs::rename(
                staged.join(&bibliography),
                staged.join(reader_source::MAIN).with_extension("bbl"),
            )
            .map_err(|error| error.to_string())?;
        }
    }
    project::open(staged)?;
    project::choose_root_document(staged, reader_source::MAIN)?;
    Ok(())
}

/// Builds version `id` from the paper's source and `changed`. Only a build that succeeds
/// installs the project and its PDF; `None` when the version changed or already has either.
pub(super) fn build(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    changed: Vec<TemplateFile>,
) -> Result<Option<Build>> {
    let root = root_path(app, &lease.uid, paper_key)?;
    let built = build_with(lease, &root, id, changed, |staged| {
        let _compiler = COMPILES
            .lock()
            .map_err(|_| "Restart PaperTok before compiling again.")?;
        compile::build(staged, reader_source::MAIN, &|| lease.check().is_err())
    })?;
    if built.as_ref().is_some_and(|built| built.success) {
        reader_source::attached(app, lease, paper_key, id);
    }
    Ok(built)
}

fn wanted(root: &Path, id: &str) -> Result<bool> {
    Ok(reader::awaiting_pdf(root, id)?
        && !reader_source::path(root, id)
            .try_exists()
            .map_err(|error| error.to_string())?)
}

fn build_with(
    lease: &Session,
    root: &Path,
    id: &str,
    changed: Vec<TemplateFile>,
    compile: impl FnOnce(&Path) -> Result<Build>,
) -> Result<Option<Build>> {
    let account = root.parent().ok_or("Missing account folder")?;
    let (version, copy) = {
        let _guard = lease.lock()?;
        if !wanted(root, id)? {
            return Ok(None);
        }
        let version = source::Staging::new(account)?;
        compose(&directory(root), version.path(), changed)?;
        // The build leaves its own files beside the figures.
        let copy = reader_snapshot(root, version.path())?;
        (version, copy)
    };
    let mut result = compile(copy.path())?;
    if !result.success {
        return Ok(Some(result));
    }
    let pdf = result
        .pdf_base64
        .take()
        .ok_or("The compiler did not return a PDF.")?;
    let bytes = STANDARD.decode(pdf).map_err(|_| "Invalid PDF data.")?;
    let _guard = lease.lock()?;
    if !wanted(root, id)? {
        return Ok(None);
    }
    lease.commit(|| {
        reader_source::stamp(version.path())?;
        let target = reader_source::path(root, id);
        fs::rename(version.path(), &target).map_err(|error| error.to_string())?;
        reader::attach_pdf(root, id, &bytes).inspect_err(|_| {
            // Without its PDF the project would pass for one the reader had opened.
            let _ = fs::remove_dir_all(&target);
        })
    })?;
    result.build_id = Some(id.into());
    result.log.clear();
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor::session_tests::ACCOUNTS;

    const MAIN_TEX: &str = "\\documentclass{own}\n\\begin{document}\nPublished words.\n\\bibliography{refs}\n\\end{document}\n";

    fn signed_in(uid: &str, test: impl FnOnce(&Session, &Path)) {
        let _account = ACCOUNTS.lock().unwrap();
        set_account(Some(uid.into())).unwrap();
        let lease = session(uid).unwrap();
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = account.path().join("paper");
        files::private_dir(&root.join(".research")).unwrap();
        test(&lease, &root);
        set_account(None).unwrap();
    }

    fn version(root: &Path) -> String {
        let native = serde_json::json!({
            "body": [{"t":"p","children":[{"t":"text","text":"Translated."}]}]
        });
        let saved = reader::persist_native(root, &"1".repeat(64), native).unwrap();
        reader::select(root, Some(&saved.build_id)).unwrap();
        saved.build_id
    }

    fn published(dir: &Path) -> Result<bool> {
        fs::create_dir(dir.join("paper")).unwrap();
        fs::write(dir.join("paper/article.tex"), MAIN_TEX).unwrap();
        fs::write(dir.join("paper/article.bbl"), "references").unwrap();
        fs::write(dir.join("paper/own.cls"), "\\ProvidesClass{own}").unwrap();
        fs::write(dir.join("paper/old.tex"), b"Caf\xe9").unwrap();
        Ok(true)
    }

    fn outcome(success: bool) -> Build {
        Build {
            success,
            pdf_base64: success.then(|| STANDARD.encode(b"%PDF-1.6")),
            log: "own.cls:3: Undefined control sequence".into(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    #[test]
    fn a_version_keeps_the_papers_class_and_is_installed_only_when_it_builds() {
        signed_in("template-builds", |lease, root| {
            let id = version(root);
            let template = original_from(lease, root, "2612.00001", published)
                .unwrap()
                .unwrap();
            assert_eq!(template.root_file, "paper/article.tex");
            assert!(template
                .files
                .iter()
                .any(|file| file.path == "paper/old.tex" && file.content == "Café"));
            // A second version of the paper reads the copy.
            original_from(lease, root, "2612.00001", |_| panic!("downloaded again"))
                .unwrap()
                .unwrap();

            let changed = || {
                vec![
                    TemplateFile {
                        path: "paper/article.tex".into(),
                        content: MAIN_TEX.replace("Published words", "Palabras"),
                    },
                    TemplateFile {
                        path: "paper/old.tex".into(),
                        content: "Té".into(),
                    },
                ]
            };
            let failed = build_with(lease, root, &id, changed(), |_| Ok(outcome(false)))
                .unwrap()
                .unwrap();
            assert!(!failed.success && failed.log.contains("Undefined control sequence"));
            assert!(!reader_source::path(root, &id).exists());
            assert!(reader::awaiting_pdf(root, &id).unwrap());

            let built = build_with(lease, root, &id, changed(), |staged| {
                assert!(fs::read_to_string(staged.join(reader_source::MAIN))
                    .unwrap()
                    .contains("Palabras"));
                assert_eq!(
                    fs::read(staged.join("my-version.bbl")).unwrap(),
                    b"references"
                );
                assert_eq!(fs::read(staged.join("old.tex")).unwrap(), b"T\xe9");
                assert!(staged.join("own.cls").is_file());
                Ok(outcome(true))
            })
            .unwrap()
            .unwrap();
            assert_eq!(built.build_id.as_deref(), Some(id.as_str()));
            assert!(!reader::awaiting_pdf(root, &id).unwrap());
            let opened = reader_source::prepare(root, &id, None).unwrap().unwrap();
            assert_eq!(opened.root_file.as_deref(), Some(reader_source::MAIN));
            assert!(reader_source::clean(&reader_source::path(root, &id)).unwrap());
            // Neither its text nor its PDF is replaced once the version has them.
            assert!(
                build_with(lease, root, &id, changed(), |_| panic!("built again"))
                    .unwrap()
                    .is_none()
            );
        });
    }

    #[test]
    fn an_edited_project_still_gives_the_source_arxiv_sent() {
        signed_in("template-history", |lease, root| {
            version(root);
            fs::write(root.join("main.tex"), MAIN_TEX).unwrap();
            fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
            history::capture(root, history::ARXIV_ORIGINAL).unwrap();
            fs::write(
                root.join("main.tex"),
                "\\documentclass{article}\\begin{document}Mine\\end{document}",
            )
            .unwrap();
            let template = original_from(lease, root, "2612.00001", |_| panic!("downloaded"))
                .unwrap()
                .unwrap();
            assert_eq!(template.files[0].content, MAIN_TEX);
        });
    }

    #[test]
    fn a_paper_without_source_has_no_template_and_leaves_nothing() {
        signed_in("template-none", |lease, root| {
            version(root);
            assert!(original_from(lease, root, "2612.00001", |_| Ok(false))
                .unwrap()
                .is_none());
            assert!(!directory(root).exists());
            assert!(original_from(lease, root, "../main", |_| Ok(true)).is_err());
        });
    }

    #[test]
    fn a_letter_the_original_encoding_lacks_is_refused() {
        assert_eq!(encode(b"Caf\xe9", "ñ").unwrap(), b"\xf1");
        assert!(encode(b"Caf\xe9", "ω").is_err());
        assert_eq!(encode("Café".as_bytes(), "ω").unwrap(), "ω".as_bytes());
    }
}
