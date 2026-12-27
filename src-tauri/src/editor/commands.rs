use super::*;
#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
use objc2_app_kit::{
    NSModalResponse, NSModalResponseCancel, NSModalResponseOK, NSOpenPanel, NSSavePanel,
    NSWorkspace,
};
#[cfg(target_os = "macos")]
use objc2_foundation::{MainThreadMarker, NSString, NSURL};
#[cfg(target_os = "macos")]
use std::cell::Cell;
#[cfg(target_os = "macos")]
use tokio::sync::oneshot;

async fn run<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| "The editor operation stopped unexpectedly.".to_string())?
}
pub(crate) async fn editor_remember_paper(
    app: AppHandle,
    uid: String,
    paper_key: String,
    paper: serde_json::Value,
) -> Result<()> {
    let lease = session(&uid)?;
    run(move || library::remember(&app, &lease, &paper_key, paper)).await
}
pub(crate) async fn editor_projects(app: AppHandle, uid: String) -> Result<Vec<library::Entry>> {
    let lease = session(&uid)?;
    run(move || library::projects(&app, &lease)).await
}
pub(crate) async fn reader_figure_image(source_url: String, url: String) -> Result<String> {
    run(move || reconstruction::reader_image(&source_url, &url)).await
}

pub(crate) async fn reader_single_submission(source_url: String) -> Result<bool> {
    run(move || reconstruction::reader_single_submission(&source_url)).await
}

pub(crate) async fn editor_prepare_reconstruction(
    app: AppHandle,
    uid: String,
    paper_key: String,
    input: reconstruction::Input,
) -> Result<reconstruction::Prepared> {
    let lease = session(&uid)?;
    run(move || reconstruction::prepare(&app, &uid, &paper_key, input, lease)).await
}
pub(crate) async fn editor_open(
    app: AppHandle,
    uid: String,
    paper_key: String,
    arxiv_id: Option<String>,
) -> Result<Option<EditorProject>> {
    run(move || open_project(&app, &uid, &paper_key, arxiv_id.as_deref())).await
}
pub(crate) async fn editor_read(
    app: AppHandle,
    uid: String,
    paper_key: String,
    path: String,
    source_id: Option<String>,
) -> Result<EditorFile> {
    let lease = session(&uid)?;
    run(move || {
        read_project_file_with_session(&app, &lease, &paper_key, source_id.as_deref(), &path)
    })
    .await
}
pub(crate) async fn editor_write(
    app: AppHandle,
    uid: String,
    paper_key: String,
    path: String,
    content: String,
    expected_revision: String,
    source_id: Option<String>,
) -> Result<EditorFile> {
    if let Some(id) = source_id {
        let lease = session(&uid)?;
        return run(move || {
            reader_source::write(
                &app,
                &lease,
                &paper_key,
                &id,
                reader_source::Edit {
                    file: &path,
                    content: &content,
                    expected: &expected_revision,
                    reason: "Edit source",
                },
            )
        })
        .await;
    }
    run(move || write_project_file(&app, &uid, &paper_key, &path, &content, &expected_revision))
        .await
}
pub(crate) async fn editor_asset(
    app: AppHandle,
    uid: String,
    paper_key: String,
    path: String,
    source_id: Option<String>,
) -> Result<Asset> {
    run(move || {
        let _guard = lock()?;
        let root = root(&app, &uid, &paper_key)?;
        let dir = if let Some(id) = source_id {
            reader_source::folder(&root, &id)?
        } else {
            root
        };
        let path = files::safe_file(&dir, &path)?;
        let mime = match path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "pdf" => "application/pdf",
            _ => return Err("This file has no image or PDF preview.".into()),
        };
        Ok(Asset {
            data_base64: STANDARD.encode(files::read_bytes(&path, PROJECT_LIMIT)?),
            mime: mime.into(),
        })
    })
    .await
}
pub(crate) async fn editor_build(
    app: AppHandle,
    uid: String,
    paper_key: String,
    root_file: Option<String>,
) -> Result<ProjectBuild> {
    run(move || build_project(&app, &uid, &paper_key, root_file.as_deref())).await
}
pub(crate) async fn editor_publish_reader_version(
    app: AppHandle,
    uid: String,
    paper_key: String,
    request: reader_publication::ProjectRequest,
) -> std::result::Result<reader_publication::ReaderPublication, reader_publication::PublicationError>
{
    let lease = session(&uid)?;
    run(move || {
        Ok(reader_publication::publish(
            &app, &lease, &paper_key, request,
        ))
    })
    .await
    .map_err(reader_publication::PublicationError::from)?
}
pub(crate) async fn editor_publish_reader_native(
    app: AppHandle,
    uid: String,
    paper_key: String,
    request: reader_publication::NativeRequest,
) -> std::result::Result<reader_publication::ReaderPublication, reader_publication::PublicationError>
{
    let lease = session(&uid)?;
    run(move || {
        Ok(reader_publication::publish_native(
            &app, &lease, &paper_key, request,
        ))
    })
    .await
    .map_err(reader_publication::PublicationError::from)?
}
pub(crate) async fn editor_prepare_reader_source(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: String,
    source: Option<reader_source::Source>,
) -> Result<Option<EditorProject>> {
    let lease = session(&uid)?;
    run(move || reader_source::open(&app, &lease, &paper_key, &build_id, source)).await
}
pub(crate) async fn editor_build_reader_source(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: String,
    background: bool,
) -> Result<Option<Build>> {
    let lease = session(&uid)?;
    run(move || {
        let built = reader_source::build(&app, &lease, &paper_key, &build_id, background)?;
        paper_folder::refresh(&app, &lease, &paper_key);
        Ok(built)
    })
    .await
}
pub(crate) async fn editor_reader_template(
    app: AppHandle,
    uid: String,
    paper_key: String,
    arxiv_id: String,
) -> Result<Option<reader_template::Template>> {
    let lease = session(&uid)?;
    run(move || reader_template::original(&app, &lease, &paper_key, &arxiv_id)).await
}
pub(crate) async fn editor_build_reader_template(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: String,
    files: Vec<reader_template::TemplateFile>,
) -> Result<Option<Build>> {
    let lease = session(&uid)?;
    run(move || {
        let built = reader_template::build(&app, &lease, &paper_key, &build_id, files)?;
        paper_folder::refresh(&app, &lease, &paper_key);
        Ok(built)
    })
    .await
}
pub(crate) async fn editor_store_reader_pdf(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: String,
    pdf_base64: String,
) -> Result<bool> {
    let lease = session(&uid)?;
    run(move || {
        let stored = reader_source::store_pdf(&app, &lease, &paper_key, &build_id, &pdf_base64)?;
        paper_folder::refresh(&app, &lease, &paper_key);
        Ok(stored)
    })
    .await
}
/// Only marks the request, so it never waits for the compiler or the operations lock.
pub(crate) async fn editor_cancel_reader_publication(
    uid: String,
    request_id: String,
) -> Result<()> {
    session(&uid)?;
    reader_publication::cancel(&request_id)
}
pub(crate) async fn editor_show_in_reader(
    app: AppHandle,
    uid: String,
    paper_key: String,
    source_id: Option<String>,
    build_id: Option<String>,
    expected_source_revision: Option<String>,
    latest_only: Option<bool>,
) -> Result<ReaderBuild> {
    let lease = session(&uid)?;
    run(move || {
        show_in_reader(
            &app,
            &lease,
            &paper_key,
            source_id.as_deref(),
            build_id.as_deref(),
            expected_source_revision.as_deref(),
            latest_only.unwrap_or_default(),
        )
    })
    .await
}
pub(crate) async fn editor_reader_pdf(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: Option<String>,
) -> Result<Option<reader::ReaderPdf>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        lease.check()?;
        let result = reader::pdf(&root(&app, &uid, &paper_key)?, build_id.as_deref())?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_document(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: Option<String>,
) -> Result<Option<reader::ReaderDocument>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        lease.check()?;
        let found = reader::document(&root(&app, &uid, &paper_key)?, build_id.as_deref())?;
        // An account change empties the served folder, so none can come between.
        lease.commit(|| {
            found
                .map(|document| document.serve(&app.data_dir))
                .transpose()
        })
    })
    .await
}
pub(crate) async fn editor_reader_preamble_macros(
    app: AppHandle,
    uid: String,
    paper_key: String,
    root_file: Option<String>,
) -> Result<Option<preamble_macros::Preamble>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        let result =
            preamble_macros::extract(&root_path(&app, &uid, &paper_key)?, root_file.as_deref())?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_version_units(
    app: AppHandle,
    uid: String,
    paper_key: String,
    root_file: Option<String>,
    edits: Vec<PlannedReplacement>,
) -> Result<Option<reader_version_units::VersionUnits>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        let result = reader_version_units::extract(
            &root_path(&app, &uid, &paper_key)?,
            root_file.as_deref(),
            &edits,
        )?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_original_units(
    app: AppHandle,
    uid: String,
    paper_key: String,
    root_file: Option<String>,
) -> Result<Option<reader_version_units::OriginalUnits>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        let result = reader_version_units::original(
            &root_path(&app, &uid, &paper_key)?,
            root_file.as_deref(),
        )?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_attach_passages(
    app: AppHandle,
    uid: String,
    paper_key: String,
    build_id: String,
    source_revision: String,
    passages: serde_json::Value,
) -> std::result::Result<ReaderBuild, reader_publication::PublicationError> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        Ok(reader_publication::attach(
            &root_path(&app, &uid, &paper_key)?,
            &lease,
            &build_id,
            &source_revision,
            passages,
        ))
    })
    .await
    .map_err(reader_publication::PublicationError::from)?
}
pub(crate) async fn editor_detect_languages(
    app: AppHandle,
    uid: String,
    paper_key: String,
    texts: Vec<String>,
) -> Result<Vec<Option<String>>> {
    let lease = session(&uid)?;
    run(move || {
        lease.check()?;
        let project = root(&app, &uid, &paper_key)?;
        if !project.is_dir() {
            return Err("Open this source project before detecting its language.".into());
        }
        let languages = reader_language::detect(&texts)?;
        lease.check()?;
        Ok(languages)
    })
    .await
}
pub(crate) async fn editor_source_state(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<Option<SourceState>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        let result = source_state(&root_path(&app, &uid, &paper_key)?)?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_selected(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<Option<ReaderBuild>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lease.lock()?;
        let result = reader::selected(&root_path(&app, &uid, &paper_key)?)?;
        lease.check()?;
        Ok(result)
    })
    .await
}
pub(crate) async fn editor_reader_latest(
    app: AppHandle,
    uid: String,
    paper_key: String,
    compiled: Option<bool>,
    source_id: Option<String>,
) -> Result<Option<ReaderBuild>> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        let root = root(&app, &uid, &paper_key)?;
        let result = if compiled.unwrap_or_default() {
            reader::editor_preview(&root, source_id.as_deref())?
        } else {
            reader::latest(&root)?
        };
        lease.check()?;
        Ok(result)
    })
    .await
}
/// The paper's preflight verdict. `cached_only` reads the remembered one and never starts a check:
/// null when nothing is remembered for the current source.
pub(crate) async fn editor_reader_preflight(
    app: AppHandle,
    uid: String,
    paper_key: String,
    cached_only: bool,
) -> Result<Option<reader_preflight::Preflight>> {
    let lease = session(&uid)?;
    run(move || reader_preflight::verdict(&app, &lease, &paper_key, cached_only)).await
}
pub(crate) async fn editor_reader_original(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<()> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        let root = root(&app, &uid, &paper_key)?;
        lease.commit(|| reader::original(&root))
    })
    .await
}
pub(crate) async fn editor_reader_undo(
    app: AppHandle,
    uid: String,
    paper_key: String,
    change_id: String,
    expected_source_revision: String,
) -> Result<reader_publication::Undo> {
    let lease = session(&uid)?;
    run(move || {
        reader_publication::undo(
            &app,
            &lease,
            &paper_key,
            &change_id,
            &expected_source_revision,
        )
    })
    .await
}
pub(crate) async fn editor_export(
    app: AppHandle,
    uid: String,
    paper_key: String,
    source_id: Option<String>,
) -> Result<Option<Export>> {
    let lease = session(&uid)?;
    let Some(destination) = export_destination().await? else {
        return Ok(None);
    };
    run(move || {
        export_project(&app, &lease, &paper_key, &destination, source_id.as_deref()).map(Some)
    })
    .await
}

/// The file the reader chose for an export, or `None` when they cancelled.
#[cfg(target_os = "macos")]
async fn export_destination() -> Result<Option<PathBuf>> {
    let (send, reply) = oneshot::channel();
    dispatch2::DispatchQueue::main().exec_async(move || show_export_picker(send));
    reply
        .await
        .map_err(|_| "The save dialog closed unexpectedly.")?
}

#[cfg(not(target_os = "macos"))]
async fn export_destination() -> Result<Option<PathBuf>> {
    let chosen = rfd::AsyncFileDialog::new()
        .set_title("Export LaTeX source")
        .set_file_name("paper-source.zip")
        .add_filter("ZIP archive", &["zip"])
        .save_file()
        .await;
    Ok(chosen.map(|file| file.path().to_owned()))
}

#[cfg(target_os = "macos")]
fn show_export_picker(send: oneshot::Sender<Result<Option<PathBuf>>>) {
    let prepared = (|| -> Result<_> {
        let mtm = MainThreadMarker::new().ok_or("The save dialog must open on the main thread.")?;
        let owner = objc2_app_kit::NSApplication::sharedApplication(mtm)
            .mainWindow()
            .ok_or("The main window closed.")?;
        let panel = NSSavePanel::savePanel(mtm);
        panel.setCanCreateDirectories(true);
        panel.setNameFieldStringValue(&NSString::from_str("paper-source.zip"));
        panel.setPrompt(Some(&NSString::from_str("Export")));
        panel.setTitle(Some(&NSString::from_str("Export LaTeX source")));
        Ok((owner, panel))
    })();
    let (owner, panel) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            let _ = send.send(Err(error));
            return;
        }
    };
    let reply = Cell::new(Some(send));
    let chosen = panel.clone();
    let handler = RcBlock::new(move |response: NSModalResponse| {
        if let Some(send) = reply.take() {
            let result = if response == NSModalResponseCancel {
                Ok(None)
            } else if response == NSModalResponseOK {
                chosen
                    .URL()
                    .filter(|url| url.isFileURL())
                    .and_then(|url| url.path())
                    .map(|path| Some(PathBuf::from(path.to_string())))
                    .ok_or_else(|| "The save dialog did not return a local filename.".into())
            } else {
                Err("The save dialog could not complete. Try exporting again.".into())
            };
            let _ = send.send(result);
        }
    });
    panel.beginSheetModalForWindow_completionHandler(&owner, &handler);
}
/// The folder that holds this paper's source on this computer, as the editor's files rail names it.
pub(crate) async fn editor_folder(
    app: AppHandle,
    uid: String,
    paper_key: String,
    source_id: Option<String>,
) -> Result<String> {
    run(move || source_folder(&app, &uid, &paper_key, source_id.as_deref())).await
}
/// Opens in the file manager the folder named after the paper, with its PDF, notes and LaTeX.
pub(crate) async fn editor_reveal(app: AppHandle, uid: String, paper_key: String) -> Result<()> {
    let lease = session(&uid)?;
    let folder = run(move || paper_folder::open(&app, &lease, &paper_key)).await?;
    show_folder(&folder)
}

#[cfg(target_os = "macos")]
fn show_folder(folder: &Path) -> Result<()> {
    let folder = folder
        .to_str()
        .ok_or("The paper's folder has a path that cannot be shown.")?;
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(folder), true);
    if NSWorkspace::sharedWorkspace().openURL(&url) {
        Ok(())
    } else {
        Err("The paper's folder could not be shown in Finder.".into())
    }
}

#[cfg(not(target_os = "macos"))]
fn show_folder(folder: &Path) -> Result<()> {
    crate::platform::open_folder(folder)
        .map_err(|_| "The paper's folder could not be shown in the file manager.".into())
}
fn source_folder(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    source_id: Option<&str>,
) -> Result<String> {
    let _guard = session(uid)?.lock()?;
    let root = root_path(app, uid, paper_key)?;
    let folder = if let Some(id) = source_id {
        reader_source::folder(&root, id)?
    } else if !has_source_project(&root) && root.is_dir() {
        let id = reader::current_source_id(&root)?.ok_or("This paper has no LaTeX source yet.")?;
        reader_source::folder(&root, &id)?
    } else {
        root
    };
    if !has_source_project(&folder) {
        return Err(concat!(
            "This paper has no source folder on ",
            this_computer!(),
            " yet."
        )
        .into());
    }
    folder
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "The source folder's path cannot be shown.".into())
}
pub(crate) async fn editor_history(
    app: AppHandle,
    uid: String,
    paper_key: String,
    source_id: Option<String>,
) -> Result<history::VersionHistory> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        let root = root(&app, &uid, &paper_key)?;
        let dir = if let Some(id) = source_id {
            reader_source::folder(&root, &id)?
        } else {
            root
        };
        lease.commit(|| history::list(&dir))
    })
    .await
}
pub(crate) async fn editor_restore_version(
    app: AppHandle,
    uid: String,
    paper_key: String,
    version_id: String,
    source_id: Option<String>,
) -> Result<EditorProject> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        let root = root(&app, &uid, &paper_key)?;
        if let Some(id) = source_id {
            let dir = reader_source::folder(&root, &id)?;
            return lease.commit(|| {
                history::restore(&dir, &version_id)?;
                snapshot(&dir, &id)
            });
        }
        if realtime::is_connected_locked(&uid, &paper_key)? {
            return Err("Stop live Overleaf editing before restoring a source version.".into());
        }
        lease.commit(|| {
            reader_change::begin(&root, reader_change::Kind::Source)?;
            history::restore(&root, &version_id)?;
            reader_annotations::after_restore(&root)
        })?;
        let restored = reader_annotations::reconcile(&app, &lease, &paper_key, None, None, None)?;
        let project = restored
            .project
            .ok_or("The restored source project is unavailable.")?;
        library::record_activity(&app, &lease, &paper_key);
        changed(&app, &uid, &paper_key);
        Ok(project)
    })
    .await
}
pub(crate) async fn editor_annotations_read(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<AnnotationDocument> {
    run(move || annotations_read(&app, &uid, &paper_key)).await
}
pub(crate) async fn editor_annotations_write(
    app: AppHandle,
    uid: String,
    paper_key: String,
    annotations: Vec<EditorAnnotation>,
    expected_revision: String,
) -> Result<AnnotationDocument> {
    run(move || annotations_write(&app, &uid, &paper_key, annotations, &expected_revision)).await
}

/// The folder or ZIP archive the reader chose to import, or `None` when they cancelled.
#[cfg(target_os = "macos")]
async fn import_source(folder: bool) -> Result<Option<PathBuf>> {
    let (send, reply) = oneshot::channel();
    dispatch2::DispatchQueue::main().exec_async(move || {
        let _ = show_picker(folder, send);
    });
    reply
        .await
        .map_err(|_| "The file picker closed unexpectedly.".into())
}

#[cfg(not(target_os = "macos"))]
async fn import_source(folder: bool) -> Result<Option<PathBuf>> {
    let dialog = rfd::AsyncFileDialog::new().set_title("Import LaTeX source");
    let chosen = if folder {
        dialog.pick_folder().await
    } else {
        dialog.add_filter("ZIP archive", &["zip"]).pick_file().await
    };
    Ok(chosen.map(|item| item.path().to_owned()))
}

#[cfg(target_os = "macos")]
fn show_picker(folder: bool, send: oneshot::Sender<Option<PathBuf>>) -> Result<()> {
    let mtm = MainThreadMarker::new().ok_or("The file picker must open on the main thread.")?;
    let owner = objc2_app_kit::NSApplication::sharedApplication(mtm)
        .mainWindow()
        .ok_or("The main window closed.")?;
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(!folder);
    panel.setCanChooseDirectories(folder);
    panel.setAllowsMultipleSelection(false);
    panel.setCanCreateDirectories(false);
    panel.setPrompt(Some(&NSString::from_str("Import")));
    let reply = Cell::new(Some(send));
    let chosen = panel.clone();
    let handler = RcBlock::new(move |response: NSModalResponse| {
        if let Some(send) = reply.take() {
            let path = (response == NSModalResponseOK)
                .then(|| chosen.URL())
                .flatten()
                .filter(|url| url.isFileURL())
                .and_then(|url| url.path())
                .map(|path| PathBuf::from(path.to_string()));
            let _ = send.send(path);
        }
    });
    panel.beginSheetModalForWindow_completionHandler(&owner, &handler);
    Ok(())
}
pub(crate) async fn editor_import(
    app: AppHandle,
    uid: String,
    paper_key: String,
    kind: String,
) -> Result<Option<EditorProject>> {
    let lease = session(&uid)?;
    if !matches!(kind.as_str(), "folder" | "zip") {
        return Err("Choose a source folder or ZIP archive.".into());
    }
    let folder = kind == "folder";
    let Some(path) = import_source(folder).await? else {
        return Ok(None);
    };
    run(move || {
        let _guard = lock()?;
        lease.check()?;
        let destination = root(&app, &uid, &paper_key)?;
        if has_source_project(&destination) {
            return Err(
                "This paper already has an editor project. Export it before replacing its source."
                    .into(),
            );
        }
        let staged = source::Staging::new(destination.parent().ok_or("Missing account folder")?)?;
        if folder {
            source::copy_folder(&path, staged.path())?;
            lease.check()?;
            finish_import(staged.path(), &destination, "import", &lease)?;
        } else {
            source::validate_zip(&path)?;
            let imported = project::import_project_zip(&path, staged.path())?;
            lease.check()?;
            finish_import(Path::new(&imported.root), &destination, "import", &lease)?;
        }
        let project = lease.commit(|| snapshot(&destination, &paper_key))?;
        library::record_activity(&app, &lease, &paper_key);
        changed(&app, &uid, &paper_key);
        Ok(Some(project))
    })
    .await
}

pub(crate) async fn editor_set_account(app: AppHandle, uid: Option<String>) -> Result<()> {
    let previous = ACTIVE
        .lock()
        .map_err(|_| "The editor account state is unavailable.")?
        .0
        .clone();
    set_account(uid.clone())?;
    if previous != uid {
        if let Some(uid) = uid.as_deref() {
            library::preload(app.clone(), session(uid)?);
            if let Ok(lease) = session(uid) {
                sweep_staging(app.clone(), lease);
            }
        }
    }
    Ok(())
}
pub(crate) async fn editor_overleaf_status(
    cookies: Option<crate::LoginCookies>,
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<overleaf::Status> {
    let cookie = overleaf::login_cookie(&uid, cookies)?;
    run(move || overleaf::status(&app, &uid, &paper_key, cookie)).await
}
pub(crate) async fn editor_overleaf_account(
    cookies: Option<crate::LoginCookies>,
    app: AppHandle,
    uid: String,
) -> Result<overleaf::AccountStatus> {
    let cookie = overleaf::login_cookie(&uid, cookies)?;
    run(move || overleaf::account_status(&app, &uid, cookie)).await
}
pub(crate) async fn editor_overleaf_cancel_login(uid: String) -> Result<()> {
    overleaf::cancel_login(&uid)
}
pub(crate) async fn editor_overleaf_login(uid: String) -> Result<u64> {
    overleaf::login(&uid)
}
pub(crate) async fn editor_overleaf_logout(app: AppHandle, uid: String) -> Result<()> {
    run(move || overleaf::logout(&app, &uid)).await
}
pub(crate) async fn editor_overleaf_projects(
    app: AppHandle,
    uid: String,
) -> Result<Vec<overleaf::RemoteProject>> {
    run(move || overleaf::projects(&app, &uid)).await
}
pub(crate) async fn editor_overleaf_link(
    app: AppHandle,
    uid: String,
    paper_key: String,
    project_id: String,
) -> Result<EditorProject> {
    run(move || overleaf::link(&app, &uid, &paper_key, &project_id)).await
}
pub(crate) async fn editor_overleaf_sync(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<overleaf::Sync> {
    run(move || overleaf::sync(&app, &uid, &paper_key)).await
}
pub(crate) async fn editor_overleaf_comments(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<Vec<lattice_core::overleaf::OverleafThread>> {
    run(move || overleaf::comments(&app, &uid, &paper_key)).await
}
pub(crate) async fn editor_overleaf_reply(
    app: AppHandle,
    uid: String,
    paper_key: String,
    thread_id: String,
    content: String,
) -> Result<()> {
    run(move || overleaf::reply(&app, &uid, &paper_key, &thread_id, &content)).await
}
pub(crate) async fn editor_overleaf_resolve(
    app: AppHandle,
    uid: String,
    paper_key: String,
    thread_id: String,
    doc_id: String,
    resolved: bool,
) -> Result<()> {
    run(move || overleaf::resolve(&app, &uid, &paper_key, &doc_id, &thread_id, resolved)).await
}
pub(crate) async fn editor_overleaf_live_connect(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<realtime::RealtimeStatus> {
    run(move || realtime::connect(&app, &uid, &paper_key)).await
}
pub(crate) async fn editor_overleaf_live_disconnect(
    uid: String,
    paper_key: String,
) -> Result<realtime::RealtimeStatus> {
    run(move || {
        active(&uid)?;
        realtime::disconnect(&uid)?;
        realtime::status(&uid, &paper_key)
    })
    .await
}
pub(crate) async fn editor_overleaf_live_status(
    uid: String,
    paper_key: String,
) -> Result<realtime::RealtimeStatus> {
    run(move || {
        active(&uid)?;
        realtime::status(&uid, &paper_key)
    })
    .await
}

pub(crate) async fn editor_reader_annotations_sync(
    app: AppHandle,
    uid: String,
    paper_key: String,
    snapshot: reader_annotations::Snapshot,
) -> Result<reader_annotations::ReaderAnnotations> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        reader_annotations::reconcile(&app, &lease, &paper_key, Some(snapshot), None, None)
    })
    .await
}
pub(crate) async fn editor_reader_annotations_read(
    app: AppHandle,
    uid: String,
    paper_key: String,
) -> Result<reader_annotations::ReaderAnnotations> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        reader_annotations::reconcile(&app, &lease, &paper_key, None, None, None)
    })
    .await
}
pub(crate) async fn editor_place_reader_annotation(
    app: AppHandle,
    uid: String,
    paper_key: String,
    placement: reader_annotations::Placement,
) -> Result<reader_annotations::ReaderAnnotations> {
    let lease = session(&uid)?;
    run(move || {
        let _guard = lock()?;
        reader_annotations::reconcile(&app, &lease, &paper_key, None, Some(&placement), None)
    })
    .await
}
