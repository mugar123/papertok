//! The tools that let the reader's agent write a version of the paper. They work on a staged
//! copy of its LaTeX (`editor/reader-staging.rs`) for the account, paper and chat captured when
//! the turn starts, so nothing here changes the paper's own source, My version or Original:
//! `offer_reader_version` records an offer, and only the reader's acceptance publishes it.

use super::{
    contract::AgentPaperContext,
    transform_job::{
        Job, Phase, Refused, Source, Status, Task, Text, Worker, GLOSSARY_TERMS, INSTRUCTION_CHARS,
        LANGUAGE_CHARS, MAX_PARTS, TERM_CHARS,
    },
    transform_units::scan,
};
use crate::{
    editor::{
        self,
        reader_staging::{
            self, Base, ChangedFile, Opened, PdfCropRequest, Request, Staged, StagedFile, Write,
        },
        Build, EditorFile, MarkProblem, Session, TexEngine,
    },
    AppHandle,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
    },
    time::{Duration, Instant},
};

const OPEN: &str = "editor_open";
const READ: &str = "editor_read_file";
const WRITE: &str = "editor_write_file";
const REPLACE_TEXT: &str = "editor_replace_text";
const REPLACE_LINES: &str = "editor_replace_lines";
const READ_PDF_PAGE: &str = "editor_read_pdf_page";
const CROP_PDF_FIGURE: &str = "editor_crop_pdf_figure";
const BUILD: &str = "editor_build";
const TRANSFORM: &str = "transform_paper";
const STATUS: &str = "transform_status";
/// Records the version the turn prepared as an offer the reader may add to the Reader
/// (src/utils/reader-version.ts).
pub(crate) const OFFER_TOOL: &str = "offer_reader_version";
const NAMES: [&str; 11] = [
    OPEN,
    READ,
    WRITE,
    REPLACE_TEXT,
    REPLACE_LINES,
    READ_PDF_PAGE,
    CROP_PDF_FIGURE,
    BUILD,
    TRANSFORM,
    STATUS,
    OFFER_TOOL,
];

/// One text of an edit, or one line of a file.
const TEXT_BYTES: usize = 64 * 1024;
const PAGE_BYTES: usize = 32 * 1024;
const PAGE_LINES: usize = 400;
const MAX_LINES: usize = 2_000;
const LISTED_FILES: usize = 500;
const LISTED_CHANGES: usize = 100;
const LISTED_KEPT: usize = 40;
/// One list of an answer, whose paths can be long. The chat keeps an answer of up to 64 KB, with
/// its body twice (`RESULT_BYTES` in `adapter.rs`).
const LISTED_BYTES: usize = 24 * 1024;
const LOG_BYTES: usize = 16 * 1024;
const ERROR_CHARS: usize = 2_000;
/// Editor calls in one answer. Whole-paper translations took about 9 s a call (measured
/// 2026-12-09), so these fill about 45 minutes of the editing hour.
const CALLS_PER_TURN: usize = 300;
/// The first build and three repairs.
const BUILDS_PER_TURN: usize = 4;
/// A whole-paper job runs many sessions of the reader's agent; the second one is for a retry.
const TRANSFORMS_PER_TURN: usize = 2;
/// The first copy of the source and three new ones. Each can download every figure again.
const COPIES_PER_TURN: usize = 4;
/// Refused offers in one answer. Each can hold the compiler while it converts the version.
const REFUSED_OFFERS_PER_TURN: usize = 8;
const STATUS_WAIT: Duration = Duration::from_secs(20);

const KINDS: [&str; 3] = ["translation", "explanation", "rewrite"];
const TITLE_CHARS: usize = 120;
const SECTION_CHARS: usize = 120;
const MARKDOWN_BYTES: usize = 400_000;
/// JSON can write one byte of text as six.
const ESCAPED: usize = 6;
/// What a request says besides its texts.
const ENVELOPE_BYTES: usize = 64 * 1024;
pub(crate) const OFFER_REQUEST_BYTES: usize = ESCAPED * MARKDOWN_BYTES + ENVELOPE_BYTES;
const EDIT_REQUEST_BYTES: usize = ESCAPED * 2 * TEXT_BYTES + ENVELOPE_BYTES;

const TURN_ENDED: &str = "This answer has ended, so nothing was done.";

/// The chat a staged version belongs to: its account, project, thread and paper.
pub(crate) fn chat_key(parts: [&str; 4]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        // The lengths keep two chats apart whose parts only join alike.
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    let digest = digest.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether `name` is one of the editor's tools, which only an editor turn may call.
pub(super) fn is_tool(name: &str) -> bool {
    NAMES.contains(&name)
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long a call of `tool` may be. Every other call stays within the server's own limit.
pub(super) fn request_bytes(tool: &str) -> usize {
    match tool {
        WRITE | REPLACE_TEXT | REPLACE_LINES => EDIT_REQUEST_BYTES,
        OFFER_TOOL => OFFER_REQUEST_BYTES,
        _ => ENVELOPE_BYTES,
    }
}

// ─── Arguments ───

#[derive(Debug, Deserialize)]
#[serde(tag = "tool", content = "arguments")]
enum Call {
    #[serde(rename = "editor_open")]
    Open(Open),
    #[serde(rename = "editor_read_file")]
    Read(Read),
    #[serde(rename = "editor_write_file")]
    Write(WriteFile),
    #[serde(rename = "editor_replace_text")]
    ReplaceText(ReplaceText),
    #[serde(rename = "editor_replace_lines")]
    ReplaceLines(ReplaceLines),
    #[serde(rename = "editor_read_pdf_page")]
    ReadPdfPage(ReadPdfPage),
    #[serde(rename = "editor_crop_pdf_figure")]
    CropPdfFigure(CropPdfFigure),
    #[serde(rename = "editor_build")]
    Build(BuildFile),
    #[serde(rename = "transform_paper")]
    Transform(Transform),
    #[serde(rename = "transform_status")]
    Status(Nothing),
    #[serde(skip)]
    Offer(Offer),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Nothing {}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct Open {
    show_editor: bool,
    restart: bool,
    continue_offered: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BuildFile {
    root_file: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    path: String,
    start_line: Option<usize>,
    line_count: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteFile {
    path: String,
    content: String,
    expected_revision: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceText {
    path: String,
    old_text: String,
    new_text: String,
    expected_revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceLines {
    path: String,
    start_line: usize,
    end_line: usize,
    new_text: String,
    expected_revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadPdfPage {
    page: u32,
    #[serde(default = "default_true")]
    grid: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CropPdfFigure {
    page: u32,
    x1: u32,
    y1: u32,
    x2: u32,
    y2: u32,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transform {
    instruction: String,
    language: Option<String>,
    #[serde(default)]
    glossary: Vec<Term>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Term {
    source: String,
    target: String,
}

#[derive(Debug, PartialEq)]
struct Offer {
    kind: &'static str,
    title: String,
    section: Option<String>,
    /// The version's text is also shown in chat, so the reader can keep it there.
    in_chat: bool,
}

fn parse(tool: &str, value: &Value) -> Result<Call, String> {
    let empty = Map::new();
    let arguments = match value {
        Value::Object(arguments) => arguments,
        Value::Null => &empty,
        _ => return Err("The arguments must be an object.".into()),
    };
    if tool == OFFER_TOOL {
        return parse_offer(arguments).map(Call::Offer);
    }
    let call = serde_json::from_value(json!({"tool": tool, "arguments": arguments}));
    let call: Call = call.map_err(|error| {
        format!(
            "Use only the fields in the tool's schema: {}.",
            bounded(&error.to_string(), 300)
        )
    })?;
    check(&call)?;
    Ok(call)
}

fn check(call: &Call) -> Result<(), String> {
    let (path, revision, texts): (Option<&str>, Option<&str>, Vec<&str>) = match call {
        Call::Open(_) | Call::Status(_) | Call::Offer(_) => return Ok(()),
        Call::ReadPdfPage(read) => {
            if read.page == 0 {
                return Err("page counts from 1.".into());
            }
            return Ok(());
        }
        Call::CropPdfFigure(crop) => {
            if crop.page == 0 {
                return Err("page counts from 1.".into());
            }
            if crop.x2 > 1000 || crop.y2 > 1000 || crop.x1 >= crop.x2 || crop.y1 >= crop.y2 {
                return Err(
                    "x1, y1, x2, y2 must satisfy 0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000."
                        .into(),
                );
            }
            if crop.id.trim().is_empty() || crop.id.len() > 100 || crop.id.contains('\0') {
                return Err("id must name the figure file (1–96 safe ASCII characters).".into());
            }
            return Ok(());
        }
        Call::Build(build) => (build.root_file.as_deref(), None, vec![]),
        Call::Read(read) => {
            if read.start_line == Some(0)
                || read
                    .line_count
                    .is_some_and(|lines| !(1..=MAX_LINES).contains(&lines))
            {
                return Err(format!(
                    "startLine counts from 1 and lineCount goes from 1 to {MAX_LINES}."
                ));
            }
            (Some(&read.path), None, vec![])
        }
        Call::Write(write) => (
            Some(&write.path),
            write.expected_revision.as_deref(),
            vec![&write.content],
        ),
        Call::ReplaceText(edit) => {
            if edit.old_text.is_empty() {
                return Err("oldText must not be empty.".into());
            }
            (
                Some(&edit.path),
                Some(&edit.expected_revision),
                vec![&edit.old_text, &edit.new_text],
            )
        }
        Call::ReplaceLines(edit) => (
            Some(&edit.path),
            Some(&edit.expected_revision),
            vec![&edit.new_text],
        ),
        Call::Transform(transform) => return check_transform(transform),
    };
    if path.is_some_and(|path| !is_relative(path)) {
        return Err(
            "path must name a file inside this paper's source, as editor_open lists it.".into(),
        );
    }
    if revision.is_some_and(|revision| {
        revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err(
            "expectedRevision must be the revision of the file's latest read or saved edit.".into(),
        );
    }
    if texts.iter().any(|text| text.len() > TEXT_BYTES) {
        return Err(format!(
            "Each text can have at most {TEXT_BYTES} bytes. Make the change in several edits."
        ));
    }
    if texts.iter().any(|text| text.contains('\0')) {
        return Err("The text contains a NUL character.".into());
    }
    Ok(())
}

fn is_relative(path: &str) -> bool {
    (1..=1024).contains(&path.len())
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && !path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
}

fn check_transform(transform: &Transform) -> Result<(), String> {
    let within = |text: &str, limit| !text.trim().is_empty() && text.chars().count() <= limit;
    if !within(&transform.instruction, INSTRUCTION_CHARS) {
        return Err(format!(
            "instruction says what to do to the whole paper, in at most {INSTRUCTION_CHARS} characters."
        ));
    }
    if let Some(language) = &transform.language {
        if !within(language, LANGUAGE_CHARS) {
            return Err(format!(
                "language is the name of the translation's language, in at most {LANGUAGE_CHARS} characters. Omit it when the text stays in its own."
            ));
        }
    }
    if transform.glossary.len() > GLOSSARY_TERMS
        || !transform
            .glossary
            .iter()
            .all(|term| within(&term.source, TERM_CHARS) && within(&term.target, TERM_CHARS))
    {
        return Err(format!(
            "glossary has at most {GLOSSARY_TERMS} terms, each with a source and a target of at most {TERM_CHARS} characters."
        ));
    }
    Ok(())
}

fn parse_offer(arguments: &Map<String, Value>) -> Result<Offer, String> {
    const FIELDS: [&str; 4] = ["kind", "title", "section", "markdown"];
    if let Some(unknown) = arguments.keys().find(|key| !FIELDS.contains(&key.as_str())) {
        return Err(format!("Unknown argument `{}`.", bounded(unknown, 80)));
    }
    let kind = arguments
        .get("kind")
        .and_then(Value::as_str)
        .and_then(|kind| KINDS.into_iter().find(|candidate| *candidate == kind))
        .ok_or_else(|| format!("`kind` must be one of {}.", KINDS.join(", ")))?;
    let markdown = arguments.get("markdown").filter(|value| !value.is_null());
    match (kind, markdown) {
        ("explanation", None) => {
            return Err("markdown is required for an explanation: its complete text.".into())
        }
        ("translation", Some(_)) => {
            return Err("Omit markdown for a translation: the edited source is the version.".into())
        }
        (_, Some(markdown))
            if markdown.as_str().is_none_or(|markdown| {
                markdown.trim().is_empty()
                    || markdown.contains('\0')
                    || markdown.len() > MARKDOWN_BYTES
            }) =>
        {
            return Err(
                "markdown must be nonblank, contain no NUL and fit within 400,000 UTF-8 bytes."
                    .into(),
            );
        }
        _ => {}
    }
    let line = |field: &str, limit| {
        let text = super::annotations::text_field(arguments, field, limit)?;
        match text.filter(|text| text.chars().any(char::is_control)) {
            Some(_) => Err(format!("`{field}` must be on one line.")),
            None => super::annotations::text_field(arguments, field, limit),
        }
    };
    Ok(Offer {
        kind,
        title: line("title", TITLE_CHARS)?
            .ok_or("`title` is required: a short name for the version, on one line.")?,
        section: line("section", SECTION_CHARS)?,
        in_chat: markdown.is_some(),
    })
}

/// Whether `arguments` are those of an offer, whose markdown the chat keeps whole.
pub(super) fn is_offer(arguments: &Value) -> bool {
    parse(OFFER_TOOL, arguments).is_ok()
}

/// What the chat keeps of an edit's arguments: nothing replays its text, which can be long.
pub(super) fn summarized(tool: &str, arguments: &Value) -> Option<Value> {
    let texts: &[(&str, &str)] = match tool {
        WRITE => &[("content", "contentBytes")],
        REPLACE_TEXT => &[("oldText", "oldTextBytes"), ("newText", "newTextBytes")],
        REPLACE_LINES => &[("newText", "newTextBytes")],
        _ => return None,
    };
    let mut summary = Map::new();
    if let Some(path) = arguments["path"].as_str() {
        summary.insert("path".into(), json!(bounded(path, 1024)));
    }
    for field in ["startLine", "endLine"] {
        if let Some(line) = arguments[field].as_u64() {
            summary.insert(field.into(), json!(line));
        }
    }
    for (field, size) in texts {
        if let Some(text) = arguments[field].as_str() {
            summary.insert((*size).into(), json!(text.len()));
        }
    }
    Some(Value::Object(summary))
}

// ─── The turn's access ───

/// Where a turn's versions come from.
pub(super) trait Desk: Send + Sync + 'static {
    fn session(&self) -> Result<&Session, String>;
    /// See `reader_staging::open`.
    fn open(
        &self,
        restart: bool,
        continue_offered: bool,
        stop: &dyn Fn() -> bool,
    ) -> Result<Option<Opened>, String>;
    /// How the reader's highlights sit in the paper's own source.
    fn highlights(&self) -> Result<Value, String>;
    /// Tells the webview that the source is open.
    fn opened(&self, show_editor: bool) -> Result<(), String>;
    /// Whether this paper has prepared PDF pages available for `editor_read_pdf_page` / `editor_crop_pdf_figure`.
    fn pdf_tools(&self) -> bool {
        false
    }
}

struct PaperDesk {
    app: AppHandle,
    uid: String,
    paper_key: String,
    arxiv_id: Option<String>,
    source_id: Option<String>,
    reader_source: Option<reader_staging::ReaderSource>,
    chat: String,
    session: Result<Session, String>,
}

impl Desk for PaperDesk {
    fn session(&self) -> Result<&Session, String> {
        self.session.as_ref().map_err(Clone::clone)
    }

    fn open(
        &self,
        restart: bool,
        continue_offered: bool,
        stop: &dyn Fn() -> bool,
    ) -> Result<Option<Opened>, String> {
        let request = Request {
            chat: self.chat.clone(),
            restart,
            continue_offered,
            arxiv_id: self.arxiv_id.clone(),
            source_id: self.source_id.clone(),
            reader_source: self.reader_source.clone(),
        };
        reader_staging::open(&self.app, self.session()?, &self.paper_key, request, stop)
    }

    fn highlights(&self) -> Result<Value, String> {
        let state = editor::reader_annotations_state_with_session(
            &self.app,
            self.session()?,
            &self.paper_key,
        )?;
        Ok(json!({
            "annotations": state.annotations,
            "revision": state.revision,
            "hasVerifiedSnapshot": state.has_verified_snapshot,
            "reconciliationError": state.reconciliation_error,
        }))
    }

    fn opened(&self, show_editor: bool) -> Result<(), String> {
        self.app
            .emit(
                "editor-project-opened",
                json!({"uid": self.uid, "paperKey": self.paper_key, "sourceId": self.source_id, "showEditor": show_editor}),
            )
            .map_err(|_| "The source opened, but the Editor could not be told.".into())
    }

    fn pdf_tools(&self) -> bool {
        self.source_id.is_none()
            && editor::is_pdf_reconstruction(&self.app, &self.uid, &self.paper_key)
    }
}

type StartWorker = dyn Fn() -> Result<Box<dyn Worker>, &'static str> + Send + Sync;

#[derive(Default)]
struct State {
    staged: Option<Staged>,
    offered: bool,
    /// The version compiled as it is now.
    built: bool,
    transforms: usize,
    copies: usize,
    refused_offers: usize,
}

/// One turn's editor tools.
pub(crate) struct Access {
    desk: Arc<dyn Desk>,
    /// Held while a tool works on the version, so its calls run one after another and
    /// `revoke` can wait for the last one.
    state: Mutex<State>,
    /// Apart from `state`: ending the turn cancels the job while a call may still hold it.
    job: Mutex<Option<Arc<Job>>>,
    /// The paper's title and how to start a session of the reader's agent.
    worker: OnceLock<(String, Box<StartWorker>)>,
    ended: Arc<AtomicBool>,
    calls: AtomicUsize,
    builds: AtomicUsize,
    /// When the answer began, for the time each receipt says is left.
    opened: Instant,
}

/// The editor of one paper for a turn of `uid`. `chat` names the chat whose unfinished version
/// the turn goes on with.
pub(crate) fn for_paper(
    app: AppHandle,
    uid: String,
    paper: &AgentPaperContext,
    chat: String,
) -> Arc<Access> {
    Access::new(PaperDesk {
        session: editor::session(&uid),
        app,
        uid,
        paper_key: paper.key.clone(),
        arxiv_id: paper.arxiv_id.clone(),
        source_id: paper.source_id.clone(),
        reader_source: paper.reader_source.clone(),
        chat,
    })
}

struct ToolReply {
    body: Value,
    image_png: Option<String>,
}

impl ToolReply {
    fn json(body: Value) -> Self {
        Self {
            body,
            image_png: None,
        }
    }
}

fn refused(status: &str, message: &str) -> Value {
    json!({"status": status, "message": message})
}

/// A refusal of the version's store, in its own words.
fn failed(message: String) -> Value {
    let status = match message.as_str() {
        reader_staging::STALE => "stale_revision",
        reader_staging::PAPER_CHANGED => "paper_changed",
        _ => "error",
    };
    refused(status, &message)
}

fn bounded(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

impl Access {
    pub(super) fn new(desk: impl Desk) -> Arc<Self> {
        Arc::new(Self {
            desk: Arc::new(desk),
            state: Mutex::default(),
            job: Mutex::default(),
            worker: OnceLock::new(),
            ended: Arc::default(),
            calls: AtomicUsize::new(CALLS_PER_TURN),
            builds: AtomicUsize::new(BUILDS_PER_TURN),
            opened: Instant::now(),
        })
    }

    /// Lets the turn rewrite the whole paper with sessions that `worker` starts.
    pub(super) fn enable_transform(
        &self,
        title: String,
        worker: impl Fn() -> Result<Box<dyn Worker>, &'static str> + Send + Sync + 'static,
    ) {
        // The runner enables it once, before the agent starts.
        let _ = self.worker.set((title, Box::new(worker)));
    }

    pub(super) fn tool_names(&self) -> impl Iterator<Item = &'static str> + '_ {
        let has_pdf = self.desk.pdf_tools();
        NAMES.into_iter().filter(move |name| {
            (self.worker.get().is_some() || !matches!(*name, TRANSFORM | STATUS))
                && (has_pdf || !matches!(*name, READ_PDF_PAGE | CROP_PDF_FIGURE))
        })
    }

    /// Ends the turn's work without waiting for a call still running, which gives up soon. The
    /// version stays for the chat's next answer.
    pub(super) fn end(&self) {
        self.ended.store(true, Ordering::SeqCst);
        let job = locked(&self.job).clone();
        if let Some(job) = job {
            job.cancel();
        }
    }

    /// Ends the turn and waits for a call still running.
    pub(super) fn revoke(&self) {
        self.end();
        drop(locked(&self.state));
    }

    fn check_running(&self) -> Result<(), Value> {
        if self.ended.load(Ordering::SeqCst) {
            return Err(refused("turn_ended", TURN_ENDED));
        }
        Ok(())
    }

    /// Minutes left of the hour an editing answer gets, counted from its start. Until the answer
    /// starts an edit, a build or a transformation, the turn runner ends it after ten minutes
    /// instead.
    fn minutes_left(&self) -> u64 {
        super::turn::EDITING_TURN_LIMIT
            .saturating_sub(self.opened.elapsed())
            .as_secs()
            / 60
    }

    pub(super) fn call(&self, tool: &str, arguments: &Value) -> Value {
        let answer = self.run(tool, arguments);
        let is_error = answer.is_err();
        let (mut body, image_png) = match answer {
            Ok(reply) => (reply.body, reply.image_png),
            Err(refusal) => (refusal, None),
        };
        body["editorBudget"] = json!({
            "remainingCalls": self.calls.load(Ordering::SeqCst),
            "callLimit": CALLS_PER_TURN,
            "remainingBuilds": self.builds.load(Ordering::SeqCst),
            "buildLimit": BUILDS_PER_TURN,
            "minutesLeft": self.minutes_left(),
            "textBytesPerField": TEXT_BYTES,
        });
        let mut content = vec![json!({"type": "text", "text": body.to_string()})];
        if let Some(data) = image_png {
            content.push(json!({"type": "image", "data": data, "mimeType": "image/png"}));
            // Omit `structuredContent` when returning an image: Codex 0.180.0 forwards only
            // `structuredContent` JSON to the model when both are present, dropping `content`
            // image blocks. All adapters and `toolAnswer` parse the JSON text block cleanly.
            json!({
                "content": content,
                "isError": is_error,
            })
        } else {
            json!({
                "content": content,
                "structuredContent": body,
                "isError": is_error,
            })
        }
    }

    fn run(&self, tool: &str, arguments: &Value) -> Result<ToolReply, Value> {
        let call =
            parse(tool, arguments).map_err(|message| refused("invalid_arguments", &message))?;
        self.check_running()?;
        // An answer that used its calls can still offer the work they did.
        if !matches!(call, Call::Offer(_)) {
            self.calls
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |left| left.checked_sub(1))
                .map_err(|_| refused("call_limit", "This answer has used all its editor calls. The copy keeps the saved work: offer it if it is complete; otherwise tell the reader what remains and ask them to reply “continue”."))?;
        }
        let answer = if matches!(call, Call::Status(_)) {
            self.transform_status().map(ToolReply::json)
        } else {
            let mut state = locked(&self.state);
            self.check_running()?;
            self.perform(&mut state, call)
        };
        // Work that the end of the turn cut short says so, not how it stopped.
        answer.map_err(|refusal| self.check_running().err().unwrap_or(refusal))
    }

    fn perform(&self, state: &mut State, call: Call) -> Result<ToolReply, Value> {
        match call {
            Call::Open(open) => self.open(state, &open).map(ToolReply::json),
            Call::Read(read) => {
                let staged = version(state)?;
                let lease = self.desk.session().map_err(failed)?;
                let file = staged.read(lease, &read.path).map_err(failed)?;
                let (start, count) = (
                    read.start_line.unwrap_or(1),
                    read.line_count.unwrap_or(PAGE_LINES),
                );
                page(&file, start, count)
                    .map(ToolReply::json)
                    .map_err(failed)
            }
            Call::Write(edit) => {
                let expected = edit.expected_revision.as_deref();
                self.save(state, &edit.path, expected, |_| Ok(edit.content.clone()))
                    .map(ToolReply::json)
            }
            Call::ReplaceText(edit) => self
                .save(state, &edit.path, Some(&edit.expected_revision), |file| {
                    replace_text(file, &edit.old_text, &edit.new_text)
                })
                .map(ToolReply::json),
            Call::ReplaceLines(edit) => self
                .save(state, &edit.path, Some(&edit.expected_revision), |file| {
                    replace_lines(file, edit.start_line, edit.end_line, &edit.new_text)
                })
                .map(ToolReply::json),
            Call::ReadPdfPage(read) => self.read_pdf_page(state, &read),
            Call::CropPdfFigure(crop) => self.crop_pdf_figure(state, &crop),
            Call::Build(build) => self
                .build(state, build.root_file.as_deref())
                .map(ToolReply::json),
            Call::Transform(transform) => self.transform(state, transform).map(ToolReply::json),
            Call::Status(_) => self.transform_status().map(ToolReply::json),
            Call::Offer(offer) => self.offer(state, offer).map(ToolReply::json),
        }
    }

    fn read_pdf_page(&self, state: &State, read: &ReadPdfPage) -> Result<ToolReply, Value> {
        let staged = version(state)?;
        let lease = self.desk.session().map_err(failed)?;
        let page = staged
            .read_pdf_page(lease, read.page, read.grid)
            .map_err(failed)?;
        let next_page = (page.page < page.page_end).then_some(page.page + 1);
        let remaining_pages = page.page_end.saturating_sub(page.page);
        let body = json!({
            "status": "ok",
            "page": page.page,
            "pageStart": page.page_start,
            "pageEnd": page.page_end,
            "totalPages": page.total_pages,
            "nextPage": next_page,
            "remainingPages": remaining_pages,
            "width": page.width,
            "height": page.height,
            "scannedLikely": page.scanned_likely,
            "gridOverlay": read.grid,
            "text": page.text,
        });
        Ok(ToolReply {
            body,
            image_png: Some(page.preview_png_base64),
        })
    }

    fn crop_pdf_figure(&self, state: &mut State, crop: &CropPdfFigure) -> Result<ToolReply, Value> {
        self.check_unlocked(state)?;
        let staged = version(state)?;
        let lease = self.desk.session().map_err(failed)?;
        let saved = staged
            .crop_pdf_figure(
                lease,
                &PdfCropRequest {
                    page: crop.page,
                    x1: crop.x1,
                    y1: crop.y1,
                    x2: crop.x2,
                    y2: crop.y2,
                    id: crop.id.clone(),
                },
            )
            .map_err(failed)?;
        state.built = false;
        let body = json!({
            "status": "cropped",
            "path": saved.path,
            "page": crop.page,
            "width": saved.width,
            "height": saved.height,
            "bytes": saved.bytes,
            "sha256": saved.sha256,
            "message": "Inspect the returned cropped image. If any axis label, legend or edge is clipped, call editor_crop_pdf_figure again with the same id and adjusted coordinates.",
        });
        Ok(ToolReply {
            body,
            image_png: Some(saved.preview_png_base64),
        })
    }

    /// Refuses a change to the version while a job rewrites it or once the turn offered it.
    fn check_unlocked(&self, state: &State) -> Result<(), Value> {
        if state.offered {
            return Err(refused(
                "version_offered",
                "This answer already offered its version, which stays as the reader was offered it. End the answer.",
            ));
        }
        if locked(&self.job)
            .as_ref()
            .is_some_and(|job| job.is_running())
        {
            return Err(refused(
                "busy",
                "The whole paper is being rewritten. Call transform_status until it is done.",
            ));
        }
        Ok(())
    }

    fn open(&self, state: &mut State, open: &Open) -> Result<Value, Value> {
        self.check_unlocked(state)?;
        if state.copies == COPIES_PER_TURN {
            return Err(refused("open_limit", &format!("This answer already started {COPIES_PER_TURN} copies of the paper's source, the most it can. Go on with the one that is open. If none is, tell the reader what stopped you and answer in the chat as far as possible.")));
        }
        let stop = || self.ended.load(Ordering::SeqCst);
        let opened = self.desk.open(open.restart, open.continue_offered, &stop);
        // One that fails can have copied and downloaded as much as one that opens.
        if !matches!(&opened, Ok(Some(opened)) if opened.continued) {
            state.copies += 1;
        }
        let opened = opened
            .map_err(failed)?
            .ok_or_else(|| refused("no_source", "This paper has no LaTeX source here, and PaperTok has no complete text to write one from. Tell the reader that no version can be made; they can import the source in Editor. Answer in the chat as far as the paper's text allows."))?;
        let staged = opened.staged;
        // It may have taken the place of the copy the tools had, so they have none until this
        // one is ready.
        let known = state.staged.take();
        state.built = false;
        if known.is_none_or(|known| known.id() != staged.id()) {
            *locked(&self.job) = None;
        }
        let lease = self.desk.session().map_err(failed)?;
        let mut message = Vec::new();
        match staged.check_annotations(lease) {
            // The offer refuses what the edits of the copy did to the marks.
            Ok(_) | Err(MarkProblem::Version(_)) => {}
            Err(MarkProblem::Reader(problem)) => {
                return Err(refused("reader_annotations", &format!("{problem} This is about the reader's highlights in the paper's own source. No edit of a copy corrects it, and no version of this source can be added while it lasts. Call editor_open once more, in case it has just been settled. If it answers the same, tell the reader what to do and answer in the chat as far as possible.")));
            }
            Err(MarkProblem::Paper(problem)) => message.push(format!("{problem} The paper's own source already had this problem. The version can be offered only if your edits correct it.")),
            Err(MarkProblem::Other(problem)) => return Err(failed(problem)),
        }
        let mut files = staged.files(lease).map_err(failed)?;
        let total = files.len();
        // Text first, so a paper with many figures still lists all of what can be edited.
        files.sort_by_key(|file| !file.text);
        files.truncate(LISTED_FILES);
        let (base, description) = match staged.base() {
            Base::Project { .. } => ("project", "The paper's LaTeX source."),
            Base::Version { .. } => ("version", "The LaTeX of the reader's version."),
            Base::Generated { .. } => (
                "generated",
                "LaTeX generated from the Reader's text, because the paper has no LaTeX source that can be used.",
            ),
        };
        let mut answer = json!({
            "status": "opened",
            "stagingId": staged.id(),
            "base": base,
            "baseDescription": description,
            "rootFile": staged.base().root_file(),
            "files": files,
            "continued": opened.continued,
        });
        if total > LISTED_FILES {
            answer["filesOmitted"] = json!(total - LISTED_FILES);
        }
        if opened.continued {
            message.push("This copy holds the unfinished work of this chat: read changedFiles and do only what remains.".to_owned());
        } else if matches!(staged.base(), Base::Project { .. }) {
            answer["readerAnnotations"] = self.desk.highlights().map_err(failed)?;
        }
        if opened.left_unfinished {
            message.push("This chat had an unfinished copy of another source, or of an earlier state of this one. This copy starts without that work: say so to the reader if the request counted on it.".to_owned());
        }
        let changed = staged.changed_files(lease).map_err(failed)?;
        list_changes(&mut answer, &changed);
        if let Some(title) = opened.previous_offer {
            message.push("previousOffer is a version this chat offered and the reader did not add. If the request builds on it, call editor_open with continueOffered: true before you edit.".into());
            answer["previousOffer"] = json!({"title": title});
        }
        if !opened.missing_figures.is_empty() {
            message.push("The figures in missingFigures could not be downloaded, so the source says [Figure unavailable in LaTeX] in their place. Tell the reader.".into());
            answer["missingFigures"] = json!(opened.missing_figures);
        }
        if let Some(pdf) = staged.pdf_summary(lease).map_err(failed)? {
            answer["pdfReconstruction"] = json!({
                "totalPages": pdf.total_pages,
                "pageStart": pdf.page_start,
                "pageEnd": pdf.page_end,
                "scannedLikely": pdf.scanned_likely,
                "croppedFigures": pdf.cropped_figures,
            });
            message.push("This is a PDF reconstruction project: inspect pages with editor_read_pdf_page and crop figures into figures/<id>.png with editor_crop_pdf_figure.".into());
        }
        if open.show_editor {
            message.push(
                "The Editor tab shows the reader's own source, without the changes of this copy."
                    .into(),
            );
        }
        if !message.is_empty() {
            answer["message"] = json!(message.join(" "));
        }
        self.desk.opened(open.show_editor).map_err(failed)?;
        state.staged = Some(staged);
        Ok(answer)
    }

    /// Saves what `edit` makes of the file at `path`. Without `expected` it creates the file.
    fn save(
        &self,
        state: &mut State,
        path: &str,
        expected: Option<&str>,
        edit: impl FnOnce(&str) -> Result<String, String>,
    ) -> Result<Value, Value> {
        self.check_unlocked(state)?;
        let staged = version(state)?;
        let lease = self.desk.session().map_err(failed)?;
        let current = match expected {
            Some(expected) => {
                let file = staged.read(lease, path).map_err(failed)?;
                // Lines and passages of another revision are not the ones the agent chose.
                if file.revision != expected {
                    return Err(failed(reader_staging::STALE.into()));
                }
                file.content
            }
            None => String::new(),
        };
        let content = edit(&current).map_err(failed)?;
        let write = Write {
            path,
            content: &content,
            expected,
        };
        let saved = staged.write(lease, &[write]).map_err(failed)?;
        state.built = false;
        let file = saved
            .first()
            .ok_or_else(|| refused("error", "The file was not saved."))?;
        Ok(json!({
            "status": "saved",
            "path": file.path,
            "revision": file.revision,
            "totalLines": lines(&file.content).count(),
        }))
    }

    fn build(&self, state: &mut State, root_file: Option<&str>) -> Result<Value, Value> {
        self.check_unlocked(state)?;
        let staged = version(state)?;
        if self.builds.load(Ordering::SeqCst) == 0 {
            return Err(refused("build_limit", "This answer has used its builds. Offer the version if its latest build succeeded or it has Reader text; otherwise tell the reader what still fails."));
        }
        let lease = self.desk.session().map_err(failed)?;
        let stop = || self.ended.load(Ordering::SeqCst);
        // A compilation that the time or its log cuts short took as long as any other.
        let starting = || {
            self.builds.fetch_sub(1, Ordering::SeqCst);
        };
        let built = staged
            .build(lease, root_file, starting, &stop)
            .map_err(failed)?;
        // Another file says nothing about the version, which is what its main file builds.
        if root_file.is_none_or(|file| file == staged.base().root_file()) {
            state.built = built.build.success;
        }
        let mut answer = build_answer(&built.build, built.reader_error.as_deref());
        if let Some(audit) = built.pdf_coverage {
            answer["pdfCoverageAudit"] = json!(audit);
        }
        if built.build.success {
            Ok(answer)
        } else {
            Err(answer)
        }
    }

    fn transform(&self, state: &mut State, transform: Transform) -> Result<Value, Value> {
        let Some((title, worker)) = self.worker.get() else {
            return Err(refused("disabled", "This agent cannot rewrite the whole paper at once. Edit its files with the editor tools instead."));
        };
        self.check_unlocked(state)?;
        let staged = version(state)?.clone();
        if state.transforms == TRANSFORMS_PER_TURN {
            return Err(refused("transform_limit", "This answer already rewrote the whole paper twice. Edit what remains with the editor tools."));
        }
        let lease = self.desk.session().map_err(failed)?;
        let files = staged.files(lease).map_err(failed)?;
        let paper = paper_files(&files, staged.base().root_file(), |path| {
            staged.read(lease, path)
        })
        .map_err(failed)?
        .ok_or_else(|| refused("unparsed_source", "PaperTok cannot read the LaTeX of the main file to its end, so it cannot rewrite it in parts. Edit the files with the editor tools instead."))?;
        let task = Task {
            title: title.clone(),
            instruction: transform.instruction,
            language: transform.language,
            glossary: transform
                .glossary
                .into_iter()
                .map(|term| (term.source, term.target))
                .collect(),
        };
        let desk = self.desk.clone();
        let job = Job::start(
            paper.sources,
            task,
            worker,
            Box::new(move |files, stop| {
                let lease = desk.session()?;
                let writes: Vec<Write> = files
                    .iter()
                    .map(|file| Write {
                        path: &file.path,
                        content: &file.content,
                        expected: Some(&file.revision),
                    })
                    .collect();
                if !writes.is_empty() {
                    staged.write(lease, &writes)?;
                }
                match staged.converts(lease, stop) {
                    Ok(None) => Ok(Text::Shown),
                    Ok(Some(error)) => Ok(Text::Pdf(error)),
                    // The files are in place: what is wrong with them is part of the result.
                    Err(error) if !stop() => Ok(Text::Refused(error)),
                    Err(error) => Err(error),
                }
            }),
        );
        let job = job.map_err(|reason| match reason {
            Refused::NoProse => refused("nothing_to_transform", "PaperTok found no prose it can rewrite in parts. Edit the files with the editor tools instead."),
            Refused::TooLong => refused("too_long", "This paper is too long to rewrite in one go. Edit the files the reader asked for with the editor tools."),
            Refused::Unavailable(message) => refused("unavailable", message),
        })?;
        state.transforms += 1;
        state.built = false;
        let progress = job.progress();
        let mut slot = locked(&self.job);
        // `end` marks the turn before it looks for a job to cancel, so one of the two sees it.
        if let Err(ended) = self.check_running() {
            drop(slot);
            job.cancel();
            return Err(ended);
        }
        *slot = Some(Arc::new(job));
        let mut answer = json!({
            "status": "started",
            "units": progress.units,
            "parts": progress.parts,
            "partLimit": MAX_PARTS,
            "message": "Call transform_status until it is done. Change nothing meanwhile.",
        });
        if !paper.missing.is_empty() {
            answer["missingFiles"] = json!(paper.missing);
        }
        Ok(answer)
    }

    fn transform_status(&self) -> Result<Value, Value> {
        let Some(job) = locked(&self.job).clone() else {
            return Err(refused("not_started", "Call transform_paper first."));
        };
        // Each poll is a model call for the reader's agent: answer when the job ends or the wait
        // is over, not at every paragraph.
        let until = Instant::now() + STATUS_WAIT;
        let mut progress = job.progress();
        while matches!(progress.status, Status::Running) {
            let Some(left) = until.checked_duration_since(Instant::now()) else {
                break;
            };
            progress = job.wait(&progress, left);
        }
        let outcome = match progress.status {
            Status::Running => {
                return Ok(json!({
                    "status": "running",
                    "units": progress.units,
                    "unitsDone": progress.units_done,
                    "parts": progress.parts,
                    "partsDone": progress.parts_done,
                    "phase": progress.phase,
                }));
            }
            Status::Done(outcome) => outcome,
            Status::Cancelled => return Err(refused("cancelled", "The work was cancelled.")),
            Status::Failed(message) => {
                let files = if progress.phase == Phase::Saving {
                    "The files may have changed: read them again before you go on."
                } else {
                    "No file changed."
                };
                return Err(refused(
                    "failed",
                    &format!("{} {files}", bounded(&message, ERROR_CHARS)),
                ));
            }
        };
        let mut message = vec!["The rewritten files are in the copy. Tables and drawings keep their text, except their captions."];
        let mut answer = json!({
            "status": "done",
            "units": progress.units,
            "transformed": outcome.transformed,
            "kept": outcome.kept.len(),
        });
        list(&mut answer, "changedFiles", &outcome.files, LISTED_CHANGES);
        put_reader_text(
            &mut answer,
            match &outcome.text {
                Text::Shown => None,
                Text::Pdf(error) | Text::Refused(error) => Some(error),
            },
        );
        if !outcome.kept.is_empty() {
            message.push("keptParts say what they said: read those lines and finish the ones that needed the change.");
            list(&mut answer, "keptParts", &outcome.kept, LISTED_KEPT);
        }
        if let Some(failure) = &outcome.failure {
            message.push("agentFailure is why some of them had no answer.");
            answer["agentFailure"] = json!(bounded(failure, ERROR_CHARS));
        }
        if let Some(failure) = &outcome.sheet_failure {
            message.push("The parts shared only your glossary, because the sheet of terms and style failed: check that the terms agree.");
            answer["sheetFailure"] = json!(bounded(failure, ERROR_CHARS));
        }
        message.push(match outcome.text {
            Text::Shown => "Then call offer_reader_version.",
            Text::Pdf(_) => "The Reader can show this source only as a PDF, for what readerError says: correct that if you can. Otherwise call editor_build until it compiles, then offer_reader_version.",
            Text::Refused(_) => "The version cannot be offered as it is, because the reader could not add it: correct what readerError says first. If you cannot, tell the reader why.",
        });
        answer["message"] = json!(message.join(" "));
        Ok(answer)
    }

    fn offer(&self, state: &mut State, offer: Offer) -> Result<Value, Value> {
        if state.offered {
            return Err(refused(
                "already_offered",
                "One version per answer: the reader is offered the first one.",
            ));
        }
        self.check_unlocked(state)?;
        let staged = version(state)?.clone();
        if state.refused_offers == REFUSED_OFFERS_PER_TURN {
            return Err(refused("offer_limit", &format!("{REFUSED_OFFERS_PER_TURN} offers of this answer were refused, the most it can have. The copy keeps the saved work: tell the reader what the last refusal said and what remains, and ask them to reply “continue”.")));
        }
        let answer = self.offer_version(state, &staged, offer);
        state.refused_offers += usize::from(answer.is_err());
        answer
    }

    fn offer_version(
        &self,
        state: &mut State,
        staged: &Staged,
        offer: Offer,
    ) -> Result<Value, Value> {
        let lease = self.desk.session().map_err(failed)?;
        // Before the marks: those that the paper gained or lost since are not the copy's doing.
        staged.check_base(lease).map_err(failed)?;
        let changed = staged.changed_files(lease).map_err(failed)?;
        if changed.is_empty() {
            return Err(refused("no_changes", "The copy says what the paper says, so there is nothing to offer. Make the change with the editor tools first."));
        }
        let unplaced = staged
            .check_annotations(lease)
            .map_err(|problem| match problem {
                MarkProblem::Reader(message) => refused("reader_annotations", &format!("{message} Only the reader can settle this: tell them. The copy keeps your work.")),
                MarkProblem::Paper(message) | MarkProblem::Version(message) => {
                    refused("passage_marks", &message)
                }
                MarkProblem::Other(message) => failed(message),
            })?;
        let stop = || self.ended.load(Ordering::SeqCst);
        let (reader_error, pdf_coverage) = staged.converts_with_audit(lease, &stop).map_err(|message| {
            failed(format!("{message} The version was not offered, because the reader could not add it. Correct this in the copy and offer it again. If you cannot, tell the reader why."))
        })?;
        // Without Reader text the version is its PDF, so one that does not compile is nothing.
        if let Some(error) = reader_error.as_deref().filter(|_| !state.built) {
            let mut refusal = refused("not_built", "The Reader cannot show this source as text, and it has not compiled as it is now, so the reader could not add it. Correct what readerError says, or call editor_build and correct it until it compiles, then offer it again. If you cannot, tell the reader why.");
            refusal["readerError"] = json!(bounded(error, ERROR_CHARS));
            return Err(refusal);
        }
        staged.mark_offered(lease, &offer.title).map_err(failed)?;
        state.offered = true;
        let mut message = vec![if offer.in_chat {
            "When your answer ends, PaperTok asks the reader whether to add this version to the Reader or keep it in the chat. Do not repeat it or ask where it should go."
        } else {
            "When your answer ends, PaperTok asks the reader whether to add this version to the Reader. Do not write it out in the chat or ask where it should go."
        }];
        if reader_error.is_some() {
            message.push("The Reader cannot show this version as text: tell the reader it would be shown as a PDF.");
        }
        let mut answer = json!({
            "status": "offered",
            "kind": offer.kind,
            "title": offer.title,
            "stagingId": staged.id(),
        });
        if let Some(section) = offer.section {
            answer["section"] = json!(section);
        }
        if unplaced > 0 {
            message.push("unplacedAnnotations of the reader's highlights have no place in the source, so the version does not show them.");
            answer["unplacedAnnotations"] = json!(unplaced);
        }
        if let Some(audit) = pdf_coverage {
            answer["pdfCoverageAudit"] = json!(audit);
        }
        put_reader_text(&mut answer, reader_error.as_deref());
        list_changes(&mut answer, &changed);
        answer["message"] = json!(message.join(" "));
        Ok(answer)
    }
}

fn version(state: &State) -> Result<&Staged, Value> {
    state.staged.as_ref().ok_or_else(|| {
        refused(
            "not_open",
            "Call editor_open first: it makes the copy of the paper's source these tools work on.",
        )
    })
}

fn list_changes(answer: &mut Value, changed: &[ChangedFile]) {
    list(answer, "changedFiles", changed, LISTED_CHANGES);
}

/// Puts the first `items` in `answer` as `field`, and how many it leaves out as `fieldOmitted`.
fn list<T: Serialize>(answer: &mut Value, field: &str, items: &[T], limit: usize) {
    let mut bytes = 0;
    let listed: Vec<Value> = items
        .iter()
        .take(limit)
        .map(|item| json!(item))
        .take_while(|item| {
            // As the answer has it: once as it is and once inside a string.
            let text = item.to_string();
            bytes += text.len() + json!(text).to_string().len();
            bytes <= LISTED_BYTES
        })
        .collect();
    if items.len() > listed.len() {
        answer[format!("{field}Omitted")] = json!(items.len() - listed.len());
    }
    answer[field] = json!(listed);
}

fn put_reader_text(answer: &mut Value, error: Option<&str>) {
    answer["readerText"] = json!(if error.is_some() {
        "unavailable"
    } else {
        "available"
    });
    if let Some(error) = error {
        answer["readerError"] = json!(bounded(error, ERROR_CHARS));
    }
}

fn build_answer(build: &Build, reader_error: Option<&str>) -> Value {
    let mut start = build.log.len().saturating_sub(LOG_BYTES);
    while !build.log.is_char_boundary(start) {
        start += 1;
    }
    let mut answer = json!({
        "success": build.success,
        "status": if build.success { "built" } else { "failed" },
        "engine": build.engine,
        "log": &build.log[start..],
        "logTruncated": start > 0,
    });
    put_reader_text(&mut answer, reader_error);
    if let Some(hint) = build_hint(build) {
        answer["hint"] = json!(hint);
    }
    answer
}

/// How to repair the two failures whose log does not say what to write.
fn build_hint(build: &Build) -> Option<&'static str> {
    if build.success {
        None
    } else if build.engine != Some(TexEngine::Pdflatex) && build.log.contains("\\pdfoutput") {
        // arXiv papers set it, and only pdfTeX knows it.
        Some("XeLaTeX and LuaLaTeX do not know \\pdfoutput. Remove the line that sets it (usually \\pdfoutput=1) from the main file and build again.")
    } else if build.log.contains("not set up for use with") {
        Some("The document's font lacks a character of the text. Load fontspec in the preamble and name a font file that has the script, such as \\usepackage{fontspec} with \\setmainfont{cmunrm.otf} for Latin, Greek and Cyrillic, or xeCJK with \\setCJKmainfont{FandolSong-Regular.otf} for Chinese. Remove inputenc and fontenc, then build again.")
    } else {
        None
    }
}

// ─── Text ───

fn lines(content: &str) -> std::str::SplitInclusive<'_, char> {
    content.split_inclusive('\n')
}

fn page(file: &EditorFile, start: usize, count: usize) -> Result<Value, String> {
    let total = lines(&file.content).count();
    if start > total.max(1) {
        return Err(format!(
            "startLine is past the end of this file, which has {total} lines."
        ));
    }
    let mut text = String::new();
    let mut returned = 0;
    for line in lines(&file.content).skip(start - 1).take(count) {
        // A generated source has whole paragraphs on one line: a page has at least one.
        if returned > 0 && text.len() + line.len() > PAGE_BYTES {
            break;
        }
        if line.len() > TEXT_BYTES {
            return Err(format!("Line {start} has more than {TEXT_BYTES} bytes, which these tools cannot read or edit. Read the lines around it."));
        }
        text.push_str(line);
        returned += 1;
    }
    Ok(json!({
        "path": file.path,
        "revision": file.revision,
        "content": text,
        "startLine": start,
        "lineCount": returned,
        "totalLines": total,
        "hasMore": start - 1 + returned < total,
    }))
}

/// `text` with the line ends of `content`. A model writes `\n` where a file has `\r\n`.
fn with_line_ends(text: &str, content: &str) -> String {
    let breaks = content.matches('\n').count();
    if breaks == 0 || content.matches("\r\n").count() < breaks {
        return text.to_owned();
    }
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

fn replace_text(content: &str, old: &str, new: &str) -> Result<String, String> {
    let old = with_line_ends(old, content);
    let first = content.find(&old).ok_or("oldText is not in this file. Copy it exactly from editor_read_file, or use editor_replace_lines.")?;
    let next = first + content[first..].chars().next().map_or(0, char::len_utf8);
    if content[next..].contains(&old) {
        return Err("oldText appears more than once in this file. Include more of the text around it, or use editor_replace_lines.".into());
    }
    let new = with_line_ends(new, content);
    Ok([&content[..first], &new, &content[first + old.len()..]].concat())
}

/// Replaces the lines `start..=end`, counted from one; `end` before `start` inserts there.
fn replace_lines(content: &str, start: usize, end: usize, new: &str) -> Result<String, String> {
    let mut starts = vec![0];
    starts.extend(lines(content).scan(0, |at, line| {
        *at += line.len();
        Some(*at)
    }));
    let total = starts.len() - 1;
    if start == 0 || start > total + 1 || end > total || end + 1 < start {
        return Err(format!("This file has {total} lines. startLine goes from 1 to {}, and endLine from startLine to {total}, or startLine - 1 to insert before startLine.", total + 1));
    }
    let (before, after) = (&content[..starts[start - 1]], &content[starts[end]..]);
    let new = with_line_ends(new, content);
    let line_end = with_line_ends("\n", content);
    let mut edited = before.to_owned();
    if !new.is_empty() {
        if !before.is_empty() && !before.ends_with('\n') {
            edited.push_str(&line_end);
        }
        edited.push_str(&new);
        // A line that follows stays a line of its own, and a last line keeps its end.
        if !new.ends_with('\n') && (!after.is_empty() || content.ends_with('\n')) {
            edited.push_str(&line_end);
        }
    }
    edited.push_str(after);
    Ok(edited)
}

// ─── The files of a paper ───

struct PaperFiles {
    sources: Vec<Source>,
    /// Files the paper includes that are not in its source.
    missing: Vec<String>,
}

fn input_path(literal: &str, main: bool) -> String {
    // TeX tries the extra suffix even when the name already contains a dot.
    if main || literal.to_ascii_lowercase().ends_with(".tex") {
        literal.to_owned()
    } else {
        format!("{literal}.tex")
    }
}

fn non_prose_input(path: &str) -> bool {
    let Some(extension) = Path::new(path).extension() else {
        return false;
    };
    [
        "csv", "dat", "pgf", "tikz", "pdf_tex", "pdftex_t", "eps_tex", "bbl", "bib", "sty", "cls",
        "def", "cfg", "bst", "tab",
    ]
    .iter()
    .any(|ext| extension.eq_ignore_ascii_case(ext))
}

/// `path` as TeX finds it from `folder`, without `.` and `..`. `None` leaves the source.
fn resolved(folder: &str, path: &str) -> Option<String> {
    let mut parts: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

/// The main file and the files it includes, in reading order. `None` when the main file cannot
/// be read to its end; an included one that cannot stays as it is.
fn paper_files(
    files: &[StagedFile],
    root: &str,
    read: impl Fn(&str) -> Result<EditorFile, String>,
) -> Result<Option<PaperFiles>, String> {
    let exact: HashSet<&str> = files.iter().map(|file| file.path.as_str()).collect();
    // The volume of a Mac usually folds case, so TeX finds `Intro.tex` as `intro`.
    let folded: HashMap<String, &str> = files
        .iter()
        .map(|file| (file.path.to_lowercase(), file.path.as_str()))
        .collect();
    let find = |path: String| {
        exact
            .get(path.as_str())
            .or_else(|| folded.get(&path.to_lowercase()))
            .copied()
    };
    let mut paper = PaperFiles {
        sources: Vec::new(),
        missing: Vec::new(),
    };
    let mut seen = HashSet::new();
    let mut pending = vec![(root.to_owned(), String::new())];
    while let Some((path, folder)) = pending.pop() {
        if !seen.insert(path.clone()) {
            continue;
        }
        let file = read(&path)?;
        let scanned = scan(&file.content);
        if scanned.is_none() && path == root {
            return Ok(None);
        }
        let mut included = Vec::new();
        for include in scanned.iter().flat_map(|scan| &scan.includes) {
            let with_suffix = input_path(include.path, false);
            // A subfile's own includes start from its folder.
            let at = |name: &str| {
                [folder.as_str(), ""]
                    .into_iter()
                    .find_map(|folder| resolved(folder, name).and_then(find))
            };
            let found = at(&with_suffix).or_else(|| {
                (!non_prose_input(include.path))
                    .then(|| at(include.path))
                    .flatten()
            });
            match found {
                Some(found) if found.eq_ignore_ascii_case("papertok-reader-annotations.tex") => {}
                Some(found) => {
                    let inner = match found.rsplit_once('/') {
                        Some((parent, _)) if include.subfile => parent.to_owned(),
                        _ if include.subfile => String::new(),
                        _ => folder.clone(),
                    };
                    included.push((found.to_owned(), inner));
                }
                None if non_prose_input(include.path) => {}
                None => {
                    let name = bounded(include.path, 200);
                    if paper.missing.len() < LISTED_KEPT && !paper.missing.contains(&name) {
                        paper.missing.push(name);
                    }
                }
            }
        }
        pending.extend(included.into_iter().rev());
        let source = Source::new(path, file.revision, file.content.clone(), scanned.as_ref());
        paper.sources.push(source);
    }
    Ok(Some(paper))
}

// ─── Schemas ───

/// The tools of `names`, as `tools/list` answers them.
pub(super) fn schemas(names: impl Iterator<Item = &'static str>) -> Vec<Value> {
    names.map(schema).collect()
}

fn schema(name: &'static str) -> Value {
    let path = json!({"type": "string", "maxLength": 1024, "description": "A path as editor_open lists it."});
    let revision = json!({"type": "string", "minLength": 64, "maxLength": 64, "description": "The revision that the file's latest read or saved edit returned."});
    let text = |description: &str| json!({"type": "string", "maxLength": TEXT_BYTES, "description": format!("{description} At most 65,536 UTF-8 bytes.")});
    let line =
        |description: &str| json!({"type": "integer", "minimum": 0, "description": description});
    let (title, description, properties, required): (&str, String, Value, &[&str]) = match name {
        OPEN => (
            "Open the paper's source",
            format!("Open a private copy of this paper's LaTeX, which every other editor tool works on. Call it first. It returns rootFile, files (text: false cannot be edited), what the copy is based on (base: project, version or generated; baseDescription), whether it continues this chat's unfinished work (continued, changedFiles), an earlier offer that was not added (previousOffer), how the reader's highlights sit in the source (readerAnnotations) and figures it could not download (missingFigures). On reader_annotations the paper's saved highlights need the reader first: tell them what the message says. Every answer of these tools has editorBudget: the calls, builds and minutes left. minutesLeft counts the hour an answer gets once it edits, builds or transforms; until then the answer ends when minutesLeft reaches 50. Below 8 minutes, stop and tell the reader what remains. At most {COPIES_PER_TURN} new copies in one answer; continuing one does not count."),
            json!({
                "showEditor": {"type": "boolean", "description": "Open the Editor tab. Only when the reader asks for it."},
                "restart": {"type": "boolean", "description": "Start a new copy instead of continuing the unfinished one."},
                "continueOffered": {"type": "boolean", "description": "Continue the version named in previousOffer. Only when the request builds on it, and before any edit."},
            }),
            &[],
        ),
        READ => (
            "Read a source file",
            format!("Read a page of a text file of the copy, with the file's revision and totalLines. Without lineCount it returns up to {PAGE_LINES} lines; a page stops at about 32 KB. While hasMore is true, add lineCount to startLine for the next page. Read every page of what you replace."),
            json!({
                "path": path,
                "startLine": {"type": "integer", "minimum": 1},
                "lineCount": {"type": "integer", "minimum": 1, "maximum": MAX_LINES},
            }),
            &["path"],
        ),
        WRITE => (
            "Write a source file",
            "Create a text file in the copy, or replace a whole one you have read to its end. Pass expectedRevision to replace a file and omit it to create one.".into(),
            json!({"path": path, "content": text("The complete file."), "expectedRevision": revision}),
            &["path", "content"],
        ),
        REPLACE_TEXT => (
            "Replace a passage",
            "Replace one passage that appears exactly once in the file. Group neighbouring changes in one call.".into(),
            json!({"path": path, "oldText": text("The passage, copied exactly."), "newText": text("What replaces it."), "expectedRevision": revision}),
            &["path", "oldText", "newText", "expectedRevision"],
        ),
        REPLACE_LINES => (
            "Replace lines",
            "Replace the lines startLine to endLine, both included, without repeating the old text. With endLine = startLine - 1 it inserts newText before startLine; startLine = totalLines + 1 adds it at the end. An empty newText deletes the lines. Line numbers are those of the revision you pass: they move after every edit, so edit from the end of a file to its beginning or read again.".into(),
            json!({
                "path": path,
                "startLine": line("The first line to replace, counted from 1."),
                "endLine": line("The last line to replace, or startLine - 1 to insert."),
                "newText": text("The new lines."),
                "expectedRevision": revision,
            }),
            &["path", "startLine", "endLine", "newText", "expectedRevision"],
        ),
        READ_PDF_PAGE => (
            "Read a PDF page",
            "Return the extracted text and a rendered image of one prepared PDF page (counted from 1). With grid: true (default), a subtle 0..1000 coordinate ruler is overlaid on the preview so you can measure figure crop boxes accurately. Call editor_open first.".into(),
            json!({
                "page": {"type": "integer", "minimum": 1, "description": "1-based PDF page number within the prepared range."},
                "grid": {"type": "boolean", "description": "Overlay a subtle 0..1000 coordinate grid on the preview image (default true)."},
            }),
            &["page"],
        ),
        CROP_PDF_FIGURE => (
            "Crop a PDF figure",
            "Crop a rectangle on the 0..1000 coordinate grid from the full-resolution raster of a prepared PDF page, save it into figures/<id>.png in the staged copy, and return the cropped image for visual verification. Calling again with the same id replaces the crop. Include it in LaTeX with \\includegraphics{figures/<id>.png}.".into(),
            json!({
                "page": {"type": "integer", "minimum": 1, "description": "1-based PDF page number."},
                "x1": {"type": "integer", "minimum": 0, "maximum": 990, "description": "Left edge on the 0..1000 horizontal grid."},
                "y1": {"type": "integer", "minimum": 0, "maximum": 990, "description": "Top edge on the 0..1000 vertical grid."},
                "x2": {"type": "integer", "minimum": 10, "maximum": 1000, "description": "Right edge on the 0..1000 horizontal grid (> x1)."},
                "y2": {"type": "integer", "minimum": 10, "maximum": 1000, "description": "Bottom edge on the 0..1000 vertical grid (> y1)."},
                "id": {"type": "string", "minLength": 1, "maxLength": 96, "description": "Safe ASCII filename stem such as figure-1 or fig-2a (saved as figures/<id>.png)."},
            }),
            &["page", "x1", "y1", "x2", "y2", "id"],
        ),
        BUILD => (
            "Compile the copy",
            format!("Compile the copy with pdfLaTeX, then XeLaTeX and LuaLaTeX when the document needs them. It answers success, engine, the end of the log, a hint for some failures, and readerText: whether the Reader can show this source as text or only as a PDF (unavailable, with readerError). At most {BUILDS_PER_TURN} builds in one answer; one that runs out of time or log counts. It shows the reader nothing."),
            json!({"rootFile": path}),
            &[],
        ),
        TRANSFORM => (
            "Rewrite the whole paper",
            format!("Translate, simplify, restructure or restyle the whole paper. PaperTok writes a sheet of terms and style for all of it, then several sessions of the reader's agent rewrite its prose and captions in parts (at most {MAX_PARTS}, however many files it has, plus the ones sent again), and the files change together at the end. Formulas, citations, labels, tables, drawings, code, the bibliography and the preamble's commands stay as they are: edit those yourself when the request covers them. A part whose rewriting breaks the LaTeX keeps its text and is listed. Call editor_open first; afterwards call transform_status until it is done. At most {TRANSFORMS_PER_TURN} in one answer. On unparsed_source or nothing_to_transform, edit the files yourself."),
            json!({
                "instruction": {"type": "string", "minLength": 1, "maxLength": INSTRUCTION_CHARS, "description": "What to do to the text, complete: the sessions see only this, the paper and the glossary."},
                "language": {"type": "string", "minLength": 1, "maxLength": LANGUAGE_CHARS, "description": "The language to translate into, by its English name. Omit it when the text stays in its own language."},
                "glossary": {
                    "type": "array",
                    "maxItems": GLOSSARY_TERMS,
                    "description": "Terms you decide. They win over the sheet.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "source": {"type": "string", "minLength": 1, "maxLength": TERM_CHARS},
                            "target": {"type": "string", "minLength": 1, "maxLength": TERM_CHARS},
                        },
                        "required": ["source", "target"],
                        "additionalProperties": false,
                    },
                },
            }),
            &["instruction"],
        ),
        STATUS => (
            "Check the rewriting",
            "Wait up to 20 seconds for transform_paper. While it answers running, call it again and change nothing. Done lists in keptParts the lines that stayed as they were: read them and finish those that needed the change. When it failed, the message says whether files may have changed.".into(),
            json!({}),
            &[],
        ),
        _ => (
            "Offer a version for the Reader",
            format!("Offer the edited copy as a version of the paper. PaperTok asks the reader after your answer ends, and only their acceptance adds it to My version; Original stays separate. Call it once, when the whole request is done. An explanation needs markdown, its complete text, which the chat shows. A translation takes none, and neither does a rewrite longer than one section. A refusal says what to correct; then call it again. On paper_changed the paper or My version changed meanwhile, so this copy can no longer be offered: tell the reader, and call editor_open with restart: true to start from the paper's current source. At most {REFUSED_OFFERS_PER_TURN} refusals in one answer."),
            json!({
                "kind": {"type": "string", "enum": KINDS, "description": "What the version is."},
                "title": {"type": "string", "minLength": 1, "maxLength": TITLE_CHARS, "description": "A short name for the version, on one line, in the language it is written in, such as \"Spanish translation of section 3\"."},
                "section": {"type": "string", "maxLength": SECTION_CHARS, "description": "The part of the paper it covers, only to show it."},
                "markdown": {"type": "string", "minLength": 1, "maxLength": MARKDOWN_BYTES, "description": "The complete new text as Markdown, at most 400,000 UTF-8 bytes. Keep all mathematics, citations and formatting."},
            }),
            &["kind", "title"],
        ),
    };
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": {"type": "object", "properties": properties, "required": required, "additionalProperties": false},
        // The copy is private and the reader chooses, so no call destroys or publishes anything.
        "annotations": {
            "readOnlyHint": matches!(name, READ | READ_PDF_PAGE | STATUS),
            "destructiveHint": false,
            "openWorldHint": false,
        },
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::{
        adapter::{self, Installed, Pending, Sink},
        annotations,
        contract::AgentId,
        testing::{environment, Scratch},
        transform_job::tests::{replacing as answering, Fake},
        turn::{enable_transform, Registry},
    };
    use super::*;
    use crate::editor::reader_staging::tests::{
        chat, of_reader, of_version, replacing, too_long_to_convert, Opener, Paper, GENERATED,
        MAIN_TEX, NO_TEXT_TEX,
    };
    use std::fs;

    /// The desk of a paper with neither LaTeX nor text.
    pub(in crate::agent) struct NoPaper;

    impl Desk for NoPaper {
        fn session(&self) -> Result<&Session, String> {
            Err("No account.".into())
        }

        fn open(&self, _: bool, _: bool, _: &dyn Fn() -> bool) -> Result<Option<Opened>, String> {
            Ok(None)
        }

        fn highlights(&self) -> Result<Value, String> {
            Ok(Value::Null)
        }

        fn opened(&self, _: bool) -> Result<(), String> {
            Ok(())
        }
    }

    type Shown = Arc<Mutex<Vec<bool>>>;

    struct TestDesk {
        opener: Opener,
        request: fn() -> Request,
        /// What the webview was told: whether to show the Editor.
        shown: Shown,
        pdf_tools: bool,
    }

    impl Desk for TestDesk {
        fn session(&self) -> Result<&Session, String> {
            Ok(&self.opener.lease)
        }

        fn open(
            &self,
            restart: bool,
            continue_offered: bool,
            stop: &dyn Fn() -> bool,
        ) -> Result<Option<Opened>, String> {
            let request = Request {
                restart,
                continue_offered,
                ..(self.request)()
            };
            self.opener.open_until(request, stop)
        }

        fn highlights(&self) -> Result<Value, String> {
            Ok(json!({"annotations": ["placed"]}))
        }

        fn opened(&self, show_editor: bool) -> Result<(), String> {
            self.shown.lock().unwrap().push(show_editor);
            Ok(())
        }

        fn pdf_tools(&self) -> bool {
            self.pdf_tools
        }
    }

    fn turn_for(paper: &Paper, request: fn() -> Request) -> (Arc<Access>, Shown) {
        turn_for_with_pdf(paper, request, false)
    }

    fn turn_for_with_pdf(
        paper: &Paper,
        request: fn() -> Request,
        pdf_tools: bool,
    ) -> (Arc<Access>, Shown) {
        let shown = Shown::default();
        let access = Access::new(TestDesk {
            opener: paper.opener(),
            request,
            shown: shown.clone(),
            pdf_tools,
        });
        (access, shown)
    }

    /// An answer in chat "a".
    fn turn(paper: &Paper) -> Arc<Access> {
        turn_for(paper, || chat("a")).0
    }

    fn opened(paper: &Paper) -> Arc<Access> {
        let access = turn(paper);
        done(&access, OPEN, json!({}));
        access
    }

    fn done(access: &Access, tool: &str, arguments: Value) -> Value {
        let answer = access.call(tool, &arguments);
        assert_eq!(answer["isError"], false, "{tool}: {answer}");
        answer["structuredContent"].clone()
    }

    fn refusal(access: &Access, tool: &str, arguments: Value) -> Value {
        let answer = access.call(tool, &arguments);
        assert_eq!(answer["isError"], true, "{tool}: {answer}");
        answer["structuredContent"].clone()
    }

    #[track_caller]
    fn assert_refused(access: &Access, tool: &str, arguments: Value, status: &str) {
        let answer = refusal(access, tool, arguments);
        assert_eq!(answer["status"], status, "{answer}");
    }

    fn read(access: &Access, name: &str) -> (String, String) {
        let file = done(access, READ, json!({"path": name}));
        let field = |name: &str| file[name].as_str().unwrap().to_owned();
        (field("content"), field("revision"))
    }

    fn rewrite(access: &Access, name: &str, content: &str) -> Value {
        let (_, revision) = read(access, name);
        done(
            access,
            WRITE,
            json!({"path": name, "content": content, "expectedRevision": revision}),
        )
    }

    fn offer() -> Value {
        json!({"kind": "rewrite", "title": "Simpler"})
    }

    fn simpler() -> Value {
        json!({"instruction": "Use simpler words."})
    }

    // ─── Opening ───

    #[test]
    fn opening_says_what_the_copy_is_and_tells_the_webview() {
        let paper = Paper::with_project(MAIN_TEX);
        let (access, shown) = turn_for(&paper, || chat("a"));
        let answer = done(&access, OPEN, Value::Null);
        assert_eq!(answer["status"], "opened");
        assert_eq!(answer["base"], "project");
        assert_eq!(answer["baseDescription"], "The paper's LaTeX source.");
        assert_eq!(answer["rootFile"], "main.tex");
        assert_eq!(answer["continued"], false);
        assert_eq!(answer["changedFiles"], json!([]));
        assert_eq!(
            answer["readerAnnotations"],
            json!({"annotations": ["placed"]})
        );
        // What the agent can edit comes first.
        let files = answer["files"].as_array().unwrap();
        let listed: Vec<_> = files
            .iter()
            .map(|file| (file["path"].as_str().unwrap(), file["text"] == true))
            .collect();
        assert_eq!(
            listed,
            [
                ("main.tex", true),
                ("results.tex", true),
                ("plot.png", false)
            ]
        );
        for absent in ["previousOffer", "missingFigures", "message", "filesOmitted"] {
            assert!(answer.get(absent).is_none(), "{absent}");
        }
        assert_eq!(
            answer["editorBudget"],
            json!({
                "remainingCalls": 299, "callLimit": 300,
                "remainingBuilds": 4, "buildLimit": 4,
                "minutesLeft": answer["editorBudget"]["minutesLeft"],
                "textBytesPerField": 65_536,
            })
        );
        assert!((58..=60).contains(&answer["editorBudget"]["minutesLeft"].as_u64().unwrap()));
        done(&access, OPEN, json!({"showEditor": true}));
        assert_eq!(*shown.lock().unwrap(), [false, true]);
    }

    #[test]
    fn a_version_and_a_generated_source_are_opened_without_the_projects_highlights() {
        static VERSION: OnceLock<String> = OnceLock::new();
        let paper = Paper::with_project(MAIN_TEX);
        VERSION.set(paper.add_version("My version")).unwrap();
        let (access, _) = turn_for(&paper, || of_version(VERSION.get().unwrap()));
        let answer = done(&access, OPEN, json!({}));
        assert_eq!(answer["base"], "version");
        assert!(answer.get("readerAnnotations").is_none());
        let root = answer["rootFile"].as_str().unwrap();
        assert_eq!(read(&access, root).0, "My version");
        drop(paper);

        let paper = Paper::new();
        let (access, _) = turn_for(&paper, || {
            let tex = GENERATED.replace("Reader paragraph.", r"\includegraphics{figure-2}");
            let url = "https://arxiv.org/html/2312.00752v2/x2.png";
            of_reader(&tex, json!([{"path": "figure-2", "url": url}]), None)
        });
        let answer = done(&access, OPEN, json!({}));
        assert_eq!(answer["base"], "generated");
        assert!(answer.get("readerAnnotations").is_none());
        assert_eq!(answer["missingFigures"], json!(["figure-2"]));
        let root = answer["rootFile"].as_str().unwrap();
        assert!(read(&access, root)
            .0
            .contains("[Figure unavailable in LaTeX]"));
    }

    #[test]
    fn a_paper_without_latex_or_text_has_no_source_to_open() {
        let access = Access::new(NoPaper);
        assert_refused(&access, OPEN, json!({}), "no_source");
        let paper = Paper::with_project(MAIN_TEX);
        let access = turn(&paper);
        access.enable_transform("A paper".into(), || Err("not started"));
        for (tool, arguments) in [
            (READ, json!({"path": "main.tex"})),
            (WRITE, json!({"path": "new.tex", "content": "New"})),
            (BUILD, json!({})),
            (TRANSFORM, simpler()),
            (OFFER_TOOL, offer()),
        ] {
            assert_refused(&access, tool, arguments, "not_open");
        }
        assert_refused(&access, STATUS, json!({}), "not_started");
    }

    #[test]
    fn highlights_only_the_reader_can_settle_are_told_before_any_work() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let annotations = paper
            .root
            .join(".research/papertok-reader-annotations.json");
        let settled = fs::read_to_string(&annotations).unwrap();
        let pending = settled.replace(
            r#""hasVerifiedSnapshot":true"#,
            r#""hasVerifiedSnapshot":false"#,
        );
        assert_ne!(pending, settled);
        fs::write(&annotations, pending).unwrap();
        let answer = refusal(&access, OPEN, json!({}));
        assert_eq!(answer["status"], "reader_annotations", "{answer}");
        assert!(answer["message"]
            .as_str()
            .unwrap()
            .contains("tell the reader"));
        // The tools have no copy left that another one replaced.
        assert_refused(&access, READ, json!({"path": "main.tex"}), "not_open");
        fs::write(&annotations, settled).unwrap();
        assert_eq!(done(&access, OPEN, json!({}))["status"], "opened");
        rewrite(&access, "results.tex", "Results");
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn latex_the_highlights_cannot_follow_is_told_and_can_be_corrected() {
        let unread = MAIN_TEX.replace("\\begin{document}", "\\makeatother\n\\begin{document}");
        let paper = Paper::with_project(&unread);
        let access = opened(&paper);
        let answer = done(&access, OPEN, json!({}));
        assert!(answer["message"]
            .as_str()
            .unwrap()
            .contains("only if your edits correct it"));
        rewrite(&access, "results.tex", "Results");
        assert_refused(&access, OFFER_TOOL, offer(), "passage_marks");
        rewrite(&access, "main.tex", MAIN_TEX);
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn a_copy_of_another_source_says_that_the_unfinished_work_is_not_in_it() {
        static VERSION: OnceLock<String> = OnceLock::new();
        let paper = Paper::with_project(MAIN_TEX);
        VERSION.set(paper.add_version("My version")).unwrap();
        rewrite(&opened(&paper), "results.tex", "Half done.");
        let (access, _) = turn_for(&paper, || of_version(VERSION.get().unwrap()));
        let answer = done(&access, OPEN, json!({}));
        assert_eq!(answer["continued"], false);
        assert!(answer["message"]
            .as_str()
            .unwrap()
            .contains("without that work"));
    }

    #[test]
    fn a_chat_goes_on_with_its_copy_and_its_offers_only_when_asked() {
        let paper = Paper::with_project(MAIN_TEX);
        let first = opened(&paper);
        rewrite(&first, "results.tex", "Half done.");
        drop(first);

        let second = turn(&paper);
        let answer = done(&second, OPEN, json!({}));
        assert_eq!(answer["continued"], true);
        assert!(answer.get("readerAnnotations").is_none());
        assert_eq!(
            answer["changedFiles"],
            json!([{"path": "results.tex", "change": "modified"}])
        );
        assert_eq!(read(&second, "results.tex").0, "Half done.");
        let offered = done(&second, OFFER_TOOL, offer());
        assert_eq!(offered["stagingId"], answer["stagingId"]);
        // The offer stays as it is for the rest of the answer.
        assert_refused(&second, OPEN, json!({}), "version_offered");

        let third = turn(&paper);
        let answer = done(&third, OPEN, json!({}));
        assert_eq!(answer["continued"], false);
        assert_eq!(answer["previousOffer"], json!({"title": "Simpler"}));
        assert_eq!(read(&third, "results.tex").0, "Second file, unchanged.");
        let answer = done(&third, OPEN, json!({"continueOffered": true}));
        assert_eq!(answer["continued"], true);
        assert_eq!(answer["stagingId"], offered["stagingId"]);
        assert_eq!(read(&third, "results.tex").0, "Half done.");

        let fourth = turn(&paper);
        let answer = done(&fourth, OPEN, json!({"restart": true}));
        assert_eq!(answer["continued"], false);
        assert_eq!(answer["changedFiles"], json!([]));

        let other = turn_for(&paper, || chat("b")).0;
        let answer = done(&other, OPEN, json!({}));
        assert_eq!(answer["continued"], false);
        assert!(answer.get("previousOffer").is_none());
    }

    #[test]
    fn a_chat_is_told_apart_by_every_part_of_its_name() {
        let key = chat_key(["user", "project", "thread", "paper"]);
        assert_eq!(key, chat_key(["user", "project", "thread", "paper"]));
        assert_eq!(key.len(), 64);
        for other in [
            ["user2", "project", "thread", "paper"],
            ["user", "project", "thread", "paper2"],
            ["userp", "roject", "thread", "paper"],
            ["user", "", "projectthread", "paper"],
        ] {
            assert_ne!(key, chat_key(other), "{other:?}");
        }
    }

    // ─── Editing ───

    #[test]
    fn edits_change_the_copy_and_never_the_project() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = paper.project();
        let access = opened(&paper);
        let saved = done(
            &access,
            WRITE,
            json!({"path": "sections/new.tex", "content": "One\nTwo"}),
        );
        assert_eq!(
            (&saved["status"], &saved["totalLines"]),
            (&json!("saved"), &json!(2))
        );
        assert_eq!(read(&access, "sections/new.tex").1, saved["revision"]);

        let (_, revision) = read(&access, "main.tex");
        let saved = done(
            &access,
            REPLACE_TEXT,
            json!({"path": "main.tex", "oldText": "Original", "newText": "Edited", "expectedRevision": revision}),
        );
        let saved = done(
            &access,
            REPLACE_LINES,
            json!({"path": "main.tex", "startLine": 4, "endLine": 4, "newText": "\\input{results}\n\\input{sections/new}", "expectedRevision": saved["revision"]}),
        );
        assert_eq!(saved["totalLines"], 6);
        assert_eq!(
            read(&access, "main.tex").0,
            "\\documentclass{article}\n\\begin{document}\nEdited paragraph.\n\\input{results}\n\\input{sections/new}\n\\end{document}"
        );

        let built = done(&access, BUILD, json!({}));
        assert_eq!(built["status"], "built");
        assert_eq!(built["readerText"], "available");
        assert_eq!(built["editorBudget"]["remainingBuilds"], 3);
        let offered = done(&access, OFFER_TOOL, offer());
        assert_eq!(
            offered["changedFiles"],
            json!([
                {"path": "main.tex", "change": "modified"},
                {"path": "sections/new.tex", "change": "added"},
            ])
        );
        assert_eq!(paper.project(), before);
    }

    #[test]
    fn an_edit_of_another_revision_changes_nothing() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let (_, old) = read(&access, "main.tex");
        rewrite(&access, "main.tex", "Newer paragraph.");
        for (tool, arguments) in [
            (
                WRITE,
                json!({"path": "main.tex", "content": "Lost", "expectedRevision": old}),
            ),
            (
                REPLACE_TEXT,
                json!({"path": "main.tex", "oldText": "Newer", "newText": "Lost", "expectedRevision": old}),
            ),
            (
                REPLACE_LINES,
                json!({"path": "main.tex", "startLine": 1, "endLine": 1, "newText": "Lost", "expectedRevision": old}),
            ),
        ] {
            assert_refused(&access, tool, arguments, "stale_revision");
        }
        // A file that exists is replaced only by who has read it.
        refusal(
            &access,
            WRITE,
            json!({"path": "main.tex", "content": "Lost"}),
        );
        assert_eq!(read(&access, "main.tex").0, "Newer paragraph.");
    }

    #[test]
    fn the_tools_stay_inside_the_copy_and_off_what_it_protects() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = paper.project();
        let access = opened(&paper);
        for name in [
            "../main.tex",
            "/etc/hosts",
            "a/../../b.tex",
            "./main.tex",
            "a\\b.tex",
            "a//b.tex",
            "",
            "a\nb.tex",
        ] {
            for (tool, arguments) in [
                (READ, json!({"path": name})),
                (WRITE, json!({"path": name, "content": "Text"})),
                (BUILD, json!({"rootFile": name})),
            ] {
                assert_refused(&access, tool, arguments, "invalid_arguments");
            }
        }
        for name in ["papertok-reader-annotations.tex", ".hidden/file.tex"] {
            assert_refused(
                &access,
                WRITE,
                json!({"path": name, "content": "Text"}),
                "error",
            );
        }
        assert_refused(&access, READ, json!({"path": "plot.png"}), "error");
        assert_eq!(paper.project(), before);
        assert_refused(&access, OFFER_TOOL, offer(), "no_changes");
    }

    #[test]
    fn arguments_outside_the_schema_are_refused_by_name() {
        let revision = "a".repeat(64);
        let long = "x".repeat(TEXT_BYTES + 1);
        for (tool, arguments) in [
            (OPEN, json!([])),
            (OPEN, json!({"path": "main.tex"})),
            (READ, json!({})),
            (READ, json!({"path": "main.tex", "startLine": 0})),
            (READ, json!({"path": "main.tex", "lineCount": 0})),
            (
                READ,
                json!({"path": "main.tex", "lineCount": MAX_LINES + 1}),
            ),
            (WRITE, json!({"path": "main.tex", "content": long})),
            (WRITE, json!({"path": "main.tex", "content": "a\0b"})),
            (
                WRITE,
                json!({"path": "main.tex", "content": "a", "expectedRevision": "latest"}),
            ),
            (
                REPLACE_TEXT,
                json!({"path": "main.tex", "oldText": "", "newText": "a", "expectedRevision": revision}),
            ),
            (
                REPLACE_LINES,
                json!({"path": "main.tex", "startLine": 1, "newText": "a", "expectedRevision": revision}),
            ),
            (
                REPLACE_LINES,
                json!({"path": "main.tex", "startLine": -1, "endLine": 1, "newText": "a", "expectedRevision": revision}),
            ),
            (TRANSFORM, json!({"instruction": " "})),
            (
                TRANSFORM,
                json!({"instruction": "x".repeat(INSTRUCTION_CHARS + 1)}),
            ),
            (TRANSFORM, json!({"instruction": "a", "language": ""})),
            (
                TRANSFORM,
                json!({"instruction": "a", "glossary": [{"source": "loss"}]}),
            ),
            (
                TRANSFORM,
                json!({"instruction": "a", "glossary": vec![json!({"source": "a", "target": "b"}); GLOSSARY_TERMS + 1]}),
            ),
            (STATUS, json!({"wait": 1})),
        ] {
            assert!(parse(tool, &arguments).is_err(), "{tool}");
        }
        let text = "é".repeat(TEXT_BYTES / 2);
        let edit = json!({"path": "main.tex", "oldText": text, "newText": text, "expectedRevision": revision});
        assert!(parse(REPLACE_TEXT, &edit).is_ok());
        assert!(edit.to_string().len() < request_bytes(REPLACE_TEXT));
    }

    fn file(content: &str) -> EditorFile {
        EditorFile {
            path: "main.tex".into(),
            content: content.into(),
            revision: "r".into(),
        }
    }

    #[test]
    fn pages_join_into_the_whole_file() {
        let content: String = (1..=900)
            .map(|line| format!("{line} {}\n", "palabra ".repeat(line % 40)))
            .collect::<String>()
            + "last";
        let whole = file(&content);
        let (mut joined, mut start) = (String::new(), 1);
        loop {
            let answer = page(&whole, start, PAGE_LINES).unwrap();
            let text = answer["content"].as_str().unwrap();
            assert!(!text.is_empty() && text.len() <= PAGE_BYTES);
            assert_eq!(answer["totalLines"], 901);
            joined.push_str(text);
            start += answer["lineCount"].as_u64().unwrap() as usize;
            if answer["hasMore"] == false {
                break;
            }
        }
        assert_eq!(joined, content);
        assert!(page(&whole, 902, 1).is_err());

        let empty = page(&file(""), 1, 10).unwrap();
        assert_eq!(
            (&empty["content"], &empty["totalLines"], &empty["hasMore"]),
            (&json!(""), &json!(0), &json!(false))
        );
        // A paragraph longer than a page is read whole, up to what one edit can write.
        let paragraph = file(&format!("{}\nNext", "x".repeat(PAGE_BYTES * 3 / 2)));
        let answer = page(&paragraph, 1, 10).unwrap();
        assert_eq!(
            (&answer["lineCount"], &answer["hasMore"]),
            (&json!(1), &json!(true))
        );
        let huge = file(&format!("First\n{}\nLast", "x".repeat(TEXT_BYTES + 1)));
        assert_eq!(page(&huge, 1, 10).unwrap()["lineCount"], 1);
        assert!(page(&huge, 2, 10).is_err());
        assert_eq!(page(&huge, 3, 10).unwrap()["content"], "Last");
    }

    #[test]
    fn a_range_of_lines_is_replaced_inserted_or_deleted() {
        for (content, start, end, new, expected) in [
            ("a\nb\nc\n", 2, 2, "X", "a\nX\nc\n"),
            ("a\nb\nc\n", 2, 2, "X\n", "a\nX\nc\n"),
            ("a\nb\nc\n", 1, 3, "X\nY", "X\nY\n"),
            ("a\nb\nc\n", 2, 3, "", "a\n"),
            ("a\nb\nc\n", 2, 1, "X", "a\nX\nb\nc\n"),
            ("a\nb\nc\n", 1, 0, "X", "X\na\nb\nc\n"),
            ("a\nb\nc\n", 4, 3, "X", "a\nb\nc\nX\n"),
            // Without an end on the last line.
            ("a\nb", 2, 2, "X", "a\nX"),
            ("a\nb", 3, 2, "X", "a\nb\nX"),
            ("a\nb", 1, 1, "X", "X\nb"),
            ("a\nb", 2, 2, "", "a\n"),
            ("", 1, 0, "X", "X"),
            ("", 1, 0, "X\n", "X\n"),
            // The file keeps its own line ends.
            ("a\r\nb\r\n", 1, 1, "X\nY", "X\r\nY\r\nb\r\n"),
            ("a\r\nb\r\n", 3, 2, "X\r\nY", "a\r\nb\r\nX\r\nY\r\n"),
            ("a\r\nb", 3, 2, "X", "a\r\nb\r\nX"),
            // One with both keeps what the edit says.
            ("a\r\nb\n", 1, 1, "X", "X\nb\n"),
            ("á\nñ\n", 2, 2, "ü", "á\nü\n"),
        ] {
            assert_eq!(
                replace_lines(content, start, end, new).as_deref(),
                Ok(expected),
                "{content:?} {start}..={end} {new:?}"
            );
        }
        for (content, start, end) in [
            ("a\nb\n", 0, 0),
            ("a\nb\n", 1, 3),
            ("a\nb\n", 4, 3),
            ("a\nb\n", 2, 0),
            ("", 1, 1),
            ("a\n", usize::MAX, usize::MAX),
        ] {
            assert!(
                replace_lines(content, start, end, "X").is_err(),
                "{content:?} {start}..={end}"
            );
        }
    }

    #[test]
    fn a_passage_is_replaced_only_where_it_appears_once() {
        for (content, old, new, expected) in [
            ("One two three", "two", "2", "One 2 three"),
            ("One\r\ntwo\r\n", "One\ntwo", "1\n2", "1\r\n2\r\n"),
            ("a ñ b", "ñ ", "", "a b"),
        ] {
            assert_eq!(replace_text(content, old, new).as_deref(), Ok(expected));
        }
        for (content, old) in [("One", "one"), ("aaa", "aa"), ("ñañ", "ñ")] {
            assert!(replace_text(content, old, "X").is_err(), "{content} {old}");
        }
    }

    // ─── Building and offering ───

    #[test]
    fn a_failed_build_counts_and_a_refused_one_does_not() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        refusal(&access, BUILD, json!({"rootFile": "absent.tex"}));
        access.builds.store(1, Ordering::SeqCst);
        rewrite(
            &access,
            "main.tex",
            &MAIN_TEX.replace("Original", "\\NoSuchCommand"),
        );
        let answer = refusal(&access, BUILD, json!({}));
        assert_eq!(answer["status"], "failed");
        assert_eq!(answer["success"], false);
        assert!(answer["log"].as_str().unwrap().contains("NoSuchCommand"));
        assert_eq!(answer["editorBudget"]["remainingBuilds"], 0);
        assert_refused(&access, BUILD, json!({}), "build_limit");
    }

    #[test]
    fn a_build_that_its_log_cuts_short_counts() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        // The converter does not read what only pdfTeX runs.
        let line = "endless ".repeat(200);
        let endless = format!(
            "\\ifdefined\\pdftexversion\\def\\x{{\\message{{{line}}}\\x}}\\x\\fi\nOriginal"
        );
        rewrite(&access, "main.tex", &MAIN_TEX.replace("Original", &endless));
        let answer = refusal(&access, BUILD, json!({}));
        assert!(
            answer["message"].as_str().unwrap().contains("limit"),
            "{answer}"
        );
        assert_eq!(answer["editorBudget"]["remainingBuilds"], 3);
    }

    fn failed_build(engine: TexEngine, log: &str) -> Build {
        Build {
            success: false,
            engine: Some(engine),
            pdf_base64: None,
            log: log.into(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    #[test]
    fn a_build_answers_the_end_of_its_log_and_how_to_repair_known_failures() {
        let log = format!("start{}end", "ñ".repeat(LOG_BYTES));
        let answer = build_answer(
            &failed_build(TexEngine::Pdflatex, &log),
            Some("No text found"),
        );
        let shown = answer["log"].as_str().unwrap();
        assert!(shown.len() <= LOG_BYTES && shown.ends_with("ñend"));
        assert_eq!(answer["logTruncated"], true);
        assert_eq!(answer["readerText"], "unavailable");
        assert_eq!(answer["readerError"], "No text found");
        assert!(answer.get("hint").is_none());

        let undefined = "! Undefined control sequence.\nl.1 \\pdfoutput=1";
        for (engine, log, expected) in [
            (TexEngine::Xelatex, undefined, Some("Remove the line")),
            (TexEngine::Pdflatex, undefined, None),
            (
                TexEngine::Pdflatex,
                "Unicode character Ж not set up for use with LaTeX",
                Some("fontspec"),
            ),
        ] {
            let mut build = failed_build(engine, log);
            let hint = build_hint(&build);
            assert_eq!(hint.is_some(), expected.is_some(), "{log}");
            assert!(expected.is_none_or(|part| hint.unwrap().contains(part)));
            build.success = true;
            assert_eq!(build_hint(&build), None);
        }
    }

    #[test]
    fn a_version_without_reader_text_is_offered_only_once_it_compiles() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        rewrite(&access, "main.tex", NO_TEXT_TEX);
        let answer = refusal(&access, OFFER_TOOL, offer());
        assert_eq!(answer["status"], "not_built");
        assert!(!answer["readerError"].as_str().unwrap().is_empty());
        done(&access, BUILD, json!({}));
        // An edit after the build is not what compiled.
        rewrite(&access, "results.tex", "Edited.");
        assert_refused(&access, OFFER_TOOL, offer(), "not_built");
        done(&access, BUILD, json!({}));
        let answer = done(&access, OFFER_TOOL, offer());
        assert_eq!(answer["status"], "offered");
        assert_eq!(answer["readerText"], "unavailable");
    }

    #[test]
    fn building_another_file_says_nothing_about_the_main_one() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        rewrite(&access, "main.tex", NO_TEXT_TEX);
        done(
            &access,
            WRITE,
            json!({"path": "supplement.tex", "content": MAIN_TEX}),
        );
        let supplement = json!({"rootFile": "supplement.tex"});
        done(&access, BUILD, supplement.clone());
        assert_refused(&access, OFFER_TOOL, offer(), "not_built");
        done(&access, BUILD, json!({"rootFile": "main.tex"}));
        done(&access, BUILD, supplement);
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn a_version_of_a_paper_that_changed_meanwhile_is_not_offered() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let results = paper.root.join("results.tex");
        let annotations = paper
            .root
            .join(".research/papertok-reader-annotations.json");
        let saved = fs::read_to_string(&annotations).unwrap();
        let highlight = json!({
            "id": "one", "quote": "Not in the source.", "note": null, "color": "yellow",
            "kind": "user", "level": "full", "language": "en", "sectionId": "body",
            "paragraphIndex": 0, "occurrence": null, "endSectionId": null,
            "endParagraphIndex": null, "endQuote": null,
        });
        let unplaced = saved.replace(
            r#""annotations":{}"#,
            &format!(r#""annotations":{{"one":{highlight}}}"#),
        );
        assert_ne!(unplaced, saved);
        let mark = format!("\\PaperTokPassage{{{}}}{{Second file}}", "a".repeat(64));
        // The reader highlights a sentence that the source has, and then one that it lacks.
        for (file, content) in [(&results, &mark), (&annotations, &unplaced)] {
            rewrite(&access, "main.tex", &format!("{MAIN_TEX}\n"));
            let before = fs::read_to_string(file).unwrap();
            fs::write(file, content).unwrap();
            let answer = refusal(&access, OFFER_TOOL, offer());
            assert_eq!(answer["status"], "paper_changed", "{answer}");
            assert!(answer["message"]
                .as_str()
                .unwrap()
                .contains("restart: true"));
            if file == &results {
                fs::write(file, before).unwrap();
            }
            done(&access, OPEN, json!({"restart": true}));
        }
        rewrite(&access, "results.tex", "Edited.");
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn an_answer_has_a_bounded_number_of_refused_offers() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = turn(&paper);
        assert_refused(&access, OFFER_TOOL, offer(), "not_open");
        done(&access, OPEN, json!({}));
        for _ in 0..8 {
            assert_refused(&access, OFFER_TOOL, offer(), "no_changes");
        }
        rewrite(&access, "results.tex", "Edited.");
        let answer = refusal(&access, OFFER_TOOL, offer());
        assert_eq!(answer["status"], "offer_limit");
        assert!(answer["message"].as_str().unwrap().starts_with("8 offers"));
        // The chat's next answer can still offer the work.
        let next = turn(&paper);
        assert_eq!(done(&next, OPEN, json!({}))["continued"], true);
        done(&next, OFFER_TOOL, offer());
    }

    #[test]
    fn an_answer_starts_a_bounded_number_of_copies() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        for _ in 0..3 {
            // Going on with a copy makes none.
            assert_eq!(done(&access, OPEN, json!({}))["continued"], true);
            done(&access, OPEN, json!({"restart": true}));
        }
        assert_refused(&access, OPEN, json!({"restart": true}), "open_limit");
        rewrite(&access, "results.tex", "Edited.");
        done(&access, OFFER_TOOL, offer());

        // One that finds no source tried to download it.
        let access = Access::new(NoPaper);
        for _ in 0..4 {
            assert_refused(&access, OPEN, json!({}), "no_source");
        }
        assert_refused(&access, OPEN, json!({}), "open_limit");
    }

    #[test]
    fn a_version_the_reader_could_not_add_is_not_offered() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        rewrite(&access, "main.tex", &too_long_to_convert());
        // Whatever compiled before, it would have neither text nor a PDF.
        locked(&access.state).built = true;
        let answer = refusal(&access, OFFER_TOOL, offer());
        assert_eq!(answer["status"], "error");
        assert!(answer["message"]
            .as_str()
            .unwrap()
            .contains("was not offered"));
        rewrite(&access, "main.tex", MAIN_TEX);
        rewrite(&access, "results.tex", "Edited.");
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn an_offer_of_many_long_paths_reaches_the_chat_whole() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let folder = ["a", "b", "c"].map(|name| name.repeat(180)).join("/");
        for index in 0..80 {
            let path = format!("{folder}/{index}.tex");
            done(&access, WRITE, json!({"path": path, "content": "Text."}));
        }
        let answer = access.call(OFFER_TOOL, &offer());
        assert_eq!(adapter::bounded(answer.clone()), answer);
        let answer = &answer["structuredContent"];
        assert_eq!(answer["status"], "offered", "{answer}");
        let listed = answer["changedFiles"].as_array().unwrap().len();
        assert!(listed > 0);
        assert_eq!(answer["changedFilesOmitted"], 80 - listed);
    }

    #[test]
    fn an_answer_offers_one_version_and_then_changes_nothing() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        access.enable_transform("A paper".into(), || Err("not started"));
        rewrite(&access, "results.tex", "Simpler results.");
        // The last call of the answer still leaves the offer.
        access.calls.store(0, Ordering::SeqCst);
        assert_refused(&access, READ, json!({"path": "main.tex"}), "call_limit");
        let markdown = "## Results\n\nSimpler results.";
        let answer = done(
            &access,
            OFFER_TOOL,
            json!({"kind": "rewrite", "title": "Simpler", "section": "Results", "markdown": markdown}),
        );
        assert_eq!(answer["status"], "offered");
        assert_eq!(answer["kind"], "rewrite");
        assert_eq!(answer["title"], "Simpler");
        assert_eq!(answer["section"], "Results");
        assert_eq!(answer["readerText"], "available");
        assert_eq!(
            answer["changedFiles"],
            json!([{"path": "results.tex", "change": "modified"}])
        );
        assert!(paper.find(answer["stagingId"].as_str().unwrap()).is_some());

        assert_refused(&access, OFFER_TOOL, offer(), "already_offered");
        access.calls.store(9, Ordering::SeqCst);
        let revision = read(&access, "results.tex").1;
        for (tool, arguments) in [
            (OPEN, json!({"restart": true})),
            (WRITE, json!({"path": "new.tex", "content": "New"})),
            (
                REPLACE_LINES,
                json!({"path": "results.tex", "startLine": 1, "endLine": 1, "newText": "", "expectedRevision": revision}),
            ),
            (BUILD, json!({})),
            (TRANSFORM, simpler()),
        ] {
            assert_refused(&access, tool, arguments, "version_offered");
        }
    }

    #[test]
    fn a_version_with_a_passage_mark_of_its_own_is_not_offered() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let mark = format!("\\PaperTokPassage{{{}}}{{Results}}", "a".repeat(64));
        rewrite(&access, "results.tex", &mark);
        assert_refused(&access, OFFER_TOOL, offer(), "passage_marks");
        rewrite(&access, "results.tex", "Results");
        done(&access, OFFER_TOOL, offer());
    }

    #[test]
    fn an_offer_has_a_kind_a_title_and_the_text_its_kind_needs() {
        let text = "x".repeat(MARKDOWN_BYTES);
        for (arguments, valid) in [
            (json!({"kind": "translation", "title": "Spanish"}), true),
            (
                json!({"kind": "translation", "title": "Spanish", "markdown": null}),
                true,
            ),
            (
                json!({"kind": "translation", "title": "Spanish", "markdown": "Texto"}),
                false,
            ),
            (json!({"kind": "explanation", "title": "Plain"}), false),
            (
                json!({"kind": "explanation", "title": "Plain", "markdown": "Text"}),
                true,
            ),
            (
                json!({"kind": "rewrite", "title": "Plain", "markdown": text}),
                true,
            ),
            (
                json!({"kind": "rewrite", "title": "Plain", "markdown": format!("{text}x")}),
                false,
            ),
            (
                json!({"kind": "rewrite", "title": "Plain", "markdown": " "}),
                false,
            ),
            (
                json!({"kind": "rewrite", "title": "Plain", "markdown": 3}),
                false,
            ),
            (json!({"kind": "summary", "title": "Plain"}), false),
            (json!({"kind": "rewrite"}), false),
            (json!({"kind": "rewrite", "title": "Two\nlines"}), false),
            (
                json!({"kind": "rewrite", "title": "x".repeat(TITLE_CHARS + 1)}),
                false,
            ),
            (
                json!({"kind": "rewrite", "title": "Plain", "stagingId": "x"}),
                false,
            ),
        ] {
            assert_eq!(
                is_offer(&arguments),
                valid,
                "{}",
                bounded(&arguments.to_string(), 200)
            );
        }
    }

    // ─── Transforming ───

    /// A session that answers with `work` once `open` is set, and never before.
    struct Held<F> {
        open: Arc<AtomicBool>,
        work: Fake<F>,
    }

    impl<F> Worker for Held<F>
    where
        F: Fn(&str, &str, &Sink) -> Result<(), String> + Send + Sync + 'static,
    {
        fn run<'a>(
            &'a self,
            prompt: &'a str,
            instructions: &'a str,
            sink: &'a Sink,
        ) -> Pending<'a, Result<(), String>> {
            Box::pin(async move {
                while !self.open.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                self.work.run(prompt, instructions, sink).await
            })
        }
    }

    /// Rewrites every full stop as an exclamation mark once the answer is set.
    fn held(access: &Access) -> Arc<AtomicBool> {
        let open = Arc::new(AtomicBool::new(false));
        let gate = open.clone();
        access.enable_transform("A paper".into(), move || {
            Ok(Box::new(Held {
                open: gate.clone(),
                work: Fake(answering(".", "!")),
            }))
        });
        open
    }

    #[test]
    fn the_whole_copy_is_rewritten_together_and_then_offered() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = paper.project();
        let access = opened(&paper);
        let open = held(&access);
        let started = done(&access, TRANSFORM, simpler());
        assert_eq!(
            (&started["status"], &started["units"]),
            (&json!("started"), &json!(2))
        );
        assert!(started.get("missingFiles").is_none());
        for (tool, arguments) in [
            (OPEN, json!({})),
            (WRITE, json!({"path": "new.tex", "content": "New"})),
            (BUILD, json!({})),
            (TRANSFORM, simpler()),
            (OFFER_TOOL, offer()),
        ] {
            assert_refused(&access, tool, arguments, "busy");
        }
        // The copy can be read meanwhile, and nothing is written before the end.
        assert_eq!(read(&access, "results.tex").0, "Second file, unchanged.");

        open.store(true, Ordering::SeqCst);
        let answer = done(&access, STATUS, json!({}));
        assert_eq!(answer["status"], "done", "{answer}");
        assert_eq!(answer["transformed"], 2);
        assert_eq!(answer["kept"], 0);
        assert_eq!(answer["changedFiles"], json!(["main.tex", "results.tex"]));
        assert_eq!(answer["readerText"], "available");
        assert!(answer.get("keptParts").is_none());
        assert_eq!(
            read(&access, "main.tex").0,
            MAIN_TEX.replace("paragraph.", "paragraph!")
        );
        assert_eq!(read(&access, "results.tex").0, "Second file, unchanged!");
        done(&access, OFFER_TOOL, offer());
        assert_eq!(paper.project(), before);
    }

    #[test]
    fn a_rewriting_says_what_keeps_its_result_from_the_reader() {
        for (tex, says) in [
            (
                NO_TEXT_TEX.replace("\\begin{document}", "\\title{A title.}\n\\begin{document}"),
                "editor_build",
            ),
            (too_long_to_convert(), "cannot be offered"),
        ] {
            let paper = Paper::with_project(MAIN_TEX);
            let access = opened(&paper);
            rewrite(&access, "main.tex", &tex);
            let open = held(&access);
            let started = done(&access, TRANSFORM, simpler());
            assert_eq!(started["partLimit"], 115);
            open.store(true, Ordering::SeqCst);
            let answer = done(&access, STATUS, json!({}));
            assert_eq!(answer["readerText"], "unavailable", "{answer}");
            assert!(!answer["readerError"].as_str().unwrap().is_empty());
            assert!(
                answer["message"].as_str().unwrap().contains(says),
                "{answer}"
            );
        }
    }

    #[test]
    fn a_rewriting_over_a_file_that_changed_meanwhile_changes_none() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        let open = held(&access);
        done(&access, TRANSFORM, simpler());
        // Another answer of the same chat reaches the same copy.
        let staged = locked(&access.state).staged.clone().unwrap();
        let revision = read(&access, "results.tex").1;
        staged
            .write(
                &paper.lease,
                &[replacing("results.tex", "Newer.", &revision)],
            )
            .unwrap();
        open.store(true, Ordering::SeqCst);
        let answer = refusal(&access, STATUS, json!({}));
        assert_eq!(answer["status"], "failed", "{answer}");
        assert_eq!(read(&access, "main.tex").0, MAIN_TEX);
        assert_eq!(read(&access, "results.tex").0, "Newer.");
        // The copy is free again.
        rewrite(&access, "results.tex", "Edited.");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_failed_rewriting_says_that_nothing_changed_only_when_it_is_so() {
        let paper = Paper::with_project(&MAIN_TEX.replace("\\input{results}\n", ""));
        let failure = |access: &Access| {
            done(access, TRANSFORM, simpler());
            let answer = refusal(access, STATUS, json!({}));
            assert_eq!(answer["status"], "failed", "{answer}");
            answer["message"].as_str().unwrap().to_owned()
        };
        let access = opened(&paper);
        access.enable_transform("A paper".into(), || {
            Ok(Box::new(Fake(|_: &str, _: &str, _: &Sink| {
                Err("Out of credit.".into())
            })))
        });
        assert_eq!(failure(&access), "Out of credit. No file changed.");

        let access = opened(&paper);
        held(&access).store(true, Ordering::SeqCst);
        let staged = locked(&access.state).staged.clone().unwrap();
        staged.hold_manifest(true);
        let message = failure(&access);
        staged.hold_manifest(false);
        assert!(read(&access, "main.tex").0.contains("paragraph!"));
        assert!(!message.contains("No file changed"), "{message}");
        assert!(message.contains("read them again"), "{message}");
    }

    #[test]
    fn the_end_of_the_answer_cancels_the_rewriting() {
        let paper = Paper::with_project(MAIN_TEX);
        for ending in ["wait", "end", "stop", "quit", "drop"] {
            let access = turn(&paper);
            done(&access, OPEN, json!({"restart": true}));
            let open = held(&access);
            done(&access, TRANSFORM, simpler());
            let job = locked(&access.job).clone().unwrap();
            let registry = Registry::default();
            let ticket = registry.register("user_1").unwrap();
            let reader =
                annotations::open_for_paper(|_| true, false, Some(access.clone())).unwrap();
            registry.attach_reader(&ticket, &reader);
            match ending {
                "wait" => access.revoke(),
                "end" => access.end(),
                "stop" => registry.stop(&ticket.turn_id).unwrap(),
                "quit" => registry.stop_all(),
                _ => drop(reader),
            }
            assert!(
                matches!(job.progress().status, Status::Cancelled),
                "{ending}"
            );
            open.store(true, Ordering::SeqCst);
            for (tool, arguments) in [
                (STATUS, json!({})),
                (READ, json!({"path": "main.tex"})),
                (OFFER_TOOL, offer()),
            ] {
                assert_refused(&access, tool, arguments, "turn_ended");
            }
            // The chat's next answer finds the copy as it was.
            let next = turn(&paper);
            assert_eq!(done(&next, OPEN, json!({}))["continued"], true);
            assert_eq!(read(&next, "main.tex").0, MAIN_TEX);
        }
    }

    #[test]
    fn only_an_agent_that_can_run_its_sessions_gets_the_rewriting() {
        let scratch = Scratch::new();
        for (agent, expected) in [
            (AgentId::Claude, true),
            (AgentId::Codex, true),
            (AgentId::Antigravity, false),
        ] {
            let access = Access::new(NoPaper);
            let reader =
                annotations::open_for_paper(|_| true, false, Some(access.clone())).unwrap();
            let installed = Installed {
                binary: scratch.path().join("agent"),
                environment: environment(&scratch),
            };
            enable_transform(&reader, agent, &installed, "A paper".into(), None);
            for name in [TRANSFORM, STATUS] {
                assert_eq!(reader.tool_names().contains(&name), expected, "{agent:?}");
            }
        }
    }

    #[test]
    fn a_rewriting_that_cannot_start_says_why_and_does_not_count() {
        let paper = Paper::with_project(MAIN_TEX);
        let access = opened(&paper);
        assert_refused(&access, TRANSFORM, simpler(), "disabled");
        assert!(access.tool_names().all(|name| name != TRANSFORM));
        static READY: AtomicBool = AtomicBool::new(false);
        access.enable_transform("A paper".into(), || {
            if READY.load(Ordering::SeqCst) {
                Ok(Box::new(Fake(answering(".", "!"))))
            } else {
                Err("Your agent is not signed in.")
            }
        });
        assert!(access.tool_names().eq(NAMES
            .into_iter()
            .filter(|name| !matches!(*name, READ_PDF_PAGE | CROP_PDF_FIGURE))));
        let answer = refusal(&access, TRANSFORM, simpler());
        assert_eq!(
            (&answer["status"], &answer["message"]),
            (
                &json!("unavailable"),
                &json!("Your agent is not signed in.")
            )
        );
        READY.store(true, Ordering::SeqCst);
        let broken = r"\begin{document}\begin{abstract}Text.\end{abstract*}\end{document}";
        rewrite(&access, "main.tex", broken);
        assert_refused(&access, TRANSFORM, simpler(), "unparsed_source");
        rewrite(
            &access,
            "main.tex",
            "\\begin{document}\n$x$\n\\end{document}",
        );
        assert_refused(&access, TRANSFORM, simpler(), "nothing_to_transform");

        rewrite(
            &access,
            "main.tex",
            "\\begin{document}\nText.\n\\input{absent}\n\\end{document}",
        );
        let answer = done(&access, TRANSFORM, simpler());
        assert_eq!(answer["missingFiles"], json!(["absent"]));
        done(&access, STATUS, json!({}));
        rewrite(&access, "main.tex", MAIN_TEX);
        done(&access, TRANSFORM, simpler());
        done(&access, STATUS, json!({}));
        assert_refused(&access, TRANSFORM, simpler(), "transform_limit");
    }

    // ─── The files of a paper ───

    /// The files a paper made of `files` is rewritten in, and those it lacks.
    fn sources(files: &[(&str, &str)]) -> Option<(Vec<String>, Vec<String>)> {
        let listed: Vec<StagedFile> = files
            .iter()
            .map(|(name, content)| StagedFile {
                path: (*name).into(),
                size: content.len() as u64,
                text: true,
            })
            .collect();
        let read = Mutex::new(Vec::new());
        let found = paper_files(&listed, "main.tex", |name| {
            let (_, content) = files.iter().find(|(path, _)| *path == name).unwrap();
            read.lock().unwrap().push(name.to_owned());
            Ok(EditorFile {
                path: name.into(),
                ..file(content)
            })
        })
        .unwrap()?;
        let read = read.into_inner().unwrap();
        assert_eq!(found.sources.len(), read.len());
        Some((read, found.missing))
    }

    #[track_caller]
    fn assert_sources(files: &[(&str, &str)], expected: &[&str], missing: &[&str]) {
        let (read, lacks) = sources(files).unwrap();
        assert_eq!(read, expected);
        assert_eq!(lacks, missing);
    }

    #[test]
    fn a_paper_is_rewritten_in_the_files_its_body_includes() {
        assert_sources(
            &[
                (
                    "main.tex",
                    r"\begin{document}
                    \input{./intro}
                    \verb|\input{example}|
                    % \input{commented}
                    \input{papertok-reader-annotations.tex}
                    \input % comment
                      sections/one.tex
                    \include{sections/two}
                    \input{Intro}
                    \input{../outside}
                    \end{document}
                    \include{late}",
                ),
                ("Intro.tex", r"\input{nested}"),
                ("nested.tex", "Text."),
                ("example.tex", "Text."),
                ("commented.tex", "Text."),
                ("papertok-reader-annotations.tex", "Text."),
                ("sections/one.tex", "Text."),
                ("late.tex", "Text."),
            ],
            &["main.tex", "Intro.tex", "nested.tex", "sections/one.tex"],
            &["sections/two", "../outside"],
        );
        assert!(sources(&[("main.tex", r"\begin{quote}Text.")]).is_none());
    }

    #[test]
    fn an_include_is_the_tex_file_first_and_never_data_or_a_drawing() {
        assert_sources(
            &[
                (
                    "main.tex",
                    r"\input{sec.intro}\input{both}\input{quote.txt}
                    \input{data.csv}\input{plot.pgf}\input{absent.tikz}
                    \resizebox{\linewidth}{!}{\input{figs/circuit.tikz}}",
                ),
                ("sec.intro.tex", "Text."),
                ("both", "Not this one."),
                ("both.tex", "Text."),
                ("quote.txt", "Text."),
                ("data.csv", "1,2"),
                ("plot.pgf", "Drawing"),
                ("figs/circuit.tikz", "Drawing"),
            ],
            &["main.tex", "sec.intro.tex", "both.tex", "quote.txt"],
            &[],
        );
    }

    #[test]
    fn a_subfile_includes_from_its_own_folder() {
        assert_sources(
            &[
                ("main.tex", r"\subfile{parts/one}\input{child}"),
                (
                    "parts/one.tex",
                    r"\begin{document}\input{child}\input{shared}\end{document}",
                ),
                ("parts/child.tex", "Text."),
                ("child.tex", "Text."),
                ("shared.tex", "Text."),
            ],
            &[
                "main.tex",
                "parts/one.tex",
                "parts/child.tex",
                "shared.tex",
                "child.tex",
            ],
            &[],
        );
    }

    #[test]
    fn pdf_tools_appear_only_for_pdf_reconstructions_and_return_mcp_image_blocks() {
        let paper = Paper::with_project(MAIN_TEX);
        let (plain_access, _) = turn_for(&paper, || chat("a"));
        let plain_names: Vec<_> = plain_access.tool_names().collect();
        assert!(!plain_names.contains(&READ_PDF_PAGE));
        assert!(!plain_names.contains(&CROP_PDF_FIGURE));

        // Seed private PDF reconstruction pages inside paper.root.
        let private = paper.root.join(".research/papertok-reconstruction");
        let pages_dir = private.join("pages");
        fs::create_dir_all(&pages_dir).unwrap();
        // Build a valid minimal 40x30 RGB PNG using standard flate2 via pdf_raster test helper path.
        let mut png_bytes = Vec::new();
        {
            use flate2::{write::ZlibEncoder, Compression};
            use std::io::Write as _;
            let mut raw = Vec::new();
            for _ in 0..30 {
                raw.push(0u8);
                raw.extend_from_slice(&[240u8; 40 * 3]);
            }
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(&raw).unwrap();
            let idat = enc.finish().unwrap();
            let crc32 = |data: &[u8]| {
                let mut crc = 0xffff_ffffu32;
                for &b in data {
                    crc ^= u32::from(b);
                    for _ in 0..8 {
                        let m = (crc & 1).wrapping_neg();
                        crc = (crc >> 1) ^ (0xedb8_8320 & m);
                    }
                }
                !crc
            };
            let push_chunk = |out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]| {
                out.extend_from_slice(&(data.len() as u32).to_be_bytes());
                let start = out.len();
                out.extend_from_slice(tag);
                out.extend_from_slice(data);
                out.extend_from_slice(&crc32(&out[start..]).to_be_bytes());
            };
            png_bytes.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            let mut ihdr = [0u8; 13];
            ihdr[0..4].copy_from_slice(&40u32.to_be_bytes());
            ihdr[4..8].copy_from_slice(&30u32.to_be_bytes());
            ihdr[8] = 8;
            ihdr[9] = 2;
            push_chunk(&mut png_bytes, b"IHDR", &ihdr);
            push_chunk(&mut png_bytes, b"IDAT", &idat);
            push_chunk(&mut png_bytes, b"IEND", &[]);
        }
        let sha = {
            let mut hasher = Sha256::new();
            hasher.update(&png_bytes);
            hasher
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        fs::write(pages_dir.join("page-0001.png"), &png_bytes).unwrap();
        fs::write(
            pages_dir.join("page-0001.txt"),
            "Page one text with constant 0.043.",
        )
        .unwrap();
        fs::write(
            private.join("pdf-pages.json"),
            json!({
                "totalPages": 1,
                "pageStart": 1,
                "pageEnd": 1,
                "scannedLikely": false,
                "pdfSha256": "e".repeat(64),
                "pages": [{"page": 1, "width": 40, "height": 30, "sha256": sha, "charCount": 34}]
            })
            .to_string(),
        )
        .unwrap();

        let (access, _) = turn_for_with_pdf(&paper, || chat("b"), true);
        let names: Vec<_> = access.tool_names().collect();
        assert!(names.contains(&READ_PDF_PAGE));
        assert!(names.contains(&CROP_PDF_FIGURE));

        let opened = access.call(OPEN, &json!({}));
        assert_eq!(opened["isError"], false);
        assert_eq!(
            opened["structuredContent"]["pdfReconstruction"]["totalPages"],
            1
        );

        let page_reply = access.call(READ_PDF_PAGE, &json!({"page": 1}));
        assert_eq!(page_reply["isError"], false);
        // Image responses must omit `structuredContent` so Codex delivers the image block to the model.
        assert!(page_reply.get("structuredContent").is_none());
        let content = page_reply["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], "text");
        let page_meta: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
        assert!(page_meta.get("previewPngBase64").is_none());
        assert_eq!(page_meta["page"], 1);
        assert_eq!(content[1]["type"], "image");
        assert_eq!(content[1]["mimeType"], "image/png");
        assert!(!content[1]["data"].as_str().unwrap().is_empty());

        let crop_reply = access.call(
            CROP_PDF_FIGURE,
            &json!({"page": 1, "x1": 100, "y1": 100, "x2": 900, "y2": 900, "id": "fig-1"}),
        );
        assert_eq!(crop_reply["isError"], false);
        assert!(crop_reply.get("structuredContent").is_none());
        assert_eq!(crop_reply["content"].as_array().unwrap().len(), 2);
        let crop_meta: Value =
            serde_json::from_str(crop_reply["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(crop_meta["path"], "figures/fig-1.png");
        assert_eq!(crop_reply["content"][1]["type"], "image");
    }
}
