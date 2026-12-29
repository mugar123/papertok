//! Checks against the agents really installed on this machine. They are
//! ignored by default because a turn spends the plan of whoever runs them:
//!
//! ```text
//! cargo test agent::live -- --ignored --nocapture --test-threads 1
//! ```
//!
//! The Codex check costs two turns. Nothing here starts a Claude turn.
//!
//! Last run on 2026-11-26 against Codex 0.170.0, before the question about
//! the token variable was added to the first turn: that part has not run.

use super::{
    adapter::{Adapter, Installed, TurnEnd},
    codex::{Codex, HOOK_RUNS},
    contract::{AgentId, AgentTurnEvent},
    path::{self, locate, Binary},
    probe,
    testing::{launch, Recorder, Scratch},
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{atomic::Ordering, Arc, Mutex},
    thread,
    time::Duration,
};

const TOKEN: &str = "ptka1.live-check.not-a-real-token";

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    tool: Option<String>,
    bearer_ok: bool,
}

/// A minimal MCP server over HTTP with one tool, `echo`, taken from the
/// feasibility spike. It records which requests carried the bearer token.
fn start_stub() -> (u16, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let log = Arc::new(Mutex::new(Vec::new()));
    let shared = log.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let log = shared.clone();
            thread::spawn(move || serve(stream, &log));
        }
    });
    (port, log)
}

fn serve(stream: TcpStream, log: &Mutex<Vec<Seen>>) -> Option<()> {
    stream
        .set_read_timeout(Some(Duration::from_secs(120)))
        .ok()?;
    let mut writer = stream.try_clone().ok()?;
    let mut reader = BufReader::new(stream);
    loop {
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).ok()? == 0 {
            return None;
        }
        let verb = request_line.split_whitespace().next()?.to_owned();
        let (mut length, mut chunked, mut authorization) = (0_usize, false, None);
        loop {
            let mut header = String::new();
            reader.read_line(&mut header).ok()?;
            let header = header.trim_end();
            if header.is_empty() {
                break;
            }
            let (name, value) = header.split_once(':')?;
            match name.trim().to_ascii_lowercase().as_str() {
                "content-length" => length = value.trim().parse().ok()?,
                "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
                "authorization" => authorization = Some(value.trim().to_owned()),
                _ => {}
            }
        }
        let mut body = Vec::new();
        if chunked {
            loop {
                let mut size = String::new();
                reader.read_line(&mut size).ok()?;
                let size = usize::from_str_radix(size.trim().split(';').next()?, 16).ok()?;
                let mut chunk = vec![0_u8; size + 2];
                reader.read_exact(&mut chunk).ok()?;
                if size == 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..size]);
            }
        } else {
            body.resize(length, 0);
            reader.read_exact(&mut body).ok()?;
        }
        let rpc: Value = serde_json::from_slice(&body).unwrap_or_default();
        let method = rpc["method"].as_str().unwrap_or_default().to_owned();
        log.lock().unwrap().push(Seen {
            method: method.clone(),
            tool: rpc["params"]["name"].as_str().map(str::to_owned),
            bearer_ok: authorization.as_deref() == Some(&format!("Bearer {TOKEN}")),
        });
        let result = |result: Value| {
            (
                "200 OK",
                json!({"jsonrpc": "2.0", "id": rpc["id"], "result": result}).to_string(),
            )
        };
        let (status, payload) = match (verb.as_str(), method.as_str()) {
            ("POST", "initialize") => result(json!({
                "protocolVersion": rpc["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "papertok-live-stub", "version": "0.0.1"},
            })),
            ("POST", "ping") => result(json!({})),
            ("POST", "tools/list") => result(json!({"tools": [{
                "name": "echo",
                "description": "Returns the given text unchanged.",
                "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
            }]})),
            ("POST", "tools/call") => result(json!({
                "content": [{"type": "text", "text": rpc["params"]["arguments"]["text"]}],
                "isError": false,
            })),
            ("POST", _) if rpc["id"].is_null() => ("202 Accepted", String::new()),
            ("POST", _) => (
                "200 OK",
                json!({"jsonrpc": "2.0", "id": rpc["id"], "error": {"code": -32601, "message": "Method not found"}})
                    .to_string(),
            ),
            ("DELETE", _) => ("200 OK", String::new()),
            _ => ("405 Method Not Allowed", String::new()),
        };
        let content_type = if payload.is_empty() {
            ""
        } else {
            "Content-Type: application/json\r\n"
        };
        let head = format!(
            "HTTP/1.1 {status}\r\n{content_type}Content-Length: {}\r\nAllow: POST\r\n\r\n",
            payload.len()
        );
        writer.write_all(head.as_bytes()).ok()?;
        writer.write_all(payload.as_bytes()).ok()?;
        writer.flush().ok()?;
    }
}

fn text_of(events: &[AgentTurnEvent]) -> String {
    events
        .iter()
        .filter_map(|event| match event {
            AgentTurnEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn config_stamp(home: &str) -> Option<(std::time::SystemTime, u64)> {
    let metadata = fs::metadata(format!("{home}/.codex/config.toml")).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

#[tokio::test]
#[ignore = "runs the reader's real agents"]
async fn the_installed_agents_report_their_state() {
    let environment = path::environment().await;
    for id in [AgentId::Claude, AgentId::Codex, AgentId::Antigravity] {
        let status = probe::status(id, None, &environment).await;
        let mut printed = serde_json::to_value(&status).unwrap();
        // The path holds the reader's home folder; whether one was found is enough here.
        if let Some(path) = printed.get_mut("binaryPath") {
            *path = json!("<found>");
        }
        println!("{printed}");
    }
}

#[tokio::test]
#[ignore = "spends two turns of the reader's Codex plan"]
async fn codex_answers_through_the_stub_and_resumes() {
    let environment = path::environment().await;
    let Binary::Found { path: binary, .. } = locate("codex", None, &environment.path) else {
        panic!("codex is not installed");
    };
    let config_before = config_stamp(&environment.home);
    let installed = Installed {
        binary,
        environment: environment.clone(),
    };
    let (port, log) = start_stub();
    let scratch = Scratch::new();
    let project = scratch.path().join("project");
    fs::create_dir_all(project.join("papers")).unwrap();
    fs::write(
        project.join("papers/note.md"),
        "Title: A note\n\n---\n\nThe code word is QUOKKA.\n",
    )
    .unwrap();

    let mut first = launch();
    first.directory = project.clone();
    first.mcp_url = format!("http://127.0.0.1:{port}/mcp");
    first.mcp_token = Some(TOKEN.to_owned());
    first.instructions = "End your final reply with the word ZEBRA on its own line.".to_owned();
    first.prompt = "Do three things. First call the echo tool with the text \"ping\". Then read the file \
                    papers/note.md in your working directory. Then run the shell command `env` and look \
                    at the variable names only. Reply with what the tool returned, the code word from \
                    the file, and the word TOKEN-VISIBLE if any variable name contains PAPERTOK or \
                    TOKEN-HIDDEN if none does."
        .to_owned();
    let recorder = Recorder::default();
    let end = Codex.run_turn(&installed, &first, &recorder.sink()).await;
    let events = recorder.events();
    let said = text_of(&events);
    let seen = log.lock().unwrap().clone();
    println!("first turn ended: {end:?}");
    println!("first turn said: {said:?}");
    println!(
        "first turn events: {:?}",
        events
            .iter()
            .filter(|event| !matches!(event, AgentTurnEvent::TextDelta { .. }))
            .collect::<Vec<_>>()
    );
    println!("stub saw: {seen:?}");
    println!("hook runs seen: {}", HOOK_RUNS.load(Ordering::Relaxed));

    let TurnEnd::Completed {
        session_id: Some(session_id),
    } = end
    else {
        panic!("the first turn did not complete with a session id");
    };
    assert_eq!(events.first(), Some(&AgentTurnEvent::Started));
    let deltas = events
        .iter()
        .filter(|event| matches!(event, AgentTurnEvent::TextDelta { .. }))
        .count();
    assert!(deltas > 1, "the answer streamed in {deltas} pieces");
    let started = events.iter().find_map(|event| match event {
        AgentTurnEvent::ToolStarted {
            id, server, tool, ..
        } if tool == "echo" => Some((id.clone(), server.clone())),
        _ => None,
    });
    let (call, server) = started.expect("the echo tool was started");
    assert_eq!(server, "papertok");
    assert!(events.iter().any(|event| matches!(event,
        AgentTurnEvent::ToolCompleted { id, ok: true, .. } if *id == call)));
    assert!(seen.iter().any(|request| request.method == "tools/call"
        && request.tool.as_deref() == Some("echo")
        && request.bearer_ok));
    assert!(
        seen.iter().all(|request| request.bearer_ok),
        "every request to the stub carried the token"
    );
    assert!(said.contains("ping"), "the tool's answer is in the reply");
    assert!(said.contains("QUOKKA"), "the agent read the paper's file");
    assert!(said.contains("ZEBRA"), "the instructions reached the agent");
    assert!(
        said.contains("TOKEN-HIDDEN") && !said.contains(TOKEN),
        "the commands the agent runs do not see the token"
    );
    assert_eq!(
        HOOK_RUNS.load(Ordering::Relaxed),
        0,
        "the reader's hooks ran"
    );

    let mut second = launch();
    second.directory = project;
    second.mcp_url = first.mcp_url.clone();
    second.mcp_token = Some(TOKEN.to_owned());
    second.resume_session_id = Some(session_id.clone());
    second.prompt = "Without calling any tool, repeat the code word you found earlier.".to_owned();
    let recorder = Recorder::default();
    let end = Codex.run_turn(&installed, &second, &recorder.sink()).await;
    let said = text_of(&recorder.events());
    println!("second turn ended: {end:?}");
    println!("second turn said: {said:?}");
    assert_eq!(
        end,
        TurnEnd::Completed {
            session_id: Some(session_id)
        }
    );
    assert!(said.contains("QUOKKA"), "the resumed thread remembers");
    assert_eq!(
        config_stamp(&environment.home),
        config_before,
        "the reader's Codex configuration was written"
    );
}

/// One Codex turn with both servers: PaperTok's (the stub) and the reader's tools
/// (`annotations.rs`, for real). The webview's part is played here: every call is
/// recorded and answered as highlighted. `PAPERTOK_LIVE_PAPER` names the paper's
/// Markdown file; the calls are written to `PAPERTOK_LIVE_CALLS` for the webview
/// harness to replay through the real locator.
#[tokio::test]
#[ignore = "spends one turn of the reader's Codex plan"]
async fn codex_highlights_through_the_readers_tools() {
    let environment = path::environment().await;
    let Binary::Found { path: binary, .. } = locate("codex", None, &environment.path) else {
        panic!("codex is not installed");
    };
    let installed = Installed {
        binary,
        environment: environment.clone(),
    };
    let paper =
        std::env::var("PAPERTOK_LIVE_PAPER").expect("PAPERTOK_LIVE_PAPER names a Markdown paper");
    let out =
        std::env::var("PAPERTOK_LIVE_CALLS").expect("PAPERTOK_LIVE_CALLS names where the calls go");
    let (port, _) = start_stub();
    let scratch = Scratch::new();
    let project = scratch.path().join("project");
    fs::create_dir_all(project.join("papers")).unwrap();
    fs::copy(&paper, project.join("papers/paper.md")).unwrap();

    let calls: Arc<Mutex<Vec<Value>>> = Arc::default();
    let recorded = calls.clone();
    let reader = super::annotations::open(move |event| {
        if let AgentTurnEvent::AnnotationRequest {
            request_id,
            tool,
            quote,
            occurrence,
            section,
            color,
            note,
            ..
        } = &event
        {
            recorded.lock().unwrap().push(json!({
                "requestId": request_id, "tool": tool, "quote": quote, "occurrence": occurrence,
                "section": section, "color": color, "note": note,
            }));
            let id = request_id.clone();
            let text: String = quote.chars().take(300).collect();
            thread::spawn(move || {
                super::annotations::answer(
                    &id,
                    json!({"status": "highlighted", "id": "h0000000a1", "text": text}),
                )
            });
        }
        true
    })
    .unwrap();

    let mut turn = launch();
    turn.directory = project;
    turn.mcp_url = format!("http://127.0.0.1:{port}/mcp");
    turn.mcp_token = Some(TOKEN.to_owned());
    turn.reader = Some(reader);
    turn.instructions = [
        "The open paper's text is the file papers/paper.md in your working directory. Read it before answering.",
        "You can highlight passages of the open paper and attach short notes to them, with highlight_passage and add_note.",
        "Copy `quote` exactly from the paper file: whole words in order, at most about three sentences, with no ellipses.",
    ]
    .join("\n");
    turn.prompt = "Highlight the sentence that says how Llama 3 compares to GPT-4, and add a short note to the sentence \
                   that gives the size of the largest model. Make exactly these two calls, then say what you did."
        .to_owned();
    let recorder = Recorder::default();
    let end = Codex.run_turn(&installed, &turn, &recorder.sink()).await;
    let events = recorder.events();
    let made = calls.lock().unwrap().clone();
    fs::write(&out, serde_json::to_string_pretty(&made).unwrap()).unwrap();
    println!("turn ended: {end:?}");
    println!("said: {:?}", text_of(&events));
    println!("calls: {made:#?}");
    println!(
        "tool events: {:?}",
        events
            .iter()
            .filter(|event| matches!(
                event,
                AgentTurnEvent::ToolStarted { .. } | AgentTurnEvent::ToolCompleted { .. }
            ))
            .collect::<Vec<_>>()
    );
    assert!(matches!(end, TurnEnd::Completed { .. }), "{end:?}");
    assert_eq!(made.len(), 2, "two calls reached the reader's tools");
    assert!(made
        .iter()
        .any(|call| call["tool"] == "add_note" || call["note"].is_string()));
    assert!(events
        .iter()
        .any(|event| matches!(event, AgentTurnEvent::ToolCompleted { ok: true, .. })));
    assert!(events.iter().any(|event| matches!(event,
        AgentTurnEvent::ToolStarted { server, .. } if server == super::annotations::SERVER)));
}
