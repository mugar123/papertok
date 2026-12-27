//! Editor tools are scoped to the paper and account captured when a turn starts.

use super::{
    contract::AgentPaperContext,
    reader_units,
    translation_job::Source,
    translation_units::{graphics, scan},
};
use crate::editor;
use crate::AppHandle;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use std::{collections::HashMap, path::Path};

pub(crate) const NAMES: [&str; 6] = [
    "editor_open",
    "editor_read_file",
    "editor_write_file",
    "editor_replace_text",
    "editor_build",
    "editor_show_in_reader",
];
const TEXT_BYTES: usize = 24 * 1024;
const BUILD_LOG_BYTES: usize = 16 * 1024;
/// Editor calls in one answer, prepare_reader_edit included: each call that reaches the editor
/// with arguments it can read spends one, even if the editor then refuses it. Whole-paper
/// translations took about 9 s a call (measured 2026-12-09), so these fill about 45 minutes of
/// the editing hour; the largest paper measured, 320 KB of LaTeX, used 222 over two answers.
pub(super) const CALLS_PER_TURN: usize = 300;

#[derive(Debug, Deserialize)]
#[serde(tag = "tool", content = "arguments")]
pub(crate) enum Call {
    #[serde(rename = "editor_open")]
    Open(Open),
    #[serde(rename = "editor_read_file")]
    Read(Read),
    #[serde(skip)]
    Source(String),
    #[serde(rename = "editor_write_file")]
    Write(Write),
    #[serde(rename = "editor_replace_text")]
    Replace(Replace),
    #[serde(skip)]
    Prepare(Replace),
    #[serde(rename = "editor_build")]
    Build(Build),
    #[serde(rename = "editor_show_in_reader")]
    Show(Show),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Open {
    #[serde(default)]
    show_editor: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Build {
    root_file: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Show {
    build_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Read {
    path: String,
    #[serde(default = "first_line")]
    start_line: usize,
    #[serde(default = "default_lines")]
    line_count: usize,
}
fn first_line() -> usize {
    1
}
fn default_lines() -> usize {
    100
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Write {
    path: String,
    content: String,
    expected_revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Replace {
    path: String,
    old_text: String,
    new_text: String,
    expected_revision: String,
}

fn parse(tool: &str, value: &Value) -> Result<Call, String> {
    let arguments = if value.is_null() {
        json!({})
    } else {
        value.clone()
    };
    let call: Call = serde_json::from_value(json!({"tool": tool, "arguments": arguments}))
        .map_err(|_| {
            "Invalid editor arguments. Use only the fields listed in the tool schema.".to_owned()
        })?;
    let (path, revision, texts): (&str, Option<&str>, Vec<&str>) = match &call {
        Call::Open(_) => return Ok(call),
        Call::Build(build) => match &build.root_file {
            Some(path) => (path, None, vec![]),
            None => return Ok(call),
        },
        Call::Show(show) => {
            if show.build_id.len() != 64
                || !show
                    .build_id
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            {
                return Err(
                    "buildId must be the identifier returned by a successful editor_build.".into(),
                );
            }
            return Ok(call);
        }
        Call::Read(read) => {
            if read.start_line == 0 || !(1..=200).contains(&read.line_count) {
                return Err(
                    "startLine must be positive and lineCount must be between 1 and 200.".into(),
                );
            }
            (&read.path, None, vec![])
        }
        Call::Source(path) => (path, None, vec![]),
        Call::Write(write) => (
            &write.path,
            Some(&write.expected_revision),
            vec![&write.content],
        ),
        Call::Replace(replace) | Call::Prepare(replace) => {
            if replace.old_text.is_empty() {
                return Err("oldText must not be empty.".into());
            }
            (
                &replace.path,
                Some(&replace.expected_revision),
                vec![&replace.old_text, &replace.new_text],
            )
        }
    };
    if path.is_empty()
        || path.len() > 1024
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("path must name a file inside this paper's project.".into());
    }
    if revision.is_some_and(|revision| {
        revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err("expectedRevision must be the revision returned by editor_read_file.".into());
    }
    if texts
        .iter()
        .any(|text| text.len() > TEXT_BYTES || text.contains('\0'))
    {
        return Err(
            "An edit is too large. Use editor_replace_text for one smaller passage at a time."
                .into(),
        );
    }
    Ok(call)
}

/// The file, revision and passage a checked preparation names, and the bytes of text it adds to
/// the plan.
pub(super) struct Passage {
    pub(super) path: String,
    pub(super) revision: String,
    pub(super) old_text: String,
    pub(super) bytes: usize,
}

/// A preparation must survive both the MCP request and the provider's event envelope intact.
/// A path that names no file of the project is said first: splitting the passage would not help.
pub(super) fn prepare_arguments(arguments: &Value) -> Result<Passage, String> {
    let path = arguments["path"]
        .as_str()
        .ok_or("Pass a path from editor_read_file.")?;
    source_path(path)?;
    let size = arguments.to_string().len();
    if size > TEXT_BYTES {
        return Err(format!("The prepared edit is {size} bytes as JSON; the limit is 24,576. Split it into smaller exact passages and prepare each."));
    }
    let Call::Replace(edit) = parse("editor_replace_text", arguments)? else {
        return Err("A prepared edit must describe an exact replacement.".into());
    };
    Ok(Passage {
        bytes: edit.old_text.len() + edit.new_text.len(),
        path: edit.path,
        revision: edit.expected_revision,
        old_text: edit.old_text,
    })
}

/// A preparation the editor refused; its status tells the agent whether it can prepare the
/// passage again.
pub(super) fn refused(status: &str, message: &str) -> Value {
    json!({"success": false, "status": status, "message": message})
}

pub(super) fn source_path(path: &str) -> Result<(), String> {
    parse("editor_read_file", &json!({"path": path})).map(|_| ())
}

pub(crate) fn input_path(literal: &str, main: bool) -> String {
    // TeX tries the extra suffix even when the name already contains a dot.
    if main || literal.to_ascii_lowercase().ends_with(".tex") {
        literal.to_owned()
    } else {
        format!("{literal}.tex")
    }
}

pub(crate) fn non_prose_input(path: &str) -> bool {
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

fn unparsed_source() -> Value {
    refused(
        "unparsed_source",
        "PaperTok could not read this paper’s LaTeX well enough to translate it in parallel. Prepare the passages with prepare_reader_edit instead.",
    )
}

type Handler = dyn Fn(Call) -> Result<Value, String> + Send + Sync;
type Preflight = dyn Fn() -> Option<Option<&'static str>> + Send + Sync;

pub(crate) struct Access {
    handler: Box<Handler>,
    preflight: Box<Preflight>,
    /// Canonical Reader-native text (`(revision, content)`) when the open paper has Reader full text.
    reader_text: Option<(String, String)>,
    // Serializes edits with turn revocation. A call accepted before revocation
    // completes; no queued call can write after the turn has been revoked.
    remaining: Mutex<Option<usize>>,
    /// When the answer began, for the time each receipt says is left.
    opened: Instant,
}

impl Access {
    /// An editor with no remembered conversion verdicts.
    #[cfg(test)]
    pub(super) fn new(
        handler: impl Fn(Call) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Self::with_preflight(|| None, handler)
    }

    /// `preflight` reads the remembered conversion verdict for the current source.
    #[cfg(test)]
    pub(super) fn with_preflight(
        preflight: impl Fn() -> Option<Option<&'static str>> + Send + Sync + 'static,
        handler: impl Fn(Call) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Self::with_reader_text(preflight, None, handler)
    }

    pub(super) fn with_reader_text(
        preflight: impl Fn() -> Option<Option<&'static str>> + Send + Sync + 'static,
        reader_text: Option<String>,
        handler: impl Fn(Call) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Arc<Self> {
        let reader_text = reader_text
            .filter(|text| !text.is_empty())
            .map(|content| (reader_units::revision(&content), content));
        Arc::new(Self {
            handler: Box::new(handler),
            preflight: Box::new(preflight),
            reader_text,
            remaining: Mutex::new(Some(CALLS_PER_TURN)),
            opened: Instant::now(),
        })
    }

    /// The canonical `(revision, content)` of `papertok-reader-text` when the open paper has Reader text.
    pub(super) fn reader_text(&self) -> Option<(&str, &str)> {
        self.reader_text
            .as_ref()
            .map(|(revision, content)| (revision.as_str(), content.as_str()))
    }

    /// Minutes left of the hour an editing answer gets, counted from its start. Until the answer
    /// starts an edit, preparation or build, the turn runner ends it after ten minutes instead.
    pub(super) fn minutes_left(&self) -> u64 {
        super::turn::EDITING_TURN_LIMIT
            .saturating_sub(self.opened.elapsed())
            .as_secs()
            / 60
    }

    pub(crate) fn revoke(&self) {
        *self
            .remaining
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    pub(crate) fn call(&self, tool: &str, arguments: &Value) -> Value {
        self.invoke(parse(tool, arguments), true)
    }

    pub(super) fn prepare(&self, arguments: &Value) -> Value {
        self.prepare_passage(arguments, true)
    }

    pub(super) fn prepare_passage(&self, arguments: &Value, charge: bool) -> Value {
        let call = prepare_arguments(arguments).and_then(|_| {
            match parse("editor_replace_text", arguments)? {
                Call::Replace(edit) => Ok(Call::Prepare(edit)),
                _ => Err("A prepared edit must describe an exact replacement.".into()),
            }
        });
        self.invoke(call, charge)
    }

    /// `Some(Some(reason))` when the current source is known not to convert to Reader
    /// text, `Some(None)` when it is known to convert. Never runs a conversion and spends
    /// no editor call.
    pub(super) fn preflight_known(&self) -> Option<Option<&'static str>> {
        (self.preflight)()
    }

    pub(super) fn translation_call(&self) -> Result<usize, &'static str> {
        let mut budget = self
            .remaining
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let left = budget.as_mut().ok_or("turn_ended")?;
        *left = left.checked_sub(1).ok_or("call_limit")?;
        Ok(*left)
    }

    pub(super) fn translation_files(&self, root: &str) -> Result<Vec<Source>, Value> {
        let mut files = Vec::new();
        let mut seen = HashMap::new();
        let mut pending = vec![(root.to_owned(), false)];
        'files: while let Some((literal, subfile_dir)) = pending.pop() {
            let main = files.is_empty();
            let mut path = input_path(&literal, main);
            let (revision, content) = loop {
                if !main && path.eq_ignore_ascii_case("papertok-reader-annotations.tex") {
                    continue 'files;
                }
                if let Some(&has_inputs) = seen.get(&path) {
                    if subfile_dir && has_inputs {
                        return Err(unparsed_source());
                    }
                    continue 'files;
                }
                if let Some(file) = self.source(&path)? {
                    break file;
                }
                if main {
                    return Err(refused(
                        "unavailable",
                        &format!("The main source file {path} is missing."),
                    ));
                }
                if path == literal {
                    return Err(refused("unparsed_source", &format!("The paper includes {path}, but it is missing from the project. Prepare the passages with prepare_reader_edit instead.")));
                }
                if non_prose_input(&literal) {
                    continue 'files;
                }
                path.clone_from(&literal);
            };
            let scan = scan(&content).ok_or_else(unparsed_source)?;
            // A subfile changes the base directory for its own inputs.
            if subfile_dir && !scan.includes.is_empty() {
                return Err(unparsed_source());
            }
            seen.insert(path.clone(), !scan.includes.is_empty());
            pending.extend(scan.includes.into_iter().rev().map(|include| {
                let path = include.path.trim_start_matches("./");
                (path.to_owned(), include.subfile && path.contains('/'))
            }));
            files.push(Source {
                path,
                revision,
                units: scan.units,
                frozen: scan.frozen,
                content,
            });
        }
        if files.iter().all(|file| file.units.is_empty())
            && files.iter().any(|file| file.frozen > 0)
        {
            return Err(unparsed_source());
        }
        Ok(files)
    }

    pub(super) fn source(&self, path: &str) -> Result<Option<(String, String)>, Value> {
        let unavailable =
            |message: String| refused("unavailable", &format!("Could not read {path}. {message}"));
        source_path(path).map_err(unavailable)?;
        let budget = self
            .remaining
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if budget.is_none() {
            return Err(refused("turn_ended", "This answer has ended."));
        }
        if path == reader_units::PATH {
            return Ok(self
                .reader_text()
                .map(|(revision, content)| (revision.to_owned(), content.to_owned())));
        }
        let mut file = (self.handler)(Call::Source(path.to_owned())).map_err(unavailable)?;
        if file.is_null() {
            return Ok(None);
        }
        if file["success"] == false {
            return Err(file);
        }
        let (Value::String(revision), Value::String(content)) =
            (file["revision"].take(), file["content"].take())
        else {
            return Err(unavailable(
                "The editor could not read the paper’s source.".into(),
            ));
        };
        Ok(Some((revision, content)))
    }

    fn invoke(&self, call: Result<Call, String>, charge: bool) -> Value {
        let mut budget = self
            .remaining
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let answer = call.and_then(|call| {
            let remaining = budget
                .as_mut()
                .ok_or("This agent turn has ended; no editor operation was performed.")?;
            // Its own status: a version being prepared keeps its passages for the next answer.
            if charge && *remaining == 0 {
                return Ok(refused(
                    "call_limit",
                    "This turn reached its editor call limit. Tell the reader what remains.",
                ));
            }
            if charge {
                *remaining -= 1;
            }
            if let Call::Prepare(edit) = &call {
                if edit.path == reader_units::PATH {
                    let Some((revision, content)) = self.reader_text() else {
                        return Ok(refused(
                            "unavailable",
                            "This paper has no Reader full text available.",
                        ));
                    };
                    if edit.expected_revision != revision {
                        return Ok(refused(
                            "stale_revision",
                            "The Reader text changed. Read papertok-reader-text again before preparing the proposal.",
                        ));
                    }
                    return Ok(passage_answer(content, &edit.old_text, Some(&edit.new_text)));
                }
                if graphics(&edit.old_text) != graphics(&edit.new_text) {
                    return Ok(refused("figures_changed", "This passage changes a drawing, an image or code. Prepare it again with those parts copied exactly as they are."));
                }
            }
            if let Call::Read(read) = &call {
                if read.path == reader_units::PATH {
                    let Some((revision, content)) = self.reader_text() else {
                        return Err(
                            "This paper has no Reader text. Open its LaTeX source with editor_open instead."
                                .into(),
                        );
                    };
                    return read_lines(
                        reader_units::PATH,
                        revision,
                        content,
                        read.start_line,
                        read.line_count,
                    );
                }
            }
            if let Call::Write(write) = &call {
                if write.path == reader_units::PATH {
                    return Err("papertok-reader-text is read-only. Use prepare_reader_edit and offer_reader_version to propose a Reader version.".into());
                }
            }
            if let Call::Replace(replace) = &call {
                if replace.path == reader_units::PATH {
                    return Err("papertok-reader-text is read-only. Use prepare_reader_edit and offer_reader_version to propose a Reader version.".into());
                }
            }
            (self.handler)(call)
        });
        let (mut body, failed) = match answer {
            Ok(value) => {
                let failed = value.get("success").and_then(Value::as_bool) == Some(false);
                (value, failed)
            }
            Err(message) => (json!({"status": "error", "message": message}), true),
        };
        body["editorBudget"] = json!({
            "remainingCalls": budget.unwrap_or(0),
            "callLimit": CALLS_PER_TURN,
            "minutesLeft": self.minutes_left(),
            "textBytesPerField": TEXT_BYTES,
        });
        json!({"content": [{"type": "text", "text": body.to_string()}], "structuredContent": body, "isError": failed})
    }
}

pub(crate) fn for_paper(app: AppHandle, uid: String, paper: &AgentPaperContext) -> Arc<Access> {
    let paper_key = paper.key.clone();
    let arxiv_id = paper.arxiv_id.clone();
    let source_id = paper.source_id.clone();
    let session = Arc::new(editor::session(&uid));
    let preflight = {
        let (app, session, paper_key) = (app.clone(), session.clone(), paper_key.clone());
        let original = source_id.is_none();
        move || {
            if original {
                editor::preflight_known(&app, session.as_ref().as_ref().ok()?, &paper_key)
            } else {
                None
            }
        }
    };
    let reader_text = paper.reader_text.clone();
    Access::with_reader_text(preflight, reader_text, move |call| {
        let lease = session.as_ref().as_ref().map_err(Clone::clone)?;
        lease.check()?;
        let source_id = source_id.as_deref();
        match call {
            Call::Open(open) => {
                let answer = if let Some(id) = source_id {
                    let project = editor::reader_source::open(&app, lease, &paper_key, id, None)?
                        .ok_or("My version’s source is still being prepared. Open it in Editor and try again.")?;
                    json!(project)
                } else {
                    let project = editor::open_project_with_session(&app, lease, &paper_key, arxiv_id.as_deref())?
                        .ok_or("Original LaTeX is unavailable for this paper. The reader can import source in Editor, or prepare a reconstruction there when full reader text is available.")?;
                    let mut answer = json!(project);
                    let annotations = editor::reader_annotations_state_with_session(&app, lease, &paper_key)?;
                    answer["readerAnnotations"] = json!({
                        "annotations": annotations.annotations,
                        "revision": annotations.revision,
                        "hasVerifiedSnapshot": annotations.has_verified_snapshot,
                        "reconciliationError": annotations.reconciliation_error
                    });
                    // After reconciliation, so the verdict is for the source the agent sees.
                    editor::spawn_preflight(&app, lease, &paper_key);
                    answer
                };
                lease.check()?;
                app.emit(
                    "editor-project-opened",
                    json!({"uid": uid, "paperKey": paper_key, "sourceId": source_id, "showEditor": open.show_editor}),
                )
                .map_err(|_| "The source opened, but the editor view could not be notified.".to_owned())?;
                Ok(answer)
            }
            Call::Read(read) => {
                let file = editor::read_project_file_with_session(&app, lease, &paper_key, source_id, &read.path)?;
                read_lines(
                    &file.path,
                    &file.revision,
                    &file.content,
                    read.start_line,
                    read.line_count,
                )
            }
            Call::Source(_) | Call::Prepare(_) if source_id.is_some() => {
                Ok(refused("unavailable", "Prepare this change from papertok-reader-text. The selected version has a separate local source."))
            }
            Call::Source(path) => {
                match editor::read_translation_file_with_session(&app, lease, &paper_key, &path) {
                    Ok(Some(file)) => Ok(json!({"revision":file.revision,"content":file.content})),
                    Ok(None) => Ok(Value::Null),
                    Err(editor::ProposalRefusal {
                        code: Some(code),
                        message,
                    }) => Ok(refused(code, &message)),
                    Err(error) => Err(error.message),
                }
            }
            Call::Write(write) => {
                let file = editor::write_agent_file(
                    &app,
                    lease,
                    &paper_key,
                    source_id,
                    &write.path,
                    &write.content,
                    &write.expected_revision,
                )?;
                Ok(json!({"path": file.path, "revision": file.revision, "status": "saved"}))
            }
            Call::Prepare(replace) => {
                match editor::read_proposal_file_with_session(
                    &app,
                    lease,
                    &paper_key,
                    &replace.path,
                    &replace.expected_revision,
                    |content| replace_once(content, &replace.old_text, &replace.new_text).ok(),
                ) {
                    Ok(file) => Ok(passage_answer(&file.content, &replace.old_text, None)),
                    Err(editor::ProposalRefusal {
                        code: Some(code),
                        message,
                    }) => Ok(refused(code, &message)),
                    Err(editor::ProposalRefusal {
                        code: None,
                        message,
                    }) => Err(message),
                }
            }
            Call::Replace(replace) => {
                let file =
                    editor::read_project_file_with_session(&app, lease, &paper_key, source_id, &replace.path)?;
                let content = replacement_content(&file, &replace)?;
                let file = editor::write_agent_file(
                    &app,
                    lease,
                    &paper_key,
                    source_id,
                    &replace.path,
                    &content,
                    &replace.expected_revision,
                )?;
                Ok(json!({"path": file.path, "revision": file.revision, "status": "saved"}))
            }
            Call::Build(build) => {
                if let Some(id) = source_id {
                    if build.root_file.as_deref().is_some_and(|file| file != editor::reader_source::MAIN) {
                        return Err("Choose my-version.tex to build My version.".into());
                    }
                    let result = editor::reader_source::build(&app, lease, &paper_key, id, false)?
                        .ok_or("Reader is still preparing the PDF for this version. Wait for it before trying again.")?;
                    if let Some(preview) = result.build_id.as_deref().filter(|build| *build != id) {
                        editor::reader_source::attached(&app, lease, &paper_key, preview);
                    }
                    return build_answer(result, 0);
                }
                let built = editor::build_project_with_session(
                    &app,
                    lease,
                    &paper_key,
                    build.root_file.as_deref(),
                )?;
                build_answer(built.build, built.unplaced_annotations)
            }
            Call::Show(show) => Ok(show_answer(editor::show_in_reader(
                &app,
                lease,
                &paper_key,
                source_id,
                Some(&show.build_id),
                None,
                false,
            )?)),
        }
    })
}

fn build_answer(build: editor::Build, unplaced_annotations: usize) -> Result<Value, String> {
    if build.success && build.build_id.as_deref().is_none_or(str::is_empty) {
        return Err(
            "The compiler returned no saved PDF identifier. The build could not be verified."
                .into(),
        );
    }
    let mut start = build.log.len().saturating_sub(BUILD_LOG_BYTES);
    while !build.log.is_char_boundary(start) {
        start += 1;
    }
    let mut answer = json!({
        "success": build.success,
        "status": if build.success { "built" } else { "failed" },
        "log": &build.log[start..],
        "logTruncated": start > 0,
        "unplacedAnnotations": unplaced_annotations,
    });
    if build.success {
        answer["buildId"] = json!(build.build_id);
        answer["builtAt"] = json!(build.built_at);
        answer["sourceRevision"] = json!(build.source_revision);
        answer["readerText"] = json!(if build.reader_error.is_some() {
            "unavailable"
        } else {
            "available"
        });
        if let Some(error) = build.reader_error {
            answer["readerError"] = json!(error);
        }
    }
    Ok(answer)
}

fn show_answer(build: editor::ReaderBuild) -> Value {
    let mut answer = json!(build);
    if !build.text_available {
        answer["shownAs"] = json!("pdf");
    }
    answer
}

fn read_lines(
    path: &str,
    revision: &str,
    content: &str,
    start: usize,
    count: usize,
) -> Result<Value, String> {
    // A Reader paragraph may occupy one line longer than the entire response budget.
    // Count its chunks as lines without inserting newlines into the text the agent copies.
    let lines = content.split_inclusive('\n').flat_map(|mut line| {
        std::iter::from_fn(move || {
            if line.is_empty() {
                return None;
            }
            let end = if path == reader_units::PATH && line.len() > TEXT_BYTES {
                reader_units::prefix_len(line, TEXT_BYTES)
            } else {
                line.len()
            };
            let (part, rest) = line.split_at(end);
            line = rest;
            Some(part)
        })
    });
    let total = lines.clone().count();
    if start.saturating_sub(1) > total {
        return Err("startLine is past the end of this file.".into());
    }
    let mut selected = String::new();
    let mut returned = 0;
    for line in lines.skip(start - 1).take(count) {
        if selected.len() + line.len() > TEXT_BYTES {
            break;
        }
        selected.push_str(line);
        returned += 1;
    }
    if returned == 0 && start <= total {
        return Err(
            "This line is too large for the agent editor. Edit it in the source view.".into(),
        );
    }
    Ok(
        json!({"path": path, "revision": revision, "content": selected, "startLine": start,
        "lineCount": returned, "totalLines": total, "hasMore": start - 1 + returned < total}),
    )
}

fn replacement_content(file: &editor::EditorFile, replacement: &Replace) -> Result<String, String> {
    if file.revision != replacement.expected_revision {
        return Err("The file changed. Read it again before editing.".into());
    }
    replace_once(&file.content, &replacement.old_text, &replacement.new_text)
}

fn replace_once(content: &str, old: &str, new: &str) -> Result<String, String> {
    unique_passage(content, old)?;
    Ok(content.replacen(old, new, 1))
}

/// Where the only match of `old` starts, in bytes.
fn unique_passage(content: &str, old: &str) -> Result<usize, String> {
    let first = (!old.is_empty()).then(|| content.find(old)).flatten();
    let unique = first.is_some_and(|first| {
        let next = first + content[first..].chars().next().map_or(0, char::len_utf8);
        !content[next..].contains(old)
    });
    match first {
        Some(first) if unique => Ok(first),
        _ => Err("oldText must match exactly one passage. Read the file and include more surrounding text.".into()),
    }
}

/// A preparation's answer for the file as read: the passage's byte range, which tells overlapping
/// passages apart, or why it does not match.
fn passage_answer(content: &str, old: &str, reader_edit: Option<&str>) -> Value {
    let start = match unique_passage(content, old) {
        Ok(start) => start,
        Err(message) => return refused("not_unique", &message),
    };
    let end = start + old.len();
    let mut answer = json!({"status": "prepared", "start": start, "end": end});
    if let Some(new) = reader_edit {
        // A short replacement may begin inside a header or split a placeholder.
        // Validate the affected lines but reserve only the exact range of the edit.
        let prefix = content[..start].rsplit('\n').next().unwrap_or_default();
        let suffix = content[end..].split('\n').next().unwrap_or_default();
        let original = &content[start - prefix.len()..end + suffix.len()];
        let edited = format!("{prefix}{new}{suffix}");
        match reader_units::validate_prepared_replacement(original, &edited) {
            Err(message) => return refused("invalid_reader_edit", &message),
            Ok(Some(missing)) => answer["missingPlaceholder"] = json!(missing),
            Ok(None) => (),
        }
    }
    answer
}

pub(crate) fn schemas() -> Vec<Value> {
    let path = json!({"type":"string","description":"Relative path from editor_open, inside this paper's project.","maxLength":1024});
    let revision = json!({"type":"string","description":"The exact revision returned by the latest editor_read_file or successful edit.","minLength":64,"maxLength":64});
    let text = json!({"type":"string","maxLength":TEXT_BYTES});
    let tool = |name: &str,
                description: &str,
                properties: Value,
                required: Vec<&str>,
                read_only: bool| {
        json!({
            "name": name, "description": description,
            "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
            "annotations":{"readOnlyHint":read_only,"destructiveHint":!read_only,"openWorldHint":false}
        })
    };
    vec![
        tool(NAMES[0], "Open this paper's existing LaTeX project, or fetch its original arXiv source if available. The local editor returns editorBudget with remainingCalls, callLimit, minutesLeft and textBytesPerField. minutesLeft counts the hour an answer gets once it starts an edit, preparation or build; until then, the answer ends once minutesLeft reaches 50. A request refused before it reaches the editor can omit this receipt. Plan direct edits within that allowance and reserve calls for verification and any requested compilation or display. minutesLeft below 8 is this answer's time limit for edits: if the requested edits are not done by then, stop editing and tell the reader what remains. Leaves the current Reader tab open. Set showEditor to true only when the reader explicitly asks to open the Editor tab. Never fabricates source.", json!({"showEditor":{"type":"boolean","description":"Open the Editor tab. Omit for ordinary source access."}}), vec![], false),
        tool(NAMES[1], "Read the current revision and text. For a Reader version, read papertok-reader-text directly when available. Long Reader paragraphs span multiple lines without added line breaks. While hasMore is true, add lineCount to startLine for the next page. Read every page before replacing a whole source file.", json!({"path":{"type":"string","maxLength":1024,"description":"papertok-reader-text for a Reader version when available, or a relative source path from editor_open."},"startLine":{"type":"integer","minimum":1},"lineCount":{"type":"integer","minimum":1,"maximum":200}}), vec!["path"], true),
        tool(NAMES[2], "Replace a complete text file only after reading all of it. Revision checks preserve concurrent edits. Saves use any live Overleaf connection already enabled by the reader; a local save does not confirm remote delivery.", json!({"path":path,"content":text,"expectedRevision":revision}), vec!["path","content","expectedRevision"], false),
        tool(NAMES[3], "Edit one exact, unique passage in the LaTeX source. For long source translations, group adjacent paragraphs within the text byte limit instead of making one call per sentence or heading; keep intervening mathematics and commands unchanged. Reuse the returned revision for the next edit. Refuses concurrent changes.", json!({"path":path,"oldText":text,"newText":text,"expectedRevision":revision}), vec!["path","oldText","newText","expectedRevision"], false),
        tool(NAMES[4], "Compile this paper's saved source with PaperTok's fixed local PDFLaTeX command. Optional rootFile must be a project-relative source file. Returns explicit success, a bounded log, and buildId only for a saved PDF; never returns PDF bytes. readerText says whether the Reader would show this build as text (available) or as its PDF (unavailable, with readerError saying why). unplacedAnnotations counts the reader's highlights left out of this PDF because they have no place in the source yet. Does not sync Overleaf.", json!({"rootFile":path}), vec![], false),
        tool(NAMES[5], "Show the build identified by editor_build in this paper's Reader tab as its native structured document, preserving its mathematics, figures, highlights and footnotes. A build whose readerText is unavailable is shown as its PDF and answers shownAs \"pdf\": say so, and never describe it as Reader text. Does not navigate through Editor. Refuses missing and replaced builds; reports whether the source changed since compilation. The original paper remains available. Use for a requested source build. When papertok-reader-text is available, use offer_reader_version for Reader translations, rewrites and explanations.", json!({"buildId":{"type":"string","minLength":64,"maxLength":64,"pattern":"^[a-f0-9]{64}$"}}), vec!["buildId"], false),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const REVISION: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    fn includes(source: &str) -> Vec<String> {
        let source = source.to_owned();
        let access = Access::new(move |call| match call {
            Call::Source(path) if path == "main.tex" => {
                Ok(json!({"revision":REVISION,"content":source}))
            }
            Call::Source(path) if path == "plots/data.csv.tex" => Ok(Value::Null),
            Call::Source(_) => Ok(json!({"revision":REVISION,"content":"Body prose."})),
            _ => panic!(),
        });
        access
            .translation_files("main.tex")
            .unwrap()
            .into_iter()
            .skip(1)
            .map(|file| file.path)
            .collect()
    }

    #[test]
    fn translation_follows_only_body_inputs() {
        let source = r"\input{preamble}\begin{document}
            \begin{table}\input{tables/results}\end{table}
            \begin{figure*}\include{figs/plot.tex}\end{figure*}
            \begin{align}\input{math}\end{align}
            \[\input{formula}\] $$\include{formula}$$
            \begin{quote}\input{chapter}\end{quote}
            \input appendix.tex\end{document}";
        assert_eq!(includes(source), ["chapter.tex", "appendix.tex"]);
    }

    #[test]
    fn translation_refuses_missing_includes_and_names_other_read_errors() {
        for missing in [true, false] {
            let access = Access::new(move |call| match call {
                Call::Source(path) if path == "main.tex" => {
                    Ok(json!({"revision":REVISION,"content":r"Prose.\input{missing}"}))
                }
                Call::Source(_) if missing => Ok(Value::Null),
                Call::Source(_) => Err("Invalid UTF-8".into()),
                _ => panic!(),
            });
            let files = access.translation_files("main.tex");
            if missing {
                assert_eq!(files.unwrap_err()["status"], "unparsed_source");
            } else {
                let error = files.unwrap_err().to_string();
                assert!(error.contains("missing.tex") && error.contains("Invalid UTF-8"));
            }
        }
    }

    #[test]
    fn translation_prefers_tex_then_reads_prose_files_as_named() {
        let access = Access::new(|call| {
            let Call::Source(path) = call else { panic!() };
            let content = match path.as_str() {
                "main.tex" => {
                    r"\input{sec.intro}\input{part.ltx}\input{quote.txt}
                    \input{data.csv}\input{plot.pgf}\input{plain}
                    \resizebox{\linewidth}{!}{\input{figs/circuit.tikz}}"
                }
                "sec.intro.tex" | "part.ltx" | "quote.txt" | "plot.pgf.tex" | "plain" => {
                    "Body words."
                }
                "part.ltx.tex"
                | "quote.txt.tex"
                | "data.csv.tex"
                | "plain.tex"
                | "figs/circuit.tikz.tex" => return Ok(Value::Null),
                _ => panic!("unexpected read of {path}"),
            };
            Ok(json!({"revision":REVISION, "content":content}))
        });
        let files = access.translation_files("main.tex").unwrap();
        assert_eq!(
            files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            [
                "main.tex",
                "sec.intro.tex",
                "part.ltx",
                "quote.txt",
                "plot.pgf.tex",
                "plain"
            ]
        );
    }

    #[test]
    fn translation_refuses_nested_inputs_relative_to_a_subfile_directory() {
        for main in [
            r"\subfile{dir/name}",
            r"\input{dir/name}\subfileinclude{dir/name}",
        ] {
            let access = Access::new(move |call| {
                let Call::Source(path) = call else { panic!() };
                let content = match path.as_str() {
                    "main.tex" => main,
                    "dir/name.tex" => r"\begin{document}\input{child}\end{document}",
                    "child.tex" => "Wrong directory.",
                    _ => panic!(),
                };
                Ok(json!({"revision":REVISION, "content":content}))
            });
            assert_eq!(
                access.translation_files("main.tex").unwrap_err()["status"],
                "unparsed_source"
            );
        }
    }

    #[test]
    fn translation_only_follows_literal_latex_files_in_the_paper() {
        let source = r#"
            \begin{document}
            \input{./intro}
            \verb|\input{example}|
            \begin{verbatim}\include{example}\end{verbatim}
            % \input{commented}
            \input{papertok-reader-annotations.tex}
            \input{plots/data.csv}
            \input % comment
              sections/one.tex
            \include{sections/two}
            \end{document}
            \include{late}
        "#;
        assert_eq!(
            includes(source),
            ["intro.tex", "sections/one.tex", "sections/two.tex"]
        );
    }

    #[test]
    fn retired_source_note_tool_is_neither_advertised_nor_callable() {
        assert!(schemas()
            .iter()
            .all(|tool| tool["name"] != "editor_add_note"));
        let access = Access::new(|_| panic!("a retired source note reached the handler"));
        assert_eq!(access.call("editor_add_note", &json!({"path":"main.tex","quote":"passage","note":"note","expectedRevision":REVISION}))["isError"], true);
    }

    #[test]
    fn no_editor_call_can_choose_an_account_or_another_paper() {
        assert!(parse("editor_open", &Value::Null).is_ok());
        for arguments in [
            json!({"uid":"someone-else"}),
            json!({"paperKey":"other"}),
            json!({"projectId":"other"}),
        ] {
            assert!(parse("editor_open", &arguments).is_err());
        }
        for path in [
            "/etc/passwd",
            "../main.tex",
            "a/../main.tex",
            "a\\main.tex",
            "./main.tex",
            "a//main.tex",
            "a\0.tex",
        ] {
            assert!(
                parse("editor_read_file", &json!({"path":path})).is_err(),
                "{path}"
            );
        }
        assert!(parse(
            "editor_read_file",
            &json!({"path":"sections/introduction.tex"})
        )
        .is_ok());
    }

    #[test]
    fn opening_source_accepts_only_an_optional_explicit_navigation_boolean() {
        assert_eq!(
            schemas()[0]["inputSchema"]["properties"]["showEditor"]["type"],
            "boolean"
        );
        let access = Access::new(|call| match call {
            Call::Open(open) => Ok(json!({"showEditor": open.show_editor})),
            _ => panic!("expected source access"),
        });
        for (arguments, expected) in [
            (Value::Null, false),
            (json!({}), false),
            (json!({"showEditor": false}), false),
            (json!({"showEditor": true}), true),
        ] {
            let answer = access.call("editor_open", &arguments);
            assert_eq!(answer["isError"], false);
            assert_eq!(answer["structuredContent"]["showEditor"], expected);
        }
        for arguments in [
            json!({"showEditor": "true"}),
            json!({"showEditor": null}),
            json!({"showEditor": 1}),
            json!({"showEditor": true, "paperKey": "other"}),
        ] {
            assert!(parse("editor_open", &arguments).is_err(), "{arguments}");
        }
    }

    #[test]
    fn prepared_edits_use_exact_source_validation_without_a_write_call() {
        let source = editor::EditorFile {
            path: "main.tex".into(),
            revision: REVISION.into(),
            content: "Before.\nOriginal \\cite{reference}.\nAfter.".into(),
        };
        let access = Access::new(move |call| {
            let Call::Prepare(edit) = call else {
                panic!("preparation reached a write operation")
            };
            assert_eq!(edit.old_text, "Original \\cite{reference}.");
            assert_eq!(edit.new_text, "Traducción \\cite{reference}.");
            let proposed = replacement_content(&source, &edit)?;
            assert_eq!(proposed, "Before.\nTraducción \\cite{reference}.\nAfter.");
            assert_eq!(
                source.content,
                "Before.\nOriginal \\cite{reference}.\nAfter."
            );
            Ok(json!({"status": "prepared"}))
        });
        let args = json!({"path":"main.tex", "expectedRevision":REVISION, "oldText":"Original \\cite{reference}.", "newText":"Traducción \\cite{reference}."});
        assert_eq!(
            access.prepare(&args)["structuredContent"]["status"],
            "prepared"
        );
        let mut stale = args.clone();
        stale["expectedRevision"] = json!("0".repeat(64));
        assert_eq!(access.prepare(&stale)["isError"], true);
        assert_eq!(
            access.call("prepare_reader_edit", &args)["isError"],
            true,
            "only the reader proposal owner exposes preparations"
        );
        access.revoke();
        assert_eq!(access.prepare(&args)["isError"], true);
    }

    #[test]
    fn preparation_validation_preserves_source_whitespace_and_bounds_the_serialized_payload() {
        let valid = json!({"path":"main.tex", "expectedRevision":REVISION, "oldText":" a\n", "newText":" b\n"});
        assert_eq!(prepare_arguments(&valid).unwrap().bytes, 6);
        for (field, value) in [
            ("path", json!("../main.tex")),
            ("oldText", json!("")),
            ("newText", json!("nul\0")),
            ("expectedRevision", json!("stale")),
            ("extra", json!(true)),
            ("oldText", json!("\\".repeat(13_000))),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            assert!(prepare_arguments(&invalid).is_err(), "{field}");
        }
        let file = editor::EditorFile {
            path: "main.tex".into(),
            revision: REVISION.into(),
            content: "x aaa x".into(),
        };
        let edit = Replace {
            path: "main.tex".into(),
            expected_revision: REVISION.into(),
            old_text: "aa".into(),
            new_text: "z".into(),
        };
        assert!(
            replacement_content(&file, &edit).is_err(),
            "overlapping occurrences are ambiguous"
        );
    }

    #[test]
    fn writes_need_a_revision_and_bounded_content() {
        assert!(parse(
            "editor_write_file",
            &json!({"path":"main.tex","content":"text"})
        )
        .is_err());
        assert!(parse(
            "editor_write_file",
            &json!({"path":"main.tex","content":"text","expectedRevision":"old"})
        )
        .is_err());
        assert!(parse("editor_write_file", &json!({"path":"main.tex","content":"x".repeat(TEXT_BYTES + 1),"expectedRevision":REVISION})).is_err());
        assert!(parse(
            "editor_write_file",
            &json!({"path":"main.tex","content":"","expectedRevision":REVISION})
        )
        .is_ok());
    }

    #[test]
    fn building_and_showing_accept_only_project_files_and_a_returned_build_identifier() {
        assert!(parse("editor_build", &Value::Null).is_ok());
        assert!(parse("editor_build", &json!({"rootFile":"chapters/main.tex"})).is_ok());
        for arguments in [
            json!({"rootFile":"../main.tex"}),
            json!({"rootFile":"/tmp/main.tex"}),
            json!({"rootFile":"main.tex","command":"sh"}),
            json!({"rootFile":"main.tex","uid":"other-account"}),
            json!({"rootFile":"main.tex","paperKey":"other-paper"}),
        ] {
            assert!(parse("editor_build", &arguments).is_err());
        }
        assert!(parse("editor_show_in_reader", &json!({"buildId":REVISION})).is_ok());
        for arguments in [
            Value::Null,
            json!({"buildId":"../paper.pdf"}),
            json!({"buildId":"latest"}),
            json!({"buildId":REVISION,"path":"paper.pdf"}),
            json!({"buildId":REVISION,"uid":"other-account"}),
            json!({"buildId":REVISION,"paperKey":"other-paper"}),
        ] {
            assert!(parse("editor_show_in_reader", &arguments).is_err());
        }
    }

    fn compiled(success: bool) -> editor::Build {
        editor::Build {
            success,
            pdf_base64: Some("JVBERi0xLjQ=".into()),
            log: "Output written on main.pdf.".into(),
            build_id: Some(REVISION.into()),
            built_at: Some("2026-12-02T12:00:00Z".into()),
            source_revision: Some(REVISION.into()),
            reader_error: None,
        }
    }

    #[test]
    fn compilation_reports_metadata_and_a_bounded_log_without_sending_the_pdf() {
        let mut build = compiled(true);
        build.log = format!(
            "{}\nOutput written on main.pdf.",
            "é".repeat(BUILD_LOG_BYTES)
        );
        let answer = build_answer(build, 0).unwrap();
        assert_eq!(answer["success"], true);
        assert_eq!(answer["buildId"], REVISION);
        assert_eq!(answer["builtAt"], "2026-12-02T12:00:00Z");
        assert_eq!(answer["sourceRevision"], REVISION);
        assert_eq!(answer["logTruncated"], true);
        let log = answer["log"].as_str().unwrap();
        assert!(log.len() <= BUILD_LOG_BYTES);
        assert!(log.ends_with("Output written on main.pdf."));
        assert!(answer.get("pdfBase64").is_none());
        assert!(!answer.to_string().contains("JVBERi0xLjQ="));

        let mut missing = compiled(true);
        missing.build_id = None;
        assert!(build_answer(missing, 0).is_err());
    }

    #[test]
    fn a_build_says_how_many_highlights_it_left_out() {
        let answer = build_answer(compiled(true), 2).unwrap();
        assert_eq!(answer["status"], "built");
        assert_eq!(answer["unplacedAnnotations"], 2);
        assert_eq!(
            build_answer(compiled(true), 0).unwrap()["unplacedAnnotations"],
            0
        );
        let build = schemas()
            .into_iter()
            .find(|tool| tool["name"] == "editor_build")
            .unwrap();
        assert!(build["description"]
            .as_str()
            .unwrap()
            .contains("unplacedAnnotations"));
    }

    #[test]
    fn a_build_says_whether_it_has_reader_text() {
        let answer = build_answer(compiled(true), 0).unwrap();
        assert_eq!(answer["readerText"], "available");
        assert!(answer.get("readerError").is_none());

        let mut pdf_only = compiled(true);
        pdf_only.reader_error = Some("This template cannot be converted to Reader text.".into());
        let answer = build_answer(pdf_only, 0).unwrap();
        assert_eq!(answer["status"], "built");
        assert_eq!(answer["buildId"], REVISION);
        assert_eq!(answer["readerText"], "unavailable");
        assert_eq!(
            answer["readerError"],
            "This template cannot be converted to Reader text."
        );

        let failed = build_answer(compiled(false), 0).unwrap();
        assert!(failed.get("readerText").is_none());
        assert!(failed.get("readerError").is_none());
    }

    fn shown(text_available: bool) -> editor::ReaderBuild {
        editor::ReaderBuild {
            build_id: REVISION.into(),
            built_at: "2026-12-02T12:00:00Z".into(),
            source_revision: REVISION.into(),
            annotations_revision: None,
            current_source_revision: REVISION.into(),
            stale: false,
            root_file: "main.tex".into(),
            source: "import".into(),
            text_available,
            has_pdf: true,
            pdf_only: !text_available,
            reader_error: (!text_available)
                .then(|| "This template cannot be converted to Reader text.".into()),
            publication: None,
        }
    }

    #[test]
    fn a_build_without_reader_text_is_shown_as_a_pdf() {
        let answer = show_answer(shown(false));
        assert_eq!(answer["buildId"], REVISION);
        assert_eq!(answer["shownAs"], "pdf");
        assert_eq!(answer["textAvailable"], false);
        assert_eq!(
            answer["readerError"],
            "This template cannot be converted to Reader text."
        );
        let answer = show_answer(shown(true));
        assert!(answer.get("shownAs").is_none());
        assert_eq!(answer["textAvailable"], true);

        let show = schemas()
            .into_iter()
            .find(|tool| tool["name"] == "editor_show_in_reader")
            .unwrap();
        let description = show["description"].as_str().unwrap();
        assert!(!description.contains("failed conversions"));
        assert!(description.contains("shownAs"));
    }

    #[test]
    fn a_failed_compilation_returns_its_log_as_an_error_without_reusing_a_previous_pdf() {
        let access = Access::new(|_| {
            let mut build = compiled(false);
            build.log = "! Missing package: unavailable.sty".into();
            build_answer(build, 0)
        });
        let result = access.call("editor_build", &json!({}));
        assert_eq!(result["isError"], true);
        let answer = &result["structuredContent"];
        assert_eq!(answer["success"], false);
        assert_eq!(answer["status"], "failed");
        assert_eq!(answer["log"], "! Missing package: unavailable.sty");
        assert!(answer.get("buildId").is_none());
        assert!(answer.get("pdfBase64").is_none());
    }

    #[test]
    fn revoked_build_and_reader_calls_never_reach_the_native_handler() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let access = Access::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"success":true}))
        });
        access.revoke();
        assert_eq!(access.call("editor_build", &json!({}))["isError"], true);
        assert_eq!(
            access.call("editor_show_in_reader", &json!({"buildId":REVISION}))["isError"],
            true
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_long_reader_paragraph_can_be_read_in_full_without_splitting_a_token() {
        let body = format!("{}⟪M0⟫ {}.", "x".repeat(24_573), "語".repeat(9_000));
        let content = format!("<<<b:0>>>\n{body}\n\n<<<b:1>>>\nLast paragraph.\n");
        let access = Access::with_reader_text(
            || None,
            Some(content.clone()),
            |_| panic!("Reader text must not open a project"),
        );
        let mut start = 1;
        let mut read = String::new();
        loop {
            let result = access.call(
                "editor_read_file",
                &json!({"path":reader_units::PATH, "startLine":start}),
            );
            assert_eq!(result["isError"], false);
            let page = &result["structuredContent"];
            let text = page["content"].as_str().unwrap();
            assert!(!text.is_empty() && text.len() <= 24 * 1024);
            assert!(reader_units::extract_tokens(text).is_ok());
            read.push_str(text);
            start += page["lineCount"].as_u64().unwrap();
            if page["hasMore"] == false {
                assert_eq!(page["totalLines"], start - 1);
                break;
            }
        }
        assert_eq!(read, content);
    }

    #[test]
    fn line_reads_preserve_text_and_report_the_remaining_lines() {
        assert_eq!(
            read_lines("main.tex", REVISION, "first\r\nsecond\nthird", 2, 1).unwrap(),
            json!({
                "path":"main.tex","revision":REVISION,"content":"second\n","startLine":2,"lineCount":1,"totalLines":3,"hasMore":true
            })
        );
        assert_eq!(
            read_lines("main.tex", REVISION, "first\r\nsecond\nthird", 3, 10).unwrap()["content"],
            "third"
        );
        assert_eq!(
            read_lines("main.tex", REVISION, "first\r\nsecond\nthird", 3, 10).unwrap()["hasMore"],
            false
        );
        assert!(read_lines("main.tex", REVISION, "x", usize::MAX, 1).is_err());
        assert!(read_lines("main.tex", REVISION, &"x".repeat(TEXT_BYTES + 1), 1, 1).is_err());
        assert_eq!(
            read_lines("main.tex", REVISION, "", 1, 10).unwrap()["content"],
            ""
        );
    }

    #[test]
    fn replacement_preserves_every_other_byte_and_rejects_ambiguous_or_missing_text() {
        assert_eq!(
            replace_once(
                "\\section{Result}\nA result.\n\\includegraphics{image.png}\n",
                "A result.",
                "Un resultado."
            )
            .unwrap(),
            "\\section{Result}\nUn resultado.\n\\includegraphics{image.png}\n"
        );
        assert!(replace_once("same same", "same", "changed").is_err());
        assert!(replace_once("aaa", "aa", "changed").is_err());
        assert!(replace_once("a result", "other", "changed").is_err());
        assert!(replace_once("a result", "", "changed").is_err());
    }

    #[test]
    fn errors_and_revocation_never_report_success() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let access = Access::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Err("The file changed.".into())
        });
        let result = access.call("editor_open", &json!({}));
        assert_eq!(result["isError"], true);
        assert_eq!(result["structuredContent"]["message"], "The file changed.");
        access.revoke();
        assert_eq!(access.call("editor_open", &json!({}))["isError"], true);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_prepared_passage_reports_its_byte_range_or_why_it_does_not_match() {
        assert_eq!(
            passage_answer("é A result. B", "A result.", None),
            json!({"status": "prepared", "start": 3, "end": 12})
        );
        for (content, old) in [("same same", "same"), ("aaa", "aa"), ("a result", "other")] {
            let refused = passage_answer(content, old, None);
            assert_eq!(refused["success"], false, "{content}");
            assert_eq!(refused["status"], "not_unique", "{content}");
        }
    }

    #[test]
    fn an_oversized_preparation_says_how_large_it_is() {
        let oversized = json!({"path":"main.tex", "expectedRevision":REVISION, "oldText":"a".repeat(TEXT_BYTES), "newText":""});
        let size = oversized.to_string().len();
        assert_eq!(
            prepare_arguments(&oversized).err().unwrap(),
            format!("The prepared edit is {size} bytes as JSON; the limit is 24,576. Split it into smaller exact passages and prepare each.")
        );
    }

    #[test]
    fn editor_responses_report_the_budget_after_success_conflict_and_revocation() {
        let access = Access::new(|call| match call {
            Call::Open(_) => Ok(json!({"files":[]})),
            _ => Err("The file changed. Read it again before editing.".into()),
        });
        let opened = access.call("editor_open", &json!({}));
        assert_eq!(
            opened["structuredContent"]["editorBudget"],
            json!({
                "remainingCalls":CALLS_PER_TURN - 1, "callLimit":CALLS_PER_TURN, "minutesLeft":59, "textBytesPerField":24576
            })
        );
        let conflict = access.call(
            "editor_replace_text",
            &json!({
                "path":"main.tex", "oldText":"old", "newText":"new", "expectedRevision":REVISION
            }),
        );
        assert_eq!(conflict["isError"], true);
        assert_eq!(
            conflict["structuredContent"]["editorBudget"]["remainingCalls"],
            CALLS_PER_TURN - 2
        );
        let text: Value =
            serde_json::from_str(conflict["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(text, conflict["structuredContent"]);
        let invalid = access.call("editor_read_file", &json!({"path":"../outside.tex"}));
        assert_eq!(invalid["isError"], true);
        assert_eq!(
            invalid["structuredContent"]["editorBudget"]["remainingCalls"],
            CALLS_PER_TURN - 2
        );
        access.revoke();
        let revoked = access.call("editor_open", &json!({}));
        assert_eq!(revoked["isError"], true);
        assert_eq!(
            revoked["structuredContent"]["editorBudget"]["remainingCalls"],
            0
        );
    }

    #[test]
    fn calls_have_a_separate_budget_from_reader_annotations() {
        let access = Access::new(|_| Ok(json!({"files":[]})));
        for _ in 0..CALLS_PER_TURN - 2 {
            assert_eq!(access.call("editor_open", &json!({}))["isError"], false);
        }
        let built = access.call("editor_build", &json!({}));
        assert_eq!(built["isError"], false);
        assert_eq!(
            built["structuredContent"]["editorBudget"]["remainingCalls"],
            1
        );
        let shown = access.call("editor_show_in_reader", &json!({"buildId":REVISION}));
        assert_eq!(shown["isError"], false);
        assert_eq!(
            shown["structuredContent"]["editorBudget"]["remainingCalls"],
            0
        );
        let exhausted = access.call("editor_open", &json!({}));
        assert_eq!(exhausted["isError"], true);
        assert_eq!(
            exhausted["structuredContent"]["editorBudget"]["remainingCalls"],
            0
        );
    }
}
