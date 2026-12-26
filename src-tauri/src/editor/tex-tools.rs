//! Finds the TeX programs and starts them on source that nobody reviewed.
use super::*;
use std::{
    process::{Command, Stdio},
    time::Instant,
};

/// What `run` lets a program leave in its staging folder, and write to its output.
const OUTPUT_LIMIT: u64 = 192 * 1024 * 1024;
const LOG_LIMIT: u64 = 2 * 1024 * 1024;

#[cfg(target_os = "macos")]
const TEXBIN: &str = "/Library/TeX/texbin";

/// The program called `name`, or where it would be when it is not installed. A program
/// elsewhere on the `PATH` counts only under a folder that `SANDBOX` lets it be read from.
#[cfg(target_os = "macos")]
pub(super) fn locate(name: &str) -> PathBuf {
    let readable = |program: &PathBuf| {
        fs::canonicalize(program)
            .is_ok_and(|program| program.starts_with("/Library/TeX") || program.starts_with("/usr"))
    };
    let searched = std::env::var_os("PATH").unwrap_or_default();
    [TEXBIN, "/usr/local/bin"]
        .map(|folder| Path::new(folder).join(name))
        .into_iter()
        .find(|program| program.is_file())
        .or_else(|| {
            std::env::split_paths(&searched)
                .filter(|folder| folder.is_absolute())
                .map(|folder| folder.join(name))
                .find(|program| program.is_file() && readable(program))
        })
        .unwrap_or_else(|| Path::new(TEXBIN).join(name))
}

/// The program called `name`, from the distributions lattice-core knows and the `PATH`. When
/// it is not installed, a bare name that is no file.
#[cfg(not(target_os = "macos"))]
pub(super) fn locate(name: &str) -> PathBuf {
    // Ghostscript for Windows names its console program after the machine, MiKTeX brings
    // its own copy, and TeX Live a wrapper for its own.
    let names: &[&str] = if cfg!(windows) && name == "gs" {
        &["gswin64c", "gswin32c", "mgs", "rungs"]
    } else {
        &[name]
    };
    names
        .iter()
        .map(|name| lattice_core::commands::resolve(name))
        .find(|program| program.is_absolute() && program.is_file())
        .unwrap_or_else(|| name.into())
}

/// The profile compares real paths. It confines every program, whatever each one's own
/// settings, such as TeX's openout_any, let it write.
#[cfg(target_os = "macos")]
const SANDBOX: &str = r#"(version 1)
(deny default)
(allow process* sysctl-read mach-lookup)
(allow file-read-metadata)
(allow file-read* (literal "/") (subpath "/System") (subpath "/Library/TeX") (subpath "/usr") (subpath "/bin") (subpath "/private/etc") (subpath "/dev") (subpath (param "STAGING")) (subpath (param "SOURCE")))
(allow file-write* (subpath (param "STAGING")) (literal "/dev/null"))
"#;

/// `program` confined to `staging`. Its environment holds only a search path; the caller adds
/// the arguments, working directory, variables and stdio.
pub(super) fn command(staging: &Path, program: &Path) -> Command {
    command_reading(staging, staging, program)
}

/// `command` that also lets the program read `source`. The `SANDBOX` profile confines writes
/// to `staging`. Both must be canonical.
#[cfg(target_os = "macos")]
fn command_reading(staging: &Path, source: &Path, program: &Path) -> Command {
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command
        .args([
            "-D",
            &format!("STAGING={}", staging.display()),
            "-D",
            &format!("SOURCE={}", source.display()),
            "-p",
            SANDBOX,
        ])
        .arg(program)
        .env_clear()
        .env("PATH", format!("{TEXBIN}:/usr/bin:/bin"));
    command
}

/// `program` with an environment that holds only a search path and what Windows programs
/// need to start. Nothing but the program itself confines its writes: TeX does with
/// openout_any and Ghostscript with -dSAFER.
#[cfg(not(target_os = "macos"))]
fn command_reading(_staging: &Path, _source: &Path, program: &Path) -> Command {
    let mut folders: Vec<PathBuf> = program.parent().map(Into::into).into_iter().collect();
    if cfg!(windows) {
        if let Some(system) = std::env::var_os("SystemRoot").map(PathBuf::from) {
            folders.extend([system.join("System32"), system]);
        }
    } else {
        folders.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    }
    let mut command = Command::new(program);
    command.env_clear();
    platform::restore_system_environment(&mut command);
    platform::without_console(&mut command);
    if let Ok(path) = std::env::join_paths(folders) {
        command.env("PATH", path);
    }
    command
}

/// How xdvipdfmx, which writes XeLaTeX's PDFs, converts a PostScript figure: as TeX Live's
/// `dvipdfmx.cfg` says, but through a shell that counts the names it gets. xdvipdfmx puts them
/// in the command unescaped, so a quote in one, which a document can choose for a file it
/// writes itself, would otherwise add options such as -dNOSAFER.
#[cfg(target_os = "macos")]
const DRIVER: &str = concat!(
    r#"-output-driver=xdvipdfmx -q -E -D '/bin/sh -c '\''"#,
    r#"[ $# = 2 ] || exit 1; case $2 in /*) figure=$2;; *) figure=./$2;; esac; "#,
    r#"exec "$PAPERTOK_GS" -q -dSAFER -dNOPAUSE -dBATCH -dEPSCrop -sPAPERSIZE=a0 "#,
    r#"-sDEVICE=pdfwrite -dCompatibilityLevel=%v -dAutoFilterGrayImages=false "#,
    r#"-dGrayImageFilter=/FlateEncode -dAutoFilterColorImages=false "#,
    r#"-dColorImageFilter=/FlateEncode -dAutoRotatePages=/None "#,
    r#"-sOutputFile="$1" "$figure" -c quit'\'' sh '\''%o'\'' '\''%i'\'''"#
);

/// A program that typesets a LaTeX document as a PDF.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TexEngine {
    Pdflatex,
    Xelatex,
    Lualatex,
}

impl TexEngine {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Pdflatex => "pdflatex",
            Self::Xelatex => "xelatex",
            Self::Lualatex => "lualatex",
        }
    }

    /// Whether the engine can build source that nobody reviewed on this computer. The Unicode
    /// engines need `SANDBOX`, which only macOS has: xdvipdfmx, which writes XeLaTeX's PDFs,
    /// puts any file a `\special` names into them, whatever openin_any says.
    pub(super) fn available(self) -> bool {
        let program = locate(self.name());
        match self {
            Self::Pdflatex => program.is_file(),
            Self::Xelatex => cfg!(target_os = "macos") && program.is_file(),
            Self::Lualatex => cfg!(target_os = "macos") && distribution(&program).is_some(),
        }
    }

    /// The engine confined to `staging`, with TeX's shell commands off and its own reading and
    /// writing in paranoid mode. That does not bind the programs the engine starts or the Lua
    /// in a document: only the sandbox does, and it lets them put any file or link anywhere in
    /// `staging`. It writes to `output`, and its font caches to `home`, which is inside
    /// `output`. All must be canonical. The caller adds the document, working directory and
    /// stdio, and must check a document's name for XeLaTeX with `compile::unsafe_name`.
    pub(super) fn command(self, staging: &Path, output: &Path, home: &Path) -> Result<Command> {
        let program = locate(self.name());
        let mut command = command(staging, &program);
        temporary_files(&mut command, output);
        let cache = home.join("texmf-var");
        command
            .env("HOME", home)
            .env("openin_any", "p")
            .env("openout_any", "p")
            .env("TEXMFOUTPUT", tex_path(output)?)
            .env("TEXMFVAR", &cache)
            .args([
                "-no-shell-escape",
                "-halt-on-error",
                "-interaction=nonstopmode",
                "-file-line-error",
            ])
            .arg(format!("-output-directory={}", tex_path(output)?));
        // LuaTeX has no such option: it never reads a format's name from the source.
        if self != Self::Lualatex {
            command.arg("-no-parse-first-line");
        }
        #[cfg(target_os = "macos")]
        match self {
            Self::Pdflatex => {}
            // xdvipdfmx runs the Ghostscript on its search path too, for PostScript in the
            // document itself, and with no -dSAFER, which Ghostscript has assumed since 9.50.
            Self::Xelatex => {
                let ghostscript = locate("gs");
                command
                    .arg(DRIVER)
                    .env("PAPERTOK_GS", &ghostscript)
                    .env("GS_OPTIONS", "-dSAFER");
                if let Some(folder) = ghostscript.parent() {
                    command.env(
                        "PATH",
                        format!("{TEXBIN}:/usr/bin:/bin:{}", folder.display()),
                    );
                }
            }
            // luaotfload opens the distribution's fonts and Unicode tables from Lua, where
            // paranoid mode allows only TEXMFOUTPUT and TEXMFVAR. The sandbox already lets
            // the distribution be read, and still refuses to write to it.
            Self::Lualatex => {
                let installed = distribution(&program).ok_or("LuaLaTeX is not installed.")?;
                command.env("TEXMFVAR", installed).env("TEXMFCACHE", &cache);
            }
        }
        Ok(command)
    }
}

/// The files of the TeX Live that `program` belongs to, from its real path:
/// `<TeX Live>/bin/<platform>/<program>`.
fn distribution(program: &Path) -> Option<PathBuf> {
    let program = platform::canonicalize(program).ok()?;
    let files = program.ancestors().nth(3)?.join("texmf-dist");
    files.is_dir().then_some(files)
}

/// Sends a TeX program's temporary files to `folder`.
pub(super) fn temporary_files(command: &mut Command, folder: &Path) {
    command.env("TMPDIR", folder);
    if cfg!(windows) {
        command.env("TEMP", folder).env("TMP", folder);
    }
}

/// A path as TeX reads it in its variables and arguments, which on Windows also takes `/`.
pub(super) fn tex_path(path: &Path) -> Result<String> {
    platform::slashed(path)
        .map(Into::into)
        .ok_or_else(|| "The source folder's path cannot be read by TeX.".into())
}

/// A search path for TeX that tries `folder` before the installed files.
pub(super) fn tex_search(folder: &Path) -> Result<String> {
    let separator = if cfg!(windows) { ';' } else { ':' };
    Ok(format!("{}{separator}", tex_path(folder)?))
}

/// Why a program that `run` started did not finish.
pub(super) enum RunFailure {
    Start,
    Limit,
    Exit,
    Cancelled,
}

/// Runs a TeX program by its name, as `locate` finds and `command_reading` confines it.
/// `stop` is consulted while it runs; when it returns true the program is killed.
pub(super) fn run(
    staging: &Path,
    work: &Path,
    source: &Path,
    name: &str,
    arguments: &[String],
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<(), RunFailure> {
    // Outside `staging`, where an engine that ran before can have put a link.
    let private = staging.parent().ok_or(RunFailure::Start)?;
    let private = source::Staging::new(private).map_err(|_| RunFailure::Start)?;
    let logfile = private.path().join("output.txt");
    let log = fs::File::create(&logfile).map_err(|_| RunFailure::Start)?;
    let search = tex_search(source).map_err(|_| RunFailure::Start)?;
    let output = tex_path(work).map_err(|_| RunFailure::Start)?;
    let mut command = command_reading(staging, source, &locate(name));
    temporary_files(&mut command, staging);
    let mut child = command
        .args(arguments)
        .current_dir(work)
        .env("HOME", staging.join("home"))
        .env("openin_any", "p")
        .env("openout_any", "p")
        .env("TEXMFOUTPUT", output)
        .env("TEXMFVAR", staging.join("home/texmf-var"))
        .env("TEXINPUTS", &search)
        .env("BIBINPUTS", &search)
        .env("BSTINPUTS", &search)
        .env("MKTEXPK", "0")
        .env("MKTEXTFM", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone().map_err(|_| RunFailure::Start)?))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|_| RunFailure::Start)?;
    loop {
        let status = child.try_wait().map_err(|_| RunFailure::Start)?;
        let mut size = 0u64;
        let mut count = 0usize;
        // The program deletes files of its own meanwhile: one that is gone weighs nothing.
        let gone = |error: &walkdir::Error| {
            let error = error.io_error();
            error.is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        };
        let bounded = walkdir::WalkDir::new(staging).into_iter().all(|entry| {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => return gone(&error),
            };
            count += 1;
            size = size.saturating_add(match entry.metadata() {
                Ok(file) => file.len(),
                Err(error) if gone(&error) => 0,
                Err(_) => OUTPUT_LIMIT,
            });
            !entry.file_type().is_symlink() && count <= 2 * FILE_LIMIT && size <= OUTPUT_LIMIT
        });
        if !bounded
            || started.elapsed() > Duration::from_secs(90)
            || fs::metadata(&logfile).is_ok_and(|m| m.len() > LOG_LIMIT)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Limit);
        }
        if stop() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Cancelled);
        }
        if let Some(status) = status {
            if status.success() {
                return Ok(());
            }
            return Err(RunFailure::Exit);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn a_program_may_delete_its_own_files_while_they_are_measured() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let staging = platform::canonicalize(staged.path()).unwrap();
        let shell = |script: &str| {
            let arguments = ["/bin/sh", "-c", script].map(String::from);
            let started = Instant::now();
            run(
                &staging,
                &staging,
                &staging,
                "env",
                &arguments,
                started,
                &|| false,
            )
        };
        let churn = "for i in $(seq 40); do seq -f 'file-%g' 300 | xargs touch; rm file-*; done";
        assert!(shell(churn).is_ok());
        let endless = "yes this fills the output";
        assert!(matches!(shell(endless), Err(RunFailure::Limit)));
    }

    #[test]
    fn sandbox_confines_writes_to_staging() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let staging = platform::canonicalize(staged.path()).unwrap();
        let write = |target: &Path| {
            command(&staging, Path::new("/bin/sh"))
                .args(["-c", "echo x > \"$1\"", "sh"])
                .arg(target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap()
        };
        let escaped = outside.path().join("out.txt");
        assert!(!write(&escaped).success());
        assert!(!escaped.exists());
        let inside = staging.join("in.txt");
        assert!(write(&inside).success());
        assert_eq!(fs::read_to_string(&inside).unwrap(), "x\n");
        // A source to read is not one to write.
        let source = platform::canonicalize(outside.path()).unwrap();
        let read_only = source.join("source.txt");
        fs::write(&read_only, "source\n").unwrap();
        let run = |command: &mut Command| {
            let command = command.args(["-c", "cat \"$1\" && echo x > \"$1\"", "sh"]);
            command.arg(&read_only).output().unwrap()
        };
        let shell = Path::new("/bin/sh");
        assert_eq!(run(&mut command(&staging, shell)).stdout, b"");
        let output = run(&mut command_reading(&staging, &source, shell));
        assert_eq!(output.stdout, b"source\n");
        assert!(!output.status.success());
        assert_eq!(fs::read_to_string(&read_only).unwrap(), "source\n");
    }
}
