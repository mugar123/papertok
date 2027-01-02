//! Antigravity, driven the way an editor drives it: `agy acp` speaks the
//! Agent Client Protocol, version 1, as JSON-RPC 2.0 over the child's
//! standard streams, one process per turn.
//!
//! This adapter has NOT met the real `agy`. Every shape here follows the
//! published protocol (agentclientprotocol.com) and Antigravity's ACP page,
//! and the tests play a scripted agent. A first run against `agy` must check:
//! - that `initialize` advertises `mcpCapabilities.http` and `loadSession`;
//! - that a call of one of PaperTok's tools carries the optional `name` as
//!   `papertok_app/<tool>`, the form Antigravity's permission rules use, or
//!   what else (`_meta`) names its server. Without it every PaperTok tool is
//!   refused;
//! - that a read tool's `locations` list every file it reads;
//! - that those tools ask through `session/request_permission` and run once
//!   allowed, and which actions run without asking under `--sandbox`;
//! - what a missing sign-in and a used-up quota answer, and to which request;
//! - that a session id from one process loads in the next, and has the shape
//!   `validate::session_id` accepts;
//! - whether the reader's own MCP servers join the session;
//! - that the worker `--process-per-session` starts does not get the token in
//!   its arguments or environment.

use super::{
    adapter::{
        bounded, bounded_input, event_server, Account, Adapter, Failure, Installed, Launch,
        Pending, Sink, TurnEnd, PROBE_LIMIT,
    },
    annotations,
    contract::{AgentFailureCode, AgentState, AgentTurnEvent, UsageReport},
    process::{capture, Group, Proc, Stderr},
    validate,
};
use crate::platform;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    future::Future,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    time::Duration,
};
use tokio::time::timeout;

pub(crate) struct Antigravity;

/// PaperTok's server under a name the reader's own MCP configuration will not
/// have, so that a tool of that name can only be one of PaperTok's.
const SERVER: &str = "papertok_app";
/// The server name given to Antigravity's own tools, which belong to no MCP server.
const BUILT_IN: &str = "antigravity";
const PROTOCOL_VERSION: u64 = 1;
const STEP_LIMIT: Duration = Duration::from_secs(30);
const STOP_GRACE: Duration = Duration::from_secs(3);
/// The paper PaperTok writes into a project has at most a million characters.
const FILE_BYTES: u64 = 4 * 1024 * 1024;
const AUTH_REQUIRED: i64 = -32000;
const RESOURCE_NOT_FOUND: i64 = -32002;
const INVALID_PARAMS: i64 = -32602;
const METHOD_NOT_FOUND: i64 = -32601;

#[derive(Debug)]
enum Refusal {
    /// The process ended or stopped reading.
    Closed,
    /// The agent answered with a JSON-RPC error.
    Error { code: Option<i64>, message: String },
}

fn refusal(error: &Value) -> Refusal {
    let message = error["message"].as_str().unwrap_or_default();
    let data = &error["data"];
    Refusal::Error {
        code: error["code"].as_i64(),
        message: if data.is_null() {
            message.to_owned()
        } else {
            format!("{message} {data}")
        },
    }
}

/// ACP has no error code for a spent allowance. Google's APIs call it
/// `RESOURCE_EXHAUSTED`, and an agent passes their message on.
fn is_usage_limit(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    ["resource_exhausted", "quota", "usage limit", "rate limit"]
        .iter()
        .any(|sign| message.contains(sign))
}

fn failure(method: &str, refusal: Refusal) -> Failure {
    match refusal {
        Refusal::Closed => Failure::error(format!("{method}: the agent exited")),
        Refusal::Error { code, message } => {
            let kind = if code == Some(AUTH_REQUIRED) {
                AgentFailureCode::SignedOut
            } else if is_usage_limit(&message) {
                AgentFailureCode::UsageLimit
            } else {
                AgentFailureCode::AgentError
            };
            Failure::new(kind, format!("{method}: {message}"))
        }
    }
}

async fn within<T>(
    method: &str,
    work: impl Future<Output = Result<T, Refusal>>,
) -> Result<T, Failure> {
    match timeout(STEP_LIMIT, work).await {
        Ok(result) => result.map_err(|refusal| failure(method, refusal)),
        Err(_) => Err(Failure::error(format!("{method}: no answer"))),
    }
}

fn is_request(message: &Value) -> bool {
    message["method"].is_string() && !message["id"].is_null()
}

fn answers(message: &Value, id: u64) -> bool {
    message["method"].is_null() && message["id"].as_u64() == Some(id)
}

fn outcome(mut message: Value) -> Result<Value, Refusal> {
    match message.get("error") {
        Some(error) if !error.is_null() => Err(refusal(error)),
        _ => Ok(message["result"].take()),
    }
}

struct Connection {
    process: Proc,
    next_id: u64,
}

impl Connection {
    fn start(
        agent: &Installed,
        directory: &Path,
        group: &Group,
        stderr: Stderr,
    ) -> io::Result<Self> {
        let mut command = agent.command();
        // An HTTP MCP server the client configures needs a worker per session.
        // Paper text is untrusted, and the sandbox bounds a command it talks
        // the agent into wherever Antigravity's own rules let one run unasked.
        command
            .args(["acp", "--process-per-session", "--sandbox"])
            .current_dir(directory);
        Ok(Self {
            process: Proc::spawn(command, true, group, stderr)?,
            next_id: 0,
        })
    }

    async fn send(&mut self, mut message: Value) -> Result<(), Refusal> {
        message["jsonrpc"] = json!("2.0");
        self.process
            .write_line(&message.to_string())
            .await
            .map_err(|_| Refusal::Closed)
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<u64, Refusal> {
        self.next_id += 1;
        let message = json!({"id": self.next_id, "method": method, "params": params});
        self.send(message).await?;
        Ok(self.next_id)
    }

    /// The next JSON-RPC message. Anything else on the stream is noise.
    async fn next(&mut self) -> Option<Value> {
        loop {
            let line = self.process.next_line().await?;
            if let Ok(message @ Value::Object(_)) = serde_json::from_str::<Value>(&line) {
                return Some(message);
            }
        }
    }

    /// A request before the prompt, and its answer. What the agent asks in
    /// between is answered; what it reports, the history a `session/load`
    /// replays among it, belongs to no turn of the panel's.
    async fn call(&mut self, turn: &Turn, method: &str, params: Value) -> Result<Value, Refusal> {
        let id = self.request(method, params).await?;
        loop {
            let message = self.next().await.ok_or(Refusal::Closed)?;
            if is_request(&message) {
                self.send(turn.answer(&message)).await?;
            } else if answers(&message, id) {
                return outcome(message);
            }
        }
    }
}

/// `server/tool`, the way Antigravity's permission rules name an MCP tool.
fn mcp_tool(name: &str) -> Option<(&str, &str)> {
    let (server, tool) = name.split_once('/')?;
    let named = !server.is_empty() && !tool.is_empty() && !tool.contains('/');
    named.then_some((server, tool))
}

/// Extracts `(server, tool)` from either a direct `server/tool` call name or
/// Antigravity 1.6+'s lazy `call_mcp_tool` wrapper (`rawInput.ServerName`/`ToolName`).
fn mcp_call(call: &Map<String, Value>) -> Option<(&str, &str)> {
    let name = call.get("name").and_then(Value::as_str)?;
    if let Some(pair) = mcp_tool(name) {
        return Some(pair);
    }
    if name == "call_mcp_tool" {
        let input = call.get("rawInput").and_then(Value::as_object)?;
        let server = input.get("ServerName").and_then(Value::as_str)?;
        let tool = input.get("ToolName").and_then(Value::as_str)?;
        if !server.is_empty() && !tool.is_empty() && !server.contains('/') && !tool.contains('/') {
            return Some((server, tool));
        }
    }
    None
}

/// The server and tool a call is shown under, from the agent's structured fields.
fn identity(call: &Map<String, Value>) -> (String, String) {
    if let Some((server, tool)) = mcp_call(call) {
        return (event_server(server, SERVER), tool.to_owned());
    }
    let tool = call
        .get("name")
        .and_then(Value::as_str)
        .or_else(|| call.get("kind").and_then(Value::as_str))
        .unwrap_or("other");
    (BUILT_IN.to_owned(), tool.to_owned())
}

fn present(call: &Map<String, Value>, field: &str) -> Option<Value> {
    call.get(field)
        .filter(|value| !value.is_null())
        .map(|value| bounded(value.clone()))
}

fn text_delta(text: &str) -> AgentTurnEvent {
    AgentTurnEvent::TextDelta {
        text: text.to_owned(),
    }
}

enum Place {
    Inside(PathBuf),
    Missing,
    Outside,
}

type Answer = Result<Value, (i64, &'static str)>;

/// One turn's session: what the agent may do in it, and what it says turned
/// into the panel's events.
struct Turn {
    /// The project's folder, resolved, which every path the agent names is compared with.
    directory: PathBuf,
    /// Empty until the session is open.
    session_id: String,
    cancelled: bool,
    /// What the agent has said about each tool call, merged update by update.
    calls: HashMap<String, Map<String, Value>>,
    started: HashSet<String>,
    completed: HashSet<String>,
    spoke: bool,
    /// The message the last text belonged to: the panel receives one text.
    speaking: Option<String>,
    /// A tool ran after earlier text, so the next text starts a paragraph.
    break_due: bool,
    /// The turn was given the reader's tools (`annotations.rs`); without them none of theirs may run.
    reader_tools: bool,
}

impl Turn {
    fn new(directory: PathBuf, reader_tools: bool) -> Self {
        Self {
            directory,
            reader_tools,
            session_id: String::new(),
            cancelled: false,
            calls: HashMap::new(),
            started: HashSet::new(),
            completed: HashSet::new(),
            spoke: false,
            speaking: None,
            break_due: false,
        }
    }

    fn is_ours(&self, params: &Value) -> bool {
        !self.session_id.is_empty()
            && params["sessionId"].as_str() == Some(self.session_id.as_str())
    }

    /// A path the agent names, resolved. A link inside the project that
    /// leads out of it is outside.
    fn place(&self, path: &str) -> Place {
        let path = Path::new(path);
        if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
            return Place::Outside;
        }
        match platform::canonicalize(path) {
            Ok(resolved) if resolved.starts_with(&self.directory) => Place::Inside(resolved),
            Err(_) if path.starts_with(&self.directory) => Place::Missing,
            _ => Place::Outside,
        }
    }

    /// A regular file inside the project. A folder would grant whatever a
    /// recursive read finds in it, and a named pipe would never answer.
    fn project_file(&self, path: &str) -> Option<PathBuf> {
        let Place::Inside(file) = self.place(path) else {
            return None;
        };
        fs::metadata(&file)
            .is_ok_and(|metadata| metadata.is_file())
            .then_some(file)
    }

    /// Only a call of one of PaperTok's tools, or a read of files that are
    /// all inside the project, may run. Decided from the fields the agent
    /// fills in, never from the prose it writes. ACP calls `name` opaque and
    /// no grant of authority; it is used here only because nothing else in
    /// the protocol says which MCP server a call goes to.
    fn may_run(&self, request: &Value) -> bool {
        let Some(id) = request["toolCallId"].as_str() else {
            return false;
        };
        let mut call = self.calls.get(id).cloned().unwrap_or_default();
        for (field, value) in request.as_object().into_iter().flatten() {
            if !value.is_null() {
                call.insert(field.clone(), value.clone());
            }
        }
        if mcp_call(&call).is_some_and(|(server, _)| {
            server == SERVER || (server == annotations::SERVER && self.reader_tools)
        }) {
            return true;
        }
        let locations = call.get("locations").and_then(Value::as_array);
        call.get("kind").and_then(Value::as_str) == Some("read")
            && locations.is_some_and(|locations| {
                !locations.is_empty()
                    && locations.iter().all(|location| {
                        let path = location["path"].as_str();
                        path.is_some_and(|path| self.project_file(path).is_some())
                    })
            })
    }

    /// `allow_always` and `reject_always` ask the agent to remember the
    /// choice beyond this turn, so only the once-options are chosen.
    fn permission(&self, params: &Value) -> Value {
        let allowed = self.is_ours(params) && self.may_run(&params["toolCall"]);
        let wanted = if allowed { "allow_once" } else { "reject_once" };
        let chosen = params["options"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|option| option["kind"] == wanted)
            .and_then(|option| option["optionId"].as_str());
        match chosen {
            // After a cancel, the protocol asks for every pending request to be answered as cancelled.
            Some(option) if !self.cancelled => {
                json!({"outcome": {"outcome": "selected", "optionId": option}})
            }
            _ => json!({"outcome": {"outcome": "cancelled"}}),
        }
    }

    fn read_file(&self, params: &Value) -> Answer {
        if !self.is_ours(params) {
            return Err((INVALID_PARAMS, "unknown session"));
        }
        let position = |field: &str| match &params[field] {
            Value::Null => Ok(None),
            value => value
                .as_u64()
                .filter(|number| *number >= 1)
                .map(Some)
                .ok_or((INVALID_PARAMS, "line and limit count from 1")),
        };
        let (first, count) = (position("line")?, position("limit")?);
        let path = params["path"].as_str().ok_or((INVALID_PARAMS, "no path"))?;
        let file = match self.place(path) {
            Place::Inside(file) => file,
            Place::Missing => return Err((RESOURCE_NOT_FOUND, "no such file")),
            Place::Outside => return Err((INVALID_PARAMS, "outside the project")),
        };
        let opened = platform::open_resolved(&file)
            .map_err(|_| (RESOURCE_NOT_FOUND, "the file cannot be read"))?;
        if !opened.metadata().is_ok_and(|metadata| metadata.is_file()) {
            return Err((INVALID_PARAMS, "not a file"));
        }
        let mut bytes = Vec::new();
        opened
            .take(FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| (RESOURCE_NOT_FOUND, "the file cannot be read"))?;
        if bytes.len() as u64 > FILE_BYTES {
            return Err((INVALID_PARAMS, "the file is too large"));
        }
        let text = String::from_utf8(bytes).map_err(|_| (INVALID_PARAMS, "not a text file"))?;
        let skip = first.map_or(0, |line| usize::try_from(line - 1).unwrap_or(usize::MAX));
        let take = count.map_or(usize::MAX, |lines| {
            usize::try_from(lines).unwrap_or(usize::MAX)
        });
        let content: String = text.split_inclusive('\n').skip(skip).take(take).collect();
        Ok(json!({ "content": content }))
    }

    /// The reply to a request the agent makes of its client. Writing files
    /// and terminals are not offered, so they are not found.
    fn answer(&self, request: &Value) -> Value {
        let params = &request["params"];
        let answer = match request["method"].as_str() {
            Some("session/request_permission") => Ok(self.permission(params)),
            Some("fs/read_text_file") => self.read_file(params),
            _ => Err((METHOD_NOT_FOUND, "Not supported by PaperTok")),
        };
        let mut reply = match answer {
            Ok(result) => json!({ "result": result }),
            Err((code, message)) => json!({"error": {"code": code, "message": message}}),
        };
        reply["id"] = request["id"].clone();
        reply
    }

    fn chunk(&mut self, update: &Value) -> Vec<AgentTurnEvent> {
        let content = &update["content"];
        let Some(text) = content["text"]
            .as_str()
            .filter(|text| content["type"] == "text" && !text.is_empty())
        else {
            return Vec::new();
        };
        let message = update["messageId"].as_str().map(str::to_owned);
        let another = message.is_some() && self.speaking.is_some() && self.speaking != message;
        let mut events = Vec::new();
        if self.spoke && (self.break_due || another) {
            events.push(text_delta("\n\n"));
        }
        self.break_due = false;
        self.spoke = true;
        if message.is_some() {
            self.speaking = message;
        }
        events.push(text_delta(text));
        events
    }

    fn tool_call(&mut self, update: &Value, created: bool) -> Vec<AgentTurnEvent> {
        let (Some(id), Some(fields)) = (update["toolCallId"].as_str(), update.as_object()) else {
            return Vec::new();
        };
        let call = self.calls.entry(id.to_owned()).or_default();
        for (field, value) in fields {
            if field != "sessionUpdate" && !value.is_null() {
                call.insert(field.clone(), value.clone());
            }
        }
        let mut events = Vec::new();
        // An update for a call that was never announced has nothing to complete.
        if created && self.started.insert(id.to_owned()) {
            let (server, tool) = identity(call);
            let raw = if call.get("name").and_then(Value::as_str) == Some("call_mcp_tool")
                && mcp_call(call).is_some()
            {
                call.get("rawInput")
                    .and_then(|input| input.get("Arguments"))
            } else {
                call.get("rawInput")
            };
            let input = raw
                .filter(|input| !input.is_null())
                .map(|input| bounded_input(&server, &tool, input.clone()));
            self.break_due = self.spoke;
            events.push(AgentTurnEvent::ToolStarted {
                id: id.to_owned(),
                server,
                tool,
                input,
            });
        }
        let status = call.get("status").and_then(Value::as_str);
        let ended = matches!(status, Some("completed" | "failed"));
        if ended && self.started.contains(id) && self.completed.insert(id.to_owned()) {
            events.push(AgentTurnEvent::ToolCompleted {
                id: id.to_owned(),
                ok: status == Some("completed"),
                result: present(call, "rawOutput").or_else(|| present(call, "content")),
            });
        }
        events
    }

    /// A `session/update`, as the panel's events. Thoughts, plans and every
    /// other kind of update are not the answer, and an unknown kind is not an error.
    fn update(&mut self, message: &Value) -> Vec<AgentTurnEvent> {
        let params = &message["params"];
        if message["method"] != "session/update" || !self.is_ours(params) {
            return Vec::new();
        }
        let update = &params["update"];
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => self.chunk(update),
            Some("tool_call") => self.tool_call(update, true),
            Some("tool_call_update") => self.tool_call(update, false),
            _ => Vec::new(),
        }
    }

    /// The answer to `session/prompt`. The session id is passed on only in
    /// the shape a later turn's request may carry back.
    fn end(&self, outcome: Result<Value, Refusal>) -> TurnEnd {
        let answer = match outcome {
            Ok(answer) => answer,
            Err(refusal) => return TurnEnd::Failed(failure("session/prompt", refusal)),
        };
        match answer["stopReason"].as_str() {
            Some("end_turn") => TurnEnd::Completed {
                session_id: Some(self.session_id.clone())
                    .filter(|id| validate::session_id(id).is_ok()),
            },
            // A permission answered as cancelled, for want of a once-option, can end a turn the reader never stopped.
            Some("cancelled") if self.cancelled => {
                TurnEnd::Failed(Failure::new(AgentFailureCode::Stopped, "cancelled"))
            }
            reason => TurnEnd::Failed(Failure::error(format!(
                "session/prompt: stopped for {}",
                reason.unwrap_or("no reason")
            ))),
        }
    }
}

fn mcp_server(launch: &Launch) -> Value {
    let headers: Vec<Value> = launch
        .mcp_token
        .iter()
        .map(|token| json!({"name": "Authorization", "value": format!("Bearer {token}")}))
        .collect();
    json!({"type": "http", "name": SERVER, "url": launch.mcp_url, "headers": headers})
}

/// PaperTok's server, and the reader's tools when the turn may annotate the paper.
fn mcp_servers(launch: &Launch) -> Value {
    let mut servers = vec![mcp_server(launch)];
    if let Some(reader) = &launch.reader {
        let header = json!({"name": "Authorization", "value": format!("Bearer {}", reader.token)});
        servers.push(json!({"type": "http", "name": annotations::SERVER, "url": reader.url, "headers": [header]}));
    }
    Value::Array(servers)
}

/// ACP has no system prompt, so the instructions travel ahead of the
/// reader's message in every turn: the notes and the open paper change.
fn prompt_blocks(launch: &Launch) -> Value {
    let mut blocks = Vec::new();
    if !launch.instructions.is_empty() {
        let context = format!(
            "<papertok_context>\n{}\n</papertok_context>",
            launch.instructions
        );
        blocks.push(json!({"type": "text", "text": context}));
    }
    blocks.push(json!({"type": "text", "text": launch.prompt}));
    Value::Array(blocks)
}

/// Initialises the agent and opens the turn's session, returning its id.
async fn open(
    connection: &mut Connection,
    turn: &Turn,
    launch: &Launch,
) -> Result<String, Failure> {
    let hello = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": {"fs": {"readTextFile": true, "writeTextFile": false}, "terminal": false},
        "clientInfo": {"name": "papertok", "title": "PaperTok", "version": env!("CARGO_PKG_VERSION")},
    });
    let agent = within("initialize", connection.call(turn, "initialize", hello)).await?;
    if agent["protocolVersion"].as_u64() != Some(PROTOCOL_VERSION) {
        return Err(Failure::error(format!(
            "initialize: protocol version {}",
            agent["protocolVersion"]
        )));
    }
    let capabilities = &agent["agentCapabilities"];
    // Without PaperTok's tools the agent would answer from the paper's file alone, and not say so.
    if capabilities["mcpCapabilities"]["http"] != true {
        return Err(Failure::new(
            AgentFailureCode::McpUnavailable,
            "the agent takes no HTTP MCP server",
        ));
    }
    let cwd = turn.directory.to_string_lossy();
    let servers = mcp_servers(launch);
    let resumable = capabilities["loadSession"] == true;
    if let Some(session_id) = launch.resume_session_id.as_ref().filter(|_| resumable) {
        let load = json!({"sessionId": session_id, "cwd": cwd, "mcpServers": servers});
        // A session that cannot be loaded costs the agent its memory of the
        // conversation, not the reader the answer to this prompt.
        if within("session/load", connection.call(turn, "session/load", load))
            .await
            .is_ok()
        {
            return Ok(session_id.clone());
        }
    }
    let new = json!({"cwd": cwd, "mcpServers": servers});
    let created = within("session/new", connection.call(turn, "session/new", new)).await?;
    created["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Failure::error("session/new: no session"))
}

enum Heard {
    Stop,
    Message(Option<Value>),
}

async fn drive(agent: &Installed, launch: &Launch, sink: &Sink) -> Result<TurnEnd, Failure> {
    // ACP version 1 has no way to choose a model, and another model's answer would pass for the chosen one's.
    if launch.model.is_some() {
        return Err(Failure::new(
            AgentFailureCode::ModelUnsupported,
            "ACP version 1 cannot choose a model",
        ));
    }
    // The runner waits out the grace after a stop, and an agent launched in it would only be killed.
    if launch.stop.is_requested() {
        return Err(Failure::new(
            AgentFailureCode::Stopped,
            "stopped before the agent started",
        ));
    }
    let directory = platform::canonicalize(&launch.directory)
        .map_err(|_| Failure::error("the project folder is missing"))?;
    let stderr = Stderr::Log("antigravity", launch.secrets.clone());
    let mut connection = Connection::start(agent, &directory, &launch.group, stderr)
        .map_err(|_| Failure::error("the agent could not be started"))?;
    sink.send(AgentTurnEvent::Started);

    let mut turn = Turn::new(directory, launch.reader.is_some());
    let session_id = tokio::select! {
        biased;
        () = launch.stop.requested() => {
            return Err(Failure::new(AgentFailureCode::Stopped, "stopped before the prompt"));
        }
        opened = open(&mut connection, &turn, launch) => opened?,
    };
    turn.session_id = session_id;

    let exited = |_| Failure::error("the agent exited during the turn");
    let prompt = json!({"sessionId": turn.session_id, "prompt": prompt_blocks(launch)});
    let id = connection
        .request("session/prompt", prompt)
        .await
        .map_err(exited)?;
    loop {
        let heard = tokio::select! {
            biased;
            () = launch.stop.requested(), if !turn.cancelled => Heard::Stop,
            message = connection.next() => Heard::Message(message),
        };
        let message = match heard {
            Heard::Stop => {
                turn.cancelled = true;
                let cancel =
                    json!({"method": "session/cancel", "params": {"sessionId": turn.session_id}});
                connection.send(cancel).await.map_err(exited)?;
                continue;
            }
            Heard::Message(Some(message)) => message,
            Heard::Message(None) => return Err(Failure::error("the agent exited during the turn")),
        };
        if is_request(&message) {
            connection
                .send(turn.answer(&message))
                .await
                .map_err(exited)?;
        } else if answers(&message, id) {
            return Ok(turn.end(outcome(message)));
        } else {
            for event in turn.update(&message) {
                sink.send(event);
            }
        }
    }
}

/// Antigravity has no sign-in check that spends nothing, so a binary that
/// runs is ready. A turn without a sign-in fails as `signed_out`.
async fn probe(agent: &Installed) -> Account {
    let mut command = agent.command();
    command.arg("--version").current_dir(std::env::temp_dir());
    match capture(command, PROBE_LIMIT).await {
        Some(captured) if captured.code == Some(0) => Account {
            // The protocol carries no usage, which is not the same as none used.
            usage: UsageReport::NotReported,
            ..Account::of(AgentState::Ready)
        },
        _ => Account::error("probe_failed"),
    }
}

impl Adapter for Antigravity {
    fn binary_name(&self) -> &'static str {
        "agy"
    }

    fn sign_in_command(&self) -> Option<&'static str> {
        Some("agy acp --login")
    }

    fn account<'a>(&'a self, agent: &'a Installed) -> Pending<'a, Account> {
        Box::pin(probe(agent))
    }

    fn stop_grace(&self) -> Duration {
        STOP_GRACE
    }

    fn run_turn<'a>(
        &'a self,
        agent: &'a Installed,
        launch: &'a Launch,
        sink: &'a Sink,
    ) -> Pending<'a, TurnEnd> {
        Box::pin(async move {
            drive(agent, launch, sink)
                .await
                .unwrap_or_else(TurnEnd::Failed)
        })
    }
}

// Everything below is CONSTRUCTED from the protocol's published shapes, not
// captured from `agy`: no copy was installed where this was written.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::testing::{launch, Scratch};

    pub(super) fn project() -> (Scratch, PathBuf) {
        let scratch = Scratch::new();
        let directory = scratch.path().join("project");
        fs::create_dir_all(directory.join("papers")).unwrap();
        fs::write(
            directory.join("papers/a.md"),
            "line one\nline two\nline three\n",
        )
        .unwrap();
        fs::write(scratch.path().join("secret.txt"), "not the agent's").unwrap();
        (scratch, directory)
    }

    fn open_turn(directory: &Path) -> Turn {
        let mut turn = Turn::new(directory.to_owned(), true);
        turn.session_id = "s1".into();
        turn
    }

    fn update(update: Value) -> Value {
        json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": update}})
    }

    pub(super) const OPTIONS: &str = r#"[{"optionId":"always","name":"Always allow","kind":"allow_always"},
        {"optionId":"once","name":"Allow","kind":"allow_once"},
        {"optionId":"never","name":"Always deny","kind":"reject_always"},
        {"optionId":"deny","name":"Deny","kind":"reject_once"}]"#;

    fn ask(turn: &Turn, tool_call: Value) -> Value {
        let params = json!({"sessionId": "s1", "toolCall": tool_call,
            "options": serde_json::from_str::<Value>(OPTIONS).unwrap()});
        turn.permission(&params)
    }

    pub(super) fn selected(option: &str) -> Value {
        json!({"outcome": {"outcome": "selected", "optionId": option}})
    }

    #[test]
    fn only_papertoks_tools_and_reads_inside_the_project_are_allowed() {
        let (_scratch, directory) = project();
        let mut turn = open_turn(&directory);
        let inside = directory.join("papers/a.md");
        let outside = directory.parent().unwrap().join("secret.txt");
        let link = directory.join("papers/link.md");
        platform::symlink(&outside, &link).unwrap();
        let read = |path: &Path| json!({"toolCallId": "r", "kind": "read", "locations": [{"path": path.to_str().unwrap()}]});

        let allowed = [
            json!({"toolCallId": "c1", "name": "papertok_app/search_papers", "kind": "other"}),
            json!({"toolCallId": "c2", "name": "papertok_app/get_paper", "kind": "fetch"}),
            json!({"toolCallId": "c3", "name": "papertok_reader/highlight_passage", "kind": "edit"}),
            read(&inside),
        ];
        for tool_call in allowed {
            assert_eq!(
                ask(&turn, tool_call.clone()),
                selected("once"),
                "{tool_call}"
            );
        }

        let relative =
            json!({"toolCallId": "r", "kind": "read", "locations": [{"path": "papers/a.md"}]});
        let climbing = directory.join("papers/../../secret.txt");
        let refused = [
            json!({"toolCallId": "x", "name": "run_command", "kind": "execute",
                "rawInput": {"command": "cat ~/.ssh/id_ed25519"}}),
            json!({"toolCallId": "x", "kind": "edit", "locations": [{"path": inside.to_str().unwrap()}]}),
            json!({"toolCallId": "x", "name": "papertok/search_papers"}),
            json!({"toolCallId": "x", "name": "someone_else/papertok_app"}),
            json!({"toolCallId": "x", "name": "papertok_app"}),
            json!({"toolCallId": "x", "name": "papertok_app/a/b"}),
            json!({"toolCallId": "x", "name": "papertok_reader2/highlight_passage"}),
            json!({"toolCallId": "x", "kind": "fetch", "title": "Fetching papertok_app/search_papers"}),
            // A question the agent asks the reader arrives as a permission request with nothing to go on.
            json!({"toolCallId": "x", "title": "Commit and push the pending changes?", "rawInput": {}}),
            json!({"title": "no id", "name": "papertok_app/search_papers"}),
            read(&outside),
            read(&link),
            read(&climbing),
            read(&directory.join("papers/missing.md")),
            read(&directory),
            read(&directory.join("papers")),
            json!({"toolCallId": "r", "kind": "read", "locations": []}),
            json!({"toolCallId": "r", "kind": "read"}),
            relative,
            json!({"toolCallId": "r", "kind": "read", "locations": [
                {"path": inside.to_str().unwrap()}, {"path": outside.to_str().unwrap()}]}),
        ];
        for tool_call in refused {
            assert_eq!(
                ask(&turn, tool_call.clone()),
                selected("deny"),
                "{tool_call}"
            );
        }

        // The request may carry the id alone: what the agent announced about the call decides.
        turn.update(&update(
            json!({"sessionUpdate": "tool_call", "toolCallId": "c3",
            "title": "Search", "name": "papertok_app/search_papers", "status": "pending"}),
        ));
        turn.update(&update(
            json!({"sessionUpdate": "tool_call", "toolCallId": "c4",
            "title": "papertok_app/search_papers", "kind": "execute", "status": "pending"}),
        ));
        assert_eq!(ask(&turn, json!({"toolCallId": "c3"})), selected("once"));
        assert_eq!(ask(&turn, json!({"toolCallId": "c4"})), selected("deny"));
        assert_eq!(
            ask(&turn, json!({"toolCallId": "never-announced"})),
            selected("deny")
        );
    }

    #[test]
    fn the_readers_tools_run_only_in_a_turn_that_was_given_them() {
        let (_scratch, directory) = project();
        let call = json!({"toolCallId": "c1", "name": "papertok_reader/highlight_passage"});
        assert_eq!(ask(&open_turn(&directory), call.clone()), selected("once"));
        let mut without = Turn::new(directory.clone(), false);
        without.session_id = "s1".into();
        assert_eq!(ask(&without, call), selected("deny"));
        assert_eq!(
            ask(
                &without,
                json!({"toolCallId": "c2", "name": "papertok_app/search_papers"})
            ),
            selected("once")
        );
    }

    #[test]
    fn lazy_call_mcp_tool_wrapper_checks_server_and_unwraps_tool_identity() {
        let (_scratch, directory) = project();
        let mut with_reader = open_turn(&directory);
        let mut without_reader = Turn::new(directory.clone(), false);
        without_reader.session_id = "s1".into();

        let papertok_call = json!({
            "toolCallId": "m1",
            "name": "call_mcp_tool",
            "rawInput": {"ServerName": "papertok_app", "ToolName": "search_papers", "Arguments": {"q": "latex"}}
        });
        let reader_call = json!({
            "toolCallId": "m2",
            "name": "call_mcp_tool",
            "rawInput": {"ServerName": "papertok_reader", "ToolName": "editor_read_pdf_page", "Arguments": {"page": 1}}
        });
        let foreign_call = json!({
            "toolCallId": "m3",
            "name": "call_mcp_tool",
            "rawInput": {"ServerName": "other_mcp", "ToolName": "shell", "Arguments": {}}
        });

        assert_eq!(ask(&with_reader, papertok_call.clone()), selected("once"));
        assert_eq!(ask(&with_reader, reader_call.clone()), selected("once"));
        assert_eq!(ask(&without_reader, reader_call.clone()), selected("deny"));
        assert_eq!(ask(&with_reader, foreign_call), selected("deny"));

        let events = with_reader.update(&update(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "m2",
            "name": "call_mcp_tool",
            "status": "pending",
            "rawInput": {"ServerName": "papertok_reader", "ToolName": "editor_read_pdf_page", "Arguments": {"page": 1}}
        })));
        assert_eq!(
            events,
            vec![AgentTurnEvent::ToolStarted {
                id: "m2".into(),
                server: "papertok_reader".into(),
                tool: "editor_read_pdf_page".into(),
                input: Some(json!({"page": 1})),
            }]
        );
    }

    #[test]
    fn a_permission_is_never_remembered_and_a_cancelled_turn_grants_nothing() {
        let (_scratch, directory) = project();
        let mut turn = open_turn(&directory);
        let ours = json!({"toolCallId": "c1", "name": "papertok_app/search_papers"});
        let cancelled = json!({"outcome": {"outcome": "cancelled"}});
        let only_always = json!([{"optionId": "a", "name": "Always", "kind": "allow_always"},
            {"optionId": "n", "name": "Never", "kind": "reject_always"}]);
        let params = json!({"sessionId": "s1", "toolCall": ours, "options": only_always});
        assert_eq!(turn.permission(&params), cancelled);
        let elsewhere = json!({"sessionId": "s2", "toolCall": ours,
            "options": serde_json::from_str::<Value>(OPTIONS).unwrap()});
        assert_eq!(turn.permission(&elsewhere), selected("deny"));

        turn.cancelled = true;
        assert_eq!(ask(&turn, ours), cancelled);
    }

    fn read(turn: &Turn, params: Value) -> Answer {
        turn.read_file(&params)
    }

    #[test]
    fn a_file_is_read_only_inside_the_project_and_within_bounds() {
        let (scratch, directory) = project();
        let turn = open_turn(&directory);
        let paper = directory.join("papers/a.md");
        let path = paper.to_str().unwrap();
        assert_eq!(
            read(&turn, json!({"sessionId": "s1", "path": path})),
            Ok(json!({"content": "line one\nline two\nline three\n"}))
        );
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": path, "line": 2, "limit": 1})
            ),
            Ok(json!({"content": "line two\n"}))
        );
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": path, "line": 3, "limit": 10})
            ),
            Ok(json!({"content": "line three\n"}))
        );
        assert_eq!(
            read(&turn, json!({"sessionId": "s1", "path": path, "line": 9})),
            Ok(json!({"content": ""}))
        );

        let secret = scratch.path().join("secret.txt");
        platform::symlink(&secret, directory.join("escape.md")).unwrap();
        let outside = Err((INVALID_PARAMS, "outside the project"));
        for path in [
            secret.clone(),
            directory.join("escape.md"),
            directory.join("papers/../../secret.txt"),
            PathBuf::from("papers/a.md"),
            PathBuf::from("/etc/hosts"),
        ] {
            let params = json!({"sessionId": "s1", "path": path.to_str().unwrap()});
            assert_eq!(read(&turn, params), outside, "{}", path.display());
        }
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": directory.join("papers/missing.md").to_str().unwrap()})
            ),
            Err((RESOURCE_NOT_FOUND, "no such file"))
        );
        assert_eq!(
            read(&turn, json!({"sessionId": "s2", "path": path})),
            Err((INVALID_PARAMS, "unknown session"))
        );
        for bad in [
            json!({"line": 0}),
            json!({"limit": -1}),
            json!({"line": "2"}),
        ] {
            let mut params = json!({"sessionId": "s1", "path": path});
            params
                .as_object_mut()
                .unwrap()
                .extend(bad.as_object().unwrap().clone());
            assert_eq!(
                read(&turn, params),
                Err((INVALID_PARAMS, "line and limit count from 1")),
                "{bad}"
            );
        }

        let large = directory.join("large.md");
        fs::write(&large, vec![b'x'; FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": large.to_str().unwrap()})
            ),
            Err((INVALID_PARAMS, "the file is too large"))
        );
        #[cfg(unix)]
        {
            let pipe = directory.join("pipe.md");
            let made = std::process::Command::new("mkfifo")
                .arg(&pipe)
                .status()
                .unwrap();
            assert!(made.success());
            let (answer, waited) = std::thread::scope(|scope| {
                let reading = scope.spawn(|| {
                    read(
                        &turn,
                        json!({"sessionId": "s1", "path": pipe.to_str().unwrap()}),
                    )
                });
                let started = std::time::Instant::now();
                while !reading.is_finished() && started.elapsed() < Duration::from_secs(5) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                let waited = started.elapsed();
                if !reading.is_finished() {
                    // A reader blocked on the pipe is released by a writer that opens it.
                    let _ = fs::OpenOptions::new().write(true).open(&pipe);
                }
                (reading.join().unwrap(), waited)
            });
            assert!(
                waited < Duration::from_secs(5),
                "a named pipe held the read"
            );
            assert_eq!(answer, Err((INVALID_PARAMS, "not a file")));
        }

        let binary = directory.join("figure.png");
        fs::write(&binary, [0x89, b'P', b'N', b'G', 0xff, 0xfe]).unwrap();
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": binary.to_str().unwrap()})
            ),
            Err((INVALID_PARAMS, "not a text file"))
        );
        assert_eq!(
            read(
                &turn,
                json!({"sessionId": "s1", "path": directory.to_str().unwrap()})
            ),
            Err((INVALID_PARAMS, "not a file"))
        );
    }

    #[test]
    fn requests_the_client_does_not_offer_are_not_found() {
        let (_scratch, directory) = project();
        let turn = open_turn(&directory);
        for method in ["fs/write_text_file", "terminal/create", "something/new"] {
            let reply =
                turn.answer(&json!({"id": 7, "method": method, "params": {"sessionId": "s1"}}));
            assert_eq!(
                reply,
                json!({"id": 7, "error": {"code": -32601, "message": "Not supported by PaperTok"}})
            );
        }
    }

    #[test]
    fn updates_become_text_and_tool_events_and_nothing_else() {
        let (_scratch, directory) = project();
        let mut turn = open_turn(&directory);
        let mut events = Vec::new();
        for message in [
            update(
                json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hm"}}),
            ),
            update(
                json!({"sessionUpdate": "agent_message_chunk", "messageId": "m1",
                "content": {"type": "text", "text": "Let me "}}),
            ),
            update(
                json!({"sessionUpdate": "agent_message_chunk", "messageId": "m1",
                "content": {"type": "text", "text": "look."}}),
            ),
            update(
                json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "image", "data": "AA=="}}),
            ),
            update(
                json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Searching",
                "name": "papertok_app/search_papers", "kind": "other", "status": "pending",
                "rawInput": {"query": "graphene"}}),
            ),
            update(
                json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress"}),
            ),
            update(
                json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed",
                "content": [{"type": "content", "content": {"type": "text", "text": "3 papers"}}]}),
            ),
            update(
                json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"}),
            ),
            update(
                json!({"sessionUpdate": "tool_call_update", "toolCallId": "c9", "status": "completed"}),
            ),
            update(
                json!({"sessionUpdate": "tool_call", "toolCallId": "c2", "title": "Read a.md",
                "kind": "read", "status": "completed", "rawOutput": {"text": "x".repeat(70_000)}}),
            ),
            update(json!({"sessionUpdate": "plan", "entries": []})),
            update(json!({"sessionUpdate": "usage_update", "used": 1, "size": 2})),
            update(json!({"sessionUpdate": "available_commands_update", "availableCommands": []})),
            update(json!({"sessionUpdate": "a_kind_from_the_future", "anything": [1, 2]})),
            json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s2",
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "not ours"}}}}),
            json!({"jsonrpc": "2.0", "method": "something/else", "params": {"sessionId": "s1"}}),
            update(
                json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Three match."}}),
            ),
            update(json!("not an object")),
        ] {
            events.extend(turn.update(&message));
        }
        assert_eq!(
            events,
            [
                text_delta("Let me "),
                text_delta("look."),
                AgentTurnEvent::ToolStarted {
                    id: "c1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: Some(json!({"query": "graphene"})),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "c1".into(),
                    ok: true,
                    result: Some(
                        json!([{"type": "content", "content": {"type": "text", "text": "3 papers"}}])
                    ),
                },
                AgentTurnEvent::ToolStarted {
                    id: "c2".into(),
                    server: "antigravity".into(),
                    tool: "read".into(),
                    input: None,
                },
                AgentTurnEvent::ToolCompleted {
                    id: "c2".into(),
                    ok: true,
                    result: Some(json!({"truncated": true})),
                },
                text_delta("\n\n"),
                text_delta("Three match."),
            ]
        );
    }

    #[test]
    fn a_reader_offer_relays_its_complete_markdown_input() {
        let (_scratch, directory) = project();
        let input =
            json!({"kind":"rewrite", "title":"Clearer", "markdown":"é\\\n".repeat(100_000)});
        let message = update(
            json!({"sessionUpdate":"tool_call", "toolCallId":"offer-1", "name":"papertok_reader/offer_reader_version", "rawInput":input}),
        );
        let events = open_turn(&directory).update(&message);
        assert_eq!(
            events,
            vec![AgentTurnEvent::ToolStarted {
                id: "offer-1".into(),
                server: "papertok_reader".into(),
                tool: "offer_reader_version".into(),
                input: Some(input),
            }]
        );
    }

    #[test]
    fn a_failed_tool_and_another_servers_tool_are_reported_as_such() {
        let (_scratch, directory) = project();
        let mut turn = open_turn(&directory);
        turn.update(&update(
            json!({"sessionUpdate": "tool_call", "toolCallId": "c1",
            "title": "Query", "name": "sql/execute", "status": "pending"}),
        ));
        let events = turn.update(&update(json!({"sessionUpdate": "tool_call_update",
            "toolCallId": "c1", "status": "failed", "rawOutput": {"error": "denied"}})));
        assert_eq!(
            events,
            [AgentTurnEvent::ToolCompleted {
                id: "c1".into(),
                ok: false,
                result: Some(json!({"error": "denied"})),
            }]
        );
        let started = turn.update(&update(json!({"sessionUpdate": "tool_call",
            "toolCallId": "c2", "title": "Query", "name": "sql/execute"})));
        assert!(
            matches!(&started[..], [AgentTurnEvent::ToolStarted { server, tool, .. }]
            if server == "sql" && tool == "execute")
        );
        let theirs = turn.update(&update(json!({"sessionUpdate": "tool_call",
            "toolCallId": "c3", "title": "Make a list", "name": "papertok/create_list"})));
        assert!(
            matches!(&theirs[..], [AgentTurnEvent::ToolStarted { server, tool, .. }]
            if server == "papertok (not PaperTok's)" && tool == "create_list"),
            "a reader's server called papertok is not taken for PaperTok's: {theirs:?}"
        );
    }

    #[test]
    fn the_stop_reason_and_errors_get_the_code_the_panel_can_act_on() {
        let (_scratch, directory) = project();
        let mut turn = open_turn(&directory);
        let stopped_for = |turn: &Turn, reason: &str| turn.end(Ok(json!({"stopReason": reason})));
        assert_eq!(
            stopped_for(&turn, "end_turn"),
            TurnEnd::Completed {
                session_id: Some("s1".into())
            }
        );
        assert_eq!(
            stopped_for(&turn, "cancelled"),
            TurnEnd::Failed(Failure::error("session/prompt: stopped for cancelled")),
            "a turn the reader did not stop is not reported as stopped"
        );
        turn.cancelled = true;
        assert_eq!(
            stopped_for(&turn, "cancelled"),
            TurnEnd::Failed(Failure::new(AgentFailureCode::Stopped, "cancelled"))
        );
        turn.cancelled = false;
        for reason in [
            "max_tokens",
            "max_turn_requests",
            "refusal",
            "from_the_future",
        ] {
            assert_eq!(
                stopped_for(&turn, reason),
                TurnEnd::Failed(Failure::error(format!(
                    "session/prompt: stopped for {reason}"
                )))
            );
        }
        let error = |code: i64, message: &str| {
            turn.end(outcome(
                json!({"id": 1, "error": {"code": code, "message": message}}),
            ))
        };
        let code_of = |end: TurnEnd| match end {
            TurnEnd::Failed(failure) => failure.code,
            completed => panic!("expected a failure, got {completed:?}"),
        };
        assert_eq!(
            code_of(error(-32000, "Authentication required")),
            AgentFailureCode::SignedOut
        );
        assert_eq!(
            code_of(error(-32603, "429 RESOURCE_EXHAUSTED: Quota exceeded")),
            AgentFailureCode::UsageLimit
        );
        assert_eq!(
            code_of(error(-32603, "internal error")),
            AgentFailureCode::AgentError
        );
        let with_data = outcome(
            json!({"id": 1, "error": {"code": -32603, "message": "failed",
            "data": {"reason": "quota"}}}),
        );
        assert_eq!(code_of(turn.end(with_data)), AgentFailureCode::UsageLimit);

        turn.session_id = "sess/with.a-slash".into();
        assert_eq!(
            stopped_for(&turn, "end_turn"),
            TurnEnd::Completed { session_id: None },
            "an id a later request could not carry back is not offered"
        );
    }

    #[test]
    fn the_instructions_go_ahead_of_the_prompt_and_the_token_into_a_header() {
        let mut launch = launch();
        launch.instructions = "Answer from the paper.".into();
        assert_eq!(
            prompt_blocks(&launch),
            json!([
                {"type": "text", "text": "<papertok_context>\nAnswer from the paper.\n</papertok_context>"},
                {"type": "text", "text": "What is the main result?"},
            ])
        );
        let token = launch.mcp_token.clone().unwrap();
        assert_eq!(
            mcp_server(&launch),
            json!({"type": "http", "name": "papertok_app", "url": "https://api.papertok.app/mcp",
                "headers": [{"name": "Authorization", "value": format!("Bearer {token}")}]})
        );
        launch.instructions.clear();
        launch.mcp_token = None;
        assert_eq!(
            prompt_blocks(&launch),
            json!([{"type": "text", "text": "What is the main result?"}])
        );
        assert_eq!(mcp_server(&launch)["headers"], json!([]));
    }

    #[test]
    fn a_passage_question_can_call_the_location_tool_on_its_own_server() {
        let launch = crate::agent::testing::note_question();
        let reader = launch.reader.as_ref().unwrap();
        let servers = mcp_servers(&launch);
        assert_eq!(servers[1]["url"], reader.url);
        assert_eq!(reader.tool_names(), ["suggest_note_location"]);
        let turn = Turn::new(launch.directory, launch.reader.is_some());
        assert!(turn.may_run(
            &json!({"toolCallId": "c1", "name": "papertok_reader/suggest_note_location"})
        ));
    }

    #[test]
    fn a_session_that_may_annotate_gets_the_readers_tools_beside_papertoks() {
        let mut launch = launch();
        assert_eq!(mcp_servers(&launch).as_array().map(Vec::len), Some(1));
        launch.reader = Some(annotations::open(|_| true).unwrap());
        let reader = launch.reader.as_ref().unwrap();
        assert_eq!(
            mcp_servers(&launch)[1],
            json!({"type": "http", "name": "papertok_reader", "url": reader.url,
                "headers": [{"name": "Authorization", "value": format!("Bearer {}", reader.token)}]})
        );
    }
}

/// Whole turns with a stand-in agent, which is a shell script.
#[cfg(all(test, unix))]
mod turn_tests {
    use super::{
        tests::{project, selected, OPTIONS},
        *,
    };
    use crate::agent::{
        adapter::Stop,
        testing::{environment, launch, Recorder, Scratch},
    };

    /// A stand-in for `agy acp`: it answers each request by its method and
    /// plays one turn of the shapes the protocol publishes. The settings at
    /// its top choose what it advertises, which error it answers with and
    /// how the turn goes (`TURN`: full, cancel, crash).
    const FAKE_AGY: &str = r#"
say() { printf '%s\n' "$1"; }
answer() {
  if [ "$2" = null ]; then say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$1}"
  else say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":$2}"; fi
}
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$session\",\"update\":$1}}"; }
ask() {
  say "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"$2\",\"params\":$3}"
  IFS= read -r reply; printf '%s\n' "$reply" >> "$HOME/replies"
}
printf '%s\n' "$@" > "$HOME/arguments-seen"
env > "$HOME/environment-seen"
pwd > "$HOME/cwd-seen"
session=none
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in *"\"method\":\"$DIE\""*) exit 7 ;; esac
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "$line" > "$HOME/initialize-seen"
      answer "{\"protocolVersion\":$VERSION,\"agentCapabilities\":{\"loadSession\":$LOAD,\"mcpCapabilities\":{\"http\":$HTTP,\"sse\":false}},\"authMethods\":[]}" null ;;
    *'"method":"session/load"'*)
      printf '%s\n' "$line" >> "$HOME/sessions-seen"
      session=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"an old answer"}}'
      answer '{}' "$LOAD_ERROR" ;;
    *'"method":"session/new"'*)
      printf '%s\n' "$line" >> "$HOME/sessions-seen"
      session=sess-1
      answer '{"sessionId":"sess-1"}' "$NEW_ERROR" ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "$line" > "$HOME/prompt-seen"
      update '{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Thinking."}}'
      update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Hello"}}'
      case "$TURN" in
        crash) exit 3 ;;
        cancel)
          IFS= read -r cancel; printf '%s\n' "$cancel" > "$HOME/cancel-seen"
          ask 201 session/request_permission "{\"sessionId\":\"$session\",\"toolCall\":{\"toolCallId\":\"c9\",\"name\":\"papertok_app/search_papers\"},\"options\":$OPTIONS}"
          answer '{"stopReason":"cancelled"}' null; continue ;;
      esac
      if [ "$PROMPT_ERROR" != null ]; then answer null "$PROMPT_ERROR"; continue; fi
      update '{"sessionUpdate":"tool_call","toolCallId":"c1","title":"Searching","name":"papertok_app/search_papers","kind":"other","status":"pending","rawInput":{"query":"q"}}'
      ask 101 session/request_permission "{\"sessionId\":\"$session\",\"toolCall\":{\"toolCallId\":\"c1\"},\"options\":$OPTIONS}"
      update '{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed","rawOutput":{"papers":3}}'
      update '{"sessionUpdate":"tool_call","toolCallId":"c2","title":"Fetch the paper","kind":"execute","status":"pending","rawInput":{"command":"curl https://example.org"}}'
      ask 102 session/request_permission "{\"sessionId\":\"$session\",\"toolCall\":{\"toolCallId\":\"c2\"},\"options\":$OPTIONS}"
      update '{"sessionUpdate":"tool_call_update","toolCallId":"c2","status":"failed"}'
      ask 103 fs/read_text_file "{\"sessionId\":\"$session\",\"path\":\"$PWD/papers/a.md\",\"line\":2,\"limit\":1}"
      ask 104 fs/read_text_file "{\"sessionId\":\"$session\",\"path\":\"$HOME/secret.txt\"}"
      ask 105 fs/write_text_file "{\"sessionId\":\"$session\",\"path\":\"$PWD/papers/a.md\",\"content\":\"\"}"
      say 'this line is not JSON'
      update '{"sessionUpdate":"plan","entries":[]}'
      update '{"sessionUpdate":"a_kind_from_the_future","anything":[1,2]}'
      update '{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"Three papers."}}'
      answer "{\"stopReason\":\"$STOP\"}" null ;;
  esac
done
"#;

    struct Fake {
        scratch: Scratch,
        installed: Installed,
        launch: Launch,
    }

    impl Fake {
        fn seen(&self, name: &str) -> Option<String> {
            fs::read_to_string(self.scratch.path().join(name)).ok()
        }

        fn seen_json(&self, name: &str) -> Vec<Value> {
            self.seen(name)
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
    }

    fn fake_agy(settings: &[(&str, &str)]) -> Fake {
        let (scratch, directory) = project();
        let mut script = String::from("#!/bin/sh\n");
        let options = OPTIONS.replace('\n', "");
        let defaults = [
            ("VERSION", "1"),
            ("LOAD", "true"),
            ("HTTP", "true"),
            ("LOAD_ERROR", "null"),
            ("NEW_ERROR", "null"),
            ("PROMPT_ERROR", "null"),
            ("TURN", "full"),
            ("STOP", "end_turn"),
            ("DIE", "-"),
            ("OPTIONS", options.as_str()),
        ];
        for (name, default) in defaults {
            let value = settings
                .iter()
                .find(|(key, _)| *key == name)
                .map_or(default, |(_, value)| value);
            script.push_str(&format!("{name}='{value}'\n"));
        }
        script.push_str(FAKE_AGY);
        let binary = scratch.script("agy", &script);
        let installed = Installed {
            binary,
            environment: environment(&scratch),
        };
        let mut launch = launch();
        launch.directory = directory;
        Fake {
            scratch,
            installed,
            launch,
        }
    }

    async fn play(fake: &Fake) -> Vec<AgentTurnEvent> {
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let turn = Antigravity.run_turn(&fake.installed, &fake.launch, &sink);
        let end = timeout(Duration::from_secs(20), turn)
            .await
            .expect("the turn ends");
        sink.send(end.into_event(&fake.launch.secrets));
        recorder.events()
    }

    fn failed(code: AgentFailureCode, detail: &str) -> AgentTurnEvent {
        AgentTurnEvent::Failed {
            code,
            resets_at: None,
            detail: Some(detail.to_owned()),
        }
    }

    #[tokio::test]
    async fn constructed_a_whole_turn_streams_in_order_and_gates_what_the_agent_does() {
        let mut fake = fake_agy(&[]);
        fake.launch.instructions = "Answer from the paper.".into();
        let events = play(&fake).await;
        assert_eq!(
            events,
            [
                AgentTurnEvent::Started,
                text_delta("Hello"),
                AgentTurnEvent::ToolStarted {
                    id: "c1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: Some(json!({"query": "q"})),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "c1".into(),
                    ok: true,
                    result: Some(json!({"papers": 3})),
                },
                AgentTurnEvent::ToolStarted {
                    id: "c2".into(),
                    server: "antigravity".into(),
                    tool: "execute".into(),
                    input: Some(json!({"command": "curl https://example.org"})),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "c2".into(),
                    ok: false,
                    result: None,
                },
                text_delta("\n\n"),
                text_delta("Three papers."),
                AgentTurnEvent::Completed {
                    session_id: Some("sess-1".into())
                },
            ]
        );

        let project = fake.launch.directory.to_str().unwrap();
        assert_eq!(
            fake.seen_json("replies"),
            [
                json!({"jsonrpc": "2.0", "id": 101, "result": selected("once")}),
                json!({"jsonrpc": "2.0", "id": 102, "result": selected("deny")}),
                json!({"jsonrpc": "2.0", "id": 103, "result": {"content": "line two\n"}}),
                json!({"jsonrpc": "2.0", "id": 104,
                    "error": {"code": -32602, "message": "outside the project"}}),
                json!({"jsonrpc": "2.0", "id": 105,
                    "error": {"code": -32601, "message": "Not supported by PaperTok"}}),
            ]
        );
        assert_eq!(
            fake.seen("arguments-seen").unwrap(),
            "acp\n--process-per-session\n--sandbox\n"
        );
        assert_eq!(fake.seen("cwd-seen").unwrap().trim(), project);
        let token = fake.launch.mcp_token.clone().unwrap();
        assert!(!fake.seen("environment-seen").unwrap().contains(&token));
        assert!(!fake.seen("arguments-seen").unwrap().contains(&token));

        let [initialize] = &fake.seen_json("initialize-seen")[..] else {
            panic!("one initialize");
        };
        assert_eq!(initialize["params"]["protocolVersion"], 1);
        assert_eq!(
            initialize["params"]["clientCapabilities"],
            json!({"fs": {"readTextFile": true, "writeTextFile": false}, "terminal": false})
        );
        assert_eq!(initialize["params"]["clientInfo"]["name"], "papertok");

        let [session] = &fake.seen_json("sessions-seen")[..] else {
            panic!("one session request");
        };
        assert_eq!(session["method"], "session/new");
        assert_eq!(
            session["params"],
            json!({"cwd": project, "mcpServers": [{"type": "http", "name": "papertok_app",
                "url": "https://api.papertok.app/mcp",
                "headers": [{"name": "Authorization", "value": format!("Bearer {token}")}]}]})
        );
        let [prompt] = &fake.seen_json("prompt-seen")[..] else {
            panic!("one prompt");
        };
        assert_eq!(
            prompt["params"],
            json!({"sessionId": "sess-1", "prompt": [
                {"type": "text", "text": "<papertok_context>\nAnswer from the paper.\n</papertok_context>"},
                {"type": "text", "text": "What is the main result?"},
            ]})
        );
    }

    #[tokio::test]
    async fn constructed_a_resumed_session_is_loaded_without_its_history() {
        let mut fake = fake_agy(&[]);
        fake.launch.resume_session_id = Some("sess-0".into());
        let events = play(&fake).await;
        assert_eq!(
            events.last(),
            Some(&AgentTurnEvent::Completed {
                session_id: Some("sess-0".into())
            })
        );
        assert!(!events.contains(&text_delta("an old answer")));
        let methods: Vec<Value> = fake
            .seen_json("sessions-seen")
            .iter()
            .map(|request| request["method"].clone())
            .collect();
        assert_eq!(methods, ["session/load"]);
        assert_eq!(
            fake.seen_json("sessions-seen")[0]["params"]["sessionId"],
            "sess-0"
        );
    }

    #[tokio::test]
    async fn constructed_a_session_that_cannot_be_loaded_is_started_again() {
        let error = r#"{"code":-32002,"message":"Resource not found"}"#;
        for settings in [&[("LOAD_ERROR", error)][..], &[("LOAD", "false")][..]] {
            let mut fake = fake_agy(settings);
            fake.launch.resume_session_id = Some("sess-0".into());
            let events = play(&fake).await;
            assert_eq!(
                events.last(),
                Some(&AgentTurnEvent::Completed {
                    session_id: Some("sess-1".into())
                }),
                "{settings:?}"
            );
            let methods: Vec<Value> = fake
                .seen_json("sessions-seen")
                .iter()
                .map(|request| request["method"].clone())
                .collect();
            let expected: &[&str] = if settings[0].0 == "LOAD" {
                &["session/new"]
            } else {
                &["session/load", "session/new"]
            };
            assert_eq!(methods, expected, "{settings:?}");
        }
    }

    #[tokio::test]
    async fn constructed_every_way_a_turn_fails_ends_it_exactly_once() {
        let auth = r#"{"code":-32000,"message":"Authentication required"}"#;
        let cases: [(&[(&str, &str)], AgentTurnEvent); 8] = [
            (
                &[("HTTP", "false")],
                failed(
                    AgentFailureCode::McpUnavailable,
                    "the agent takes no HTTP MCP server",
                ),
            ),
            (
                &[("VERSION", "2")],
                failed(
                    AgentFailureCode::AgentError,
                    "initialize: protocol version 2",
                ),
            ),
            (
                &[("NEW_ERROR", auth)],
                failed(
                    AgentFailureCode::SignedOut,
                    "session/new: Authentication required",
                ),
            ),
            (
                &[("PROMPT_ERROR", auth)],
                failed(
                    AgentFailureCode::SignedOut,
                    "session/prompt: Authentication required",
                ),
            ),
            (
                &[(
                    "PROMPT_ERROR",
                    r#"{"code":-32603,"message":"429 RESOURCE_EXHAUSTED"}"#,
                )],
                failed(
                    AgentFailureCode::UsageLimit,
                    "session/prompt: 429 RESOURCE_EXHAUSTED",
                ),
            ),
            (
                &[("TURN", "crash")],
                failed(
                    AgentFailureCode::AgentError,
                    "the agent exited during the turn",
                ),
            ),
            (
                &[("DIE", "initialize")],
                failed(AgentFailureCode::AgentError, "initialize: the agent exited"),
            ),
            (
                &[("STOP", "max_tokens")],
                failed(
                    AgentFailureCode::AgentError,
                    "session/prompt: stopped for max_tokens",
                ),
            ),
        ];
        for (settings, expected) in cases {
            let fake = fake_agy(settings);
            let events = play(&fake).await;
            let terminal = events
                .iter()
                .filter(|event| {
                    matches!(
                        event,
                        AgentTurnEvent::Completed { .. } | AgentTurnEvent::Failed { .. }
                    )
                })
                .count();
            assert_eq!(terminal, 1, "{settings:?}: {events:?}");
            assert_eq!(events.first(), Some(&AgentTurnEvent::Started));
            assert_eq!(events.last(), Some(&expected), "{settings:?}");
        }
        let without_http = fake_agy(&[("HTTP", "false")]);
        play(&without_http).await;
        assert_eq!(
            without_http.seen("sessions-seen"),
            None,
            "no session runs without PaperTok's tools"
        );
    }

    #[tokio::test]
    async fn constructed_a_turn_stopped_before_its_agent_starts_never_starts_it() {
        let mut fake = fake_agy(&[]);
        let (stop, heard) = Stop::channel();
        stop.send_replace(true);
        fake.launch.stop = heard;
        assert_eq!(
            play(&fake).await,
            [failed(
                AgentFailureCode::Stopped,
                "stopped before the agent started"
            )]
        );
        assert_eq!(fake.seen("arguments-seen"), None);
    }

    #[tokio::test]
    async fn constructed_a_chosen_model_is_refused_before_the_agent_starts() {
        let mut fake = fake_agy(&[]);
        fake.launch.model = Some("gemini-3-pro".into());
        assert_eq!(
            play(&fake).await,
            [failed(
                AgentFailureCode::ModelUnsupported,
                "ACP version 1 cannot choose a model"
            )]
        );
        assert_eq!(fake.seen("arguments-seen"), None);
    }

    #[tokio::test]
    async fn constructed_a_stop_cancels_the_session_and_answers_what_was_pending() {
        let mut fake = fake_agy(&[("TURN", "cancel")]);
        let (stop, heard) = Stop::channel();
        fake.launch.stop = heard;
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let turn = Antigravity.run_turn(&fake.installed, &fake.launch, &sink);
        let reader = async {
            for _ in 0..500 {
                if recorder.events().contains(&text_delta("Hello")) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            stop.send_replace(true);
        };
        let (end, ()) = tokio::join!(timeout(Duration::from_secs(20), turn), reader);
        assert_eq!(
            end.expect("the agent ends its turn"),
            TurnEnd::Failed(Failure::new(AgentFailureCode::Stopped, "cancelled"))
        );
        assert_eq!(
            fake.seen_json("cancel-seen"),
            [
                json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "sess-1"}})
            ]
        );
        assert_eq!(
            fake.seen_json("replies"),
            [json!({"jsonrpc": "2.0", "id": 201, "result": {"outcome": {"outcome": "cancelled"}}})]
        );
    }
}
