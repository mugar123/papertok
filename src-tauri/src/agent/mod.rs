//! "Your own agent": the reader's locally installed AI agent answering in a
//! panel beside the paper. This side launches the agent's official binary
//! with the reader's own sign-in, gives it PaperTok's MCP server and the open
//! paper, and streams what it says to the webview. It never handles a
//! credential of the agent's provider.
//!
//! `src/models/agent-bridge.ts` is the contract with the webview.

mod adapter;
mod annotations;
mod antigravity;
mod claude;
mod clock;
mod codex;
pub(crate) mod commands;
mod contract;
#[path = "editor-tools.rs"]
mod editor_tools;
#[cfg(test)]
mod live;
mod path;
mod probe;
mod process;
#[path = "reader-units.rs"]
mod reader_units;
mod store;
#[cfg(test)]
pub(crate) mod testing;
#[path = "translation-job.rs"]
mod translation_job;
#[path = "translation-units.rs"]
pub(crate) mod translation_units;
mod turn;
mod validate;

pub(crate) use clock::{iso_from_unix, now_iso};
pub(crate) use editor_tools::{input_path, non_prose_input};
pub(crate) use store::while_active;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

/// A random, URL-safe id for a turn, a project or a temporary file.
fn random_id() -> Result<String, &'static str> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| "agent/internal-error")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// Kills every agent that is still answering. Called when the app quits and
/// when the page is loaded again: either way nobody is left to read the turn.
pub(crate) fn stop_all_turns() {
    turn::TURNS.stop_all();
}

pub(crate) fn stop_account_turns(uid: &str) {
    turn::TURNS.stop_account(uid);
}
