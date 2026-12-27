//! Where the reader's agents live. An app opened from the desktop gets a minimal
//! `PATH`, so the reader's own is asked of their login shell once per run. Windows
//! gives an app the reader's own `PATH`.

use std::{
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{process::Command, sync::OnceCell};

#[cfg(unix)]
use login::resolve;

const OVERRIDE_CHARS: usize = 1_024;

/// The app's own variables a child also gets. On Linux an agent's sign-in can be in a
/// folder these name or in the session's keyring.
#[cfg(target_os = "linux")]
const KEPT: &[&str] = &[
    "TMPDIR",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
];
#[cfg(not(target_os = "linux"))]
const KEPT: &[&str] = &["TMPDIR"];

/// What every child of the bridge is given, and nothing else: the agents read
/// their own sign-in from the reader's home, and `codex` is a Node script
/// that needs the reader's `PATH` to find its interpreter.
pub(crate) struct Environment {
    pub(crate) home: String,
    pub(crate) user: String,
    pub(crate) path: String,
}

impl Environment {
    pub(crate) fn command(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        command
            .env_clear()
            .env("HOME", &self.home)
            .env("USER", &self.user)
            .env("LOGNAME", &self.user)
            .env("PATH", &self.path);
        for name in KEPT {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        crate::platform::restore_system_environment(command.as_std_mut());
        command
    }
}

/// Adds a directory of a `PATH` once. Relative entries are dropped: they would
/// resolve against an agent's working folder.
fn push_unique(entries: &mut Vec<PathBuf>, entry: PathBuf) {
    let usable = entry.is_absolute()
        && entry
            .to_str()
            .is_some_and(|entry| !entry.chars().any(char::is_control));
    if usable && !entries.contains(&entry) {
        entries.push(entry);
    }
}

/// The directories as one `PATH`. An entry the system cannot write in one is left out.
fn joined(entries: Vec<PathBuf>) -> String {
    let writable = entries
        .iter()
        .filter(|entry| env::join_paths([entry]).is_ok());
    env::join_paths(writable)
        .ok()
        .and_then(|path| path.into_string().ok())
        .unwrap_or_default()
}

/// The reader's `PATH` as their login shell sets it.
#[cfg(unix)]
mod login {
    use super::{env, joined, push_unique, Environment, Path, PathBuf};
    use crate::agent::process::capture;
    use std::{ffi::CStr, mem::MaybeUninit, ptr, time::Duration};

    pub(super) const START: &str = "__PAPERTOK_PATH_START__";
    pub(super) const END: &str = "__PAPERTOK_PATH_END__";
    const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
    const SHELL_LIMIT: Duration = Duration::from_secs(5);
    /// For an account whose record names no shell.
    const DEFAULT_SHELL: &str = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    };

    pub(super) struct Account {
        pub(super) name: String,
        pub(super) home: String,
        pub(super) shell: String,
    }

    /// The reader's record in the user database. `$SHELL` and `$HOME` describe
    /// whatever launched the app, which is not always the reader's own setup.
    pub(super) fn account() -> Option<Account> {
        let mut record = MaybeUninit::<libc::passwd>::uninit();
        let mut strings = vec![0 as libc::c_char; 16 * 1024];
        let mut found = ptr::null_mut();
        // SAFETY: every pointer is valid for the call and `strings` has the length passed.
        let status = unsafe {
            libc::getpwuid_r(
                libc::getuid(),
                record.as_mut_ptr(),
                strings.as_mut_ptr(),
                strings.len(),
                &mut found,
            )
        };
        if status != 0 || found.is_null() {
            return None;
        }
        // SAFETY: a non-null result means the call filled `record`.
        let record = unsafe { record.assume_init() };
        let text = |field: *const libc::c_char| {
            if field.is_null() {
                return None;
            }
            // SAFETY: the field points into `strings`, which is still alive, and is NUL-terminated.
            let value = unsafe { CStr::from_ptr(field) };
            value.to_str().ok().map(str::to_owned)
        };
        Some(Account {
            name: text(record.pw_name)?,
            home: text(record.pw_dir)?,
            shell: text(record.pw_shell)?,
        })
    }

    /// The `PATH` a login shell printed between the markers. Its rc files may
    /// print anything around them, so the last complete pair wins.
    pub(super) fn marked_path(stdout: &str) -> Option<String> {
        let end = stdout.rfind(END)?;
        let start = stdout[..end].rfind(START)? + START.len();
        let mut entries = Vec::new();
        for entry in env::split_paths(&stdout[start..end]) {
            push_unique(&mut entries, entry);
        }
        (!entries.is_empty()).then(|| joined(entries))
    }

    fn node_version(directory: &str) -> Option<(u64, u64, u64)> {
        let mut parts = directory.strip_prefix('v')?.split('.');
        let mut next = || parts.next()?.parse().ok();
        Some((next()?, next()?, next()?))
    }

    /// Where the agents' installers put them, for a shell that would not answer.
    fn well_known(home: &str) -> Vec<PathBuf> {
        let home = Path::new(home);
        let mut directories: Vec<PathBuf> = [
            ".local/bin",
            ".claude/local",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".cargo/bin",
            ".antigravity/antigravity/bin",
            "bin",
        ]
        .iter()
        .map(|directory| home.join(directory))
        .collect();
        directories.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
        let node_root = home.join(".nvm/versions/node");
        let mut nodes: Vec<_> = std::fs::read_dir(&node_root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                Some((node_version(&name)?, name))
            })
            .collect();
        nodes.sort();
        directories.extend(
            nodes
                .into_iter()
                .rev()
                .map(|(_, name)| node_root.join(name).join("bin")),
        );
        directories
    }

    pub(super) fn search_path(shell_path: Option<&str>, home: &str) -> String {
        let mut entries = Vec::new();
        let system = env::split_paths(SYSTEM_PATH);
        for entry in shell_path
            .into_iter()
            .flat_map(env::split_paths)
            .chain(well_known(home))
            .chain(system)
        {
            push_unique(&mut entries, entry);
        }
        joined(entries)
    }

    pub(super) async fn resolve() -> Environment {
        let account = account();
        let fallback = |variable: &str, default: &str| {
            env::var(variable).unwrap_or_else(|_| default.to_owned())
        };
        let (user, home, shell) = match account {
            Some(account) => (account.name, account.home, account.shell),
            None => (fallback("USER", ""), fallback("HOME", "/"), String::new()),
        };
        let shell = if shell.starts_with('/') {
            shell
        } else {
            DEFAULT_SHELL.to_owned()
        };
        let minimal = Environment {
            home,
            user,
            path: SYSTEM_PATH.to_owned(),
        };
        // Only the interactive login shell reads the rc file where version
        // managers add their directories: `-lc` alone finds a stale Homebrew `codex`.
        let mut command = minimal.command(Path::new(&shell));
        command
            .arg("-ilc")
            .arg(format!("printf '%s%s%s' {START} \"$PATH\" {END}"))
            .current_dir(&minimal.home);
        let shell_path = capture(command, SHELL_LIMIT)
            .await
            .and_then(|captured| marked_path(&captured.stdout));
        if shell_path.is_none() {
            eprintln!(
                "[agent] The login shell did not report a PATH; using well-known directories."
            );
        }
        Environment {
            path: search_path(shell_path.as_deref(), &minimal.home),
            ..minimal
        }
    }
}

/// The reader's own `PATH`, and where the agents' installers put them.
#[cfg(windows)]
async fn resolve() -> Environment {
    let variable = |name: &str| env::var(name).unwrap_or_default();
    let home = variable("USERPROFILE");
    let mut entries = Vec::new();
    for entry in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
        push_unique(&mut entries, entry);
    }
    for (root, directories) in [
        (
            home.as_str(),
            &[
                r".local\bin",
                r".bun\bin",
                r".volta\bin",
                r".cargo\bin",
                r".antigravity\antigravity\bin",
            ][..],
        ),
        (&variable("APPDATA"), &["npm"]),
        (
            &variable("LOCALAPPDATA"),
            &[r"Programs\Antigravity\bin", r"Volta\bin"],
        ),
        (&variable("ProgramFiles"), &["nodejs"]),
        (&variable("SystemRoot"), &["System32", ""]),
    ] {
        for directory in directories {
            push_unique(&mut entries, Path::new(root).join(directory));
        }
    }
    Environment {
        user: variable("USERNAME"),
        path: joined(entries),
        home,
    }
}

/// Resolved on first use, off the main thread, and kept for the app's run.
pub(crate) async fn environment() -> Arc<Environment> {
    static ENVIRONMENT: OnceCell<Arc<Environment>> = OnceCell::const_new();
    ENVIRONMENT
        .get_or_init(|| async { Arc::new(resolve().await) })
        .await
        .clone()
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

/// Windows tells a program by its extension, which `file_names` gives.
#[cfg(windows)]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// The file names an agent's program can have.
#[cfg(unix)]
fn file_names(name: &str) -> Vec<OsString> {
    vec![name.into()]
}

/// The file names an agent's program can have, in the order of the reader's `PATHEXT`.
/// npm puts a script for Unix shells beside them, under the bare name.
#[cfg(windows)]
fn file_names(name: &str) -> Vec<OsString> {
    let extensions = env::var("PATHEXT").unwrap_or_default().to_ascii_lowercase();
    let mut names: Vec<OsString> = extensions
        .split(';')
        .filter(|extension| matches!(*extension, ".exe" | ".cmd" | ".bat"))
        .map(|extension| format!("{name}{extension}").into())
        .collect();
    if names.is_empty() {
        names = [".exe", ".cmd", ".bat"]
            .map(|extension| format!("{name}{extension}").into())
            .into();
    }
    names
}

/// The program an npm `.cmd` shim starts, when it is an `.exe`. `cmd.exe` cannot carry an
/// argument of several lines, which a prompt can be, so such a program is started itself.
#[cfg(any(windows, test))]
fn behind_shim(shim: &Path) -> Option<PathBuf> {
    let script = shim
        .extension()?
        .eq_ignore_ascii_case("cmd")
        .then(|| std::fs::read_to_string(shim).ok())??;
    let directory = shim.parent()?;
    script
        .split('"')
        .filter_map(|quoted| quoted.strip_prefix("%dp0%\\"))
        .filter(|target| target.ends_with(".exe") && *target != "node.exe")
        .map(|target| directory.join(target.replace('\\', std::path::MAIN_SEPARATOR_STR)))
        .find(|target| target.is_file())
}

fn started_as(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(program) = behind_shim(&path) {
        return program;
    }
    path
}

#[derive(Debug, PartialEq)]
pub(crate) enum Binary {
    Found {
        path: PathBuf,
        overridden: bool,
    },
    Missing,
    /// The reader's own path, which is not this agent's executable. It is
    /// reported, never replaced by a search: the reader asked for this binary.
    BadOverride(String),
}

/// Windows does not tell `Codex.EXE` from `codex.exe`.
fn same_name(one: &OsStr, other: &OsStr) -> bool {
    if cfg!(windows) {
        one.eq_ignore_ascii_case(other)
    } else {
        one == other
    }
}

/// An override arrives as an argument from the webview, and the turn's prompt
/// becomes an argument of whatever it names. Requiring the agent's own file
/// name keeps `/bin/sh` and every other program on the computer out of reach.
pub(crate) fn locate(name: &str, override_path: Option<&str>, search: &str) -> Binary {
    let names = file_names(name);
    if let Some(chosen) = override_path.filter(|path| !path.trim().is_empty()) {
        let path = Path::new(chosen);
        let usable = chosen.len() <= OVERRIDE_CHARS
            && path.is_absolute()
            && path
                .file_name()
                .is_some_and(|chosen| names.iter().any(|name| same_name(chosen, name)))
            && is_executable_file(path);
        return if usable {
            Binary::Found {
                path: started_as(path.to_owned()),
                overridden: true,
            }
        } else {
            Binary::BadOverride(chosen.chars().take(OVERRIDE_CHARS).collect())
        };
    }
    env::split_paths(search)
        .filter(|directory| directory.is_absolute())
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .find(|candidate| is_executable_file(candidate))
        .map_or(Binary::Missing, |path| Binary::Found {
            path: started_as(path),
            overridden: false,
        })
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::login::{account, marked_path, search_path, END, START};
    use super::*;
    use crate::agent::testing::Scratch;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[cfg(unix)]
    #[test]
    fn the_path_is_read_between_the_markers_whatever_the_rc_files_print() {
        let noisy = format!(
            "Welcome back!\n\u{1b}[32mnvm ready\u{1b}[0m\nprintf '%s%s%s' {START} \"$PATH\" {END}\n\
             {START}/Users/r/.nvm/versions/node/v24.21.0/bin:/opt/homebrew/bin:.:bin:/usr/bin:/opt/homebrew/bin::{END}\nbye {START}\n"
        );
        assert_eq!(
            marked_path(&noisy).as_deref(),
            Some("/Users/r/.nvm/versions/node/v24.21.0/bin:/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(
            marked_path(&format!("{START}/a:/b{END}")).as_deref(),
            Some("/a:/b")
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_without_a_usable_path_is_not_a_path() {
        for output in [
            String::new(),
            "command not found: printf".to_owned(),
            format!("{START}/usr/bin"),
            format!("/usr/bin{END}"),
            format!("{END}/usr/bin{START}"),
            format!("{START}{END}"),
            format!("{START}relative:.:{END}"),
            format!("{START}/a\n/b{END}"),
        ] {
            assert_eq!(marked_path(&output), None, "{output:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_shell_path_comes_first_and_the_fallbacks_fill_in() {
        let home = Scratch::new();
        let node = home.path().join(".nvm/versions/node");
        for version in ["v9.11.2", "v24.21.0", "v22.3.0", "not-a-version"] {
            fs::create_dir_all(node.join(version).join("bin")).unwrap();
        }
        let home_text = home.path().to_str().unwrap();
        let path = search_path(Some("/custom/bin:/usr/bin"), home_text);
        let entries: Vec<&str> = path.split(':').collect();
        assert_eq!(entries[..2], ["/custom/bin", "/usr/bin"]);
        let position = |suffix: &str| {
            entries
                .iter()
                .position(|entry| entry.ends_with(suffix))
                .unwrap_or_else(|| panic!("{suffix} is missing from {path}"))
        };
        assert!(position("/.local/bin") > 1);
        assert!(position("/opt/homebrew/bin") < position("v24.21.0/bin"));
        assert!(position("v24.21.0/bin") < position("v22.3.0/bin"));
        assert!(position("v22.3.0/bin") < position("v9.11.2/bin"));
        assert!(!path.contains("not-a-version"));
        assert_eq!(
            entries.iter().filter(|entry| **entry == "/usr/bin").count(),
            1
        );
        assert!(search_path(None, home_text).ends_with("/usr/bin:/bin:/usr/sbin:/sbin"));
    }

    #[cfg(unix)]
    #[test]
    fn a_binary_is_found_on_the_path_or_reported_missing() {
        let scratch = Scratch::new();
        let first = scratch.path().join("first");
        let second = scratch.path().join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fs::write(first.join("codex"), "not executable").unwrap();
        fs::create_dir(second.join("claude")).unwrap();
        let tool = second.join("codex");
        fs::write(&tool, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        let search = format!("relative:{}:{}", first.display(), second.display());

        assert_eq!(
            locate("codex", None, &search),
            Binary::Found {
                path: tool.clone(),
                overridden: false
            }
        );
        assert_eq!(
            locate("codex", Some("  "), &search),
            locate("codex", None, &search)
        );
        assert_eq!(locate("claude", None, &search), Binary::Missing);
        assert_eq!(locate("agy", None, &search), Binary::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn an_override_wins_when_it_is_an_executable_and_is_reported_when_it_is_not() {
        let scratch = Scratch::new();
        let tools = scratch.path().join("my tools");
        fs::create_dir(&tools).unwrap();
        let tool = tools.join("codex");
        fs::write(&tool, "#!/bin/sh\n").unwrap();
        let renamed = tools.join("codex-nightly");
        fs::write(&renamed, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&renamed, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
        let plain = scratch.path().join("notes.txt");
        fs::write(&plain, "text").unwrap();
        let search = scratch.path().to_str().unwrap();

        assert_eq!(
            locate("codex", tool.to_str(), search),
            Binary::Found {
                path: tool.clone(),
                overridden: true
            }
        );
        for bad in [
            plain.to_str().unwrap(),
            scratch.path().to_str().unwrap(),
            "/nonexistent/codex",
            "codex",
            "./my tools/codex",
            renamed.to_str().unwrap(),
            "/bin/sh",
            "/usr/bin/env",
        ] {
            assert_eq!(
                locate("codex", Some(bad), search),
                Binary::BadOverride(bad.to_owned()),
                "{bad}"
            );
        }
        let long = format!("/{}", "x".repeat(2_000));
        assert_eq!(
            locate("codex", Some(&long), search),
            Binary::BadOverride(long[..1_024].to_owned())
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_user_database_knows_the_reader() {
        let account = account().expect("the test user has a passwd record");
        assert!(!account.name.is_empty());
        assert!(account.home.starts_with('/') && account.shell.starts_with('/'));
    }

    #[test]
    fn a_shim_leads_to_the_program_it_starts_and_not_to_node() {
        let scratch = Scratch::new();
        let program = scratch.path().join("node_modules/tool/bin/tool.exe");
        fs::create_dir_all(program.parent().unwrap()).unwrap();
        fs::write(&program, "").unwrap();
        fs::write(scratch.path().join("node.exe"), "").unwrap();
        let shim = |name: &str, body: &str| {
            let path = scratch.path().join(name);
            fs::write(&path, body).unwrap();
            path
        };
        let native = shim(
            "native.cmd",
            "@ECHO off\r\n\"%dp0%\\node_modules\\tool\\bin\\tool.exe\"   %*\r\n",
        );
        assert_eq!(
            behind_shim(&native).map(|path| fs::canonicalize(path).unwrap()),
            Some(fs::canonicalize(&program).unwrap())
        );
        let script = shim(
            "script.cmd",
            "IF EXIST \"%dp0%\\node.exe\" ( SET \"_prog=%dp0%\\node.exe\" )\r\n\"%_prog%\"  \"%dp0%\\node_modules\\tool\\bin\\tool.js\" %*\r\n",
        );
        assert_eq!(behind_shim(&script), None);
        assert_eq!(behind_shim(&program), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_is_found_by_its_extension_and_npms_unix_script_is_not() {
        let scratch = Scratch::new();
        fs::write(scratch.path().join("codex"), "#!/bin/sh\n").unwrap();
        let search = scratch.path().to_str().unwrap();
        assert_eq!(locate("codex", None, search), Binary::Missing);
        let shim = scratch.path().join("codex.cmd");
        fs::write(&shim, "@ECHO off\r\n").unwrap();
        assert_eq!(
            locate("codex", None, search),
            Binary::Found {
                path: shim.clone(),
                overridden: false
            }
        );
        let other_case = scratch.path().join("Codex.CMD");
        assert!(matches!(
            locate("codex", other_case.to_str(), search),
            Binary::Found {
                overridden: true,
                ..
            }
        ));
        let cmd = r"C:\Windows\System32\cmd.exe";
        assert_eq!(
            locate("codex", Some(cmd), search),
            Binary::BadOverride(cmd.to_owned())
        );
    }
}
