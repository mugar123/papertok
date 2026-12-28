//! Running turns: the registry that can stop them, and the one place that
//! decides how a turn ends.

use super::{
    adapter::{adapter, Failure, Installed, Launch, Sink, Stop, TurnEnd},
    annotations,
    contract::{AgentFailureCode, AgentId},
    path::{self, locate, Binary},
    process::Group,
    random_id,
    transform_job::{AgentWorker, Worker},
    validate,
};
use std::{
    collections::HashMap,
    future::Future,
    sync::{LazyLock, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};

pub(crate) const TOO_MANY: &str = "agent/too-many-turns";
const TURN_LIMIT: Duration = Duration::from_secs(600);
/// How long an answer that edits the paper may run while it keeps working (editor-tools.rs
/// reports what is left of it in every editor receipt).
pub(crate) const EDITING_TURN_LIMIT: Duration = Duration::from_secs(3600);
/// More turns at once than a reader could follow is a webview gone wrong.
const MAX_RUNNING: usize = 4;

struct Running {
    stop: watch::Sender<bool>,
    group: Group,
    reader: Option<[u8; 32]>,
    /// The account whose project folder the agent works in.
    uid: String,
}

/// The turns that are running, so that one can be stopped by its id and all
/// of them when the app quits.
#[derive(Default)]
pub(crate) struct Registry(Mutex<HashMap<String, Running>>);

pub(crate) static TURNS: LazyLock<Registry> = LazyLock::new(Registry::default);

/// A turn's place in the registry, from before its agent is launched.
pub(crate) struct Ticket {
    pub(crate) turn_id: String,
    /// What the turn's `Launch` listens to.
    pub(crate) stop: Stop,
    /// The group the turn's agent must be spawned in, so that it can be stopped.
    pub(crate) group: Group,
}

fn halt(turn: Running) {
    // The signal goes first, so the runner reports a stop and not the death it causes.
    turn.stop.send_replace(true);
    turn.group.kill();
    if let Some(key) = turn.reader {
        annotations::end_turn(&key);
    }
}

impl Registry {
    fn running(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn register(&self, uid: &str) -> Result<Ticket, &'static str> {
        let turn_id = random_id()?;
        let (stop, stopped) = Stop::channel();
        let group = Group::default();
        let mut running = self.running();
        if running.len() >= MAX_RUNNING {
            return Err(TOO_MANY);
        }
        let entry = Running {
            stop,
            group: group.clone(),
            reader: None,
            uid: uid.to_owned(),
        };
        running.insert(turn_id.clone(), entry);
        Ok(Ticket {
            turn_id,
            stop: stopped,
            group,
        })
    }

    pub(super) fn attach_reader(&self, ticket: &Ticket, reader: &annotations::ReaderAccess) {
        if let Some(turn) = self.running().get_mut(&ticket.turn_id) {
            turn.reader = Some(reader.key);
        }
        // A stop can arrive after registration and before the runner is first polled.
        if ticket.stop.is_requested() {
            reader.end();
        }
    }

    /// Stops a turn. One that already ended is not an error: the reader's
    /// click and the agent's last word can cross. The runner kills the agent,
    /// after the grace its adapter asks for; until then the turn stays listed
    /// so that quitting still kills it.
    pub(crate) fn stop(&self, turn_id: &str) -> Result<(), &'static str> {
        validate::turn_id(turn_id)?;
        let reader = self.running().get(turn_id).and_then(|turn| {
            turn.stop.send_replace(true);
            turn.reader
        });
        if let Some(key) = reader {
            annotations::end_turn(&key);
        }
        Ok(())
    }

    /// Kills every agent still running. The runtime may never poll a task
    /// again when the app is quitting, so the processes are killed from here.
    pub(crate) fn stop_all(&self) {
        let turns: Vec<Running> = self.running().drain().map(|(_, turn)| turn).collect();
        turns.into_iter().for_each(halt);
    }

    /// Kills the agents of one account's turns, as quitting does, so that
    /// none of them is still working in the account's folder when it goes.
    pub(crate) fn stop_account(&self, uid: &str) {
        let turns: Vec<Running> = {
            let mut running = self.running();
            let ids: Vec<String> = running
                .iter()
                .filter(|(_, turn)| turn.uid == uid)
                .map(|(id, _)| id.clone())
                .collect();
            ids.iter().filter_map(|id| running.remove(id)).collect()
        };
        turns.into_iter().for_each(halt);
    }

    fn forget(&self, turn_id: &str) {
        self.running().remove(turn_id);
    }
}

/// Waits for whichever ends the turn first. The work is dropped when it is
/// not the winner, which kills its process. After a stop, the work keeps
/// running for `grace` so that an agent that heard it can end its own turn.
async fn settle(
    work: impl Future<Output = TurnEnd>,
    stop: Stop,
    sink: &Sink,
    limit: Duration,
    grace: Duration,
    editing_limit: Option<Duration>,
) -> TurnEnd {
    let failed = |code, detail: &str| TurnEnd::Failed(Failure::new(code, detail));
    let stopped = || failed(AgentFailureCode::Stopped, "stopped by the reader");
    tokio::pin!(work);
    let started = Instant::now();
    let mut deadline = started + limit;
    let overall = started + editing_limit.unwrap_or(limit);
    let mut progress = sink.progress();
    let end = loop {
        // A continuously ready progress stream must not starve the absolute cutoff.
        let absolute = if progress.borrow().editing {
            overall
        } else {
            started + limit
        };
        if Instant::now() >= absolute {
            break failed(AgentFailureCode::TimedOut, "the turn outlived its limit");
        }
        tokio::select! {
            biased;
            () = stop.requested() => {
                if !grace.is_zero() {
                    let _ = tokio::time::timeout(grace, &mut work).await;
                }
                return stopped();
            }
            () = sink.closed() => break failed(AgentFailureCode::Stopped, "nobody is reading the turn"),
            // Observe an already-arrived update before testing its previous idle deadline.
            Ok(()) = progress.changed(), if editing_limit.is_some() => {
                let update = *progress.borrow_and_update();
                if update.editing {
                    deadline = (update.at + limit).min(overall);
                }
            }
            () = tokio::time::sleep_until(deadline) => break failed(AgentFailureCode::TimedOut, "the turn outlived its limit"),
            end = &mut work => break end,
        }
    };
    // A stop can land while the work is being polled, and the work then sees
    // its agent die before anyone looks at the signal again.
    match end {
        TurnEnd::Failed(_) if stop.is_requested() => stopped(),
        end => end,
    }
}

async fn perform(
    agent: AgentId,
    override_path: Option<&str>,
    title: String,
    launch: &Launch,
    sink: &Sink,
) -> TurnEnd {
    let environment = path::environment().await;
    let adapter = adapter(agent);
    let missing =
        |detail: &str| TurnEnd::Failed(Failure::new(AgentFailureCode::NotInstalled, detail));
    let binary = match locate(adapter.binary_name(), override_path, &environment.path) {
        Binary::Found { path, .. } => path,
        Binary::Missing => return missing("not found"),
        Binary::BadOverride(_) => return missing("invalid_binary_override"),
    };
    let installed = Installed {
        binary,
        environment,
    };
    if let Some(reader) = &launch.reader {
        enable_transform(reader, agent, &installed, title, launch.model.clone());
    }
    adapter.run_turn(&installed, launch, sink).await
}

pub(super) fn enable_transform(
    reader: &annotations::ReaderAccess,
    agent: AgentId,
    installed: &Installed,
    title: String,
    model: Option<String>,
) {
    if !AgentWorker::supported(agent) {
        return;
    }
    let binary = installed.binary.clone();
    let environment = installed.environment.clone();
    reader.enable_transform(title, move || {
        let worker = AgentWorker::new(
            agent,
            Installed {
                binary: binary.clone(),
                environment: environment.clone(),
            },
            model.clone(),
        )?;
        Ok(Box::new(worker) as Box<dyn Worker>)
    });
}

/// Runs a registered turn and sends its single terminal event.
pub(crate) async fn run(
    agent: AgentId,
    override_path: Option<String>,
    title: String,
    launch: Launch,
    ticket: Ticket,
    sink: Sink,
) {
    if let Some(reader) = &launch.reader {
        TURNS.attach_reader(&ticket, reader);
    }
    let work = perform(agent, override_path.as_deref(), title, &launch, &sink);
    let grace = adapter(agent).stop_grace();
    let editing_limit = launch
        .reader
        .as_ref()
        .filter(|reader| reader.allows_editing())
        .map(|_| EDITING_TURN_LIMIT);
    let end = settle(work, ticket.stop, &sink, TURN_LIMIT, grace, editing_limit).await;
    ticket.group.kill();
    // Nothing works on the staged version any more when the webview hears the turn ended, so the
    // chat's next answer can continue it. Dropping the access itself waits for an editor call
    // still running.
    if let Some(reader) = &launch.reader {
        reader.end();
    }
    TURNS.forget(&ticket.turn_id);
    sink.send(end.into_event(&launch.secrets));
}

// The stand-in agents are shell scripts.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent::{
        adapter::Adapter,
        claude::Claude,
        codex::Codex,
        contract::AgentTurnEvent,
        testing::{environment, launch, Recorder, Scratch},
    };
    use std::sync::Arc;

    /// A stand-in for `codex app-server` that plays a short turn: it answers
    /// each request by its method and then streams what the spike recorded,
    /// reduced to one message of each kind. `HANG` and `DIE` name the request
    /// it stops answering at, or exits at.
    const FAKE_CODEX: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
printf '%s\n' "$@" > "$HOME/arguments-seen"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in *"\"$HANG\""*) sleep 600 ;; *"\"$DIE\""*) exit 7 ;; esac
  case "$line" in
    *'"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
    *'"account/read"'*) say "{\"id\":$id,\"result\":{\"account\":$ACCOUNT,\"requiresOpenaiAuth\":true}}" ;;
    *'"account/rateLimits/read"'*) say "{\"id\":$id,\"result\":{\"rateLimits\":$LIMITS}}" ;;
    *'"config/read"'*) say "{\"id\":$id,\"result\":{\"config\":{\"mcp_servers\":{\"node_repl\":{}}}}}" ;;
    *'"thread/start"'*|*'"thread/resume"'*)
      printf '%s\n' "$line" > "$HOME/thread-request.json"
      printf '%s' "$PAPERTOK_AGENT_TOKEN" > "$HOME/token-seen"
      pwd > "$HOME/cwd-seen"
      say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"thread-1\"}}}"
      say "{\"method\":\"mcpServer/startupStatus/updated\",\"params\":{\"name\":\"papertok_app\",\"status\":\"$MCP\"}}" ;;
    *'"turn/start"'*)
      say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\",\"status\":\"inProgress\"}}}"
      say '{"method":"item/agentMessage/delta","params":{"delta":"Hello","itemId":"m1","threadId":"thread-1"}}'
      say '{"id":"srv-1","method":"item/commandExecution/requestApproval","params":{}}'
      IFS= read -r answer; printf '%s\n' "$answer" > "$HOME/approval-answer.json"
      say '{"method":"item/started","params":{"item":{"type":"mcpToolCall","id":"c1","server":"papertok_app","tool":"search_papers","status":"inProgress","arguments":{"query":"q"},"result":null,"error":null}}}'
      say '{"method":"item/completed","params":{"item":{"type":"mcpToolCall","id":"c1","server":"papertok_app","tool":"search_papers","status":"completed","arguments":{"query":"q"},"result":{"content":[{"text":"ok","type":"text"}],"structuredContent":null,"_meta":null},"error":null}}}'
      say 'this line is not JSON'
      say '{"method":"item/agentMessage/delta","params":{"delta":" there","itemId":"m1","threadId":"thread-1"}}'
      say "{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"thread-1\",\"turn\":{\"id\":\"turn-1\",\"status\":\"$STATUS\",\"error\":$ERROR}}}" ;;
  esac
done
"#;

    struct Fake {
        scratch: Scratch,
        installed: Installed,
    }

    fn fake_codex(settings: &[(&str, &str)]) -> Fake {
        let scratch = Scratch::new();
        let mut script = String::from("#!/bin/sh\n");
        let defaults = [
            ("HANG", "-"),
            ("DIE", "-"),
            ("ACCOUNT", r#"{"type":"chatgpt","planType":"pro"}"#),
            ("LIMITS", r#"{"primary":null,"secondary":null}"#),
            ("MCP", "ready"),
            ("STATUS", "completed"),
            ("ERROR", "null"),
        ];
        for (name, default) in defaults {
            let value = settings
                .iter()
                .find(|(key, _)| *key == name)
                .map_or(default, |(_, value)| value);
            script.push_str(&format!("{name}='{value}'\n"));
        }
        script.push_str(FAKE_CODEX.trim_start_matches("#!/bin/sh\n"));
        let binary = scratch.script("codex", &script);
        let installed = Installed {
            binary,
            environment: environment(&scratch),
        };
        Fake { scratch, installed }
    }

    async fn play(fake: &Fake, launch: &Launch, limit: Duration) -> Vec<AgentTurnEvent> {
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let (_keep, never) = Stop::channel();
        let work = Codex.run_turn(&fake.installed, launch, &sink);
        let end = settle(work, never, &sink, limit, Duration::ZERO, None).await;
        sink.send(end.into_event(&launch.secrets));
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
    async fn a_whole_turn_streams_in_order_and_ends_once() {
        let fake = fake_codex(&[]);
        let mut launch = launch();
        launch.directory = fake.scratch.path().join("project");
        std::fs::create_dir(&launch.directory).unwrap();
        let events = play(&fake, &launch, Duration::from_secs(20)).await;
        assert_eq!(
            events,
            [
                AgentTurnEvent::Started,
                AgentTurnEvent::TextDelta {
                    text: "Hello".into()
                },
                AgentTurnEvent::ToolStarted {
                    id: "c1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: Some(serde_json::json!({"query": "q"})),
                },
                AgentTurnEvent::ToolCompleted {
                    id: "c1".into(),
                    ok: true,
                    result: Some(serde_json::json!([{"text": "ok", "type": "text"}])),
                },
                AgentTurnEvent::TextDelta {
                    text: " there".into()
                },
                AgentTurnEvent::Completed {
                    session_id: Some("thread-1".into())
                },
            ]
        );

        let read = |name: &str| std::fs::read_to_string(fake.scratch.path().join(name)).unwrap();
        assert_eq!(read("token-seen"), launch.mcp_token.clone().unwrap());
        let seen = std::fs::canonicalize(read("cwd-seen").trim()).unwrap();
        assert_eq!(seen, std::fs::canonicalize(&launch.directory).unwrap());
        let arguments = read("arguments-seen");
        let policy = arguments
            .lines()
            .find(|argument| argument.starts_with("shell_environment_policy.include_only="))
            .expect("the commands Codex runs get a chosen environment");
        assert!(policy.contains("\"PATH\"") && !policy.contains("TOKEN"));
        let request: serde_json::Value =
            serde_json::from_str(&read("thread-request.json")).unwrap();
        assert_eq!(request["method"], "thread/start");
        assert_eq!(
            request["params"]["config"]["mcp_servers.node_repl.enabled"],
            false
        );
        assert!(!read("thread-request.json").contains(&launch.mcp_token.clone().unwrap()));
        let answer: serde_json::Value =
            serde_json::from_str(&read("approval-answer.json")).unwrap();
        assert_eq!(
            answer,
            serde_json::json!({"id": "srv-1", "result": {"decision": "decline"}})
        );
    }

    #[tokio::test]
    async fn a_turn_without_a_token_gives_the_agent_no_token_variable() {
        let fake = fake_codex(&[]);
        let mut launch = launch();
        launch.mcp_token = None;
        launch.resume_session_id = Some("thread-0".into());
        let events = play(&fake, &launch, Duration::from_secs(20)).await;
        assert!(matches!(
            events.last(),
            Some(AgentTurnEvent::Completed { .. })
        ));
        let read = |name: &str| std::fs::read_to_string(fake.scratch.path().join(name)).unwrap();
        assert_eq!(read("token-seen"), "");
        assert!(read("thread-request.json").contains("\"thread/resume\""));
    }

    #[tokio::test]
    async fn every_way_a_turn_fails_ends_it_exactly_once() {
        let limit = Duration::from_secs(20);
        let cases: [(&[(&str, &str)], AgentTurnEvent); 7] = [
            (
                &[("ACCOUNT", "null")],
                failed(AgentFailureCode::SignedOut, "no account"),
            ),
            (
                &[("MCP", "failed")],
                failed(
                    AgentFailureCode::McpUnavailable,
                    "PaperTok's MCP server did not start",
                ),
            ),
            (
                &[("DIE", "initialize")],
                failed(AgentFailureCode::AgentError, "initialize: the agent exited"),
            ),
            (
                &[("DIE", "turn/start")],
                failed(AgentFailureCode::AgentError, "turn/start: the agent exited"),
            ),
            (
                &[
                    ("STATUS", "failed"),
                    (
                        "ERROR",
                        r#"{"message":"Sign in again","codexErrorInfo":"unauthorized"}"#,
                    ),
                ],
                failed(AgentFailureCode::SignedOut, "unauthorized: Sign in again"),
            ),
            (
                &[
                    ("STATUS", "failed"),
                    (
                        "ERROR",
                        r#"{"message":"Limit reached","codexErrorInfo":"usageLimitExceeded"}"#,
                    ),
                ],
                failed(
                    AgentFailureCode::UsageLimit,
                    "usageLimitExceeded: Limit reached",
                ),
            ),
            (
                &[
                    ("STATUS", "failed"),
                    (
                        "ERROR",
                        r#"{"message":"Limit reached","codexErrorInfo":"usageLimitExceeded"}"#,
                    ),
                    (
                        "LIMITS",
                        r#"{"primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1795671000},"secondary":null}"#,
                    ),
                ],
                AgentTurnEvent::Failed {
                    code: AgentFailureCode::UsageLimit,
                    resets_at: Some("2026-11-26T05:30:00Z".into()),
                    detail: Some("usageLimitExceeded: Limit reached".into()),
                },
            ),
        ];
        for (settings, expected) in cases {
            let fake = fake_codex(settings);
            let events = play(&fake, &launch(), limit).await;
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
            assert_eq!(events.last(), Some(&expected), "{settings:?}");
            assert_eq!(events.first(), Some(&AgentTurnEvent::Started));
        }
    }

    #[tokio::test]
    async fn a_turn_that_outlives_its_limit_times_out_and_its_agent_dies() {
        let fake = fake_codex(&[("HANG", "turn/start")]);
        let launch = launch();
        let started = std::time::Instant::now();
        let events = play(&fake, &launch, Duration::from_millis(1500)).await;
        assert_eq!(
            events.last(),
            Some(&failed(
                AgentFailureCode::TimedOut,
                "the turn outlived its limit"
            ))
        );
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(
            launch.group.is_empty(),
            "the abandoned agent's group was killed"
        );
    }

    #[tokio::test]
    async fn stopping_a_registered_turn_reports_a_stop_not_the_death_it_causes() {
        let fake = Arc::new(fake_codex(&[("HANG", "turn/start")]));
        let registry = Registry::default();
        let ticket = registry.register("user_1").unwrap();
        let turn_id = ticket.turn_id.clone();
        let mut launch = launch();
        launch.group = ticket.group.clone();
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let runner = {
            let fake = fake.clone();
            tokio::spawn(async move {
                let work = Codex.run_turn(&fake.installed, &launch, &sink);
                let limit = Duration::from_secs(30);
                let end = settle(work, ticket.stop, &sink, limit, Duration::ZERO, None).await;
                sink.send(end.into_event(&launch.secrets));
            })
        };
        for _ in 0..200 {
            if recorder.events().contains(&AgentTurnEvent::Started) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(registry.stop("not a turn id"), Err(validate::INVALID_TURN));
        assert_eq!(registry.stop(&turn_id), Ok(()));
        assert_eq!(
            registry.stop(&turn_id),
            Ok(()),
            "stopping twice is not an error"
        );
        tokio::time::timeout(Duration::from_secs(10), runner)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            recorder.events(),
            [
                AgentTurnEvent::Started,
                failed(AgentFailureCode::Stopped, "stopped by the reader")
            ]
        );
    }

    #[tokio::test]
    async fn a_stop_that_lands_while_the_agent_dies_is_still_a_stop() {
        let sink = Sink::new(|_| true);
        let limit = Duration::from_secs(30);
        let (stop, stopped) = Stop::channel();
        let dying = async move {
            stop.send_replace(true);
            TurnEnd::Failed(Failure::error("the agent exited during the turn"))
        };
        assert_eq!(
            settle(dying, stopped, &sink, limit, Duration::ZERO, None).await,
            TurnEnd::Failed(Failure::new(
                AgentFailureCode::Stopped,
                "stopped by the reader"
            ))
        );

        let (stop, stopped) = Stop::channel();
        let finishing = async move {
            stop.send_replace(true);
            TurnEnd::Completed { session_id: None }
        };
        assert_eq!(
            settle(finishing, stopped, &sink, limit, Duration::ZERO, None).await,
            TurnEnd::Completed { session_id: None },
            "an answer that was already complete is not thrown away"
        );
    }

    #[tokio::test]
    async fn a_turn_nobody_reads_is_ended() {
        let fake = fake_codex(&[("HANG", "turn/start")]);
        let launch = launch();
        let sink = Sink::new(|_| false);
        let (_keep, never) = Stop::channel();
        let work = Codex.run_turn(&fake.installed, &launch, &sink);
        let end = settle(
            work,
            never,
            &sink,
            Duration::from_secs(30),
            Duration::ZERO,
            None,
        )
        .await;
        assert_eq!(
            end,
            TurnEnd::Failed(Failure::new(
                AgentFailureCode::Stopped,
                "nobody is reading the turn"
            ))
        );
    }

    #[tokio::test]
    async fn a_claude_that_is_signed_out_fails_before_a_turn_is_launched() {
        let scratch = Scratch::new();
        let binary = scratch.script(
            "claude",
            "#!/bin/sh\nif [ \"$1\" = auth ]; then echo '{\"loggedIn\": false}'; exit 1; fi\ntouch \"$HOME/launched\"\n",
        );
        let installed = Installed {
            binary,
            environment: environment(&scratch),
        };
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let end = Claude.run_turn(&installed, &launch(), &sink).await;
        assert_eq!(
            end,
            TurnEnd::Failed(Failure::new(AgentFailureCode::SignedOut, "not signed in"))
        );
        assert!(recorder.events().is_empty());
        assert!(!scratch.path().join("launched").exists());
    }

    /// A stand-in for `claude -p` that records how it was called and prints
    /// lines of the shapes the Claude adapter's tests describe. CONSTRUCTED:
    /// no real turn was observed.
    const FAKE_CLAUDE: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn": true, "subscriptionType": "max"}'; exit 0; fi
printf '%s' "$PAPERTOK_AGENT_TOKEN" > "$HOME/token-seen"
pwd > "$HOME/cwd-seen"
for argument in "$@"; do printf '%s\n' "$argument"; done > "$HOME/arguments-seen"
echo '{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[{"name":"papertok","status":"connected"}]}'
echo 'Warning: a line that is not JSON'
echo '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}},"parent_tool_use_id":null}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]},"parent_tool_use_id":null}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Hi","session_id":"s1"}'
"#;

    #[tokio::test]
    async fn constructed_claude_model_refusals_on_stderr_survive_exit() {
        let scratch = Scratch::new();
        for result in [
            "",
            r#"echo '{"type":"result","subtype":"error","is_error":true}'"#,
        ] {
            let binary = scratch.script("claude", &format!(
                "#!/bin/sh\nif [ \"$1\" = auth ]; then echo '{{\"loggedIn\":true}}'; exit 0; fi\necho 'Error: Invalid model name' >&2\n{result}\nexit 1\n"
            ));
            let installed = Installed {
                binary,
                environment: environment(&scratch),
            };
            let end = Claude
                .run_turn(&installed, &launch(), &Recorder::default().sink())
                .await;
            assert!(
                matches!(end, TurnEnd::Failed(f) if f.code == AgentFailureCode::ModelUnsupported)
            );
        }
    }

    #[tokio::test]
    async fn a_claude_turn_gets_its_folder_its_arguments_and_the_token_in_a_variable() {
        let scratch = Scratch::new();
        let binary = scratch.script("claude", FAKE_CLAUDE);
        let installed = Installed {
            binary,
            environment: environment(&scratch),
        };
        let mut launch = launch();
        launch.directory = scratch.path().join("project");
        std::fs::create_dir(&launch.directory).unwrap();
        let recorder = Recorder::default();
        let sink = recorder.sink();
        let end = Claude.run_turn(&installed, &launch, &sink).await;
        assert_eq!(
            end,
            TurnEnd::Completed {
                session_id: Some("s1".into())
            }
        );
        assert_eq!(
            recorder.events(),
            [
                AgentTurnEvent::Started,
                AgentTurnEvent::TextDelta { text: "Hi".into() }
            ]
        );
        let read = |name: &str| std::fs::read_to_string(scratch.path().join(name)).unwrap();
        let token = launch.mcp_token.clone().unwrap();
        assert_eq!(read("token-seen"), token);
        assert!(!read("arguments-seen").contains(&token));
        assert!(read("arguments-seen").starts_with("-p\nWhat is the main result?\n"));
        let seen = std::fs::canonicalize(read("cwd-seen").trim()).unwrap();
        assert_eq!(seen, std::fs::canonicalize(&launch.directory).unwrap());
    }

    #[tokio::test]
    async fn a_claude_that_dies_without_a_result_is_an_agent_error() {
        let scratch = Scratch::new();
        let binary = scratch.script(
            "claude",
            "#!/bin/sh\nif [ \"$1\" = auth ]; then echo '{\"loggedIn\": true}'; exit 0; fi\necho '{\"type\":\"system\",\"subtype\":\"init\"}'\nexit 3\n",
        );
        let installed = Installed {
            binary,
            environment: environment(&scratch),
        };
        let recorder = Recorder::default();
        let end = Claude
            .run_turn(&installed, &launch(), &recorder.sink())
            .await;
        assert_eq!(
            end,
            TurnEnd::Failed(Failure::error(
                "the agent exited without a result (code Some(3))"
            ))
        );
    }

    #[test]
    fn the_registry_refuses_more_turns_than_a_reader_could_follow() {
        let registry = Registry::default();
        let held: Vec<Ticket> = (0..MAX_RUNNING)
            .map(|_| registry.register("user_1").unwrap())
            .collect();
        assert_eq!(registry.register("user_1").err(), Some(TOO_MANY));
        registry.forget(&held[0].turn_id);
        let replacement = registry.register("user_1").unwrap();
        assert_ne!(replacement.turn_id, held[0].turn_id);
        assert!(validate::turn_id(&replacement.turn_id).is_ok());
    }

    #[tokio::test]
    async fn quitting_kills_every_running_agent() {
        let registry = Registry::default();
        let ticket = registry.register("user_1").unwrap();
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "sleep 600"]);
        let mut process = crate::agent::process::Proc::spawn(
            command,
            false,
            &ticket.group,
            crate::agent::process::Stderr::Discard,
        )
        .unwrap();
        registry.stop_all();
        assert_eq!(process.next_line().await, None);
        assert!(ticket.group.is_empty());
        assert!(
            ticket.stop.is_requested(),
            "the runner is told to stop as well"
        );
    }

    #[tokio::test]
    async fn deleting_an_account_kills_only_that_account_s_agents() {
        let registry = Registry::default();
        let sleeping = |ticket: &Ticket| {
            let mut command = tokio::process::Command::new("/bin/sh");
            command.args(["-c", "sleep 600"]);
            crate::agent::process::Proc::spawn(
                command,
                false,
                &ticket.group,
                crate::agent::process::Stderr::Discard,
            )
            .unwrap()
        };
        let deleted = registry.register("user_1").unwrap();
        let other = registry.register("user_2").unwrap();
        let mut gone = sleeping(&deleted);
        let mut kept = sleeping(&other);
        registry.stop_account("user_1");
        assert_eq!(gone.next_line().await, None);
        assert!(deleted.group.is_empty() && deleted.stop.is_requested());
        assert!(!other.stop.is_requested());
        let still_running =
            tokio::time::timeout(Duration::from_millis(200), kept.next_line()).await;
        assert!(still_running.is_err(), "another account's agent runs on");
        assert_eq!(
            registry.running().keys().collect::<Vec<_>>(),
            [&other.turn_id]
        );
        registry.stop_all();
    }

    #[tokio::test]
    async fn a_stopped_agent_may_end_its_turn_within_its_grace_and_is_killed_after() {
        let sink = Sink::new(|_| true);
        let limit = Duration::from_secs(30);
        let grace = Duration::from_millis(400);
        let stopped_by_reader = TurnEnd::Failed(Failure::new(
            AgentFailureCode::Stopped,
            "stopped by the reader",
        ));

        let (stop, heard) = Stop::channel();
        let listening = heard.clone();
        let polite = async move {
            listening.requested().await;
            TurnEnd::Failed(Failure::new(AgentFailureCode::Stopped, "cancelled"))
        };
        stop.send_replace(true);
        let started = std::time::Instant::now();
        assert_eq!(
            settle(polite, heard, &sink, limit, grace, Some(limit * 2)).await,
            stopped_by_reader
        );
        assert!(
            started.elapsed() < grace,
            "an agent that ends is not waited for"
        );

        let group = Group::default();
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "sleep 600"]);
        let mut deaf = crate::agent::process::Proc::spawn(
            command,
            false,
            &group,
            crate::agent::process::Stderr::Discard,
        )
        .unwrap();
        let (stop, heard) = Stop::channel();
        let ignoring = async move {
            deaf.next_line().await;
            TurnEnd::Completed { session_id: None }
        };
        stop.send_replace(true);
        let started = std::time::Instant::now();
        assert_eq!(
            settle(ignoring, heard, &sink, limit, grace, Some(limit * 2)).await,
            stopped_by_reader
        );
        assert!(started.elapsed() >= grace);
        assert!(
            group.is_empty(),
            "the agent that ignored the stop was killed"
        );
    }

    #[tokio::test]
    async fn editing_progress_outlives_the_original_turn_deadline() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            sink.send(AgentTurnEvent::ToolStarted {
                id: "save".into(),
                server: "papertok_reader".into(),
                tool: "editor_replace_text".into(),
                input: None,
            });
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.send(AgentTurnEvent::TextDelta {
                    text: "Translated a passage.".into(),
                });
            }
            TurnEnd::Completed { session_id: None }
        };
        assert_eq!(
            settle(
                work,
                stop,
                &sink,
                Duration::from_millis(200),
                Duration::ZERO,
                Some(Duration::from_secs(2))
            )
            .await,
            TurnEnd::Completed { session_id: None }
        );
    }

    #[tokio::test]
    async fn writing_a_long_editing_call_outlives_the_original_turn_deadline() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            // The call is shown only once it is whole; until then the agent is writing it.
            sink.working(true);
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.working(false);
            }
            TurnEnd::Completed { session_id: None }
        };
        assert_eq!(
            settle(
                work,
                stop,
                &sink,
                Duration::from_millis(200),
                Duration::ZERO,
                Some(Duration::from_secs(2))
            )
            .await,
            TurnEnd::Completed { session_id: None }
        );
    }

    #[tokio::test]
    async fn writing_a_call_that_edits_nothing_keeps_the_fixed_deadline() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.working(false);
            }
            TurnEnd::Completed { session_id: None }
        };
        let end = settle(
            work,
            stop,
            &sink,
            Duration::from_millis(200),
            Duration::ZERO,
            Some(Duration::from_secs(2)),
        )
        .await;
        assert!(matches!(
            end,
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::TimedOut,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn ordinary_answers_keep_the_fixed_deadline_even_with_editor_permission() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.send(AgentTurnEvent::TextDelta {
                    text: "Still answering.".into(),
                });
            }
            TurnEnd::Completed { session_id: None }
        };
        let end = settle(
            work,
            stop,
            &sink,
            Duration::from_millis(200),
            Duration::ZERO,
            Some(Duration::from_secs(2)),
        )
        .await;
        assert!(matches!(
            end,
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::TimedOut,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn heartbeats_do_not_keep_an_idle_editing_turn_alive() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            sink.send(AgentTurnEvent::ToolStarted {
                id: "save".into(),
                server: "papertok_reader".into(),
                tool: "editor_replace_text".into(),
                input: None,
            });
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.send(AgentTurnEvent::Usage { usage: vec![] });
                sink.send(AgentTurnEvent::TextDelta { text: " ".into() });
            }
            TurnEnd::Completed { session_id: None }
        };
        let end = settle(
            work,
            stop,
            &sink,
            Duration::from_millis(200),
            Duration::ZERO,
            Some(Duration::from_secs(2)),
        )
        .await;
        assert!(matches!(
            end,
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::TimedOut,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn an_active_editing_turn_still_stops_at_its_overall_limit() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        let work = async {
            sink.send(AgentTurnEvent::ToolStarted {
                id: "save".into(),
                server: "papertok_reader".into(),
                tool: "editor_replace_text".into(),
                input: None,
            });
            for index in 0..12 {
                tokio::time::sleep(Duration::from_millis(40)).await;
                sink.send(AgentTurnEvent::ToolCompleted {
                    id: format!("save-{index}"),
                    ok: true,
                    result: None,
                });
            }
            TurnEnd::Completed { session_id: None }
        };
        let end = settle(
            work,
            stop,
            &sink,
            Duration::from_millis(200),
            Duration::ZERO,
            Some(Duration::from_millis(300)),
        )
        .await;
        assert!(matches!(
            end,
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::TimedOut,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn continuous_progress_cannot_starve_the_absolute_cutoff() {
        let sink = Sink::new(|_| true);
        let (_keep, stop) = Stop::channel();
        sink.send(AgentTurnEvent::ToolStarted {
            id: "save".into(),
            server: "papertok_reader".into(),
            tool: "editor_replace_text".into(),
            input: None,
        });
        let work = std::future::poll_fn(|context| {
            sink.send(AgentTurnEvent::TextDelta {
                text: "More text".into(),
            });
            context.waker().wake_by_ref();
            std::task::Poll::<TurnEnd>::Pending
        });
        let end = tokio::time::timeout(
            Duration::from_secs(2),
            settle(
                work,
                stop,
                &sink,
                Duration::from_millis(100),
                Duration::ZERO,
                Some(Duration::from_millis(300)),
            ),
        )
        .await
        .expect("progress starved the cap");
        assert!(matches!(
            end,
            TurnEnd::Failed(Failure {
                code: AgentFailureCode::TimedOut,
                ..
            })
        ));
    }
}
