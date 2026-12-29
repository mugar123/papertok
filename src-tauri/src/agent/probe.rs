//! `agent_snapshot`: which agents are installed, signed in and how much of
//! their plan is used.

use super::{
    adapter::{adapter, version_number, Installed, PROBE_LIMIT},
    contract::{AgentId, AgentState, AgentStatus, AgentsSnapshot, BinaryOverrides},
    path::{self, locate, Binary, Environment},
    process::capture,
};
use std::{
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

/// Opening Settings and the panel in turn should not launch six processes twice.
const FRESH_FOR: Duration = Duration::from_secs(60);

struct Cached {
    at: Instant,
    overrides: BinaryOverrides,
    snapshot: AgentsSnapshot,
}

pub(crate) async fn status(
    id: AgentId,
    override_path: Option<&str>,
    environment: &Arc<Environment>,
) -> AgentStatus {
    let adapter = adapter(id);
    let mut status = AgentStatus::new(id, AgentState::NotInstalled);
    let binary = match locate(adapter.binary_name(), override_path, &environment.path) {
        Binary::Missing => return status,
        Binary::BadOverride(tried) => {
            status.state = AgentState::Error;
            status.binary_path = Some(tried);
            status.binary_overridden = true;
            status.error_code = Some("invalid_binary_override");
            return status;
        }
        Binary::Found { path, overridden } => {
            status.binary_path = Some(path.to_string_lossy().into_owned());
            status.binary_overridden = overridden;
            path
        }
    };
    let agent = Installed {
        binary,
        environment: environment.clone(),
    };
    let mut version = agent.command();
    version.arg("--version").current_dir(std::env::temp_dir());
    let (version, account) = tokio::join!(capture(version, PROBE_LIMIT), adapter.account(&agent));
    status.version = version
        .filter(|captured| captured.code == Some(0))
        .and_then(|captured| version_number(&captured.stdout));
    status.state = account.state;
    status.plan = account.plan;
    status.usage = account.usage;
    status.error_code = account.error_code;
    status.models = account.models;
    if account.state == AgentState::SignedOut {
        status.sign_in_command = adapter.sign_in_command();
    }
    status
}

async fn snapshot_with<F, Fut>(
    cache: &Mutex<Option<Cached>>,
    environments: &path::EnvironmentCache,
    overrides: BinaryOverrides,
    refresh: bool,
    resolve_environment: F,
) -> AgentsSnapshot
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Environment>,
{
    // Held while probing: a second caller waits for this answer instead of probing again.
    let mut cache = cache.lock().await;
    if let Some(cached) = cache.as_ref() {
        if !refresh && cached.overrides == overrides && cached.at.elapsed() < FRESH_FOR {
            return cached.snapshot.clone();
        }
    }
    let environment = environments
        .get_or_resolve(refresh, resolve_environment)
        .await;
    let chosen = |id: AgentId| overrides.get(&id).map(String::as_str);
    let (claude, codex, antigravity) = tokio::join!(
        status(AgentId::Claude, chosen(AgentId::Claude), &environment),
        status(AgentId::Codex, chosen(AgentId::Codex), &environment),
        status(
            AgentId::Antigravity,
            chosen(AgentId::Antigravity),
            &environment
        ),
    );
    let snapshot = AgentsSnapshot {
        agents: vec![claude, codex, antigravity],
    };
    *cache = Some(Cached {
        at: Instant::now(),
        overrides,
        snapshot: snapshot.clone(),
    });
    snapshot
}

pub(crate) async fn snapshot(overrides: BinaryOverrides, refresh: bool) -> AgentsSnapshot {
    static CACHE: Mutex<Option<Cached>> = Mutex::const_new(None);
    snapshot_with(
        &CACHE,
        &path::ENVIRONMENT,
        overrides,
        refresh,
        path::resolve_environment,
    )
    .await
}

// The stand-in agents are shell scripts.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent::{
        contract::{AgentModel, AgentUsageWindow, UsageReport},
        testing::{environment, Scratch},
    };

    /// A stand-in for `claude` that is signed out, and one for `codex` that
    /// answers the three requests of a probe the way the spike recorded them.
    const SIGNED_OUT_CLAUDE: &str = r#"#!/bin/sh
case "$1" in
  --version) echo "9.9.9 (Claude Code)" ;;
  auth) echo '{"loggedIn": false, "authMethod": "none"}'; exit 1 ;;
  *) exit 0 ;;
esac
"#;
    const SIGNED_IN_CODEX: &str = r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"initialize"'*) echo "{\"id\":$id,\"result\":{\"platformOs\":\"macos\"}}" ;;
    *'"account/read"'*) echo "{\"id\":$id,\"result\":{\"account\":{\"email\":\"reader@example.org\",\"planType\":\"pro\",\"type\":\"chatgpt\"},\"requiresOpenaiAuth\":true}}" ;;
    *'"account/rateLimits/read"'*) echo "{\"id\":$id,\"result\":{\"rateLimits\":{\"primary\":{\"resetsAt\":1796204350,\"usedPercent\":68,\"windowDurationMins\":10080},\"secondary\":null}}}" ;;
    *'"model/list"'*) echo "{\"id\":$id,\"result\":{\"data\":[{\"id\":\"gpt-test\",\"model\":\"gpt-test\",\"displayName\":\"GPT Test\",\"hidden\":false,\"isDefault\":true}],\"nextCursor\":null}}" ;;
  esac
done
"#;

    #[tokio::test]
    async fn an_agent_that_is_not_on_the_path_is_not_installed() {
        let scratch = Scratch::new();
        let environment = environment(&scratch);
        for id in [AgentId::Claude, AgentId::Codex, AgentId::Antigravity] {
            assert_eq!(
                status(id, None, &environment).await,
                AgentStatus::new(id, AgentState::NotInstalled)
            );
        }
    }

    #[tokio::test]
    async fn a_bad_override_is_an_error_that_names_what_was_tried() {
        let scratch = Scratch::new();
        scratch.script("codex", SIGNED_IN_CODEX);
        let environment = environment(&scratch);
        let status = status(AgentId::Codex, Some("/nonexistent/codex"), &environment).await;
        assert_eq!(
            serde_json::to_string(&status).unwrap(),
            r#"{"id":"codex","state":"error","binaryPath":"/nonexistent/codex","binaryOverridden":true,"errorCode":"invalid_binary_override"}"#
        );
    }

    #[tokio::test]
    async fn a_signed_out_claude_says_how_to_sign_in() {
        let scratch = Scratch::new();
        let binary = scratch.script("claude", SIGNED_OUT_CLAUDE);
        let status = status(AgentId::Claude, None, &environment(&scratch)).await;
        let mut expected = AgentStatus::new(AgentId::Claude, AgentState::SignedOut);
        expected.version = Some("9.9.9".into());
        expected.binary_path = Some(binary.to_string_lossy().into_owned());
        expected.sign_in_command = Some("claude login");
        assert_eq!(status, expected);
    }

    #[tokio::test]
    async fn a_signed_in_codex_reports_its_plan_and_usage_and_no_identity() {
        let scratch = Scratch::new();
        let elsewhere = Scratch::new();
        let binary = elsewhere.script("codex", SIGNED_IN_CODEX);
        let status = status(AgentId::Codex, binary.to_str(), &environment(&scratch)).await;
        let mut expected = AgentStatus::new(AgentId::Codex, AgentState::Ready);
        expected.version = Some("9.9.9".into());
        expected.plan = Some("pro".into());
        expected.binary_path = Some(binary.to_string_lossy().into_owned());
        expected.binary_overridden = true;
        expected.usage = UsageReport::Windows(vec![AgentUsageWindow {
            kind: "weekly".into(),
            window_minutes: Some(10_080),
            used_percent: 68.0,
            resets_at: Some("2026-12-02T09:39:10Z".into()),
        }]);
        expected.models = vec![AgentModel {
            id: "gpt-test".into(),
            name: "GPT Test".into(),
            is_default: true,
        }];
        assert_eq!(status, expected);
        assert!(!serde_json::to_string(&status)
            .unwrap()
            .contains("example.org"));
    }

    #[tokio::test]
    async fn an_antigravity_that_runs_is_ready_and_reports_no_usage() {
        let scratch = Scratch::new();
        let binary = scratch.script("agy", "#!/bin/sh\necho 'agy 1.4.0'\n");
        let status = status(AgentId::Antigravity, None, &environment(&scratch)).await;
        let mut expected = AgentStatus::new(AgentId::Antigravity, AgentState::Ready);
        expected.version = Some("1.4.0".into());
        expected.binary_path = Some(binary.to_string_lossy().into_owned());
        expected.usage = UsageReport::NotReported;
        assert_eq!(status, expected);
        assert!(serde_json::to_string(&status)
            .unwrap()
            .contains(r#""usage":null"#));
    }

    #[tokio::test]
    async fn an_antigravity_that_does_not_run_is_an_error() {
        let scratch = Scratch::new();
        scratch.script("agy", "#!/bin/sh\necho 'broken install' >&2\nexit 1\n");
        let status = status(AgentId::Antigravity, None, &environment(&scratch)).await;
        assert_eq!(status.state, AgentState::Error);
        assert_eq!(status.error_code, Some("probe_failed"));
        assert_eq!((status.version, status.usage), (None, UsageReport::Unknown));
    }
}

#[cfg(test)]
mod refresh_tests {
    use super::*;
    use crate::agent::testing::Scratch;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn isolated_environment(scratch: &Scratch) -> Environment {
        let dir = scratch.path().to_str().unwrap().to_owned();
        Environment {
            home: dir.clone(),
            user: "reader".to_owned(),
            path: dir,
        }
    }

    fn install_fake_agy(scratch: &Scratch) -> std::path::PathBuf {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = scratch.path().join("agy");
            std::fs::write(&path, "#!/bin/sh\necho 'agy 1.4.0'\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
        #[cfg(windows)]
        {
            let path = scratch.path().join("agy.cmd");
            std::fs::write(&path, "@echo off\r\necho agy 1.4.0\r\n").unwrap();
            path
        }
    }

    #[tokio::test]
    async fn snapshot_refresh_re_resolves_path_and_detects_newly_installed_agent() {
        let cache = Mutex::new(None);
        let environments = path::EnvironmentCache::new();
        let before = Scratch::new();
        let after = Scratch::new();
        let installed_agy = install_fake_agy(&after);
        let resolves = AtomicUsize::new(0);

        let resolver = || {
            let count = &resolves;
            let next = if count.load(Ordering::Relaxed) == 0 {
                isolated_environment(&before)
            } else {
                isolated_environment(&after)
            };
            move || async move {
                count.fetch_add(1, Ordering::Relaxed);
                next
            }
        };

        let first = snapshot_with(
            &cache,
            &environments,
            BinaryOverrides::new(),
            false,
            resolver(),
        )
        .await;
        let agy = first
            .agents
            .iter()
            .find(|agent| agent.id == AgentId::Antigravity)
            .unwrap();
        assert_eq!(agy.state, AgentState::NotInstalled);
        assert_eq!(resolves.load(Ordering::Relaxed), 1);

        let cached = snapshot_with(
            &cache,
            &environments,
            BinaryOverrides::new(),
            false,
            resolver(),
        )
        .await;
        assert_eq!(cached, first);
        assert_eq!(resolves.load(Ordering::Relaxed), 1);

        let refreshed = snapshot_with(
            &cache,
            &environments,
            BinaryOverrides::new(),
            true,
            resolver(),
        )
        .await;
        let agy = refreshed
            .agents
            .iter()
            .find(|agent| agent.id == AgentId::Antigravity)
            .unwrap();
        assert_eq!(agy.state, AgentState::Ready);
        assert_eq!(agy.version.as_deref(), Some("1.4.0"));
        assert_eq!(
            agy.binary_path.as_deref(),
            Some(installed_agy.to_string_lossy().as_ref())
        );
        assert_eq!(resolves.load(Ordering::Relaxed), 2);

        let after_refresh = snapshot_with(
            &cache,
            &environments,
            BinaryOverrides::new(),
            false,
            resolver(),
        )
        .await;
        assert_eq!(after_refresh, refreshed);
        assert_eq!(resolves.load(Ordering::Relaxed), 2);

        let shared_env = environments
            .get_or_resolve(false, || async {
                panic!("cached environment should be reused after refresh")
            })
            .await;
        assert_eq!(shared_env.path, after.path().to_str().unwrap());
    }
}
