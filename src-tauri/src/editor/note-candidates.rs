//! A possible location for a passage explanation. The agent sees one short excerpt. Saving a note still goes through the editor's checked placement.

use super::*;
use std::sync::TryLockError;

pub(crate) struct NoteCandidate {
    pub(crate) path: String,
    pub(crate) expected_revision: String,
    pub(crate) start_utf16: usize,
    pub(crate) end_utf16: usize,
    pub(crate) passage: String,
}

const EXCERPT_BYTES: usize = 512;
const MAX_SOURCE_BYTES: usize = 1024 * 1024;

pub(crate) fn note_candidate(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    quote: &str,
) -> Result<Option<NoteCandidate>> {
    lease.check()?;
    let quote = annotation_tex::normalized(quote);
    if !eligible_quote(&quote) {
        return Ok(None);
    }
    let documents = {
        // An explanation should never queue behind a build or change the open project.
        let _guard = match OPERATIONS.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Poisoned(_)) => return Err("The editor is unavailable.".into()),
        };
        lease.check()?;
        if realtime::is_connected_locked(&lease.uid, paper_key)? {
            return Ok(None);
        }
        let root = root_path(app, &lease.uid, paper_key)?;
        local_documents(&root, &quote)?
    };
    let location = candidate(&documents, &quote)?;
    lease.check()?;
    Ok(location)
}

fn eligible_quote(quote: &str) -> bool {
    (24..=EXCERPT_BYTES).contains(&quote.len())
        && quote.split_whitespace().take(5).count() == 5
        && quote
            .split_whitespace()
            .filter(|word| word.chars().count() >= 4)
            .take(3)
            .count()
            == 3
}

fn trim_end(word: &str) -> &str {
    word.trim_end_matches(['.', ',', ':', ';', '!', '?'])
}

// A translated or manually matched passage keeps its existing wrapper even when
// the words under that wrapper now bear no resemblance to the original quote.
fn already_placed(state: &State, quote: &str) -> bool {
    state.groups.iter().flat_map(|group| &group.ids).any(|id| {
        state
            .annotations
            .get(id)
            .is_some_and(|row| annotation_tex::normalized(&row.quote) == quote)
    })
}

fn paper_source(path: &str) -> bool {
    !path.eq_ignore_ascii_case(SUPPORT)
        && Path::new(path)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tex"))
}

pub(super) fn has_write_access(root: &Path) -> Result<bool> {
    let access = root.join(".research/papertok-overleaf-access");
    Ok(!access.try_exists().map_err(|error| error.to_string())?
        || (fs::symlink_metadata(&access).is_ok_and(|entry| entry.is_file())
            && matches!(
                files::read_bytes(&access, 32)?.as_slice(),
                b"owner" | b"readAndWrite"
            )))
}

fn local_documents(root: &Path, quote: &str) -> Result<BTreeMap<String, Document>> {
    let Some(main) = preamble_macros::chosen_root(root, None)? else {
        return Ok(BTreeMap::new());
    };
    if !has_write_access(root)? || already_placed(&load(root)?, quote) {
        return Ok(BTreeMap::new());
    }
    let mut remaining = MAX_SOURCE_BYTES;
    collect(root, &main, |path| {
        if !paper_source(path) {
            return Err("The passage is outside the paper’s source.".into());
        }
        let file = files::read(root, path)?;
        remaining = remaining
            .checked_sub(file.content.len())
            .ok_or("The source is too large to suggest a note location.")?;
        Ok(file)
    })
}

// Another chapter may now contain the passage even if the suggested file is unchanged.
pub(super) fn still_unique(
    documents: &BTreeMap<String, Document>,
    state: &State,
    row: &Annotation,
    placement: &Placement,
) -> Result<bool> {
    let quote = annotation_tex::normalized(&row.quote);
    if !state.has_verified_snapshot
        || state.canonical_revision.is_none()
        || row.kind != "ai"
        || row.note.as_ref().is_none_or(|note| note.trim().is_empty())
        || !eligible_quote(&quote)
        || already_placed(state, &quote)
        || !documents.keys().all(|path| paper_source(path))
        || documents
            .values()
            .map(|doc| doc.file.content.len())
            .sum::<usize>()
            > MAX_SOURCE_BYTES
    {
        return Ok(false);
    }
    Ok(candidate(documents, &quote)?.is_some_and(|found| {
        found.path == placement.path
            && found.expected_revision == placement.expected_revision
            && found.start_utf16 == placement.start_utf16
            && found.end_utf16 == placement.end_utf16
    }))
}

// A changed result, variable or quantity can describe a different experiment.
// Only tolerate one grammatical change in the middle of otherwise identical prose.
fn similar(quote: &[&str], words: &[&str]) -> bool {
    if quote.first() != words.first() || quote.last() != words.last() {
        return false;
    }
    let shared = quote.iter().zip(words).take_while(|(a, b)| a == b).count();
    let (a, b) = (&quote[shared..], &words[shared..]);
    let article = |word: &str| matches!(word, "a" | "an" | "the");
    match a.len().cmp(&b.len()) {
        std::cmp::Ordering::Equal if a.is_empty() => true,
        std::cmp::Ordering::Equal => {
            a[1..] == b[1..]
                && ((article(a[0]) && article(b[0]))
                    || matches!((a[0], b[0]), ("shows", "of") | ("of", "shows")))
        }
        std::cmp::Ordering::Less => a == &b[1..] && article(b[0]),
        std::cmp::Ordering::Greater => &a[1..] == b && article(a[0]),
    }
}

// Only report whole words. Keep terminal punctuation in the source range when
// the reader selected it too.
fn nearby_ends(text: &str, words: &[&str], punctuation: bool) -> Vec<usize> {
    let mut window = Vec::with_capacity(words.len() + 1);
    let mut ends = Vec::new();
    let mut offset = 0;
    for word in text.split(' ').take(words.len() + 1) {
        let last = trim_end(word);
        window.push(last);
        if window.len() + 1 >= words.len() && !last.is_empty() && similar(words, &window) {
            ends.push(offset + if punctuation { word.len() } else { last.len() });
        }
        *window.last_mut().expect("a word was pushed") = word;
        offset += word.len() + 1;
    }
    ends
}

fn location(
    documents: &BTreeMap<String, Document>,
    quote: &str,
    document: &Document,
    prose: &annotation_tex::Prose,
    at: usize,
    end: usize,
) -> Result<Option<NoteCandidate>> {
    let source = &document.file.content;
    let Some((start, end_byte)) = prose.candidate_range(source, at, end)? else {
        return Ok(None);
    };
    if document
        .parsed
        .wrappers
        .iter()
        .any(|wrapper| start < wrapper.end && end_byte > wrapper.start)
    {
        return Ok(None);
    }
    if repeated_sources(documents).contains(document.file.path.as_str()) {
        return Ok(None);
    }
    let passage = &prose.text[at..end];
    let wordings = [trim_end(quote), trim_end(passage)];
    for other in documents.values() {
        let repeated = if other.file.path == document.file.path {
            annotation_tex::contains_skipped_quote(&source[..start], wordings)
                || annotation_tex::contains_skipped_quote(&source[end_byte..], wordings)
        } else {
            annotation_tex::contains_skipped_quote(&other.file.content, wordings)
        };
        if repeated {
            return Ok(None);
        }
    }
    let start_utf16 = source[..start].encode_utf16().count();
    Ok(Some(NoteCandidate {
        path: document.file.path.clone(),
        expected_revision: document.file.revision.clone(),
        start_utf16,
        end_utf16: start_utf16 + source[start..end_byte].encode_utf16().count(),
        passage: passage.to_owned(),
    }))
}

fn candidate(documents: &BTreeMap<String, Document>, quote: &str) -> Result<Option<NoteCandidate>> {
    for document in documents.values() {
        let text = &document.file.content;
        // Exact matches belong to the normal snapshot sync. Repeated matches
        // cannot be distinguished from the selected words alone.
        if annotation_tex::unmarkable(text, &document.parsed, quote)
            || !annotation_tex::matches(text, &document.parsed, quote)?.is_empty()
        {
            return Ok(None);
        }
    }
    let mut words: Vec<_> = quote.split_whitespace().collect();
    let last = words.last_mut().expect("eligible passage");
    let punctuation = trim_end(last).len() != last.len();
    *last = trim_end(last);
    let mut found = None;
    let mut anchors = 0;
    for document in documents.values() {
        for prose in &document.parsed.prose {
            let text = &prose.text;
            for (at, _) in text.match_indices(words[0]) {
                if at > 0 && !text[..at].ends_with(' ') {
                    continue;
                }
                anchors += 1;
                if anchors > 4096 {
                    return Ok(None);
                }
                for length in nearby_ends(&text[at..], &words, punctuation) {
                    if length > EXCERPT_BYTES || found.is_some() {
                        return Ok(None);
                    }
                    found = location(documents, quote, document, prose, at, at + length)?;
                    if found.is_none() {
                        return Ok(None);
                    }
                }
            }
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUOTE: &str = "Measurement 1 shows the relative phase of the field";
    const SOURCE: &str = "Measurement 1 of the relative phase of the field";

    fn choice(text: &str, quote: &str) -> Option<NoteCandidate> {
        let file = EditorFile {
            path: "body.tex".into(),
            content: text.into(),
            revision: "saved".into(),
        };
        let parsed = annotation_tex::analyze(text, false).unwrap();
        let docs = BTreeMap::from([(
            file.path.clone(),
            Document {
                file,
                parsed,
                is_root: false,
            },
        )]);
        let quote = annotation_tex::normalized(quote);
        if eligible_quote(&quote) {
            candidate(&docs, &quote).unwrap()
        } else {
            None
        }
    }

    #[test]
    fn offers_only_the_matching_measurement_and_keeps_source_offsets() {
        let text =
            format!("Before 🌗: {SOURCE}. Measurement 2 of the relative phase of the field.");
        for (requested, expected) in [
            (QUOTE, SOURCE),
            (
                "Measurement 1 shows the relative phase of",
                "Measurement 1 of the relative phase of",
            ),
        ] {
            let first = choice(&text, requested).unwrap();
            assert_eq!(first.path, "body.tex");
            assert_eq!(first.expected_revision, "saved");
            assert_eq!(first.passage, expected);
            let source = text.encode_utf16().collect::<Vec<_>>();
            assert_eq!(
                String::from_utf16(&source[first.start_utf16..first.end_utf16]).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn unique_or_unsafe_matches_never_redirect_to_a_similar_sentence() {
        for elsewhere in [
            QUOTE.to_owned(),
            QUOTE.replace("field", "ﬁeld"),
            format!("% {QUOTE}\n"),
            format!(r"\footnote{{{QUOTE}}}"),
            format!(r"\begin{{figure}}{QUOTE}\end{{figure}}"),
            format!(
                r"\begin{{figure}}\caption{{{}}}\end{{figure}}",
                QUOTE.replace("shows", r"\emph{shows}")
            ),
            format!(r"\footnote{{{}}}", QUOTE.replace("shows", r"\emph{shows}")),
            format!(r"\PaperTokPassage{{{}}}{{{QUOTE}}}", "a".repeat(64)),
            format!(r"\PaperTokPassage{{{}}}{{{SOURCE}}}", "b".repeat(64)),
        ] {
            assert!(
                choice(&format!("{elsewhere}\n\n{SOURCE}."), QUOTE).is_none(),
                "{elsewhere}"
            );
        }
        assert!(choice(&QUOTE.replace('1', "2"), QUOTE).is_none());
        assert!(choice(&QUOTE.replace("shows", "shows not"), QUOTE).is_none());
        assert!(choice(&QUOTE.replace("shows", "Shows"), QUOTE).is_none());
        assert!(choice(&QUOTE.replace("shows", "$x$"), QUOTE).is_none());
        assert!(choice(&QUOTE.replace("shows", "\n\n"), QUOTE).is_none());
    }

    #[test]
    fn skipped_repetitions_on_either_side_of_a_formatted_candidate_are_ambiguous() {
        let body = format!(
            "Before 🌗: {}.",
            SOURCE.replace("relative", r"\textbf{relative}")
        );
        let quote = format!("{QUOTE}.");
        assert_eq!(choice(&body, &quote).unwrap().passage, format!("{SOURCE}."));
        for phrase in [SOURCE, QUOTE] {
            let formatted = phrase.replace("phase", r"\emph{phase}");
            for skipped in [
                format!(r"\begin{{figure}}\caption{{{formatted}}}\end{{figure}}"),
                format!(r"\footnote{{{formatted}}}"),
            ] {
                for text in [
                    format!("{skipped}\n\n{body}"),
                    format!("{body}\n\n{skipped}"),
                ] {
                    assert!(choice(&text, &quote).is_none(), "{text}");
                }
            }
        }
    }

    #[test]
    fn a_suggestion_must_include_the_whole_measurement_across_tex_spaces() {
        let left = "The ﬁeld strength reached a value of 1";
        let right = "500 samples recorded during an experiment";
        assert!(choice("The field strength reached the value of 1.", left).is_some());
        assert!(choice("500 samples recorded during the experiment.", right).is_some());
        for number in [
            r"1\,500",
            r"1\thinspace{}500",
            r"1{\,}500",
            r"1\hspace{0.15em}500",
            "1e500",
        ] {
            let source = format!("The field strength reached the value of {number} samples recorded during the experiment.");
            for quote in [left, right] {
                assert!(choice(&source, quote).is_none(), "{source}: {quote}");
            }
        }
    }

    #[test]
    fn only_a_repeated_input_on_the_way_to_the_note_makes_it_ambiguous() {
        use super::super::tests::fixture;

        for (body, unique) in [
            (r"\input{results}\input{results.tex}", false),
            (r"\input{chapter}\input{chapter}", false),
            (r"\input{chapter}\input{results}", false),
            ("\\input{results}\n\n\\noindent\\input{results}", false),
            (
                "\\input{results}\n\n\\noindent\\input{./results.tex}",
                false,
            ),
            ("\\input{chapter}\n\n\\noindent\\input{chapter}", false),
            ("\\input{results}\n% \\input{results}", true),
            (r"\input{chapter}\input{other}\input{other}", true),
        ] {
            let staged = fixture(body);
            let root = staged.path();
            fs::write(root.join("results.tex"), SOURCE).unwrap();
            fs::write(root.join("chapter.tex"), r"\input{results}").unwrap();
            fs::write(root.join("other.tex"), "Unrelated appendix.").unwrap();
            let docs = local_documents(root, QUOTE).unwrap();
            assert_eq!(candidate(&docs, QUOTE).unwrap().is_some(), unique, "{body}");
        }
    }

    #[test]
    fn without_a_unique_source_location_a_suggestion_must_never_choose_for_the_reader() {
        for phrase in [QUOTE, SOURCE] {
            let text = format!("First run. {phrase}.\n\nSecond run. {phrase}.");
            assert!(choice(&text, QUOTE).is_none());
        }
        let text =
            format!("% private\n\nThe \\textit{{first}} run. {SOURCE}.\\footnote{{private}}");
        let found = choice(&text, QUOTE).unwrap();
        assert_eq!(found.passage, SOURCE);
    }

    #[test]
    fn a_different_identifier_quantity_or_result_is_not_a_location() {
        for (reader, source) in [
            (
                "Measurement A shows the relative phase of the field",
                "Measurement B shows the relative phase of the field",
            ),
            (
                "The measured response increased during the experiment",
                "The measured response decreased during the experiment",
            ),
            (
                "The measured response rose by three units",
                "The measured response rose by four units",
            ),
            (
                "We observed a fast pulse at noon",
                "We observed a slow pulse at noon",
            ),
            (
                "We observed a signal at noon",
                "We observed a second signal at noon",
            ),
        ] {
            assert!(choice(source, reader).is_none(), "{source}");
        }
    }

    #[test]
    fn a_suggestion_reads_only_reachable_source_and_placement_checks_the_same_revision() {
        use super::super::tests::{fixture, row};

        let staged = fixture("\\input{results}\n\n\\input{other}");
        let root = staged.path();
        let missing = root.join("missing");
        assert!(local_documents(&missing, QUOTE).unwrap().is_empty());
        assert!(!missing.exists());
        let path = root.join("results.tex");
        let body = format!("Before 🌗: {SOURCE}.");
        fs::write(&path, &body).unwrap();
        let sibling = root.join("other.tex");
        fs::write(&sibling, "Independent result.").unwrap();
        fs::write(root.join("unused.tex"), QUOTE).unwrap();
        let docs = local_documents(root, QUOTE).unwrap();
        let selected = candidate(&docs, QUOTE).unwrap().unwrap();
        assert_eq!(selected.path, "results.tex");
        assert_eq!(fs::read_to_string(&path).unwrap(), body);
        assert!(!root.join(SUPPORT).exists());
        assert!(!root.join(STATE).exists());

        let mut note = row("id", QUOTE, Some("A private note."));
        note.kind = "ai".into();
        let mut state = State {
            has_verified_snapshot: true,
            canonical_revision: Some("a".repeat(64)),
            annotations: BTreeMap::from([(note.id.clone(), note)]),
            ..State::default()
        };
        let mut placement = Placement {
            id: "id".into(),
            path: selected.path,
            expected_revision: selected.expected_revision,
            expected_annotations_revision: revision(&state).unwrap(),
            start_utf16: selected.start_utf16,
            end_utf16: selected.end_utf16,
            suggested: true,
        };
        let proposal = plan(&mut state.clone(), &docs, "main.tex", Some(&placement)).unwrap();
        assert!(proposal
            .edits
            .iter()
            .any(|edit| edit.path == "results.tex"
                && edit.after.contains(&format!("}}{{{SOURCE}}}."))));

        placement.start_utf16 = 0;
        assert!(plan(&mut state.clone(), &docs, "main.tex", Some(&placement)).is_err());
        placement.start_utf16 = selected.start_utf16;
        let mut different_note = state.clone();
        different_note.annotations.get_mut("id").unwrap().quote = "A short quote".into();
        assert!(plan(&mut different_note, &docs, "main.tex", Some(&placement)).is_err());

        for elsewhere in [
            r"\input{results.tex}".to_owned(),
            SOURCE.to_owned(),
            QUOTE.to_owned(),
            format!(r"\begin{{figure}}\caption{{{SOURCE}}}\end{{figure}}"),
            format!(
                r"\begin{{figure}}\caption{{{}}}\end{{figure}}",
                QUOTE.replace("shows", r"\emph{shows}")
            ),
        ] {
            fs::write(&sibling, &elsewhere).unwrap();
            let changed = local_documents(root, QUOTE).unwrap();
            assert!(
                candidate(&changed, &format!("{QUOTE}.")).unwrap().is_none(),
                "{elsewhere}"
            );
            assert_eq!(
                changed["results.tex"].file.revision,
                placement.expected_revision
            );
            assert!(
                plan(&mut state.clone(), &changed, "main.tex", Some(&placement)).is_err(),
                "{elsewhere}"
            );
            placement.suggested = false;
            let manual = plan(&mut state.clone(), &changed, "main.tex", Some(&placement)).unwrap();
            assert!(manual.edits.iter().any(|edit| edit.path == "results.tex"));
            placement.suggested = true;
        }
        fs::write(&sibling, "Independent result.").unwrap();
        fs::write(&path, format!("An edit. {body}")).unwrap();
        let changed = local_documents(root, QUOTE).unwrap();
        assert!(plan(&mut state, &changed, "main.tex", Some(&placement)).is_err());
        fs::write(root.join(".research/papertok-overleaf-access"), "readOnly").unwrap();
        assert!(local_documents(root, QUOTE).unwrap().is_empty());
    }

    #[test]
    fn declines_overly_broad_or_indistinguishable_choice() {
        assert!(choice("longer input", "too short").is_none());
        assert!(choice(
            &(0..5)
                .map(|i| format!("Run {i}. {SOURCE}.\n\n"))
                .collect::<String>(),
            QUOTE
        )
        .is_none());
        assert!(choice(&format!("{SOURCE}.\n\n{SOURCE}."), QUOTE).is_none());
    }
}
