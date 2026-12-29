//! Where the reader's agents live. An app opened from the desktop gets a minimal
//! `PATH`, so the reader's own is asked of their login shell on Unix, or read from
//! the registry and process environment on Windows, and cached until refreshed.

use std::{
    env,
    ffi::{OsStr, OsString},
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, PoisonError, RwLock as StdRwLock},
};
use tokio::{process::Command, sync::Mutex};

#[cfg(unix)]
use login::resolve;
#[cfg(windows)]
use windows_env::resolve;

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

/// Compares two directory paths by their components, ignoring case on Windows.
fn same_directory(one: &Path, other: &Path) -> bool {
    if cfg!(windows) {
        let mut left = one.components();
        let mut right = other.components();
        loop {
            match (left.next(), right.next()) {
                (Some(a), Some(b)) => {
                    if std::mem::discriminant(&a) != std::mem::discriminant(&b)
                        || !same_name(a.as_os_str(), b.as_os_str())
                    {
                        return false;
                    }
                }
                (None, None) => return true,
                _ => return false,
            }
        }
    } else {
        one == other
    }
}

/// Adds a directory of a `PATH` once. Relative entries are dropped: they would
/// resolve against an agent's working folder.
fn push_unique(entries: &mut Vec<PathBuf>, entry: PathBuf) {
    let usable = entry.is_absolute()
        && entry
            .to_str()
            .is_some_and(|entry| !entry.chars().any(char::is_control));
    if usable
        && !entries
            .iter()
            .any(|existing| same_directory(existing, &entry))
    {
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

/// The reader's `PATH` from the Windows registry and the app's own environment,
/// plus where the agents' installers put them.
#[cfg(windows)]
mod windows_env {
    use super::{env, joined, push_unique, Environment, OsStr, OsString, Path, PathBuf};
    use std::{os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{
        Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS, WIN32_ERROR},
        System::Registry::{
            RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
        },
    };

    const SYSTEM_ENVIRONMENT_KEY: &str =
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
    const USER_ENVIRONMENT_KEY: &str = "Environment";

    fn wide_nul(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    pub(super) fn read_wide_value(
        mut query: impl FnMut(Option<&mut [u16]>, &mut u32) -> WIN32_ERROR,
    ) -> Option<OsString> {
        let mut bytes = 0u32;
        let status = query(None, &mut bytes);
        if status != ERROR_SUCCESS || bytes == 0 {
            return None;
        }
        for _ in 0..4 {
            let mut buffer = vec![0u16; (bytes as usize).div_ceil(2)];
            let mut size = u32::try_from(buffer.len().checked_mul(2)?).ok()?;
            let status = query(Some(&mut buffer), &mut size);
            if status == ERROR_MORE_DATA {
                bytes = size;
                continue;
            }
            if status != ERROR_SUCCESS {
                return None;
            }
            let units = (size as usize / 2).min(buffer.len());
            let end = buffer[..units]
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(units);
            return Some(OsString::from_wide(&buffer[..end]));
        }
        None
    }

    /// Reads a `REG_SZ` or `REG_EXPAND_SZ` value, expanding `%VAR%` references
    /// against this process's environment; variables added after launch are not
    /// expanded until restart.
    pub(super) fn registry_string(root: HKEY, subkey: &str, name: &str) -> Option<OsString> {
        let subkey = wide_nul(subkey);
        let name = wide_nul(name);
        read_wide_value(|buffer, size| {
            let data = buffer.map_or(ptr::null_mut(), |slice| slice.as_mut_ptr().cast());
            // SAFETY: `subkey` and `name` are NUL-terminated UTF-16 strings that outlive
            // the call; `data` is null for size queries or points to `buffer` of `*size` bytes.
            unsafe {
                RegGetValueW(
                    root,
                    subkey.as_ptr(),
                    name.as_ptr(),
                    RRF_RT_REG_SZ,
                    ptr::null_mut(),
                    data,
                    size,
                )
            }
        })
    }

    fn well_known(
        home: &str,
        appdata: &str,
        local_appdata: &str,
        program_files: &str,
        system_root: &str,
    ) -> Vec<PathBuf> {
        let mut directories = Vec::new();
        for (root, suffixes) in [
            (
                home,
                &[
                    r".local\bin",
                    r".bun\bin",
                    r".volta\bin",
                    r".cargo\bin",
                    r".antigravity\antigravity\bin",
                ][..],
            ),
            (appdata, &["npm"]),
            (local_appdata, &[r"Programs\Antigravity\bin", r"Volta\bin"]),
            (program_files, &["nodejs"]),
            (system_root, &["System32", ""]),
        ] {
            for suffix in suffixes {
                directories.push(Path::new(root).join(suffix));
            }
        }
        directories
    }

    /// Combines the running process's `PATH`, the current registry `PATH` (machine
    /// then user), and well-known installer folders.
    pub(super) fn search_path(
        process_path: Option<&OsStr>,
        machine_path: Option<&OsStr>,
        user_path: Option<&OsStr>,
        well_known: Vec<PathBuf>,
    ) -> String {
        let mut entries = Vec::new();
        for source in [process_path, machine_path, user_path]
            .into_iter()
            .flatten()
        {
            for entry in env::split_paths(source) {
                push_unique(&mut entries, entry);
            }
        }
        for entry in well_known {
            push_unique(&mut entries, entry);
        }
        joined(entries)
    }

    pub(super) async fn resolve() -> Environment {
        let variable = |name: &str| env::var(name).unwrap_or_default();
        let home = variable("USERPROFILE");
        let (machine_path, user_path) = tokio::task::spawn_blocking(|| {
            (
                registry_string(HKEY_LOCAL_MACHINE, SYSTEM_ENVIRONMENT_KEY, "Path"),
                registry_string(HKEY_CURRENT_USER, USER_ENVIRONMENT_KEY, "Path"),
            )
        })
        .await
        .unwrap_or((None, None));
        let process_path = env::var_os("PATH");
        let fallback = well_known(
            &home,
            &variable("APPDATA"),
            &variable("LOCALAPPDATA"),
            &variable("ProgramFiles"),
            &variable("SystemRoot"),
        );
        Environment {
            user: variable("USERNAME"),
            path: search_path(
                process_path.as_deref(),
                machine_path.as_deref(),
                user_path.as_deref(),
                fallback,
            ),
            home,
        }
    }
}

pub(super) struct EnvironmentCache {
    cached: StdRwLock<Option<Arc<Environment>>>,
    resolving: Mutex<()>,
}

impl EnvironmentCache {
    pub(super) const fn new() -> Self {
        Self {
            cached: StdRwLock::new(None),
            resolving: Mutex::const_new(()),
        }
    }

    fn current(&self) -> Option<Arc<Environment>> {
        self.cached
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub(super) async fn get_or_resolve<F, Fut>(
        &self,
        refresh: bool,
        resolver: F,
    ) -> Arc<Environment>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Environment>,
    {
        if !refresh {
            if let Some(cached) = self.current() {
                return cached;
            }
        }
        let _guard = self.resolving.lock().await;
        if !refresh {
            if let Some(cached) = self.current() {
                return cached;
            }
        }
        let resolved = Arc::new(resolver().await);
        *self.cached.write().unwrap_or_else(PoisonError::into_inner) = Some(Arc::clone(&resolved));
        resolved
    }
}

pub(super) static ENVIRONMENT: EnvironmentCache = EnvironmentCache::new();

pub(super) async fn resolve_environment() -> Environment {
    resolve().await
}

/// Resolved on first use, off the main thread, and kept until refreshed.
pub(crate) async fn environment() -> Arc<Environment> {
    ENVIRONMENT.get_or_resolve(false, resolve_environment).await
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
    #[cfg(windows)]
    use super::windows_env::{read_wide_value, registry_string, search_path};
    use super::*;
    use crate::agent::testing::Scratch;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::{
        fs,
        sync::atomic::{AtomicUsize, Ordering},
    };

    #[test]
    fn push_unique_deduplicates_equivalent_directories_and_rejects_unusable_entries() {
        let mut entries = Vec::new();
        #[cfg(unix)]
        {
            for entry in [
                "/tools/bin",
                "/tools/bin/",
                "/tools//./bin/",
                "/tools/Bin",
                "relative/bin",
                ".",
                "",
                "/tools/bad\nbin",
            ] {
                push_unique(&mut entries, PathBuf::from(entry));
            }
            assert_eq!(
                entries,
                vec![PathBuf::from("/tools/bin"), PathBuf::from("/tools/Bin")]
            );
        }
        #[cfg(windows)]
        {
            for entry in [
                r"C:\Tools\bin",
                r"C:\Tools\bin\",
                r"C:/Tools/./bin/",
                r"c:\TOOLS\BIN\",
                r"C:\Other\bin",
                r"relative\bin",
                ".",
                "",
                "C:\\Tools\\bad\nbin",
            ] {
                push_unique(&mut entries, PathBuf::from(entry));
            }
            assert_eq!(
                entries,
                vec![
                    PathBuf::from(r"C:\Tools\bin"),
                    PathBuf::from(r"C:\Other\bin"),
                ]
            );
        }
    }

    #[tokio::test]
    async fn environment_cache_reuses_cached_value_and_updates_it_on_refresh() {
        let cache = EnvironmentCache::new();
        let runs = AtomicUsize::new(0);
        let next = |path: &'static str| {
            let count = &runs;
            move || async move {
                count.fetch_add(1, Ordering::Relaxed);
                Environment {
                    home: "/home/reader".to_owned(),
                    user: "reader".to_owned(),
                    path: path.to_owned(),
                }
            }
        };

        let first = cache.get_or_resolve(false, next("/first")).await;
        assert_eq!(first.path, "/first");
        assert_eq!(runs.load(Ordering::Relaxed), 1);

        let cached = cache.get_or_resolve(false, next("/ignored")).await;
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(cached.path, "/first");
        assert_eq!(runs.load(Ordering::Relaxed), 1);

        let refreshed = cache.get_or_resolve(true, next("/second")).await;
        assert!(!Arc::ptr_eq(&first, &refreshed));
        assert_eq!(refreshed.path, "/second");
        assert_eq!(runs.load(Ordering::Relaxed), 2);

        let after_refresh = cache.get_or_resolve(false, next("/ignored-again")).await;
        assert!(Arc::ptr_eq(&refreshed, &after_refresh));
        assert_eq!(after_refresh.path, "/second");
        assert_eq!(runs.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn cached_environment_readers_do_not_block_on_an_in_flight_refresh() {
        let cache = Arc::new(EnvironmentCache::new());
        let initial = cache
            .get_or_resolve(false, || async {
                Environment {
                    home: "/home/reader".to_owned(),
                    user: "reader".to_owned(),
                    path: "/initial".to_owned(),
                }
            })
            .await;

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let refresh_task = {
            let cache = Arc::clone(&cache);
            tokio::spawn(async move {
                cache
                    .get_or_resolve(true, || async move {
                        let _ = entered_tx.send(());
                        let _ = release_rx.await;
                        Environment {
                            home: "/home/reader".to_owned(),
                            user: "reader".to_owned(),
                            path: "/refreshed".to_owned(),
                        }
                    })
                    .await
            })
        };

        entered_rx.await.unwrap();
        let concurrent_read = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            cache.get_or_resolve(false, || async {
                panic!("cached reader must not re-resolve")
            }),
        )
        .await
        .expect("cached reader returned without waiting for refresh");
        assert!(Arc::ptr_eq(&initial, &concurrent_read));

        let _ = release_tx.send(());
        let refreshed = refresh_task.await.unwrap();
        assert_eq!(refreshed.path, "/refreshed");

        let after = cache
            .get_or_resolve(false, || async {
                panic!("post-refresh reader must use updated cache")
            })
            .await;
        assert!(Arc::ptr_eq(&refreshed, &after));
    }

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

    #[cfg(windows)]
    #[test]
    fn windows_search_path_keeps_process_first_adds_registry_entries_and_deduplicates_case_insensitively(
    ) {
        let path = search_path(
            Some(OsStr::new(r"C:\DevShell\bin;C:\WINDOWS\system32")),
            Some(OsStr::new(r"C:\Windows\System32\;C:\Program Files\Shared")),
            Some(OsStr::new(
                r"C:\Users\Reader\new-cli;relative\dir;c:\devshell\bin\",
            )),
            vec![
                PathBuf::from(r"C:\Users\Reader\.antigravity\antigravity\bin"),
                PathBuf::from(r"C:\WINDOWS\System32"),
            ],
        );
        let entries: Vec<PathBuf> = env::split_paths(&path).collect();
        assert_eq!(
            entries,
            vec![
                PathBuf::from(r"C:\DevShell\bin"),
                PathBuf::from(r"C:\WINDOWS\system32"),
                PathBuf::from(r"C:\Program Files\Shared"),
                PathBuf::from(r"C:\Users\Reader\new-cli"),
                PathBuf::from(r"C:\Users\Reader\.antigravity\antigravity\bin"),
            ]
        );

        let fallback_only = search_path(
            Some(OsStr::new(r"C:\ProcessOnly\bin")),
            None,
            None,
            vec![PathBuf::from(r"C:\Users\Reader\.local\bin")],
        );
        let fallback_entries: Vec<PathBuf> = env::split_paths(&fallback_only).collect();
        assert_eq!(
            fallback_entries,
            vec![
                PathBuf::from(r"C:\ProcessOnly\bin"),
                PathBuf::from(r"C:\Users\Reader\.local\bin"),
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_registry_reader_handles_sizing_retries_truncation_and_missing_values() {
        use windows_sys::Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS},
            System::Registry::HKEY_CURRENT_USER,
        };

        let write_wide = |units: &[u16], buffer: Option<&mut [u16]>, size: &mut u32| {
            let needed = (units.len() * 2) as u32;
            let Some(buffer) = buffer else {
                *size = needed;
                return ERROR_SUCCESS;
            };
            if (*size as usize) < units.len() * 2 {
                *size = needed;
                return ERROR_MORE_DATA;
            }
            buffer[..units.len()].copy_from_slice(units);
            *size = needed;
            ERROR_SUCCESS
        };

        let mut with_trailing: Vec<u16> = r"C:\Tools\bin".encode_utf16().collect();
        with_trailing.extend([0, b'X' as u16, 0]);
        assert_eq!(
            read_wide_value(|buffer, size| write_wide(&with_trailing, buffer, size)),
            Some(OsString::from(r"C:\Tools\bin"))
        );

        let short: Vec<u16> = r"C:\a".encode_utf16().chain([0]).collect();
        let grown: Vec<u16> = r"C:\Users\Reader\new-cli;C:\Tools\bin"
            .encode_utf16()
            .chain([0])
            .collect();
        let mut calls = 0usize;
        assert_eq!(
            read_wide_value(|buffer, size| {
                calls += 1;
                let current = if calls == 1 { &short } else { &grown };
                write_wide(current, buffer, size)
            }),
            Some(OsString::from(r"C:\Users\Reader\new-cli;C:\Tools\bin"))
        );
        assert_eq!(calls, 3);

        assert_eq!(read_wide_value(|_, _| ERROR_FILE_NOT_FOUND), None);
        assert_eq!(
            read_wide_value(|_, size| {
                *size = 0;
                ERROR_SUCCESS
            }),
            None
        );
        assert_eq!(
            registry_string(
                HKEY_CURRENT_USER,
                r"Software\PaperTok\NonexistentPathTestKey",
                "Path",
            ),
            None
        );
    }
}
