use super::*;
use std::{
    io::{Read, Write},
    process::{Child, Stdio},
    time::Instant,
};

pub(super) const LIMIT: &str =
    "The TeX build exceeded its time or output limit. Review the source before trying again.";
/// The error of a build, figure conversion or TeX run that `stop` ended.
pub(super) const CANCELLED: &str = "The TeX build was cancelled.";
const REPLACED: &str =
    "This source replaces the files its TeX build writes, so PaperTok did not use the result.";

/// `files::read_output`, with what is wrong with the file `name` that a build wrote.
fn read_written(output: &Path, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    files::read_output(output, name, limit).map_err(|error| {
        if error == files::TOO_LARGE {
            let megabytes = limit / (1024 * 1024);
            format!("The TeX build wrote a {name} larger than the {megabytes} MB PaperTok reads.")
        } else {
            REPLACED.into()
        }
    })
}

pub(super) fn bibliography(
    staging: &Path,
    work: &Path,
    source: &Path,
    job: &str,
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<bool> {
    if work.join(format!("{job}.bbl")).is_file() {
        return Ok(false);
    }
    let Some(auxiliary) = read_written(work, &format!("{job}.aux"), 2 * 1024 * 1024)? else {
        return Ok(false);
    };
    let auxiliary = String::from_utf8_lossy(&auxiliary);
    if !auxiliary.contains("\\bibdata{") || !auxiliary.contains("\\citation{") {
        return Ok(false);
    }
    tex_tools::run(
        staging,
        work,
        source,
        "bibtex",
        &[job.into()],
        started,
        stop,
    )
    .map_err(|failure| match failure {
        tex_tools::RunFailure::Cancelled => CANCELLED,
        _ => "The bibliography could not be built. Include its .bib and .bst files, or a compiled .bbl file, then rebuild.",
    })?;
    files::safe_file(work, &format!("{job}.bbl"))?;
    Ok(true)
}

/// The first TeX error in a log with the line after it, which TeX uses to continue
/// the message or to show the offending source line. Matches both `! Message` and
/// the `file:line: Message` form that `-file-line-error` prints.
pub(super) fn tex_error(log: &str) -> Option<String> {
    let file_line = |line: &str| {
        line.split_once(':').is_some_and(|(file, rest)| {
            !file.is_empty()
                && !file.contains(char::is_whitespace)
                && rest.split_once(": ").is_some_and(|(number, _)| {
                    !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
                })
        })
    };
    let mut lines = log.lines();
    let first = lines.find(|line| line.starts_with("! ") || file_line(line))?;
    let next = lines.find(|line| !line.trim().is_empty()).unwrap_or("");
    let joined = format!("{first} {next}")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    Some(joined.chars().take(400).collect())
}

const FIGURES: usize = 256;
const FIGURE_LIMIT: u64 = 16 * 1024 * 1024;
const PASS_LIMIT: Duration = Duration::from_secs(60);
/// The most an engine's own log may weigh: it says more than the engine prints.
const TRANSCRIPT_LIMIT: u64 = 32 * 1024 * 1024;

/// Converts each EPS figure under `staging` to the `-eps-converted-to.pdf` file that
/// graphicx's pdfTeX driver uses when it exists, because `-no-shell-escape` keeps
/// pdflatex from running epstopdf itself. A figure's extension may be in capitals: graphicx
/// still finds it as `.eps` and names the output from the file's stem as it is on disk and its
/// `.eps` rule. Writes only beside the figures in `staging`,
/// which both callers of `build` make as a copy of the project. A figure that does not
/// convert is left for the build to report; only the shared deadline or `stop` stops
/// the build.
fn convert_eps(
    staging: &Path,
    output: &Path,
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<()> {
    let ghostscript = tex_tools::locate("gs");
    if !ghostscript.is_file() {
        return Ok(());
    }
    let figures = walkdir::WalkDir::new(staging)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.depth() != 1 || entry.file_name() != ".research")
        .filter_map(std::result::Result::ok)
        .filter(|entry| {
            entry.file_type().is_file()
                && entry
                    .path()
                    .extension()
                    .and_then(|v| v.to_str())
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("eps"))
        });
    let mut attempted = 0;
    for figure in figures {
        if attempted == FIGURES {
            break;
        }
        let (Some(directory), Some(name), Some(stem)) = (
            figure.path().parent(),
            figure.file_name().to_str(),
            figure.path().file_stem().and_then(|v| v.to_str()),
        ) else {
            continue;
        };
        let converted = directory.join(format!("{stem}-eps-converted-to.pdf"));
        if fs::symlink_metadata(&converted).is_ok()
            || figure.metadata().map_or(true, |m| m.len() > FIGURE_LIMIT)
        {
            continue;
        }
        attempted += 1;
        // `./` keeps a name from reading as an option or a pipe; `%%` from a page pattern.
        let mut command = tex_tools::command(staging, &ghostscript);
        tex_tools::temporary_files(&mut command, output);
        let Ok(mut child) = command
            .current_dir(directory)
            .args([
                "-q",
                "-dSAFER",
                "-dBATCH",
                "-dNOPAUSE",
                "-sDEVICE=pdfwrite",
                "-dEPSCrop",
            ])
            .arg(format!(
                "-sOutputFile=./{stem}-eps-converted-to.pdf",
                stem = stem.replace('%', "%%")
            ))
            .arg(format!("./{name}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return Ok(());
        };
        let converts = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) => {}
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
            }
            if started.elapsed() > PASS_LIMIT {
                let _ = child.kill();
                let _ = child.wait();
                return Err(LIMIT.into());
            }
            if stop() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CANCELLED.into());
            }
            if fs::metadata(&converted).is_ok_and(|m| m.len() > FIGURE_LIMIT) {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        if !converts {
            // A partial PDF would stop the build with a less useful error than a missing one.
            let _ = fs::remove_file(&converted);
        }
    }
    Ok(())
}

pub(super) const INSTALL: &str = if cfg!(target_os = "macos") {
    "Install MacTeX or BasicTeX to build PDFs on this Mac, then try again."
} else {
    "Install TeX Live to build PDFs on this computer, then try again."
};

/// The engine that `source`, a root document, is written for: the one its `% !TEX program`
/// comment names, else a Unicode engine when its preamble loads a package that needs one. A
/// preamble that asks which engine is running supports several, so it starts in pdfLaTeX. A
/// need that only a file the preamble inputs shows is left for pdfLaTeX's error to tell.
fn preferred(source: &str) -> TexEngine {
    // TeXShop, which defined the comment, reads it from the first twenty lines.
    let named = source.lines().take(20).find_map(|line| {
        let line = line.trim_start().strip_prefix('%')?.trim_start();
        let line = line.strip_prefix('!')?.trim_start().to_ascii_lowercase();
        let line = line.strip_prefix("tex")?.trim_start();
        let line = line.strip_prefix("ts-").unwrap_or(line);
        let name = line.strip_prefix("program")?.trim_start();
        match name.strip_prefix('=')?.split_whitespace().next()? {
            "pdflatex" => Some(TexEngine::Pdflatex),
            "xelatex" => Some(TexEngine::Xelatex),
            "lualatex" => Some(TexEngine::Lualatex),
            _ => None,
        }
    });
    if let Some(engine) = named {
        return engine;
    }
    let mut preamble = String::new();
    for line in source.lines() {
        let mut escaped = false;
        let end = line.find(|character| {
            let comment = character == '%' && !escaped;
            escaped = character == '\\' && !escaped;
            comment
        });
        let line = &line[..end.unwrap_or(line.len())];
        if let Some((last, _)) = line.split_once("\\begin{document}") {
            preamble.push_str(last);
            break;
        }
        preamble.push_str(line);
        preamble.push('\n');
    }
    let lowercase = preamble.to_ascii_lowercase();
    let tests = [
        "\\ifpdftex",
        "\\ifxetex",
        "\\ifluatex",
        "\\iftutex",
        "\\xetexversion",
        "\\xetexrevision",
        "\\luatexversion",
        "\\pdftexversion",
        "\\sys_if_engine",
    ];
    if tests.iter().any(|test| lowercase.contains(test)) {
        return TexEngine::Pdflatex;
    }
    let loaded = loaded(&preamble);
    let any = |needs: &dyn Fn(&str) -> bool| loaded.iter().any(|name| needs(name));
    if preamble.contains("\\directlua")
        || any(&|name| {
            name == "luacode" || name.starts_with("luatexja") || name.starts_with("ltjs")
        })
    {
        TexEngine::Lualatex
    } else if any(&|name| {
        name.starts_with("ctex")
            || matches!(name, "fontspec" | "xeCJK" | "polyglossia" | "unicode-math")
    }) {
        TexEngine::Xelatex
    } else {
        TexEngine::Pdflatex
    }
}

/// The class and packages that `preamble`, without its comments, loads by name.
fn loaded(preamble: &str) -> Vec<&str> {
    let mut names = Vec::new();
    for command in ["\\documentclass", "\\usepackage", "\\RequirePackage"] {
        for (start, _) in preamble.match_indices(command) {
            let mut rest = preamble[start + command.len()..].trim_start();
            if rest.starts_with('[') {
                let mut depth = 0i32;
                let end = rest.find(|character| {
                    match character {
                        '{' => depth += 1,
                        '}' => depth -= 1,
                        _ => {}
                    }
                    character == ']' && depth == 0
                });
                let Some(end) = end else { continue };
                rest = rest[end + 1..].trim_start();
            }
            if let Some((list, _)) = rest.strip_prefix('{').and_then(|rest| rest.split_once('}')) {
                names.extend(list.split(',').map(str::trim));
            }
        }
    }
    names
}

/// Why another engine can build what one could not.
#[derive(Debug, PartialEq)]
enum Retry {
    /// The source holds characters this engine is not set up to typeset.
    Characters,
    /// A package refuses this engine.
    Engine,
    /// This engine did not find a font by its name.
    Fonts,
}

/// What the log of a failed build by `engine` says another engine could change.
fn retry(engine: TexEngine, log: &str) -> Option<Retry> {
    // TeX breaks its lines at a fixed width, inside words too.
    let log: String = log.split_whitespace().collect();
    let says = |messages: &[&str]| messages.iter().any(|message| log.contains(message));
    if says(&[
        "FatalPackagefontspecError",
        "CriticalPackagectexError",
        "Cannotberunwithpdftex",
        "requiresXeTeXtofunction",
        "ThispackagerequiresLua",
        "XeTeXisrequired",
        "LuaTeXisrequired",
    ]) {
        return Some(Retry::Engine);
    }
    match engine {
        TexEngine::Pdflatex => (says(&["notsetupforusewithLaTeX"]) && says(&["Unicodechar"])
            || says(&[
                "InvalidUTF-8byte",
                "Keyboardcharacterusedisundefined",
                "unavailableinencoding",
            ]))
        .then_some(Retry::Characters),
        // Paranoid mode keeps luaotfload from listing the installed fonts, so it finds one by
        // its file's name only. XeTeX asks macOS for them.
        TexEngine::Lualatex => {
            (says(&["PackagefontspecError"]) && says(&["cannotbefound"])).then_some(Retry::Fonts)
        }
        TexEngine::Xelatex => None,
    }
}

/// The first character that a log says the PDF lacks: XeTeX and LuaTeX leave out what a font
/// has no glyph for, and go on. ASCII and characters that print nothing do not count, nor
/// does `nullfont`, in which drawings discard text on purpose. A document that sets
/// `\tracinglostchars` to zero keeps the engine from saying it anywhere, and is not detected.
fn lost_character(log: &str) -> Option<char> {
    log.lines()
        .filter(|line| !line.contains("nullfont"))
        .filter_map(|line| {
            line.strip_prefix("Missing character: There is no ")?
                .chars()
                .next()
        })
        .find(|character| {
            let invisible = character.is_whitespace()
                || character.is_control()
                || matches!(character, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}');
            !character.is_ascii() && !invisible
        })
}

/// Why XeLaTeX must not build `staging`, whose root document is `stem`: it hands two kinds of
/// names to other programs without escaping them. Its PDF's goes to a shell, between double
/// quotes. A PostScript figure's goes in the command that converts it, where a quote ends it
/// and what follows is an option for Ghostscript. `TexEngine::command` checks the figures the
/// document writes while it runs; these are refused before, with a reason the agent can act on.
fn unsafe_name(staging: &Path, stem: &str) -> Result<Option<String>> {
    if stem.contains(['"', '$', '`', '\\']) || stem.contains(char::is_control) {
        return Ok(Some(format!(
            "XeLaTeX cannot build a main file called {stem:?}. Give it a name with letters, digits and hyphens."
        )));
    }
    for entry in walkdir::WalkDir::new(staging).follow_links(false) {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path().strip_prefix(staging);
        let path = path.map_err(|e| e.to_string())?.to_string_lossy();
        let plain = !path.starts_with('-')
            && !path.contains(|character: char| {
                character.is_whitespace()
                    || character.is_control()
                    || matches!(character, '\'' | '"' | char::REPLACEMENT_CHARACTER)
            });
        if !plain && is_postscript(entry.path()) {
            return Ok(Some(format!(
                "XeLaTeX cannot convert the PostScript figure {path:?}. Its path must have no spaces or quotes, nor start with a hyphen."
            )));
        }
    }
    Ok(None)
}

/// Whether XeLaTeX would hand the file to Ghostscript, which it decides by the content.
fn is_postscript(file: &Path) -> bool {
    let extension = file.extension().and_then(|v| v.to_str()).unwrap_or("");
    let mut start = Vec::new();
    ["eps", "ps", "epsi", "epsf"].contains(&extension.to_ascii_lowercase().as_str())
        || fs::File::open(file)
            .and_then(|file| file.take(2).read_to_end(&mut start))
            .is_ok_and(|_| start == b"%!")
}

/// Whether an engine that `build` can use is installed.
pub(super) fn installed() -> bool {
    [TexEngine::Pdflatex, TexEngine::Xelatex, TexEngine::Lualatex]
        .into_iter()
        .any(TexEngine::available)
}

/// The engine `build` starts with, or why it refuses the document before it runs any.
pub(super) fn first_engine(root: &Path, document: &str) -> Result<TexEngine> {
    if Path::new(document).extension().and_then(|v| v.to_str()) != Some("tex") {
        return Err("Choose a .tex root document before building.".into());
    }
    let source = files::safe_file(root, document)?;
    // A root file too large to read whole is left for the engine to report.
    let source = files::read_bytes(&source, TEXT_LIMIT as u64).unwrap_or_default();
    [
        preferred(&String::from_utf8_lossy(&source)),
        TexEngine::Pdflatex,
    ]
    .into_iter()
    .find(|engine| engine.available())
    .ok_or_else(|| INSTALL.into())
}

/// Builds with the engine the document is written for and, when the failure is one that a
/// Unicode engine may not have, with XeLaTeX and then LuaLaTeX. When none builds it, the
/// result is the failure to act on, and its log ends with why each other engine failed.
/// `stop` is consulted while each tool runs; when it returns true the tool is killed and
/// the build fails with `CANCELLED`.
pub(super) fn build(root: &Path, document: &str, stop: &dyn Fn() -> bool) -> Result<Build> {
    let engine = first_engine(root, document)?;
    // The agent writes this source, so the engines are confined as the conversion is.
    let staging = platform::canonicalize(root).map_err(|e| e.to_string())?;
    let output = clear_output(&staging)?;
    // The figures share the first pass's time limit and the bibliography's deadline.
    let started = Instant::now();
    convert_eps(&staging, &output, started, stop)?;
    let mut failed = compile(&staging, &output, document, engine, started, stop)?;
    if failed.success {
        return Ok(failed);
    }
    let Some(reason) = retry(engine, &failed.log) else {
        return Ok(failed);
    };
    let mut tried = String::new();
    let others = [TexEngine::Xelatex, TexEngine::Lualatex];
    for other in others.into_iter().filter(|v| *v != engine && v.available()) {
        // Another engine's auxiliary files can stop this one.
        clear_output(&staging)?;
        let mut lost = false;
        let why = match compile(&staging, &output, document, other, Instant::now(), stop) {
            Ok(build) if build.success => return Ok(build),
            Ok(build) => {
                lost = lost_character(&build.log).is_some();
                if retry(engine, &failed.log) == Some(Retry::Engine) {
                    // The engine that a package asks for says more than the one it refuses.
                    failed = build;
                    None
                } else {
                    tex_error(&build.log)
                }
            }
            Err(message) if message == CANCELLED || reason == Retry::Engine => return Err(message),
            Err(message) => Some(message),
        };
        if let Some(why) = why {
            tried.push_str(&format!("\nPaperTok also tried {}: {why}\n", other.name()));
        }
        // The next engine sets the document in the same fonts, which lack the same characters.
        if lost {
            break;
        }
    }
    failed.log.push_str(&tried);
    Ok(failed)
}

/// An empty folder inside `staging` for an engine to write in.
fn clear_output(staging: &Path) -> Result<PathBuf> {
    let private = staging.join(".research");
    files::private_dir(&private)?;
    let output = private.join("papertok-build");
    match fs::remove_dir_all(&output) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
        _ => files::private_dir(&output)?,
    }
    Ok(output)
}

/// Refuses an output folder that is no longer where `clear_output` made it. An engine can write
/// everywhere in `staging`, and a link in place of a folder would take PaperTok, which no
/// sandbox confines, somewhere else.
fn require_folders(staging: &Path, home: &Path) -> Result<()> {
    let mut folders = home.ancestors().take_while(|folder| *folder != staging);
    if folders.all(|folder| fs::symlink_metadata(folder).is_ok_and(|found| found.is_dir())) {
        return Ok(());
    }
    Err(REPLACED.into())
}

/// Ends an engine and the programs it started, such as xdvipdfmx and its Ghostscript.
fn end(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(group) = libc::pid_t::try_from(child.id()) {
        // SAFETY: `killpg` takes plain integers. `compile` starts the child as the leader of
        // its own group and has not waited for it, so the group is still the child's.
        unsafe { libc::killpg(group, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Builds `document` with one engine. `staging` must be canonical, and `output` what
/// `clear_output` made in it.
fn compile(
    staging: &Path,
    output: &Path,
    document: &str,
    engine: TexEngine,
    started: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<Build> {
    let home = output.join("home");
    files::private_dir(&home)?;
    let stem = Path::new(document)
        .file_stem()
        .and_then(|v| v.to_str())
        .ok_or("The root filename is invalid.")?;
    let answer = |success, pdf_base64, log| Build {
        success,
        engine: Some(engine),
        pdf_base64,
        log,
        build_id: None,
        built_at: None,
        source_revision: None,
        reader_error: None,
    };
    if engine == TexEngine::Xelatex {
        if let Some(problem) = unsafe_name(staging, stem)? {
            return Ok(answer(false, None, format!("! {problem}\n")));
        }
    }
    let bibliography_name = format!("{stem}.bbl");
    if let Some(bytes) = files::read_output(staging, &bibliography_name, PROJECT_LIMIT)? {
        fs::File::create_new(output.join(&bibliography_name))
            .and_then(|mut file| file.write_all(&bytes))
            .map_err(|e| e.to_string())?;
    }
    // Outside `staging`, so what the document runs cannot put a link in its place.
    let private = source::Staging::new(staging.parent().ok_or("Missing account folder")?)?;
    let logfile = private.path().join("compiler-output.txt");
    let mut success = false;
    let mut pass = 0;
    let mut passes = 2;
    while pass < passes {
        require_folders(staging, &home)?;
        let log = fs::File::create(&logfile).map_err(|e| e.to_string())?;
        let mut command = engine.command(staging, output, &home)?;
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = command
            .current_dir(staging)
            .arg(format!("./{document}"))
            .stdin(Stdio::null())
            .stdout(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(log))
            .spawn()
            .map_err(|e| format!("The TeX compiler could not start: {e}"))?;
        let start = if pass == 0 { started } else { Instant::now() };
        loop {
            match child.try_wait().map_err(|e| e.to_string())? {
                Some(status) => {
                    success = status.success();
                    break;
                }
                None => {
                    if start.elapsed() > PASS_LIMIT
                        || fs::metadata(&logfile)
                            .map(|m| m.len() > 2 * 1024 * 1024)
                            .unwrap_or(false)
                    {
                        end(&mut child);
                        return Err(LIMIT.into());
                    }
                    if stop() {
                        end(&mut child);
                        return Err(CANCELLED.into());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        if !success {
            break;
        }
        if pass == 0 && bibliography(staging, output, staging, stem, started, stop)? {
            passes = 3;
        }
        pass += 1;
    }
    require_folders(staging, &home)?;
    let mut log =
        String::from_utf8_lossy(&files::read_bytes(&logfile, 2 * 1024 * 1024)?).into_owned();
    let written =
        |extension: &str, limit| read_written(output, &format!("{stem}.{extension}"), limit);
    // A PDF that silently lacks part of the text is no build. pdfTeX refuses such characters
    // itself; the words are its own, which a publication reports as an unsupported script. A
    // document can keep the warning out of what the engine prints, and older formats do.
    let lost = if success && engine != TexEngine::Pdflatex {
        let transcript = written("log", TRANSCRIPT_LIMIT)?.unwrap_or_default();
        lost_character(&log).or_else(|| lost_character(&String::from_utf8_lossy(&transcript)))
    } else {
        None
    };
    if let Some(character) = lost {
        success = false;
        log.push_str(&format!(
            "\n! Unicode character {character} (U+{:04X}) not set up for use with LaTeX:\nthe document's fonts lack it, so {} left it out. Choose a font that has it.\n",
            u32::from(character),
            engine.name(),
        ));
    }
    let pdf = if success {
        written("pdf", PROJECT_LIMIT)?
    } else {
        None
    };
    let pdf_base64 = pdf.map(|bytes| STANDARD.encode(bytes));
    Ok(answer(pdf_base64.is_some(), pdf_base64, log))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tex_error_reads_file_line_errors() {
        assert_eq!(
            tex_error("(./main.tex\n./main.tex:44: LaTeX Error: Unicode character М (U+041C)\n               not set up for use with LaTeX.\n").as_deref(),
            Some("./main.tex:44: LaTeX Error: Unicode character М (U+041C) not set up for use with LaTeX.")
        );
    }

    #[test]
    fn tex_error_reads_bang_errors() {
        assert_eq!(
            tex_error("! Undefined control sequence.\nl.3 \\foo\n").as_deref(),
            Some("! Undefined control sequence. l.3 \\foo")
        );
    }

    #[test]
    fn tex_error_is_none_without_an_error() {
        assert_eq!(tex_error("This is pdfTeX\n"), None);
    }

    #[test]
    fn builds_pdf_and_reader_bibliographies_from_captured_sources() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let text = "\\documentclass{article}\\begin{document}Evidence \\cite{reference}.\\bibliographystyle{plain}\\bibliography{references}\\end{document}";
        fs::write(project.path().join("main.tex"), text).unwrap();
        let bibliography = "@article{reference, author={Ada Author}, title={Source bibliography title}, journal={Example}, year={2026}}";
        fs::write(project.path().join("references.bib"), bibliography).unwrap();
        let pdf = build(project.path(), "main.tex", &|| false).unwrap();
        assert!(pdf.success, "{}", pdf.log);
        assert!(!pdf.log.contains("undefined"), "{}", pdf.log);
        assert!(
            fs::read_to_string(project.path().join(".research/papertok-build/main.bbl"))
                .unwrap()
                .contains("Source bibliography title")
        );
        let reader = converted(project.path());
        let references = reader["references"].to_string();
        assert!(references.contains("Source bibliography title"));
        assert!(references.contains("ref-reference"));
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            text
        );
        assert_eq!(
            fs::read_to_string(project.path().join("references.bib")).unwrap(),
            bibliography
        );
        assert!(!project.path().join("main.bbl").exists());

        fs::write(
            project.path().join("references.bib"),
            bibliography.replace("Source bibliography title", "Updated bibliography title"),
        )
        .unwrap();
        assert!(
            build(project.path(), "main.tex", &|| false)
                .unwrap()
                .success
        );
        let updated =
            fs::read_to_string(project.path().join(".research/papertok-build/main.bbl")).unwrap();
        assert!(updated.contains("Updated bibliography title"));
        assert!(!updated.contains("Source bibliography title"));
    }

    fn converted(root: &Path) -> serde_json::Value {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let revision = reader::source_revision(root, "main.tex").unwrap();
        reader_conversions::convert(account.path(), root, "main.tex", &revision, &|| false)
            .unwrap_or_else(|failure| panic!("{}", failure.message))
            .document
            .full_text
    }

    fn tree(root: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        walkdir::WalkDir::new(root)
            .into_iter()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| {
                (
                    entry.path().strip_prefix(root).unwrap().to_path_buf(),
                    fs::read(entry.path()).unwrap(),
                )
            })
            .collect()
    }

    #[test]
    fn an_eps_figure_is_converted_before_the_build() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            "\\documentclass{article}\\usepackage{graphicx}\\begin{document}\\includegraphics{fig}\\end{document}",
        )
        .unwrap();
        fs::write(
            project.path().join("fig.eps"),
            "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\nnewpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill\nshowpage\n",
        )
        .unwrap();
        let before = tree(project.path());
        // Both callers build a staged copy, never the project itself.
        let compiled = source::Staging::new(&std::env::temp_dir()).unwrap();
        source::copy_folder(project.path(), compiled.path()).unwrap();
        let result = build(compiled.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(result.pdf_base64.unwrap().starts_with("JVBER"));
        assert!(fs::read(compiled.path().join("fig-eps-converted-to.pdf"))
            .unwrap()
            .starts_with(b"%PDF-"));
        assert_eq!(tree(project.path()), before);
    }

    #[test]
    fn an_eps_figure_named_in_capitals_is_converted_beside_it() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            "\\documentclass{article}\\usepackage{graphicx}\\begin{document}\\includegraphics{Fig}\\end{document}",
        )
        .unwrap();
        fs::write(
            project.path().join("Fig.EPS"),
            "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\nnewpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill\nshowpage\n",
        )
        .unwrap();
        let result = build(project.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        let converted = fs::read_dir(project.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with("-converted-to.pdf"))
            .collect::<Vec<_>>();
        assert_eq!(converted, ["Fig-eps-converted-to.pdf"]);
    }

    #[test]
    fn bibliography_cannot_read_outside_the_captured_source() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            outside.path().join("private.bib"),
            "@article{reference, title={PRIVATE BIBLIOGRAPHY}, year={2026}}",
        )
        .unwrap();
        fs::write(project.path().join("main.tex"), format!("\\documentclass{{article}}\\begin{{document}}Evidence \\cite{{reference}}.\\bibliographystyle{{plain}}\\bibliography{{{}/private}}\\end{{document}}", outside.path().display())).unwrap();
        assert!(build(project.path(), "main.tex", &|| false)
            .err()
            .unwrap()
            .contains("bibliography"));
        assert!(!converted(project.path())
            .to_string()
            .contains("PRIVATE BIBLIOGRAPHY"));
    }

    #[test]
    fn nofiles_builds_a_pdf_without_auxiliary_output() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            r"\documentclass{article}\nofiles\begin{document}Result without auxiliary files.\end{document}",
        )
        .unwrap();
        let result = build(project.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(result.pdf_base64.unwrap().starts_with("JVBER"));
        assert!(!project
            .path()
            .join(".research/papertok-build/main.aux")
            .exists());
    }

    #[test]
    fn bibliography_rejects_invalid_auxiliary_files() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        let auxiliary = project.path().join("main.aux");
        fs::create_dir(&auxiliary).unwrap();
        assert!(bibliography(
            project.path(),
            project.path(),
            project.path(),
            "main",
            Instant::now(),
            &|| false
        )
        .is_err());
        fs::remove_dir(&auxiliary).unwrap();
        platform::symlink(project.path().join("missing.aux"), &auxiliary).unwrap();
        assert!(bibliography(
            project.path(),
            project.path(),
            project.path(),
            "main",
            Instant::now(),
            &|| false
        )
        .is_err());
    }

    #[test]
    fn revtex_without_citations_does_not_require_an_empty_bibliography() {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            "\\documentclass{revtex4-2}\\begin{document}A result without citations.\\end{document}",
        )
        .unwrap();
        let result = build(project.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(converted(project.path())["body"]
            .to_string()
            .contains("A result without citations."));
    }

    #[test]
    fn compile_refuses_absolute_input_and_shell_escape() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let private = source::Staging::new(&std::env::temp_dir()).unwrap();
        let secret = private.path().join("private.tex");
        fs::write(&secret, "PAPERTOK_PRIVATE_FIXTURE").unwrap();
        fs::write(
            staged.path().join("main.tex"),
            format!(
                "\\documentclass{{article}}\n\\begin{{document}}\n\\input{{{}}}\n\\end{{document}}",
                secret.display()
            ),
        )
        .unwrap();
        let result = build(staged.path(), "main.tex", &|| false).unwrap();
        assert!(!result.success);
        assert!(!result.log.contains("PAPERTOK_PRIVATE_FIXTURE"));
        fs::write(staged.path().join("main.tex"),"\\documentclass{article}\n\\begin{document}\n\\immediate\\write18{touch shell-ran}\nSafe.\n\\end{document}").unwrap();
        let result = build(staged.path(), "main.tex", &|| false).unwrap();
        assert!(result.success, "{}", result.log);
        assert!(!staged.path().join("shell-ran").exists());
        assert!(result.pdf_base64.unwrap().starts_with("JVBER"));
    }

    #[test]
    fn the_root_document_chooses_its_engine() {
        use TexEngine::{Lualatex, Pdflatex, Xelatex};
        let article = |preamble: &str| {
            format!("\\documentclass{{article}}\n{preamble}\n\\begin{{document}}x\\end{{document}}")
        };
        for (source, engine) in [
            (article(""), Pdflatex),
            (article("% !TEX program = xelatex"), Xelatex),
            (article("%!TeX TS-program = LuaLaTeX"), Lualatex),
            (
                article("% !TEX program = pdflatex\n\\usepackage{fontspec}"),
                Pdflatex,
            ),
            (
                article("% !TEX program = latexmk\n\\usepackage{fontspec}"),
                Xelatex,
            ),
            (
                article(&format!("{}% !TEX program = xelatex", "\n".repeat(20))),
                Pdflatex,
            ),
            (article("\\usepackage{amsmath, fontspec}"), Xelatex),
            (
                article("\\usepackage[a={[x]},\n b]%\n {unicode-math}"),
                Xelatex,
            ),
            (article("\\RequirePackage{xeCJK}"), Xelatex),
            (article("\\usepackage{polyglossia}"), Xelatex),
            (article("\\usepackage[UTF8]{ctex}"), Xelatex),
            (
                "\\documentclass[12pt]{ctexart}\\begin{document}".into(),
                Xelatex,
            ),
            (article("\\usepackage{luatexja}"), Lualatex),
            (
                article("\\usepackage{fontspec}\n\\usepackage{luacode}"),
                Lualatex,
            ),
            (
                article("\\usepackage{fontspec}\\directlua{x = 1}"),
                Lualatex,
            ),
            ("\\documentclass{ltjsarticle}".into(), Lualatex),
            (article("% \\usepackage{fontspec}"), Pdflatex),
            (
                article("\\newcommand{\\p}{5\\%}\\usepackage{fontspec}"),
                Xelatex,
            ),
            (article("\\usepackage{fontspecial}"), Pdflatex),
            // The body is text, and this preamble builds in any engine.
            (
                "\\documentclass{article}\\begin{document}\\verb|\\usepackage{fontspec}|".into(),
                Pdflatex,
            ),
            (
                article("\\usepackage{iftex}\\ifPDFTeX\\else\\usepackage{fontspec}\\fi"),
                Pdflatex,
            ),
        ] {
            assert_eq!(preferred(&source), engine, "{source}");
        }
    }

    #[test]
    fn a_log_says_whether_another_engine_could_build_the_source() {
        use TexEngine::{Lualatex, Pdflatex, Xelatex};
        for (engine, log, expected) in [
            (
                Pdflatex,
                "./main.tex:44: LaTeX Error: Unicode character М (U+041C)\n               not set up for use with LaTeX.\n",
                Some(Retry::Characters),
            ),
            // TeX broke the line inside a word.
            (
                Pdflatex,
                "./sections/a-long-name-that-fills-the-line.tex:1044: LaTeX Error: Unicode chara\ncter М (U+041C)\n               not set up for use with LaTeX.\n",
                Some(Retry::Characters),
            ),
            (
                Pdflatex,
                "! Package inputenc Error: Unicode char М (U+41C)\n(inputenc)                not set up for use with LaTeX.\n",
                Some(Retry::Characters),
            ),
            (
                Pdflatex,
                "! Package inputenc Error: Invalid UTF-8 byte \"E9.\n",
                Some(Retry::Characters),
            ),
            (
                Pdflatex,
                "./main.tex:1: LaTeX Error: Command \\CYRM unavailable in encoding T1.\n",
                Some(Retry::Characters),
            ),
            (
                Pdflatex,
                "fontspec.sty:101: Fatal P\nackage fontspec Error: The fontspec package requires either XeTeX or\n(fontspec)                      LuaTeX.\n",
                Some(Retry::Engine),
            ),
            (
                Xelatex,
                " * LuaTeX is required to compile this document.\n",
                Some(Retry::Engine),
            ),
            (
                Lualatex,
                "./main.tex:1: Package fontspec Error: \n(fontspec)                The font \"Times New Roman\" cannot be found; this may be\n",
                Some(Retry::Fonts),
            ),
            (
                Xelatex,
                "./main.tex:1: Package fontspec Error: \n(fontspec)                The font \"Times New Roman\" cannot be found; this may be\n",
                None,
            ),
            (Pdflatex, "./main.tex:3: Undefined control sequence.\n", None),
            (Pdflatex, "./main.tex:3: Missing $ inserted.\n", None),
        ] {
            assert_eq!(retry(engine, log), expected, "{engine:?} {log}");
        }
    }

    #[test]
    fn a_log_names_the_first_character_missing_from_the_pdf() {
        for (log, lost) in [
            (
                "Missing character: There is no ; in font nullfont!\nMissing character: There is no М (U+041C) in font [lmroman10-regular]!\n",
                Some('М'),
            ),
            ("Missing character: There is no ế (\"1EBF) in font ec-lmr10!\n", Some('ế')),
            ("Missing character: There is no \u{fffd} (U+FFFD) in font [lmroman10-regular]!\n", Some('\u{fffd}')),
            ("Missing character: There is no é in font nullfont!\n", None),
            ("Missing character: There is no - in font manfnt!\n", None),
            ("Missing character: There is no \u{a0} (U+00A0) in font cmr10!\n", None),
            ("Missing character: There is no \u{200b} (U+200B) in font cmr10!\n", None),
            ("Output written on main.pdf (1 page).\n", None),
        ] {
            assert_eq!(lost_character(log), lost, "{log}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn ending_an_engine_ends_the_programs_it_started() {
        use std::{io::BufRead, os::unix::process::CommandExt};
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 600 & echo $!; wait"])
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let started: libc::pid_t = line.trim().parse().unwrap();
        // SAFETY: signal 0 only asks whether the process exists.
        let runs = || unsafe { libc::kill(started, 0) } == 0;
        assert!(runs());
        end(&mut child);
        let deadline = Instant::now() + Duration::from_secs(10);
        while runs() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!runs());
    }
}

/// The Unicode engines run only where the sandbox confines them.
#[cfg(all(test, target_os = "macos"))]
mod unicode_tests {
    use super::*;

    fn project(source: &str) -> source::Staging {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("main.tex"), source).unwrap();
        project
    }

    fn built(project: &source::Staging) -> Build {
        build(project.path(), "main.tex", &|| false).unwrap()
    }

    /// Checks that `build` made a PDF with `engine`.
    fn assert_built(build: &Build, engine: TexEngine) {
        assert!(build.success, "{}", build.log);
        assert_eq!(build.engine, Some(engine), "{}", build.log);
        let pdf = build.pdf_base64.as_deref().unwrap();
        assert!(STANDARD.decode(pdf).unwrap().starts_with(b"%PDF-"));
        assert_eq!(lost_character(&build.log), None);
    }

    /// The names at the top of the project after a build.
    fn names(project: &source::Staging) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(project.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_plain_document_builds_with_pdflatex() {
        let project = project("\\documentclass{article}\\begin{document}Plain.\\end{document}");
        assert_built(&built(&project), TexEngine::Pdflatex);
    }

    #[test]
    fn cjk_and_cyrillic_text_builds_with_xelatex() {
        let project = project(concat!(
            "\\documentclass{article}\\usepackage{xeCJK}\\usepackage{fontspec}",
            "\\setmainfont{cmunrm.otf}\\setCJKmainfont{FandolSong-Regular.otf}",
            "\\begin{document}Мы пишем. 漢字\\end{document}"
        ));
        assert_built(&built(&project), TexEngine::Xelatex);
        assert_eq!(names(&project), [".research", "main.tex"]);
    }

    #[test]
    fn a_character_only_a_unicode_engine_sets_falls_back_to_xelatex() {
        let project =
            project("\\documentclass{article}\\begin{document}Tiếng Việt.\\end{document}");
        assert_built(&built(&project), TexEngine::Xelatex);
    }

    #[test]
    fn a_preamble_file_that_loads_fontspec_falls_back_to_xelatex() {
        let project =
            project("\\documentclass{article}\\input{setup}\\begin{document}Мы\\end{document}");
        fs::write(
            project.path().join("setup.tex"),
            "\\usepackage{fontspec}\\setmainfont{cmunrm.otf}",
        )
        .unwrap();
        assert_built(&built(&project), TexEngine::Xelatex);
        // Then the error to act on is the one of the engine the preamble asks for.
        fs::write(
            project.path().join("setup.tex"),
            "\\usepackage{fontspec}\\undefinedcommandxyz",
        )
        .unwrap();
        let failed = built(&project);
        assert!(!failed.success);
        assert_eq!(failed.engine, Some(TexEngine::Xelatex));
        assert!(tex_error(&failed.log)
            .unwrap()
            .contains("undefinedcommandxyz"));
    }

    #[test]
    fn text_that_no_font_of_the_document_can_set_keeps_the_pdflatex_error() {
        let project = project("\\documentclass{article}\\begin{document}Мы пишем.\\end{document}");
        let failed = built(&project);
        assert!(!failed.success);
        assert!(failed.pdf_base64.is_none());
        assert_eq!(failed.engine, Some(TexEngine::Pdflatex));
        let error = tex_error(&failed.log).unwrap();
        assert!(error.contains("Unicode character М (U+041C)"), "{error}");
        assert!(error.contains("not set up for use with LaTeX"), "{error}");
        assert!(
            failed
                .log
                .contains("PaperTok also tried xelatex: ! Unicode character М (U+041C)"),
            "{}",
            failed.log
        );
    }

    #[test]
    fn a_pdf_without_part_of_the_text_is_no_build_in_any_engine() {
        for engine in [TexEngine::Xelatex, TexEngine::Lualatex] {
            let failed = built(&project(&format!(
                "% !TEX program = {}\n\\documentclass{{article}}\\begin{{document}}Latin and 漢字.\\end{{document}}",
                engine.name()
            )));
            assert!(!failed.success);
            assert!(failed.pdf_base64.is_none());
            assert_eq!(failed.engine, Some(engine));
            // What a publication reads to answer `script_unsupported`.
            let error = tex_error(&failed.log).unwrap();
            assert!(error.contains("Unicode character 漢 (U+6F22)"), "{error}");
            assert!(error.contains("not set up for use with LaTeX"), "{error}");
            assert!(error.contains("Choose a font that has it."), "{error}");
        }
    }

    const EPS: &str = "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\nnewpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill\nshowpage\n";

    #[test]
    fn an_eps_figure_is_drawn_by_xelatex() {
        // The app's own folder has a space in its path.
        let outer = source::Staging::new(&std::env::temp_dir()).unwrap();
        let account = outer.path().join("Application Support");
        fs::create_dir(&account).unwrap();
        let project = source::Staging::new(&account).unwrap();
        fs::create_dir(project.path().join("figures")).unwrap();
        fs::write(project.path().join("figures/fig-1.eps"), EPS).unwrap();
        fs::write(
            project.path().join("main.tex"),
            concat!(
                "% !TEX program = xelatex\n\\documentclass{article}\\usepackage{graphicx}",
                "\\begin{document}\\includegraphics{figures/fig-1}\\end{document}"
            ),
        )
        .unwrap();
        assert_built(&built(&project), TexEngine::Xelatex);
    }

    #[test]
    fn xelatex_refuses_a_postscript_figure_whose_name_could_be_an_option() {
        for (name, content, refused) in [
            ("a' -dNOSAFER 'b.eps", EPS, true),
            ("two words/plot.PS", EPS, true),
            ("-dNOSAFER.eps", EPS, true),
            ("a\"b.eps", EPS, true),
            ("a\nb.eps", EPS, true),
            // xdvipdfmx goes by what the file holds.
            ("a' -dNOSAFER 'b.txt", EPS, true),
            ("a' -dNOSAFER 'b.txt", "Notes", false),
            ("figures/plot_1-b.eps", EPS, false),
        ] {
            let project = project(
                "% !TEX program = xelatex\n\\documentclass{article}\\begin{document}x\\end{document}",
            );
            let file = project.path().join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, content).unwrap();
            let build = built(&project);
            assert_eq!(build.success, !refused, "{name}: {}", build.log);
            assert_eq!(build.engine, Some(TexEngine::Xelatex));
            if refused {
                let error = tex_error(&build.log).unwrap();
                assert!(error.contains("cannot convert the PostScript"), "{error}");
            }
        }
    }

    #[test]
    fn a_figure_name_that_the_document_writes_adds_no_option_to_ghostscript() {
        for (name, builds) in [("a.eps", true), ("a.eps' '-dNOSAFER", false)] {
            let project = project(&format!(
                concat!(
                    "% !TEX program = xelatex\n\\documentclass{{article}}\\makeatletter",
                    "\\newwrite\\file\\def\\figure#1{{\\immediate\\openout\\file={{#1}}",
                    "\\immediate\\write\\file{{\\@percentchar!PS-Adobe-3.0 EPSF-3.0}}",
                    "\\immediate\\write\\file{{\\@percentchar\\@percentchar BoundingBox: 0 0 20 20}}",
                    "\\immediate\\write\\file{{0 0 20 20 rectfill showpage}}",
                    "\\immediate\\closeout\\file}}\n\\begin{{document}}\\figure{{a.eps}}\\figure{{{name}}}",
                    "x\\special{{PSfile=\"{folder}/{name}\" llx=0 lly=0 urx=20 ury=20 rwi=200}}",
                    "\\end{{document}}"
                ),
                folder = ".research/papertok-build",
                name = name
            ));
            let build = built(&project);
            assert_eq!(build.engine, Some(TexEngine::Xelatex));
            let output = project.path().join(".research/papertok-build");
            assert!(output.join(name).exists(), "{}", build.log);
            assert_eq!(build.success, builds, "{name}: {}", build.log);
        }
    }

    #[test]
    fn xelatex_refuses_a_main_file_whose_name_a_shell_would_run() {
        for name in ["x$(touch ran)y.tex", "x`touch ran`y.tex", "x\"y.tex"] {
            let project = project("");
            fs::write(
                project.path().join(name),
                "% !TEX program = xelatex\n\\documentclass{article}\\begin{document}x\\end{document}",
            )
            .unwrap();
            let build = build(project.path(), name, &|| false).unwrap();
            assert!(!build.success);
            assert!(build.log.contains("main file"), "{}", build.log);
            assert_eq!(names(&project), [".research", "main.tex", name]);
        }
    }

    #[test]
    fn text_lost_without_a_printed_warning_is_no_build_either() {
        for engine in [TexEngine::Xelatex, TexEngine::Lualatex] {
            let failed = built(&project(&format!(
                "% !TEX program = {}\n\\documentclass{{article}}\\batchmode\\begin{{document}}Latin and 漢字.\\end{{document}}",
                engine.name()
            )));
            assert!(!failed.success);
            assert!(failed.pdf_base64.is_none());
            let error = tex_error(&failed.log).unwrap();
            assert!(error.contains("Unicode character 漢 (U+6F22)"), "{error}");
        }
    }

    /// Builds a document with `engine` that stops in the pass `pass` until `replace` has run on
    /// the output folder, which stands for what the document could do there by itself.
    fn built_while(engine: TexEngine, pass: usize, replace: impl Fn(&Path)) -> Result<Build> {
        let wait = "\\immediate\\openout\\file=waiting.tex \\immediate\\closeout\\file\\wait";
        let (first, second) = if pass == 1 { (wait, "") } else { ("", wait) };
        let project = project(&format!(
            "% !TEX program = {}\n\\documentclass{{article}}\\makeatletter\\newwrite\\file\\def\\wait{{\\IfFileExists{{replaced.tex}}{{}}{{\\wait}}}}\\begin{{document}}First.\\clearpage\\immediate\\write\\@auxout{{\\gdef\\string\\second{{}}}}\\ifx\\second\\undefined {first}\\else {second}\\fi Last.\\end{{document}}",
            engine.name()
        ));
        let staging = project.path().canonicalize().unwrap();
        let output = staging.join(".research/papertok-build");
        let replaced = staging.join("replaced.tex");
        let result = build(&staging, "main.tex", &|| {
            if !replaced.exists() && output.join("waiting.tex").exists() {
                replace(&output);
                fs::write(&replaced, "").unwrap();
            }
            false
        });
        assert!(replaced.exists());
        result
    }

    #[test]
    fn links_a_document_leaves_in_its_output_are_never_followed() {
        const SECRET: &str = "%PDF-1.7\nMissing character: There is no 漢 PRIVATE";
        let private = source::Staging::new(&std::env::temp_dir()).unwrap();
        let secret = private.path().join("secret");
        fs::write(&secret, SECRET).unwrap();
        for (engine, pass, name, refused) in [
            (TexEngine::Pdflatex, 2, "main.pdf", true),
            (TexEngine::Xelatex, 2, "main.log", true),
            (TexEngine::Pdflatex, 1, "main.aux", true),
            // Where PaperTok's own record of what the engine prints once was.
            (TexEngine::Pdflatex, 1, "compiler-output.txt", false),
            (TexEngine::Pdflatex, 2, "compiler-output.txt", false),
        ] {
            let result = built_while(engine, pass, |output| {
                let _ = fs::remove_file(output.join(name));
                platform::symlink(&secret, output.join(name)).unwrap();
            });
            match result {
                Ok(build) => {
                    assert_eq!(build.success, !refused, "{name}: {}", build.log);
                    assert_eq!(build.pdf_base64.is_some(), !refused);
                    assert!(!build.log.contains("PRIVATE"));
                }
                Err(_) => assert!(refused, "{name}"),
            }
            assert_eq!(fs::read_to_string(&secret).unwrap(), SECRET, "{name}");
        }
    }

    #[test]
    fn a_file_too_large_to_read_is_told_with_its_limit() {
        let result = built_while(TexEngine::Xelatex, 2, |output| {
            let log = output.join("main.log");
            let _ = fs::remove_file(&log);
            let file = fs::File::create_new(log).unwrap();
            file.set_len(33 * 1024 * 1024).unwrap();
        });
        let error = result.err().unwrap();
        assert!(
            error.contains("main.log") && error.contains("32 MB"),
            "{error}"
        );
    }

    #[test]
    fn an_output_folder_replaced_by_a_link_stops_the_build() {
        let private = source::Staging::new(&std::env::temp_dir()).unwrap();
        let outside = private.path().join("outside");
        for pass in [1, 2] {
            for up in 0..3 {
                fs::create_dir_all(outside.join("papertok-build/home")).unwrap();
                fs::create_dir_all(outside.join("home")).unwrap();
                let kept = ["main.pdf", "papertok-build/main.pdf"].map(|name| outside.join(name));
                for file in &kept {
                    fs::write(file, "%PDF-1.7\nPRIVATE").unwrap();
                }
                let result = built_while(TexEngine::Pdflatex, pass, |output| {
                    let home = output.join("home");
                    let folder = home.ancestors().nth(up).unwrap();
                    fs::rename(folder, output.ancestors().nth(2).unwrap().join("moved")).unwrap();
                    platform::symlink(&outside, folder).unwrap();
                });
                assert_eq!(result.err().as_deref(), Some(REPLACED), "{pass} {up}");
                for file in &kept {
                    assert_eq!(fs::read_to_string(file).unwrap(), "%PDF-1.7\nPRIVATE");
                }
            }
        }
        // One that is there before the build starts.
        let project = project("\\documentclass{article}\\begin{document}x\\end{document}");
        platform::symlink(&outside, project.path().join(".research")).unwrap();
        assert!(build(project.path(), "main.tex", &|| false).is_err());
        assert!(outside.join("papertok-build/main.pdf").exists());
    }

    #[test]
    fn lualatex_builds_with_its_font_caches_in_the_build_folder() {
        let project = project(concat!(
            "% !TEX program = lualatex\n\\documentclass{article}\\usepackage{fontspec}",
            "\\setmainfont{cmunrm.otf}\\begin{document}Мы пишем.\\end{document}"
        ));
        assert_built(&built(&project), TexEngine::Lualatex);
        assert_eq!(names(&project), [".research", "main.tex"]);
        let cache = ".research/papertok-build/home/texmf-var/luatex-cache";
        assert!(project.path().join(cache).is_dir());
    }

    #[test]
    fn a_font_that_lualatex_cannot_look_up_by_name_builds_with_xelatex() {
        let project = project(concat!(
            "% !TEX program = lualatex\n\\documentclass{article}\\usepackage{fontspec}",
            "\\setmainfont{Times New Roman}\\begin{document}Мы пишем.\\end{document}"
        ));
        assert_built(&built(&project), TexEngine::Xelatex);
    }

    #[test]
    fn a_fallback_can_be_cancelled() {
        let project =
            project("\\documentclass{article}\\begin{document}Tiếng Việt.\\end{document}");
        let transcript = project
            .path()
            .canonicalize()
            .unwrap()
            .join(".research/papertok-build/main.log");
        // The transcript names the engine that is writing it.
        let falling_back =
            || fs::read(&transcript).is_ok_and(|log| log.starts_with(b"This is XeTeX"));
        let error = build(project.path(), "main.tex", &falling_back).err();
        assert_eq!(error.as_deref(), Some(CANCELLED));
    }

    #[test]
    fn unicode_engines_refuse_shell_commands_and_files_outside_the_source() {
        let private = source::Staging::new(&std::env::temp_dir()).unwrap();
        let folder = platform::canonicalize(private.path()).unwrap();
        let secret = folder.join("private.tex");
        fs::write(&secret, "PAPERTOK_PRIVATE_FIXTURE").unwrap();
        let written = folder.join("written.txt");
        for engine in ["xelatex", "lualatex"] {
            let document = |body: &str| {
                project(&format!(
                    "% !TEX program = {engine}\n\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}"
                ))
            };
            let read = built(&document(&format!("\\input{{{}}}", secret.display())));
            assert!(!read.success);
            assert_eq!(read.engine.unwrap().name(), engine);
            assert!(!read.log.contains("PAPERTOK_PRIVATE_FIXTURE"));

            let shell = document("\\immediate\\write18{touch shell-ran}\nSafe.");
            let result = built(&shell);
            assert!(result.success, "{}", result.log);
            assert_eq!(result.engine.unwrap().name(), engine);
            assert!(!shell.path().join("shell-ran").exists());
            assert_eq!(names(&shell), [".research", "main.tex"]);
        }
        // xdvipdfmx reads this file itself, with no check of its own, into a PDF whose
        // streams `z 0` leaves uncompressed.
        let embedded = built(&project(&format!(
            "% !TEX program = xelatex\n\\documentclass{{article}}\\AtBeginDocument{{\\special{{dvipdfmx:config z 0}}}}\\begin{{document}}x\\special{{pdf:fstream @file ({})}}\\special{{pdf:put @resources << /File @file >>}}\\end{{document}}",
            secret.display()
        )));
        assert_built(&embedded, TexEngine::Xelatex);
        let pdf = STANDARD.decode(embedded.pdf_base64.unwrap()).unwrap();
        assert!(!String::from_utf8_lossy(&pdf).contains("PAPERTOK_PRIVATE_FIXTURE"));
        // Lua opens and writes files, and starts programs, without TeX's commands.
        let lua = project(&format!(
            "% !TEX program = lualatex\n\\documentclass{{article}}\\begin{{document}}x\\directlua{{local f = io.open('{}') texio.write_nl('READ ' .. tostring(f and f:read('*a'))) f = io.open('{}', 'w') if f then f:write('x') f:close() end os.execute('touch shell-ran')}}\\end{{document}}",
            secret.display(),
            written.display()
        ));
        let result = built(&lua);
        assert_eq!(result.engine, Some(TexEngine::Lualatex));
        assert!(result.log.contains("READ nil"), "{}", result.log);
        assert!(!written.exists());
        assert_eq!(names(&lua), [".research", "main.tex"]);
    }
}
