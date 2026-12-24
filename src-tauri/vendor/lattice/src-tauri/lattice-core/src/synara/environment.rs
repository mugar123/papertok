//! The environment the sidecar's provider CLIs and git children need from the
//! writer's own setup, which a Finder or Dock launch does not inherit: proxy
//! settings, provider endpoints and keys, and the login shell's `PATH` and
//! `SSH_AUTH_SOCK`. Three layers, the first to name a variable wins: what
//! Lattice itself was launched with, what the login shell exports
//! (`shell_env`), then the macOS system proxy (`proxy`).
//!
//! `PATH` is the exception, and is merged rather than shadowed: the login
//! shell's entries come first, ahead of whatever Lattice was launched with, so
//! git finds a Homebrew credential helper while a Finder launch's system
//! folders still follow it (#1450). git's other need, `SSH_AUTH_SOCK`, is the
//! shell's whenever it has one: a launch may carry the socket of an agent that
//! has gone since.
//!
//! Values never reach a log; Settings receives them redacted (`report`).

use super::proxy;
use super::shell_env::{ShellError, ShellRead};
use serde::Serialize;
use std::collections::BTreeMap;
use std::process::Command;

/// The proxy variables, in both spellings, and the certificate bundles a
/// TLS-intercepting proxy needs beside them.
const PROXY_NAMES: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];
/// The fork offers its iOS Simulator dock and `device_*` tools only to a host
/// that sets this. A writing app has no simulator to drive, so no layer may
/// hand it to the sidecar.
const DEVICE_CONTROL_ENTITLEMENT: &str = "LATTICE_DEVICE_CONTROL_ENABLED";
/// A Lattice started from a shell that forces colour (a dev or test script)
/// would otherwise hand it to every provider CLI the sidecar pipes: Claude
/// Code then writes its errors with SGR codes, and the fork shows them, and
/// caches them, as provider status text (LEO-58). Nothing the sidecar runs
/// reads a terminal, and Lattice's terminals are separate processes that
/// set their own colour.
const FORCED_COLOR: &[&str] = &["FORCE_COLOR", "CLICOLOR_FORCE"];
/// Every variable of these families configures a provider CLI: Claude Code
/// pointed at Kimi, GLM or DeepSeek through `ANTHROPIC_BASE_URL`, its model
/// overrides, Codex's `OPENAI_BASE_URL`.
const PROVIDER_FAMILIES: &[&str] = &["ANTHROPIC_", "CLAUDE_CODE_", "OPENAI_", "AZURE_OPENAI_"];
/// Other providers contribute only their key and endpoint.
const PROVIDERS: &[&str] = &[
    "DEEPSEEK",
    "MOONSHOT",
    "KIMI",
    "ZHIPU",
    "ZHIPUAI",
    "GLM",
    "ZAI",
    "DASHSCOPE",
    "QWEN",
    "SILICONFLOW",
    "ARK",
    "VOLCENGINE",
    "MINIMAX",
    "OPENROUTER",
    "GEMINI",
    "GOOGLE",
    "XAI",
    "GROQ",
    "MISTRAL",
    "TOGETHER",
    "FIREWORKS",
    "PERPLEXITY",
];
const PROVIDER_SUFFIXES: &[&str] = &["_API_KEY", "_BASE_URL", "_API_BASE"];
/// The writer's git setup, which the sidecar's own git children need and a
/// Finder launch never sees (#1450): the search path holding a credential
/// helper installed outside `/usr/bin` (`/opt/homebrew/bin`, `/usr/local/bin`),
/// and the socket of the agent holding the key for a passphrase-protected one.
/// Synara spawns git with its own environment (`GitCore.ts`) and disables
/// terminal prompts, so a helper or agent it cannot see is a push that can
/// neither authenticate nor ask.
const LOGIN_SHELL_NAMES: &[&str] = &["PATH", "SSH_AUTH_SOCK"];

/// Whether `name` is one the agent takes from the writer's environment.
pub(super) fn is_inherited(name: &str) -> bool {
    PROXY_NAMES.contains(&name)
        || PROVIDER_FAMILIES.iter().any(|family| name.starts_with(family))
        || PROVIDER_SUFFIXES.iter().any(|suffix| {
            name.strip_suffix(suffix).is_some_and(|provider| PROVIDERS.contains(&provider))
        })
}

/// Whether `name` may come from the login shell: what `is_inherited` gives it
/// and never Lattice's own launch, plus git's two.
pub(super) fn is_from_login_shell(name: &str) -> bool {
    is_inherited(name) || LOGIN_SHELL_NAMES.contains(&name)
}

/// The login shell's `PATH` ahead of the one Lattice was launched with, each
/// entry once: a helper in the writer's own folders is then found, while a
/// Finder launch's system folders still are. `None` when the shell gave no
/// `PATH`, which leaves the launch's own in place.
fn merged_path(shell: Option<&str>, launch: Option<&str>) -> Option<String> {
    let mut entries: Vec<&str> = shell?.split(':').filter(|entry| !entry.is_empty()).collect();
    if entries.is_empty() {
        return None;
    }
    for entry in launch.unwrap_or_default().split(':').filter(|entry| !entry.is_empty()) {
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    Some(entries.join(":"))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SystemProxy {
    pub(super) http_proxy: Option<String>,
    pub(super) https_proxy: Option<String>,
    pub(super) no_proxy: String,
}

/// The variables `proxy` sets, skipping any `is_set` reports in either
/// spelling, and all of them when `ALL_PROXY` is set.
pub(super) fn system_proxy_variables(
    proxy: &SystemProxy, is_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, String)> {
    let is_set = |keys: [&str; 2]| keys.into_iter().any(&is_set);
    let mut variables = Vec::new();
    if is_set(["ALL_PROXY", "all_proxy"]) {
        return variables;
    }
    for (key, lowercase, value) in [
        ("HTTP_PROXY", "http_proxy", &proxy.http_proxy),
        ("HTTPS_PROXY", "https_proxy", &proxy.https_proxy),
    ] {
        if let Some(value) = value.as_ref().filter(|_| !is_set([key, lowercase])) {
            variables.push((key, value.clone()));
        }
    }
    if !variables.is_empty() && !is_set(["NO_PROXY", "no_proxy"]) {
        variables.push(("NO_PROXY", proxy.no_proxy.clone()));
    }
    variables
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Source {
    /// Lattice's own environment, which the sidecar inherits as it is.
    Launch,
    Shell,
    SystemProxy,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Variable {
    value: String,
    source: Source,
}

#[derive(Clone, Debug, Default)]
pub(super) struct AgentEnvironment {
    /// The launch and shell layers, which a system proxy change leaves alone.
    base: BTreeMap<String, Variable>,
    variables: BTreeMap<String, Variable>,
    shell_error: Option<ShellError>,
}

impl AgentEnvironment {
    pub(super) fn resolve(shell: ShellRead) -> Self {
        // `vars()` would panic on a value that is not UTF-8.
        let launch = std::env::vars_os()
            .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
            .filter(|(name, _)| is_from_login_shell(name))
            .collect();
        Self::layered(launch, shell, proxy::system_proxy())
    }

    fn layered(
        launch: BTreeMap<String, String>, shell: ShellRead, system: Option<SystemProxy>,
    ) -> Self {
        let (shell, shell_error) = match shell {
            Ok(variables) => (variables, None),
            Err(error) => (BTreeMap::new(), Some(error)),
        };
        // Read before the layers are merged: the shell's `PATH` is prepended
        // to the launch's, and only a shell that gave one replaces it.
        let path = merged_path(
            shell.get("PATH").map(String::as_str),
            launch.get("PATH").map(String::as_str),
        );
        // git's two are the shell's when it has them, even where Lattice's own
        // launch carried a value: a launch can hold the socket of an agent
        // that has since gone (a terminal's, a forwarded one), and git then
        // authenticates against nothing while a live agent is right there.
        let socket = shell.get("SSH_AUTH_SOCK").filter(|socket| !socket.is_empty()).cloned();
        let mut base = BTreeMap::new();
        for (layer, source) in [(launch, Source::Launch), (shell, Source::Shell)] {
            for (name, value) in layer {
                base.entry(name).or_insert(Variable { value, source });
            }
        }
        if let Some(value) = path {
            base.insert("PATH".to_string(), Variable { value, source: Source::Shell });
        }
        if let Some(value) = socket {
            base.insert("SSH_AUTH_SOCK".to_string(), Variable { value, source: Source::Shell });
        }
        let mut environment = Self { variables: BTreeMap::new(), base, shell_error };
        environment.variables = environment.with_system_proxy(system.as_ref());
        environment
    }

    fn with_system_proxy(&self, system: Option<&SystemProxy>) -> BTreeMap<String, Variable> {
        let mut variables = self.base.clone();
        if let Some(system) = system {
            for (name, value) in system_proxy_variables(system, |name| self.base.contains_key(name))
            {
                variables.insert(name.to_string(), Variable { value, source: Source::SystemProxy });
            }
        }
        variables
    }

    /// Hand the sidecar what it does not already inherit.
    pub(super) fn apply(&self, command: &mut Command) {
        for (name, variable) in &self.variables {
            if variable.source != Source::Launch {
                command.env(name, &variable.value);
            }
        }
        // Not even from Lattice's launch, which the sidecar inherits.
        command.env_remove(DEVICE_CONTROL_ENTITLEMENT);
        for name in FORCED_COLOR {
            command.env_remove(name);
        }
    }

    /// Whether a sidecar started with `self` would now start differently.
    pub(super) fn differs_from(&self, other: &Self) -> bool {
        fn values(environment: &AgentEnvironment) -> Vec<(&String, &String)> {
            environment.variables.iter().map(|(name, variable)| (name, &variable.value)).collect()
        }
        values(self) != values(other)
    }

    /// Whether the system proxy as it is now would change what `self` hands
    /// the sidecar.
    pub(super) fn system_proxy_changed(&self, system: Option<&SystemProxy>) -> bool {
        self.with_system_proxy(system) != self.variables
    }

    pub(super) fn len(&self) -> usize {
        self.variables.len()
    }

    /// Whether the sidecar's `PATH` came from the login shell rather than
    /// Lattice's own launch, so a start that fell back can be told apart in
    /// the log.
    pub(super) fn path_from_login_shell(&self) -> bool {
        self.variables.get("PATH").is_some_and(|path| path.source == Source::Shell)
    }

    pub(super) fn shell_error(&self) -> Option<ShellError> {
        self.shell_error
    }

    pub(super) fn report(&self, shell: String, running: bool, stale: bool) -> EnvironmentReport {
        EnvironmentReport {
            running,
            stale,
            shell,
            shell_error: self.shell_error.map(ShellError::code),
            variables: self
                .variables
                .iter()
                .map(|(name, variable)| ReportedVariable {
                    name: name.clone(),
                    value: redacted(name, &variable.value),
                    source: variable.source,
                })
                .collect(),
        }
    }
}

/// What Settings shows: the variables a start would use now, redacted, and
/// whether the running sidecar started with different ones.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentReport {
    running: bool,
    stale: bool,
    /// The login shell's name ("zsh").
    shell: String,
    shell_error: Option<&'static str>,
    variables: Vec<ReportedVariable>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReportedVariable {
    name: String,
    value: String,
    source: Source,
}

const MASK: &str = "••••";

fn is_secret(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASSWORD", "AUTH", "HEADERS", "CREDENTIAL"]
        .iter()
        .any(|word| name.contains(word))
}

/// `value` as Settings may show it: a secret's last four characters at most;
/// a URL without its password or query.
pub(super) fn redacted(name: &str, value: &str) -> String {
    if is_secret(name) {
        let characters = value.chars().count();
        return if characters >= 16 {
            let tail: String = value.chars().skip(characters - 4).collect();
            format!("{MASK}{tail}")
        } else {
            MASK.to_string()
        };
    }
    let Some((scheme, rest)) = value.split_once("://") else { return value.to_string() };
    let (authority, path) = rest.find(['/', '?', '#']).map_or((rest, ""), |at| rest.split_at(at));
    let host = authority
        .rsplit_once('@')
        .map_or(authority.to_string(), |(_, host)| format!("{MASK}@{host}"));
    let path =
        path.split_once(['?', '#']).map_or(path.to_string(), |(path, _)| format!("{path}?{MASK}"));
    format!("{scheme}://{host}{path}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sidecar_never_receives_device_control() {
        let mut command = Command::new("node");
        // As if the login shell or Lattice's own launch exported it.
        command.env(DEVICE_CONTROL_ENTITLEMENT, "true");
        AgentEnvironment::default().apply(&mut command);
        // Exactly the removals: anything else set here by accident fails.
        let mut envs = command.get_envs().collect::<Vec<_>>();
        envs.sort();
        let removed = |name| (std::ffi::OsStr::new(name), None);
        assert_eq!(
            envs,
            [
                removed("CLICOLOR_FORCE"),
                removed("FORCE_COLOR"),
                removed(DEVICE_CONTROL_ENTITLEMENT)
            ]
        );
    }

    #[test]
    fn the_sidecar_never_receives_forced_color() {
        let mut command = Command::new("node");
        // As if Lattice was started from a script that forces colour.
        command.env("FORCE_COLOR", "1").env("CLICOLOR_FORCE", "1").env("NO_COLOR", "1");
        AgentEnvironment::default().apply(&mut command);
        assert_eq!(command_env_entry(&command, "FORCE_COLOR"), Some(None));
        assert_eq!(command_env_entry(&command, "CLICOLOR_FORCE"), Some(None));
        assert_eq!(command_env_entry(&command, "NO_COLOR"), Some(Some("1".into())));
    }

    /// What `command` does with `name`: `None` when it leaves it alone,
    /// `Some(None)` when it removes it, `Some(Some(value))` when it sets it.
    fn command_env_entry(command: &Command, name: &str) -> Option<Option<std::ffi::OsString>> {
        command
            .get_envs()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.map(std::ffi::OsStr::to_os_string))
    }

    #[test]
    fn applies_system_proxy_without_overriding_explicit_environment() {
        let proxy = SystemProxy {
            http_proxy: Some("http://127.0.0.1:7897".to_string()),
            https_proxy: Some("http://127.0.0.1:7897".to_string()),
            no_proxy: "localhost,127.0.0.1,::1".to_string(),
        };
        assert_eq!(
            system_proxy_variables(&proxy, |key| key == "http_proxy"),
            [
                ("HTTPS_PROXY", "http://127.0.0.1:7897".to_string()),
                ("NO_PROXY", "localhost,127.0.0.1,::1".to_string()),
            ]
        );
        assert!(system_proxy_variables(&proxy, |key| key == "ALL_PROXY").is_empty());
    }

    fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect()
    }

    fn command_env(command: &Command) -> BTreeMap<String, String> {
        command
            .get_envs()
            .filter_map(|(name, value)| {
                Some((name.to_string_lossy().into_owned(), value?.to_string_lossy().into_owned()))
            })
            .collect()
    }

    fn system(proxy: &str) -> Option<SystemProxy> {
        Some(SystemProxy {
            http_proxy: Some(proxy.to_string()),
            https_proxy: Some(proxy.to_string()),
            no_proxy: "localhost,127.0.0.1,::1".to_string(),
        })
    }

    #[test]
    fn inherits_only_proxy_and_provider_variables() {
        for name in [
            "HTTPS_PROXY",
            "no_proxy",
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "OPENAI_BASE_URL",
            "DEEPSEEK_API_KEY",
            "MOONSHOT_BASE_URL",
            "NODE_EXTRA_CA_CERTS",
        ] {
            assert!(is_inherited(name), "{name}");
        }
        for name in [
            "PATH",
            "HOME",
            "GITHUB_TOKEN",
            "STRIPE_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "SYNARA_HOME",
        ] {
            assert!(!is_inherited(name), "{name}");
        }
    }

    /// git's two come from the login shell, and nothing else joins them there.
    #[test]
    fn the_login_shell_gives_the_sidecars_git_its_search_path_and_agent() {
        for name in ["PATH", "SSH_AUTH_SOCK", "HTTPS_PROXY", "ANTHROPIC_API_KEY"] {
            assert!(is_from_login_shell(name), "{name}");
        }
        for name in ["HOME", "SHELL", "GIT_DIR", "GIT_ASKPASS", "GITHUB_TOKEN"] {
            assert!(!is_from_login_shell(name), "{name}");
        }
    }

    #[test]
    fn the_shells_search_path_comes_first_and_each_entry_once() {
        assert_eq!(
            merged_path(
                Some("/opt/homebrew/bin:/usr/bin:/bin"),
                Some("/usr/bin:/bin:/usr/sbin:/sbin")
            ),
            Some("/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin".to_string())
        );
        assert_eq!(
            merged_path(Some("/usr/bin:/bin"), Some("/usr/bin:/bin")),
            Some("/usr/bin:/bin".to_string())
        );
        assert_eq!(
            merged_path(Some("/opt/homebrew/bin::/usr/bin"), None),
            Some("/opt/homebrew/bin:/usr/bin".to_string())
        );
        // No shell `PATH` to take: Lattice's own stays as it is.
        assert_eq!(merged_path(None, Some("/usr/bin:/bin")), None);
        assert_eq!(merged_path(Some(""), Some("/usr/bin:/bin")), None);
        assert_eq!(merged_path(Some(":"), Some("/usr/bin:/bin")), None);
    }

    /// #1450: a Finder launch's sidecar must reach the writer's credential
    /// helper and ssh-agent, as git in their terminal does.
    #[test]
    fn a_finder_launch_gives_the_sidecars_git_the_writers_helper_and_agent() {
        let shell = map(&[
            ("PATH", "/opt/homebrew/bin:/usr/bin:/bin"),
            ("SSH_AUTH_SOCK", "/private/tmp/com.apple.launchd.agent/Listeners"),
        ]);
        let launch = map(&[("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")]);
        let environment = AgentEnvironment::layered(launch, Ok(shell), None);
        let mut command = Command::new("git");
        environment.apply(&mut command);
        let env = command_env(&command);
        assert_eq!(env["PATH"], "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
        assert_eq!(env["SSH_AUTH_SOCK"], "/private/tmp/com.apple.launchd.agent/Listeners");
        assert!(environment.path_from_login_shell());
        let report = serde_json::to_value(environment.report("zsh".into(), true, false)).unwrap();
        let path = report["variables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|variable| variable["name"] == "PATH")
            .unwrap();
        assert_eq!(path["source"], "shell");
    }

    /// A shell that cannot be read leaves the search path exactly as Lattice
    /// had it, and the report says so.
    #[test]
    fn a_shell_that_fails_leaves_the_search_path_as_lattice_had_it() {
        let launch = map(&[("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")]);
        let environment = AgentEnvironment::layered(launch, Err(ShellError::Timeout), None);
        let mut command = Command::new("git");
        environment.apply(&mut command);
        assert_eq!(command_env_entry(&command, "PATH"), None, "the sidecar inherits Lattice's own");
        assert!(!environment.path_from_login_shell());
    }

    /// A launch can carry an agent socket that is gone by now (a terminal's, a
    /// forwarded one); the shell's live one is the one git may use.
    #[test]
    fn the_login_shells_agent_wins_over_a_launch_that_carried_one() {
        let dead = |socket: Option<&str>| {
            let mut launch = map(&[("PATH", "/usr/bin:/bin")]);
            if let Some(socket) = socket {
                launch.insert("SSH_AUTH_SOCK".to_string(), socket.to_string());
            }
            launch
        };
        let shell = map(&[("PATH", "/opt/homebrew/bin:/usr/bin"), ("SSH_AUTH_SOCK", "/live.sock")]);
        for launch in [dead(Some("/gone.sock")), dead(Some("")), dead(None)] {
            let environment = AgentEnvironment::layered(launch, Ok(shell.clone()), None);
            let mut command = Command::new("git");
            environment.apply(&mut command);
            assert_eq!(command_env(&command)["SSH_AUTH_SOCK"], "/live.sock");
        }
        // With none of its own, a launch's socket is left as it was, inherited
        // untouched, whether the shell has no variable or an empty one.
        for shell in [map(&[]), map(&[("SSH_AUTH_SOCK", "")])] {
            let environment = AgentEnvironment::layered(dead(Some("/gone.sock")), Ok(shell), None);
            let mut command = Command::new("git");
            environment.apply(&mut command);
            assert_eq!(command_env_entry(&command, "SSH_AUTH_SOCK"), None);
        }
    }

    /// A Finder launch inherits none of the shell's settings; the sidecar
    /// must still receive them, with the launch environment winning and the
    /// system proxy filling only what neither set.
    #[test]
    fn a_finder_launch_hands_the_sidecar_the_login_shell_settings() {
        let shell = map(&[
            ("ANTHROPIC_BASE_URL", "https://api.moonshot.cn/anthropic"),
            ("ANTHROPIC_AUTH_TOKEN", "sk-shell"),
            ("HTTPS_PROXY", "http://127.0.0.1:7890"),
            ("OPENAI_BASE_URL", "https://shell.example/v1"),
        ]);
        let launch = map(&[("OPENAI_BASE_URL", "https://launch.example/v1")]);
        let environment =
            AgentEnvironment::layered(launch, Ok(shell), system("http://127.0.0.1:6152"));
        let mut command = Command::new("node");
        environment.apply(&mut command);
        let env = command_env(&command);
        assert_eq!(env["ANTHROPIC_BASE_URL"], "https://api.moonshot.cn/anthropic");
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "sk-shell");
        assert_eq!(env["HTTPS_PROXY"], "http://127.0.0.1:7890", "the shell's proxy wins");
        assert_eq!(env["HTTP_PROXY"], "http://127.0.0.1:6152", "the system proxy fills the gap");
        // Inherited as it is, so not set again.
        assert!(!env.contains_key("OPENAI_BASE_URL"));
        let report = serde_json::to_value(environment.report("zsh".into(), true, false)).unwrap();
        let openai = report["variables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|variable| variable["name"] == "OPENAI_BASE_URL")
            .unwrap();
        assert_eq!(openai["source"], "launch");
        assert_eq!(openai["value"], "https://launch.example/v1");
    }

    #[test]
    fn a_shell_that_fails_still_leaves_the_system_proxy() {
        let environment = AgentEnvironment::layered(
            BTreeMap::new(),
            Err(ShellError::Timeout),
            system("http://127.0.0.1:7890"),
        );
        let mut command = Command::new("node");
        environment.apply(&mut command);
        assert_eq!(command_env(&command)["HTTPS_PROXY"], "http://127.0.0.1:7890");
        let report = serde_json::to_value(environment.report("zsh".into(), false, false)).unwrap();
        assert_eq!(report["shellError"], "timeout");
    }

    /// P2: the sidecar's environment is fixed when it starts, so turning a
    /// proxy on afterwards has to be noticed and offered as a restart.
    #[test]
    fn notices_a_system_proxy_turned_on_after_the_agent_started() {
        let started = AgentEnvironment::layered(BTreeMap::new(), Ok(BTreeMap::new()), None);
        assert!(started.system_proxy_changed(system("http://127.0.0.1:7890").as_ref()));
        assert!(!started.system_proxy_changed(None));
        let now = AgentEnvironment::layered(
            BTreeMap::new(),
            Ok(BTreeMap::new()),
            system("http://127.0.0.1:7890"),
        );
        assert!(now.differs_from(&started));
        // A shell proxy shadows the system one, so changing it changes nothing.
        let shell =
            map(&[("HTTPS_PROXY", "http://127.0.0.1:1"), ("HTTP_PROXY", "http://127.0.0.1:1")]);
        let shadowed = AgentEnvironment::layered(BTreeMap::new(), Ok(shell), None);
        assert!(!shadowed.system_proxy_changed(system("http://127.0.0.1:7890").as_ref()));
    }

    #[test]
    fn redacts_secrets_and_url_credentials() {
        assert_eq!(redacted("DEEPSEEK_API_KEY", "sk-0123456789abcdef"), "••••cdef");
        assert_eq!(redacted("ANTHROPIC_AUTH_TOKEN", "short"), "••••");
        assert_eq!(
            redacted("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: sk-0123456789abcdef"),
            "••••cdef"
        );
        assert_eq!(
            redacted("HTTPS_PROXY", "http://user:pass@127.0.0.1:7890"),
            "http://••••@127.0.0.1:7890"
        );
        assert_eq!(
            redacted("OPENAI_BASE_URL", "https://example.com/v1?key=sk-secret#x"),
            "https://example.com/v1?••••"
        );
        assert_eq!(
            redacted("ANTHROPIC_BASE_URL", "https://api.moonshot.cn/anthropic"),
            "https://api.moonshot.cn/anthropic"
        );
        assert_eq!(redacted("ANTHROPIC_MODEL", "kimi-k2"), "kimi-k2");
    }
}
