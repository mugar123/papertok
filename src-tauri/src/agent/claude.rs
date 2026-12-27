//! Claude Code, driven through its documented print mode: one `claude -p`
//! process per turn, answering as a stream of JSON lines.

use super::{
    adapter::{
        bounded, bounded_input, edits_the_paper, plan_name, usage_window, Account, Adapter,
        Failure, Installed, Launch, Pending, Sink, Step, TurnEnd, MCP_SERVER, PROBE_LIMIT,
        TOKEN_VARIABLE,
    },
    annotations,
    clock::{iso_from_text, iso_from_unix},
    contract::{
        AgentFailureCode, AgentModel, AgentState, AgentTurnEvent, AgentUsageWindow, UsageReport,
    },
    process::{capture, Captured, Group, Proc, Stderr},
    validate,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};
use tokio::time::timeout;

pub(crate) struct Claude;

/// The built-in tools the agent keeps: enough to read the paper in its folder.
const READ_TOOLS: &str = "Read,Glob,Grep";
/// The server name given to Claude's own tools, which belong to no MCP server.
const BUILT_IN: &str = "claude";
const USAGE_REQUEST: &str = "papertok-usage";
/// After its result, Claude still writes the session a later turn resumes.
const EXIT_GRACE: Duration = Duration::from_secs(5);

fn arguments(launch: &Launch) -> Vec<String> {
    let mut server = json!({"type": "http", "url": launch.mcp_url});
    if launch.mcp_token.is_some() {
        // Claude expands the variable itself, so the token never becomes an argument.
        server["headers"] = json!({"Authorization": format!("Bearer ${{{TOKEN_VARIABLE}}}")});
    }
    let mut servers = json!({"mcpServers": {MCP_SERVER: server}});
    let mut allowed = format!("mcp__{MCP_SERVER}__*,{READ_TOOLS}");
    if let Some(reader) = &launch.reader {
        servers["mcpServers"][annotations::SERVER] = json!({
            "type": "http",
            "url": reader.url,
            "headers": {"Authorization": format!("Bearer ${{{}}}", annotations::TOKEN_VARIABLE)},
        });
        for tool in reader.tool_names() {
            allowed.push_str(&format!(",mcp__{}__{tool}", annotations::SERVER));
        }
    }
    let servers = servers.to_string();
    // An argument that starts with `-` reads as a flag, wherever it stands.
    let prompt = if launch.prompt.starts_with('-') {
        format!(" {}", launch.prompt)
    } else {
        launch.prompt.clone()
    };
    let mut arguments = vec![
        "-p",
        &prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
    ];
    if !launch.is_translation() {
        arguments.extend(["--mcp-config", &servers]);
    }
    arguments.extend([
        "--strict-mcp-config",
        // Confines the file tools to the working directory and ignores the reader's settings files.
        "--restricted",
        "--tools",
        if launch.is_translation() {
            ""
        } else {
            READ_TOOLS
        },
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
    ]);
    if launch.is_translation() {
        arguments.push("--no-session-persistence");
    } else {
        arguments.extend(["--allowedTools", &allowed]);
    }
    arguments.extend([
        "--setting-sources",
        "",
        // By default a resumed conversation keeps the instructions of its first turn.
        // The panel sends them with every turn: the notes and the open paper change.
        "--system-prompt-snapshot",
        "off",
    ]);
    let mut arguments: Vec<String> = arguments.into_iter().map(String::from).collect();
    let mut option = |flag: &str, value: Option<&str>| {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            arguments.extend([flag.to_owned(), value.to_owned()]);
        }
    };
    option("--append-system-prompt", Some(&launch.instructions));
    option("--resume", launch.resume_session_id.as_deref());
    option("--model", launch.model.as_deref());
    arguments
}

/// `mcp__<server>__<tool>` for an MCP tool; anything else is one of Claude's own.
fn tool_name(name: &str) -> (&str, &str) {
    name.strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
        .unwrap_or((BUILT_IN, name))
}

fn text_delta(text: &str) -> AgentTurnEvent {
    AgentTurnEvent::TextDelta {
        text: text.to_owned(),
    }
}

/// One turn's stream-json lines, turned into the panel's events.
#[derive(Default)]
struct Stream {
    session_id: Option<String>,
    spoke: bool,
    /// A new block of text started after earlier text: the panel receives one
    /// text, so the blocks need a paragraph break between them.
    break_due: bool,
    /// Text arrived as deltas since the last complete assistant message.
    streamed: bool,
    started: HashSet<String>,
    completed: HashSet<String>,
    /// When the plan allows another turn, from a rejection that said so.
    rejected_until: Option<String>,
    /// The API refused the model the turn named.
    model_missing: bool,
}

/// Claude Code 2.1.329's words for a model the account cannot use: on the
/// Anthropic API, and on a cloud provider's deployment (its `model_not_found`
/// messages, read from the binary's strings, not seen in a turn).
fn names_missing_model(said: &str) -> bool {
    let message = said.to_ascii_lowercase();
    message.contains("there's an issue with the selected model")
        || message.contains("model_not_found")
        || message.contains("unknown model")
        || message.contains("invalid model")
        || (message.contains("the model ") && message.contains(" is not available on your "))
}

impl Stream {
    fn say(&mut self, text: &str, events: &mut Vec<AgentTurnEvent>) {
        if text.is_empty() {
            return;
        }
        if std::mem::take(&mut self.break_due) {
            events.push(text_delta("\n\n"));
        }
        self.spoke = true;
        events.push(text_delta(text));
    }

    fn remember_rejection(&mut self, info: &Value) {
        if info["status"] == "rejected" {
            if let Some(reset) = info["resetsAt"].as_i64().and_then(iso_from_unix) {
                self.rejected_until = Some(reset);
            }
        }
    }

    fn init(&self, event: &Value) -> Step {
        let ours = event["mcp_servers"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|server| server["name"] == MCP_SERVER);
        match ours.and_then(|server| server["status"].as_str()) {
            Some(status @ ("failed" | "needs-auth")) => Step::end(TurnEnd::Failed(Failure::new(
                AgentFailureCode::McpUnavailable,
                format!("PaperTok's MCP server is {status}"),
            ))),
            _ => Step::default(),
        }
    }

    fn partial(&mut self, event: &Value) -> Step {
        let mut events = Vec::new();
        let mut writing_call = None;
        match event["type"].as_str() {
            Some("content_block_start") if event["content_block"]["type"] == "text" => {
                self.break_due = self.spoke;
            }
            // A tool call is reported once it is whole, which a long one takes minutes to be.
            Some("content_block_start") if event["content_block"]["type"] == "tool_use" => {
                let (server, tool) =
                    tool_name(event["content_block"]["name"].as_str().unwrap_or_default());
                writing_call = Some(edits_the_paper(server, tool));
            }
            Some("content_block_delta") if event["delta"]["type"] == "input_json_delta" => {
                writing_call = Some(false);
            }
            Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                if let Some(text) = event["delta"]["text"].as_str() {
                    self.streamed |= !text.is_empty();
                    self.say(text, &mut events);
                }
            }
            _ => {}
        }
        Step {
            events,
            end: None,
            writing_call,
        }
    }

    fn assistant(&mut self, event: &Value) -> Step {
        self.remember_rejection(&event["api_error_params"]["rate_limit_info"]);
        // An API error arrives dressed as an assistant message. It is the
        // turn's failure, reported by the result that follows, not an answer.
        let is_error = !event["error"].is_null() || event["is_api_error_message"] == true;
        self.model_missing |= event["error"] == "model_not_found";
        let mut events = Vec::new();
        let blocks = event["message"]["content"].as_array();
        let mut had_text = false;
        for block in blocks.into_iter().flatten() {
            match block["type"].as_str() {
                Some("tool_use") => {
                    let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    else {
                        continue;
                    };
                    if self.started.insert(id.to_owned()) {
                        let (server, tool) = tool_name(name);
                        events.push(AgentTurnEvent::ToolStarted {
                            id: id.to_owned(),
                            server: server.to_owned(),
                            tool: tool.to_owned(),
                            input: Some(&block["input"])
                                .filter(|input| !input.is_null())
                                .map(|input| bounded_input(server, tool, input.clone())),
                        });
                    }
                }
                Some("text") => {
                    had_text = true;
                    // The deltas already carried this text. Without them the
                    // complete message is the only copy there is.
                    if !self.streamed && !is_error {
                        self.break_due = self.spoke;
                        self.say(block["text"].as_str().unwrap_or_default(), &mut events);
                    }
                }
                _ => {}
            }
        }
        if had_text {
            self.streamed = false;
        }
        Step {
            events,
            ..Step::default()
        }
    }

    fn tool_results(&mut self, event: &Value) -> Step {
        let blocks = event["message"]["content"].as_array();
        let events = blocks
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "tool_result")
            .filter_map(|block| {
                let id = block["tool_use_id"].as_str()?;
                let first = self.started.contains(id) && self.completed.insert(id.to_owned());
                first.then(|| AgentTurnEvent::ToolCompleted {
                    id: id.to_owned(),
                    ok: block["is_error"] != true,
                    result: Some(&block["content"])
                        .filter(|content| !content.is_null())
                        .map(|content| bounded(content.clone())),
                })
            })
            .collect();
        Step {
            events,
            ..Step::default()
        }
    }

    fn rate_limit(&mut self, info: &Value) -> Step {
        self.remember_rejection(info);
        let usage = stream_windows(info);
        if usage.is_empty() {
            Step::default()
        } else {
            Step::event(AgentTurnEvent::Usage { usage })
        }
    }

    fn result(&self, event: &Value) -> TurnEnd {
        let subtype = event["subtype"].as_str().unwrap_or("unknown");
        if event["is_error"] != true && subtype == "success" {
            // A later turn passes the id back as an argument: one of another shape is not kept.
            return TurnEnd::Completed {
                session_id: event["session_id"]
                    .as_str()
                    .filter(|id| validate::session_id(id).is_ok())
                    .map(str::to_owned)
                    .or_else(|| self.session_id.clone()),
            };
        }
        let status = event["api_error_status"].as_u64();
        let kind = event["api_error_type"].as_str().unwrap_or_default();
        let api_error = event["api_error"].as_str().unwrap_or_default();
        let said = event["result"].as_str().unwrap_or_default();
        let code = if status == Some(429)
            || kind == "rate_limit_error"
            || api_error == "usage_limit_reached"
        {
            AgentFailureCode::UsageLimit
        } else if status == Some(401) || kind == "authentication_error" {
            AgentFailureCode::SignedOut
        } else if self.model_missing || names_missing_model(said) {
            AgentFailureCode::ModelUnsupported
        } else {
            AgentFailureCode::AgentError
        };
        TurnEnd::Failed(Failure {
            resets_at: (code == AgentFailureCode::UsageLimit)
                .then(|| self.rejected_until.clone())
                .flatten(),
            ..Failure::new(code, format!("{subtype} {api_error}: {said}"))
        })
    }

    fn line(&mut self, event: &Value) -> Step {
        if self.session_id.is_none() {
            self.session_id = event["session_id"]
                .as_str()
                .filter(|id| validate::session_id(id).is_ok())
                .map(str::to_owned);
        }
        // Lines with a parent belong to a subagent, which this configuration cannot start.
        let own = event["parent_tool_use_id"].is_null();
        match event["type"].as_str() {
            Some("system") if event["subtype"] == "init" => self.init(event),
            Some("stream_event") if own => self.partial(&event["event"]),
            Some("assistant") if own => self.assistant(event),
            Some("user") if own => self.tool_results(event),
            Some("rate_limit_event") => self.rate_limit(&event["rate_limit_info"]),
            Some("result") => Step::end(self.result(event)),
            _ => Step::default(),
        }
    }
}

fn named_window(name: &str) -> (&str, Option<u64>) {
    match name {
        "five_hour" => ("session", Some(300)),
        "seven_day" => ("weekly", Some(10_080)),
        other => (other, None),
    }
}

/// The windows of a `rate_limit_event`, where utilization is a fraction of one.
fn stream_windows(info: &Value) -> Vec<AgentUsageWindow> {
    let mut windows: Vec<(usize, AgentUsageWindow)> = info["unifiedWindows"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, window)| {
            let (kind, minutes) = named_window(name);
            let used = window["utilization"].as_f64()? * 100.0;
            let resets_at = window["resetsAt"].as_i64().and_then(iso_from_unix);
            let rank = ["five_hour", "seven_day"]
                .iter()
                .position(|known| known == name)
                .unwrap_or(2);
            Some((rank, usage_window(kind, minutes, used, resets_at)?))
        })
        .collect();
    windows.sort_by(|a, b| (a.0, &a.1.kind).cmp(&(b.0, &b.1.kind)));
    windows.into_iter().map(|(_, window)| window).collect()
}

/// The answer to the `get_usage` control request, where utilization is a
/// percentage. Claude labels the request experimental, so any other shape is
/// unknown usage, never an error.
fn usage_report(response: &Value) -> UsageReport {
    let answer = &response["response"];
    if answer["subtype"] != "success" {
        return UsageReport::Unknown;
    }
    let limits = &answer["response"]["rate_limits"];
    let windows: Vec<AgentUsageWindow> = ["five_hour", "seven_day"]
        .into_iter()
        .filter_map(|name| {
            let window = &limits[name];
            let (kind, minutes) = named_window(name);
            let resets_at = window["resets_at"].as_str().and_then(iso_from_text);
            usage_window(kind, minutes, window["utilization"].as_f64()?, resets_at)
        })
        .collect();
    if windows.is_empty() {
        UsageReport::Unknown
    } else {
        UsageReport::Windows(windows)
    }
}

/// The three fields of `claude auth status --json` the bridge may know. The
/// answer also names the reader's address and organisation; a struct without
/// those fields cannot keep them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthStatus {
    logged_in: Option<bool>,
    subscription_type: Option<String>,
    plan_tier: Option<String>,
}

fn sign_in(captured: Option<&Captured>) -> Account {
    let status = captured.and_then(|captured| {
        let parsed = serde_json::from_str::<AuthStatus>(captured.stdout.trim()).ok()?;
        Some((captured.code, parsed))
    });
    match status {
        Some((Some(0), status)) if status.logged_in == Some(true) => Account {
            plan: plan_name(status.subscription_type.as_deref())
                .or_else(|| plan_name(status.plan_tier.as_deref())),
            ..Account::of(AgentState::Ready)
        },
        Some((_, status)) if status.logged_in == Some(false) => Account::of(AgentState::SignedOut),
        _ => Account::error("probe_failed"),
    }
}

async fn auth_status(agent: &Installed) -> Account {
    let mut command = agent.command();
    command
        .args(["auth", "status", "--json"])
        .current_dir(std::env::temp_dir());
    sign_in(capture(command, PROBE_LIMIT).await.as_ref())
}

/// Asks a print-mode process for the plan's usage over its input stream. No
/// message is sent, so no model turn is spent.
async fn usage(agent: &Installed) -> UsageReport {
    let mut command = agent.command();
    command
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--strict-mcp-config",
            "--tools",
            "",
            "--permission-mode",
            "dontAsk",
            "--permission-prompts",
            "none",
            "--setting-sources",
            "",
            "--no-session-persistence",
        ])
        .current_dir(std::env::temp_dir());
    let group = Group::default();
    let Ok(mut process) = Proc::spawn(command, true, &group, Stderr::Discard) else {
        return UsageReport::Unknown;
    };
    let request = json!({
        "type": "control_request",
        "request_id": USAGE_REQUEST,
        "request": {"subtype": "get_usage", "skip_behaviors": true},
    });
    let answer = timeout(PROBE_LIMIT, async {
        process.write_line(&request.to_string()).await.ok()?;
        loop {
            let line = process.next_line().await?;
            let event = serde_json::from_str::<Value>(&line).unwrap_or_default();
            if event["type"] == "control_response"
                && event["response"]["request_id"] == USAGE_REQUEST
            {
                return Some(event);
            }
        }
    })
    .await;
    match answer {
        Ok(Some(response)) => usage_report(&response),
        _ => UsageReport::Unknown,
    }
}

/// The models of Claude Code's own model picker, in its order: the four it
/// offers first, then the earlier ones (its bundled `model_selector_config`,
/// Claude Code 2.1.329). Claude Code has no command that lists them, and the
/// account's default depends on its plan, so none is marked default.
const MODELS: [(&str, &str); 14] = [
    ("claude-opus-5-5", "Opus 5.5"),
    ("claude-sonnet-5-5", "Sonnet 5.5"),
    ("claude-fable-5-2", "Fable 5.2"),
    ("claude-haiku-5-5", "Haiku 5.5"),
    ("claude-fable-5-1", "Fable 5.1"),
    ("claude-haiku-4-5-20251001", "Haiku 4.5"),
    ("claude-sonnet-5", "Sonnet 5"),
    ("claude-opus-5", "Opus 5"),
    ("claude-fable-5", "Fable 5"),
    ("claude-opus-4-8", "Opus 4.8"),
    ("claude-opus-4-7", "Opus 4.7"),
    ("claude-opus-4-6", "Opus 4.6"),
    ("claude-sonnet-4-6", "Sonnet 4.6"),
    ("claude-opus-4-1-20250805", "Opus 4.1"),
];

fn models() -> Vec<AgentModel> {
    MODELS
        .iter()
        .map(|(id, name)| AgentModel {
            id: (*id).into(),
            name: (*name).into(),
            is_default: false,
        })
        .collect()
}

async fn probe(agent: &Installed) -> Account {
    let (mut account, usage) = tokio::join!(auth_status(agent), usage(agent));
    if account.state == AgentState::Ready {
        account.usage = usage;
        account.models = models();
    }
    account
}

async fn drive(agent: &Installed, launch: &Launch, sink: &Sink) -> Result<TurnEnd, Failure> {
    // A signed-out `claude -p` fails with a message, not a code the bridge
    // could rely on, so the sign-in is asked first. It costs a fifth of a second.
    if auth_status(agent).await.state == AgentState::SignedOut {
        return Err(Failure::new(AgentFailureCode::SignedOut, "not signed in"));
    }
    let mut command = agent.command();
    command
        .args(arguments(launch))
        .current_dir(&launch.directory);
    if let Some(token) = &launch.mcp_token {
        command.env(TOKEN_VARIABLE, token);
    }
    if let Some(reader) = &launch.reader {
        command.env(annotations::TOKEN_VARIABLE, &reader.token);
    }
    let (notify, mut missing_model) = tokio::sync::oneshot::channel();
    let stderr = Stderr::Watch(
        "claude",
        launch.secrets.clone(),
        names_missing_model,
        notify,
    );
    let mut process = Proc::spawn(command, false, &launch.group, stderr)
        .map_err(|_| Failure::error("the agent could not be started"))?;
    sink.send(AgentTurnEvent::Started);

    let mut stream = Stream::default();
    while let Some(line) = process.next_line().await {
        // Anything that is not a JSON object is noise between the lines of the stream.
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            stream.model_missing |= names_missing_model(&line);
            continue;
        };
        let step = stream.line(&event);
        if let Some(editing) = step.writing_call {
            sink.working(editing);
        }
        for event in step.events {
            sink.send(event);
        }
        if let Some(end) = step.end {
            if event["type"] == "result" {
                process.exit_code(EXIT_GRACE).await;
                if matches!(&end, TurnEnd::Failed(f) if f.code == AgentFailureCode::AgentError)
                    && matches!(
                        tokio::time::timeout(EXIT_GRACE, &mut missing_model).await,
                        Ok(Ok(()))
                    )
                {
                    return Err(Failure::new(
                        AgentFailureCode::ModelUnsupported,
                        "model unavailable",
                    ));
                }
            }
            return Ok(end);
        }
    }
    let code = process.exit_code(EXIT_GRACE).await;
    if stream.model_missing
        || matches!(
            tokio::time::timeout(EXIT_GRACE, missing_model).await,
            Ok(Ok(()))
        )
    {
        return Err(Failure::new(
            AgentFailureCode::ModelUnsupported,
            "model unavailable",
        ));
    }
    Err(Failure::error(format!(
        "the agent exited without a result (code {code:?})"
    )))
}

impl Adapter for Claude {
    fn binary_name(&self) -> &'static str {
        "claude"
    }

    fn sign_in_command(&self) -> Option<&'static str> {
        Some("claude login")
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
    fn translation_job_has_no_tools_or_saved_session() {
        let mut launch = launch();
        launch.mcp_url.clear();
        launch.mcp_token = None;
        launch.model = Some("chosen".into());
        launch.instructions = "Translate".into();
        let args = arguments(&launch);
        for pair in [
            ["--tools", ""],
            ["--permission-mode", "dontAsk"],
            ["--setting-sources", ""],
            ["--model", "chosen"],
            ["--append-system-prompt", "Translate"],
        ] {
            assert!(args.windows(2).any(|args| args == pair), "{pair:?}");
        }
        for flag in [
            "--strict-mcp-config",
            "--restricted",
            "--no-session-persistence",
        ] {
            assert!(args.iter().any(|arg| arg == flag));
        }
        assert!(!args
            .iter()
            .any(|arg| matches!(arg.as_str(), "--mcp-config" | "--allowedTools" | "--resume")));
    }

    /// What Claude Code 2.1.329 wrote during the feasibility spike's turn of
    /// 2026-11-26, which the account's weekly limit rejected. Captured lines;
    /// the init line keeps only the fields named here (the rest listed the
    /// reader's own skills and plugins) and the reader's time zone was replaced.
    const REJECTED_TURN: &str = include_str!("fixtures/claude-limit-turn.jsonl");
    /// The spike's captured answer to the `get_usage` control request, without
    /// the windows that were `null`.
    const USAGE_ANSWER: &str = include_str!("fixtures/claude-usage.json");

    fn run(stream: &mut Stream, lines: &[Value]) -> (Vec<AgentTurnEvent>, Option<TurnEnd>) {
        let mut events = Vec::new();
        let mut end = None;
        for line in lines {
            assert!(end.is_none(), "nothing follows the result");
            let step = stream.line(line);
            events.extend(step.events);
            end = step.end;
        }
        (events, end)
    }

    #[test]
    fn the_recorded_rejection_is_a_usage_limit_with_its_reset() {
        let lines: Vec<Value> = REJECTED_TURN
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let (events, end) = run(&mut Stream::default(), &lines);
        assert_eq!(
            events,
            [AgentTurnEvent::Usage {
                usage: vec![
                    AgentUsageWindow {
                        kind: "session".into(),
                        window_minutes: Some(300),
                        used_percent: 0.0,
                        resets_at: Some("2026-11-26T05:30:00Z".into()),
                    },
                    AgentUsageWindow {
                        kind: "weekly".into(),
                        window_minutes: Some(10_080),
                        used_percent: 100.0,
                        resets_at: Some("2026-11-27T19:00:00Z".into()),
                    },
                ]
            }],
            "the limit message is the failure, not an answer to show"
        );
        assert_eq!(
            end,
            Some(TurnEnd::Failed(Failure {
                code: AgentFailureCode::UsageLimit,
                resets_at: Some("2026-11-27T19:00:00Z".into()),
                detail: Some(
                    "success usage_limit_reached: You've hit your weekly limit \u{b7} resets Nov 27 at 7pm (UTC)"
                        .into()
                ),
            }))
        );
    }

    #[test]
    fn the_recorded_usage_answer_gives_both_windows() {
        let answer: Value = serde_json::from_str(USAGE_ANSWER).unwrap();
        assert_eq!(
            usage_report(&answer),
            UsageReport::Windows(vec![
                AgentUsageWindow {
                    kind: "session".into(),
                    window_minutes: Some(300),
                    used_percent: 0.0,
                    resets_at: None,
                },
                AgentUsageWindow {
                    kind: "weekly".into(),
                    window_minutes: Some(10_080),
                    used_percent: 100.0,
                    resets_at: Some("2026-11-27T19:00:00Z".into()),
                },
            ])
        );
    }

    // Everything below this line is CONSTRUCTED, not captured: the spike never
    // saw a turn the model answered. The shapes follow Anthropic's streaming
    // events and the print mode's documented messages, and have to be checked
    // against a real turn.

    fn partial(event: Value) -> Value {
        json!({"type": "stream_event", "event": event, "parent_tool_use_id": null, "session_id": "s1"})
    }

    fn text_block_start() -> Value {
        partial(
            json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        )
    }

    fn text(text: &str) -> Value {
        partial(
            json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
        )
    }

    fn assistant(content: Value) -> Value {
        json!({"type": "assistant", "message": {"role": "assistant", "content": content},
            "parent_tool_use_id": null, "session_id": "s1"})
    }

    fn tool_result(id: &str, content: Value, is_error: bool) -> Value {
        json!({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error}
        ]}, "parent_tool_use_id": null, "session_id": "s1"})
    }

    fn result(fields: Value) -> Value {
        let mut event = json!({"type": "result", "subtype": "success", "is_error": false,
            "result": "Done.", "session_id": "s1", "num_turns": 2});
        event
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        event
    }

    fn init(status: &str) -> Value {
        json!({"type": "system", "subtype": "init", "session_id": "s1",
            "mcp_servers": [{"name": "papertok", "status": status}],
            "tools": ["Read", "Glob", "Grep", "mcp__papertok__search_papers"]})
    }

    #[test]
    fn constructed_a_turn_with_a_tool_call_streams_in_order() {
        let search = json!({"type": "tool_use", "id": "toolu_1", "name": "mcp__papertok__search_papers",
            "input": {"query": "graphene"}});
        let read = json!({"type": "tool_use", "id": "toolu_2", "name": "Read",
            "input": {"file_path": "papers/a.md"}});
        let lines = [
            init("connected"),
            json!({"type": "system", "subtype": "status", "status": "requesting", "session_id": "s1"}),
            partial(json!({"type": "message_start", "message": {"role": "assistant"}})),
            text_block_start(),
            text("Let me "),
            text("look."),
            partial(json!({"type": "content_block_stop", "index": 0})),
            assistant(json!([{"type": "text", "text": "Let me look."}])),
            partial(json!({"type": "content_block_start", "index": 1,
                "content_block": {"type": "tool_use", "id": "toolu_1", "name": "mcp__papertok__search_papers", "input": {}}})),
            partial(json!({"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": "{\"query\":"}})),
            assistant(json!([search.clone()])),
            assistant(json!([read])),
            tool_result(
                "toolu_1",
                json!([{"type": "text", "text": "3 papers"}]),
                false,
            ),
            tool_result("toolu_2", json!("File does not exist."), true),
            tool_result("toolu_1", json!("a repeat"), false),
            tool_result("toolu_9", json!("never started"), false),
            text_block_start(),
            text("Three papers match."),
            assistant(json!([{"type": "text", "text": "Three papers match."}])),
            assistant(json!([search])),
            result(json!({})),
        ];
        let (events, end) = run(&mut Stream::default(), &lines);
        assert_eq!(
            events,
            [
                text_delta("Let me "),
                text_delta("look."),
                AgentTurnEvent::ToolStarted {
                    id: "toolu_1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: Some(json!({"query": "graphene"})),
                },
                AgentTurnEvent::ToolStarted {
                    id: "toolu_2".into(),
                    server: "claude".into(),
                    tool: "Read".into(),
                    input: Some(json!({"file_path": "papers/a.md"})),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "toolu_1".into(),
                    ok: true,
                    result: Some(json!([{"text": "3 papers", "type": "text"}])),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "toolu_2".into(),
                    ok: false,
                    result: Some(json!("File does not exist.")),
                },
                text_delta("\n\n"),
                text_delta("Three papers match."),
            ]
        );
        assert_eq!(
            end,
            Some(TurnEnd::Completed {
                session_id: Some("s1".into())
            })
        );
    }

    #[test]
    fn a_reader_offer_relays_its_complete_markdown_input() {
        let input = json!({"kind":"rewrite", "title":"Clearer", "expectedRootFile":"main.tex", "markdown":"é\\\n".repeat(100_000)});
        let message = assistant(
            json!([{"type":"tool_use", "id":"offer-1", "name":"mcp__papertok_reader__offer_reader_version", "input":input}]),
        );
        let events = Stream::default().line(&message).events;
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
    fn constructed_text_without_deltas_is_still_shown_once() {
        let lines = [
            assistant(json!([{"type": "text", "text": "First."}])),
            assistant(json!([{"type": "text", "text": "Second."}])),
        ];
        let (events, _) = run(&mut Stream::default(), &lines);
        assert_eq!(
            events,
            [
                text_delta("First."),
                text_delta("\n\n"),
                text_delta("Second.")
            ]
        );
    }

    #[test]
    fn constructed_unknown_lines_are_ignored() {
        let mut stream = Stream::default();
        for line in [
            json!({"type": "system", "subtype": "compact_boundary"}),
            json!({"type": "prompt_suggestion", "suggestion": "Ask more"}),
            json!({"type": "control_response", "response": {}}),
            json!({"type": "stream_event", "event": {"type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "hm"}}}),
            json!({"type": "stream_event", "parent_tool_use_id": "toolu_1", "event": {"type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "a subagent"}}}),
            json!({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed"}}),
            json!({"type": 7}),
            json!(["not", "an", "object"]),
            json!(null),
        ] {
            assert_eq!(stream.line(&line), Step::default(), "{line}");
        }
    }

    #[test]
    fn constructed_writing_a_tool_call_is_work_before_the_call_is_shown() {
        let mut stream = Stream::default();
        let start = |name: &str| {
            partial(json!({"type": "content_block_start", "index": 1,
                "content_block": {"type": "tool_use", "id": "toolu_1", "name": name, "input": {}}}))
        };
        let input = partial(json!({"type": "content_block_delta", "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": "{\"path\": \"ma"}}));
        for (line, writing) in [
            (
                start("mcp__papertok_reader__prepare_reader_edit"),
                Some(true),
            ),
            (
                start("mcp__papertok_reader__editor_replace_text"),
                Some(true),
            ),
            (
                start("mcp__papertok_reader__offer_reader_version"),
                Some(false),
            ),
            (start("mcp__papertok_reader__editor_read_file"), Some(false)),
            (start("mcp__papertok__search_papers"), Some(false)),
            (start("Read"), Some(false)),
            (input.clone(), Some(false)),
            (text_block_start(), None),
        ] {
            let step = stream.line(&line);
            assert_eq!(step.writing_call, writing, "{line}");
            assert!(
                step.events.is_empty(),
                "nothing is shown until the call is whole: {line}"
            );
        }
        // A subagent's call is not this turn's work.
        let mut subagent = input;
        subagent["parent_tool_use_id"] = json!("toolu_0");
        assert_eq!(stream.line(&subagent), Step::default());
    }

    #[test]
    fn constructed_a_large_tool_answer_is_replaced() {
        let mut stream = Stream::default();
        let call =
            json!({"type": "tool_use", "id": "t", "name": "mcp__papertok__get_paper", "input": {}});
        stream.line(&assistant(json!([call])));
        let step = stream.line(&tool_result("t", json!("x".repeat(70_000)), false));
        assert_eq!(
            step.events,
            [AgentTurnEvent::ToolCompleted {
                id: "t".into(),
                ok: true,
                result: Some(json!({"truncated": true})),
            }]
        );
    }

    #[test]
    fn constructed_failures_get_the_code_the_panel_can_act_on() {
        let code_of = |stream: &mut Stream, fields: Value| match stream.line(&result(fields)).end {
            Some(TurnEnd::Failed(failure)) => (failure.code, failure.resets_at),
            other => panic!("expected a failure, got {other:?}"),
        };
        let mut stream = Stream::default();
        let signed_out = json!({"is_error": true, "api_error_status": 401, "api_error_type": "authentication_error"});
        assert_eq!(
            code_of(&mut stream, signed_out),
            (AgentFailureCode::SignedOut, None)
        );
        let max_turns = json!({"subtype": "error_max_turns", "is_error": false});
        assert_eq!(
            code_of(&mut stream, max_turns),
            (AgentFailureCode::AgentError, None)
        );
        let overloaded = json!({"is_error": true, "api_error_status": 529, "api_error_type": "overloaded_error"});
        assert_eq!(
            code_of(&mut stream, overloaded),
            (AgentFailureCode::AgentError, None)
        );
        let limited = json!({"is_error": true, "api_error_status": 429, "api_error_type": "rate_limit_error"});
        assert_eq!(
            code_of(&mut stream, limited.clone()),
            (AgentFailureCode::UsageLimit, None),
            "a limit that did not say when it resets has an unknown reset"
        );
        stream.line(&json!({"type": "rate_limit_event", "rate_limit_info":
            {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_795_671_000}}));
        assert_eq!(
            code_of(&mut stream, limited),
            (
                AgentFailureCode::UsageLimit,
                Some("2026-11-26T05:30:00Z".into())
            )
        );
    }

    /// CONSTRUCTED from the strings of Claude Code 2.1.329, not from a turn:
    /// the `error` value and the message its 404 handler writes.
    #[test]
    fn constructed_a_model_the_account_cannot_use_is_its_own_failure() {
        let said = "There's an issue with the selected model (claude-opus-4-1-20250805). It may not exist or you may not have access to it. Run /model to pick a different model.";
        let refusal = json!({"type": "assistant", "error": "model_not_found", "is_api_error_message": true,
            "api_error_status": 404, "parent_tool_use_id": null, "session_id": "s1",
            "message": {"role": "assistant", "model": "<synthetic>", "content": [{"type": "text", "text": said}]}});
        let ended = json!({"is_error": true, "api_error_status": 404, "result": said});
        let (events, end) = run(&mut Stream::default(), &[refusal, result(ended.clone())]);
        assert_eq!(events, [], "the refusal is the failure, not an answer");
        let Some(TurnEnd::Failed(failure)) = end else {
            panic!("expected a failure, got {end:?}");
        };
        assert_eq!(failure.code, AgentFailureCode::ModelUnsupported);

        let code_of = |fields: Value| match Stream::default().line(&result(fields)).end {
            Some(TurnEnd::Failed(failure)) => failure.code,
            other => panic!("expected a failure, got {other:?}"),
        };
        assert_eq!(
            code_of(ended),
            AgentFailureCode::ModelUnsupported,
            "the result's words alone are enough"
        );
        let cloud = json!({"is_error": true, "result": "The model claude-opus-4-1 is not available on your bedrock deployment. Try switching to Opus 5.5, or ask your admin to enable this model."});
        assert_eq!(code_of(cloud), AgentFailureCode::ModelUnsupported);
        let other = json!({"is_error": true, "api_error_status": 404, "result": "Not found."});
        assert_eq!(code_of(other), AgentFailureCode::AgentError);
    }

    #[test]
    fn constructed_a_session_id_a_later_turn_could_not_send_back_is_not_kept() {
        for unusable in ["--resume", "a b", "../s1", ""] {
            let end = Stream::default()
                .line(&result(json!({"session_id": unusable})))
                .end;
            assert_eq!(
                end,
                Some(TurnEnd::Completed { session_id: None }),
                "{unusable}"
            );
        }
        let mut stream = Stream::default();
        stream.line(&init("connected"));
        let end = stream.line(&result(json!({"session_id": "--invalid"}))).end;
        assert_eq!(
            end,
            Some(TurnEnd::Completed {
                session_id: Some("s1".into())
            }),
            "the valid init id is kept when the result supplies no usable id"
        );
    }

    #[test]
    fn constructed_a_papertok_server_that_did_not_connect_ends_the_turn() {
        for status in ["failed", "needs-auth"] {
            let end = Stream::default().line(&init(status)).end;
            let Some(TurnEnd::Failed(failure)) = end else {
                panic!("{status} must end the turn");
            };
            assert_eq!(failure.code, AgentFailureCode::McpUnavailable);
        }
        for status in ["connected", "pending"] {
            assert_eq!(Stream::default().line(&init(status)), Step::default());
        }
    }

    #[test]
    fn constructed_usage_shapes_that_are_not_understood_stay_unknown() {
        for answer in [
            json!({"type": "control_response", "response": {"subtype": "error", "error": "unsupported"}}),
            json!({"type": "control_response", "response": {"subtype": "success", "response": {"rate_limits": null}}}),
            json!({"type": "control_response", "response": {"subtype": "success",
                "response": {"rate_limits": {"five_hour": {"utilization": "high"}}}}}),
            json!({}),
        ] {
            assert_eq!(usage_report(&answer), UsageReport::Unknown, "{answer}");
        }
    }

    #[test]
    fn the_sign_in_answer_gives_a_state_and_a_plan_and_nothing_personal() {
        // The field names of the real `claude auth status --json`, with invented identity values.
        let signed_in = Captured {
            code: Some(0),
            stdout: r#"{"loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty",
                "email": "reader@example.org", "orgId": "org-123", "orgName": "Example Lab",
                "subscriptionType": "team", "planTier": "other"}"#
                .into(),
        };
        let account = sign_in(Some(&signed_in));
        assert_eq!(account.state, AgentState::Ready);
        assert_eq!(account.plan.as_deref(), Some("team"));
        let printed = format!("{account:?}");
        assert!(!printed.contains("example") && !printed.contains("org-123"));

        let tier_only = Captured {
            code: Some(0),
            stdout: r#"{"loggedIn": true, "subscriptionType": null, "planTier": "max"}"#.into(),
        };
        assert_eq!(sign_in(Some(&tier_only)).plan.as_deref(), Some("max"));
        let signed_out = Captured {
            code: Some(1),
            stdout: r#"{"loggedIn": false, "authMethod": "none"}"#.into(),
        };
        assert_eq!(
            sign_in(Some(&signed_out)),
            Account::of(AgentState::SignedOut)
        );
        for unreadable in [
            Captured {
                code: Some(0),
                stdout: "Logged in as someone".into(),
            },
            Captured {
                code: Some(1),
                stdout: String::new(),
            },
            Captured {
                code: Some(2),
                stdout: r#"{"loggedIn": true}"#.into(),
            },
            Captured {
                code: Some(0),
                stdout: "{}".into(),
            },
        ] {
            assert_eq!(sign_in(Some(&unreadable)), Account::error("probe_failed"));
        }
        assert_eq!(sign_in(None), Account::error("probe_failed"));
    }

    #[test]
    fn the_arguments_close_the_agent_to_its_folder_and_keep_the_token_out() {
        let mut launch = launch();
        launch.instructions = "Answer from the paper.".into();
        launch.model = Some("claude-fable-5-2".into());
        launch.resume_session_id = Some("8de6945f-70a6-4f62-acaf-6be11089ed38".into());
        let arguments = arguments(&launch);
        let servers = r#"{"mcpServers":{"papertok":{"headers":{"Authorization":"Bearer ${PAPERTOK_AGENT_TOKEN}"},"type":"http","url":"https://api.papertok.app/mcp"}}}"#;
        assert_eq!(
            arguments,
            [
                "-p",
                "What is the main result?",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--mcp-config",
                servers,
                "--strict-mcp-config",
                "--restricted",
                "--tools",
                "Read,Glob,Grep",
                "--permission-mode",
                "dontAsk",
                "--permission-prompts",
                "none",
                "--allowedTools",
                "mcp__papertok__*,Read,Glob,Grep",
                "--setting-sources",
                "",
                "--system-prompt-snapshot",
                "off",
                "--append-system-prompt",
                "Answer from the paper.",
                "--resume",
                "8de6945f-70a6-4f62-acaf-6be11089ed38",
                "--model",
                "claude-fable-5-2",
            ]
        );
        let token = launch.mcp_token.clone().unwrap();
        assert!(arguments.iter().all(|argument| !argument.contains(&token)));

        launch.mcp_token = None;
        launch.instructions.clear();
        launch.model = None;
        launch.resume_session_id = None;
        launch.prompt = "--help me read this".into();
        let arguments = arguments_without_headers(&launch);
        assert_eq!(arguments[1], " --help me read this");
        assert_eq!(arguments.last().map(String::as_str), Some("off"));
    }

    #[test]
    fn a_passage_question_allows_only_the_readers_location_suggestion() {
        let launch = crate::agent::testing::note_question();
        let args = arguments(&launch);
        let allowed = args.iter().position(|arg| arg == "--allowedTools").unwrap();
        assert_eq!(
            args[allowed + 1],
            "mcp__papertok__*,Read,Glob,Grep,mcp__papertok_reader__suggest_note_location"
        );
        assert!(!args.join(" ").contains("experiment.tex"));
        assert!(!args.join(" ").contains(&launch.reader.unwrap().token));
    }

    #[test]
    fn a_turn_that_may_annotate_gets_the_readers_tools_with_their_token_out_of_the_arguments() {
        let mut launch = launch();
        launch.reader = Some(annotations::open(|_| true).unwrap());
        let reader = launch.reader.as_ref().unwrap();
        let arguments = arguments(&launch);
        let servers: Value = serde_json::from_str(&arguments[7]).unwrap();
        assert_eq!(
            servers["mcpServers"]["papertok_reader"],
            json!({"type": "http", "url": reader.url, "headers": {"Authorization": "Bearer ${PAPERTOK_READER_TOKEN}"}})
        );
        assert_eq!(
            servers["mcpServers"]["papertok"]["url"],
            "https://api.papertok.app/mcp"
        );
        let allowed = &arguments[arguments
            .iter()
            .position(|argument| argument == "--allowedTools")
            .unwrap()
            + 1];
        assert_eq!(
            allowed,
            "mcp__papertok__*,Read,Glob,Grep,mcp__papertok_reader__highlight_passage,mcp__papertok_reader__add_note"
        );
        assert!(arguments
            .iter()
            .all(|argument| !argument.contains(&reader.token)));
    }

    fn arguments_without_headers(launch: &Launch) -> Vec<String> {
        let arguments = arguments(launch);
        let servers: Value = serde_json::from_str(&arguments[7]).unwrap();
        assert_eq!(
            servers,
            json!({"mcpServers": {"papertok": {"type": "http", "url": "https://api.papertok.app/mcp"}}})
        );
        arguments
    }

    #[test]
    fn editor_tools_do_not_enable_filesystem_writes_or_reader_highlights() {
        let mut launch = launch();
        let editor = crate::agent::editor_tools::Access::new(|_| Ok(json!({})));
        launch.reader =
            Some(annotations::open_for_paper(|_| true, false, Some(editor), None).unwrap());
        let arguments = arguments(&launch);
        let allowed = &arguments[arguments
            .iter()
            .position(|argument| argument == "--allowedTools")
            .unwrap()
            + 1];
        assert_eq!(allowed, "mcp__papertok__*,Read,Glob,Grep,mcp__papertok_reader__editor_open,mcp__papertok_reader__editor_read_file,mcp__papertok_reader__editor_write_file,mcp__papertok_reader__editor_replace_text,mcp__papertok_reader__editor_build,mcp__papertok_reader__editor_show_in_reader,mcp__papertok_reader__prepare_reader_edit,mcp__papertok_reader__offer_reader_version");
        let files = &arguments[arguments
            .iter()
            .position(|argument| argument == "--tools")
            .unwrap()
            + 1];
        assert_eq!(files, "Read,Glob,Grep");
        assert!(arguments.iter().any(|argument| argument == "--restricted"));
    }

    #[test]
    fn tool_names_split_into_server_and_tool() {
        assert_eq!(
            tool_name("mcp__papertok__search_papers"),
            ("papertok", "search_papers")
        );
        assert_eq!(tool_name("mcp__other__a__b"), ("other", "a__b"));
        assert_eq!(tool_name("Read"), ("claude", "Read"));
        assert_eq!(tool_name("mcp__broken"), ("claude", "mcp__broken"));
    }
}
