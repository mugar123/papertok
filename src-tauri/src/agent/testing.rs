//! Shared by the tests of the bridge: a folder that cleans up after itself,
//! stand-in agents, and a sink that remembers what it was sent.

use super::{
    adapter::{Launch, Sink, Stop},
    contract::AgentTurnEvent,
    path::Environment,
    process::{Group, Secrets},
    random_id,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) fn new() -> Self {
        let name = format!("papertok-agent-test-{}", random_id().unwrap());
        let path = std::env::temp_dir().join(name);
        fs::create_dir_all(&path).unwrap();
        // The temporary directory is a link on macOS; tests compare resolved paths.
        Self(crate::platform::canonicalize(path).unwrap())
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    /// An executable in the scratch folder's `bin`, standing in for an agent.
    #[cfg(unix)]
    pub(crate) fn script(&self, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let bin = self.0.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let path = bin.join(name);
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// An environment whose home is the scratch folder and whose `PATH` holds
/// its `bin` and the system tools the stand-ins use.
pub(crate) fn environment(scratch: &Scratch) -> Arc<Environment> {
    let home = scratch.path().to_str().unwrap().to_owned();
    Arc::new(Environment {
        path: format!("{home}/bin:/usr/bin:/bin"),
        home,
        user: "reader".to_owned(),
    })
}

pub(crate) fn launch() -> Launch {
    let prompt = "What is the main result?".to_owned();
    let token = "ptka1.test-claims.test-signature".to_owned();
    Launch {
        directory: std::env::temp_dir(),
        secrets: Arc::new(Secrets::new(Some(&token), &[&prompt])),
        prompt,
        instructions: String::new(),
        model: None,
        resume_session_id: None,
        mcp_url: "https://api.papertok.app/mcp".to_owned(),
        mcp_token: Some(token),
        reader: None,
        group: Group::default(),
        stop: Stop::channel().1,
    }
}

pub(crate) fn note_question() -> Launch {
    let mut launch = launch();
    launch.mcp_token = None;
    let candidate = crate::editor::NoteCandidate {
        passage: "The light pulse".into(),
        path: "experiment.tex".into(),
        expected_revision: "a".repeat(64),
        start_utf16: 10,
        end_utf16: 25,
    };
    launch.reader = Some(super::annotations::open_for_note(|_| true, candidate).unwrap());
    launch
}

#[derive(Clone, Default)]
pub(crate) struct Recorder(Arc<Mutex<Vec<AgentTurnEvent>>>);

impl Recorder {
    pub(crate) fn sink(&self) -> Sink {
        let seen = self.0.clone();
        Sink::new(move |event| {
            seen.lock().unwrap().push(event);
            true
        })
    }

    pub(crate) fn events(&self) -> Vec<AgentTurnEvent> {
        self.0.lock().unwrap().clone()
    }
}
