//! The shapes shared with the webview. `src/models/agent-bridge.ts` is the
//! other half: change both together.

use crate::editor::reader_staging::ReaderSource;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentId {
    Claude,
    Codex,
    Antigravity,
}

/// `checking` exists only in the webview, so it has no variant here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentState {
    Ready,
    SignedOut,
    NotInstalled,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentUsageWindow {
    pub(crate) kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) window_minutes: Option<u64>,
    pub(crate) used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) resets_at: Option<String>,
}

/// An agent that reports no usage is not an agent at zero usage, and neither
/// is one that was not asked: the three stay apart on the wire as an absent
/// field, `null` and a list.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum UsageReport {
    Unknown,
    NotReported,
    Windows(Vec<AgentUsageWindow>),
}

impl UsageReport {
    fn is_unknown(&self) -> bool {
        matches!(self, Self::Unknown)
    }
}

impl Serialize for UsageReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Unknown | Self::NotReported => serializer.serialize_none(),
            Self::Windows(windows) => windows.serialize(serializer),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentStatus {
    pub(crate) id: AgentId,
    pub(crate) state: AgentState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) plan: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) binary_path: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) binary_overridden: bool,
    #[serde(skip_serializing_if = "UsageReport::is_unknown")]
    pub(crate) usage: UsageReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) sign_in_command: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error_code: Option<&'static str>,
    /// The models the reader can pick, in the agent's own order. Empty while unknown.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) models: Vec<AgentModel>,
}

/// A model an agent offers: `id` is what the turn passes as `model`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentModel {
    pub(crate) id: String,
    pub(crate) name: String,
    /// The one the agent answers with when the turn names none.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) is_default: bool,
}

impl AgentStatus {
    pub(crate) fn new(id: AgentId, state: AgentState) -> Self {
        Self {
            id,
            state,
            version: None,
            plan: None,
            binary_path: None,
            binary_overridden: false,
            usage: UsageReport::Unknown,
            sign_in_command: None,
            error_code: None,
            models: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct AgentsSnapshot {
    pub(crate) agents: Vec<AgentStatus>,
}

pub(crate) type BinaryOverrides = HashMap<AgentId, String>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentPaperContext {
    pub(crate) key: String,
    pub(crate) title: String,
    pub(crate) arxiv_id: Option<String>,
    pub(crate) full_text: bool,
    pub(crate) markdown: String,
    /// LaTeX of the complete text, staged when the paper has no source of its own.
    #[serde(default)]
    pub(crate) reader_source: Option<ReaderSource>,
    /// A generated project belongs to one saved version, even if the user switches tabs.
    pub(crate) source_id: Option<String>,
}

// No `Debug` on anything that carries the token: it must not reach a log by accident.
#[derive(Deserialize)]
pub(crate) struct AgentMcpAccess {
    pub(crate) url: String,
    pub(crate) token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentTurnRequest {
    pub(crate) uid: String,
    pub(crate) project_id: String,
    pub(crate) thread_id: String,
    pub(crate) agent: AgentId,
    pub(crate) model: Option<String>,
    pub(crate) prompt: String,
    pub(crate) instructions: String,
    pub(crate) mcp: AgentMcpAccess,
    pub(crate) paper: Option<AgentPaperContext>,
    pub(crate) resume_session_id: Option<String>,
    #[serde(default)]
    pub(crate) binary_overrides: BinaryOverrides,
    /// The turn may highlight and annotate the open paper (`annotations.rs`).
    #[serde(default)]
    pub(crate) annotations: bool,
    #[serde(default)]
    pub(crate) editor: bool,
    /// The selected words of a read-only explanation. The reader decides whether to save it.
    #[serde(default)]
    pub(crate) note_quote: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentFailureCode {
    NotInstalled,
    SignedOut,
    UsageLimit,
    McpUnavailable,
    Stopped,
    TimedOut,
    /// The agent cannot answer with the model the turn named.
    ModelUnsupported,
    AgentError,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum AgentTurnEvent {
    Started,
    TextDelta {
        text: String,
    },
    ToolStarted {
        id: String,
        server: String,
        tool: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
    },
    ToolCompleted {
        id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
    },
    Usage {
        usage: Vec<AgentUsageWindow>,
    },
    /// The editor supplied the range. The agent only confirmed the passage.
    NoteLocation {
        path: String,
        expected_revision: String,
        start_utf16: usize,
        end_utf16: usize,
    },
    /// The agent asked to highlight a passage of the open paper. The webview
    /// answers with `agent_answer_annotation`, naming `request_id`.
    AnnotationRequest {
        request_id: String,
        tool: String,
        quote: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurrence: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        section: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pdf_first_line: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pdf_last_line: Option<u64>,
    },
    Completed {
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    Failed {
        code: AgentFailureCode,
        #[serde(skip_serializing_if = "Option::is_none")]
        resets_at: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnStarted {
    pub(crate) turn_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentProject {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) editable: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentThreadSummary {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) agent: AgentId,
    pub(crate) updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) paper_key: Option<String>,
    /// The thread's last answer offered a version for the Reader that still waits for the
    /// reader's choice. The panel decides it from `messages`; absent when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) pending_reader_offer: bool,
}

/// `messages` belongs to the panel: it is stored and returned without being read.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentThread {
    #[serde(flatten)]
    pub(crate) summary: AgentThreadSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session_id: Option<String>,
    pub(crate) messages: Vec<Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentDocumentKind {
    File,
    Folder,
}

/// One entry at the top of a project's `documents/` folder.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentDocument {
    pub(crate) name: String,
    pub(crate) kind: AgentDocumentKind,
    /// A file's size; for a folder, the total of the regular files in it. Absent,
    /// with `files`, for a folder the listing ran out of entries to count.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) bytes: Option<u64>,
    /// For a folder, how many regular files it holds. Absent for a file, and for
    /// a folder the listing ran out of entries to count.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) files: Option<u64>,
    pub(crate) modified_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentProjectDocuments {
    /// The project's folder, which holds `documents/`.
    pub(crate) directory: String,
    pub(crate) documents: Vec<AgentDocument>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentDocumentsAdded {
    #[serde(flatten)]
    pub(crate) listing: AgentProjectDocuments,
    pub(crate) cancelled: bool,
    /// The names the picked items took in `documents/`.
    pub(crate) added: Vec<String>,
    /// Hidden entries and links that were left out.
    pub(crate) skipped: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn wire<T: Serialize>(value: &T) -> String {
        serde_json::to_string(value).unwrap()
    }

    #[test]
    fn every_turn_event_has_the_contract_shape() {
        let window = AgentUsageWindow {
            kind: "weekly".into(),
            window_minutes: Some(10080),
            used_percent: 68.0,
            resets_at: Some("2026-12-02T08:19:10Z".into()),
        };
        let cases = [
            (AgentTurnEvent::Started, r#"{"type":"started"}"#),
            (
                AgentTurnEvent::TextDelta { text: "Hi".into() },
                r#"{"type":"text_delta","text":"Hi"}"#,
            ),
            (
                AgentTurnEvent::ToolStarted {
                    id: "t1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: Some(json!({"query": "graphene"})),
                },
                r#"{"type":"tool_started","id":"t1","server":"papertok","tool":"search_papers","input":{"query":"graphene"}}"#,
            ),
            (
                AgentTurnEvent::ToolStarted {
                    id: "t1".into(),
                    server: "papertok".into(),
                    tool: "search_papers".into(),
                    input: None,
                },
                r#"{"type":"tool_started","id":"t1","server":"papertok","tool":"search_papers"}"#,
            ),
            (
                AgentTurnEvent::ToolCompleted {
                    id: "t1".into(),
                    ok: true,
                    result: Some(json!([{"text": "ok", "type": "text"}])),
                },
                r#"{"type":"tool_completed","id":"t1","ok":true,"result":[{"text":"ok","type":"text"}]}"#,
            ),
            (
                AgentTurnEvent::ToolCompleted {
                    id: "t1".into(),
                    ok: false,
                    result: None,
                },
                r#"{"type":"tool_completed","id":"t1","ok":false}"#,
            ),
            (
                AgentTurnEvent::Usage {
                    usage: vec![window],
                },
                r#"{"type":"usage","usage":[{"kind":"weekly","windowMinutes":10080,"usedPercent":68.0,"resetsAt":"2026-12-02T08:19:10Z"}]}"#,
            ),
            (
                AgentTurnEvent::Completed {
                    session_id: Some("s1".into()),
                },
                r#"{"type":"completed","sessionId":"s1"}"#,
            ),
            (
                AgentTurnEvent::Completed { session_id: None },
                r#"{"type":"completed"}"#,
            ),
            (
                AgentTurnEvent::Failed {
                    code: AgentFailureCode::UsageLimit,
                    resets_at: Some("2026-11-27T19:00:00Z".into()),
                    detail: Some("weekly".into()),
                },
                r#"{"type":"failed","code":"usage_limit","resetsAt":"2026-11-27T19:00:00Z","detail":"weekly"}"#,
            ),
            (
                AgentTurnEvent::Failed {
                    code: AgentFailureCode::Stopped,
                    resets_at: None,
                    detail: None,
                },
                r#"{"type":"failed","code":"stopped"}"#,
            ),
        ];
        for (event, expected) in cases {
            assert_eq!(wire(&event), expected);
        }
    }

    #[test]
    fn failure_codes_and_states_are_snake_case() {
        let codes = [
            (AgentFailureCode::NotInstalled, "not_installed"),
            (AgentFailureCode::SignedOut, "signed_out"),
            (AgentFailureCode::UsageLimit, "usage_limit"),
            (AgentFailureCode::McpUnavailable, "mcp_unavailable"),
            (AgentFailureCode::Stopped, "stopped"),
            (AgentFailureCode::TimedOut, "timed_out"),
            (AgentFailureCode::ModelUnsupported, "model_unsupported"),
            (AgentFailureCode::AgentError, "agent_error"),
        ];
        for (code, expected) in codes {
            assert_eq!(wire(&code), format!("\"{expected}\""));
        }
        let states = [
            (AgentState::Ready, "ready"),
            (AgentState::SignedOut, "signed_out"),
            (AgentState::NotInstalled, "not_installed"),
            (AgentState::Error, "error"),
        ];
        for (state, expected) in states {
            assert_eq!(wire(&state), format!("\"{expected}\""));
        }
    }

    #[test]
    fn a_status_keeps_unknown_unreported_and_reported_usage_apart() {
        let mut status = AgentStatus::new(AgentId::Claude, AgentState::NotInstalled);
        assert_eq!(wire(&status), r#"{"id":"claude","state":"not_installed"}"#);

        status = AgentStatus::new(AgentId::Antigravity, AgentState::Ready);
        status.version = Some("1.2.3".into());
        status.binary_path = Some("/opt/homebrew/bin/agy".into());
        status.usage = UsageReport::NotReported;
        assert_eq!(
            wire(&status),
            r#"{"id":"antigravity","state":"ready","version":"1.2.3","binaryPath":"/opt/homebrew/bin/agy","usage":null}"#
        );

        status = AgentStatus::new(AgentId::Codex, AgentState::Ready);
        status.version = Some("0.170.0".into());
        status.plan = Some("pro".into());
        status.binary_path = Some("/usr/local/bin/codex".into());
        status.binary_overridden = true;
        status.usage = UsageReport::Windows(vec![AgentUsageWindow {
            kind: "session".into(),
            window_minutes: None,
            used_percent: 0.0,
            resets_at: None,
        }]);
        assert_eq!(
            wire(&status),
            r#"{"id":"codex","state":"ready","version":"0.170.0","plan":"pro","binaryPath":"/usr/local/bin/codex","binaryOverridden":true,"usage":[{"kind":"session","usedPercent":0.0}]}"#
        );

        status = AgentStatus::new(AgentId::Codex, AgentState::SignedOut);
        status.sign_in_command = Some("codex login");
        assert_eq!(
            wire(&AgentsSnapshot {
                agents: vec![status]
            }),
            r#"{"agents":[{"id":"codex","state":"signed_out","signInCommand":"codex login"}]}"#
        );
    }

    #[test]
    fn a_turn_request_reads_the_webview_field_names() {
        let request: AgentTurnRequest = serde_json::from_value(json!({
            "uid": "u1",
            "projectId": "none",
            "threadId": "t1",
            "agent": "codex",
            "prompt": "Summarise it",
            "instructions": "",
            "mcp": {"url": "https://api.papertok.app/mcp", "token": "ptka1.a.b"},
            "paper": {"key": "arxiv:1", "title": "T", "fullText": false, "markdown": "# T"},
            "resumeSessionId": "s1",
            "binaryOverrides": {"codex": "/opt/codex"}
        }))
        .unwrap();
        assert_eq!(request.agent, AgentId::Codex);
        assert_eq!(request.project_id, "none");
        assert_eq!(request.resume_session_id.as_deref(), Some("s1"));
        assert!(!request.paper.unwrap().full_text);
        assert_eq!(request.binary_overrides[&AgentId::Codex], "/opt/codex");
    }

    #[test]
    fn a_turn_request_ignores_the_fields_that_earlier_webviews_sent() {
        let request: AgentTurnRequest = serde_json::from_value(json!({
            "uid": "u1", "projectId": "none", "threadId": "t1", "agent": "claude",
            "prompt": "Translate it", "instructions": "", "editor": true,
            "mcp": {"url": "https://api.papertok.app/mcp", "token": null},
            "paper": {
                "key": "arxiv:1", "title": "T", "fullText": true, "markdown": "# T",
                "readerText": "{\"body\": []}",
            },
            "continuePlan": 3,
        }))
        .unwrap();
        assert!(request.editor && !request.annotations);
        let paper = request.paper.unwrap();
        assert_eq!(
            (paper.key.as_str(), paper.markdown.as_str()),
            ("arxiv:1", "# T")
        );
        assert!(paper.source_id.is_none() && paper.reader_source.is_none());
    }

    #[test]
    fn projects_and_threads_have_the_contract_shape() {
        let project = AgentProject {
            id: "none".into(),
            name: "No project".into(),
            created_at: "2026-11-26T10:00:00.000Z".into(),
            updated_at: "2026-11-26T10:00:00.000Z".into(),
            editable: false,
        };
        assert_eq!(
            wire(&project),
            r#"{"id":"none","name":"No project","createdAt":"2026-11-26T10:00:00.000Z","updatedAt":"2026-11-26T10:00:00.000Z","editable":false}"#
        );
        let stored = r#"{"id":"t1","title":"Hello","agent":"claude","updatedAt":"2026-11-26T10:00:00.000Z","paperKey":"arxiv:1","sessionId":"s1","messages":[{"parts":[1,2.5,null],"role":"user"}]}"#;
        let thread: AgentThread = serde_json::from_str(stored).unwrap();
        assert_eq!(thread.summary.agent, AgentId::Claude);
        assert_eq!(wire(&thread), stored);
        assert_eq!(
            wire(&thread.summary),
            r#"{"id":"t1","title":"Hello","agent":"claude","updatedAt":"2026-11-26T10:00:00.000Z","paperKey":"arxiv:1"}"#
        );
        assert_eq!(
            wire(&TurnStarted {
                turn_id: "abc".into()
            }),
            r#"{"turnId":"abc"}"#
        );
    }

    #[test]
    fn documents_have_the_contract_shape() {
        let listing = AgentProjectDocuments {
            directory: "/data/agent/u1/projects/p1".into(),
            documents: vec![
                AgentDocument {
                    name: "report.pdf".into(),
                    kind: AgentDocumentKind::File,
                    bytes: Some(2_400_000),
                    files: None,
                    modified_at: "2026-11-26T10:00:00Z".into(),
                },
                AgentDocument {
                    name: "Thesis".into(),
                    kind: AgentDocumentKind::Folder,
                    bytes: Some(8_100_000),
                    files: Some(12),
                    modified_at: "2026-11-26T11:00:00Z".into(),
                },
            ],
        };
        assert_eq!(
            wire(&listing),
            r#"{"directory":"/data/agent/u1/projects/p1","documents":[{"name":"report.pdf","kind":"file","bytes":2400000,"modifiedAt":"2026-11-26T10:00:00Z"},{"name":"Thesis","kind":"folder","bytes":8100000,"files":12,"modifiedAt":"2026-11-26T11:00:00Z"}]}"#
        );
        let added = AgentDocumentsAdded {
            listing: AgentProjectDocuments {
                directory: "/p".into(),
                documents: Vec::new(),
            },
            cancelled: false,
            added: vec!["report 2.pdf".into()],
            skipped: 3,
        };
        assert_eq!(
            wire(&added),
            r#"{"directory":"/p","documents":[],"cancelled":false,"added":["report 2.pdf"],"skipped":3}"#
        );
    }
}
