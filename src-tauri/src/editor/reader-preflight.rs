//! Whether a paper's unmodified LaTeX source can become Reader text, found before the
//! reader is asked to add a version. Runs on a copy and remembers only the verdict, in memory.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

/// The verdict for one source revision. `reason` says why it cannot convert.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preflight {
    pub source_revision: String,
    pub convertible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

impl Preflight {
    fn refused(source_revision: String, reason: &'static str, detail: Option<String>) -> Self {
        Self {
            source_revision,
            convertible: false,
            detail: detail.map(|detail| detail.chars().take(2000).collect()),
            reason: Some(reason),
        }
    }
}

type Paper = (String, String);

/// The last verdict per account and paper, for the revision it was found on.
static KNOWN: Mutex<BTreeMap<Paper, Preflight>> = Mutex::new(BTreeMap::new());
/// Papers with a background preflight under way.
static RUNNING: Mutex<BTreeSet<Paper>> = Mutex::new(BTreeSet::new());

pub(super) fn invalidate() {
    if let Ok(mut known) = KNOWN.lock() {
        known.clear();
    }
}

pub(super) fn known(uid: &str, paper_key: &str, revision: &str) -> Option<Preflight> {
    KNOWN
        .lock()
        .ok()?
        .get(&(uid.into(), paper_key.into()))
        .filter(|known| known.source_revision == revision)
        .cloned()
}

/// The remembered verdict for the paper's current source, without running a conversion.
pub(super) fn current(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
) -> Result<Option<Preflight>> {
    current_project(lease, paper_key, || root_path(app, &lease.uid, paper_key))
}

/// `current` without the app. `root` resolves the project folder under the operations lock.
fn current_project(
    lease: &Session,
    paper_key: &str,
    root: impl FnOnce() -> Result<PathBuf>,
) -> Result<Option<Preflight>> {
    let state = {
        let _guard = lease.lock()?;
        source_state(&root()?)?
    };
    Ok(state.and_then(|state| known(&lease.uid, paper_key, &state.revision)))
}

/// The verdict for the paper's current source: the remembered one or, unless `cached_only`, one
/// found now. `None` only when `cached_only` and nothing is remembered for that source.
pub(super) fn verdict(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    cached_only: bool,
) -> Result<Option<Preflight>> {
    verdict_project(
        lease,
        paper_key,
        || root_path(app, &lease.uid, paper_key),
        cached_only,
    )
}

/// `verdict` without the app. `root` resolves the project folder under the operations lock.
fn verdict_project(
    lease: &Session,
    paper_key: &str,
    root: impl Fn() -> Result<PathBuf>,
    cached_only: bool,
) -> Result<Option<Preflight>> {
    if let Some(known) = current_project(lease, paper_key, &root)? {
        return Ok(Some(known));
    }
    if cached_only {
        return Ok(None);
    }
    check_project(lease, paper_key, root).map(Some)
}

pub(super) fn check(app: &AppHandle, lease: &Session, paper_key: &str) -> Result<Preflight> {
    check_project(lease, paper_key, || root_path(app, &lease.uid, paper_key))
}

/// Holds a paper's place in `RUNNING` until the background preflight ends.
struct Running(Paper);

impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut running) = RUNNING.lock() {
            running.remove(&self.0);
        }
    }
}

fn start(uid: &str, paper_key: &str) -> Option<Running> {
    let paper: Paper = (uid.into(), paper_key.into());
    let started = RUNNING.lock().ok()?.insert(paper.clone());
    started.then_some(Running(paper))
}

/// Checks the paper in the background and drops the result, which `known` then serves.
/// Does nothing while another background check of the same paper is under way.
pub(super) fn spawn(app: AppHandle, lease: Session, paper_key: String) {
    let Some(running) = start(&lease.uid, &paper_key) else {
        return;
    };
    let _ = std::thread::Builder::new()
        .name("reader-preflight".into())
        .spawn(move || {
            let _running = running;
            // A known verdict needs neither the compiler's turn nor a copy of the source.
            if !matches!(current(&app, &lease, &paper_key), Ok(Some(_))) {
                let _ = check(&app, &lease, &paper_key);
            }
        });
}

/// The PDF build of a copy of `staged`, which stays as captured for the conversion.
/// A build that hits its limit is an error, not a verdict on the paper.
fn build(staged: &source::Staging, document: &str) -> Result<Build> {
    let compiler = source::Staging::new(staged.path().parent().ok_or("Missing account folder")?)?;
    source::copy_folder(staged.path(), compiler.path())?;
    compile::build(compiler.path(), document, &|| false)
}

/// `check` without the app. `root` resolves the project folder under the operations lock.
fn check_project(
    lease: &Session,
    paper_key: &str,
    root: impl FnOnce() -> Result<PathBuf>,
) -> Result<Preflight> {
    lease.check()?;
    let _compile = COMPILES.lock().map_err(|_| {
        "A prior build stopped unexpectedly. Restart PaperTok before compiling again."
    })?;
    let (document, staged, revision) = {
        let _guard = lease.lock()?;
        let root = root()?;
        let state = source_state(&root)?.ok_or("This paper has no LaTeX source to check.")?;
        let staged = source::Staging::new(root.parent().ok_or("Missing account folder")?)?;
        source::copy_folder(&root, staged.path())?;
        let revision = reader::source_revision(staged.path(), &state.root_file)?;
        (state.root_file, staged, revision)
    };
    if let Some(known) = known(&lease.uid, paper_key, &revision) {
        return Ok(known);
    }
    let preflight = match reader_annotations::check_source(staged.path(), &document) {
        Err(reader_annotations::Refusal::Source(detail)) => {
            Preflight::refused(revision, "source_unsupported", Some(detail))
        }
        Err(reader_annotations::Refusal::Other(message)) => return Err(message),
        Ok(()) => {
            let pdf = build(&staged, &document)?;
            if !pdf.success {
                Preflight::refused(
                    revision,
                    "paper_does_not_build",
                    compile::tex_error(&pdf.log),
                )
            } else {
                match reader_document::convert_detailed(staged.path(), &document, &|| false) {
                    Ok(_) => Preflight {
                        source_revision: revision,
                        convertible: true,
                        detail: None,
                        reason: None,
                    },
                    Err(failure) if failure.template => {
                        Preflight::refused(revision, "template_unsupported", failure.detail)
                    }
                    Err(failure) => return Err(failure.message),
                }
            }
        }
    };
    // A sign-out clears the verdicts under the same account lock, so none outlives it.
    lease.commit(|| {
        KNOWN
            .lock()
            .map_err(|_| "The Reader preflight state is unavailable.")?
            .insert((lease.uid.clone(), paper_key.into()), preflight.clone());
        Ok(())
    })?;
    Ok(preflight)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(body: &str) -> source::Staging {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(
            project.path().join("main.tex"),
            format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n"),
        )
        .unwrap();
        project::open(project.path()).unwrap();
        project
    }

    fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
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

    fn account() -> (MutexGuard<'static, ()>, Session) {
        let guard = session_tests::ACCOUNTS.lock().unwrap();
        set_account(Some("reader-preflight-test".into())).unwrap();
        (guard, session("reader-preflight-test").unwrap())
    }

    fn revision(root: &Path) -> String {
        source_state(root).unwrap().unwrap().revision
    }

    #[test]
    fn preflight_is_known_for_the_checked_revision_only() {
        let (_account, lease) = account();
        let project = fixture("A convertible paragraph.");
        let root = project.path();
        let before = tree(root);
        let checked = check_project(&lease, "paper-known", || Ok(root.to_path_buf())).unwrap();
        assert!(checked.convertible);
        assert_eq!(checked.reason, None);
        assert_eq!(checked.source_revision, revision(root));
        assert_eq!(
            tree(root),
            before,
            "a preflight writes nothing in the project"
        );
        assert!(known(&lease.uid, "paper-known", &revision(root))
            .is_some_and(|known| known.convertible));
        let source = fs::read_to_string(root.join("main.tex")).unwrap();
        fs::write(
            root.join("main.tex"),
            source.replace("A convertible", "B convertible"),
        )
        .unwrap();
        assert!(known(&lease.uid, "paper-known", &revision(root)).is_none());
        set_account(None).unwrap();
    }

    #[test]
    fn a_lookup_of_the_remembered_verdict_only_never_checks_the_paper() {
        let (_account, lease) = account();
        let project = fixture("A convertible paragraph.");
        let root = project.path();
        let before = tree(root);
        let lookup = |cached_only| {
            verdict_project(
                &lease,
                "paper-cached",
                || Ok(root.to_path_buf()),
                cached_only,
            )
        };
        assert!(lookup(true).unwrap().is_none());
        assert!(
            known(&lease.uid, "paper-cached", &revision(root)).is_none(),
            "nothing was checked"
        );
        let checked = lookup(false).unwrap().unwrap();
        assert!(checked.convertible);
        let remembered = lookup(true).unwrap().unwrap();
        assert_eq!(remembered.source_revision, checked.source_revision);
        assert!(remembered.convertible);
        assert_eq!(tree(root), before);
        set_account(None).unwrap();
    }

    #[test]
    fn a_template_that_cannot_convert_is_not_convertible() {
        let (_account, lease) = account();
        // Only TeX4ht defines \HCode, so this compiles to PDF and stops the conversion.
        let project =
            fixture("\\ifdefined\\HCode\\errmessage{refuses conversion}\\fi A paragraph.");
        let root = project.path();
        let before = tree(root);
        let checked = check_project(&lease, "paper-template", || Ok(root.to_path_buf())).unwrap();
        assert!(!checked.convertible);
        assert_eq!(checked.reason, Some("template_unsupported"));
        assert!(
            checked
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("refuses conversion")),
            "{:?}",
            checked.detail
        );
        assert_eq!(
            tree(root),
            before,
            "a preflight writes nothing in the project"
        );
        assert!(known(&lease.uid, "paper-template", &revision(root))
            .is_some_and(|known| !known.convertible));
        set_account(None).unwrap();
    }

    #[test]
    fn a_paper_that_does_not_build_is_not_convertible() {
        let (_account, lease) = account();
        let project = fixture("\\undefinedcommandxyz A paragraph.");
        let root = project.path();
        let before = tree(root);
        let checked = check_project(&lease, "paper-no-build", || Ok(root.to_path_buf())).unwrap();
        assert!(!checked.convertible);
        assert_eq!(checked.reason, Some("paper_does_not_build"));
        assert!(
            checked
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("undefinedcommandxyz")),
            "{:?}",
            checked.detail
        );
        assert_eq!(
            tree(root),
            before,
            "a preflight writes nothing in the project"
        );
        assert!(known(&lease.uid, "paper-no-build", &revision(root))
            .is_some_and(|known| known.reason == Some("paper_does_not_build")));
        set_account(None).unwrap();
    }

    #[test]
    fn a_source_the_analysis_refuses_is_not_convertible() {
        let (_account, lease) = account();
        let project = fixture("\\catcode`\\@=11 A paragraph.");
        let root = project.path();
        let checked = check_project(&lease, "paper-analysis", || Ok(root.to_path_buf())).unwrap();
        assert!(!checked.convertible);
        assert_eq!(checked.reason, Some("source_unsupported"));
        assert!(
            checked
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("catcode")),
            "{:?}",
            checked.detail
        );
        set_account(None).unwrap();
    }

    #[test]
    fn closed_makeatletter_blocks_and_an_inline_bibliography_are_convertible() {
        let (_account, lease) = account();
        let project = fixture(concat!(
            "\\makeatletter\\def\\papertok@name{}\\makeatother A paragraph.\n\n",
            "\\begin{thebibliography}{9}\n",
            "\\makeatletter\n",
            "\\providecommand \\@cleanlink [0]{\\catcode `\\%12\\relax}\n",
            "\\let\\inner@list\\@empty\n",
            "\\bibitem{key} A.~Author, Title in the references (2020).\n",
            "\\end{thebibliography}\n\n",
            "A paragraph after the references.",
        ));
        let root = project.path();
        let checked = check_project(&lease, "paper-blocks", || Ok(root.to_path_buf())).unwrap();
        assert_eq!(checked.reason, None, "{:?}", checked.detail);
        assert!(checked.convertible);
        set_account(None).unwrap();
    }

    #[test]
    fn a_missing_bibliography_is_not_a_template_failure() {
        let (_account, lease) = account();
        let project = fixture(
            "Evidence \\cite{reference}.\n\\bibliographystyle{plain}\n\\bibliography{references}",
        );
        let root = project.path();
        let error = check_project(&lease, "paper-bibliography", || Ok(root.to_path_buf()))
            .err()
            .unwrap();
        assert!(error.contains("bibliography"), "{error}");
        assert!(known(&lease.uid, "paper-bibliography", &revision(root)).is_none());
        set_account(None).unwrap();
    }

    #[test]
    fn a_verdict_without_detail_leaves_the_field_out() {
        let convertible = Preflight {
            source_revision: "r1".into(),
            convertible: true,
            detail: None,
            reason: None,
        };
        assert_eq!(
            serde_json::to_value(&convertible).unwrap(),
            serde_json::json!({"sourceRevision": "r1", "convertible": true})
        );
        let refused =
            Preflight::refused("r1".into(), "template_unsupported", Some("! Error.".into()));
        assert_eq!(
            serde_json::to_value(&refused).unwrap(),
            serde_json::json!({"sourceRevision": "r1", "convertible": false, "detail": "! Error.", "reason": "template_unsupported"})
        );
    }

    #[test]
    fn a_paper_runs_one_background_preflight_at_a_time() {
        let first = start("one-at-a-time", "paper");
        assert!(first.is_some());
        assert!(start("one-at-a-time", "paper").is_none());
        assert!(start("one-at-a-time", "another paper").is_some());
        drop(first);
        assert!(start("one-at-a-time", "paper").is_some());
    }
}
