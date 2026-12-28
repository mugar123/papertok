//! Publishes a staged version: its Reader text comes from its LaTeX without TeX, and a PDF is
//! compiled only when the template has no text. The checkpoint, the receipt and the exchange
//! are the ones every publication uses.
use super::*;
use reader_staging::{Base, Staged};

const UNAVAILABLE: &str =
    "This version is no longer available to add. Ask your agent to prepare it again.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedRequest {
    request_id: String,
    staging_id: String,
}

/// What the Reader keeps of a version: its text or, when it has none, its PDF and why.
struct Output {
    text: std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>,
    build: Option<Build>,
}

/// A version ready to convert, copied while its base was current.
enum Work {
    Project(
        Prepared,
        std::result::Result<usize, reader_annotations::Refusal>,
    ),
    Version {
        source: source::Staging,
        revision: String,
    },
}

pub(in crate::editor) fn publish_staged(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    request: StagedRequest,
) -> Publication<ReaderPublication> {
    let request_id = request.request_id.as_str();
    let watch = Watch::new(request_id);
    let (published, source_changed) = publish_at(
        lease,
        || account(app, &lease.uid),
        paper_key,
        &request,
        &|| watch.cancelled(),
        &|stage| {
            let _ = app.emit(
                "editor-reader-publication-progress",
                serde_json::json!({"uid":lease.uid,"paperKey":paper_key,"requestId":request_id,"stage":stage}),
            );
        },
    )?;
    Ok(announce(app, lease, paper_key, published, source_changed))
}

/// `publish_staged` without the app's events, and whether it wrote the paper's own project.
/// `account` runs under the operations lock.
fn publish_at(
    lease: &Session,
    account: impl FnOnce() -> Result<PathBuf>,
    paper_key: &str,
    request: &StagedRequest,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&'static str),
) -> Publication<(Published, bool)> {
    let stop = || stop() || lease.check().is_err();
    let published = publish_leased(lease, account, paper_key, request, &stop, progress);
    if published
        .as_ref()
        .is_err_and(|error| error.code == "cancelled")
    {
        // The reader did not cancel a publication that their account left.
        lease.check()?;
    }
    published
}

/// `publish_at` for a `stop` that also says when `lease` has ended.
fn publish_leased(
    lease: &Session,
    account: impl FnOnce() -> Result<PathBuf>,
    paper_key: &str,
    request: &StagedRequest,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&'static str),
) -> Publication<(Published, bool)> {
    let request_id = request.request_id.as_str();
    valid_request(request_id)?;
    let plan =
        serde_json::to_vec(&("staged", &request.staging_id)).map_err(|error| error.to_string())?;
    let plan_hash = digest(&plan);
    lease.check()?;
    let _compile = compiler(stop)?.ok_or_else(PublicationError::cancelled)?;
    let (account, root, staged, work) = {
        let _guard = lease.lock()?;
        let account = account()?;
        let root = paper_root(&account, paper_key)?;
        if let Some(replayed) = replay(&root, lease, request_id, &plan_hash)? {
            return Ok((replayed, false));
        }
        let staged = reader_staging::find_at(&account, paper_key, &request.staging_id)?;
        let staged = match staged {
            Some(staged) if staged.is_offered()? => staged,
            _ => return Err(String::from(UNAVAILABLE).into()),
        };
        let work = prepare_staged(&account, &root, &staged)?;
        (account, root, staged, work)
    };
    match work {
        Work::Project(prepared, analysis) => {
            let document = &prepared.before.root_file;
            let unplaced_annotations = match analysis {
                Ok(unplaced) => unplaced,
                Err(refusal) => {
                    return Err(refused(lease, &root, &prepared, refusal, stop)?);
                }
            };
            let source = prepared.source.path();
            let output = match convert(
                &account,
                Some(&root),
                source,
                document,
                &prepared.revision,
                stop,
                progress,
            )? {
                Ok(output) => output,
                Err(failed) => {
                    let paper = blame(lease, &root, &prepared, Step::Build, stop)?;
                    return Err(unbuilt(paper, &failed));
                }
            };
            lease.check()?;
            if stop() {
                return Err(PublicationError::cancelled());
            }
            progress("saving");
            let _guard = lease.lock()?;
            let metadata = finish(
                &root,
                lease,
                &prepared,
                request_id,
                &plan_hash,
                output.build.as_ref(),
                reader::Text::Converted(output.text),
            )?;
            Ok((published(&staged, metadata, unplaced_annotations), true))
        }
        Work::Version { source, revision } => {
            let main = reader_source::MAIN;
            let output = match convert(
                &account,
                None,
                source.path(),
                main,
                &revision,
                stop,
                progress,
            )? {
                Ok(output) => output,
                Err(failed) => {
                    let base = {
                        let _guard = lease.lock()?;
                        staged.base_copy()
                    };
                    // As in `blame`, a base that cannot be checked leaves the change to blame.
                    let paper = base
                        .ok()
                        .flatten()
                        .and_then(|base| step_fails(None, &base, main, Step::Build, stop));
                    if stop() {
                        return Err(PublicationError::cancelled());
                    }
                    return Err(unbuilt(paper, &failed));
                }
            };
            lease.check()?;
            if stop() {
                return Err(PublicationError::cancelled());
            }
            progress("saving");
            let _guard = lease.lock()?;
            let metadata = finish_version(
                &account,
                &root,
                lease,
                staged.base(),
                (source.path(), &revision),
                (request_id, plan_hash),
                output,
            )?;
            Ok((published(&staged, metadata, 0), false))
        }
    }
}

/// Why the PDF that `failed` did not build. `paper` is what TeX said of the paper without the
/// change, when it does not build either.
fn unbuilt(paper: Option<Option<String>>, failed: &Build) -> PublicationError {
    match paper {
        Some(paper) => PublicationError::paper_does_not_build(paper),
        None => PublicationError::build_failed(&failed.log),
    }
}

fn published(staged: &Staged, metadata: ReaderBuild, unplaced_annotations: usize) -> Published {
    // The version is in the Reader already. Unmarked, it is not continued either: it was
    // offered, and its base has changed.
    let _ = staged.mark_published(&metadata.build_id);
    Published {
        metadata,
        replayed: false,
        unplaced_annotations,
    }
}

/// The answer to a request that was published before, whichever source it published.
fn replay(
    root: &Path,
    lease: &Session,
    request_id: &str,
    plan_hash: &str,
) -> Publication<Option<Published>> {
    if !root.exists() || receipt(root, request_id, plan_hash)?.is_none() {
        return Ok(None);
    }
    if reader::latest(root)?.is_some_and(|latest| latest.source == "reader") {
        return retry_version(root, lease, request_id, plan_hash);
    }
    lease.commit(|| Ok(retry(root, request_id, plan_hash)))?
}

/// Refuses a base that moved.
fn check_base(root: &Path, base: &Base) -> Publication<()> {
    if matches!(base, Base::Project { .. }) {
        unlinked(root)?;
    }
    // An edit of My version's source that is not built yet is never dropped.
    reader_source::ensure_clean(root)
        .map_err(|message| PublicationError::new("conflict", message, None))?;
    if !base.is_current(root)? {
        return Err(PublicationError::conflict());
    }
    Ok(())
}

fn prepare_staged(account: &Path, root: &Path, staged: &Staged) -> Publication<Work> {
    check_base(root, staged.base())?;
    let changes = staged.changes()?;
    if changes.is_empty() {
        return Err(String::from("This version does not change the paper.").into());
    }
    staged.check_root()?;
    let source = source::Staging::new(account)?;
    source::copy_folder(&staged.tree(), source.path())?;
    if reader_staging::lacks_formula(source.path())? {
        return Err(String::from(reader_staging::NO_FORMULA).into());
    }
    let document = staged.base().root_file();
    files::safe_file(source.path(), document)?;
    let revision = reader::source_revision(source.path(), document)?;
    if !matches!(staged.base(), Base::Project { .. }) {
        return Ok(Work::Version { source, revision });
    }
    let prepared = Prepared {
        source,
        before: source_state(root)?.ok_or_else(PublicationError::conflict)?,
        revision,
        annotations_revision: reader_annotations::snapshot_revision(root)?,
        copied: changes.into_iter().map(|file| file.path).collect(),
    };
    let analysis = reader_annotations::check_current(root, prepared.source.path(), document);
    Ok(Work::Project(prepared, analysis))
}

/// The Reader text of `source` or, when its template has none, its PDF. The inner error is a
/// build that failed. The caller holds COMPILES until the text's figures are saved.
fn convert(
    account: &Path,
    project_root: Option<&Path>,
    source: &Path,
    document: &str,
    revision: &str,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&'static str),
) -> Publication<std::result::Result<Output, Build>> {
    if stop() {
        return Err(PublicationError::cancelled());
    }
    progress("converting");
    let failure = match reader_conversions::convert(account, source, document, revision, stop) {
        Ok(text) => {
            return Ok(Ok(Output {
                text: Ok(text),
                build: None,
            }))
        }
        Err(failure) if failure.template => failure,
        Err(failure) => return Err(PublicationError::conversion(failure)),
    };
    if stop() {
        return Err(PublicationError::cancelled());
    }
    progress("compiling");
    let compiler = source::Staging::new(account)?;
    source::copy_folder(source, compiler.path())?;
    let build = match project_root {
        Some(root) => build_for_reader(root, &compiler, None, document, stop)
            .map(|(build, _)| build)
            .map_err(PublicationError::compiler)?,
        None => {
            compile::build(compiler.path(), document, stop).map_err(PublicationError::compiler)?
        }
    };
    Ok(if build.success {
        Ok(Output {
            text: Err(failure),
            build: Some(build),
        })
    } else {
        Err(build)
    })
}

/// `finish` for a version with its own source: `source` becomes the project of a new build,
/// and the paper's project stays as it is.
fn finish_version(
    account: &Path,
    root: &Path,
    lease: &Session,
    base: &Base,
    (source, revision): (&Path, &str),
    (request_id, plan_hash): (&str, String),
    output: Output,
) -> Publication<ReaderBuild> {
    lease.commit(|| {
        files::private_dir(root)?;
        files::private_dir(&root.join(".research"))
    })?;
    check_base(root, base)?;
    let before = reader_change::guard(root)?;
    let candidate = source::Staging::new(account)?;
    copy_project(root, candidate.path())?;
    let previous = reader::saved_selection(candidate.path())?;
    let saved = reader::persist_version(
        candidate.path(),
        revision,
        source,
        output.build.as_ref(),
        output.text,
    )?;
    let metadata = record_version(
        candidate.path(),
        request_id,
        plan_hash,
        previous,
        base.source_revision(),
        saved,
    )?;
    exchange_unchanged(root, lease, candidate.path(), &before)?;
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reader_staging::tests::{
        chat, creating, of_reader, of_version, replacing, too_long_to_convert, tree, Paper,
        GENERATED, KEY, MAIN_TEX, NO_TEXT_TEX,
    };
    use reader_staging::Request;
    use std::collections::BTreeMap;

    /// Publishes the version `staging_id` and answers with the stages it went through.
    fn publish(
        paper: &Paper,
        request_id: &str,
        staging_id: &str,
    ) -> Publication<(Published, Vec<&'static str>)> {
        let stages = std::cell::RefCell::new(Vec::new());
        let progress = |stage| stages.borrow_mut().push(stage);
        let published = publish_watched(paper, request_id, staging_id, &|| false, &progress)?;
        Ok((published, stages.into_inner()))
    }

    /// `publish` with `stop` as the reader's cancel and `progress` told of each stage.
    fn publish_watched(
        paper: &Paper,
        request_id: &str,
        staging_id: &str,
        stop: &dyn Fn() -> bool,
        progress: &dyn Fn(&'static str),
    ) -> Publication<Published> {
        let request = StagedRequest {
            request_id: request_id.into(),
            staging_id: staging_id.into(),
        };
        let account = || Ok(paper.account.path().to_path_buf());
        let (published, _) = publish_at(&paper.lease, account, KEY, &request, stop, progress)?;
        Ok(published)
    }

    /// A version whose main file is `tex`, offered.
    fn offered(paper: &Paper, request: Request, tex: &str) -> Staged {
        let staged = paper.stage(request);
        paper.edit(&staged, tex);
        staged.mark_offered(&paper.lease, "Version").unwrap();
        staged
    }

    /// The paper's own project with its main file changed to `tex`, offered.
    fn offered_main(paper: &Paper, tex: &str) -> Staged {
        let restarted = Request {
            restart: true,
            ..chat("a")
        };
        offered(paper, restarted, tex)
    }

    /// A version of the paper's project with its paragraph replaced and a file added, offered.
    fn offered_change(paper: &Paper) -> Staged {
        let staged = paper.stage(chat("a"));
        let main = staged.read(&paper.lease, "main.tex").unwrap();
        let content = main.content.replace(
            "Original paragraph.",
            "Changed paragraph. \\input{parts/new}",
        );
        staged
            .write(
                &paper.lease,
                &[
                    replacing("main.tex", &content, &main.revision),
                    creating("parts/new.tex", "New file."),
                ],
            )
            .unwrap();
        staged.mark_offered(&paper.lease, "Change").unwrap();
        staged
    }

    /// The Reader text of the build `id`, or of the selected one.
    fn shown(paper: &Paper, id: Option<&str>) -> String {
        let document = reader::document(&paper.root, id).unwrap().unwrap();
        serde_json::to_string(&document).unwrap()
    }

    fn selected(paper: &Paper) -> Option<String> {
        Some(reader::selected(&paper.root).unwrap()?.build_id)
    }

    /// The paper's files without what PaperTok keeps about them.
    fn source(paper: &Paper) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut files = tree(&paper.root);
        files.retain(|path, _| !path.starts_with(".research"));
        files
    }

    /// Whether the paper's source is what was staged.
    fn holds(paper: &Paper, staged: &Staged) -> bool {
        reader::source_hashes(&paper.root).unwrap()
            == reader::source_hashes(&staged.tree()).unwrap()
    }

    fn change(build: &ReaderBuild) -> String {
        let publication = build.publication.as_ref().unwrap();
        assert!(publication.can_undo);
        publication.change_id.clone()
    }

    #[test]
    fn a_version_of_the_project_is_published_as_text_and_undone_byte_for_byte() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = source(&paper);
        let (was_selected, was_shown) = (selected(&paper), shown(&paper, None));
        let staged = offered_change(&paper);
        let (published, stages) = publish(&paper, "add-1", staged.id()).unwrap();
        assert_eq!(stages, ["converting", "saving"]);
        assert!(!published.replayed);
        let build = published.metadata;
        assert!(build.text_available && !build.has_pdf && !build.pdf_only && !build.stale);
        assert_eq!(build.source, "import");
        assert_eq!(selected(&paper), Some(build.build_id.clone()));
        let text = shown(&paper, None);
        assert!(text.contains("Changed paragraph.") && text.contains("New file."));
        assert!(holds(&paper, &staged));

        // The same request again answers from its receipt, and changes nothing.
        let after = tree(&paper.root);
        let (again, stages) = publish(&paper, "add-1", staged.id()).unwrap();
        assert!(again.replayed && stages.is_empty());
        assert_eq!(again.metadata.build_id, build.build_id);
        assert_eq!(tree(&paper.root), after);

        // Its PDF can come later, and Undo still applies.
        let attached = reader::attach_pdf(&paper.root, &build.build_id, b"%PDF-1.7\nLater");
        assert!(attached.unwrap().is_some_and(|build| build.has_pdf));
        assert_eq!(shown(&paper, None).matches("New file.").count(), 1);

        let expected = &build.current_source_revision;
        let undone =
            undo_project(&paper.root, &paper.lease, KEY, &change(&build), expected).unwrap();
        assert_eq!(undone.selected.map(|build| build.build_id), was_selected);
        assert_eq!(source(&paper), before);
        assert_eq!(shown(&paper, None), was_shown);

        // The offer can be added again once undone, as a new request.
        let (again, _) = publish(&paper, "add-2", staged.id()).unwrap();
        assert!(!again.replayed);
        assert!(holds(&paper, &staged));
        assert_eq!(selected(&paper), Some(again.metadata.build_id));
    }

    #[test]
    fn a_template_without_reader_text_is_published_as_its_pdf() {
        let paper = Paper::with_project(NO_TEXT_TEX);
        let (before, was_selected) = (source(&paper), selected(&paper));
        let staged = offered_change(&paper);
        let (published, stages) = publish(&paper, "add-pdf", staged.id()).unwrap();
        assert_eq!(stages, ["converting", "compiling", "saving"]);
        let build = published.metadata;
        assert!(build.pdf_only && build.has_pdf && !build.text_available);
        // The reader is told what the offer told the agent.
        let why = staged.converts(&paper.lease, &|| false).unwrap();
        assert!(why.is_some());
        assert_eq!(build.reader_error, why);
        assert_eq!(selected(&paper), Some(build.build_id.clone()));
        assert!(reader::document(&paper.root, None).unwrap().is_none());

        // Its receipt answers a repeat, and Undo brings back the text and the source.
        let after = tree(&paper.root);
        let (again, stages) = publish(&paper, "add-pdf", staged.id()).unwrap();
        assert!(again.replayed && stages.is_empty());
        assert_eq!(again.metadata.build_id, build.build_id);
        assert_eq!(tree(&paper.root), after);
        let expected = &build.current_source_revision;
        undo_project(&paper.root, &paper.lease, KEY, &change(&build), expected).unwrap();
        assert_eq!(selected(&paper), was_selected);
        assert_eq!(source(&paper), before);
        drop(paper);

        // A version with its own source can end without text too, and still be undone.
        let paper = Paper::new();
        let staged = paper.stage(of_reader(GENERATED, serde_json::json!([]), None));
        paper.edit(&staged, NO_TEXT_TEX);
        staged.mark_offered(&paper.lease, "No text").unwrap();
        let (published, stages) = publish(&paper, "add-pdf", staged.id()).unwrap();
        assert_eq!(stages, ["converting", "compiling", "saving"]);
        let build = published.metadata;
        assert!(build.pdf_only && build.has_pdf && build.source == "reader");
        assert!(reader::pdf(&paper.root, None).unwrap().is_some());
        let expected = &build.current_source_revision;
        undo_native(&paper.root, &paper.lease, &change(&build), expected).unwrap();
        assert_eq!(selected(&paper), None);
    }

    #[test]
    fn what_an_offer_accepts_is_what_can_be_published() {
        let paper = Paper::with_project(MAIN_TEX);
        for (tex, accepted) in [
            (MAIN_TEX.replace("Original", "Changed"), true),
            (NO_TEXT_TEX.to_owned(), true),
            (too_long_to_convert(), false),
        ] {
            let staged = paper.stage(Request {
                restart: true,
                ..chat("a")
            });
            paper.edit(&staged, &tex);
            assert_eq!(
                staged.converts(&paper.lease, &|| false).is_ok(),
                accepted,
                "{tex}"
            );
            staged.mark_offered(&paper.lease, "Version").unwrap();
            let published = publish(&paper, &digest(tex.as_bytes()), staged.id());
            assert_eq!(published.is_ok(), accepted, "{tex}");
        }
    }

    const CHANGE_FAILED: &str =
        "The paper did not compile with this change. My version is unchanged.";

    #[test]
    fn a_version_whose_pdf_does_not_build_says_whose_fault_it_is() {
        let broken = "\\undefinedcommandxyz";
        for (paper_tex, code, message) in [
            (NO_TEXT_TEX.to_owned(), "build_failed", CHANGE_FAILED),
            (
                NO_TEXT_TEX.replace("Original", &format!("{broken} Original")),
                "paper_does_not_build",
                concat!(
                    "This paper's LaTeX source does not compile on ",
                    this_computer!(),
                    ". My version is unchanged."
                ),
            ),
        ] {
            let paper = Paper::with_project(&paper_tex);
            let before = tree(&paper.root);
            let staged = paper.stage(chat("a"));
            paper.edit(
                &staged,
                &paper_tex.replace("paragraph", &format!("{broken} change")),
            );
            staged.mark_offered(&paper.lease, "Broken").unwrap();
            let error = publish(&paper, "add-broken", staged.id()).err().unwrap();
            assert_eq!(error.code, code, "{error:?}");
            assert_eq!(error.message, message);
            let detail = error.detail.as_deref();
            assert!(
                detail.is_some_and(|detail| detail.contains("undefinedcommandxyz")),
                "{detail:?}"
            );
            assert_eq!(tree(&paper.root), before);
            drop(paper);

            // The same with a source of its own: My version's, and the Reader's text.
            for saved in [true, false] {
                let paper = Paper::new();
                let staged = if saved {
                    fs::create_dir_all(&paper.root).unwrap();
                    let id = paper.add_version(&paper_tex);
                    paper.stage(of_version(&id))
                } else {
                    paper.stage(of_reader(&paper_tex, serde_json::json!([]), None))
                };
                paper.edit(
                    &staged,
                    &paper_tex.replace("paragraph", &format!("{broken} change")),
                );
                let added = creating("parts/new.tex", "New file.");
                staged.write(&paper.lease, &[added]).unwrap();
                staged.mark_offered(&paper.lease, "Broken").unwrap();
                let before = tree(paper.account.path());
                let error = publish(&paper, "add-broken", staged.id()).err().unwrap();
                assert_eq!(error.code, code, "{saved}: {error:?}");
                assert_eq!(tree(paper.account.path()), before);
            }
        }
    }

    #[test]
    fn a_publication_ends_with_the_session_that_asked_for_it() {
        for (tex, at) in [
            (MAIN_TEX, "converting"),
            (NO_TEXT_TEX, "converting"),
            (NO_TEXT_TEX, "compiling"),
        ] {
            let paper = Paper::with_project(tex);
            let staged = offered_change(&paper);
            let before = tree(paper.account.path());
            let stages = std::cell::RefCell::new(Vec::new());
            let request = StagedRequest {
                request_id: "signed-out".into(),
                staging_id: staged.id().into(),
            };
            let error = publish_at(
                &paper.lease,
                || Ok(paper.account.path().to_path_buf()),
                KEY,
                &request,
                &|| false,
                &|stage| {
                    stages.borrow_mut().push(stage);
                    if stage == at {
                        set_account(None).unwrap();
                    }
                },
            );
            let error = error.err().unwrap();
            assert_ne!(error.code, "cancelled");
            assert!(error.message.contains("account changed"), "{error:?}");
            assert_eq!(stages.borrow().last(), Some(&at));
            assert_eq!(tree(paper.account.path()), before);
        }
    }

    #[test]
    fn a_version_of_my_version_gets_its_own_source_and_leaves_the_project_alone() {
        let paper = Paper::with_project(MAIN_TEX);
        let first = paper.add_version(GENERATED);
        let before = source(&paper);
        let was_shown = shown(&paper, None);
        let staged = paper.stage(of_version(&first));
        paper.edit(&staged, &GENERATED.replace("Reader", "Changed"));
        staged.mark_offered(&paper.lease, "Change").unwrap();
        // The reader can go back to Original before they add it.
        reader::original(&paper.root).unwrap();
        let (published, stages) = publish(&paper, "add-version", staged.id()).unwrap();
        assert_eq!(stages, ["converting", "saving"]);
        let build = published.metadata;
        assert_eq!(build.source, "reader");
        assert!(build.text_available && !build.has_pdf);
        assert!(shown(&paper, None).contains("Changed paragraph."));
        assert_eq!(source(&paper), before);
        let own = reader_source::folder(&paper.root, &build.build_id).unwrap();
        assert!(reader_source::clean(&own).unwrap());
        assert_eq!(
            fs::read(own.join(reader_source::MAIN)).unwrap(),
            fs::read(staged.tree().join(reader_source::MAIN)).unwrap()
        );
        let after = tree(&paper.root);
        assert!(
            publish(&paper, "add-version", staged.id())
                .unwrap()
                .0
                .replayed
        );
        assert_eq!(tree(&paper.root), after);

        // The next version is staged from this one.
        let next = paper.stage(of_version(&build.build_id));
        assert_ne!(next.id(), staged.id());

        let expected = &build.current_source_revision;
        undo_native(&paper.root, &paper.lease, &change(&build), expected).unwrap();
        assert_eq!(selected(&paper), None);
        reader::select(&paper.root, Some(&first)).unwrap();
        assert_eq!(shown(&paper, None), was_shown);
        let own = reader_source::folder(&paper.root, &first).unwrap();
        assert_eq!(
            fs::read_to_string(own.join(reader_source::MAIN)).unwrap(),
            GENERATED
        );
        assert!(!publish(&paper, "again", staged.id()).unwrap().0.replayed);
    }

    #[test]
    fn a_paper_without_latex_gets_its_first_version_and_loses_it_on_undo() {
        let paper = Paper::new();
        let staged = paper.stage(of_reader(GENERATED, serde_json::json!([]), None));
        paper.edit(&staged, &GENERATED.replace("Reader", "Changed"));
        staged.mark_offered(&paper.lease, "Change").unwrap();
        for request_id in ["first", "after-undo"] {
            let (published, _) = publish(&paper, request_id, staged.id()).unwrap();
            let build = published.metadata;
            assert_eq!(build.source, "reader");
            assert!(shown(&paper, None).contains("Changed paragraph."));
            assert!(reader_source::folder(&paper.root, &build.build_id).is_ok());
            assert!(!has_source_project(&paper.root));
            let expected = &build.current_source_revision;
            let undone = undo_native(&paper.root, &paper.lease, &change(&build), expected).unwrap();
            assert!(undone.selected.is_none() && undone.latest.is_none());
        }
    }

    #[test]
    fn a_base_that_moved_is_a_conflict_and_nothing_is_written() {
        type Move = fn(&Paper);
        let moves: [Move; 4] = [
            |paper| fs::write(paper.root.join("results.tex"), "Edited in Editor").unwrap(),
            |paper| {
                let path = paper
                    .root
                    .join(".research/papertok-reader-annotations.json");
                let state = fs::read_to_string(&path).unwrap();
                fs::write(path, state.replace(KEY, "paper-other")).unwrap();
            },
            |paper| fs::remove_dir_all(&paper.root).unwrap(),
            |paper| {
                // The project did not move, but My version has an edit that would be lost.
                let id = paper.add_version(GENERATED);
                let main = reader_source::path(&paper.root, &id).join(reader_source::MAIN);
                fs::write(main, "Not built yet").unwrap();
            },
        ];
        for moved in moves {
            let paper = Paper::with_project(MAIN_TEX);
            let staged = offered_change(&paper);
            moved(&paper);
            let before = tree(paper.account.path());
            let error = publish(&paper, "add-moved", staged.id()).err().unwrap();
            assert_eq!(error.code, "conflict", "{error:?}");
            assert_eq!(tree(paper.account.path()), before);
        }

        let moves: [fn(&Paper, &str); 2] = [
            |paper, id| {
                let main = reader_source::path(&paper.root, id).join(reader_source::MAIN);
                fs::write(main, "Not built yet").unwrap();
            },
            |paper, _| {
                paper.add_version("Another version");
            },
        ];
        for moved in moves {
            let paper = Paper::with_project(MAIN_TEX);
            let id = paper.add_version(GENERATED);
            let staged = paper.stage(of_version(&id));
            paper.edit(&staged, &GENERATED.replace("Reader", "Changed"));
            staged.mark_offered(&paper.lease, "Change").unwrap();
            moved(&paper, &id);
            let before = tree(&paper.root);
            let error = publish(&paper, "add-moved", staged.id()).err().unwrap();
            assert_eq!(error.code, "conflict", "{error:?}");
            assert_eq!(tree(&paper.root), before);
        }
    }

    #[test]
    fn only_what_the_reader_was_offered_is_published() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = tree(&paper.root);
        let refusal = |request_id: &str, id: &str| {
            let error = publish(&paper, request_id, id).err().unwrap();
            assert_eq!(tree(&paper.root), before);
            error.message
        };
        let staged = paper.stage(chat("a"));
        assert_eq!(refusal("not-offered", staged.id()), UNAVAILABLE);
        staged.mark_offered(&paper.lease, "No change").unwrap();
        assert!(refusal("no-change", staged.id()).contains("does not change"));
        assert_eq!(refusal("unknown", &"f".repeat(64)), UNAVAILABLE);

        let staged = offered_change(&paper);
        fs::write(
            staged.tree().join("parts/new.tex"),
            "\\ReaderMissingFormula{x}",
        )
        .unwrap();
        assert_eq!(refusal("formula", staged.id()), reader_staging::NO_FORMULA);
        fs::write(
            staged.tree().join("main.tex"),
            format!("% !TEX root = results.tex\n{MAIN_TEX}"),
        )
        .unwrap();
        assert!(refusal("root", staged.id()).contains("!TEX root"));
        paper.discard(staged.id());
        assert_eq!(refusal("discarded", staged.id()), UNAVAILABLE);
        assert!(publish(&paper, "bad-id", "../main").is_err());
        assert!(publish(&paper, "", staged.id()).is_err());
    }

    #[test]
    fn a_cancel_before_saving_leaves_the_paper_and_the_offer_as_they_were() {
        for tex in [MAIN_TEX, NO_TEXT_TEX] {
            let paper = Paper::with_project(tex);
            let staged = offered_change(&paper);
            let before = tree(&paper.root);
            let request = StagedRequest {
                request_id: "cancelled".into(),
                staging_id: staged.id().into(),
            };
            for at in ["converting", "compiling"] {
                let stopped = std::cell::Cell::new(false);
                let seen = std::cell::Cell::new(false);
                let result = publish_at(
                    &paper.lease,
                    || Ok(paper.account.path().to_path_buf()),
                    KEY,
                    &request,
                    &|| stopped.get(),
                    &|stage| {
                        seen.set(seen.get() || stage == at);
                        stopped.set(seen.get());
                    },
                );
                if at == "compiling" && tex == MAIN_TEX {
                    // Its text needs no PDF, so there is no such stage to cancel.
                    assert!(result.is_ok());
                    continue;
                }
                assert_eq!(result.err().unwrap().code, "cancelled");
                assert_eq!(tree(&paper.root), before);
            }
            if tex == NO_TEXT_TEX {
                publish(&paper, "cancelled", staged.id()).unwrap();
            }
        }
    }

    #[test]
    fn a_cancel_once_saving_started_is_ignored() {
        let paper = Paper::with_project(MAIN_TEX);
        let staged = offered_change(&paper);
        let saving = std::cell::Cell::new(false);
        let published = publish_watched(
            &paper,
            "late-cancel",
            staged.id(),
            &|| saving.get(),
            &|stage| saving.set(stage == "saving"),
        )
        .unwrap();
        assert!(saving.get() && !published.replayed);
        assert!(holds(&paper, &staged));
        assert_eq!(selected(&paper), Some(published.metadata.build_id));
    }

    #[test]
    fn cancelling_while_the_pdf_builds_stops_the_compiler() {
        let paper = Paper::with_project(NO_TEXT_TEX);
        // About 15 seconds of pdflatex per pass, below the pass limit, so the build still
        // ends by itself if the cancel is not honoured.
        let slow = "\\def\\slow{\\advance\\count255 by 1 \\ifnum\\count255<60000000 \\expandafter\\slow\\fi}\\count255=0 \\slow";
        let staged = offered_main(
            &paper,
            &NO_TEXT_TEX.replace("Original", &format!("{slow} Changed")),
        );
        let before = tree(paper.account.path());
        let compiling = std::cell::Cell::new(None::<std::time::Instant>);
        let running = || compiling.get().map(|at| at.elapsed());
        let error = publish_watched(
            &paper,
            "cancel-build",
            staged.id(),
            &|| running().is_some_and(|elapsed| elapsed > Duration::from_millis(500)),
            &|stage| {
                if stage == "compiling" {
                    compiling.set(Some(std::time::Instant::now()));
                }
            },
        )
        .err()
        .unwrap();
        let elapsed = running().unwrap();
        assert_eq!(error.code, "cancelled", "{error:?}");
        assert!(elapsed < Duration::from_secs(8), "{elapsed:?}");
        #[cfg(unix)]
        {
            // No other test works in this account's folder.
            let account = paper.account.path().file_name().unwrap();
            let running = std::process::Command::new("pgrep")
                .arg("-f")
                .arg(account)
                .output()
                .unwrap();
            assert!(running.stdout.is_empty(), "{running:?}");
        }
        assert_eq!(tree(paper.account.path()), before);
    }

    #[test]
    fn text_in_a_script_the_paper_does_not_set_up_says_so() {
        let paper = Paper::with_project(NO_TEXT_TEX);
        let staged = offered_main(&paper, &NO_TEXT_TEX.replace("Original paragraph", "Мы"));
        let error = publish(&paper, "script", staged.id()).err().unwrap();
        assert_eq!(error.code, "script_unsupported", "{error:?}");
    }

    #[test]
    fn commands_editor_cannot_follow_say_whose_they_are() {
        let paper = Paper::with_project(MAIN_TEX);
        let before = tree(&paper.root);
        for command in [
            "\\catcode`\\@=11",
            "\\let\\papertokalias\\verb",
            "\\csname relax\\endcsname",
            "\\makeatletter",
        ] {
            let changed = MAIN_TEX.replace("Original", &format!("{command} Changed"));
            let staged = offered_main(&paper, &changed);
            let error = publish(&paper, command, staged.id()).err().unwrap();
            assert_eq!(error.code, "build_failed", "{command}: {error:?}");
            assert_eq!(error.message, CHANGE_FAILED);
            assert!(error.detail.is_some(), "{command}: {error:?}");
            assert_eq!(tree(&paper.root), before);
        }
        drop(paper);

        // A paper that has one already is not the version's fault.
        let refused = MAIN_TEX.replace("Original", "\\catcode`\\@=11 Original");
        let paper = Paper::with_project(&refused);
        let before = tree(&paper.root);
        let staged = offered_main(&paper, &refused.replace("Original", "Changed"));
        let error = publish(&paper, "add", staged.id()).err().unwrap();
        assert_eq!(error.code, "source_unsupported", "{error:?}");
        let detail = error.detail.unwrap();
        assert!(detail.contains("catcode"), "{detail}");
        assert_eq!(tree(&paper.root), before);
    }

    #[test]
    fn a_paper_with_closed_blocks_and_an_inline_bibliography_is_published() {
        let tex = MAIN_TEX
            .replace(
                "\\begin{document}\n",
                concat!(
                    "\\makeatletter\n\\let\\papertok@old\\relax\n\\makeatother\n",
                    "\\begin{document}\n",
                ),
            )
            .replace(
                "\\end{document}",
                concat!(
                    "\\begin{thebibliography}{9}\n",
                    "\\makeatletter\n",
                    "\\providecommand \\@cleanlink [0]{\\catcode `\\%12\\relax}\n",
                    "\\let\\inner@list\\@empty\n",
                    "\\bibitem{key} A.~Author, Title in the references (2020).\n",
                    "\\end{thebibliography}\n\n",
                    "A paragraph after the references.\n",
                    "\\end{document}",
                ),
            );
        let paper = Paper::with_project(&tex);
        let staged = offered_main(&paper, &tex.replace("Original", "Changed"));
        publish(&paper, "add", staged.id()).unwrap();
        assert!(holds(&paper, &staged));
        assert!(shown(&paper, None).contains("Changed paragraph."));
    }

    #[test]
    fn a_receipt_answers_for_one_version_while_the_paper_keeps_it() {
        let paper = Paper::with_project(MAIN_TEX);
        // One that cannot be read is no receipt.
        fs::write(paper.root.join(RECEIPT), "{not a receipt").unwrap();
        let staged = offered_change(&paper);
        let build = publish(&paper, "add", staged.id()).unwrap().0.metadata;
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(paper.root.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt.request_id, "add");
        assert_eq!(receipt.build_id, build.build_id);

        let another = offered_main(&paper, &MAIN_TEX.replace("Original", "Another"));
        let before = tree(&paper.root);
        let error = publish(&paper, "add", another.id()).err().unwrap();
        assert!(error.message.contains("already used"), "{error:?}");
        assert_eq!(tree(&paper.root), before);

        let refused_again = || {
            let before = tree(&paper.root);
            let error = publish(&paper, "add", staged.id()).err().unwrap();
            assert_eq!(error.code, "already_added", "{error:?}");
            assert_eq!(tree(&paper.root), before);
        };
        let results = fs::read(paper.root.join("results.tex")).unwrap();
        fs::write(paper.root.join("results.tex"), "Edited by hand.").unwrap();
        refused_again();
        fs::write(paper.root.join("results.tex"), results).unwrap();
        assert!(publish(&paper, "add", staged.id()).unwrap().0.replayed);
        let expected = &build.current_source_revision;
        undo_project(&paper.root, &paper.lease, KEY, &change(&build), expected).unwrap();
        refused_again();
    }

    #[test]
    fn a_version_waiting_over_original_cannot_replace_a_later_one() {
        let paper = Paper::new();
        let waiting = |digit: &str, base: Option<&str>| {
            let request = Request {
                chat: digit.repeat(64),
                ..of_reader(GENERATED, serde_json::json!([]), base)
            };
            offered(
                &paper,
                request,
                &GENERATED.replace("Reader", &format!("Changed {digit}")),
            )
        };
        let (first, late) = (waiting("a", None), waiting("b", None));
        let first = publish(&paper, "first", first.id()).unwrap().0.metadata;
        reader::original(&paper.root).unwrap();
        let conflicts = |staged: &Staged| {
            let before = tree(&paper.root);
            let error = publish(&paper, "late", staged.id()).err().unwrap();
            assert_eq!(error.code, "conflict", "{error:?}");
            assert_eq!(tree(&paper.root), before);
        };
        conflicts(&late);

        let base = Some(first.build_id.as_str());
        let (second, late) = (waiting("c", base), waiting("d", base));
        let second = publish(&paper, "second", second.id()).unwrap().0.metadata;
        reader::original(&paper.root).unwrap();
        conflicts(&late);
        assert_eq!(
            reader::latest(&paper.root).unwrap().unwrap().build_id,
            second.build_id
        );
        assert_eq!(selected(&paper), None);
    }

    #[test]
    fn a_version_of_an_older_version_is_a_conflict_whatever_is_shown() {
        let paper = Paper::new();
        fs::create_dir_all(&paper.root).unwrap();
        let first = paper.add_version(GENERATED);
        let changed = GENERATED.replace("Reader", "Changed");
        let of = |digit: &str, id: &str| Request {
            chat: digit.repeat(64),
            ..of_version(id)
        };
        let next = offered(&paper, of("a", &first), &changed);
        let late = offered(&paper, of("b", &first), &changed);
        let second = publish(&paper, "second", next.id()).unwrap().0.metadata;
        for original in [false, true] {
            if original {
                reader::original(&paper.root).unwrap();
            }
            let before = tree(&paper.root);
            let error = publish(&paper, "late", late.id()).err().unwrap();
            assert_eq!(error.code, "conflict", "{error:?}");
            assert_eq!(tree(&paper.root), before);
        }

        let edited = GENERATED.replace("Reader", "Edited");
        let edit = offered(&paper, of("c", &second.build_id), &edited);
        let build = publish(&paper, "edit", edit.id()).unwrap().0.metadata;
        // The text it replaced is there to compare, and no older one.
        assert!(shown(&paper, Some(&second.build_id)).contains("Changed paragraph."));
        assert!(reader::document(&paper.root, Some(&first)).is_err());
        let again = publish(&paper, "edit", edit.id()).unwrap().0;
        assert!(again.replayed);
        assert_eq!(again.metadata.build_id, build.build_id);
        let expected = &build.current_source_revision;
        let undone = undo_native(&paper.root, &paper.lease, &change(&build), expected).unwrap();
        assert!(undone.selected.is_none());
        assert_eq!(undone.latest.unwrap().build_id, second.build_id);
        let error = publish(&paper, "edit", edit.id()).err().unwrap();
        assert_eq!(error.code, "already_added", "{error:?}");
    }

    #[test]
    fn a_base_that_moves_while_the_version_converts_is_a_conflict() {
        for version in [false, true] {
            let paper = Paper::with_project(MAIN_TEX);
            let staged = if version {
                let id = paper.add_version(GENERATED);
                let changed = GENERATED.replace("Reader", "Changed");
                offered(&paper, of_version(&id), &changed)
            } else {
                offered_change(&paper)
            };
            let moved = std::cell::RefCell::new(None);
            let error = publish_watched(&paper, "raced", staged.id(), &|| false, &|stage| {
                if stage == "converting" {
                    if version {
                        paper.add_version("Another version");
                    } else {
                        fs::write(paper.root.join("results.tex"), "Edited in Editor").unwrap();
                    }
                    *moved.borrow_mut() = Some(tree(&paper.root));
                }
            })
            .err()
            .unwrap();
            assert_eq!(error.code, "conflict", "{error:?}");
            assert_eq!(Some(tree(&paper.root)), moved.into_inner());
        }
    }

    /// Highlights the second file's sentence, as the Reader's annotation sync does.
    fn add_highlight(paper: &Paper) {
        reader_change::begin(&paper.root, reader_change::Kind::Annotations).unwrap();
        let rows = serde_json::json!([{
            "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0,
        }]);
        reader_annotations::sync_for_tests(&paper.root, rows);
    }

    #[test]
    fn a_version_keeps_the_highlights_the_source_has() {
        let paper = Paper::with_project(MAIN_TEX);
        add_highlight(&paper);
        let highlighted = fs::read_to_string(paper.root.join("results.tex")).unwrap();
        let (_, mark) = highlighted.split_once("\\PaperTokPassage{").unwrap();
        let token = mark.split_once('}').unwrap().0;
        let staged = offered_change(&paper);
        assert_eq!(staged.check_annotations(&paper.lease).unwrap(), 0);
        let (published, _) = publish(&paper, "add-highlighted", staged.id()).unwrap();
        assert!(published.metadata.annotations_revision.is_some());
        assert_eq!(
            fs::read_to_string(paper.root.join("results.tex")).unwrap(),
            highlighted
        );

        let dropped = paper.stage(chat("a"));
        let write = |path: &str, content: &str| {
            let revision = dropped.read(&paper.lease, path).unwrap().revision;
            dropped
                .write(&paper.lease, &[replacing(path, content, &revision)])
                .unwrap();
        };
        // The agent has to know which mark of which file to correct.
        let problem = || match dropped.check_annotations(&paper.lease) {
            Err(MarkProblem::Version(problem)) => {
                assert!(problem.contains(token), "{problem}");
                problem
            }
            other => panic!("{other:?}"),
        };
        write("results.tex", &format!("\\PaperTokPassage{{{token}}}{{}}"));
        assert!(problem().contains("results.tex"));
        write("results.tex", &highlighted);
        let main = dropped.read(&paper.lease, "main.tex").unwrap().content;
        write("main.tex", &main.replace("\\input{results}", ""));
        assert!(problem().contains("results.tex"));
        write(
            "main.tex",
            &format!("{main}\n\\PaperTokPassage{{{token}}}{{Again}}"),
        );
        assert!(problem().contains("main.tex, results.tex"));
        write("main.tex", &main);
        dropped.check_annotations(&paper.lease).unwrap();
        write("results.tex", "Rewritten.");
        assert!(problem().contains("results.tex"));
        dropped.mark_offered(&paper.lease, "Drops it").unwrap();
        let before = tree(&paper.root);
        assert!(publish(&paper, "add-dropped", dropped.id()).is_err());
        assert_eq!(tree(&paper.root), before);
    }

    #[test]
    fn a_highlight_without_a_place_is_left_out_and_counted() {
        let paper = Paper::with_project(MAIN_TEX);
        reader_change::begin(&paper.root, reader_change::Kind::Annotations).unwrap();
        let row = |id: &str, quote: &str| {
            serde_json::json!({
                "id": id, "quote": quote, "color": "yellow", "kind": "user",
                "level": "full-text", "language": "en", "sectionId": "body",
                "paragraphIndex": 0,
            })
        };
        // One that spans two paragraphs is never placed automatically.
        let mut across = row("across", "Original paragraph");
        across["endParagraphIndex"] = 1.into();
        across["endQuote"] = "Second file".into();
        let rows = serde_json::json!([row("placed", "Second file, unchanged"), across]);
        assert_eq!(
            reader_annotations::sync_for_tests(&paper.root, rows),
            [
                ("across".to_string(), "needs-placement".to_string()),
                ("placed".to_string(), "applied".to_string()),
            ]
        );
        // The marks are shown before the version, so that Undo is only of the version.
        let text = reader_conversions::Conversion::paragraph("Original paragraph.");
        let highlighted = save(&paper, reader::Text::Converted(Ok(text)));
        let pending = &highlighted.source_revision;
        let id = Some(highlighted.build_id.as_str());
        select_with_change(&paper.root, &paper.lease, id, Some(pending)).unwrap();
        let before = source(&paper);

        let staged = offered_change(&paper);
        let published = publish(&paper, "left-out", staged.id()).unwrap().0;
        assert_eq!(published.unplaced_annotations, 1);
        assert!(holds(&paper, &staged));
        let replay = publish(&paper, "left-out", staged.id()).unwrap().0;
        assert!(replay.replayed);
        assert_eq!(replay.unplaced_annotations, 1);

        let build = published.metadata;
        let expected = &build.current_source_revision;
        undo_project(&paper.root, &paper.lease, KEY, &change(&build), expected).unwrap();
        assert_eq!(source(&paper), before);

        let build_id = build.build_id.clone();
        let answer = serde_json::to_value(ReaderPublication {
            build,
            unplaced_annotations: 1,
        })
        .unwrap();
        assert_eq!(answer["unplacedAnnotations"], 1);
        assert_eq!(answer["buildId"], build_id);
        assert!(answer.get("build").is_none());
    }

    #[test]
    fn a_control_in_a_note_neither_blocks_staged_build_or_publication_nor_hides_a_bad_edit() {
        let paper = Paper::with_project(MAIN_TEX);
        reader_change::begin(&paper.root, reader_change::Kind::Annotations).unwrap();
        let rows = serde_json::json!([{
            "id": "placed", "quote": "Second file, unchanged", "color": "yellow",
            "kind": "user", "level": "full-text", "language": "en", "sectionId": "body",
            "paragraphIndex": 0, "note": "See\u{1}below",
        }]);
        assert_eq!(
            reader_annotations::sync_for_tests(&paper.root, rows),
            [("placed".to_string(), "applied".to_string())]
        );
        // Hide the body behind a pdfTeX conditional so Reader conversion yields no text and
        // publication must compile the PDF (exercising Staged::build, convert, and step_fails).
        let before_hide = files::read(&paper.root, "main.tex").unwrap().content;
        let current = before_hide.replace(
            "Original paragraph.\n\\input{results}",
            "\\ifdefined\\pdftexversion\nOriginal paragraph.\n\\input{results}\n\\fi",
        );
        assert_ne!(current, before_hide);
        fs::write(paper.root.join("main.tex"), &current).unwrap();
        let failure = reader_document::ConversionFailure {
            message: "No text.".into(),
            template: true,
        };
        save(&paper, reader::Text::Converted(Err(failure)));
        let before_support = fs::read(paper.root.join(reader_annotations::SUPPORT)).unwrap();

        let broken = paper.stage(chat("a"));
        paper.edit(
            &broken,
            &current.replace("Original paragraph.", "\\undefinedcommandxyz\n\n"),
        );
        let broken_build = broken.build(&paper.lease, None, || {}, &|| false).unwrap();
        assert!(!broken_build.build.success);
        broken.mark_offered(&paper.lease, "Broken").unwrap();
        let error = publish(&paper, "add-broken", broken.id()).err().unwrap();
        assert_eq!(error.code, "build_failed", "{error:?}");
        assert_eq!(
            fs::read(paper.root.join(reader_annotations::SUPPORT)).unwrap(),
            before_support
        );

        let valid = paper.stage(chat("b"));
        paper.edit(
            &valid,
            &current.replace("Original paragraph.", "Translated paragraph."),
        );
        let built = valid.build(&paper.lease, None, || {}, &|| false).unwrap();
        assert!(built.build.success, "{}", built.build.log);
        assert!(built.reader_error.is_some());
        valid.mark_offered(&paper.lease, "Translated").unwrap();
        let (published, stages) = publish(&paper, "add-valid", valid.id()).unwrap();
        assert_eq!(stages, ["converting", "compiling", "saving"]);
        assert!(published.metadata.pdf_only && published.metadata.has_pdf);
        assert_eq!(
            fs::read(paper.root.join(reader_annotations::SUPPORT)).unwrap(),
            before_support
        );
    }

    #[test]
    fn marks_that_are_not_ready_refuse_the_version_without_blaming_it() {
        type Unready = fn(&Paper);
        let unready: [Unready; 2] = [
            |paper| {
                let path = paper
                    .root
                    .join(".research/papertok-reader-annotations.json");
                let mut state: serde_json::Value =
                    serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                state["hasVerifiedSnapshot"] = false.into();
                fs::write(path, state.to_string()).unwrap();
            },
            |paper| {
                // The same mark copied into the main file: a highlight marked twice.
                add_highlight(paper);
                let results = fs::read_to_string(paper.root.join("results.tex")).unwrap();
                let mark = &results[results.find("\\PaperTokPassage{").unwrap()..];
                let main = fs::read_to_string(paper.root.join("main.tex")).unwrap();
                let end = "\\end{document}";
                let repeated = main.replace(end, &format!("{mark}\n{end}"));
                fs::write(paper.root.join("main.tex"), repeated).unwrap();
            },
        ];
        for prepare in unready {
            let paper = Paper::with_project(MAIN_TEX);
            prepare(&paper);
            let staged = offered_change(&paper);
            let before = tree(&paper.root);
            let error = publish(&paper, "add", staged.id()).err().unwrap();
            assert_eq!(error.code, "other", "{error:?}");
            assert_eq!(tree(&paper.root), before);
        }
    }

    fn pdf_build() -> Build {
        Build {
            success: true,
            engine: None,
            pdf_base64: Some(STANDARD.encode(b"%PDF-1.7\nSaved before")),
            log: String::new(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }

    /// Saves a build of the paper's project in a format of earlier versions, selected.
    fn save(paper: &Paper, text: reader::Text) -> ReaderBuild {
        let revision = reader::source_revision(&paper.root, "main.tex").unwrap();
        let build = pdf_build();
        let saved = reader::persist(
            &paper.root,
            "main.tex",
            &revision,
            "import",
            None,
            &build,
            text,
        )
        .unwrap();
        reader::select(&paper.root, Some(&saved.build_id)).unwrap()
    }

    #[test]
    fn builds_of_every_earlier_format_come_back_after_a_staged_version_is_undone() {
        type Save = fn(&Paper) -> ReaderBuild;
        let formats: [(&str, Save); 5] = [
            ("text and PDF", |paper| {
                let text = reader_conversions::Conversion::paragraph("Saved before.");
                save(paper, reader::Text::Converted(Ok(text)))
            }),
            ("PDF only", |paper| {
                let failure = reader_document::ConversionFailure {
                    message: "No text.".into(),
                    template: true,
                };
                save(paper, reader::Text::Converted(Err(failure)))
            }),
            ("html", |paper| {
                let revision = reader::source_revision(&paper.root, "main.tex").unwrap();
                let html = "<html><body><p>Saved before.</p></body></html>";
                reader::earlier::html(&paper.root, &revision, html)
            }),
            ("passages", |paper| {
                let revision = reader::source_revision(&paper.root, "main.tex").unwrap();
                let passages = serde_json::json!({
                    "base": {
                        "format": "latexml", "source": "arxiv",
                        "url": "https://arxiv.org/html/2401.00001",
                        "document": "<html>Saved before.</html>",
                    },
                    "changes": [{"id": "0123456789abcdef", "operations": [{
                        "from": 0, "to": 0, "head": 0, "tail": 0, "latex": "Saved before.",
                        "citations": {}, "labels": {},
                        "was": {"letters": 0, "start": "", "end": ""},
                        "shown": {"letters": 0, "start": "", "end": ""},
                    }]}],
                });
                reader::earlier::passages(&paper.root, &revision, passages)
            }),
            ("native", |paper| {
                let native = serde_json::json!({
                    "body": [{"t": "p", "children": [{"t": "text", "text": "Saved before."}]}]
                });
                reader::earlier::native(&paper.root, &"1".repeat(64), native)
            }),
        ];
        for (format, save) in formats {
            let paper = Paper::with_project(MAIN_TEX);
            let old = save(&paper);
            let id = Some(old.build_id.as_str());
            assert_eq!(old.text_available, format != "PDF only", "{format}");
            reader::select(&paper.root, id).unwrap();
            let read = |id| {
                (
                    serde_json::to_value(reader::document(&paper.root, id).unwrap()).unwrap(),
                    serde_json::to_value(reader::pdf(&paper.root, id).unwrap()).unwrap(),
                )
            };
            let before = read(id);
            let staged = offered_change(&paper);
            let (published, _) = publish(&paper, "beside", staged.id()).unwrap();
            let build = published.metadata;
            // Beside the new version its text is still there to compare.
            let beside = serde_json::to_value(reader::document(&paper.root, id).unwrap()).unwrap();
            for field in ["fullText", "html", "assets", "native", "passages"] {
                assert_eq!(beside[field], before.0[field], "{format}");
            }
            let expected = &build.current_source_revision;
            undo_project(&paper.root, &paper.lease, KEY, &change(&build), expected).unwrap();
            assert_eq!(selected(&paper).as_deref(), id, "{format}");
            assert_eq!(read(None), before, "{format}");
            let again = reader::select(&paper.root, id).unwrap();
            assert_eq!(again.build_id, old.build_id, "{format}");
        }
    }
}
