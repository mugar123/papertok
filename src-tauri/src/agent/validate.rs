//! Everything the webview sends is checked here, before a path is built or a
//! process is launched.

use super::contract::AgentTurnRequest;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub(crate) const INVALID_UID: &str = "agent/invalid-uid";
pub(crate) const INVALID_PROJECT: &str = "agent/invalid-project-id";
pub(crate) const INVALID_THREAD: &str = "agent/invalid-thread-id";
pub(crate) const INVALID_TURN: &str = "agent/invalid-turn-id";
pub(crate) const INVALID_NAME: &str = "agent/invalid-name";
pub(crate) const INVALID_PROMPT: &str = "agent/invalid-prompt";
pub(crate) const INVALID_INSTRUCTIONS: &str = "agent/invalid-instructions";
pub(crate) const INVALID_PAPER: &str = "agent/invalid-paper";
pub(crate) const INVALID_MCP_URL: &str = "agent/invalid-mcp-url";
pub(crate) const INVALID_MCP_TOKEN: &str = "agent/invalid-mcp-token";
pub(crate) const INVALID_MODEL: &str = "agent/invalid-model";
pub(crate) const INVALID_SESSION: &str = "agent/invalid-session-id";
pub(crate) const INVALID_ANNOTATIONS: &str = "agent/invalid-annotations";
pub(crate) const INVALID_ANSWER: &str = "agent/invalid-annotation-answer";

pub(crate) const NO_PROJECT_ID: &str = "none";

const PROMPT_CHARS: usize = 32_000;
const INSTRUCTIONS_CHARS: usize = 16_000;
const PAPER_MARKDOWN_CHARS: usize = 1_000_000;
const PAPER_KEY_CHARS: usize = 300;
const PAPER_TITLE_CHARS: usize = 1_000;
const TOKEN_CHARS: usize = 2_048;
const NAME_CHARS: usize = 80;
const PRODUCTION_MCP: &str = "https://api.papertok.app/mcp";

fn is_id_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}

/// `^[A-Za-z0-9_-]{1,128}$`: safe as one path component and as one argument.
pub(crate) fn is_id(value: &str) -> bool {
    (1..=128).contains(&value.len()) && value.bytes().all(is_id_byte)
}

fn within(value: &str, limit: usize) -> bool {
    value.len() <= limit || value.chars().count() <= limit
}

pub(crate) fn uid(value: &str) -> Result<(), &'static str> {
    is_id(value).then_some(()).ok_or(INVALID_UID)
}

/// macOS volumes usually fold case, so `NONE` would open the fixed project's
/// folder and slip past every check that compares the id with `none`.
pub(crate) fn project_id(value: &str) -> Result<(), &'static str> {
    let aliases_fixed = value != NO_PROJECT_ID && value.eq_ignore_ascii_case(NO_PROJECT_ID);
    (is_id(value) && !aliases_fixed)
        .then_some(())
        .ok_or(INVALID_PROJECT)
}

pub(crate) fn thread_id(value: &str) -> Result<(), &'static str> {
    is_id(value).then_some(()).ok_or(INVALID_THREAD)
}

pub(crate) fn turn_id(value: &str) -> Result<(), &'static str> {
    is_id(value).then_some(()).ok_or(INVALID_TURN)
}

pub(crate) fn name(value: &str) -> Result<String, &'static str> {
    let trimmed = value.trim();
    let length = trimmed.chars().count();
    if !(1..=NAME_CHARS).contains(&length) || trimmed.chars().any(char::is_control) {
        return Err(INVALID_NAME);
    }
    Ok(trimmed.to_owned())
}

/// One visible entry of a folder, named as the listing named it: never a
/// path, `.`, `..` or a hidden name. APFS allows 255 characters in a name.
pub(crate) fn document_name(value: &str) -> Result<(), &'static str> {
    let plain = (1..=255).contains(&value.chars().count())
        && !value.starts_with('.')
        && !value.contains(['/', '\0']);
    plain.then_some(()).ok_or(INVALID_NAME)
}

fn is_local_mcp(url: &str) -> bool {
    ["http://127.0.0.1:", "http://localhost:"]
        .iter()
        .filter_map(|origin| url.strip_prefix(origin)?.strip_suffix("/mcp"))
        .any(|port| {
            port.parse::<u16>()
                .is_ok_and(|number| number != 0 && number.to_string() == port)
        })
}

/// The agent token is only ever sent to PaperTok's own API. `allow_local`
/// opens the loopback addresses that development builds test against.
pub(crate) fn mcp_url(url: &str, allow_local: bool) -> Result<(), &'static str> {
    (url == PRODUCTION_MCP || (allow_local && is_local_mcp(url)))
        .then_some(())
        .ok_or(INVALID_MCP_URL)
}

/// `^ptka1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`, at most 2,048 characters.
pub(crate) fn mcp_token(token: &str) -> Result<(), &'static str> {
    let mut parts = token.split('.');
    let shaped = parts.next() == Some("ptka1")
        && parts.next().is_some_and(is_token_part)
        && parts.next().is_some_and(is_token_part)
        && parts.next().is_none();
    (shaped && token.len() <= TOKEN_CHARS)
        .then_some(())
        .ok_or(INVALID_MCP_TOKEN)
}

fn is_token_part(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(is_id_byte)
}

/// `^[A-Za-z0-9._:-]{1,64}$`. A leading `-` is refused as well: the value is
/// passed to a CLI as an argument and must never read as one of its flags.
pub(crate) fn model(value: &str) -> Result<(), &'static str> {
    let shaped = (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| is_id_byte(byte) || matches!(byte, b'.' | b':'));
    (shaped && !value.starts_with('-'))
        .then_some(())
        .ok_or(INVALID_MODEL)
}

pub(crate) fn session_id(value: &str) -> Result<(), &'static str> {
    (is_id(value) && !value.starts_with('-'))
        .then_some(())
        .ok_or(INVALID_SESSION)
}

pub(crate) fn turn_request(
    request: &AgentTurnRequest,
    allow_local: bool,
) -> Result<(), &'static str> {
    uid(&request.uid)?;
    project_id(&request.project_id)?;
    thread_id(&request.thread_id)?;
    // A NUL cannot be part of a process argument, which is where Claude takes both.
    let prompt = &request.prompt;
    if prompt.trim().is_empty() || prompt.contains('\0') || !within(prompt, PROMPT_CHARS) {
        return Err(INVALID_PROMPT);
    }
    let instructions = &request.instructions;
    if instructions.contains('\0') || !within(instructions, INSTRUCTIONS_CHARS) {
        return Err(INVALID_INSTRUCTIONS);
    }
    if let Some(paper) = &request.paper {
        if paper.key.is_empty()
            || !within(&paper.key, PAPER_KEY_CHARS)
            || !within(&paper.title, PAPER_TITLE_CHARS)
            || !within(&paper.markdown, PAPER_MARKDOWN_CHARS)
            || paper.source_id.as_ref().is_some_and(|id| {
                !request.editor || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit())
            })
            || paper
                .reader_source
                .as_ref()
                .is_some_and(|source| !request.editor || source.check().is_err())
            || paper
                .arxiv_id
                .as_ref()
                .is_some_and(|id| id.is_empty() || id.contains('\0') || !within(id, 256))
        {
            return Err(INVALID_PAPER);
        }
    }
    mcp_url(&request.mcp.url, allow_local)?;
    if let Some(token) = &request.mcp.token {
        mcp_token(token)?;
    }
    if let Some(value) = &request.model {
        model(value)?;
    }
    if let Some(value) = &request.resume_session_id {
        session_id(value)?;
    }
    // The reader's tools highlight the text the reader sees: there must be one.
    if request.annotations && !request.paper.as_ref().is_some_and(|paper| paper.full_text) {
        return Err(INVALID_ANNOTATIONS);
    }
    if request.editor && request.paper.is_none() {
        return Err(INVALID_PAPER);
    }
    if let Some(quote) = &request.note_quote {
        if quote.trim().is_empty()
            || quote.contains('\0')
            || !within(quote, 10_000)
            || request.editor
            || request.annotations
            || request.resume_session_id.is_some()
            || request.mcp.token.is_some()
            || !request.paper.as_ref().is_some_and(|paper| {
                paper.full_text && paper.source_id.is_none() && paper.reader_source.is_none()
            })
        {
            return Err(INVALID_ANNOTATIONS);
        }
    }
    Ok(())
}

pub(crate) fn request_id(value: &str) -> Result<(), &'static str> {
    is_id(value).then_some(()).ok_or(INVALID_ANSWER)
}

const ANSWER_STATUSES: [&str; 16] = [
    "highlighted",
    "not_ready",
    "stopped",
    "not_saved",
    "quote_not_found",
    "outside_text",
    "ambiguous",
    "too_short",
    "too_long",
    "already_highlighted",
    "limit_reached",
    "paper_full",
    "paper_closed",
    "not_full_text",
    "offline",
    "disabled",
];
const ANSWER_TEXT_CHARS: usize = 400;
const ANSWER_CANDIDATES: usize = 5;
const ANSWER_PDF_LINES: usize = 40;

fn answer_text(value: &Value, limit: usize) -> Result<Option<String>, &'static str> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) if within(text, limit) && !text.contains('\0') => {
            Ok(Some(text.clone()))
        }
        _ => Err(INVALID_ANSWER),
    }
}

fn answer_count(value: &Value) -> Result<Option<u64>, &'static str> {
    match value {
        Value::Null => Ok(None),
        value => value
            .as_u64()
            .filter(|count| *count <= 100_000)
            .map(Some)
            .ok_or(INVALID_ANSWER),
    }
}

/// The webview's answer to one of the reader's tools, rebuilt from the fields
/// the agent may read: the answer goes back to it, and a field that is not
/// here could carry anything the page held.
pub(crate) fn annotation_answer(answer: &Value) -> Result<Value, &'static str> {
    let status = answer["status"]
        .as_str()
        .filter(|status| ANSWER_STATUSES.contains(status))
        .ok_or(INVALID_ANSWER)?;
    let mut clean = Map::new();
    clean.insert("status".to_owned(), json!(status));
    for (field, limit) in [
        ("id", 64),
        ("section", 200),
        ("text", ANSWER_TEXT_CHARS),
        ("message", ANSWER_TEXT_CHARS),
    ] {
        if let Some(text) = answer_text(&answer[field], limit)? {
            clean.insert(field.to_owned(), json!(text));
        }
    }
    if let Some(matches) = answer_count(&answer["matches"])? {
        clean.insert("matches".to_owned(), json!(matches));
    }
    if let Some(candidates) = answer.get("candidates").filter(|value| !value.is_null()) {
        let list = candidates
            .as_array()
            .filter(|list| list.len() <= ANSWER_CANDIDATES)
            .ok_or(INVALID_ANSWER)?;
        let mut kept = Vec::with_capacity(list.len());
        for candidate in list {
            let mut entry = Map::new();
            if let Some(occurrence) = answer_count(&candidate["occurrence"])? {
                entry.insert("occurrence".to_owned(), json!(occurrence));
            }
            for (field, limit) in [("section", 200), ("text", ANSWER_TEXT_CHARS)] {
                if let Some(text) = answer_text(&candidate[field], limit)? {
                    entry.insert(field.to_owned(), json!(text));
                }
            }
            kept.push(Value::Object(entry));
        }
        clean.insert("candidates".to_owned(), Value::Array(kept));
    }
    if let Some(lines) = answer.get("pdfLines").filter(|value| !value.is_null()) {
        let list = lines
            .as_array()
            .filter(|list| list.len() <= ANSWER_PDF_LINES)
            .ok_or(INVALID_ANSWER)?;
        let mut kept = Vec::with_capacity(list.len());
        for line in list {
            kept.push(json!(
                answer_text(line, ANSWER_TEXT_CHARS)?.ok_or(INVALID_ANSWER)?
            ));
        }
        clean.insert("pdfLines".to_owned(), Value::Array(kept));
    }
    Ok(Value::Object(clean))
}

/// A paper key is free text from a route. It names its file through a readable
/// slug and a hash of the whole key, and is never joined to a path itself.
pub(crate) fn paper_file_name(key: &str) -> String {
    let slug: String = key
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' {
                character
            } else {
                '-'
            }
        })
        .take(60)
        .collect();
    let slug = slug.trim_matches('-');
    let digest = Sha256::digest(key.as_bytes());
    let hash: String = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let stem = if slug.is_empty() { "paper" } else { slug };
    format!("{stem}-{hash}.md")
}

pub(crate) fn is_paper_file_name(name: &str) -> bool {
    let Some((slug, digest)) = name
        .strip_suffix(".md")
        .and_then(|stem| stem.rsplit_once('-'))
    else {
        return false;
    };
    !slug.is_empty()
        && slug.len() <= 60
        && slug.trim_matches('-') == slug
        && slug.bytes().all(is_id_byte)
        && digest.len() == 16
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn request(change: impl FnOnce(&mut Value)) -> AgentTurnRequest {
        let mut value = json!({
            "uid": "Zx9_user-1",
            "projectId": "none",
            "threadId": "thread_1",
            "agent": "claude",
            "prompt": "What is the main result?",
            "instructions": "Answer from the paper.",
            "mcp": {"url": "https://api.papertok.app/mcp", "token": "ptka1.abc-DEF_1.sig_2"},
            "paper": {"key": "arxiv:2401.12345", "title": "A title", "fullText": true, "markdown": "# A title"},
            "model": "claude-fable-5-2",
            "resumeSessionId": "8de6945f-70a6-4f62-acaf-6be11089ed38"
        });
        change(&mut value);
        serde_json::from_value(value).unwrap()
    }

    fn rejection(change: impl FnOnce(&mut Value)) -> Option<&'static str> {
        turn_request(&request(change), false).err()
    }

    #[test]
    fn a_turn_may_annotate_only_a_paper_whose_text_the_reader_sees() {
        assert_eq!(rejection(|value| value["annotations"] = json!(true)), None);
        assert_eq!(
            rejection(|value| {
                value["annotations"] = json!(true);
                value["paper"]["fullText"] = json!(false);
            }),
            Some(INVALID_ANNOTATIONS)
        );
        assert_eq!(
            rejection(|value| {
                value["annotations"] = json!(true);
                value.as_object_mut().unwrap().remove("paper");
            }),
            Some(INVALID_ANNOTATIONS)
        );
        assert!(!request(|_| {}).annotations);
    }

    #[test]
    fn location_suggestions_need_a_fresh_read_only_question_about_the_papers_text() {
        let question = |v: &mut Value| {
            v["noteQuote"] = json!("The light pulse");
            v["resumeSessionId"] = Value::Null;
            v["mcp"]["token"] = Value::Null;
        };
        assert_eq!(rejection(question), None);
        assert_eq!(
            rejection(|v| {
                question(v);
                v["noteQuote"] = json!("μ".repeat(10_000));
            }),
            None
        );
        for invalid in [json!("  "), json!("a\0b"), json!("μ".repeat(10_001))] {
            assert_eq!(
                rejection(|v| {
                    question(v);
                    v["noteQuote"] = invalid;
                }),
                Some(INVALID_ANNOTATIONS)
            );
        }
        for (path, value) in [
            ("/annotations", json!(true)),
            ("/editor", json!(true)),
            ("/resumeSessionId", json!("earlier")),
            ("/mcp/token", json!("ptka1.abc-DEF_1.sig_2")),
            ("/paper", Value::Null),
            ("/paper/fullText", json!(false)),
            ("/paper/sourceId", json!("a".repeat(64))),
            ("/paper/readerSource", reader_source()),
        ] {
            let rejected = rejection(|v| {
                question(v);
                let (parent, field) = path.rsplit_once('/').unwrap();
                v.pointer_mut(parent).unwrap()[field] = value;
            });
            assert!(rejected.is_some(), "{path}");
        }
    }

    #[test]
    fn editor_tools_require_a_paper_but_not_its_extracted_full_text() {
        assert_eq!(
            rejection(|value| {
                value["editor"] = json!(true);
                value["paper"]["fullText"] = json!(false);
            }),
            None
        );
        assert_eq!(
            rejection(|value| {
                value["editor"] = json!(true);
                value["paper"] = Value::Null;
            }),
            Some(INVALID_PAPER)
        );
        assert_eq!(
            rejection(|value| {
                value["paper"]["arxivId"] = json!("x".repeat(257));
            }),
            Some(INVALID_PAPER)
        );
    }

    #[test]
    fn an_annotation_answer_keeps_only_the_fields_the_agent_may_read() {
        let answer = json!({
            "status": "ambiguous",
            "matches": 3,
            "message": "These words appear 3 times.",
            "candidates": [{"occurrence": 1, "section": "2 Method", "text": "the words", "uid": "Zx9"}],
            "uid": "Zx9_user-1",
        });
        assert_eq!(
            annotation_answer(&answer),
            Ok(json!({
                "status": "ambiguous",
                "matches": 3,
                "message": "These words appear 3 times.",
                "candidates": [{"occurrence": 1, "section": "2 Method", "text": "the words"}],
            }))
        );
        let highlighted = json!({"status": "highlighted", "id": "h1a2b", "section": "4 Results", "text": "accuracy rose"});
        assert_eq!(annotation_answer(&highlighted), Ok(highlighted.clone()));
        let unclear =
            json!({"status": "highlighted", "id": "h1", "pdfLines": ["41\twhere the bound"]});
        assert_eq!(annotation_answer(&unclear), Ok(unclear.clone()));
        for lines in [json!("41"), json!([41]), json!(vec!["a"; 41])] {
            assert!(
                annotation_answer(&json!({"status": "highlighted", "pdfLines": lines})).is_err()
            );
        }
        for bad in [
            json!({}),
            json!({"status": "deleted"}),
            json!({"status": "highlighted", "text": "a".repeat(401)}),
            json!({"status": "highlighted", "id": 7}),
            json!({"status": "ambiguous", "candidates": vec![json!({}); 6]}),
            json!({"status": "ambiguous", "matches": -1}),
        ] {
            assert_eq!(annotation_answer(&bad), Err(INVALID_ANSWER), "{bad}");
        }
        assert_eq!(request_id("aB3_-x"), Ok(()));
        assert_eq!(request_id("../x"), Err(INVALID_ANSWER));
    }

    #[test]
    fn a_well_formed_request_passes_with_and_without_its_optional_parts() {
        assert_eq!(rejection(|_| {}), None);
        assert_eq!(
            rejection(|value| {
                for optional in ["paper", "model", "resumeSessionId"] {
                    value.as_object_mut().unwrap().remove(optional);
                }
                value["mcp"].as_object_mut().unwrap().remove("token");
                value["instructions"] = json!("");
            }),
            None
        );
    }

    #[test]
    fn ids_that_could_leave_their_folder_are_rejected() {
        let long = "a".repeat(129);
        for bad in ["", "..", "a/b", "a.b", "a b", "ñ", "a\0", long.as_str()] {
            assert_eq!(rejection(|v| v["uid"] = json!(bad)), Some(INVALID_UID));
            assert_eq!(
                rejection(|v| v["projectId"] = json!(bad)),
                Some(INVALID_PROJECT)
            );
            assert_eq!(
                rejection(|v| v["threadId"] = json!(bad)),
                Some(INVALID_THREAD)
            );
        }
        assert_eq!(rejection(|v| v["uid"] = json!("a".repeat(128))), None);
        for alias in ["NONE", "None", "nOnE"] {
            assert_eq!(project_id(alias), Err(INVALID_PROJECT));
        }
        assert_eq!(project_id("none"), Ok(()));
        assert_eq!(project_id("nonexistent"), Ok(()));
    }

    #[test]
    fn prompts_and_instructions_are_bounded_in_characters() {
        assert_eq!(rejection(|v| v["prompt"] = json!("")), Some(INVALID_PROMPT));
        assert_eq!(
            rejection(|v| v["prompt"] = json!(" \n\t")),
            Some(INVALID_PROMPT)
        );
        assert_eq!(
            rejection(|v| v["prompt"] = json!("a\u{0}b")),
            Some(INVALID_PROMPT)
        );
        assert_eq!(
            rejection(|v| v["instructions"] = json!("a\u{0}b")),
            Some(INVALID_INSTRUCTIONS)
        );
        assert_eq!(rejection(|v| v["prompt"] = json!("é".repeat(32_000))), None);
        assert_eq!(
            rejection(|v| v["prompt"] = json!("é".repeat(32_001))),
            Some(INVALID_PROMPT)
        );
        assert_eq!(
            rejection(|v| v["instructions"] = json!("é".repeat(16_000))),
            None
        );
        assert_eq!(
            rejection(|v| v["instructions"] = json!("x".repeat(16_001))),
            Some(INVALID_INSTRUCTIONS)
        );
    }

    #[test]
    fn the_paper_is_bounded() {
        assert_eq!(
            rejection(|v| v["paper"]["markdown"] = json!("é".repeat(1_000_000))),
            None
        );
        assert_eq!(
            rejection(|v| v["paper"]["markdown"] = json!("x".repeat(1_000_001))),
            Some(INVALID_PAPER)
        );
        assert_eq!(
            rejection(|v| v["paper"]["key"] = json!("k".repeat(300))),
            None
        );
        assert_eq!(
            rejection(|v| v["paper"]["key"] = json!("k".repeat(301))),
            Some(INVALID_PAPER)
        );
        assert_eq!(
            rejection(|v| v["paper"]["key"] = json!("")),
            Some(INVALID_PAPER)
        );
        assert_eq!(
            rejection(|v| v["paper"]["title"] = json!("t".repeat(1_001))),
            Some(INVALID_PAPER)
        );
    }

    fn reader_source() -> Value {
        json!({
            "tex": "Text",
            "assets": [{"path": "figure-1.png", "src": "data:image/png;base64,iVBORw0KGgo="}],
            "figures": [{"path": "figure-4", "url": "https://arxiv.org/html/2401.12345v1/x1.png"}],
            "expectedBase": {"original": null},
        })
    }

    #[test]
    fn the_readers_latex_is_bounded_and_only_for_an_editor_turn() {
        let refused = |editor: bool, change: &dyn Fn(&mut Value)| {
            let mut source = reader_source();
            change(&mut source);
            rejection(|value| {
                value["editor"] = json!(editor);
                value["paper"]["readerSource"] = source;
            })
        };
        let accepted: [&dyn Fn(&mut Value); 4] = [
            &|_| {},
            &|source| source["tex"] = json!("é".repeat(4 * 1024 * 1024)),
            &|source| source["expectedBase"] = json!({"saved": "a".repeat(64)}),
            // A newer webview can say more than this version of the app reads.
            &|source| source["later"] = json!(true),
        ];
        for change in accepted {
            assert_eq!(refused(true, change), None);
            assert_eq!(refused(false, change), Some(INVALID_PAPER));
        }
        let asset = |path: &str, src: String| json!([{"path": path, "src": src}]);
        let png = |data: &str| format!("data:image/png;base64,{data}");
        for (field, value) in [
            ("tex", json!("")),
            ("tex", json!("a\0b")),
            ("tex", json!("é".repeat(4 * 1024 * 1024) + "x")),
            ("assets", asset("../figure-2.png", png("AAAA"))),
            ("assets", asset("figure-4.png", png("AAAA"))),
            ("assets", asset("figure-2.jpg", png("AAAA"))),
            (
                "assets",
                asset("figure-2.svg", "data:image/svg+xml;base64,AAAA".into()),
            ),
            (
                "assets",
                asset("figure-2.png", "https://example.com/x.png".into()),
            ),
            (
                "assets",
                asset("figure-2.png", png(&"A".repeat(23 * 1024 * 1024))),
            ),
            (
                "figures",
                json!([{"path": "figure-4.png", "url": "https://example.com/x"}]),
            ),
            (
                "figures",
                json!([{"path": "figure-4", "url": "file:///etc/passwd"}]),
            ),
            (
                "figures",
                json!([{"path": "figure-4", "url": format!("https://e.com/{}", "x".repeat(8192))}]),
            ),
            ("expectedBase", json!({"saved": "../x"})),
        ] {
            assert_eq!(
                refused(true, &|source| source[field] = value.clone()),
                Some(INVALID_PAPER),
                "{field}"
            );
        }
        let many: Vec<Value> = (1..=5000)
            .map(|n| json!({"path": format!("figure-{n}"), "url": "https://example.com/x"}))
            .collect();
        assert_eq!(
            refused(true, &|source| {
                source["assets"] = json!([]);
                source["figures"] = json!(many);
            }),
            Some(INVALID_PAPER)
        );
    }

    #[test]
    fn only_papertoks_own_mcp_address_is_accepted() {
        for bad in [
            "https://api.papertok.app/mcp/",
            "https://api.papertok.app/mcp?x=1",
            "https://api.papertok.app/mcp#x",
            "http://api.papertok.app/mcp",
            "https://api.papertok.app.evil.example/mcp",
            "https://evil.example/https://api.papertok.app/mcp",
            "https://user@api.papertok.app/mcp",
            "https://API.papertok.app/mcp",
            "http://127.0.0.1:8787/mcp",
            "http://localhost:8787/mcp",
            "",
        ] {
            assert_eq!(
                rejection(|v| v["mcp"]["url"] = json!(bad)),
                Some(INVALID_MCP_URL),
                "{bad}"
            );
        }
    }

    #[test]
    fn development_builds_also_accept_a_loopback_port() {
        for good in [
            "https://api.papertok.app/mcp",
            "http://127.0.0.1:8787/mcp",
            "http://localhost:1/mcp",
            "http://127.0.0.1:65535/mcp",
        ] {
            assert_eq!(mcp_url(good, true), Ok(()), "{good}");
        }
        for bad in [
            "http://127.0.0.1/mcp",
            "http://127.0.0.1:/mcp",
            "http://127.0.0.1:0/mcp",
            "http://127.0.0.1:65536/mcp",
            "http://127.0.0.1:08787/mcp",
            "http://127.0.0.1:+80/mcp",
            "http://127.0.0.1:80@evil.example/mcp",
            "http://127.0.0.1:80/x/mcp",
            "http://127.0.0.1:80/mcp/",
            "https://127.0.0.1:80/mcp",
            "http://127.0.0.2:80/mcp",
            "http://localhost.evil.example:80/mcp",
        ] {
            assert_eq!(mcp_url(bad, true), Err(INVALID_MCP_URL), "{bad}");
        }
    }

    #[test]
    fn the_token_must_have_the_agent_token_shape() {
        let longest = format!("ptka1.{}.s", "a".repeat(2_048 - 8));
        assert_eq!(longest.len(), 2_048);
        assert_eq!(mcp_token(&longest), Ok(()));
        let too_long = format!("ptka1.{}.s", "a".repeat(2_048 - 7));
        for bad in [
            "",
            "ptka1",
            "ptka1.a",
            "ptka1..b",
            "ptka1.a.",
            "ptka1.a.b.c",
            "ptka2.a.b",
            "Bearer ptka1.a.b",
            "ptka1.a.b ",
            "ptka1.a+.b",
            "ptka1.a.b\n",
            too_long.as_str(),
        ] {
            assert_eq!(
                rejection(|v| v["mcp"]["token"] = json!(bad)),
                Some(INVALID_MCP_TOKEN),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_model_or_session_can_never_read_as_a_flag() {
        for good in ["opus", "gpt-6.2-astra", "claude-fable-5-2", "a:b_c.d"] {
            assert_eq!(model(good), Ok(()), "{good}");
        }
        let long = "m".repeat(65);
        for bad in ["", "--help", "-m", "a b", "a/b", "a\"b", long.as_str()] {
            assert_eq!(
                rejection(|v| v["model"] = json!(bad)),
                Some(INVALID_MODEL),
                "{bad}"
            );
        }
        for bad in ["", "--continue", "a b", "a.b", "../x"] {
            assert_eq!(
                rejection(|v| v["resumeSessionId"] = json!(bad)),
                Some(INVALID_SESSION),
                "{bad}"
            );
        }
    }

    #[test]
    fn names_are_trimmed_and_bounded() {
        assert_eq!(name("  Thesis notes \n").as_deref(), Ok("Thesis notes"));
        assert_eq!(name(&"é".repeat(80)).map(|n| n.chars().count()), Ok(80));
        for bad in ["", "   ", "a\nb", "a\u{0}b", "a\u{7f}b", "a\u{85}b"] {
            assert_eq!(name(bad), Err(INVALID_NAME), "{bad:?}");
        }
        assert_eq!(name(&"x".repeat(81)), Err(INVALID_NAME));
    }

    #[test]
    fn a_paper_key_becomes_one_plain_file_name() {
        assert_eq!(
            paper_file_name("arxiv:2401.12345"),
            "arxiv-2401-12345-020a58fa6ba0c89e.md"
        );
        let hostile = [
            "../../etc/passwd",
            "/absolute",
            "..",
            ".",
            "",
            "a\0b",
            "-rf",
            "name\nline",
            "é/ü",
        ];
        for key in hostile {
            let file = paper_file_name(key);
            let stem = file.strip_suffix(".md").unwrap();
            assert!(
                stem.bytes().all(is_id_byte) && !stem.starts_with('-'),
                "{key:?} -> {file}"
            );
        }
        assert_ne!(paper_file_name("a/b"), paper_file_name("a:b"));
        assert_ne!(paper_file_name("ABC"), paper_file_name("abc"));
        assert!(paper_file_name(&"k".repeat(300)).len() <= 60 + 1 + 16 + 3);
    }
}
