use super::*;
use std::{process::Stdio, time::Instant};

pub(super) const LIMIT: &str =
    "The TeX build exceeded its time or output limit. Review the source before trying again.";
/// The error of a build, figure conversion or TeX run that `stop` ended.
pub(super) const CANCELLED: &str = "The TeX build was cancelled.";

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
    let auxiliary_name = format!("{job}.aux");
    match fs::symlink_metadata(work.join(&auxiliary_name)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
        Ok(_) => {}
    }
    let auxiliary = files::read_bytes(&files::safe_file(work, &auxiliary_name)?, 2 * 1024 * 1024)?;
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

const INSTALL: &str = if cfg!(target_os = "macos") {
    "Install MacTeX or BasicTeX to build PDFs on this Mac, then try again."
} else {
    "Install TeX Live to build PDFs on this computer, then try again."
};

/// `stop` is consulted while each tool runs; when it returns true the tool is killed and
/// the build fails with `CANCELLED`.
pub(super) fn build(root: &Path, document: &str, stop: &dyn Fn() -> bool) -> Result<Build> {
    if Path::new(document).extension().and_then(|v| v.to_str()) != Some("tex") {
        return Err("Choose a .tex root document before building.".into());
    }
    files::safe_file(root, document)?;
    let compiler = tex_tools::locate("pdflatex");
    if !compiler.is_file() {
        return Err(INSTALL.into());
    }
    let output = root.join(".research/papertok-build");
    files::private_dir(&output)?;
    let home = output.join("home");
    files::private_dir(&home)?;
    let logfile = output.join("compiler-output.txt");
    let stem = Path::new(document)
        .file_stem()
        .and_then(|v| v.to_str())
        .ok_or("The root filename is invalid.")?;
    let pdf = output.join(format!("{stem}.pdf"));
    if pdf.exists() {
        fs::remove_file(&pdf).map_err(|e| e.to_string())?;
    }
    let bibliography_name = format!("{stem}.bbl");
    let bibliography_output = output.join(&bibliography_name);
    if root.join(&bibliography_name).exists() {
        fs::copy(
            files::safe_file(root, &bibliography_name)?,
            &bibliography_output,
        )
        .map_err(|e| e.to_string())?;
    } else if bibliography_output.exists() {
        fs::remove_file(&bibliography_output).map_err(|e| e.to_string())?;
    }
    let mut success = false;
    let mut pass = 0;
    let mut passes = 2;
    // The agent writes this source, so pdflatex is confined as the conversion is.
    let staging = platform::canonicalize(root).map_err(|e| e.to_string())?;
    // The figures share the first pass's time limit and the bibliography's deadline.
    let started = Instant::now();
    convert_eps(&staging, &output, started, stop)?;
    while pass < passes {
        let log = fs::File::create(&logfile).map_err(|e| e.to_string())?;
        let mut command = tex_tools::command(&staging, &compiler);
        tex_tools::temporary_files(&mut command, &output);
        let mut child = command
            .current_dir(root)
            .env("HOME", &home)
            .env("openin_any", "p")
            .env("openout_any", "p")
            .env("TEXMFOUTPUT", tex_tools::tex_path(&output)?)
            .env("TEXMFVAR", home.join("texmf-var"))
            .args([
                "-no-shell-escape",
                "-no-parse-first-line",
                "-halt-on-error",
                "-interaction=nonstopmode",
                "-file-line-error",
            ])
            .arg(format!(
                "-output-directory={}",
                tex_tools::tex_path(&output)?
            ))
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
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(LIMIT.into());
                    }
                    if stop() {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(CANCELLED.into());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        if !success {
            break;
        }
        if pass == 0
            && bibliography(
                &platform::canonicalize(root).map_err(|e| e.to_string())?,
                &platform::canonicalize(&output).map_err(|e| e.to_string())?,
                &platform::canonicalize(root).map_err(|e| e.to_string())?,
                stem,
                started,
                stop,
            )?
        {
            passes = 3;
        }
        pass += 1;
    }
    let log = String::from_utf8_lossy(&files::read_bytes(&logfile, 2 * 1024 * 1024)?).into_owned();
    let pdf_base64 = if success && pdf.is_file() {
        Some(STANDARD.encode(files::read_bytes(&pdf, PROJECT_LIMIT)?))
    } else {
        None
    };
    Ok(Build {
        success: success && pdf_base64.is_some(),
        pdf_base64,
        log,
        build_id: None,
        built_at: None,
        source_revision: None,
        reader_error: None,
    })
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
}
