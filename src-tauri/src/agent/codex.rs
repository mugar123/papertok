//! Codex, driven through `codex app-server`: JSON-RPC over the child's
//! standard streams, one process per turn or probe.

use super::{
    adapter::{
        bounded, bounded_input, event_server, plan_name, usage_window, Account, Adapter, Failure,
        Installed, Launch, Pending, Sink, Step, TurnEnd, PROBE_LIMIT, TOKEN_VARIABLE,
    },
    annotations,
    clock::iso_from_unix,
    contract::{
        AgentFailureCode, AgentModel, AgentState, AgentTurnEvent, AgentUsageWindow, UsageReport,
    },
    process::{Group, Proc, Stderr},
    validate,
};
use serde_json::{json, Map, Value};
use std::{collections::VecDeque, future::Future, path::Path, time::Duration};
use tokio::time::{timeout, timeout_at, Instant};

pub(crate) struct Codex;

/// PaperTok's server under a name the reader's own `config.toml` will not
/// have: the per-thread settings merge into a table of the same name, and a
/// reader who added `papertok` by hand would get a mix of both.
const SERVER: &str = "papertok_app";
/// By default a command Codex runs inherits the app-server's environment,
/// token variable included, and paper text could ask the agent to print it.
const SHELL_ENVIRONMENT: &str =
    r#"shell_environment_policy.include_only=["PATH","HOME","USER","LOGNAME","TMPDIR"]"#;
const STEP_LIMIT: Duration = Duration::from_secs(30);
const MCP_LIMIT: Duration = Duration::from_secs(15);
const REFRESH_LIMIT: Duration = Duration::from_secs(5);
const MESSAGE_CHARS: usize = 2_000;
const MAX_MODELS: usize = 24;
const MODEL_NAME_CHARS: usize = 64;

/// How many of the reader's own hooks Codex reported running, for the live
/// check that a PaperTok thread runs none.
#[cfg(test)]
pub(crate) static HOOK_RUNS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[derive(Debug)]
enum Refusal {
    /// The process ended or stopped reading.
    Closed,
    /// The server answered with a JSON-RPC error.
    Error(String),
}

struct AppServer {
    process: Proc,
    next_id: u64,
    /// Notifications that arrived while a request was waiting for its answer.
    backlog: VecDeque<Value>,
}

/// The answer to a request the server makes of its client. The thread is
/// read-only and never asks; if a later version does, nothing is granted.
fn reply(request: &Value) -> Value {
    let mut reply = match request["method"].as_str() {
        Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval") => {
            json!({"result": {"decision": "decline"}})
        }
        Some("mcpServer/elicitation/request") => {
            json!({"result": {"action": "decline", "content": null, "_meta": null}})
        }
        _ => json!({"error": {"code": -32601, "message": "Not supported by PaperTok"}}),
    };
    reply["id"] = request["id"].clone();
    reply
}

impl AppServer {
    fn start(
        agent: &Installed,
        directory: &Path,
        tokens: &[(&str, &str)],
        group: &Group,
        stderr: Stderr,
    ) -> std::io::Result<Self> {
        let mut command = agent.command();
        command
            .arg("app-server")
            .args(["-c", SHELL_ENVIRONMENT])
            .current_dir(directory);
        for (variable, token) in tokens {
            command.env(variable, token);
        }
        Ok(Self {
            process: Proc::spawn(command, true, group, stderr)?,
            next_id: 0,
            backlog: VecDeque::new(),
        })
    }

    async fn send(&mut self, message: &Value) -> Result<(), Refusal> {
        self.process
            .write_line(&message.to_string())
            .await
            .map_err(|_| Refusal::Closed)
    }

    async fn read(&mut self) -> Option<Value> {
        loop {
            let line = self.process.next_line().await?;
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["method"].is_string() && !message["id"].is_null() {
                self.send(&reply(&message)).await.ok()?;
                continue;
            }
            return Some(message);
        }
    }

    async fn next(&mut self) -> Option<Value> {
        match self.backlog.pop_front() {
            Some(message) => Some(message),
            None => self.read().await,
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, Refusal> {
        self.next_id += 1;
        let id = self.next_id;
        let mut message = json!({"id": id, "method": method});
        if !params.is_null() {
            message["params"] = params;
        }
        self.send(&message).await?;
        loop {
            let mut message = self.read().await.ok_or(Refusal::Closed)?;
            if message["method"].is_string() {
                self.backlog.push_back(message);
            } else if message["id"].as_u64() == Some(id) {
                return match message.get("error") {
                    Some(error) => Err(Refusal::Error(format!(
                        "{} {}",
                        error["code"],
                        error["message"].as_str().unwrap_or_default()
                    ))),
                    None => Ok(message["result"].take()),
                };
            }
        }
    }

    async fn handshake(&mut self) -> Result<(), Refusal> {
        let client = json!({
            "clientInfo": {"name": "papertok", "title": "PaperTok", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": null,
        });
        self.request("initialize", client).await?;
        self.send(&json!({"method": "initialized"})).await
    }
}

/// `account/read`, reduced to what the panel shows. The answer also names the
/// reader's address and account id; nothing here reads them.
fn account_state(reply: &Value) -> Account {
    let account = &reply["account"];
    if account.is_null() {
        // A provider that needs no OpenAI sign-in has no account to report.
        let needs_sign_in = reply["requiresOpenaiAuth"].as_bool() != Some(false);
        return Account::of(if needs_sign_in {
            AgentState::SignedOut
        } else {
            AgentState::Ready
        });
    }
    Account {
        plan: plan_name(account["planType"].as_str()),
        ..Account::of(AgentState::Ready)
    }
}

/// `model/list`, without the models Codex hides. A slug the bridge would
/// refuse as a turn's `model` is left out, so every listed model can be asked.
fn listed_models(answer: &Value) -> Vec<AgentModel> {
    answer["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| model["hidden"].as_bool() != Some(true))
        .filter_map(|model| {
            let id = model["model"]
                .as_str()
                .filter(|id| validate::model(id).is_ok())?;
            let name = model["displayName"]
                .as_str()
                .map(str::trim)
                // The webview's own rule for a label: one line, at most 64 UTF-16 units.
                .filter(|name| {
                    !name.is_empty()
                        && name.encode_utf16().count() <= MODEL_NAME_CHARS
                        && !name.chars().any(char::is_control)
                })
                .unwrap_or(id);
            Some(AgentModel {
                id: id.into(),
                name: name.into(),
                is_default: model["isDefault"].as_bool() == Some(true),
            })
        })
        .take(MAX_MODELS)
        .collect()
}

/// The windows of a `RateLimitSnapshot`. Codex names them by position; the
/// two lengths every plan has get the names the other agents use.
fn windows(snapshot: &Value) -> Vec<AgentUsageWindow> {
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|slot| {
            let window = &snapshot[slot];
            let minutes = window["windowDurationMins"].as_u64();
            let kind = match minutes {
                Some(300) => "session",
                Some(10_080) => "weekly",
                _ => slot,
            };
            let resets_at = window["resetsAt"].as_i64().and_then(iso_from_unix);
            usage_window(kind, minutes, window["usedPercent"].as_f64()?, resets_at)
        })
        .collect()
}

fn is_bare_key(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// The names of the MCP servers in the reader's own configuration, to switch
/// them off for the thread. An answer that cannot be read stops the turn: a
/// guess of "none" would leave every one of them running.
fn user_servers(answer: &Value) -> Result<Vec<String>, Failure> {
    let unreadable = || Failure::error("config/read: unexpected answer");
    let config = answer["config"].as_object().ok_or_else(unreadable)?;
    match config.get("mcp_servers") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Object(servers)) => Ok(servers.keys().cloned().collect()),
        Some(_) => Err(unreadable()),
    }
}

/// `thread/start` or `thread/resume` for this turn. The settings apply to the
/// thread alone: `~/.codex/config.toml` is read by Codex and never written.
fn thread_request(
    launch: &Launch,
    user_servers: &[String],
) -> Result<(&'static str, Value), Failure> {
    let mut config = Map::new();
    if launch.is_translation() {
        for feature in [
            "shell_tool",
            "multi_agent",
            "multi_agent_v2",
            "image_generation",
            "view_image",
            "js_repl",
        ] {
            config.insert(format!("features.{feature}"), json!(false));
        }
    } else {
        let server = format!("mcp_servers.{SERVER}");
        config.insert(format!("{server}.url"), json!(launch.mcp_url));
        if launch.mcp_token.is_some() {
            config.insert(
                format!("{server}.bearer_token_env_var"),
                json!(TOKEN_VARIABLE),
            );
        }
        // With `approvalPolicy: never`, Codex refuses every MCP tool that is not approved in advance.
        config.insert(
            format!("{server}.default_tools_approval_mode"),
            json!("approve"),
        );
    }
    if let Some(reader) = &launch.reader {
        let server = format!("mcp_servers.{}", annotations::SERVER);
        config.insert(format!("{server}.url"), json!(reader.url));
        config.insert(
            format!("{server}.bearer_token_env_var"),
            json!(annotations::TOKEN_VARIABLE),
        );
        config.insert(
            format!("{server}.default_tools_approval_mode"),
            json!("approve"),
        );
    }
    let ours = |name: &&String| {
        (!launch.is_translation() && *name == SERVER)
            || (launch.reader.is_some() && *name == annotations::SERVER)
    };
    for name in user_servers.iter().filter(|name| !ours(name)) {
        // A name that needs quoting cannot be switched off through a dotted
        // key, and a turn must not run with a server nobody chose for it.
        if !is_bare_key(name) {
            return Err(Failure::error("unsupported_mcp_server_name"));
        }
        config.insert(format!("mcp_servers.{name}.enabled"), json!(false));
    }
    for feature in ["apps", "plugins", "hooks"] {
        config.insert(format!("features.{feature}"), json!(false));
    }
    // Paper text is untrusted, and a search query is a way out for whatever it asks the agent to read.
    config.insert("web_search".to_owned(), json!("disabled"));

    let mut params = json!({
        "cwd": launch.directory.to_string_lossy(),
        "approvalPolicy": "never",
        "sandbox": "read-only",
        "config": config,
    });
    if let Some(model) = &launch.model {
        params["model"] = json!(model);
    }
    if launch.is_translation() {
        params["ephemeral"] = json!(true);
    }
    Ok(match &launch.resume_session_id {
        Some(thread_id) => {
            params["threadId"] = json!(thread_id);
            // The panel keeps its own copy of the conversation; Codex need not send it back.
            params["excludeTurns"] = json!(true);
            ("thread/resume", params)
        }
        None => {
            if !launch.instructions.is_empty() {
                params["developerInstructions"] = json!(launch.instructions);
            }
            ("thread/start", params)
        }
    })
}

/// What the reader asked, as the turn's input. A resumed thread keeps the
/// developer instructions it was started with whatever `thread/resume` is
/// given, so the instructions of a later turn travel with its message: the
/// notes and the open paper may have changed since the first one.
fn turn_text(launch: &Launch) -> String {
    if launch.resume_session_id.is_none() || launch.instructions.is_empty() {
        return launch.prompt.clone();
    }
    format!(
        "<papertok_context>\n{}\n</papertok_context>\n\n{}",
        launch.instructions, launch.prompt
    )
}

#[derive(Debug, PartialEq)]
enum Startup {
    Pending,
    Ready,
    Failed,
}

/// One turn's notifications, turned into the panel's events.
struct Turn {
    thread_id: String,
    startup: Startup,
    /// The agent message the last text belonged to: a turn has several, and
    /// the panel receives them as one text.
    speaking: Option<String>,
    windows: Vec<AgentUsageWindow>,
    last_error: Value,
}

impl Turn {
    fn new(thread_id: &str) -> Self {
        Self {
            thread_id: thread_id.to_owned(),
            startup: Startup::Pending,
            speaking: None,
            windows: Vec::new(),
            last_error: Value::Null,
        }
    }

    /// Rolling updates are sparse: a window missing from one is unknown, not gone.
    fn merge_usage(&mut self, snapshot: &Value) -> Option<AgentTurnEvent> {
        let before = self.windows.clone();
        for window in windows(snapshot) {
            match self
                .windows
                .iter_mut()
                .find(|known| known.kind == window.kind)
            {
                Some(known) => *known = window,
                None => self.windows.push(window),
            }
        }
        (self.windows != before).then(|| AgentTurnEvent::Usage {
            usage: self.windows.clone(),
        })
    }

    /// When the plan allows another turn: the last reset among the windows that are used up.
    fn exhausted_until(&self) -> Option<String> {
        self.windows
            .iter()
            .filter(|window| window.used_percent >= 100.0)
            .filter_map(|window| window.resets_at.clone())
            .max()
    }

    fn failure(&self, error: &Value) -> Failure {
        let info = &error["codexErrorInfo"];
        let tag = match info {
            Value::String(tag) => tag.as_str(),
            Value::Object(fields) => fields.keys().next().map_or("other", String::as_str),
            _ => "other",
        };
        let code = match tag {
            "usageLimitExceeded" => AgentFailureCode::UsageLimit,
            "unauthorized" => AgentFailureCode::SignedOut,
            _ => AgentFailureCode::AgentError,
        };
        let message = error["message"].as_str().unwrap_or_default();
        Failure {
            resets_at: (code == AgentFailureCode::UsageLimit)
                .then(|| self.exhausted_until())
                .flatten(),
            ..Failure::new(code, format!("{tag}: {message}"))
        }
    }

    fn tool_call(method: &str, item: &Value) -> Option<AgentTurnEvent> {
        let id = item["id"].as_str()?.to_owned();
        if method == "item/started" {
            let server = item["server"].as_str()?;
            let tool = item["tool"].as_str()?;
            return Some(AgentTurnEvent::ToolStarted {
                id,
                server: event_server(server, SERVER),
                tool: tool.to_owned(),
                input: Some(&item["arguments"])
                    .filter(|input| !input.is_null())
                    .map(|input| bounded_input(server, tool, input.clone())),
            });
        }
        let error = &item["error"];
        let ok = item["status"] == "completed" && error.is_null();
        let answer = &item["result"];
        let result = if !error.is_null() {
            let message: String = error["message"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(MESSAGE_CHARS)
                .collect();
            Some(json!({ "error": message }))
        } else if !answer["structuredContent"].is_null() {
            Some(bounded(answer["structuredContent"].clone()))
        } else {
            Some(&answer["content"])
                .filter(|content| !content.is_null())
                .map(|content| bounded(content.clone()))
        };
        Some(AgentTurnEvent::ToolCompleted { id, ok, result })
    }

    fn notification(&mut self, message: &Value) -> Step {
        let params = &message["params"];
        let Some(method) = message["method"].as_str() else {
            return Step::default();
        };
        // One app-server can run other threads, a review or a sub-agent among
        // them. Their text and their endings are not this turn's.
        let other_thread = params["threadId"]
            .as_str()
            .is_some_and(|thread_id| thread_id != self.thread_id);
        if other_thread {
            return Step::default();
        }
        match method {
            "item/agentMessage/delta" => {
                let Some(text) = params["delta"].as_str().filter(|text| !text.is_empty()) else {
                    return Step::default();
                };
                let item = params["itemId"].as_str().map(str::to_owned);
                let mut events = Vec::new();
                if self.speaking.is_some() && self.speaking != item {
                    events.push(AgentTurnEvent::TextDelta {
                        text: "\n\n".to_owned(),
                    });
                }
                self.speaking = item;
                events.push(AgentTurnEvent::TextDelta {
                    text: text.to_owned(),
                });
                Step {
                    events,
                    ..Step::default()
                }
            }
            "item/started" | "item/completed" if params["item"]["type"] == "mcpToolCall" => {
                Self::tool_call(method, &params["item"]).map_or_else(Step::default, Step::event)
            }
            "account/rateLimits/updated" => self
                .merge_usage(&params["rateLimits"])
                .map_or_else(Step::default, Step::event),
            "mcpServer/startupStatus/updated" if params["name"] == SERVER => {
                self.startup = match params["status"].as_str() {
                    Some("ready") => Startup::Ready,
                    Some("failed" | "cancelled") => Startup::Failed,
                    _ => Startup::Pending,
                };
                Step::default()
            }
            #[cfg(test)]
            "hook/started" => {
                HOOK_RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Step::default()
            }
            "error" if params["willRetry"] != true => {
                self.last_error = params["error"].clone();
                Step::default()
            }
            "turn/completed" => {
                let turn = &params["turn"];
                Step::end(match turn["status"].as_str() {
                    // A later turn sends the id back as an argument: one of another shape is not kept.
                    Some("completed") => TurnEnd::Completed {
                        session_id: Some(self.thread_id.clone())
                            .filter(|id| validate::session_id(id).is_ok()),
                    },
                    Some("interrupted") => TurnEnd::Failed(Failure::new(
                        AgentFailureCode::Stopped,
                        "interrupted by the agent",
                    )),
                    _ if turn["error"].is_null() => TurnEnd::Failed(self.failure(&self.last_error)),
                    _ => TurnEnd::Failed(self.failure(&turn["error"])),
                })
            }
            _ => Step::default(),
        }
    }
}

async fn within<T>(
    method: &str,
    work: impl Future<Output = Result<T, Refusal>>,
) -> Result<T, Failure> {
    match timeout(STEP_LIMIT, work).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(Refusal::Closed)) => Err(Failure::error(format!("{method}: the agent exited"))),
        Ok(Err(Refusal::Error(error))) => Err(Failure::error(format!("{method}: {error}"))),
        Err(_) => Err(Failure::error(format!("{method}: no answer"))),
    }
}

async fn drive(agent: &Installed, launch: &Launch, sink: &Sink) -> Result<TurnEnd, Failure> {
    let tokens: Vec<(&str, &str)> = [
        launch
            .mcp_token
            .as_deref()
            .map(|token| (TOKEN_VARIABLE, token)),
        launch
            .reader
            .as_ref()
            .map(|reader| (annotations::TOKEN_VARIABLE, reader.token.as_str())),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut server = AppServer::start(
        agent,
        &launch.directory,
        &tokens,
        &launch.group,
        Stderr::Log("codex", launch.secrets.clone()),
    )
    .map_err(|_| Failure::error("the agent could not be started"))?;
    sink.send(AgentTurnEvent::Started);

    within("initialize", server.handshake()).await?;
    let read = server.request("account/read", json!({"refreshToken": false}));
    if account_state(&within("account/read", read).await?).state == AgentState::SignedOut {
        return Err(Failure::new(AgentFailureCode::SignedOut, "no account"));
    }
    let read = server.request("config/read", json!({"includeLayers": false}));
    let user_servers = user_servers(&within("config/read", read).await?)?;

    let (method, params) = thread_request(launch, &user_servers)?;
    let thread = within(method, server.request(method, params)).await?;
    let thread_id = thread["thread"]["id"]
        .as_str()
        .ok_or_else(|| Failure::error(format!("{method}: no thread")))?
        .to_owned();
    let mut turn = Turn::new(&thread_id);

    // PaperTok's server starts with the thread. Knowing it failed before the
    // turn starts costs the reader nothing; finding out afterwards costs a turn.
    let settled = timeout(MCP_LIMIT, async {
        while !launch.is_translation() && turn.startup == Startup::Pending {
            let message = server.next().await?;
            for event in turn.notification(&message).events {
                sink.send(event);
            }
        }
        Some(())
    })
    .await;
    if settled == Ok(None) {
        return Err(Failure::error("the agent exited before the turn"));
    }
    if turn.startup == Startup::Failed {
        return Err(Failure::new(
            AgentFailureCode::McpUnavailable,
            "PaperTok's MCP server did not start",
        ));
    }

    let input = json!({
        "threadId": thread_id,
        "input": [{"type": "text", "text": turn_text(launch), "text_elements": []}],
    });
    within("turn/start", server.request("turn/start", input)).await?;
    loop {
        let Some(message) = server.next().await else {
            return Err(Failure::error("the agent exited during the turn"));
        };
        let step = turn.notification(&message);
        for event in step.events {
            sink.send(event);
        }
        match step.end {
            Some(TurnEnd::Failed(mut failure))
                if failure.code == AgentFailureCode::UsageLimit && failure.resets_at.is_none() =>
            {
                let read = server.request("account/rateLimits/read", Value::Null);
                if let Ok(Ok(limits)) = timeout(REFRESH_LIMIT, read).await {
                    turn.merge_usage(&limits["rateLimits"]);
                    failure.resets_at = turn.exhausted_until();
                }
                return Err(failure);
            }
            Some(end) => return Ok(end),
            None => {}
        }
    }
}

async fn probe(agent: &Installed) -> Account {
    let deadline = Instant::now() + PROBE_LIMIT;
    let group = Group::default();
    let scratch = std::env::temp_dir();
    let started = AppServer::start(agent, &scratch, &[], &group, Stderr::Discard);
    let Ok(mut server) = started else {
        return Account::error("probe_failed");
    };
    let signed_in = timeout_at(deadline, async {
        server.handshake().await?;
        let read = json!({"refreshToken": false});
        server.request("account/read", read).await
    })
    .await;
    let mut account = match signed_in {
        Ok(Ok(reply)) => account_state(&reply),
        Ok(Err(_)) => return Account::error("probe_failed"),
        Err(_) => return Account::error("probe_timeout"),
    };
    if account.state == AgentState::Ready {
        // Usage is the reader's to see or not: without it the agent is still ready.
        let read = server.request("account/rateLimits/read", Value::Null);
        if let Ok(Ok(limits)) = timeout_at(deadline, read).await {
            let windows = windows(&limits["rateLimits"]);
            if !windows.is_empty() {
                account.usage = UsageReport::Windows(windows);
            }
        }
        // Without the list the agent still answers, with its own default.
        let list = server.request("model/list", json!({}));
        if let Ok(Ok(answer)) = timeout_at(deadline, list).await {
            account.models = listed_models(&answer);
        }
    }
    account
}

impl Adapter for Codex {
    fn binary_name(&self) -> &'static str {
        "codex"
    }

    fn sign_in_command(&self) -> Option<&'static str> {
        Some("codex login")
    }

    fn account<'a>(&'a self, agent: &'a Installed) -> Pending<'a, Account> {
        Box::pin(probe(agent))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::testing::launch;

    #[test]
    fn translation_job_disables_even_servers_named_like_ours() {
        let mut launch = launch();
        launch.mcp_url.clear();
        launch.mcp_token = None;
        launch.instructions = "Translate".into();
        launch.model = Some("chosen".into());
        let servers = [
            "papertok_app".to_owned(),
            "papertok_reader".into(),
            "external".into(),
        ];
        let (method, params) = thread_request(&launch, &servers).unwrap();
        assert_eq!(method, "thread/start");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["ephemeral"], true);
        assert_eq!(params["developerInstructions"], "Translate");
        assert_eq!(params["model"], "chosen");
        let config = &params["config"];
        for name in servers {
            assert_eq!(config[format!("mcp_servers.{name}.enabled")], false);
            assert!(config.get(format!("mcp_servers.{name}.url")).is_none());
        }
        for name in [
            "hooks",
            "apps",
            "plugins",
            "shell_tool",
            "multi_agent",
            "multi_agent_v2",
            "image_generation",
            "view_image",
            "js_repl",
        ] {
            assert_eq!(config[format!("features.{name}")], false);
        }
        assert_eq!(config["web_search"], "disabled");
    }

    /// What Codex 0.170.0 wrote on its standard output during the feasibility
    /// spike's turn of 2026-11-26: one JSON-RPC message per line, unchanged
    /// except that the spike redacted identities. Hook notifications, the
    /// thread's own description and a warning about the reader's settings
    /// were left out of the file.
    const TRANSCRIPT: &str = include_str!("fixtures/codex-turn.jsonl");

    fn messages() -> Vec<Value> {
        TRANSCRIPT
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn weekly(used_percent: f64) -> AgentUsageWindow {
        AgentUsageWindow {
            kind: "weekly".into(),
            window_minutes: Some(10_080),
            used_percent,
            resets_at: Some("2026-12-02T09:39:10Z".into()),
        }
    }

    #[test]
    fn the_recorded_turn_becomes_the_panels_events() {
        let mut turn = Turn::new("01a2154c-a159-7f70-8712-206ca23616a5");
        let mut events = Vec::new();
        let mut end = None;
        for message in messages() {
            assert!(end.is_none(), "nothing follows the end of the turn");
            let step = turn.notification(&message);
            events.extend(step.events);
            end = step.end;
        }
        assert_eq!(
            end,
            Some(TurnEnd::Completed {
                session_id: Some("01a2154c-a159-7f70-8712-206ca23616a5".into())
            })
        );

        let text: String = events
            .iter()
            .filter_map(|event| match event {
                AgentTurnEvent::TextDelta { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "I\u{2019}ll call the echo tool with `ping`.\n\nping");
        let deltas = events
            .iter()
            .filter(|event| matches!(event, AgentTurnEvent::TextDelta { .. }))
            .count();
        assert_eq!(deltas, 12, "eleven recorded deltas and one paragraph break");

        let rest: Vec<&AgentTurnEvent> = events
            .iter()
            .filter(|event| !matches!(event, AgentTurnEvent::TextDelta { .. }))
            .collect();
        let call = "exec-0b8ff46b-88c5-4471-b5ce-dc6359dc974e";
        assert_eq!(
            rest,
            [
                &AgentTurnEvent::Usage {
                    usage: vec![weekly(68.0)]
                },
                &AgentTurnEvent::ToolStarted {
                    id: call.into(),
                    server: "ptk_spike".into(),
                    tool: "echo".into(),
                    input: Some(json!({"text": "ping"})),
                },
                &AgentTurnEvent::ToolCompleted {
                    id: call.into(),
                    ok: true,
                    result: Some(json!([{"text": "ping", "type": "text"}])),
                },
                &AgentTurnEvent::Usage {
                    usage: vec![weekly(69.0)]
                },
            ],
            "the third rate-limit update repeats the second and is not sent again"
        );
    }

    // Everything below this line is constructed from Codex's published
    // protocol types (`codex app-server generate-ts`), not captured.

    fn note(method: &str, params: Value) -> Value {
        json!({"method": method, "params": params})
    }

    #[test]
    fn papertoks_server_is_reported_under_its_public_name() {
        let mut turn = Turn::new("th1");
        let item = json!({"type": "mcpToolCall", "id": "c1", "server": SERVER, "tool": "search_papers",
            "status": "inProgress", "arguments": null, "result": null, "error": null});
        assert_eq!(
            turn.notification(&note("item/started", json!({"item": item})))
                .events,
            [AgentTurnEvent::ToolStarted {
                id: "c1".into(),
                server: "papertok".into(),
                tool: "search_papers".into(),
                input: None,
            }]
        );
        let theirs = json!({"type": "mcpToolCall", "id": "c2", "server": "papertok", "tool": "create_list",
            "status": "inProgress", "arguments": null, "result": null, "error": null});
        assert_eq!(
            turn.notification(&note("item/started", json!({"item": theirs})))
                .events,
            [AgentTurnEvent::ToolStarted {
                id: "c2".into(),
                server: "papertok (not PaperTok's)".into(),
                tool: "create_list".into(),
                input: None,
            }],
            "a reader's server called papertok is not taken for PaperTok's"
        );
    }

    #[test]
    fn a_reader_offer_relays_its_complete_markdown_input() {
        let input = json!({"kind":"rewrite", "title":"Clearer", "expectedRootFile":"main.tex", "markdown":"é\\\n".repeat(100_000)});
        let message = note(
            "item/started",
            json!({"item":{"type":"mcpToolCall", "id":"offer-1", "server":"papertok_reader", "tool":"offer_reader_version", "arguments":input}}),
        );
        let events = Turn::new("th1").notification(&message).events;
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
    fn a_thread_id_a_later_turn_could_not_send_back_is_not_kept() {
        for unusable in ["--resume", "a/b", ""] {
            let mut turn = Turn::new(unusable);
            let message = note(
                "turn/completed",
                json!({"threadId": unusable, "turn": {"id": "tu1", "status": "completed", "error": null}}),
            );
            assert_eq!(
                turn.notification(&message).end,
                Some(TurnEnd::Completed { session_id: None }),
                "{unusable}"
            );
        }
    }

    #[test]
    fn a_tool_answer_is_structured_first_bounded_and_honest_about_failure() {
        let mut turn = Turn::new("th1");
        let completed = |fields: Value| {
            let mut item = json!({"type": "mcpToolCall", "id": "c1", "server": SERVER, "tool": "t",
                "status": "completed", "arguments": {}, "result": null, "error": null});
            item.as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            note("item/completed", json!({"item": item}))
        };
        let result_of =
            |turn: &mut Turn, message: Value| match turn.notification(&message).events.pop() {
                Some(AgentTurnEvent::ToolCompleted { ok, result, .. }) => (ok, result),
                other => panic!("expected a completed tool, got {other:?}"),
            };

        let structured = completed(
            json!({"result": {"content": [{"type": "text", "text": "{}"}],
            "structuredContent": {"papers": 3}, "_meta": null}}),
        );
        assert_eq!(
            result_of(&mut turn, structured),
            (true, Some(json!({"papers": 3})))
        );
        let large = completed(
            json!({"result": {"content": [{"type": "text", "text": "x".repeat(70_000)}],
            "structuredContent": null, "_meta": null}}),
        );
        assert_eq!(
            result_of(&mut turn, large),
            (true, Some(json!({"truncated": true})))
        );
        let failed =
            completed(json!({"status": "failed", "error": {"message": "401 Unauthorized"}}));
        assert_eq!(
            result_of(&mut turn, failed),
            (false, Some(json!({"error": "401 Unauthorized"})))
        );
        assert_eq!(result_of(&mut turn, completed(json!({}))), (true, None));
    }

    #[test]
    fn other_items_and_unknown_notifications_are_ignored() {
        let mut turn = Turn::new("th1");
        for message in [
            note(
                "item/started",
                json!({"item": {"type": "commandExecution", "id": "x"}}),
            ),
            note(
                "item/reasoning/summaryTextDelta",
                json!({"delta": "thinking"}),
            ),
            note(
                "item/agentMessage/delta",
                json!({"delta": "", "itemId": "m"}),
            ),
            note(
                "mcpServer/startupStatus/updated",
                json!({"name": "someone_elses", "status": "failed"}),
            ),
            note("a/method/from/the/future", json!({"anything": [1, 2]})),
            json!({"id": 9, "result": {}}),
            json!("not an object"),
        ] {
            assert_eq!(turn.notification(&message), Step::default(), "{message}");
        }
        assert_eq!(turn.startup, Startup::Pending);
    }

    #[test]
    fn a_failed_start_of_papertoks_server_is_noticed() {
        let mut turn = Turn::new("th1");
        let status = |status: &str| {
            note(
                "mcpServer/startupStatus/updated",
                json!({"name": SERVER, "status": status, "error": "handshake failed"}),
            )
        };
        turn.notification(&status("starting"));
        assert_eq!(turn.startup, Startup::Pending);
        turn.notification(&status("ready"));
        assert_eq!(turn.startup, Startup::Ready);
        turn.notification(&status("failed"));
        assert_eq!(turn.startup, Startup::Failed);
    }

    fn ended(turn: &mut Turn, status: &str, error: Value) -> TurnEnd {
        let message = note(
            "turn/completed",
            json!({"threadId": "th1", "turn": {"id": "tu1", "status": status, "error": error}}),
        );
        turn.notification(&message).end.unwrap()
    }

    #[test]
    fn a_usage_limit_carries_the_reset_of_the_window_that_ran_out() {
        let mut turn = Turn::new("th1");
        let limits = json!({"rateLimits": {
            "primary": {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": 1_795_671_000},
            "secondary": {"usedPercent": 40, "windowDurationMins": 10_080, "resetsAt": 1_796_204_350},
        }});
        turn.notification(&note("account/rateLimits/updated", limits));
        let error = json!({"message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded",
            "additionalDetails": null});
        assert_eq!(
            ended(&mut turn, "failed", error.clone()),
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::UsageLimit,
                resets_at: Some("2026-11-26T05:30:00Z".into()),
                detail: Some("usageLimitExceeded: You've hit your usage limit.".into()),
            })
        );

        let mut unknown = Turn::new("th1");
        let TurnEnd::Failed(failure) = ended(&mut unknown, "failed", error) else {
            panic!("a failed turn fails");
        };
        assert_eq!(
            (failure.code, failure.resets_at),
            (AgentFailureCode::UsageLimit, None),
            "no window is known to be used up, so the reset stays unknown"
        );
    }

    #[test]
    fn a_sparse_usage_update_keeps_the_window_it_does_not_mention() {
        let mut turn = Turn::new("th1");
        let full = json!({"rateLimits": {
            "primary": {"usedPercent": 10, "windowDurationMins": 300, "resetsAt": null},
            "secondary": {"usedPercent": 40, "windowDurationMins": 10_080, "resetsAt": null},
        }});
        turn.notification(&note("account/rateLimits/updated", full));
        let sparse = json!({"rateLimits": {
            "primary": {"usedPercent": 12, "windowDurationMins": 300, "resetsAt": null},
            "secondary": null,
        }});
        let events = turn
            .notification(&note("account/rateLimits/updated", sparse))
            .events;
        let [AgentTurnEvent::Usage { usage }] = events.as_slice() else {
            panic!("expected one usage event, got {events:?}");
        };
        let seen: Vec<(&str, f64)> = usage
            .iter()
            .map(|window| (window.kind.as_str(), window.used_percent))
            .collect();
        assert_eq!(seen, [("session", 12.0), ("weekly", 40.0)]);
    }

    #[test]
    fn failures_get_the_code_the_panel_can_act_on() {
        let mut turn = Turn::new("th1");
        let code_of = |end: TurnEnd| match end {
            TurnEnd::Failed(failure) => (failure.code, failure.detail.unwrap()),
            completed => panic!("expected a failure, got {completed:?}"),
        };
        let unauthorized = json!({"message": "Sign in again", "codexErrorInfo": "unauthorized"});
        assert_eq!(
            code_of(ended(&mut turn, "failed", unauthorized)),
            (
                AgentFailureCode::SignedOut,
                "unauthorized: Sign in again".into()
            )
        );
        let dropped = json!({"message": "stream closed",
            "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": 502}}});
        assert_eq!(
            code_of(ended(&mut turn, "failed", dropped)),
            (
                AgentFailureCode::AgentError,
                "responseStreamDisconnected: stream closed".into()
            )
        );
        assert_eq!(
            code_of(ended(&mut turn, "interrupted", Value::Null)).0,
            AgentFailureCode::Stopped
        );

        // A retried error is not the turn's error; the last one that was not retried is.
        let retried = json!({"error": {"message": "retrying", "codexErrorInfo": "serverOverloaded"}, "willRetry": true});
        turn.notification(&note("error", retried));
        let fatal = json!({"error": {"message": "model missing", "codexErrorInfo": "modelNotFound"}, "willRetry": false});
        turn.notification(&note("error", fatal));
        assert_eq!(
            code_of(ended(&mut turn, "failed", Value::Null)),
            (
                AgentFailureCode::AgentError,
                "modelNotFound: model missing".into()
            )
        );
        assert_eq!(
            ended(&mut turn, "completed", Value::Null),
            TurnEnd::Completed {
                session_id: Some("th1".into())
            }
        );
    }

    #[test]
    fn the_account_answer_gives_a_state_and_a_plan_and_nothing_personal() {
        // The shape of the spike's `account/read` answer, with invented identity values.
        let signed_in = json!({"account": {"email": "reader@example.org", "planType": "pro", "type": "chatgpt",
            "workspaceName": "Example Lab"}, "requiresOpenaiAuth": true, "userId": "user-123"});
        let account = account_state(&signed_in);
        assert_eq!(account.state, AgentState::Ready);
        assert_eq!(account.plan.as_deref(), Some("pro"));
        let printed = format!("{account:?}");
        assert!(!printed.contains("example") && !printed.contains("user-123"));

        let api_key = json!({"account": {"type": "apiKey"}, "requiresOpenaiAuth": true});
        assert_eq!(account_state(&api_key), Account::of(AgentState::Ready));
        let signed_out = json!({"account": null, "requiresOpenaiAuth": true});
        assert_eq!(
            account_state(&signed_out),
            Account::of(AgentState::SignedOut)
        );
        let own_provider = json!({"account": null, "requiresOpenaiAuth": false});
        assert_eq!(account_state(&own_provider), Account::of(AgentState::Ready));
    }

    #[test]
    fn the_model_list_keeps_what_can_be_asked_and_marks_the_default() {
        let answer = json!({"data": [
            {"id": "gpt-6.2-sol", "model": "gpt-6.2-sol", "displayName": "GPT-6.2-Sol", "hidden": false, "isDefault": true},
            {"id": "gpt-6.2-astra", "model": "gpt-6.2-astra", "displayName": "  ", "hidden": false, "isDefault": false},
            {"id": "gpt-6.1-terra", "model": "gpt-6.1-terra", "displayName": "GPT\tTerra"},
            {"id": "internal", "model": "internal", "displayName": "Internal", "hidden": true},
            {"id": "flag", "model": "--config", "displayName": "Flag"},
            {"displayName": "No slug"}
        ], "nextCursor": null});
        let model = |id: &str, name: &str, is_default| AgentModel {
            id: id.into(),
            name: name.into(),
            is_default,
        };
        assert_eq!(
            listed_models(&answer),
            vec![
                model("gpt-6.2-sol", "GPT-6.2-Sol", true),
                model("gpt-6.2-astra", "gpt-6.2-astra", false),
                model("gpt-6.1-terra", "gpt-6.1-terra", false),
            ]
        );
        assert_eq!(listed_models(&json!({"error": "nope"})), vec![]);
    }

    #[test]
    fn rate_limit_windows_are_named_by_their_length() {
        // The spike's `account/rateLimits/read` answer had one window.
        let recorded = json!({"primary": {"resetsAt": 1_796_204_350, "usedPercent": 68, "windowDurationMins": 10_080},
            "secondary": null});
        assert_eq!(windows(&recorded), [weekly(68.0)]);
        let odd = json!({"primary": {"usedPercent": 5.5, "windowDurationMins": 60, "resetsAt": null},
            "secondary": {"usedPercent": "n/a", "windowDurationMins": 10_080}});
        assert_eq!(
            windows(&odd),
            [AgentUsageWindow {
                kind: "primary".into(),
                window_minutes: Some(60),
                used_percent: 5.5,
                resets_at: None,
            }]
        );
        assert!(windows(&Value::Null).is_empty());
    }

    #[test]
    fn a_passage_question_uses_its_own_read_only_tool_server() {
        let launch = crate::agent::testing::note_question();
        let reader = launch.reader.as_ref().unwrap();
        let (mode, params) = thread_request(&launch, &[]).unwrap();
        assert_eq!(mode, "thread/start");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(
            params["config"]["mcp_servers.papertok_reader.url"],
            reader.url
        );
        assert_eq!(reader.tool_names(), ["suggest_note_location"]);
        assert!(!params.to_string().contains(&reader.token));
    }

    #[test]
    fn a_thread_that_may_annotate_gets_the_readers_tools_approved_and_its_token_by_name() {
        let mut launch = launch();
        launch.reader = Some(annotations::open(|_| true).unwrap());
        let users = ["papertok_reader".to_owned(), "node_repl".to_owned()];
        let (_, params) = thread_request(&launch, &users).unwrap();
        let reader = launch.reader.as_ref().unwrap();
        let config = &params["config"];
        assert_eq!(config["mcp_servers.papertok_reader.url"], json!(reader.url));
        assert_eq!(
            config["mcp_servers.papertok_reader.bearer_token_env_var"],
            "PAPERTOK_READER_TOKEN"
        );
        assert_eq!(
            config["mcp_servers.papertok_reader.default_tools_approval_mode"],
            "approve"
        );
        // A server of the reader's own under that name is the one this turn sets, not switched off.
        assert!(config.get("mcp_servers.papertok_reader.enabled").is_none());
        assert_eq!(config["mcp_servers.node_repl.enabled"], false);
        assert!(!params.to_string().contains(&reader.token));

        launch.reader = None;
        let (_, params) = thread_request(&launch, &users).unwrap();
        assert!(params["config"]
            .get("mcp_servers.papertok_reader.url")
            .is_none());
        assert_eq!(
            params["config"]["mcp_servers.papertok_reader.enabled"],
            false
        );
    }

    #[test]
    fn the_thread_is_read_only_closed_to_other_servers_and_keeps_the_token_out() {
        let mut launch = launch();
        launch.instructions = "Answer from the paper.".into();
        launch.model = Some("gpt-6.2-astra".into());
        let users = ["computer-use".to_owned(), "node_repl".to_owned()];
        let (method, params) = thread_request(&launch, &users).unwrap();
        assert_eq!(method, "thread/start");
        assert_eq!(
            params,
            json!({
                "cwd": launch.directory.to_str().unwrap(),
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "developerInstructions": "Answer from the paper.",
                "model": "gpt-6.2-astra",
                "config": {
                    "mcp_servers.papertok_app.url": "https://api.papertok.app/mcp",
                    "mcp_servers.papertok_app.bearer_token_env_var": "PAPERTOK_AGENT_TOKEN",
                    "mcp_servers.papertok_app.default_tools_approval_mode": "approve",
                    "mcp_servers.computer-use.enabled": false,
                    "mcp_servers.node_repl.enabled": false,
                    "features.apps": false,
                    "features.plugins": false,
                    "features.hooks": false,
                    "web_search": "disabled",
                },
            })
        );
        let token = launch.mcp_token.clone().unwrap();
        assert!(!params.to_string().contains(&token));

        assert_eq!(turn_text(&launch), "What is the main result?");

        launch.mcp_token = None;
        launch.model = None;
        launch.resume_session_id = Some("01a2154c-a159-7f70-8712-206ca23616a5".into());
        assert_eq!(
            turn_text(&launch),
            "<papertok_context>\nAnswer from the paper.\n</papertok_context>\n\nWhat is the main result?",
            "a resumed thread ignores new developer instructions, so they go with the message"
        );
        let (method, params) = thread_request(&launch, &[SERVER.to_owned()]).unwrap();
        launch.instructions.clear();
        assert_eq!(turn_text(&launch), "What is the main result?");
        assert_eq!(method, "thread/resume");
        assert_eq!(params["threadId"], "01a2154c-a159-7f70-8712-206ca23616a5");
        assert_eq!(params["excludeTurns"], true);
        let config = params["config"].as_object().unwrap();
        assert!(!config.contains_key("mcp_servers.papertok_app.bearer_token_env_var"));
        assert!(!config.contains_key("mcp_servers.papertok_app.enabled"));
        assert!(params.get("developerInstructions").is_none() && params.get("model").is_none());
    }

    #[test]
    fn a_server_that_cannot_be_switched_off_stops_the_turn() {
        for name in ["with.dot", "with space", "quote\"d", ""] {
            assert_eq!(
                thread_request(&launch(), &[name.to_owned()]),
                Err(Failure::error("unsupported_mcp_server_name")),
                "{name:?}"
            );
        }
    }

    #[test]
    fn another_thread_in_the_same_server_neither_speaks_nor_ends_this_turn() {
        let mut turn = Turn::new("th1");
        let theirs = note(
            "item/agentMessage/delta",
            json!({"delta": "a sub-agent", "itemId": "m9", "threadId": "th2"}),
        );
        assert_eq!(turn.notification(&theirs), Step::default());
        let their_end = note(
            "turn/completed",
            json!({"threadId": "th2", "turn": {"id": "tu9", "status": "completed", "error": null}}),
        );
        assert_eq!(turn.notification(&their_end), Step::default());
        let ours = note(
            "item/agentMessage/delta",
            json!({"delta": "ours", "itemId": "m1", "threadId": "th1"}),
        );
        assert_eq!(
            turn.notification(&ours).events,
            [AgentTurnEvent::TextDelta {
                text: "ours".into()
            }]
        );
    }

    #[test]
    fn the_readers_servers_are_listed_or_the_turn_stops() {
        let listed =
            json!({"config": {"model": "m", "mcp_servers": {"node_repl": {}, "computer-use": {}}}});
        let mut names = user_servers(&listed).unwrap();
        names.sort();
        assert_eq!(names, ["computer-use", "node_repl"]);
        assert_eq!(user_servers(&json!({"config": {"model": "m"}})), Ok(vec![]));
        assert_eq!(
            user_servers(&json!({"config": {"mcp_servers": null}})),
            Ok(vec![])
        );
        for unreadable in [
            json!({}),
            json!({"config": null}),
            json!({"settings": {"mcp_servers": {}}}),
            json!({"config": {"mcp_servers": ["node_repl"]}}),
        ] {
            assert_eq!(
                user_servers(&unreadable),
                Err(Failure::error("config/read: unexpected answer")),
                "{unreadable}"
            );
        }
    }

    #[test]
    fn a_request_from_the_server_is_never_granted() {
        let ask = |method: &str| reply(&json!({"id": 7, "method": method, "params": {}}));
        assert_eq!(
            ask("item/commandExecution/requestApproval"),
            json!({"id": 7, "result": {"decision": "decline"}})
        );
        assert_eq!(
            ask("item/fileChange/requestApproval"),
            json!({"id": 7, "result": {"decision": "decline"}})
        );
        assert_eq!(
            ask("mcpServer/elicitation/request"),
            json!({"id": 7, "result": {"action": "decline", "content": null, "_meta": null}})
        );
        assert_eq!(ask("something/new")["error"]["code"], -32601);
        assert_eq!(ask("something/new")["id"], 7);
    }
}
