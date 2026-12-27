//! Live Overleaf editing uses Lattice's ShareJS-compatible OT state machine.
//! Every disk checkpoint and editor write holds the editor's OPERATIONS lock.
use super::*;
use lattice_core::overleaf_rt::{
    ot::{self, OtDocument, OtSend},
    RealtimeClient, RealtimeConfig, RealtimeEvent, Submission,
};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, LazyLock,
};

static SESSION: LazyLock<Mutex<Option<Session>>> = LazyLock::new(|| Mutex::new(None));
static GENERATION: AtomicU64 = AtomicU64::new(0);
const MAX_DOCUMENTS: usize = 8;
const REVISION_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RealtimeStatus {
    pub connected: bool,
    pub pending: bool,
    pub error: Option<String>,
    pub documents: usize,
}

struct Session {
    generation: u64,
    app: AppHandle,
    uid: String,
    account: super::Session,
    paper_key: String,
    root: PathBuf,
    client: Arc<RealtimeClient>,
    documents: BTreeMap<String, Document>,
    error: Option<String>,
    tracked: bool,
}

#[derive(Clone)]
struct Document {
    id: String,
    state: OtDocument,
    disk_revision: String,
    // These are texts actually returned to the editor. A draft based on one
    // can be rebased over remote edits without treating it as an overwrite.
    revisions: VecDeque<(String, String)>,
}

impl Document {
    fn new(id: String, text: String, version: i64, disk_revision: String) -> Self {
        let mut document = Self {
            id,
            state: OtDocument::new(text, version),
            disk_revision,
            revisions: VecDeque::new(),
        };
        document.remember();
        document
    }

    fn remember(&mut self) {
        let content = self.state.text();
        let revision = digest(content.as_bytes());
        if self
            .revisions
            .back()
            .is_some_and(|(known, _)| known == &revision)
        {
            return;
        }
        self.revisions.push_back((revision, content.to_string()));
        while self.revisions.len() > 4
            || (self.revisions.len() > 1
                && self
                    .revisions
                    .iter()
                    .map(|(_, text)| text.len())
                    .sum::<usize>()
                    > REVISION_BYTES)
        {
            self.revisions.pop_front();
        }
    }

    fn draft(&self, content: &str, expected: &str) -> Result<String> {
        if content.len() > TEXT_LIMIT || content.contains('\0') {
            return Err("Source must be UTF-8 text smaller than 8 MB.".into());
        }
        let (_, base) = self.revisions.iter().find(|(revision, _)| revision == expected)
            .ok_or("The live document changed too far since this draft opened. Copy your draft before reloading.")?;
        if base == self.state.text() {
            return Ok(content.to_string());
        }
        ot::rebase_onto(
            base,
            content,
            &ot::precise_ops(base, self.state.text()),
            self.state.text(),
            None,
        )
        .ok_or_else(|| {
            "The draft could not be reconciled with Overleaf. Copy your draft before reloading."
                .into()
        })
    }

    /// The live text, and the text a write of `content` drafted on `expected` saves in its
    /// place.
    fn live_draft(&self, content: &str, expected: &str) -> Result<(String, String)> {
        Ok((
            self.state.text().to_string(),
            self.draft(content, expected)?,
        ))
    }

    fn edit(&mut self, content: &str) -> Result<Option<OtSend>> {
        let before = self.state.clone();
        let edit = self.state.local(content);
        if edit.replaced {
            self.state = before;
            return Err("Overleaf cannot preserve a supplementary Unicode character in this live edit. Use its LaTeX command or disconnect live editing; your draft is unchanged.".into());
        }
        Ok(edit.send)
    }

    fn apply_event(&mut self, event: &RealtimeEvent, public_id: &str) -> Result<Option<OtSend>> {
        let send = match event {
            RealtimeEvent::DocAck { version, .. } => self.state.acknowledge(Some(*version)),
            RealtimeEvent::DocUpdate {
                version,
                ops,
                source,
                ..
            } => {
                let mine = source.as_deref().is_some_and(|id| {
                    id == public_id
                        || self
                            .state
                            .submitted_via()
                            .iter()
                            .any(|submitted| submitted == id)
                });
                if mine {
                    self.state.acknowledge(Some(*version))
                } else {
                    self.state.remote(ops, *version).map(|_| None)
                }
            }
            _ => return Ok(None),
        }
        .map_err(|error| error.to_string())?;
        if self.state.text().len() > TEXT_LIMIT {
            return Err("The live document exceeds the editor's 8 MB limit.".into());
        }
        Ok(send)
    }
}

impl Session {
    fn status(&self) -> RealtimeStatus {
        RealtimeStatus {
            connected: self.error.is_none(),
            pending: self
                .documents
                .values()
                .any(|document| !document.state.settled()),
            error: self.error.clone(),
            documents: self.documents.len(),
        }
    }

    fn announce(&self) {
        let _ = self.app.emit(
            "editor-collaboration-changed",
            serde_json::json!({
                "uid":self.uid, "paperKey":self.paper_key, "status":self.status()
            }),
        );
    }

    fn fail(&mut self, error: String) {
        self.client.shutdown();
        self.error = Some(format!("Live editing stopped: {error} Your local source is preserved. Sync before reconnecting."));
        self.announce();
    }

    fn persist(&mut self, path: &str) -> Result<EditorFile> {
        self.account.check()?;
        let document = self
            .documents
            .get_mut(path)
            .ok_or("The live document is no longer open.")?;
        let current = files::read(&self.root, path)?;
        if current.revision != document.disk_revision {
            return Err(
                "The source changed outside live editing. Its local contents were not replaced."
                    .into(),
            );
        }
        let saved = if current.content == document.state.text() {
            current
        } else {
            let saved = self.account.commit(|| {
                files::write(
                    &self.root,
                    path,
                    document.state.text(),
                    &document.disk_revision,
                )
            })?;
            library::record_activity(&self.app, &self.account, &self.paper_key);
            saved
        };
        document.disk_revision.clone_from(&saved.revision);
        // Only confirmed server text is a shared ancestor. Pending local
        // keystrokes must never become the merge base used by a later ZIP sync.
        lattice_core::overleaf::checkpoint_realtime_text(
            &self.root,
            path,
            document.state.server_text(),
        )?;
        Ok(saved)
    }

    fn send(&mut self, path: &str, send: OtSend) -> Result<()> {
        self.account.check()?;
        let document = self
            .documents
            .get_mut(path)
            .ok_or("The live document is no longer open.")?;
        let public_id = self.client.public_id();
        document.state.note_submitted(Some(&public_id));
        let hash = document.state.sent_text().map(ot::doc_hash);
        lattice_core::runtime::block_on(self.client.send_ops(
            &document.id,
            send.version,
            send.ops,
            self.tracked,
            Submission {
                dup_if_source: &[],
                hash: hash.as_deref(),
            },
        ))?;
        self.account.check()
    }
}

fn sessions() -> Result<MutexGuard<'static, Option<Session>>> {
    SESSION
        .lock()
        .map_err(|_| "Live editing failed. Restart PaperTok before reconnecting.".into())
}

fn matches(session: &Session, uid: &str, paper_key: &str) -> bool {
    session.uid == uid && session.paper_key == paper_key
}

/// The account lifecycle calls this while holding OPERATIONS. An old callback
/// also carries its generation, so it cannot write into a replacement session.
pub(super) fn disconnect_all_locked() -> Result<()> {
    if let Some(session) = sessions()?.take() {
        session.client.shutdown();
        let _ = session.app.emit(
            "editor-collaboration-changed",
            serde_json::json!({
                "uid":session.uid,"paperKey":session.paper_key,"status":RealtimeStatus::default()
            }),
        );
    }
    Ok(())
}

/// Delayed account cleanup must not stop a replacement connection that was
/// opened after the account changed.
pub(super) fn disconnect_stale_locked() -> Result<()> {
    let stale = sessions()?
        .as_ref()
        .is_some_and(|session| session.account.check().is_err());
    if stale {
        disconnect_all_locked()?;
    }
    Ok(())
}

pub(super) fn disconnect_locked(uid: &str, paper_key: &str) -> Result<()> {
    let matching = sessions()?
        .as_ref()
        .is_some_and(|session| matches(session, uid, paper_key));
    if matching {
        disconnect_all_locked()?;
    }
    Ok(())
}

pub(super) fn disconnect(uid: &str) -> Result<()> {
    let _operation = lock()?;
    let matching = sessions()?
        .as_ref()
        .is_some_and(|session| session.uid == uid);
    if matching {
        disconnect_all_locked()?;
    }
    Ok(())
}

pub(super) fn status(uid: &str, paper_key: &str) -> Result<RealtimeStatus> {
    let _operation = lock()?;
    active(uid)?;
    Ok(sessions()?
        .as_ref()
        .filter(|session| matches(session, uid, paper_key))
        .map(Session::status)
        .unwrap_or_default())
}

pub(super) fn is_connected_locked(uid: &str, paper_key: &str) -> Result<bool> {
    let active = SESSION
        .lock()
        .map_err(|_| "The live editor state is unavailable.")?;
    Ok(active.as_ref().is_some_and(|session| {
        session.uid == uid
            && session.paper_key == paper_key
            && (session.error.is_none() || session.status().pending)
    }))
}

pub(super) fn connect(app: &AppHandle, uid: &str, paper_key: &str) -> Result<RealtimeStatus> {
    let account = super::session(uid)?;
    let _operation = lock()?;
    account.check()?;
    if let Some(session) = sessions()?
        .as_ref()
        .filter(|session| matches(session, uid, paper_key) && session.error.is_none())
    {
        if session.account.check().is_ok() {
            return Ok(session.status());
        }
    }
    disconnect_all_locked()?;
    let root = root(app, uid, paper_key)?;
    files::validate_tree(&root)?;
    let config_dir = super::account(app, uid)?.join("overleaf");
    let (host, cookie, project_id, user_id) =
        lattice_core::overleaf::realtime_config(&config_dir, &root)?;
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let (sender, receiver) = mpsc::sync_channel(256);
    let overflowed = Arc::new(AtomicBool::new(false));
    let overflowing = Arc::clone(&overflowed);
    let client = lattice_core::runtime::block_on(RealtimeClient::connect(
        RealtimeConfig {
            host,
            cookie,
            project_id,
            user_id,
        },
        move |event| {
            if sender.try_send(event).is_err() {
                overflowing.store(true, Ordering::Release);
            }
        },
    ))?;
    if let Err(error) = account.check() {
        client.shutdown();
        return Err(error);
    }
    let tracked = client.project().track_changes
        || matches!(
            client.project().permission,
            lattice_core::overleaf_rt::Permission::Review
        );
    let permission = match client.project().permission {
        lattice_core::overleaf_rt::Permission::Owner => "owner",
        lattice_core::overleaf_rt::Permission::ReadAndWrite => "readAndWrite",
        lattice_core::overleaf_rt::Permission::Review => "review",
        lattice_core::overleaf_rt::Permission::ReadOnly => "readOnly",
        lattice_core::overleaf_rt::Permission::Unknown => "unknown",
    };
    if let Err(error) = lattice_core::overleaf::set_realtime_metadata(
        &root,
        &client.project().root_folder_id,
        permission,
        client.project().project_name.as_deref(),
    ) {
        client.shutdown();
        return Err(error);
    }
    let session = Session {
        generation,
        app: app.clone(),
        uid: uid.into(),
        account,
        paper_key: paper_key.into(),
        root,
        client: Arc::new(client),
        documents: BTreeMap::new(),
        error: None,
        tracked,
    };
    let status = session.status();
    session.announce();
    *sessions()? = Some(session);
    let worker = std::thread::Builder::new()
        .name("papertok-overleaf".into())
        .spawn(move || loop {
            let event = match receiver.recv_timeout(Duration::from_secs(1)) {
                Ok(event) => Some(event),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            };
            if !receive(generation, event, overflowed.load(Ordering::Acquire)) {
                return;
            }
        });
    if let Err(error) = worker {
        disconnect_all_locked()?;
        return Err(format!(
            "The Overleaf event reader could not start: {error}"
        ));
    }
    Ok(status)
}

fn connection_error(event: &RealtimeEvent) -> Option<String> {
    match event {
        RealtimeEvent::Disconnected { reason } => Some(reason.clone()),
        // send_ops confirms queuing, not application. The document updater
        // can reject that queued operation later, with or without a doc id.
        RealtimeEvent::OtError { message, .. } => {
            Some(format!("Overleaf rejected a source edit: {message}"))
        }
        RealtimeEvent::TreeChanged { .. } => Some(
            "The Overleaf file tree changed. Sync to update renamed, added or removed files."
                .into(),
        ),
        _ => None,
    }
}

fn receive(generation: u64, event: Option<RealtimeEvent>, overflowed: bool) -> bool {
    let Ok(_operation) = lock() else {
        return false;
    };
    let Ok(mut sessions) = sessions() else {
        return false;
    };
    let Some(session) = sessions
        .as_mut()
        .filter(|session| session.generation == generation)
    else {
        return false;
    };
    if session.error.is_some() {
        return false;
    }
    if let Err(error) = session.account.check() {
        session.fail(error);
        return false;
    }
    if overflowed {
        session.fail("Overleaf sent more updates than this connection could process.".into());
        return false;
    }
    let Some(event) = event else {
        return true;
    };
    if let Some(error) = connection_error(&event) {
        session.fail(error);
        return false;
    }
    match &event {
        RealtimeEvent::TrackChangesToggled { on } => {
            session.tracked = *on
                || matches!(
                    session.client.project().permission,
                    lattice_core::overleaf_rt::Permission::Review
                );
        }
        RealtimeEvent::DocUpdate { doc_id, .. } | RealtimeEvent::DocAck { doc_id, .. } => {
            let Some(path) = session
                .documents
                .iter()
                .find(|(_, document)| document.id == *doc_id)
                .map(|(path, _)| path.clone())
            else {
                return true;
            };
            let result = (|| {
                let public_id = session.client.public_id();
                let send = session
                    .documents
                    .get_mut(&path)
                    .ok_or("The live document closed.")?
                    .apply_event(&event, &public_id)?;
                session.persist(&path)?;
                if let Some(send) = send {
                    session.send(&path, send)?;
                }
                Ok::<_, String>(())
            })();
            if let Err(error) = result {
                session.fail(error);
                return false;
            }
            changed(&session.app, &session.uid, &session.paper_key);
            session.announce();
        }
        _ => {}
    }
    true
}

/// Called under OPERATIONS by the ordinary editor read command.
pub(super) fn join_document(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    path: &str,
) -> Result<Option<EditorFile>> {
    let mut sessions = sessions()?;
    let Some(session) = sessions
        .as_mut()
        .filter(|session| matches(session, uid, paper_key) && session.error.is_none())
    else {
        return Ok(None);
    };
    session.account.check()?;
    if let Some(document) = session.documents.get_mut(path) {
        let current = files::read(&session.root, path)?;
        if current.revision != document.disk_revision {
            session.fail("The source changed outside live editing.".into());
            return Ok(Some(current));
        }
        document.remember();
        return Ok(Some(current));
    }
    let Some(entry) = session
        .client
        .project()
        .docs
        .iter()
        .find(|entry| entry.path == path)
    else {
        return Ok(None);
    };
    if session.documents.len() >= MAX_DOCUMENTS {
        return Err(
            "Live editing supports eight open source files. Reconnect to switch files.".into(),
        );
    }
    let id = entry.id.clone();
    let current = files::read(&session.root, path)?;
    let joined = lattice_core::runtime::block_on(session.client.join_doc(&id, None))?;
    session.account.check()?;
    if joined.text.len() > TEXT_LIMIT {
        return Err("The Overleaf document exceeds the editor's 8 MB limit.".into());
    }
    let merged = match reconcile_join(&session.root, path, &current.content, &joined.text) {
        Ok(merged) => merged,
        Err(error) => {
            let _ = lattice_core::runtime::block_on(session.client.leave_doc(&id));
            return Err(error);
        }
    };
    let mut document = Document::new(id, joined.text, joined.version, current.revision);
    let send = match document.edit(&merged) {
        Ok(send) => send,
        Err(error) => {
            let _ = lattice_core::runtime::block_on(session.client.leave_doc(&document.id));
            return Err(error);
        }
    };
    session.documents.insert(path.into(), document);
    let result: Result<EditorFile> = (|| {
        let saved = session.persist(path)?;
        if let Some(send) = send {
            session.send(path, send)?;
        }
        Ok(saved)
    })();
    match result {
        Ok(saved) => {
            if let Some(document) = session.documents.get_mut(path) {
                document.remember();
            }
            changed(app, uid, paper_key);
            session.announce();
            Ok(Some(saved))
        }
        Err(error) => {
            session.fail(error.clone());
            Err(error)
        }
    }
}

fn reconcile_join(root: &Path, path: &str, local: &str, remote: &str) -> Result<String> {
    if local == remote {
        return Ok(remote.into());
    }
    let base = lattice_core::overleaf::agreed_text(root,path)
        .ok_or("The local and Overleaf sources differ without a shared checkpoint. Sync before enabling live editing.")?;
    ot::rebase_onto(&base,local,&ot::precise_ops(&base,remote),remote,None)
        .ok_or_else(|| "The local source could not be reconciled with Overleaf. Sync before enabling live editing.".into())
}

fn preflight_documents(
    documents: &BTreeMap<String, Document>,
    writes: &[(&str, &str, &str)],
) -> Result<()> {
    let mut planned = BTreeMap::new();
    for (path, _, _) in writes {
        if planned.contains_key(*path) {
            continue;
        }
        let document = documents
            .get(*path)
            .ok_or("Open every affected Overleaf document before applying Reader annotations.")?;
        if !document.state.settled() {
            return Err(
                "Wait for pending Overleaf edits to finish before applying Reader annotations."
                    .into(),
            );
        }
        planned.insert(*path, document.clone());
    }
    for (path, content, expected) in writes {
        let document = planned
            .get_mut(*path)
            .expect("Each planned document was checked");
        if document.disk_revision != *expected {
            return Err("The source changed while preparing Reader annotations. Retry before applying them; no annotation edits were sent.".into());
        }
        let next = document.draft(content, expected)?;
        document.edit(&next)?;
        document.disk_revision = digest(document.state.text().as_bytes());
        document.remember();
    }
    Ok(())
}

/// Validate the complete, ordered batch under OPERATIONS before saving or sending
/// any of it. Remote acceptance is still asynchronous after this local preflight.
pub(super) fn preflight_writes(
    uid: &str,
    paper_key: &str,
    writes: &[(&str, &str, &str)],
) -> Result<()> {
    if writes.is_empty() {
        return Ok(());
    }
    let sessions = sessions()?;
    let Some(session) = sessions
        .as_ref()
        .filter(|session| matches(session, uid, paper_key))
    else {
        return Ok(());
    };
    session.account.check()?;
    if let Some(error) = &session.error {
        return Err(error.clone());
    }
    let permission = session.client.project().permission;
    if !(if session.tracked {
        permission.can_suggest()
    } else {
        permission.can_write()
    }) {
        return Err("This Overleaf account cannot edit the connected document.".into());
    }
    for (path, _, _) in writes {
        reconstruction::require_editable(&session.root, path)?;
        let document = session
            .documents
            .get(*path)
            .ok_or("Open every affected Overleaf document before applying Reader annotations.")?;
        if files::read(&session.root, path)?.revision != document.disk_revision {
            return Err(
                "The source changed outside live editing. Its local contents were not replaced."
                    .into(),
            );
        }
    }
    preflight_documents(&session.documents, writes)?;
    session.account.check()
}

/// The live text of `path` and the text `write_document` saves for this draft, when live
/// editing owns the file. Called under OPERATIONS, which also holds back remote updates,
/// so the write that follows saves exactly this text.
pub(super) fn draft_document(
    uid: &str,
    paper_key: &str,
    path: &str,
    content: &str,
    expected_revision: &str,
) -> Result<Option<(String, String)>> {
    let sessions = sessions()?;
    let Some(document) = sessions
        .as_ref()
        .filter(|session| matches(session, uid, paper_key) && session.error.is_none())
        .and_then(|session| session.documents.get(path))
    else {
        return Ok(None);
    };
    document.live_draft(content, expected_revision).map(Some)
}

/// Called under OPERATIONS by every editor/agent source write.
pub(super) fn write_document(
    _app: &AppHandle,
    uid: &str,
    paper_key: &str,
    path: &str,
    content: &str,
    expected_revision: &str,
) -> Result<Option<EditorFile>> {
    let mut sessions = sessions()?;
    let Some(session) = sessions
        .as_mut()
        .filter(|session| matches(session, uid, paper_key) && session.error.is_none())
    else {
        return Ok(None);
    };
    session.account.check()?;
    let Some(document) = session.documents.get_mut(path) else {
        return Ok(None);
    };
    let permission = session.client.project().permission;
    if !(if session.tracked {
        permission.can_suggest()
    } else {
        permission.can_write()
    }) {
        return Err("This Overleaf account cannot edit the connected document.".into());
    }
    let next = document.draft(content, expected_revision)?;
    let previous = document.state.clone();
    let send = document.edit(&next)?;
    let saved = match session.persist(path) {
        Ok(saved) => saved,
        Err(error) => {
            if let Some(document) = session.documents.get_mut(path) {
                document.state = previous;
            }
            session.fail(error.clone());
            return Err(error);
        }
    };
    if let Some(send) = send {
        if let Err(error) = session.send(path, send) {
            session.fail(error);
            // The local save succeeded. Status reports the failed delivery;
            // returning the saved revision keeps the editor's draft recoverable.
        }
    }
    if let Some(document) = session.documents.get_mut(path) {
        document.remember();
    }
    session.announce();
    Ok(Some(saved))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn document(text: &str) -> Document {
        Document::new("doc".into(), text.into(), 7, digest(text.as_bytes()))
    }
    #[test]
    fn an_agent_write_is_checked_for_passage_marks_as_live_editing_saves_it() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = staged.path();
        let read = "\\documentclass{article}\n\\begin{document}\nA precise scientific observation.\n\nAnother paragraph.\n\nLast paragraph.\n\\end{document}\n";
        fs::write(root.join("main.tex"), read).unwrap();
        project::open(root).unwrap();
        let mut live = document(read);

        // Reconciliation places a highlight after the agent read the file.
        reader_annotations::sync_for_tests(
            root,
            serde_json::json!([{
                "id": "a", "quote": "precise scientific observation", "color": "yellow",
                "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            }]),
        );
        let placed = fs::read_to_string(root.join("main.tex")).unwrap();
        let wrapper = annotation_tex::analyze(&placed, true)
            .unwrap()
            .wrappers
            .remove(0);
        let mark = placed[wrapper.start..wrapper.end].to_string();
        live.edit(&placed).unwrap();
        live.remember();

        // The agent edits another paragraph of the text it read: the saved text keeps the
        // mark, although the draft it sent never had it.
        let edited = read.replace("Last paragraph.", "Last paragraph, edited.");
        let (current, saved) = live.live_draft(&edited, &digest(read.as_bytes())).unwrap();
        assert_eq!(current, placed);
        assert_eq!(
            saved,
            placed.replace("Last paragraph.", "Last paragraph, edited.")
        );
        reader_annotations::require_kept_marks(root, "main.tex", &current, &saved).unwrap();
        assert!(
            reader_annotations::require_kept_marks(root, "main.tex", &current, &edited).is_err()
        );

        // Two writers move the same mark on the same base: the reader into the second
        // paragraph, the agent into the last. Rebased, the saved text has it twice.
        let unmarked = placed.replace(&mark, "precise scientific observation");
        let by_reader = unmarked.replace("Another paragraph.", &format!("Another {mark}."));
        let by_agent = unmarked.replace("Last paragraph.", &format!("Last {mark}."));
        live.edit(&by_reader).unwrap();
        live.remember();
        let (current, saved) = live
            .live_draft(&by_agent, &digest(placed.as_bytes()))
            .unwrap();
        assert_eq!(saved.matches(&mark).count(), 2, "{saved}");
        // Compared with the draft as sent, nothing would look repeated.
        reader_annotations::require_kept_marks(root, "main.tex", &current, &by_agent).unwrap();
        let repeated =
            reader_annotations::require_kept_marks(root, "main.tex", &current, &saved).unwrap_err();
        assert!(repeated.contains("more than once"), "{repeated}");
    }

    #[test]
    fn concurrent_remote_insert_rebases_a_known_unsaved_editor_draft() {
        let mut document = document("alpha beta");
        let revision = digest(b"alpha beta");
        document
            .state
            .remote(&[ot::insert(0, "remote ")], 7)
            .unwrap();
        document.remember();
        assert_eq!(
            document.draft("alpha local beta", &revision).unwrap(),
            "remote alpha local beta"
        );
        assert!(document.draft("stale", "unknown revision").is_err());
    }
    #[test]
    fn stale_unchanged_draft_keeps_remote_text_without_creating_a_local_operation() {
        let mut document = document("Original text.");
        let original = digest(b"Original text.");
        document
            .state
            .remote(&[ot::insert(0, "Remote ")], 7)
            .unwrap();
        document.disk_revision = digest(document.state.text().as_bytes());
        let before = document.disk_revision.clone();
        let rebased = document.draft("Original text.", &original).unwrap();
        assert_eq!(rebased, "Remote Original text.");
        assert!(document.edit(&rebased).unwrap().is_none());
        assert_eq!(digest(document.state.text().as_bytes()), before);
        assert!(document.state.settled());
        let edited = document.draft("Original edited text.", &original).unwrap();
        assert!(document.edit(&edited).unwrap().is_some());
        assert_eq!(document.state.text(), "Remote Original edited text.");
        assert_ne!(digest(document.state.text().as_bytes()), before);
    }
    #[test]
    fn own_echo_and_ack_do_not_duplicate_text_or_advance_twice() {
        let mut document = document("ab");
        let edit = document.state.local("axb").send.unwrap();
        document.state.note_submitted(Some("ours"));
        let echo = RealtimeEvent::DocUpdate {
            doc_id: "doc".into(),
            version: 7,
            ops: edit.ops,
            source: Some("ours".into()),
            suggested_by: None,
        };
        assert!(document.apply_event(&echo, "ours").unwrap().is_none());
        assert!(document
            .apply_event(
                &RealtimeEvent::DocAck {
                    doc_id: "doc".into(),
                    version: 7
                },
                "ours"
            )
            .unwrap()
            .is_none());
        assert_eq!(document.state.text(), "axb");
        assert_eq!(document.state.version(), 8);
        assert!(document.state.settled());
    }
    #[test]
    fn pending_typing_waits_for_ack_and_does_not_become_a_sync_ancestor() {
        let mut document = document("a");
        document.state.local("ab");
        assert!(document.state.local("abc").send.is_none());
        assert_eq!(document.state.server_text(), "a");
        let next = document
            .apply_event(
                &RealtimeEvent::DocAck {
                    doc_id: "doc".into(),
                    version: 7,
                },
                "ours",
            )
            .unwrap()
            .unwrap();
        assert_eq!(next.version, 8);
        assert_eq!(document.state.server_text(), "ab");
        assert_eq!(document.state.text(), "abc");
        assert!(!document.state.settled());
    }
    #[test]
    fn remote_and_local_inserts_converge_before_acknowledgement() {
        let mut document = document("ab");
        document.state.local("aLb");
        document
            .apply_event(
                &RealtimeEvent::DocUpdate {
                    doc_id: "doc".into(),
                    version: 7,
                    ops: vec![ot::insert(1, "R")],
                    source: Some("theirs".into()),
                    suggested_by: None,
                },
                "ours",
            )
            .unwrap();
        assert_eq!(document.state.text(), "aLRb");
        assert_eq!(document.state.server_text(), "aRb");
        document
            .apply_event(
                &RealtimeEvent::DocAck {
                    doc_id: "doc".into(),
                    version: 8,
                },
                "ours",
            )
            .unwrap();
        assert_eq!(document.state.server_text(), "aLRb");
        assert!(document.state.settled());
    }
    #[test]
    fn rejects_missing_versions_and_preserves_known_text() {
        let mut document = document("kept");
        assert!(document
            .apply_event(
                &RealtimeEvent::DocUpdate {
                    doc_id: "doc".into(),
                    version: 9,
                    ops: vec![ot::insert(0, "wrong")],
                    source: None,
                    suggested_by: None
                },
                "ours"
            )
            .is_err());
        assert_eq!(document.state.text(), "kept");
        assert_eq!(document.state.version(), 7);
    }
    #[test]
    fn revision_history_expires_without_accepting_arbitrary_stale_writes() {
        let mut document = document("first");
        let first = digest(b"first");
        for text in ["second", "third", "fourth", "fifth"] {
            document.state.local(text);
            document.remember();
        }
        assert!(document.draft("old draft", &first).is_err());
        assert_eq!(document.revisions.len(), 4);
    }
    #[test]
    fn supplementary_characters_are_never_silently_replaced_by_live_save() {
        let mut document = document("equation: ");
        assert!(document.edit("equation: 𝛼").is_err());
        assert_eq!(document.state.text(), "equation: ");
        assert!(document.state.settled());
        assert!(document.edit("equation: \\alpha").unwrap().is_some());
        assert_eq!(document.state.text(), "equation: \\alpha");
    }
    #[test]
    fn annotation_batch_rejection_preserves_support_and_supplementary_passage() {
        let support = "\\def\\PaperTokPassage#1#2{#2}\n";
        let passage = format!(
            "\\PaperTokPassage{{{}}}{{𝛼 remains visible.}}\n",
            "a".repeat(64)
        );
        let mut documents: BTreeMap<String, Document> = BTreeMap::from([
            ("support.tex".into(), document(support)),
            ("main.tex".into(), document(&passage)),
        ]);
        let support_revision = digest(support.as_bytes());
        let passage_revision = digest(passage.as_bytes());
        let writes = [
            (
                "support.tex",
                "% no annotations\n",
                support_revision.as_str(),
            ),
            (
                "main.tex",
                "𝛼 remains visible.\n",
                passage_revision.as_str(),
            ),
        ];
        let mut sends = 0;
        let result: Result<()> = (|| {
            preflight_documents(&documents, &writes)?;
            for (path, content, expected) in &writes {
                let document = documents.get_mut(*path).unwrap();
                let next = document.draft(content, expected)?;
                if document.edit(&next)?.is_some() {
                    sends += 1;
                }
            }
            Ok(())
        })();
        assert!(result.unwrap_err().contains("supplementary Unicode"));
        assert_eq!(documents["support.tex"].state.text(), support);
        assert_eq!(documents["main.tex"].state.text(), passage);
        assert_eq!(sends, 0);
        assert!(documents.values().all(|document| document.state.settled()));
    }
    #[test]
    fn annotation_preflight_simulates_ordered_edits_without_changing_live_state() {
        let documents = BTreeMap::from([("main.tex".into(), document("first"))]);
        let first = digest(b"first");
        let second = digest(b"second");
        preflight_documents(
            &documents,
            &[
                ("main.tex", "second", &first),
                ("main.tex", "third", &second),
            ],
        )
        .unwrap();
        let document = &documents["main.tex"];
        assert_eq!(document.state.text(), "first");
        assert_eq!(document.state.server_text(), "first");
        assert_eq!(document.disk_revision, first);
        assert_eq!(document.revisions.len(), 1);
        assert!(document.state.settled());
    }
    #[test]
    fn annotation_preflight_preserves_pending_user_edits() {
        let mut pending = document("original");
        pending.edit("original with a local draft").unwrap();
        pending.remember();
        pending.disk_revision = digest(pending.state.text().as_bytes());
        let documents = BTreeMap::from([
            ("support.tex".into(), document("support")),
            ("main.tex".into(), pending),
        ]);
        let revision = digest(b"support");
        let error = preflight_documents(
            &documents,
            &[
                ("support.tex", "updated support", &revision),
                (
                    "main.tex",
                    "new annotation",
                    &documents["main.tex"].disk_revision,
                ),
            ],
        )
        .unwrap_err();
        assert!(error.contains("pending Overleaf edits"));
        assert_eq!(documents["support.tex"].state.text(), "support");
        assert!(documents["support.tex"].state.settled());
        assert_eq!(
            documents["main.tex"].state.text(),
            "original with a local draft"
        );
        assert_eq!(documents["main.tex"].state.server_text(), "original");
        assert!(documents["main.tex"].state.waiting());
    }
    #[test]
    fn annotation_preflight_rejects_stale_unjoined_and_invalid_later_edits() {
        let documents = BTreeMap::from([
            ("support.tex".into(), document("support")),
            ("main.tex".into(), document("source")),
        ]);
        let support_revision = digest(b"support");
        let source_revision = digest(b"source");
        for later in [
            ("main.tex", "annotation", "stale revision"),
            ("unjoined.tex", "annotation", source_revision.as_str()),
            ("main.tex", "invalid\0source", source_revision.as_str()),
        ] {
            assert!(preflight_documents(
                &documents,
                &[("support.tex", "updated support", &support_revision), later],
            )
            .is_err());
            assert_eq!(documents["support.tex"].state.text(), "support");
            assert_eq!(documents["main.tex"].state.text(), "source");
            assert!(documents.values().all(|document| document.state.settled()));
        }
    }
    #[test]
    fn rejected_queued_update_stops_live_delivery_without_acknowledging_the_draft() {
        let mut document = document("original");
        document.edit("original with local edits").unwrap();
        document.state.note_submitted(Some("ours"));
        // Overleaf may identify the rejected doc or omit its id. Neither
        // response proves that the queued operation reached the document.
        for doc_id in ["doc", ""] {
            let failure = connection_error(&RealtimeEvent::OtError {
                doc_id: doc_id.into(),
                message: "Document hash mismatch".into(),
            })
            .expect("A rejected update must stop the live session");
            assert!(failure.contains("Document hash mismatch"));
        }
        assert_eq!(document.state.text(), "original with local edits");
        assert_eq!(document.state.server_text(), "original");
        assert_eq!(document.state.version(), 7);
        assert!(document.state.waiting());
        assert!(connection_error(&RealtimeEvent::DocAck {
            doc_id: "doc".into(),
            version: 7
        })
        .is_none());
    }
}
