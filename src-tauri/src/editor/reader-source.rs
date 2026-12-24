//! Each editable My version has a local LaTeX project beside its saved text. Keeping it
//! below .research keeps imported papers and linked Overleaf projects out of the write path.
use super::*;

pub(crate) const MAIN: &str = "my-version.tex";
const STAMP: &str = ".research/papertok-version-source";
const CHANGED: &str = "My version changed. Reopen the paper to edit its current source.";
const DIRTY: &str =
    "This version has newer LaTeX edits. Build it in Editor and open the result in Reader first.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    tex: String,
    assets: Vec<AssetInput>,
}

#[derive(Deserialize)]
struct AssetInput {
    path: String,
    src: String,
}

pub(super) fn path(root: &Path, id: &str) -> PathBuf {
    reader::directory(root).join(format!("{id}.source"))
}

fn current(root: &Path, id: &str) -> Result<()> {
    files::validate_tree(root)?;
    if reader::current_source_id(root)?.as_deref() != Some(id) {
        return Err(CHANGED.into());
    }
    Ok(())
}

pub(super) fn folder(root: &Path, id: &str) -> Result<PathBuf> {
    current(root, id)?;
    let dir = path(root, id);
    if history::restore_pending(&dir)? {
        return Err("Reopen the Editor to recover the interrupted restore.".into());
    }
    files::safe_file(&dir, MAIN)?;
    Ok(dir)
}

pub(super) fn clean(dir: &Path) -> Result<bool> {
    // The restored bytes can match the publication while the journal still protects a newer draft.
    if history::restore_pending(dir)? {
        return Ok(false);
    }
    let baseline = files::read_bytes(&dir.join(STAMP), 64)?;
    Ok(baseline == reader::source_revision(dir, MAIN)?.as_bytes())
}

/// A native offer must never drop an unpublished source edit, even after a restart.
pub(super) fn ensure_clean(root: &Path) -> Result<()> {
    if let Some(id) = reader::current_source_id(root)? {
        let dir = path(root, &id);
        if dir.exists() && !clean(&dir)? {
            return Err(DIRTY.into());
        }
    }
    Ok(())
}

fn write_assets(dir: &Path, assets: Vec<AssetInput>) -> Result<()> {
    if assets.len() >= FILE_LIMIT {
        return Err("The Reader version contains too many figures.".into());
    }
    let mut total = 0;
    for (index, asset) in assets.into_iter().enumerate() {
        let (header, data) = asset
            .src
            .split_once(',')
            .ok_or("Missing Reader figure data.")?;
        let (ext, magic): (&str, &[u8]) = match header {
            "data:image/png;base64" => ("png", b"\x89PNG\r\n\x1a\n"),
            "data:image/jpeg;base64" => ("jpg", b"\xff\xd8\xff"),
            "data:application/pdf;base64" => ("pdf", b"%PDF-"),
            _ => return Err("Unsupported Reader figure.".into()),
        };
        let name = format!("figure-{}.{ext}", index + 1);
        if asset.path != name || data.len() > (16usize * 1024 * 1024).div_ceil(3) * 4 {
            return Err("Invalid Reader figure name or size.".into());
        }
        let bytes = STANDARD
            .decode(data)
            .map_err(|_| "Invalid Reader figure data.")?;
        total += bytes.len();
        if !bytes.starts_with(magic) || total > 32 * 1024 * 1024 {
            return Err("Invalid or oversized Reader figures.".into());
        }
        fs::write(dir.join(name), bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(super) fn stamp(staged: &Path) -> Result<String> {
    files::validate_tree(staged)?;
    files::private_dir(&staged.join(".research"))?;
    let revision = reader::source_revision(staged, MAIN)?;
    fs::write(staged.join(STAMP), &revision).map_err(|e| e.to_string())?;
    fs::write(staged.join(".research/papertok-source"), "version").map_err(|e| e.to_string())?;
    Ok(revision)
}

pub(super) fn prepare(
    root: &Path,
    id: &str,
    source: Option<Source>,
) -> Result<Option<EditorProject>> {
    current(root, id)?;
    let dir = path(root, id);
    if dir.try_exists().map_err(|error| error.to_string())? {
        history::recover(&dir)?;
        files::safe_file(&dir, MAIN)?;
    } else {
        let Some(source) = source else {
            return Ok(None);
        };
        if source.tex.is_empty() || source.tex.len() > TEXT_LIMIT || source.tex.contains('\0') {
            return Err("This version exceeds the 8 MB LaTeX file limit.".into());
        }
        let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
        fs::write(staged.path().join(MAIN), source.tex).map_err(|e| e.to_string())?;
        write_assets(staged.path(), source.assets)?;
        stamp(staged.path())?;
        fs::rename(staged.path(), &dir).map_err(|e| e.to_string())?;
    }
    snapshot(&dir, id).map(Some)
}

pub(crate) fn open(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    source: Option<Source>,
) -> Result<Option<EditorProject>> {
    let _guard = lease.lock()?;
    let root = root_path(app, &lease.uid, paper_key)?;
    lease.commit(|| prepare(&root, id, source))
}

pub(super) struct Edit<'a> {
    pub file: &'a str,
    pub content: &'a str,
    pub expected: &'a str,
    pub reason: &'a str,
}

pub(super) fn write(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    edit: Edit<'_>,
) -> Result<EditorFile> {
    let _guard = lease.lock()?;
    let dir = folder(&root_path(app, &lease.uid, paper_key)?, id)?;
    let saved = lease.commit(|| {
        files::write_with_reason(&dir, edit.file, edit.content, edit.expected, edit.reason)
    })?;
    library::record_activity(app, lease, paper_key);
    Ok(saved)
}

/// A restore can return to the compiled bytes with a newer version history.
pub(super) fn retain(root: &Path, id: &str, source: &Path, revision: &str) -> Result<()> {
    let target = path(root, id);
    let built = target.try_exists().map_err(|error| error.to_string())?;
    if built && history::latest_id(source)? == history::latest_id(&target)? {
        return Ok(());
    }
    let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
    reader_publication::copy_project(source, staged.path())?;
    if stamp(staged.path())? != revision {
        return Err("The source changed while saving this preview. Build it again.".into());
    }
    if built {
        reader_publication::exchange(staged.path(), &target)
    } else {
        fs::rename(staged.path(), target).map_err(|error| error.to_string())
    }
}

pub(crate) fn attached(app: &AppHandle, lease: &Session, paper_key: &str, id: &str) {
    let _ = app.emit(
        "editor-reader-pdf-attached",
        serde_json::json!({"uid": lease.uid, "paperKey": paper_key, "buildId": id}),
    );
}

pub(super) fn store_pdf(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    build_id: &str,
    encoded: &str,
) -> Result<bool> {
    if encoded.len() > (64usize * 1024 * 1024).div_ceil(3) * 4 {
        return Err("The PDF exceeds the 64 MB reader limit.".into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| "Invalid PDF data.")?;
    let _guard = lease.lock()?;
    let root = root_path(app, &lease.uid, paper_key)?;
    if !reader::awaiting_pdf(&root, build_id)? {
        return Ok(false);
    }
    let updated = lease.commit(|| reader::attach_pdf(&root, build_id, &bytes))?;
    if updated.is_some() {
        attached(app, lease, paper_key, build_id);
    }
    Ok(updated.is_some())
}

pub(crate) fn build(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    id: &str,
    background: bool,
) -> Result<Option<Build>> {
    lease.check()?;
    let _compiler = COMPILES
        .lock()
        .map_err(|_| "Restart PaperTok before compiling again.")?;
    let root = root_path(app, &lease.uid, paper_key)?;
    let (staged, version, revision, selection) = {
        let _guard = lease.lock()?;
        if background && !reader::awaiting_pdf(&root, id)? {
            return Ok(None);
        }
        let version = folder(&root, id)?;
        let same = clean(&version)?;
        if background {
            if !same {
                return Ok(None);
            }
        } else {
            lease.commit(|| history::capture(&version, "Build source"))?;
            if same {
                return reader::saved_source_build(&root, id);
            }
        }
        let staged = reader_snapshot(&root, &version)?;
        let revision = reader::source_revision(staged.path(), MAIN)?;
        let selection = reader::saved_selection(&root)?;
        (staged, version, revision, selection)
    };
    let stop = || lease.check().is_err();
    let mut result = compile::build(staged.path(), MAIN, &stop)?;
    if !result.success {
        return Ok(Some(result));
    }
    let Some(pdf) = result.pdf_base64.as_deref() else {
        return Err("The compiler did not return a PDF.".into());
    };
    if background {
        if !store_pdf(app, lease, paper_key, id, pdf)? {
            return Ok(None);
        }
        result.build_id = Some(id.into());
        result.pdf_base64 = None;
        result.log.clear();
        return Ok(Some(result));
    }
    // A changed source must produce both representations before it can replace readable text.
    let text =
        reader_document::convert_detailed(staged.path(), MAIN, &stop).map_err(|failure| {
            match failure.detail {
                Some(detail) => format!("{} {detail}", failure.message),
                None => failure.message,
            }
        })?;
    let _guard = lease.lock()?;
    lease.commit(|| {
        selection.check_build_target(&root)?;
        current(&root, id)?;
        if reader::source_revision(&version, MAIN)? != revision {
            return Err("The source changed during compilation. Build it again.".into());
        }
        let saved = reader::persist(
            &root,
            MAIN,
            &revision,
            "reader",
            None,
            &result,
            reader::Text::Version(text, version),
        )?;
        record_saved_build(&mut result, saved);
        Ok(())
    })?;
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edition(root: &Path) -> String {
        fs::write(root.join("main.tex"), "Unchanged original").unwrap();
        let native = serde_json::json!({
            "body": [{"t":"p","children":[{"t":"text","text":"Translated."}]}]
        });
        let saved = reader::persist_native(root, &"1".repeat(64), native).unwrap();
        reader::select(root, Some(&saved.build_id)).unwrap();
        saved.build_id
    }

    fn inputs() -> Source {
        Source {
            tex: r"\documentclass{article}\begin{document}Translated.\end{document}".into(),
            assets: vec![AssetInput {
                path: "figure-1.pdf".into(),
                src: format!(
                    "data:application/pdf;base64,{}",
                    STANDARD.encode(b"%PDF-1.6")
                ),
            }],
        }
    }

    fn built_pdf() -> Build {
        Build {
            success: true,
            pdf_base64: Some(STANDARD.encode(b"%PDF-1.6\nEdited.")),
            log: String::new(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    fn save_preview(root: &Path, dir: &Path, html: &str) -> Result<ReaderBuild> {
        let version = reader::Text::Version(
            reader_document::Document {
                html: html.into(),
                assets: vec![],
            },
            dir.into(),
        );
        reader::persist(
            root,
            MAIN,
            &reader::source_revision(dir, MAIN).unwrap(),
            "reader",
            None,
            &built_pdf(),
            version,
        )
    }

    fn preview(root: &Path, dir: &Path) -> String {
        save_preview(root, dir, "<html><body><p>Edited.</p></body></html>")
            .unwrap()
            .build_id
    }

    #[test]
    fn a_clean_project_shares_the_saved_pdf_even_when_printed_by_reader() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        assert!(clean(&dir).unwrap());
        assert!(reader::saved_source_build(root, &id).unwrap().is_none());
        let printed = b"%PDF-1.6\nReader formula";
        reader::attach_pdf(root, &id, printed).unwrap().unwrap();
        let build = reader::saved_source_build(root, &id).unwrap().unwrap();
        assert_eq!(build.build_id.as_deref(), Some(id.as_str()));
        assert_ne!(build.pdf_base64, built_pdf().pdf_base64);
        assert_eq!(build.pdf_base64, Some(STANDARD.encode(printed)));
    }

    #[test]
    fn reopening_a_generated_project_recovers_an_interrupted_history_restore() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let main = files::read(&dir, MAIN).unwrap();
        files::write(&dir, MAIN, "Draft before restore", &main.revision).unwrap();
        history::capture(&dir, "Before restore").unwrap();
        let previous = history::latest_id(&dir).unwrap().unwrap();
        let journal = dir.join(".research/papertok-history/restore.json");
        fs::write(&journal, serde_json::to_vec(&previous).unwrap()).unwrap();
        fs::write(dir.join(MAIN), inputs().tex).unwrap();
        assert_eq!(ensure_clean(root).unwrap_err(), DIRTY);
        assert!(folder(root, &id).is_err());
        assert!(journal.exists());
        fs::remove_file(dir.join(MAIN)).unwrap();

        let opened = prepare(root, &id, None).unwrap().unwrap();
        assert!(opened.files.iter().any(|entry| entry.path == MAIN));
        let recovered = folder(root, &id).unwrap();
        assert_eq!(
            files::read(&recovered, MAIN).unwrap().content,
            "Draft before restore"
        );
        assert!(!journal.exists());
        assert!(!clean(&recovered).unwrap());
    }

    #[test]
    fn a_generated_project_keeps_manual_and_agent_edits_across_a_build() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let user = files::write(&dir, MAIN, "My draft", &initial.revision).unwrap();
        let agent =
            files::write_with_reason(&dir, MAIN, "With agent edit", &user.revision, "Agent edit")
                .unwrap();
        let edited = files::write(&dir, MAIN, "Before build", &agent.revision).unwrap();
        history::capture(&dir, "Build source").unwrap();
        files::write(&dir, MAIN, "After build", &edited.revision).unwrap();
        let revisions = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        let rows = revisions["versions"].as_array().unwrap();
        assert_eq!(rows.len(), 5);
        for (row, expected) in [(1, "Before build"), (2, "With agent edit"), (3, "My draft")] {
            history::restore(&dir, rows[row]["id"].as_str().unwrap()).unwrap();
            assert_eq!(files::read(&dir, MAIN).unwrap().content, expected);
        }
    }

    #[test]
    fn a_reader_preview_without_body_blocks_keeps_the_current_text_and_latex() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let abstract_only = reader_document::Document {
            html: r#"<html><body><div class="abstract"><p>Summary only.</p></div></body></html>"#
                .into(),
            assets: vec![],
        };
        let compiled = reader::persist(
            root,
            "main.tex",
            &reader::source_revision(root, "main.tex").unwrap(),
            "import",
            None,
            &built_pdf(),
            reader::Text::Converted(Ok(abstract_only)),
        )
        .unwrap();
        assert!(reader::pdf(root, Some(&compiled.build_id))
            .unwrap()
            .is_some());
        assert!(reader::select(root, Some(&compiled.build_id)).is_err());
        assert_eq!(reader::selected(root).unwrap().unwrap().build_id, id);
        assert_eq!(files::read(&dir, MAIN).unwrap().content, initial.content);

        files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        for body in [
            r#"<div class="maketitle"><h2 class="titleHead">Title</h2></div>"#,
            r#"<div class="abstract"><p>Summary only.</p></div>"#,
        ] {
            let html =
                format!(r#"<html xmlns="http://www.w3.org/1999/xhtml"><body>{body}</body></html>"#);
            assert!(save_preview(root, &dir, &html).is_err(), "{body}");
            assert_eq!(reader::selected(root).unwrap().unwrap().build_id, id);
            assert!(reader::document(root, Some(&id)).unwrap().is_some());
            assert_eq!(files::read(&dir, MAIN).unwrap().content, "Edited.");
        }
    }

    #[test]
    fn only_the_current_version_can_create_its_own_project_and_embedded_assets() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        assert!(prepare(root, &id, None).unwrap().is_none());
        for wrong in ["..", &"f".repeat(64)] {
            assert!(prepare(root, wrong, Some(inputs())).is_err());
        }
        let mut bad = inputs();
        bad.assets[0].path = "../main.tex".into();
        assert!(prepare(root, &id, Some(bad)).is_err());
        assert!(!path(root, &id).exists());
        let mut bad = inputs();
        bad.assets[0].src = "data:application/pdf;base64,SGVsbG8=".into();
        assert!(prepare(root, &id, Some(bad)).is_err());
        let opened = prepare(root, &id, Some(inputs())).unwrap().unwrap();
        assert_eq!(opened.source, "version");
        assert_eq!(opened.root_file.as_deref(), Some(MAIN));
        let dir = folder(root, &id).unwrap();
        assert_eq!(fs::read(dir.join("figure-1.pdf")).unwrap(), b"%PDF-1.6");
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Unchanged original"
        );
        assert!(reader::editor_preview(root, None).unwrap().is_none());
        assert_eq!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .build_id,
            id
        );
        ensure_clean(root).unwrap();
    }

    #[test]
    fn opening_a_restored_preview_keeps_the_edits_made_after_the_build() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let first = files::write(&dir, MAIN, "First", &initial.revision).unwrap();
        history::capture(&dir, "Build source").unwrap();
        let compiled = preview(root, &dir);
        let at_build = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        files::write(&dir, MAIN, "Second", &first.revision).unwrap();
        history::restore(&dir, at_build["versions"][0]["id"].as_str().unwrap()).unwrap();
        let before = serde_json::to_value(history::list(&dir).unwrap()).unwrap();
        assert_eq!(files::read(&dir, MAIN).unwrap().content, "First");

        reader::select(root, Some(&compiled)).unwrap();
        let active = folder(root, &compiled).unwrap();
        assert!(clean(&active).unwrap());
        assert_eq!(files::read(&active, MAIN).unwrap().content, "First");
        let after = serde_json::to_value(history::list(&active).unwrap()).unwrap();
        assert_eq!(after["versions"], before["versions"]);
        history::restore(&active, before["versions"][1]["id"].as_str().unwrap()).unwrap();
        assert_eq!(files::read(&active, MAIN).unwrap().content, "Second");
    }

    #[test]
    fn restoring_the_published_source_discards_the_earlier_preview_in_editor() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let edit = files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        let previous = preview(root, &dir);
        files::write(&dir, MAIN, &initial.content, &edit.revision).unwrap();
        let current = reader::editor_preview(root, Some(&id)).unwrap().unwrap();
        assert_eq!(current.build_id, id);
        assert!(!current.stale);
        assert!(reader::select(root, Some(&previous)).is_err());
    }

    #[test]
    fn later_edits_survive_an_old_preview_another_prepare_and_a_switch_to_original() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project.path();
        let id = edition(root);
        prepare(root, &id, Some(inputs())).unwrap();
        let dir = folder(root, &id).unwrap();
        let initial = files::read(&dir, MAIN).unwrap();
        let saved = files::write(&dir, MAIN, "Edited.", &initial.revision).unwrap();
        assert!(ensure_clean(root).is_err());
        assert!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .stale
        );
        let older = preview(root, &dir);
        assert!(reader::editor_preview(root, None).unwrap().is_none());
        let current = reader::editor_preview(root, Some(&id)).unwrap().unwrap();
        assert_eq!(current.build_id, older);
        assert!(!current.stale);
        files::write(&dir, MAIN, "Later edit.", &saved.revision).unwrap();
        reader::original(root).unwrap();
        assert!(ensure_clean(root).is_err());
        assert!(
            reader::editor_preview(root, Some(&id))
                .unwrap()
                .unwrap()
                .stale
        );
        assert!(reader::select(root, Some(&older)).is_err());
        assert_eq!(reader::latest(root).unwrap().unwrap().build_id, id);
        prepare(root, &id, Some(inputs())).unwrap();
        assert_eq!(files::read(&dir, MAIN).unwrap().content, "Later edit.");
        let rebuilt = preview(root, &dir);
        reader::select(root, Some(&rebuilt)).unwrap();
        assert!(folder(root, &id).is_err());
        let active = folder(root, &rebuilt).unwrap();
        assert_eq!(files::read(&active, MAIN).unwrap().content, "Later edit.");
        let revisions = serde_json::to_value(history::list(&active).unwrap()).unwrap();
        assert!(revisions["versions"].as_array().unwrap().len() >= 2);
        assert!(reader::document(root, Some(&rebuilt)).unwrap().is_some());
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Unchanged original"
        );
        ensure_clean(root).unwrap();
    }
}
