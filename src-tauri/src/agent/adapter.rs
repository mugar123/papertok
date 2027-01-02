//! What the bridge asks of an agent's CLI. One implementation per agent; the
//! snapshot and the turn runner know nothing else about them.

use super::{
    annotations::ReaderAccess,
    antigravity::Antigravity,
    claude::Claude,
    codex::Codex,
    contract::{
        AgentFailureCode, AgentId, AgentModel, AgentState, AgentTurnEvent, AgentUsageWindow,
        UsageReport,
    },
    editor_tools,
    path::Environment,
    process::{Group, Secrets},
};
use serde_json::{json, Value};
use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, PoisonError,
    },
    time::Duration,
};
use tokio::{
    process::Command,
    sync::{watch, Notify},
    time::Instant,
};

/// The agent token reaches a child only through this variable: an argument
/// can be read by any process of the same user while the agent runs.
pub(crate) const TOKEN_VARIABLE: &str = "PAPERTOK_AGENT_TOKEN";
/// The name PaperTok's MCP server has in every tool event, whatever an agent calls it.
pub(crate) const MCP_SERVER: &str = "papertok";
pub(crate) const PROBE_LIMIT: Duration = Duration::from_secs(10);

const RESULT_BYTES: usize = 64 * 1024;
const DETAIL_CHARS: usize = 300;

pub(crate) type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What an installed agent says about its sign-in.
#[derive(Debug, PartialEq)]
pub(crate) struct Account {
    pub(crate) state: AgentState,
    pub(crate) plan: Option<String>,
    pub(crate) usage: UsageReport,
    pub(crate) error_code: Option<&'static str>,
    pub(crate) models: Vec<AgentModel>,
}

impl Account {
    pub(crate) fn of(state: AgentState) -> Self {
        Self {
            state,
            plan: None,
            usage: UsageReport::Unknown,
            error_code: None,
            models: Vec::new(),
        }
    }

    pub(crate) fn error(code: &'static str) -> Self {
        Self {
            error_code: Some(code),
            ..Self::of(AgentState::Error)
        }
    }
}

/// An agent's binary and the environment every process of it gets.
pub(crate) struct Installed {
    pub(crate) binary: PathBuf,
    pub(crate) environment: Arc<Environment>,
}

impl Installed {
    pub(crate) fn command(&self) -> Command {
        self.environment.command(&self.binary)
    }
}

/// The reader's request to stop a turn. An agent that can end its own turn
/// hears it before its group is killed; one that cannot is simply killed.
#[derive(Clone)]
pub(crate) struct Stop(watch::Receiver<bool>);

impl Stop {
    pub(crate) fn channel() -> (watch::Sender<bool>, Self) {
        let (sender, receiver) = watch::channel(false);
        (sender, Self(receiver))
    }

    pub(crate) fn is_requested(&self) -> bool {
        *self.0.borrow()
    }

    /// Resolves once a stop is asked for, and never when nobody can ask any more.
    pub(crate) async fn requested(&self) {
        let mut receiver = self.0.clone();
        if receiver.wait_for(|stopped| *stopped).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// One turn, as asked by the webview and already validated.
pub(crate) struct Launch {
    /// The project's folder: the agent's working directory.
    pub(crate) directory: PathBuf,
    pub(crate) prompt: String,
    pub(crate) instructions: String,
    pub(crate) model: Option<String>,
    pub(crate) resume_session_id: Option<String>,
    pub(crate) mcp_url: String,
    pub(crate) mcp_token: Option<String>,
    /// The reader's tools on this Mac, when the turn may annotate the open paper.
    /// Ending the turn drops it, which revokes its token.
    pub(crate) reader: Option<ReaderAccess>,
    pub(crate) group: Group,
    pub(crate) stop: Stop,
    pub(crate) secrets: Arc<Secrets>,
}

impl Launch {
    /// Validated chat turns always have a server URL, even when signed out.
    pub(crate) fn is_worker(&self) -> bool {
        self.mcp_url.is_empty()
    }
}

#[derive(Debug, PartialEq)]
pub(crate) struct Failure {
    pub(crate) code: AgentFailureCode,
    pub(crate) resets_at: Option<String>,
    pub(crate) detail: Option<String>,
}

impl Failure {
    pub(crate) fn new(code: AgentFailureCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            resets_at: None,
            detail: Some(detail.into()),
        }
    }

    pub(crate) fn error(detail: impl Into<String>) -> Self {
        Self::new(AgentFailureCode::AgentError, detail)
    }
}

/// How a turn ended. Kept apart from the events an adapter streams so that
/// only the runner can send the one terminal event.
#[derive(Debug, PartialEq)]
pub(crate) enum TurnEnd {
    Completed { session_id: Option<String> },
    Failed(Failure),
}

impl TurnEnd {
    pub(crate) fn into_event(self, secrets: &Secrets) -> AgentTurnEvent {
        match self {
            Self::Completed { session_id } => AgentTurnEvent::Completed { session_id },
            Self::Failed(failure) => AgentTurnEvent::Failed {
                code: failure.code,
                resets_at: failure.resets_at,
                detail: failure
                    .detail
                    .map(|detail| secrets.scrub(&detail, DETAIL_CHARS)),
            },
        }
    }
}

/// What one line of an agent's output amounts to.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Step {
    pub(crate) events: Vec<AgentTurnEvent>,
    pub(crate) end: Option<TurnEnd>,
    /// The agent is writing a tool call, which no event shows until the call is whole:
    /// `Some(true)` once it is known to be a call that edits the paper (`edits_the_paper`).
    pub(crate) writing_call: Option<bool>,
}

impl Step {
    pub(crate) fn event(event: AgentTurnEvent) -> Self {
        Self {
            events: vec![event],
            ..Self::default()
        }
    }

    pub(crate) fn end(end: TurnEnd) -> Self {
        Self {
            end: Some(end),
            ..Self::default()
        }
    }
}

/// The reader's tools that work on a version of the paper: a turn that
/// starts one has up to `EDITING_TURN_LIMIT` (turn.rs) while it keeps working.
pub(crate) fn edits_the_paper(server: &str, tool: &str) -> bool {
    server == super::annotations::SERVER
        && matches!(
            tool,
            "editor_write_file"
                | "editor_replace_text"
                | "editor_replace_lines"
                | "editor_read_pdf_page"
                | "editor_crop_pdf_figure"
                | "editor_build"
                | "transform_paper"
                | "transform_status"
        )
}

/// Recognized work from the normalized stream, excluding usage reports and heartbeat noise.
#[derive(Clone, Copy)]
pub(crate) struct TurnProgress {
    pub(crate) at: Instant,
    pub(crate) editing: bool,
}

/// Where an adapter sends what the agent says while the turn is running.
pub(crate) struct Sink {
    deliver: Box<dyn Fn(AgentTurnEvent) -> bool + Send + Sync>,
    closed: Arc<Notify>,
    progress: watch::Sender<TurnProgress>,
}

impl Sink {
    /// `deliver` answers whether the receiver is still there.
    pub(crate) fn new(deliver: impl Fn(AgentTurnEvent) -> bool + Send + Sync + 'static) -> Self {
        Self {
            deliver: Box::new(deliver),
            closed: Arc::new(Notify::new()),
            progress: watch::channel(TurnProgress {
                at: Instant::now(),
                editing: false,
            })
            .0,
        }
    }

    /// As `new`, with the text the agent streams gathered before it is delivered (`batched_text`).
    pub(crate) fn batched(
        deliver: impl Fn(AgentTurnEvent) -> bool + Send + Sync + 'static,
    ) -> Self {
        let closed = Arc::new(Notify::new());
        let gone = Arc::clone(&closed);
        Self {
            deliver: Box::new(batched_text(deliver, move || gone.notify_one())),
            closed,
            progress: watch::channel(TurnProgress {
                at: Instant::now(),
                editing: false,
            })
            .0,
        }
    }

    pub(crate) fn send(&self, event: AgentTurnEvent) {
        let meaningful = match &event {
            AgentTurnEvent::TextDelta { text } => !text.trim().is_empty(),
            AgentTurnEvent::ToolStarted { .. } | AgentTurnEvent::ToolCompleted { ok: true, .. } => {
                true
            }
            _ => false,
        };
        if meaningful {
            let editing = matches!(&event, AgentTurnEvent::ToolStarted { server, tool, .. }
                if edits_the_paper(server, tool));
            self.working(editing);
        }
        if !(self.deliver)(event) {
            self.closed.notify_one();
        }
    }

    /// Work no event shows yet, such as a tool call being written: it counts as progress, and
    /// `editing` says the work edits the paper.
    pub(crate) fn working(&self, editing: bool) {
        self.progress.send_modify(|progress| {
            progress.at = Instant::now();
            progress.editing |= editing;
        });
    }

    pub(crate) fn progress(&self) -> watch::Receiver<TurnProgress> {
        self.progress.subscribe()
    }

    /// Resolves once an event could not be delivered: nobody is reading the turn.
    pub(crate) async fn closed(&self) {
        self.closed.notified().await;
    }
}

/// How long the text an agent streams is gathered before it goes to the webview.
pub(crate) const TEXT_BATCH: Duration = Duration::from_millis(32);

/// What `batched_text` holds between two deliveries.
struct TextBatch<D, G> {
    gathered: Mutex<Option<String>>,
    alive: AtomicBool,
    deliver: D,
    gone: G,
}

/// Delivers the text an agent streams gathered for up to `TEXT_BATCH`, and every other event at once,
/// after the text gathered before it. Each event is a message across the bridge and a render of the
/// reader beside the paper: a fast agent sent tens of words a second, one render each, while its
/// highlight tour glided over the text (2026-11-30). A receiver that a delivery the timer made finds
/// gone is reported to `gone` at once, as a failed send would be: left for the next event, a turn the
/// reader has left ran on until a long tool call ended. Every later event reports it too.
fn batched_text<D, G>(
    deliver: D,
    gone: G,
) -> impl Fn(AgentTurnEvent) -> bool + Send + Sync + 'static
where
    D: Fn(AgentTurnEvent) -> bool + Send + Sync + 'static,
    G: Fn() + Send + Sync + 'static,
{
    let batch = Arc::new(TextBatch {
        gathered: Mutex::new(None),
        alive: AtomicBool::new(true),
        deliver,
        gone,
    });
    move |event| {
        // Held while delivering, so text the timer flushes never lands after a later event.
        let mut gathered = batch
            .gathered
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let AgentTurnEvent::TextDelta { text } = event {
            if let Some(pending) = gathered.as_mut() {
                pending.push_str(&text);
            } else {
                *gathered = Some(text);
                let batch = Arc::clone(&batch);
                tokio::spawn(async move {
                    tokio::time::sleep(TEXT_BATCH).await;
                    let mut gathered = batch
                        .gathered
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    if let Some(text) = gathered.take() {
                        if !(batch.deliver)(AgentTurnEvent::TextDelta { text }) {
                            batch.alive.store(false, Ordering::Relaxed);
                            (batch.gone)();
                        }
                    }
                });
            }
            return batch.alive.load(Ordering::Relaxed);
        }
        let text_reached = gathered
            .take()
            .is_none_or(|text| (batch.deliver)(AgentTurnEvent::TextDelta { text }));
        let reached = text_reached && (batch.deliver)(event);
        if !reached {
            batch.alive.store(false, Ordering::Relaxed);
        }
        reached
    }
}

pub(crate) trait Adapter: Send + Sync {
    fn binary_name(&self) -> &'static str;

    /// The agent's own command that signs the reader in, to show and copy.
    fn sign_in_command(&self) -> Option<&'static str>;

    /// Sign-in state, plan and usage, within `PROBE_LIMIT`.
    fn account<'a>(&'a self, agent: &'a Installed) -> Pending<'a, Account>;

    /// How long a stopped turn may take to end itself, through `Launch::stop`,
    /// before its agent is killed. Zero for an agent that has no way to be asked.
    fn stop_grace(&self) -> Duration {
        Duration::ZERO
    }

    /// Runs one turn to its end. Dropping the future must stop the agent,
    /// which holding the child in a `Proc` guarantees.
    fn run_turn<'a>(
        &'a self,
        agent: &'a Installed,
        launch: &'a Launch,
        sink: &'a Sink,
    ) -> Pending<'a, TurnEnd>;
}

pub(crate) fn adapter(id: AgentId) -> &'static dyn Adapter {
    match id {
        AgentId::Claude => &Claude,
        AgentId::Codex => &Codex,
        AgentId::Antigravity => &Antigravity,
    }
}

/// The server a tool event names. PaperTok's server, under the name `ours`
/// the adapter gave it, becomes `MCP_SERVER`. The webview trusts that name to
/// mean PaperTok, so another server that happens to have it is renamed.
pub(crate) fn event_server(server: &str, ours: &str) -> String {
    if server == ours {
        MCP_SERVER.to_owned()
    } else if server == MCP_SERVER {
        format!("{server} (not PaperTok's)")
    } else {
        server.to_owned()
    }
}

/// Strips inline base64 image payloads from tool results before they travel to the webview or
/// saved chat history, preserving the readable JSON/text blocks alongside them.
fn strip_images(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(strip_images).collect()),
        Value::Object(mut map) => {
            if map.get("type").and_then(Value::as_str) == Some("image")
                && (map.contains_key("data") || map.contains_key("source"))
            {
                let mime = map
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        map.get("source")
                            .and_then(|s| s.get("media_type"))
                            .and_then(Value::as_str)
                    })
                    .unwrap_or("image/png")
                    .to_owned();
                return json!({ "type": "image", "mimeType": mime, "omitted": true });
            }
            for (_, v) in map.iter_mut() {
                let taken = std::mem::replace(v, Value::Null);
                *v = strip_images(taken);
            }
            Value::Object(map)
        }
        other => other,
    }
}

/// A tool's input or answer on its way to the webview: whole, or replaced.
pub(crate) fn bounded(value: Value) -> Value {
    bounded_to(strip_images(value), RESULT_BYTES)
}

/// Only a validated Reader offer carries a complete generated text instead of a short input. An
/// edit of the source is told by its place and size.
pub(crate) fn bounded_input(server: &str, tool: &str, value: Value) -> Value {
    if server != super::annotations::SERVER {
        return bounded(value);
    }
    if let Some(summary) = editor_tools::summarized(tool, &value) {
        return summary;
    }
    let limit = if tool == editor_tools::OFFER_TOOL && editor_tools::is_offer(&value) {
        editor_tools::OFFER_REQUEST_BYTES
    } else {
        RESULT_BYTES
    };
    bounded_to(value, limit)
}

fn bounded_to(value: Value, limit: usize) -> Value {
    let fits = serde_json::to_vec(&value).is_ok_and(|bytes| bytes.len() <= limit);
    if fits {
        value
    } else {
        json!({ "truncated": true })
    }
}

pub(crate) fn usage_window(
    kind: &str,
    window_minutes: Option<u64>,
    used_percent: f64,
    resets_at: Option<String>,
) -> Option<AgentUsageWindow> {
    used_percent.is_finite().then(|| AgentUsageWindow {
        kind: kind.to_owned(),
        window_minutes,
        used_percent: used_percent.clamp(0.0, 100.0),
        resets_at,
    })
}

/// A plan name as an agent reports it, or nothing when the value could be
/// anything else: an address or an account id must never pass as a plan.
pub(crate) fn plan_name(value: Option<&str>) -> Option<String> {
    let name = value?.trim();
    let shaped = (1..=40).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b' '));
    (shaped && !name.eq_ignore_ascii_case("unknown")).then(|| name.to_owned())
}

/// The first number-led word of a `--version` line: `2.1.329 (Claude Code)`
/// and `codex-cli 0.170.0` both carry a name the panel already shows.
pub(crate) fn version_number(stdout: &str) -> Option<String> {
    let line = stdout.lines().find(|line| !line.trim().is_empty())?;
    let word = line
        .split_whitespace()
        .find(|word| word.starts_with(|first: char| first.is_ascii_digit()))
        .unwrap_or(line.trim());
    let version: String = word.chars().filter(|c| !c.is_control()).take(80).collect();
    (!version.is_empty()).then_some(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_worker_is_distinct_from_a_signed_out_turn() {
        let mut launch = super::super::testing::launch();
        launch.mcp_token = None;
        assert!(!launch.is_worker());
        launch.mcp_url.clear();
        assert!(launch.is_worker());
    }

    #[test]
    fn a_tool_answer_over_the_limit_is_replaced_not_cut() {
        let small = json!({"content": [{"text": "x".repeat(60_000), "type": "text"}]});
        assert_eq!(bounded(small.clone()), small);
        let large = json!({"content": [{"text": "x".repeat(70_000), "type": "text"}]});
        assert_eq!(bounded(large), json!({"truncated": true}));
    }

    #[test]
    fn only_a_valid_reader_offer_input_can_carry_large_markdown() {
        let valid =
            json!({"kind":"rewrite", "title":"Clearer", "markdown":"é\\\n".repeat(100_000)});
        assert_eq!(
            bounded_input("papertok_reader", "offer_reader_version", valid.clone()),
            valid
        );
        for (server, tool) in [
            ("other", "offer_reader_version"),
            ("papertok_reader", "transform_paper"),
        ] {
            assert_eq!(
                bounded_input(server, tool, valid.clone()),
                json!({"truncated":true})
            );
        }
        let mut invalid = valid.clone();
        invalid["markdown"] = json!("é".repeat(200_001));
        assert_eq!(
            bounded_input("papertok_reader", "offer_reader_version", invalid),
            json!({"truncated":true})
        );
        assert_eq!(
            bounded(valid),
            json!({"truncated":true}),
            "tool results retain the existing limit"
        );
    }

    #[test]
    fn an_edit_of_the_source_is_told_by_its_place_and_size() {
        let text = "é".repeat(30_000);
        let revision = "a".repeat(64);
        for (tool, input, summary) in [
            (
                "editor_write_file",
                json!({"path": "main.tex", "content": text, "expectedRevision": revision}),
                json!({"path": "main.tex", "contentBytes": 60_000}),
            ),
            (
                "editor_replace_text",
                json!({"path": "main.tex", "oldText": "é", "newText": text, "expectedRevision": revision}),
                json!({"path": "main.tex", "oldTextBytes": 2, "newTextBytes": 60_000}),
            ),
            (
                "editor_replace_lines",
                json!({"path": "main.tex", "startLine": 3, "endLine": 2, "newText": "New", "expectedRevision": revision}),
                json!({"path": "main.tex", "startLine": 3, "endLine": 2, "newTextBytes": 3}),
            ),
            // Input the tool will refuse says only what can be told of it.
            ("editor_write_file", json!({"content": 3}), json!({})),
        ] {
            assert_eq!(
                bounded_input("papertok_reader", tool, input.clone()),
                summary
            );
            // Another server's tool of the same name is not the editor's.
            assert_ne!(bounded_input("other", tool, input), summary);
        }
        let task = json!({"instruction": "Translate it.", "language": "Spanish"});
        assert_eq!(
            bounded_input("papertok_reader", "transform_paper", task.clone()),
            task
        );
    }

    #[test]
    fn only_papertok_s_own_server_is_named_papertok() {
        assert_eq!(event_server("papertok_app", "papertok_app"), MCP_SERVER);
        assert_eq!(event_server(MCP_SERVER, MCP_SERVER), MCP_SERVER);
        assert_eq!(
            event_server("papertok", "papertok_app"),
            "papertok (not PaperTok's)"
        );
        assert_eq!(event_server("github", "papertok_app"), "github");
    }

    #[test]
    fn a_usage_window_is_clamped_and_never_invented() {
        let window = usage_window("weekly", Some(10_080), 140.0, None).unwrap();
        assert_eq!(window.used_percent, 100.0);
        assert_eq!(
            usage_window("session", None, -3.0, None)
                .unwrap()
                .used_percent,
            0.0
        );
        assert_eq!(usage_window("session", None, f64::NAN, None), None);
    }

    #[test]
    fn only_a_plan_name_passes_as_a_plan() {
        assert_eq!(plan_name(Some("team")).as_deref(), Some("team"));
        assert_eq!(
            plan_name(Some(" self_serve_business_usage_based ")).as_deref(),
            Some("self_serve_business_usage_based")
        );
        for not_a_plan in ["reader@example.org", "", "unknown", "Unknown", "org/1234"] {
            assert_eq!(plan_name(Some(not_a_plan)), None, "{not_a_plan}");
        }
        assert_eq!(plan_name(Some(&"p".repeat(41))), None);
        assert_eq!(plan_name(None), None);
    }

    #[test]
    fn the_version_is_the_number_in_the_first_line() {
        assert_eq!(
            version_number("2.1.329 (Claude Code)\n").as_deref(),
            Some("2.1.329")
        );
        assert_eq!(
            version_number("codex-cli 0.170.0\n").as_deref(),
            Some("0.170.0")
        );
        assert_eq!(
            version_number("\nAntigravity nightly\n").as_deref(),
            Some("Antigravity nightly")
        );
        assert_eq!(version_number("  \n"), None);
    }

    #[test]
    fn a_failure_detail_is_scrubbed_and_bounded_on_its_way_out() {
        let secrets = Secrets::new(Some("ptka1.abc.def"), &[]);
        let end = TurnEnd::Failed(Failure::error(format!(
            "401 for ptka1.abc.def {}",
            "x".repeat(400)
        )));
        let AgentTurnEvent::Failed { detail, .. } = end.into_event(&secrets) else {
            panic!("a failure must become a failed event");
        };
        let detail = detail.unwrap();
        assert!(detail.starts_with("401 for <redacted> xxx"));
        assert_eq!(detail.chars().count(), 300);
    }

    #[tokio::test]
    async fn streamed_text_reaches_the_webview_gathered_and_in_order() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&seen);
        let send = batched_text(
            move |event| {
                record.lock().unwrap().push(event);
                true
            },
            || {},
        );
        assert!(send(AgentTurnEvent::TextDelta {
            text: "Atten".into()
        }));
        assert!(send(AgentTurnEvent::TextDelta {
            text: "tion".into()
        }));
        assert!(
            seen.lock().unwrap().is_empty(),
            "the text waits for the batch"
        );
        // Any other event goes at once, after the text gathered before it.
        assert!(send(AgentTurnEvent::Usage { usage: Vec::new() }));
        assert!(send(AgentTurnEvent::TextDelta { text: " is".into() }));
        tokio::time::sleep(TEXT_BATCH * 4).await;
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                AgentTurnEvent::TextDelta {
                    text: "Attention".into()
                },
                AgentTurnEvent::Usage { usage: Vec::new() },
                AgentTurnEvent::TextDelta { text: " is".into() },
            ]
        );
    }

    #[tokio::test]
    async fn gathered_text_that_finds_the_receiver_gone_closes_the_sink_without_another_event() {
        let sink = Sink::batched(|_| false);
        sink.send(AgentTurnEvent::TextDelta { text: "a".into() });
        let closed = tokio::time::timeout(Duration::from_secs(1), sink.closed()).await;
        assert!(closed.is_ok(), "the timer's delivery reports it");
        assert!(!(sink.deliver)(AgentTurnEvent::TextDelta {
            text: "b".into()
        }));
    }

    #[tokio::test]
    async fn a_sink_reports_a_receiver_that_is_gone() {
        let sink = Sink::new(|event| event != AgentTurnEvent::Started);
        sink.send(AgentTurnEvent::TextDelta { text: "a".into() });
        let open = tokio::time::timeout(Duration::from_millis(20), sink.closed()).await;
        assert!(open.is_err());
        sink.send(AgentTurnEvent::Started);
        let closed = tokio::time::timeout(Duration::from_secs(1), sink.closed()).await;
        assert!(closed.is_ok());
    }

    #[test]
    fn bounded_strips_base64_images_while_preserving_tool_metadata() {
        let huge = "A".repeat(RESULT_BYTES * 2);
        let claude_payload = json!([
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": huge}},
            {"type": "text", "text": "{\"status\":\"ok\",\"page\":3}"}
        ]);
        let sanitized = bounded(claude_payload);
        assert_eq!(
            sanitized,
            json!([
                {"type": "image", "mimeType": "image/png", "omitted": true},
                {"type": "text", "text": "{\"status\":\"ok\",\"page\":3}"}
            ])
        );

        let mcp_payload = json!({
            "content": [
                {"type": "text", "text": "{\"status\":\"cropped\"}"},
                {"type": "image", "mimeType": "image/jpeg", "data": "B".repeat(RESULT_BYTES * 2)}
            ]
        });
        assert_eq!(
            bounded(mcp_payload),
            json!({
                "content": [
                    {"type": "text", "text": "{\"status\":\"cropped\"}"},
                    {"type": "image", "mimeType": "image/jpeg", "omitted": true}
                ]
            })
        );
        assert!(edits_the_paper(
            crate::agent::annotations::SERVER,
            "editor_read_pdf_page"
        ));
        assert!(edits_the_paper(
            crate::agent::annotations::SERVER,
            "editor_crop_pdf_figure"
        ));
    }
}
