//! The Electron main process verifies the calling frame before dispatch.

use super::{
    adapter::{Launch, Sink},
    annotations,
    contract::{
        AgentDocumentsAdded, AgentProject, AgentProjectDocuments, AgentThread, AgentThreadSummary,
        AgentTurnEvent, AgentTurnRequest, AgentsSnapshot, BinaryOverrides, TurnStarted,
    },
    editor_tools, probe,
    process::Secrets,
    store::{Store, STORAGE},
    turn::{self, TURNS},
    validate,
};
use crate::{editor, AppHandle};
#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSModalResponse, NSModalResponseOK, NSOpenPanel, NSWorkspace};
#[cfg(target_os = "macos")]
use objc2_foundation::{MainThreadMarker, NSFileManager, NSString, NSURL};
#[cfg(target_os = "macos")]
use std::cell::Cell;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
#[cfg(target_os = "macos")]
use tokio::sync::oneshot;

type Answer<T> = Result<T, &'static str>;

fn session(uid: &str) -> Answer<editor::Session> {
    editor::session(uid).map_err(|_| validate::INVALID_UID)
}

fn account_files<T>(
    data_dir: &Path,
    uid: &str,
    operation: impl FnOnce(Store) -> Answer<T>,
) -> Answer<T> {
    session_files(data_dir, &session(uid)?, operation)
}

fn session_files<T>(
    data_dir: &Path,
    lease: &editor::Session,
    operation: impl FnOnce(Store) -> Answer<T>,
) -> Answer<T> {
    lease
        .commit(|| Ok(Store::open(data_dir).and_then(operation)))
        .map_err(|_| validate::INVALID_UID)?
}

pub(crate) async fn agent_snapshot(
    binary_overrides: Option<BinaryOverrides>,
    refresh: Option<bool>,
) -> Answer<AgentsSnapshot> {
    let overrides = binary_overrides.unwrap_or_default();
    Ok(probe::snapshot(overrides, refresh.unwrap_or(false)).await)
}

pub(crate) async fn agent_start_turn(
    app: AppHandle,
    request: AgentTurnRequest,
    stream: String,
) -> Answer<TurnStarted> {
    validate::turn_request(&request, cfg!(debug_assertions))?;
    let lease = Arc::new(session(&request.uid)?);
    let channel = app.clone();
    let events = stream.clone();
    let deliver = move |event: AgentTurnEvent| channel.emit(&events, event).is_ok();
    let reader = if let (Some(quote), Some(paper)) = (request.note_quote, &request.paper) {
        let local = app.clone();
        let scope = Arc::clone(&lease);
        let key = paper.key.clone();
        let candidate = tokio::task::spawn_blocking(move || {
            editor::note_candidate(&local, &scope, &key, &quote)
        })
        .await
        .map_err(|_| STORAGE)?;
        lease.check().map_err(|_| validate::INVALID_UID)?;
        // A missing source or unavailable local tool must not stop a read-only explanation.
        match candidate {
            Ok(Some(location)) => annotations::open_for_note(deliver, location).ok(),
            _ => None,
        }
    } else if request.annotations || request.editor {
        let paper = request.paper.as_ref().filter(|_| request.editor);
        let editor =
            paper.map(|paper| editor_tools::for_paper(app.clone(), request.uid.clone(), paper));
        let chat = paper.map(|paper| {
            annotations::PlanChat::new(
                &request.uid,
                &request.project_id,
                &request.thread_id,
                &paper.key,
                request.continue_plan,
            )
        });
        Some(annotations::open_for_paper(
            deliver,
            request.annotations,
            editor,
            chat,
        )?)
    } else {
        None
    };
    let (directory, ticket) = session_files(&app.data_dir, &lease, |store| {
        let directory = store.project_path(&request.uid, &request.project_id)?;
        if let Some(paper) = &request.paper {
            store.write_paper(&directory, paper)?;
        }
        Ok((directory, TURNS.register(&request.uid)?))
    })?;
    let started = TurnStarted {
        turn_id: ticket.turn_id.clone(),
    };
    let mut secrets = Secrets::new(
        request.mcp.token.as_deref(),
        &[&request.prompt, &request.instructions],
    );
    if let Some(reader) = &reader {
        secrets = secrets.with_token(&reader.token);
    }
    let launch = Launch {
        directory,
        prompt: request.prompt,
        instructions: request.instructions,
        model: request.model,
        resume_session_id: request.resume_session_id,
        mcp_url: request.mcp.url,
        mcp_token: request.mcp.token,
        reader,
        group: ticket.group.clone(),
        stop: ticket.stop.clone(),
        secrets: Arc::new(secrets),
    };
    let override_path = request.binary_overrides.get(&request.agent).cloned();
    let sink = Sink::batched(move |event| app.emit(&stream, event).is_ok());
    tokio::spawn(turn::run(
        request.agent,
        override_path,
        request.paper.map(|paper| paper.title).unwrap_or_default(),
        launch,
        ticket,
        sink,
    ));
    Ok(started)
}

pub(crate) async fn agent_stop_turn(turn_id: String) -> Answer<()> {
    TURNS.stop(&turn_id)
}

/// The webview's answer to an `annotation_request`, which the agent reads back.
pub(crate) async fn agent_answer_annotation(
    request_id: String,
    answer: serde_json::Value,
) -> Answer<bool> {
    validate::request_id(&request_id)?;
    Ok(annotations::answer(
        &request_id,
        validate::annotation_answer(&answer)?,
    ))
}

/// Deletion follows the account confirmed by reauthentication. The active
/// account may already have changed by the time Firebase finishes deleting it.
pub(crate) async fn agent_account_delete(app: AppHandle, uid: String) -> Answer<()> {
    Store::open(&app.data_dir)?.delete_account(&uid, || TURNS.stop_account(&uid))?;
    editor::delete_account(&app, &uid).map_err(|_| STORAGE)
}

pub(crate) async fn agent_projects_list(app: AppHandle, uid: String) -> Answer<Vec<AgentProject>> {
    account_files(&app.data_dir, &uid, |store| store.list_projects(&uid))
}

pub(crate) async fn agent_project_create(
    app: AppHandle,
    uid: String,
    name: String,
) -> Answer<AgentProject> {
    account_files(&app.data_dir, &uid, |store| {
        store.create_project(&uid, &name)
    })
}

pub(crate) async fn agent_project_rename(
    app: AppHandle,
    uid: String,
    project_id: String,
    name: String,
) -> Answer<AgentProject> {
    account_files(&app.data_dir, &uid, |store| {
        store.rename_project(&uid, &project_id, &name)
    })
}

pub(crate) async fn agent_project_delete(
    app: AppHandle,
    uid: String,
    project_id: String,
) -> Answer<()> {
    account_files(&app.data_dir, &uid, |store| {
        store.delete_project(&uid, &project_id)
    })
}

pub(crate) async fn agent_project_reveal(
    app: AppHandle,
    uid: String,
    project_id: String,
) -> Answer<()> {
    account_files(&app.data_dir, &uid, |store| {
        show_folder(&store.project_path(&uid, &project_id)?)
    })
}

#[cfg(target_os = "macos")]
fn show_folder(folder: &Path) -> Answer<()> {
    let path = folder.to_str().ok_or(STORAGE)?;
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
    if NSWorkspace::sharedWorkspace().openURL(&url) {
        Ok(())
    } else {
        Err(STORAGE)
    }
}

#[cfg(not(target_os = "macos"))]
fn show_folder(folder: &Path) -> Answer<()> {
    crate::platform::open_folder(folder).map_err(|_| STORAGE)
}

pub(crate) async fn agent_project_notes_read(
    app: AppHandle,
    uid: String,
    project_id: String,
) -> Answer<String> {
    account_files(&app.data_dir, &uid, |store| {
        store.read_notes(&uid, &project_id)
    })
}

pub(crate) async fn agent_project_notes_write(
    app: AppHandle,
    uid: String,
    project_id: String,
    notes: String,
) -> Answer<()> {
    account_files(&app.data_dir, &uid, |store| {
        store.write_notes(&uid, &project_id, &notes)
    })
}

pub(crate) async fn agent_project_documents_list(
    app: AppHandle,
    uid: String,
    project_id: String,
) -> Answer<AgentProjectDocuments> {
    account_files(&app.data_dir, &uid, |store| {
        store.list_documents(&uid, &project_id)
    })
}

/// What the reader picked, or `None` when they cancelled.
type Picked = Option<Vec<PathBuf>>;

/// Shows the open panel as a sheet on the app's window. Runs on the main
/// thread; the answer arrives through `send` when the sheet closes, and an
/// early failure drops `send`, which wakes the command with an error.
#[cfg(target_os = "macos")]
fn show_picker(folder: bool, send: oneshot::Sender<Picked>) -> Answer<()> {
    let mtm = MainThreadMarker::new().ok_or(STORAGE)?;
    let ns_window = objc2_app_kit::NSApplication::sharedApplication(mtm)
        .mainWindow()
        .ok_or(STORAGE)?;
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(!folder);
    panel.setCanChooseDirectories(folder);
    panel.setAllowsMultipleSelection(!folder);
    panel.setCanCreateDirectories(false);
    panel.setPrompt(Some(&NSString::from_str("Add")));
    let reply = Cell::new(Some(send));
    let chosen = panel.clone();
    let handler = RcBlock::new(move |response: NSModalResponse| {
        let Some(send) = reply.take() else {
            return;
        };
        let picked = (response == NSModalResponseOK).then(|| {
            chosen
                .URLs()
                .iter()
                .filter(|url| url.isFileURL())
                .filter_map(|url| url.path())
                .map(|path| PathBuf::from(path.to_string()))
                .collect()
        });
        let _ = send.send(picked);
    });
    panel.beginSheetModalForWindow_completionHandler(&ns_window, &handler);
    Ok(())
}

/// Asks the reader for files, or for one folder, unless `lease` has ended.
#[cfg(target_os = "macos")]
async fn pick(lease: Arc<editor::Session>, folder: bool) -> Answer<Picked> {
    let (send, receive) = oneshot::channel();
    dispatch2::DispatchQueue::main().exec_async(move || {
        if lease.check().is_ok() {
            let _ = show_picker(folder, send);
        }
    });
    receive.await.map_err(|_| STORAGE)
}

#[cfg(not(target_os = "macos"))]
async fn pick(lease: Arc<editor::Session>, folder: bool) -> Answer<Picked> {
    lease.check().map_err(|_| STORAGE)?;
    let dialog = rfd::AsyncFileDialog::new().set_title("Add");
    let picked = if folder {
        dialog.pick_folder().await.map(|folder| vec![folder])
    } else {
        dialog.pick_files().await
    };
    Ok(picked.map(|picked| picked.iter().map(|item| item.path().to_owned()).collect()))
}

/// Opens the system picker, then copies what the reader picked on a
/// blocking thread. The webview never names a path.
pub(crate) async fn agent_project_documents_add(
    app: AppHandle,
    uid: String,
    project_id: String,
    folder: bool,
) -> Answer<AgentDocumentsAdded> {
    // A picker can outlive sign-out and a new sign-in to the same account.
    let lease = Arc::new(session(&uid)?);
    session_files(&app.data_dir, &lease, |store| {
        store.documents_project(&uid, &project_id)
    })?;
    let picked = pick(lease.clone(), folder).await?;
    tokio::task::spawn_blocking(move || {
        session_files(&app.data_dir, &lease, |store| {
            let (added, skipped) = match &picked {
                Some(paths) => store.add_documents(&uid, &project_id, paths)?,
                None => (Vec::new(), 0),
            };
            Ok(AgentDocumentsAdded {
                listing: store.list_documents(&uid, &project_id)?,
                cancelled: picked.is_none(),
                added,
                skipped,
            })
        })
    })
    .await
    .map_err(|_| STORAGE)?
}

#[cfg(not(target_os = "macos"))]
fn move_to_trash(path: &Path) -> Answer<()> {
    crate::platform::move_to_trash(path).map_err(|_| STORAGE)
}

/// Moves an item to the Trash, from where the reader can put it back.
#[cfg(target_os = "macos")]
fn move_to_trash(path: &Path) -> Answer<()> {
    let path = path.to_str().ok_or(STORAGE)?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|_| STORAGE)
}

pub(crate) async fn agent_project_document_remove(
    app: AppHandle,
    uid: String,
    project_id: String,
    name: String,
) -> Answer<AgentProjectDocuments> {
    account_files(&app.data_dir, &uid, |store| {
        store.remove_document(&uid, &project_id, &name, move_to_trash)?;
        store.list_documents(&uid, &project_id)
    })
}

pub(crate) async fn agent_threads_list(
    app: AppHandle,
    uid: String,
    project_id: String,
) -> Answer<Vec<AgentThreadSummary>> {
    account_files(&app.data_dir, &uid, |store| {
        store.list_threads(&uid, &project_id)
    })
}

pub(crate) async fn agent_thread_read(
    app: AppHandle,
    uid: String,
    project_id: String,
    thread_id: String,
) -> Answer<Option<AgentThread>> {
    account_files(&app.data_dir, &uid, |store| {
        store.read_thread(&uid, &project_id, &thread_id)
    })
}

pub(crate) async fn agent_thread_rename(
    app: AppHandle,
    uid: String,
    project_id: String,
    thread_id: String,
    title: String,
) -> Answer<AgentThreadSummary> {
    account_files(&app.data_dir, &uid, |store| {
        store.rename_thread(&uid, &project_id, &thread_id, &title)
    })
}

pub(crate) async fn agent_thread_write(
    app: AppHandle,
    uid: String,
    project_id: String,
    thread: AgentThread,
) -> Answer<()> {
    account_files(&app.data_dir, &uid, |store| {
        store.write_thread(&uid, &project_id, &thread)
    })
}

pub(crate) async fn agent_thread_delete(
    app: AppHandle,
    uid: String,
    project_id: String,
    thread_id: String,
) -> Answer<()> {
    account_files(&app.data_dir, &uid, |store| {
        store.delete_thread(&uid, &project_id, &thread_id)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{random_id, testing::Scratch};

    #[test]
    fn listing_an_inactive_accounts_projects_cannot_create_its_folder() {
        let scratch = Scratch::new();
        let other = random_id().unwrap();
        let listed = account_files(scratch.path(), &other, |store| store.list_projects(&other));
        assert!(listed.is_err());
        assert!(!scratch.path().join("agent").exists());
    }
}
