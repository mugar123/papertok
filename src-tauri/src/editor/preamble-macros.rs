//! Bounded extraction of LaTeX preamble macro definitions for Reader passage conversion.
//!
//! The extractor is a static reader of untrusted text, not TeX. Whatever it cannot read with
//! certainty ends up as an opaque name or as `complete: false`, which only make the Reader
//! refuse a passage; a macro it returns must have the body the PDF uses.
use super::*;
use crate::agent::translation_units::ReaderNames;
use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::path::Component;
use std::rc::Rc;

const MAX_INCLUDE_DEPTH: usize = 8;
const MAX_FILES: usize = 128;
const MAX_TARGETS: usize = 512;
/// `lstat` calls spent resolving include targets, per extraction (the command holds a lock).
const MAX_PATH_CHECKS: usize = 16 * 1024;
const MAX_PREAMBLE_BYTES: usize = 512 * 1024;
const MAX_TOTAL_BYTES: usize = TEXT_LIMIT;
const MAX_MACROS: usize = 1024;
const MAX_OPAQUE: usize = 4096;
const MAX_MACRO_NAME_BYTES: usize = 64;
const MAX_MACRO_BODY_BYTES: usize = 400;
/// How far ahead a `\csname … \endcsname` or a braced name string is read.
const MAX_NAME_STRING_BYTES: usize = 256;
/// How far ahead an include argument is read (a valid path has at most 1,024 bytes).
const MAX_TARGET_ARG_BYTES: usize = 1100;
/// How far ahead the option and name lists of a package or class are read.
const MAX_PACKAGE_ARG_BYTES: usize = 4096;
const MAX_ENVIRONMENT_NAME_BYTES: usize = 128;

/// TeX primitives and control sequences that must not appear in extracted macro bodies.
const UNSAFE_COMMANDS: &[&str] = &[
    "makeatletter",
    "makeatother",
    "csname",
    "endcsname",
    "expandafter",
    "ifx",
    "ifnum",
    "ifdim",
    "ifmmode",
    "@ifnextchar",
    "@ifstar",
    "let",
    "def",
    "edef",
    "gdef",
    "xdef",
    "catcode",
    "write",
    "openin",
    "openout",
    "input",
    "include",
];

/// Core LaTeX commands that macro definitions must not overwrite.
const RESERVED_NAMES: &[&str] = &[
    "begin",
    "end",
    "section",
    "subsection",
    "subsubsection",
    "paragraph",
    "subparagraph",
    "cite",
    "citep",
    "citet",
    "ref",
    "eqref",
    "cref",
    "Cref",
    "autoref",
    "label",
    "footnote",
    "emph",
    "textbf",
    "textit",
    "texttt",
    "url",
    "href",
    "item",
    "par",
    "left",
    "right",
    "frac",
    "sqrt",
    "sum",
    "int",
    "prod",
    "text",
    "mathrm",
    "mathbf",
    "mathcal",
    "mathbb",
    "newcommand",
    "renewcommand",
    "providecommand",
    "def",
    "DeclareMathOperator",
    "theequation",
    "thesection",
    "thesubsection",
    "thefigure",
    "thetable",
    "figurename",
    "tablename",
    "baselinestretch",
    "arraystretch",
    "bibfont",
    "appendixname",
    "abstractname",
];

/// `new…` words that take no name.
const NOT_DEFINERS: &[&str] = &[
    "newline",
    "newpage",
    "newblock",
    "newcolumn",
    "newlinechar",
    "newpagestyle",
    "newgeometry",
];

/// Definers the prefix and suffix rules of `is_definer` do not cover.
const EXTRA_DEFINERS: &[&str] = &[
    "let",
    "futurelet",
    "glet",
    "letcs",
    "cslet",
    "csletcs",
    "patchcmd",
    "pretocmd",
    "apptocmd",
    "xpatchcmd",
    "xpretocmd",
    "xapptocmd",
];

/// Font commands a class declares with `\DeclareOldFontCommand` as article.cls does.
const OLD_FONT_COMMANDS: &[&str] = &["bf", "it", "rm", "sl", "tt", "sc", "sf"];

/// Definers whose name is a braced string instead of a control word.
const NAME_STRING_DEFINERS: &[&str] = &[
    "@namedef", "csdef", "csgdef", "csedef", "csxdef", "cslet", "csletcs", "csundef", "csgundef",
];

/// Words that may stand between a definer and the name it defines.
const NAME_PREFIXES: &[&str] = &[
    "expandafter",
    "global",
    "long",
    "protected",
    "outer",
    "noexpand",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PreambleMacro {
    pub args: u8,
    pub body: String,
}

pub(crate) type PreambleMacros = BTreeMap<String, PreambleMacro>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Preamble {
    /// Definitions the app can expand: argument-less and simple-argument macros.
    pub macros: PreambleMacros,
    /// Names the paper defines somewhere in a form the app cannot expand. Sorted, unique.
    pub opaque: Vec<String>,
    /// False when a bound was reached or a file could not be read, so a definition may
    /// have been missed.
    pub complete: bool,
    #[serde(default)]
    pub name_references: bool,
    /// True when completeness relies on private computed `\csname` definitions whose
    /// prefix isolation must also be verified against the proposed edits by the unit scan.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub computed_names: bool,
}

pub(super) fn chosen_root(root: &Path, root_file: Option<&str>) -> Result<Option<String>> {
    match fs::symlink_metadata(root) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err("The source folder must not be a symbolic link.".into());
        }
        Ok(metadata) if !metadata.is_dir() => {
            return Err("The source folder must be a directory.".into());
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
        Ok(_) => {}
    }

    let chosen = match root_file {
        Some(path) => Some(path.to_string()),
        None => {
            match fs::symlink_metadata(root.join(".research")) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err("Symbolic links cannot be edited or exported.".into());
                }
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.to_string()),
                Ok(_) => {}
            }
            match fs::symlink_metadata(root.join(".research/project.json")) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err("Symbolic links cannot be edited or exported.".into());
                }
                Ok(_) => selected_root(&project::read_manifest(root)?),
                Err(error) if error.kind() == ErrorKind::NotFound => None,
                Err(error) => return Err(error.to_string()),
            }
        }
    };
    Ok(chosen)
}

pub(super) fn extract(root: &Path, root_file: Option<&str>) -> Result<Option<Preamble>> {
    let Some(chosen) = chosen_root(root, root_file)? else {
        return Ok(None);
    };

    let root_path = match files::safe_file(root, &chosen) {
        Ok(path) => path,
        Err(_) if is_missing_relative_file(root, &chosen) => return Ok(None),
        Err(error) => return Err(error),
    };

    let scanner = scan_project(root, root_path, None);
    let computed_names = scanner.complete && !scanner.prefixes.is_empty();
    Ok(Some(Preamble {
        macros: scanner.macros,
        opaque: scanner.opaque.into_iter().collect(),
        complete: scanner.complete,
        name_references: scanner.name_references,
        computed_names,
    }))
}

pub(super) struct Dependencies {
    pub(super) names: ReaderNames,
    pub(super) literal: BTreeSet<PathBuf>,
    pub(super) prefixes: ComputedPrefixes,
    pub(super) root_preamble: String,
    computed: Vec<(String, String)>,
}

impl Dependencies {
    pub(super) fn may_compute(&self, path: &str) -> bool {
        if self.computed.is_empty() {
            return false;
        }
        let path = path.to_ascii_lowercase();
        self.computed.iter().any(|(prefix, suffix)| {
            if let Some((_, name)) = suffix.rsplit_once('/') {
                let file = path.rsplit('/').next().unwrap_or(&path);
                return name.is_empty() || file == name || file.strip_suffix(".tex") == Some(name);
            }
            let Some(rest) = path.strip_prefix(prefix) else {
                return false;
            };
            rest.ends_with(suffix)
                || rest
                    .strip_suffix(".tex")
                    .is_some_and(|stem| stem.ends_with(suffix))
        })
    }
}

/// Use the translation scanner's root boundary so a literal opener inside verbatim
/// cannot hide a dependency. A partial macro scan cannot establish independence.
pub(super) fn dependencies(root: &Path, document: &str, preamble: &str) -> Option<Dependencies> {
    let path = files::safe_file(root, document).ok()?;
    let mut scanner = scan_project(root, path.clone(), Some(preamble));
    scanner.visited.remove(&path);
    scanner.visited.extend(scanner.absent);
    if !scanner.complete || scanner.in_body {
        return None;
    }
    let mut dependencies = Dependencies {
        names: scanner.names,
        literal: scanner.visited,
        root_preamble: if scanner.prefixes.is_empty() {
            String::new()
        } else {
            preamble.to_owned()
        },
        prefixes: scanner.prefixes,
        computed: scanner.computed,
    };
    if !dependencies.computed.is_empty() {
        // A computed helper can itself define commands or load more files.
        let mut budget = MAX_TOTAL_BYTES.checked_sub(scanner.total_bytes)?;
        let mut remaining = MAX_FILES.checked_sub(scanner.files_read)?;
        for (index, entry) in walkdir::WalkDir::new(root)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.'))
            .enumerate()
        {
            if index >= MAX_PATH_CHECKS {
                return None;
            }
            let entry = entry.ok()?;
            if entry.file_type().is_dir() {
                continue;
            }
            let path = platform::slashed(entry.path().strip_prefix(root).ok()?)?;
            if dependencies.may_compute(&path) {
                remaining = remaining.checked_sub(1)?;
                let file = files::read(root, &path).ok()?;
                budget = budget.checked_sub(file.content.len())?;
                if file.content.contains('\\')
                    || !dependencies.prefixes.allows_source(&file.content, 0)
                {
                    return None;
                }
            }
        }
    }
    Some(dependencies)
}

fn scan_project<'a>(root: &'a Path, root_path: PathBuf, preamble: Option<&'a str>) -> Scanner<'a> {
    let first = scan_once(root, root_path.clone(), preamble, false);
    if !first.prefixes.is_empty() {
        // A failed proof must return precisely the partial answer at the first
        // unresolved definition, including any enclosing definition still open then.
        let retried = scan_once(root, root_path, preamble, true);
        if retried.complete {
            return retried;
        }
    }
    first
}

fn scan_once<'a>(
    root: &'a Path,
    root_path: PathBuf,
    preamble: Option<&'a str>,
    prove_prefixes: bool,
) -> Scanner<'a> {
    let mut scanner = Scanner {
        names: ReaderNames::default(),
        prove_prefixes,
        private_definitions: 0,
        prefixes: ComputedPrefixes::default(),
        sources: Vec::new(),
        root,
        preamble,
        visited: BTreeSet::new(),
        absent: BTreeSet::new(),
        computed: Vec::new(),
        targets: Default::default(),
        target_count: 0,
        path_checks: 0,
        aliases: BTreeMap::new(),
        hazards: BTreeMap::new(),
        named_by: BTreeMap::new(),
        copied_by: BTreeMap::new(),
        arities: BTreeMap::new(),
        lookahead: 0,
        rejudged: 0,
        bodies: BTreeMap::new(),
        stored_bytes: 0,
        edges: 0,
        include_aliases: BTreeMap::new(),
        expanders: BTreeSet::new(),
        lasting_opaque: BTreeSet::new(),
        lasting: false,
        files_read: 0,
        preamble_bytes: 0,
        total_bytes: 0,
        in_body: false,
        macros: PreambleMacros::new(),
        opaque: BTreeSet::new(),
        complete: true,
        name_references: false,
    };
    let root_context = FileContext {
        depth: 0,
        nested: false,
        imported: false,
        package: false,
    };
    scanner.scan_file(root_path, root_context, false);
    if scanner.complete && !scanner.prefixes.is_empty() {
        scanner.complete = !scanner.hazards.keys().any(|name| name.starts_with('\\'))
            && scanner
                .sources
                .iter()
                .all(|source| scanner.prefixes.allows_source(source, source.len()));
        scanner.macros.retain(|name, _| !name.starts_with('\\'));
        scanner.opaque.retain(|name| !name.starts_with('\\'));
    }
    scanner
}

const NAME_OPERATIONS: &[&str] = &[
    "fi",
    "else",
    "or",
    "csname",
    "endcsname",
    "expandafter",
    "noexpand",
    "string",
    "number",
    "romannumeral",
    "the",
    "meaning",
    "unexpanded",
    "detokenize",
    "expanded",
    "scantokens",
    "input",
    "endinput",
    "jobname",
    "lowercase",
    "uppercase",
    "relax",
    "newif",
    "newcounter",
    "newtheorem",
    "newenvironment",
];

fn proof_names() -> impl Iterator<Item = &'static str> {
    [
        RESERVED_NAMES,
        UNSAFE_COMMANDS,
        NOT_DEFINERS,
        EXTRA_DEFINERS,
        OLD_FONT_COMMANDS,
        NAME_STRING_DEFINERS,
        NAME_PREFIXES,
        EXPANDING_WORDS,
        INCLUDE_COMMANDS,
        REGISTER_DEFINERS,
        LATEX_DEFINERS,
        DOCUMENT_DEFINERS,
        NAME_OPERATIONS,
    ]
    .into_iter()
    .flatten()
    .copied()
}

fn escaped_at(before: &str) -> bool {
    before.bytes().rev().take_while(|&b| b == b'\\').count() % 2 == 1
}

fn statement_expansion(before: &str) -> bool {
    let trimmed = before.trim_ascii_end();
    let Some(prior) = trimmed.strip_suffix("\\expandafter") else {
        return false;
    };
    if token_blanks(&before[trimmed.len()..]).is_none() {
        return false;
    }
    let prior = prior.trim_ascii_end();
    prior
        .strip_suffix(['{', '}', ';'])
        .is_some_and(|s| !escaped_at(s))
}

struct LoopName<'a> {
    prefix: &'a str,
    words: &'a str,
    rest: &'a str,
}

// CommentStripper normalizes CRLF and preserves paragraph breaks.
fn token_blanks(text: &str) -> Option<&str> {
    let rest = text.trim_ascii_start();
    let blanks = &text[..text.len() - rest.len()];
    (!blanks
        .split_once('\n')
        .is_some_and(|(_, tail)| tail.contains('\n')))
    .then_some(rest)
}

fn computed_target<'a>(
    text: &'a str,
    i: usize,
    cmd_end: usize,
    end: usize,
) -> Option<LoopName<'a>> {
    if !matches!(&text[i + 1..cmd_end], "def" | "gdef" | "edef" | "xdef")
        || !statement_expansion(&text[..i])
        || !token_blanks(&text[end..])?.starts_with('{')
    {
        return None;
    }
    let target = token_blanks(text.get(cmd_end..end)?)?.strip_prefix("\\csname")?;
    loop_name(target).filter(|name| name.rest.is_empty())
}

// A run of letters followed exclusively by control words, up to the closing token.
// Ignore only the ASCII blanks TeX consumes after a control word.
fn loop_name(after_csname: &str) -> Option<LoopName<'_>> {
    let text = token_blanks(after_csname)?;
    let len = text.bytes().take_while(u8::is_ascii_alphabetic).count();
    if !(3..=MAX_MACRO_NAME_BYTES).contains(&len) {
        return None;
    }
    let mut at = len;
    while at <= MAX_NAME_STRING_BYTES && text.as_bytes().get(at) == Some(&b'\\') {
        let end = scan_cmd_end(text.as_bytes(), at + 1);
        let word = &text[at + 1..end];
        if word == "endcsname" && at > len {
            return Some(LoopName {
                prefix: &text[..len],
                words: &text[len..at],
                rest: &text[end..],
            });
        }
        if word.is_empty()
            || word.len() > MAX_MACRO_NAME_BYTES
            || !word.bytes().all(|b| b.is_ascii_alphabetic())
        {
            break;
        }
        at = text.len() - token_blanks(&text[end..])?.len();
    }
    None
}

#[derive(Default)]
pub(super) struct ComputedPrefixes {
    names: BTreeSet<String>,
    words: BTreeSet<String>,
    unsuitable: BTreeSet<String>,
    checked_bytes: usize,
}

impl ComputedPrefixes {
    pub(super) fn is_empty(&self) -> bool {
        self.names.is_empty()
    }

    fn excludes_substring(&self, text: &str) -> bool {
        self.names.iter().all(|p| !text.contains(p))
    }

    fn forbidden_word(&self, word: &str) -> bool {
        matches!(
            word,
            "lowercase" | "uppercase" | "catcode" | "aftergroup" | "afterassignment" | "UseName"
        ) || word.strip_prefix("if").is_some_and(|suffix| {
            !suffix.is_empty() && self.names.iter().any(|p| p.starts_with(suffix))
        })
    }

    // Only the literal start of a written name can exempt a substring. Check the
    // intervening raw bytes too, including comments, verbatim text and ordinary prose.
    fn raw_prefixes(&self, source: &str) -> bool {
        let mut rest = source;
        let mut unchecked = source;
        while let Some(at) = rest.find(['\\', '%']) {
            let token = &rest[at..];
            if token.starts_with('%') {
                rest = token.trim_start_matches(|c| c != '\n' && c != '\r');
                continue;
            }
            let end = scan_cmd_end(token.as_bytes(), 1);
            rest = &token[end..];
            match &token[1..end] {
                "" => rest = &rest[next_char_boundary(rest, 0)..],
                "begin" => {
                    if let Some(
                        env @ ("verbatim" | "verbatim*" | "Verbatim" | "lstlisting" | "minted"
                        | "comment"),
                    ) = environment_name(token, end)
                    {
                        let close = format!("\\end{{{env}}}");
                        rest = rest.split_once(&close).map_or("", |(_, tail)| tail);
                    }
                }
                "verb" => {
                    let body = rest.strip_prefix('*').unwrap_or(rest);
                    if let Some(delimiter) = body.chars().next() {
                        let after = &body[delimiter.len_utf8()..];
                        rest = after.split_once(delimiter).map_or("", |(_, tail)| tail);
                    }
                }
                "csname" => {
                    let mut literal = rest.trim_start();
                    while literal.starts_with('%') {
                        literal = literal
                            .trim_start_matches(|c| c != '\n' && c != '\r')
                            .trim_start();
                    }
                    if self.names.iter().any(|p| literal.starts_with(p)) {
                        if !self.excludes_substring(&unchecked[..unchecked.len() - literal.len()]) {
                            return false;
                        }
                        unchecked = &literal[1..];
                        rest = unchecked;
                    }
                }
                _ => {}
            }
        }
        self.excludes_substring(unchecked)
    }

    pub(super) fn allows_source(&mut self, source: &str, definitions_end: usize) -> bool {
        if self.is_empty() {
            return true;
        }
        // Charge every prefix's substring search against the scanner's lookahead budget.
        self.checked_bytes = self
            .checked_bytes
            .saturating_add(source.len().saturating_mul(self.names.len()));
        if self.checked_bytes > MAX_LOOKAHEAD_BYTES {
            return false;
        }
        if source.contains("^^")
            || !self.raw_prefixes(source)
            || source.match_indices('\\').any(|(i, _)| {
                let start = i + 1;
                self.forbidden_word(&source[start..scan_name_end(source.as_bytes(), start, false)])
            })
        {
            return false;
        }
        // A percent used as verbatim text can hide a later command from comment stripping.
        if source.contains('%')
            && (source.contains("verb")
                || source.contains("Verbatim")
                || source.contains("lst")
                || source.contains("minted"))
            && !self.allows_text(source, definitions_end)
        {
            return false;
        }
        if !source.contains(['%', '\r']) {
            return self.allows_text(source, definitions_end);
        }
        let mut stripped = String::with_capacity(source.len());
        let mut stripper = CommentStripper::new();
        let (scanned, remaining) = source.split_at(definitions_end);
        stripper.push_str(scanned, &mut stripped);
        let stripped_end = stripped.len();
        stripper.push_str(remaining, &mut stripped);
        self.allows_text(&stripped, stripped_end)
    }

    fn allows_text(&mut self, text: &str, definitions_end: usize) -> bool {
        let mut rest = text;
        let mut unchecked = rest;
        let mut expanded_command = None;
        let mut validated_target = None;
        while let Some(at) = rest.find('\\') {
            let command = &rest[at..];
            let end = scan_cmd_end(command.as_bytes(), 1);
            let word = &command[1..end];
            rest = &command[end..];
            let position = text.len() - command.len();
            let is_expanded_target = expanded_command == Some(position);
            if word == "expandafter" {
                let next = rest.trim_ascii_start();
                if next.starts_with('\\') {
                    let mut after = scan_cmd_end(next.as_bytes(), 1);
                    if after == 1 {
                        after = next_char_boundary(next, 1);
                    }
                    expanded_command = Some(text.len() - next[after..].trim_ascii_start().len());
                }
            }
            if word.is_empty() {
                rest = &rest[next_char_boundary(rest, 0)..];
                continue;
            }
            if word == "csname" {
                if is_expanded_target && validated_target.take() != Some(position) {
                    return false;
                }
                let Some(name) = loop_name(rest) else {
                    return false;
                };
                if !self.names.iter().any(|p| name.prefix.starts_with(p)) {
                    return false;
                }
                let literal = rest.trim_start();
                if !self.excludes_substring(&unchecked[..unchecked.len() - literal.len()]) {
                    return false;
                }
                unchecked = &literal[1..];
                for w in name.words.split('\\').skip(1).map(str::trim_end) {
                    if w.starts_with("if")
                        || proof_names().any(|name| name == w)
                        || self.unsuitable.contains(w)
                        || self.words.len() >= MAX_OPAQUE
                    {
                        return false;
                    }
                    self.words.insert(w.to_owned());
                }
                rest = name.rest;
                continue;
            }
            if self.forbidden_word(word)
                || matches!(
                    word,
                    "endcsname"
                        | "ExplSyntaxOn"
                        | "@nameuse"
                        | "@namedef"
                        | "@ifundefined"
                        | "ifincsname"
                        | "ifinlistcs"
                        | "ifinlistcslist"
                        | "letcs"
                )
                || word.starts_with("ifcs")
                || word.starts_with("cs")
            {
                return false;
            }
            // Version extraction also reads body files outside the preamble traversal.
            if is_definer(word) {
                let i = text.len() - command.len();
                if matches!(word, "newcounter" | "newtheorem")
                    || word.ends_with("environment")
                    || word.ends_with("DocumentEnvironment")
                {
                    let Some(name) =
                        environment_name(command, end + usize::from(rest.starts_with('*')))
                    else {
                        return false;
                    };
                    if word != "newcounter"
                        && (!self.forbid_suffix(name) || !self.forbid_suffix(&format!("end{name}")))
                    {
                        return false;
                    }
                    if matches!(word, "newcounter" | "newtheorem")
                        && !self.forbid_suffix(&format!("the{name}"))
                    {
                        return false;
                    }
                }
                let target = parse_defined_name(text, word, i + end, true);
                // In ordinary text an @ can end a shorter, all-letter target.
                if matches!(target.name, DefinedName::Ignored) {
                    let ordinary = parse_defined_name(text, word, i + end, false);
                    if !self.check_target(text, word, &ordinary) {
                        return false;
                    }
                }
                if matches!(target.name, DefinedName::Dynamic { .. }) {
                    if target.end >= definitions_end
                        || computed_target(text, i, i + end, target.end)
                            .is_none_or(|name| !self.names.contains(name.prefix))
                    {
                        return false;
                    }
                    validated_target = Some(text.len() - rest.trim_ascii_start().len());
                }
                if !self.check_target(text, word, &target) {
                    return false;
                }
            }
        }
        self.excludes_substring(unchecked)
    }

    // Keep every unsuitable definition, even when a later definition replaces it.
    fn check_target(&mut self, text: &str, cmd: &str, target: &ParsedName<'_>) -> bool {
        let name = match target.name {
            DefinedName::Word { name, .. } | DefinedName::Text(name) => name,
            // These targets take tokens from a call site and can become a suffix word.
            DefinedName::Parameter | DefinedName::FromUseSite | DefinedName::OpenCsname => {
                return false
            }
            _ => return true,
        };
        if matches!(
            name,
            "csname" | "endcsname" | "expandafter" | "def" | "gdef" | "edef" | "xdef"
        ) {
            return false;
        }
        if cmd == "newif" {
            if let Some(stem) = name.strip_prefix("if") {
                if !self.forbid_suffix(&format!("{stem}true"))
                    || !self.forbid_suffix(&format!("{stem}false"))
                {
                    return false;
                }
            }
        }
        let mut body = text[target.end..].trim_start();
        let plain = match definer_form(cmd) {
            DefinerForm::Latex
                if matches!(cmd, "newcommand" | "renewcommand" | "providecommand") =>
            {
                body = body.strip_prefix("[0]").unwrap_or(body).trim_start();
                true
            }
            DefinerForm::Document => {
                if let Some(rest) = body.strip_prefix("{}") {
                    body = rest.trim_start();
                    true
                } else {
                    false
                }
            }
            _ => matches!(cmd, "def" | "gdef" | "edef" | "xdef"),
        };
        if plain
            && body.strip_prefix('{').is_some_and(|b| {
                b.trim_start_matches(|c: char| c.is_ascii_alphanumeric())
                    .starts_with('}')
            })
        {
            return true;
        }
        self.forbid_suffix(name)
    }

    fn forbid_suffix(&mut self, name: &str) -> bool {
        if self.words.contains(name) || self.unsuitable.len() >= MAX_OPAQUE {
            return false;
        }
        self.unsuitable.insert(name.to_owned());
        true
    }
}

fn is_valid_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.contains('\\')
        && !path.contains('\0')
        && Path::new(path).components().all(|part| {
            matches!(part, Component::Normal(name) if !name.to_string_lossy().starts_with('.'))
        })
}

fn is_missing_relative_file(root: &Path, path: &str) -> bool {
    let mut checks = 0;
    is_valid_relative_path(path)
        && matches!(
            check_candidate(root, path, &mut checks, false),
            TargetFile::Missing | TargetFile::MissingDirectory
        )
}

enum TargetFile {
    Found(PathBuf),
    Missing,
    /// A directory on the way is missing, so every name in it is missing too.
    MissingDirectory,
    Unreadable,
}

/// What an include target resolved to, remembered so that it costs no I/O again.
#[derive(Clone, Copy)]
enum Resolved {
    Read,
    Missing,
    Unreadable,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TargetKind {
    Tex = 0,
    Package = 1,
    Class = 2,
}

/// One walk from the root with `lstat` on each component; `files::safe_file` confirms a hit.
/// Each `lstat`, including those of `files::safe_file`, is charged to `checks`; past
/// `MAX_PATH_CHECKS` the target counts as unreadable.
fn check_candidate(
    root: &Path,
    candidate: &str,
    checks: &mut usize,
    dependency: bool,
) -> TargetFile {
    if !is_valid_relative_path(candidate) {
        return TargetFile::Unreadable;
    }
    let components: Vec<_> = Path::new(candidate).components().collect();
    let mut current = root.to_path_buf();
    let mut last = None;
    for (index, component) in components.iter().enumerate() {
        if *checks >= MAX_PATH_CHECKS {
            return TargetFile::Unreadable;
        }
        *checks += 1;
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return TargetFile::Unreadable,
            Ok(meta) => last = Some(meta.file_type()),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return if index + 1 < components.len() {
                    TargetFile::MissingDirectory
                } else {
                    TargetFile::Missing
                };
            }
            Err(_) => return TargetFile::Unreadable,
        }
    }
    match last {
        Some(kind) if kind.is_file() => {
            *checks += components.len() + 1;
            if *checks > MAX_PATH_CHECKS {
                return TargetFile::Unreadable;
            }
            files::safe_file(root, candidate).map_or(TargetFile::Unreadable, TargetFile::Found)
        }
        Some(kind) if kind.is_dir() && !dependency => TargetFile::Missing,
        _ => TargetFile::Unreadable,
    }
}

/// `\import{dir}{file}` and `\subimport{dir}{file}` resolve to `dir/file` from the root.
/// Returns the target and whether it names a directory.
fn import_target(dir: &str, file: &str) -> (String, bool) {
    let file = file.trim();
    let mut dir = dir.trim();
    if dir.starts_with('/') {
        return (format!("{dir}/{file}"), true);
    }
    while let Some(rest) = dir.strip_prefix("./") {
        dir = rest;
    }
    let dir = dir.trim_end_matches('/');
    if dir.is_empty() || dir == "." {
        (file.to_string(), false)
    } else {
        (format!("{dir}/{file}"), true)
    }
}

#[derive(Clone, Copy)]
struct FileContext {
    depth: usize,
    /// Reached from a nested place: nothing defined in the file is accepted.
    nested: bool,
    /// Reached through `\import` with a directory: its own includes resolve elsewhere.
    imported: bool,
    /// A local `.sty` or `.cls` file (section D of the rules): set by `scan_file`.
    package: bool,
}

#[derive(Clone, Copy)]
enum BodyForm {
    Plain,
    MathOperator {
        starred: bool,
    },
    /// Read only to learn whether the body holds a definer; never accepted.
    Opaque {
        provide: bool,
    },
}

/// A top-level definition whose body the main scan is reading.
struct Pending {
    form: BodyForm,
    name: String,
    args: u8,
    body_open: usize,
    started: bool,
    contains_definer: bool,
}

impl Pending {
    /// The definer whose rules `record_definition` applies to this definition.
    fn cmd(&self) -> &'static str {
        match self.form {
            BodyForm::Opaque { provide: true } => "providecommand",
            _ => "def",
        }
    }
}

#[derive(Default)]
struct FileState {
    brace_depth: usize,
    brackets: usize,
    groups: usize,
    conditionals: usize,
    environments: Vec<String>,
    after_endinput: bool,
    at_letter: bool,
    preamble_cursor: usize,
    /// End of the last definition header read ahead; definers before it are inside it.
    header_end: usize,
    pending: Option<Pending>,
    no_more_open_brace: bool,
    unclosed_bracket: bool,
    unclosed_group: bool,
    /// Definition bodies the scan is inside, innermost last; at most one waits unarmed.
    watches: Vec<Watch>,
    /// For each open brace group, whether it may be an argument (see `may_be_argument`).
    argument_groups: Vec<bool>,
    /// How many of them may be.
    open_arguments: usize,
    /// Bodies expanded into a name defined through `\expandafter` (R90b), as the name and
    /// the body's byte range: the body's mention of that name is not a use. Only the open
    /// ones are kept, innermost last, so the list is as deep as the brace groups.
    own_bodies: Vec<(String, std::ops::Range<usize>)>,
}

impl FileState {
    /// Drops the expanded bodies that end before `at`.
    fn close_own_bodies(&mut self, at: usize) {
        while self
            .own_bodies
            .last()
            .is_some_and(|(_, body)| body.end <= at)
        {
            self.own_bodies.pop();
        }
    }

    fn at_top_level(&self, nested: bool, at: usize) -> bool {
        !nested
            && self.brace_depth == 0
            && self.brackets == 0
            && self.groups == 0
            && self.conditionals == 0
            && self.environments.is_empty()
            && !self.after_endinput
            && self.pending.is_none()
            && at >= self.header_end
    }

    /// Groups, conditionals, environments and `\makeatletter`, counted at brace depth 0.
    /// `test` when `cmd` is an etoolbox test the paper did not define itself.
    fn track(&mut self, text: &str, cmd: &str, cmd_end: usize, test: bool) {
        if cmd == "makeatother" {
            self.at_letter = false;
        }
        if self.brace_depth != 0 {
            return;
        }
        match cmd {
            "begingroup" | "bgroup" => self.groups += 1,
            "endgroup" | "egroup" => self.groups = self.groups.saturating_sub(1),
            "fi" => self.conditionals = self.conditionals.saturating_sub(1),
            "endinput" => self.after_endinput = true,
            "makeatletter" => {
                if self.groups == 0 && self.conditionals == 0 && self.environments.is_empty() {
                    self.at_letter = true;
                }
            }
            // An unreadable name never matches an `\end`, so the rest of the file stays nested.
            "begin" => self.environments.push(
                environment_name(text, cmd_end)
                    .unwrap_or_default()
                    .to_string(),
            ),
            "end" => {
                if let Some(name) = environment_name(text, cmd_end) {
                    if self.environments.last().is_some_and(|top| top == name) {
                        self.environments.pop();
                    }
                }
            }
            _ => {
                if cmd.starts_with("if")
                    && text.as_bytes().get(skip_ws(text, cmd_end)) != Some(&b'{')
                    && !(test && tested_names_then_brace(text, cmd_end))
                {
                    self.conditionals += 1;
                }
            }
        }
    }

    fn open_brace(&mut self, text: &str, at: usize) {
        let argument = may_be_argument(text, at);
        self.argument_groups.push(argument);
        self.open_arguments += usize::from(argument);
        if let Some(pending) = self.pending.as_mut() {
            if !pending.started
                && at == pending.body_open
                && self.brace_depth == 0
                && self.brackets == 0
            {
                pending.started = true;
            }
        }
        // A body the scan went past (a definer read beyond it) is never entered.
        while self
            .watches
            .last()
            .is_some_and(|watch| !watch.armed && watch.body_open < at)
        {
            self.watches.pop();
        }
        if let Some(watch) = self.watches.last_mut() {
            if !watch.armed && watch.body_open == at {
                watch.armed = true;
                watch.depth = self.brace_depth;
            }
        }
        self.brace_depth += 1;
    }

    /// Whether what is defined here may be defined again later than the definitions after
    /// it: in a definition body, or inside any brace group that may be an argument (of a
    /// hook, an environment, any command) or a token list. Only bare groups run where they
    /// stand.
    fn deferred(&self) -> bool {
        self.innermost_body().is_some() || self.open_arguments > 0
    }

    /// The innermost definition whose body the scan is inside.
    fn innermost_body(&self) -> Option<&Watch> {
        let mut open = self.watches.iter().rev().take(2);
        open.find(|watch| watch.armed)
    }

    /// Reads a definer's header from `name_end` to its body. A read that fails to the end of
    /// the file is latched and every read moves `header_end`, so the scan stays linear.
    fn read_header(&mut self, text: &str, form: DefinerForm, name_end: usize) -> Header {
        let bytes = text.as_bytes();
        let mut header = Header {
            body: HeaderBody::Unreadable,
            args: Some(0),
            takes_args: false,
            default: false,
            default_text: None,
            simple: false,
            mandatory: None,
            optional: true,
        };
        match form {
            DefinerForm::Let => header.body = HeaderBody::Missing,
            DefinerForm::Other => {
                let at = skip_ws(text, name_end);
                header.body = if bytes.get(at) == Some(&b'{') {
                    HeaderBody::Group(at)
                } else {
                    HeaderBody::Missing
                };
            }
            DefinerForm::Def => {
                if self.no_more_open_brace {
                    return header;
                }
                let Some(open) = find_unescaped_brace(text, name_end) else {
                    self.no_more_open_brace = true;
                    self.header_end = text.len();
                    return header;
                };
                self.header_end = self.header_end.max(open);
                if bytes[open] == b'}' {
                    header.body = HeaderBody::EndsGroup;
                    return header;
                }
                // TeX skips blanks after the name; a blank before the brace is a delimiter.
                let params = text[name_end..open].trim_start();
                header.args = parse_simple_def_params(params);
                header.takes_args = !params.is_empty();
                header.mandatory = Some(params.matches('#').count().min(9) as u8);
                header.simple = header.args.is_some();
                header.optional = false;
                header.body = HeaderBody::Group(open);
            }
            DefinerForm::Latex => {
                let mut at = skip_ws(text, name_end);
                if bytes.get(at) == Some(&b'[') {
                    let Some(close) = self.bracket(text, at) else {
                        return header;
                    };
                    match text[at + 1..close - 1].trim().as_bytes() {
                        [digit] if digit.is_ascii_digit() => header.args = Some(digit - b'0'),
                        _ => return header,
                    }
                    header.takes_args = header.args != Some(0);
                    at = skip_ws(text, close);
                    if bytes.get(at) == Some(&b'[') {
                        let Some(close) = self.bracket(text, at) else {
                            return header;
                        };
                        header.default = true;
                        header.default_text = Some((at + 1, close - 1));
                        at = skip_ws(text, close);
                    }
                }
                header.body = match bytes.get(at) {
                    Some(b'{') => HeaderBody::Group(at),
                    Some(b'}') => HeaderBody::EndsGroup,
                    Some(b'\\') => {
                        let word_end = scan_cmd_end(bytes, at + 1);
                        let end = if word_end > at + 1 {
                            word_end
                        } else {
                            next_char_boundary(text, at + 1)
                        };
                        HeaderBody::Token(at, end)
                    }
                    Some(_) => HeaderBody::Token(at, next_char_boundary(text, at)),
                    None => HeaderBody::Unreadable,
                };
                if let HeaderBody::Token(_, end) = header.body {
                    self.header_end = self.header_end.max(end);
                }
                if let Some(args) = header.args {
                    header.mandatory = Some(args - u8::from(header.default && args > 0));
                    header.optional = header.default;
                    header.simple = true;
                }
            }
            DefinerForm::Document => {
                let at = skip_ws(text, name_end);
                if bytes.get(at) != Some(&b'{') || self.unclosed_group {
                    return header;
                }
                let Some(close) = group_end(text, at, usize::MAX) else {
                    self.unclosed_group = true;
                    self.header_end = text.len();
                    return header;
                };
                self.header_end = self.header_end.max(close);
                header.args = None;
                let spec = &text[at + 1..close - 1];
                header.takes_args = !spec.trim().is_empty();
                let (mandatory, optional) = xparse_arity(spec);
                header.mandatory = Some(mandatory);
                header.optional = optional;
                header.simple = spec
                    .bytes()
                    .all(|byte| byte == b'm' || byte.is_ascii_whitespace());
                let open = skip_ws(text, close);
                if bytes.get(open) == Some(&b'{') {
                    header.body = HeaderBody::Group(open);
                }
            }
        }
        if let HeaderBody::Group(open) = header.body {
            self.header_end = self.header_end.max(open);
        }
        header
    }

    /// An optional argument read to its end, latched when it never closes.
    fn bracket(&mut self, text: &str, at: usize) -> Option<usize> {
        if self.unclosed_bracket {
            return None;
        }
        let close = bracket_end(text, at, usize::MAX);
        match close {
            Some(close) => self.header_end = self.header_end.max(close),
            None => {
                self.unclosed_bracket = true;
                self.header_end = text.len();
            }
        }
        close
    }

    /// Returns the pending definition whose body this brace closes.
    fn close_brace(&mut self) -> Option<Pending> {
        if self.brace_depth == 0 {
            return None;
        }
        self.brace_depth -= 1;
        if self.argument_groups.pop() == Some(true) {
            self.open_arguments -= 1;
        }
        while self
            .watches
            .last()
            .is_some_and(|watch| watch.armed && watch.depth == self.brace_depth)
        {
            self.watches.pop();
        }
        if self.brace_depth == 0 && self.pending.as_ref().is_some_and(|p| p.started) {
            self.pending.take()
        } else {
            None
        }
    }
}

/// Hops followed through an alias of an alias before giving up on reading it.
const MAX_ALIAS_HOPS: u8 = 4;
/// Definition bodies followed at once; a deeper one is treated as holding anything.
const MAX_WATCHED_BODIES: usize = 64;
/// Recorded pairs of a control word and a body that names it.
const MAX_EDGES: usize = 128 * 1024;
/// Bytes read ahead as the arguments of hazard calls, per extraction.
const MAX_LOOKAHEAD_BYTES: usize = 32 * 1024 * 1024;
/// Body text kept for judging calls later, per extraction.
const MAX_STORED_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Stored body text scanned again when a name it calls turns out to be a hazard, per
/// extraction.
const MAX_REJUDGED_BYTES: usize = 2 * MAX_TOTAL_BYTES;
/// Words that make the tokens after them stand for something else.
const EXPANDING_WORDS: &[&str] = &["expandafter", "csname", "noexpand"];

/// A command's body, with what its file says about names in it.
struct StoredBody {
    text: String,
    package: bool,
    at_letter: bool,
}

/// Why using a command hides what TeX defines or reads.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Hazard {
    /// A definer followed directly by a parameter: the name is an argument of the call.
    defines: bool,
    /// Anything else, including an include built from a parameter: the use cannot be judged.
    strict: bool,
}

impl Hazard {
    const DEFINES: Hazard = Hazard {
        defines: true,
        strict: false,
    };
    const STRICT: Hazard = Hazard {
        defines: false,
        strict: true,
    };

    fn union(self, other: Hazard) -> Hazard {
        Hazard {
            defines: self.defines || other.defines,
            strict: self.strict || other.strict,
        }
    }

    fn covers(self, other: Hazard) -> bool {
        self.union(other) == self
    }
}

/// The arguments a command takes: `mandatory` ones, and whether an optional bracket argument
/// may come first.
#[derive(Clone)]
struct Arity {
    mandatory: Option<u8>,
    optional: bool,
    /// The header is simple (see `Header::simple`), so a use can be read with certainty.
    simple: bool,
    /// The text an omitted optional argument stands for.
    default: Option<Rc<str>>,
}

impl Arity {
    const UNKNOWN: Arity = Arity {
        mandatory: None,
        optional: true,
        simple: false,
        default: None,
    };
}
/// Commands that read a `.tex` file.
const INCLUDE_COMMANDS: &[&str] = &[
    "input",
    "include",
    "subfile",
    "InputIfFileExists",
    "import",
    "subimport",
];

/// A name the paper made into a definer.
#[derive(Clone, Copy)]
enum Alias {
    /// Defined at top level as exactly a definer the extractor parses: read as that definer.
    Parsed {
        cmd: &'static str,
        starred: bool,
        hops: u8,
    },
    /// Anything else, including an alias redefined in a nested place: what it defines is
    /// opaque. `parse_as` is the known definer whose syntax its uses follow.
    Opaque { parse_as: Option<&'static str> },
}

impl Alias {
    fn parse_as(self) -> Option<&'static str> {
        match self {
            Alias::Parsed { cmd, .. } => Some(cmd),
            Alias::Opaque { parse_as } => parse_as,
        }
    }
}

/// A definition whose body is being read: a definer in it that finds no name takes the name
/// from the use site, and a dynamic definition or include in a package is hidden behind it.
struct Watch {
    name: String,
    /// Where the body's opening brace is, as the header reader located it.
    body_open: usize,
    /// Brace depth outside the body, set when the scan enters it.
    depth: usize,
    armed: bool,
    /// The definition takes arguments, so a name at its use site may be one of them.
    takes_args: bool,
}

/// How a definer's header leads to its body.
#[derive(Clone, Copy, PartialEq, Eq)]
enum DefinerForm {
    /// `\let`-like: a token, no body.
    Let,
    /// `\def`-like: a parameter text up to the first brace.
    Def,
    /// `\newcommand`-like: `[n]`, `[default]`, then a group or a single token.
    Latex,
    /// `\NewDocumentCommand`-like: an argument specification group, then the body group.
    Document,
    /// Anything else: a body only when a group follows at once.
    Other,
}

const REGISTER_DEFINERS: &[&str] = &[
    "chardef",
    "mathchardef",
    "countdef",
    "dimendef",
    "skipdef",
    "muskipdef",
    "toksdef",
];
const LATEX_DEFINERS: &[&str] = &[
    "newcommand",
    "renewcommand",
    "providecommand",
    "DeclareRobustCommand",
    "DeclareMathOperator",
    "newrobustcmd",
    "renewrobustcmd",
    "providerobustcmd",
    "newcommandx",
    "renewcommandx",
    "providecommandx",
];
const DOCUMENT_DEFINERS: &[&str] = &[
    "NewDocumentCommand",
    "RenewDocumentCommand",
    "ProvideDocumentCommand",
    "DeclareDocumentCommand",
    "NewExpandableDocumentCommand",
    "RenewExpandableDocumentCommand",
    "ProvideExpandableDocumentCommand",
    "DeclareExpandableDocumentCommand",
];

fn definer_form(cmd: &str) -> DefinerForm {
    if is_let_definer(cmd) || REGISTER_DEFINERS.contains(&cmd) {
        DefinerForm::Let
    } else if LATEX_DEFINERS.contains(&cmd) {
        DefinerForm::Latex
    } else if DOCUMENT_DEFINERS.contains(&cmd) {
        DefinerForm::Document
    } else if cmd.ends_with("def") {
        DefinerForm::Def
    } else {
        DefinerForm::Other
    }
}

enum HeaderBody {
    Group(usize),
    /// A single unbraced token, `start..end`.
    Token(usize, usize),
    /// The definer takes no body.
    Missing,
    /// The header runs into the closing brace of the enclosing group.
    EndsGroup,
    /// The body could not be located.
    Unreadable,
}

struct Header {
    body: HeaderBody,
    /// Simple argument count; `None` for a parameter text the Reader cannot expand.
    args: Option<u8>,
    takes_args: bool,
    /// An optional default argument.
    default: bool,
    /// Where the default's text is, inside its brackets.
    default_text: Option<(usize, usize)>,
    /// `[n]` with at most one default, an undelimited `#1…#n`, or only `m` arguments: a
    /// use's arguments can be read with certainty.
    simple: bool,
    /// Mandatory arguments a use reads; `None` when the header does not say.
    mandatory: Option<u8>,
    /// An optional bracket argument may come first.
    optional: bool,
}

/// A known definer word, for parsing the uses of an alias of it.
fn static_definer(word: &str) -> Option<&'static str> {
    parsed_definer(word).or_else(|| {
        NAME_STRING_DEFINERS
            .iter()
            .chain(EXTRA_DEFINERS)
            .find(|definer| **definer == word)
            .copied()
    })
}

/// Definers that make a name equal to a token instead of giving it a body.
fn is_let_definer(cmd: &str) -> bool {
    matches!(
        cmd,
        "let"
            | "futurelet"
            | "glet"
            | "cslet"
            | "csletcs"
            | "letcs"
            | "undef"
            | "csundef"
            | "csgundef"
    )
}

/// The definers whose definitions can be accepted into `macros`.
fn parsed_definer(word: &str) -> Option<&'static str> {
    [
        "newcommand",
        "renewcommand",
        "providecommand",
        "DeclareMathOperator",
        "def",
    ]
    .into_iter()
    .find(|definer| *definer == word)
}

struct Scanner<'a> {
    names: ReaderNames,
    prove_prefixes: bool,
    private_definitions: usize,
    prefixes: ComputedPrefixes,
    /// A later input may define a computed name that collides with an earlier file.
    /// The file reader charges all of this text to MAX_TOTAL_BYTES.
    sources: Vec<String>,
    preamble: Option<&'a str>,
    root: &'a Path,
    visited: BTreeSet<PathBuf>,
    absent: BTreeSet<PathBuf>,
    computed: Vec<(String, String)>,
    targets: [BTreeMap<String, Resolved>; 3],
    target_count: usize,
    path_checks: usize,
    /// Names the paper made into definers (`\newcommand{\nc}{\newcommand}`, `\let\nc\def`).
    aliases: BTreeMap<String, Alias>,
    /// Commands whose use hides what TeX defines or reads: from local packages, those whose
    /// bodies hold a dynamic definition, an include built from a parameter or another hazard;
    /// anywhere, aliases whose use cannot be read.
    hazards: BTreeMap<String, Hazard>,
    /// For each control word, the commands whose bodies name it.
    named_by: BTreeMap<String, BTreeSet<String>>,
    /// For each command, its copies and the bodies that enclose its definition.
    copied_by: BTreeMap<String, BTreeSet<String>>,
    edges: usize,
    /// The arguments each command takes, as its header declared them.
    arities: BTreeMap<String, Arity>,
    /// Bytes read ahead as call arguments, per extraction.
    lookahead: usize,
    /// Stored body bytes scanned again, per extraction.
    rejudged: usize,
    /// The text of each command's body, kept to judge its calls of a command that becomes a
    /// hazard after the body was read.
    bodies: BTreeMap<String, StoredBody>,
    stored_bytes: usize,
    /// Copies of include commands (`\let\inc\input`), by the command they copy.
    include_aliases: BTreeMap<String, &'static str>,
    /// Copies of `\expandafter` (`\let\ea\expandafter`).
    expanders: BTreeSet<String>,
    /// Opaque names a body, hook or helper may define again later than any definition the
    /// scan reads after it: never accepted again.
    lasting_opaque: BTreeSet<String>,
    /// Whether the definition being recorded is of that kind.
    lasting: bool,
    files_read: usize,
    preamble_bytes: usize,
    total_bytes: usize,
    in_body: bool,
    macros: PreambleMacros,
    opaque: BTreeSet<String>,
    complete: bool,
    name_references: bool,
}

impl<'a> Scanner<'a> {
    fn charge_preamble(&mut self, bytes: usize) -> bool {
        self.preamble_bytes = self.preamble_bytes.saturating_add(bytes);
        if self.preamble_bytes > MAX_PREAMBLE_BYTES {
            self.complete = false;
            return false;
        }
        true
    }

    fn exceeds_preamble(&self, delta: usize) -> bool {
        !self.in_body && self.preamble_bytes.saturating_add(delta) > MAX_PREAMBLE_BYTES
    }

    fn read_stripped(&mut self, path: &Path) -> Option<String> {
        let remaining = MAX_TOTAL_BYTES.saturating_sub(self.total_bytes);
        let source;
        let raw = if let Some(prefix) = self.preamble.filter(|_| self.files_read == 1) {
            prefix
        } else {
            let Ok(bytes) = files::read_bytes(path, remaining as u64) else {
                self.complete = false;
                return None;
            };
            let Ok(content) = String::from_utf8(bytes) else {
                self.complete = false;
                return None;
            };
            source = content;
            &source
        };
        if raw.len() > remaining {
            self.complete = false;
            return None;
        }
        let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let mut out = String::with_capacity(text.len());
        let mut stripper = CommentStripper::new();
        stripper.push_str(text, &mut out);
        // A later bound can stop definition parsing before an opaque wrapper's body.
        if self.preamble.is_none() && !self.name_references {
            self.name_references = contains_name_reference(&out);
        }
        if raw.contains('\0') {
            self.complete = false;
            return None;
        }
        self.total_bytes += raw.len();
        if self.prove_prefixes {
            self.sources.push(raw.to_owned());
        }
        Some(out)
    }

    /// Reads one include target; returns whether `@` is still a letter after it.
    fn follow(
        &mut self,
        raw: &str,
        kind: TargetKind,
        child: FileContext,
        at_letter: bool,
        required: bool,
    ) -> bool {
        let mut target = raw.trim();
        // `\input{"defs"}`: the quotes are not part of the name.
        if let Some(inner) = target
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
        {
            target = inner.trim();
        }
        if target.contains('"') {
            self.complete = false;
            return at_letter;
        }
        while let Some(rest) = target.strip_prefix("./") {
            target = rest;
        }
        if !self.complete || target.is_empty() {
            return at_letter;
        }
        let required = required
            && Path::new(target)
                .extension()
                .is_none_or(|ext| ext.eq_ignore_ascii_case("tex"));
        let memo = kind as usize;
        match self.targets[memo].get(target) {
            Some(Resolved::Read) => return at_letter,
            Some(Resolved::Missing) => {
                self.complete &= !required;
                return at_letter;
            }
            Some(Resolved::Unreadable) => {
                self.complete = false;
                return at_letter;
            }
            None => {}
        }
        if self.target_count >= MAX_TARGETS {
            self.complete = false;
            return at_letter;
        }
        self.target_count += 1;
        let outcome = self.resolve(target, kind);
        let remembered = match outcome {
            TargetFile::Found(_) => Resolved::Read,
            TargetFile::Missing | TargetFile::MissingDirectory => Resolved::Missing,
            TargetFile::Unreadable => Resolved::Unreadable,
        };
        self.targets[memo].insert(target.to_string(), remembered);
        match outcome {
            TargetFile::Found(path) => {
                if self.visited.contains(&path) {
                    return at_letter;
                }
                if child.depth > MAX_INCLUDE_DEPTH || self.files_read >= MAX_FILES {
                    self.complete = false;
                    return at_letter;
                }
                self.scan_file(path, child, at_letter)
            }
            TargetFile::Missing | TargetFile::MissingDirectory => {
                self.complete &= !required;
                at_letter
            }
            TargetFile::Unreadable => {
                self.complete = false;
                at_letter
            }
        }
    }

    /// `\input{name}` tries `name.tex` before `name`, as TeX does.
    fn resolve(&mut self, target: &str, kind: TargetKind) -> TargetFile {
        let candidates = match kind {
            TargetKind::Tex => vec![format!("{target}.tex"), target.to_string()],
            TargetKind::Package => vec![format!("{target}.sty")],
            TargetKind::Class => vec![format!("{target}.cls")],
        };
        for candidate in candidates {
            let joined = self.root.join(&candidate);
            if self.visited.contains(&joined) {
                return TargetFile::Found(joined);
            }
            match check_candidate(
                self.root,
                &candidate,
                &mut self.path_checks,
                self.preamble.is_some(),
            ) {
                TargetFile::MissingDirectory if self.preamble.is_none() => {
                    return TargetFile::Missing
                }
                TargetFile::Missing | TargetFile::MissingDirectory => {
                    // Recovery can see a dependency that existed at import and was deleted.
                    if self.preamble.is_some() {
                        self.absent.insert(joined);
                    }
                }
                other => return other,
            }
        }
        TargetFile::Missing
    }

    /// Scans one file; returns whether `@` is still a letter at its end, for the includer.
    fn scan_file(&mut self, resolved: PathBuf, ctx: FileContext, at_letter: bool) -> bool {
        if !self.complete || !self.visited.insert(resolved.clone()) {
            return at_letter;
        }
        self.files_read += 1;
        let package = matches!(
            resolved.extension().and_then(|ext| ext.to_str()),
            Some("sty" | "cls")
        );
        let ctx = FileContext { package, ..ctx };
        let Some(text) = self.read_stripped(&resolved) else {
            return at_letter;
        };

        if ctx.depth > 0
            && self.preamble.is_some()
            && !crate::agent::translation_units::reader_dependency(&text, &mut self.names)
        {
            self.complete = false;
            return at_letter;
        }
        let mut state = FileState {
            at_letter: at_letter || package,
            ..FileState::default()
        };
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() && self.complete {
            if self.exceeds_preamble(i - state.preamble_cursor) {
                self.complete = false;
                break;
            }
            if state
                .pending
                .as_ref()
                .is_some_and(|p| !p.started && i > p.body_open)
            {
                if let Some(pending) = state.pending.take() {
                    self.lasting = false;
                    self.record_definition(pending.cmd(), &pending.name, None);
                }
            }
            i = match bytes[i] {
                b'\\' => self.control_sequence(&text, i, ctx, &mut state),
                b'{' => {
                    state.open_brace(&text, i);
                    i + 1
                }
                b'}' => {
                    self.store_body(&text, i, ctx.package, &state);
                    if let Some(pending) = state.close_brace() {
                        self.close_definition(&text, i, pending);
                    }
                    i + 1
                }
                b'[' if state.brace_depth == 0 => {
                    state.brackets += 1;
                    i + 1
                }
                b']' if state.brace_depth == 0 => {
                    state.brackets = state.brackets.saturating_sub(1);
                    i + 1
                }
                _ => i + 1,
            };
        }
        if let Some(pending) = state.pending.take() {
            self.lasting = false;
            self.record_definition(pending.cmd(), &pending.name, None);
        }
        if self.complete && !self.in_body {
            let _ = self.charge_preamble(bytes.len() - state.preamble_cursor);
        }
        if package {
            at_letter
        } else {
            state.at_letter
        }
    }

    fn control_sequence(
        &mut self,
        text: &str,
        i: usize,
        ctx: FileContext,
        state: &mut FileState,
    ) -> usize {
        let bytes = text.as_bytes();
        match bytes.get(i + 1) {
            None => return i + 1,
            Some(&next) if !is_cmd_byte(next) => return i + 2,
            _ => {}
        }
        let cmd_end = scan_cmd_end(bytes, i + 1);
        let cmd = &text[i + 1..cmd_end];
        // `\string\gdef` is the characters of the word, not the command.
        let before = text[..i].trim_end();
        if before.ends_with("\\string") && !before[..before.len() - 7].ends_with('\\') {
            return cmd_end;
        }
        if cmd == "@nameuse"
            && self.preamble.is_some()
            && crate::agent::translation_units::named_read(text, cmd_end)
        {
            self.complete = false;
            return cmd_end;
        }
        if let Some(next) = self.named(text, i, cmd_end, ctx, state) {
            return next;
        }
        if !self.in_body {
            if cmd == "begin" {
                if let Some(after_doc) = match_document_arg(text, cmd_end) {
                    if self.charge_preamble(i - state.preamble_cursor) {
                        self.in_body = true;
                    }
                    return after_doc;
                }
            }
            let test = is_etoolbox_test(cmd)
                && !self.opaque.contains(cmd)
                && !self.macros.contains_key(cmd);
            state.track(text, cmd, cmd_end, test);
        }
        if let Some(next) = self.include(text, i, cmd_end, ctx, state) {
            return next;
        }
        if is_definer(cmd) || self.aliases.contains_key(cmd) {
            return self.definer(text, i, cmd_end, ctx, state);
        }
        cmd_end
    }

    fn computed_input(&mut self, target: &str, kind: TargetKind) {
        if self.computed.len() >= MAX_TARGETS {
            self.complete = false;
            return;
        }
        let target = target.trim().trim_matches('"');
        let target = target
            .split('/')
            .filter(|part| !matches!(*part, "." | ""))
            .collect::<Vec<_>>()
            .join("/");
        let first = target.find(['#', '\\']).unwrap_or(target.len());
        let mut suffix = match target.rfind(['#', '\\']) {
            Some(i) if target.as_bytes()[i] == b'#' => {
                target[i + 1..].trim_start_matches(|c: char| c.is_ascii_digit())
            }
            Some(i) => {
                let end = scan_cmd_end(target.as_bytes(), i + 1);
                let rest = &target[end..];
                // A macro can consume the next token, even without braces.
                match self.arities.get(&target[i + 1..end]) {
                    Some(arity)
                        if arity.simple && arity.mandatory == Some(0) && !arity.optional =>
                    {
                        rest
                    }
                    _ => "",
                }
            }
            None => "",
        };
        suffix = suffix.trim_start();
        if let Some((_, tail)) = suffix.rsplit_once('}') {
            suffix = tail;
        }
        if suffix.contains('{') {
            suffix = "";
        }
        let extension = match kind {
            TargetKind::Tex => "",
            TargetKind::Package => ".sty",
            TargetKind::Class => ".cls",
        };
        self.computed.push((
            target[..first].to_ascii_lowercase(),
            format!("{suffix}{extension}").to_ascii_lowercase(),
        ));
    }

    /// Follows every form that reads a file; returns `None` when the command at `i` reads
    /// none.
    fn include(
        &mut self,
        text: &str,
        i: usize,
        cmd_end: usize,
        ctx: FileContext,
        state: &mut FileState,
    ) -> Option<usize> {
        let written = &text[i + 1..cmd_end];
        let cmd = match written {
            "@input" | "@@input" | "@input@" => "input",
            other => self.include_aliases.get(other).copied().unwrap_or(other),
        };
        let package = ctx.package;
        let kind = match cmd {
            "input" | "include" | "subfile" | "InputIfFileExists" | "import" | "subimport" => {
                TargetKind::Tex
            }
            "usepackage" | "RequirePackage" | "RequirePackageWithOptions" if !self.in_body => {
                TargetKind::Package
            }
            "documentclass" | "LoadClass" | "LoadClassWithOptions" if !self.in_body => {
                TargetKind::Class
            }
            _ => return None,
        };
        let bytes = text.as_bytes();
        let mut at = skip_ws(text, cmd_end);
        let mut imported = false;
        let (targets, end): (Vec<String>, usize) = if cmd == "input" && bytes.get(at) != Some(&b'{')
        {
            // TeX syntax: the name ends at a blank, a line end or a control sequence; a quoted
            // name ends at its closing quote.
            let stop = if bytes.get(at) == Some(&b'"') {
                match text[at + 1..].find('"') {
                    Some(offset) => at + offset + 2,
                    None => return Some(self.unreadable_argument(package, cmd_end, state)),
                }
            } else {
                text[at..]
                    .find(|ch: char| ch.is_whitespace() || matches!(ch, '\\' | '{' | '}'))
                    .map_or(text.len(), |offset| at + offset)
            };
            if package && self.preamble.is_some() && bytes.get(stop) == Some(&b'\\') {
                let name_end = scan_cmd_end(bytes, stop + 1);
                if &text[stop + 1..name_end] != "relax" {
                    let tail = text[name_end..]
                        .find(|ch: char| ch.is_whitespace() || matches!(ch, '\\' | '{' | '}'))
                        .map_or(text.len(), |offset| name_end + offset);
                    if tail - at > MAX_TARGET_ARG_BYTES {
                        self.complete = false;
                        return Some(cmd_end);
                    }
                    // Another expansion can replace the apparent suffix.
                    let end = if bytes.get(tail) == Some(&b'\\')
                        && !text[tail..].starts_with("\\relax")
                    {
                        name_end
                    } else {
                        tail
                    };
                    self.computed_input(&text[at..end], kind);
                    return Some(stop);
                }
            }
            if stop > at {
                (vec![text[at..stop].to_string()], stop)
            } else if bytes.get(at) == Some(&b'\\') {
                (vec![String::from("\\")], at)
            } else {
                return None;
            }
        } else {
            if kind == TargetKind::Tex && bytes.get(at) == Some(&b'*') {
                at = skip_ws(text, at + 1);
            }
            if kind != TargetKind::Tex && bytes.get(at) == Some(&b'[') {
                let Some(close) = bracket_end(text, at, MAX_PACKAGE_ARG_BYTES) else {
                    return Some(self.unreadable_argument(package, cmd_end, state));
                };
                at = skip_ws(text, close);
            }
            if bytes.get(at) != Some(&b'{') {
                return None;
            }
            let cap = if kind == TargetKind::Tex {
                MAX_TARGET_ARG_BYTES
            } else {
                MAX_PACKAGE_ARG_BYTES
            };
            let Some(close) = group_end(text, at, cap) else {
                return Some(self.unreadable_argument(package, cmd_end, state));
            };
            let first = &text[at + 1..close - 1];
            if matches!(cmd, "import" | "subimport") {
                let second = skip_ws(text, close);
                let file_close = (bytes.get(second) == Some(&b'{'))
                    .then(|| group_end(text, second, cap))
                    .flatten();
                let Some(file_close) = file_close else {
                    return Some(self.unreadable_argument(package, cmd_end, state));
                };
                let (target, has_dir) = import_target(first, &text[second + 1..file_close - 1]);
                imported = has_dir;
                (vec![target], file_close)
            } else if kind == TargetKind::Tex {
                (vec![first.to_string()], close)
            } else {
                (first.split(',').map(str::to_string).collect(), close)
            }
        };

        // A computed package target may name a body file even when the macro
        // extractor never needs to expand it. Only literal edges constrain it.
        if targets.iter().any(|target| target.contains(['#', '\\'])) {
            if package && self.preamble.is_some() {
                for target in &targets {
                    self.computed_input(target, kind);
                }
            }
            if targets.iter().any(|target| target.contains('#')) {
                self.unresolvable(package, Hazard::STRICT, state);
            } else if !package {
                self.complete = false;
            }
            return Some(end);
        }
        // Inside an imported file, `\input` resolves against the import directory.
        if ctx.imported && kind == TargetKind::Tex {
            self.complete = false;
            return Some(end);
        }
        if !self.in_body {
            if !self.charge_preamble(end - state.preamble_cursor) {
                return Some(end);
            }
            state.preamble_cursor = end;
        }
        let child = FileContext {
            depth: ctx.depth + 1,
            nested: ctx.nested || !state.at_top_level(false, i),
            imported,
            package: false,
        };
        for target in &targets {
            state.at_letter &= self.follow(
                target,
                kind,
                child,
                state.at_letter,
                self.preamble.is_some()
                    && ctx.depth == 0
                    && kind == TargetKind::Tex
                    && cmd != "InputIfFileExists",
            );
            if !self.complete {
                break;
            }
        }
        Some(end)
    }

    /// An include argument that does not close within its bound: TeX may read a file the
    /// extractor cannot name.
    fn unreadable_argument(&mut self, package: bool, cmd_end: usize, state: &FileState) -> usize {
        self.unresolvable(package, Hazard::STRICT, state);
        cmd_end
    }

    /// A file or a name the extractor cannot know. Local classes and packages are
    /// infrastructure and are skipped, except through every command whose body holds it.
    fn unresolvable(&mut self, package: bool, kind: Hazard, state: &FileState) {
        if !package {
            self.complete = false;
            return;
        }
        self.mark_innermost(kind, state);
    }

    /// Makes the innermost open body a hazard; the bodies around it follow through the edges
    /// `watch_body` records from each body to the one it sits in.
    fn mark_innermost(&mut self, kind: Hazard, state: &FileState) {
        if let Some(body) = state.innermost_body() {
            if !self
                .hazards
                .get(&body.name)
                .is_some_and(|known| known.covers(kind))
            {
                self.mark_hazard(&body.name, kind);
            }
        }
    }

    /// Makes `name` a hazard of `kind`, and with it every command whose body holds it: a
    /// copy or an enclosing body gets the same kind; a body that named it before it became a
    /// hazard has its calls judged now.
    fn mark_hazard(&mut self, name: &str, kind: Hazard) {
        let mut work = vec![(name.to_string(), kind)];
        while let Some((next, kind)) = work.pop() {
            if !self.complete {
                return;
            }
            let known = self.hazards.get(&next).copied();
            let merged = known.unwrap_or_default().union(kind);
            if known == Some(merged) {
                continue;
            }
            if known.is_none() && self.hazards.len() >= MAX_OPAQUE {
                self.complete = false;
                return;
            }
            if let Some(owners) = self.copied_by.get(&next) {
                work.extend(owners.iter().map(|owner| (owner.clone(), merged)));
            }
            self.hazards.insert(next.clone(), merged);
            let named: Vec<String> = self
                .named_by
                .get(&next)
                .map(|owners| owners.iter().cloned().collect())
                .unwrap_or_default();
            for owner in named {
                if self.hazards.get(&owner).is_some_and(|known| known.strict) {
                    continue;
                }
                if let Some(kind) = self.judge_stored_calls(&owner, &next, merged) {
                    work.push((owner, kind));
                }
            }
        }
    }

    /// Keeps the text of the body this brace closes, within `MAX_STORED_BODY_BYTES`.
    fn store_body(&mut self, text: &str, close: usize, package: bool, state: &FileState) {
        let Some(watch) = state.watches.last() else {
            return;
        };
        if !watch.armed || watch.depth + 1 != state.brace_depth {
            return;
        }
        let body = &text[watch.body_open + 1..close];
        if !watch.name.starts_with(' ') {
            if let Some(word) = single_control_word(body, state.at_letter) {
                self.one_word_body(&watch.name.clone(), word);
            }
        }
        if self.stored_bytes + body.len() > MAX_STORED_BODY_BYTES {
            self.bodies.remove(&watch.name);
            return;
        }
        self.stored_bytes += body.len();
        self.bodies.insert(
            watch.name.clone(),
            StoredBody {
                text: body.to_string(),
                package,
                at_letter: state.at_letter,
            },
        );
    }

    /// A command whose body is the one control word `word` is that word: a copy of
    /// `\expandafter`, or an include the extractor cannot follow with certainty.
    fn one_word_body(&mut self, name: &str, word: &str) {
        if word == "expandafter" || self.expanders.contains(word) {
            self.expanders.insert(name.to_string());
        }
        let include = INCLUDE_COMMANDS.contains(&word)
            || matches!(word, "@input" | "@@input" | "@input@")
            || self.include_aliases.contains_key(word);
        if include {
            self.mark_hazard(name, Hazard::STRICT);
        }
    }

    /// `word` became a hazard of `kind` after the body of `owner` named it: judges the calls
    /// of `word` in that body as a call met in the scan would have been. Returns the kind the
    /// owner takes, if any: strict when the body was not kept, the hazard cannot be judged, a
    /// call lacks arguments, or (in a package) its arguments cannot be read. Unreadable
    /// arguments in a `.tex` body, or going past `MAX_REJUDGED_BYTES`, make the result
    /// incomplete.
    fn judge_stored_calls(&mut self, owner: &str, word: &str, kind: Hazard) -> Option<Hazard> {
        let arity = self.arities.get(word).cloned().unwrap_or(Arity::UNKNOWN);
        let Some(body) = self.bodies.get(owner) else {
            return Some(Hazard::STRICT);
        };
        let (package, at_letter) = (body.package, body.at_letter);
        if kind.strict || !arity.simple {
            // As in the scan: a use in a `.tex` body cannot be judged.
            if !package {
                self.complete = false;
                return None;
            }
            return Some(Hazard::STRICT);
        }
        self.rejudged = self.rejudged.saturating_add(body.text.len());
        if self.rejudged > MAX_REJUDGED_BYTES {
            self.complete = false;
            return None;
        }
        let call = format!("\\{word}");
        let mut defined = Vec::new();
        let mut taken = None;
        let text = &body.text;
        for (at, _) in text.match_indices(&call) {
            let end = at + call.len();
            if scan_name_end(text.as_bytes(), end, at_letter) != end {
                continue;
            }
            let read = if follows_expandafter(text, at, &self.expanders) {
                CallRead::UNREADABLE
            } else {
                read_call_args(text, end, &arity, at_letter)
            };
            self.lookahead = self.lookahead.saturating_add(read.cost);
            match read.args {
                Some(_) if self.lookahead > MAX_LOOKAHEAD_BYTES => {
                    self.complete = false;
                    return None;
                }
                Some(CallArgs::Read(args)) => {
                    for arg in args {
                        if arg.contains('#') {
                            taken = Some(taken.unwrap_or(Hazard::DEFINES));
                        } else if let Some(name) = single_control_word(arg, at_letter) {
                            defined.push(name.to_string());
                        }
                    }
                }
                Some(CallArgs::Short) => taken = Some(Hazard::STRICT),
                None if package => taken = Some(Hazard::STRICT),
                None => {
                    self.complete = false;
                    return None;
                }
            }
        }
        for name in defined {
            self.define_from_call(&name, package);
        }
        taken
    }

    /// A name an argument of a call defines, treated as any name defined in a form the app
    /// cannot read.
    fn define_from_call(&mut self, name: &str, package: bool) {
        if name.len() <= MAX_MACRO_NAME_BYTES
            && name.bytes().all(|byte| byte.is_ascii_alphabetic())
            && !(package && is_reserved(name))
        {
            self.mark_lasting(name);
            self.mark_opaque(name);
        }
    }

    fn mark_lasting(&mut self, name: &str) {
        if !self.lasting_opaque.contains(name) {
            self.lasting_opaque.insert(name.to_string());
        }
    }

    /// Records that `owner` holds `word`: as a copy or an enclosed body (`copy`), which
    /// passes on a hazard's kind, or as a name in its body, which makes it strict.
    fn add_edge(&mut self, word: &str, owner: &str, copy: bool) {
        if word == owner {
            return;
        }
        if let Some(known) = self.hazards.get(word).copied() {
            return self.mark_hazard(owner, if copy { known } else { Hazard::STRICT });
        }
        let edges = if copy {
            &mut self.copied_by
        } else {
            &mut self.named_by
        };
        if edges.get(word).is_some_and(|owners| owners.contains(owner)) {
            return;
        }
        if self.edges >= MAX_EDGES {
            self.complete = false;
            return;
        }
        self.edges += 1;
        let edges = if copy {
            &mut self.copied_by
        } else {
            &mut self.named_by
        };
        edges
            .entry(word.to_string())
            .or_default()
            .insert(owner.to_string());
    }

    /// A control word met by the scan. A strict hazard used in a `.tex` file, or at the top
    /// level of a package, hides what TeX defines or reads, and in a package body it makes
    /// the body a hazard; any other hazard is judged by the arguments of the call. Returns
    /// where the scan goes on when the word was a hazard.
    fn named(
        &mut self,
        text: &str,
        i: usize,
        cmd_end: usize,
        ctx: FileContext,
        state: &mut FileState,
    ) -> Option<usize> {
        let word = &text[i + 1..cmd_end];
        state.close_own_bodies(i);
        let own_body = state
            .own_bodies
            .iter()
            .any(|(name, body)| name == word && body.contains(&i));
        let Some(kind) = self.hazards.get(word).copied().filter(|_| !own_body) else {
            if let Some(body) = state.innermost_body() {
                self.add_edge(word, &body.name, false);
            }
            return None;
        };
        let arity = self.arities.get(word).cloned().unwrap_or(Arity::UNKNOWN);
        if kind.strict || !arity.simple {
            if !ctx.package || state.innermost_body().is_none() {
                self.complete = false;
            } else {
                self.mark_innermost(Hazard::STRICT, state);
            }
        } else {
            self.judge_call(text, i, cmd_end, &arity, ctx.package, state);
        }
        Some(cmd_end)
    }

    /// A use of a command whose body defines a name given as a parameter, with a simple
    /// header: each argument that is one control word is a name defined there, and a
    /// parameter passes the hazard to the enclosing body. A call that lacks arguments before
    /// its body ends makes that body unreadable, as do arguments that cannot be read with
    /// certainty in a package body; elsewhere those make the result incomplete.
    fn judge_call(
        &mut self,
        text: &str,
        i: usize,
        cmd_end: usize,
        arity: &Arity,
        package: bool,
        state: &mut FileState,
    ) {
        let read = if follows_expandafter(text, i, &self.expanders) {
            CallRead::UNREADABLE
        } else {
            read_call_args(text, cmd_end, arity, state.at_letter)
        };
        self.lookahead = self.lookahead.saturating_add(read.cost);
        match read.args {
            Some(_) if self.lookahead > MAX_LOOKAHEAD_BYTES => self.complete = false,
            Some(CallArgs::Read(args)) => {
                for arg in args {
                    if arg.contains('#') {
                        self.mark_innermost(Hazard::DEFINES, state);
                    } else if let Some(name) = single_control_word(arg, state.at_letter) {
                        self.define_from_call(name, package);
                    }
                }
            }
            Some(CallArgs::Short) if state.innermost_body().is_some() => {
                self.mark_innermost(Hazard::STRICT, state);
            }
            // As for a header that is not simple: in a package body, the body cannot be read.
            None if package && state.innermost_body().is_some() => {
                self.mark_innermost(Hazard::STRICT, state);
            }
            Some(CallArgs::Short) | None => self.complete = false,
        }
    }

    fn definer(
        &mut self,
        text: &str,
        i: usize,
        cmd_end: usize,
        ctx: FileContext,
        state: &mut FileState,
    ) -> usize {
        let written = &text[i + 1..cmd_end];
        let package = ctx.package;
        if let Some(pending) = state.pending.as_mut() {
            pending.contains_definer = true;
        }
        let top = !self.in_body && state.at_top_level(ctx.nested, i);
        // A definition written with an alias is read as one written with its definer; an
        // uncertain alias is parsed as the definer it may stand for and defines opaque names.
        let alias = self.aliases.get(written).copied();
        let (cmd, parse_cmd, alias_starred) = match alias {
            Some(Alias::Parsed { cmd, starred, .. }) => (cmd, cmd, starred),
            Some(Alias::Opaque { parse_as }) => (written, parse_as.unwrap_or(written), false),
            None => (written, written, false),
        };
        let uncertain = matches!(alias, Some(Alias::Opaque { .. }));
        // A definition in a body or an argument, or written with an uncertain alias, may run
        // again later; one at top level, in a conditional or in a bare group has run.
        self.lasting = uncertain || state.deferred();
        let mut parsed = parse_defined_name(text, parse_cmd, cmd_end, state.at_letter);
        parsed.starred |= alias_starred;
        if self.prove_prefixes && !self.prefixes.check_target(text, written, &parsed) {
            self.complete = false;
            return parsed.end;
        }
        let private_name;
        let (name, clean) = match parsed.name {
            // After `\expandafter` the word after the definer is expanded first: the name
            // defined is not the word written. A name built with `\csname` keeps its own path.
            DefinedName::Word { .. } | DefinedName::Ignored
                if follows_expandafter(text, i, &self.expanders)
                    && !text[cmd_end..].trim_start().starts_with("\\csname") =>
            {
                // `\expandafter\def\expandafter\name\expandafter{…}`: the second
                // `\expandafter` expands what follows the name, so the name is the word
                // written; only the body is unknown.
                let after = skip_ws(text, cmd_end);
                let word_at = skip_ws(text, scan_cmd_end(text.as_bytes(), after + 1));
                let word_end = scan_name_end(text.as_bytes(), word_at + 1, state.at_letter);
                if text.as_bytes().get(after) == Some(&b'\\')
                    && text.as_bytes().get(word_at) == Some(&b'\\')
                    && word_end > word_at + 1
                    && follows_expandafter(text, word_at, &self.expanders)
                    && &text[word_at + 1..word_end] != "csname"
                {
                    let name = &text[word_at + 1..word_end];
                    let plain = name.bytes().all(|byte| byte.is_ascii_alphabetic());
                    // Its meaning was expanded before being read: it may be a definer, an
                    // include or anything else, so its uses cannot be read. A package's own
                    // internal names are left as they were, like its other internal names.
                    if !package || (plain && !is_reserved(name)) {
                        self.record_definition(cmd, name, None);
                        self.mark_hazard(name, Hazard::STRICT);
                    }
                    // The body is expanded with the meanings it had before, so its mention
                    // of the name is not a use; the rest of it is read as an argument.
                    let mut at = skip_ws(text, word_end);
                    let next = scan_cmd_end(text.as_bytes(), at + 1);
                    if text.as_bytes().get(at) == Some(&b'\\')
                        && follows_expandafter(text, skip_ws(text, next), &self.expanders)
                    {
                        at = skip_ws(text, next);
                    }
                    if text.as_bytes().get(at) == Some(&b'{') {
                        if let Some(close) = group_end(text, at, MAX_PACKAGE_ARG_BYTES) {
                            state.close_own_bodies(at);
                            state.own_bodies.push((name.to_string(), at..close));
                        }
                    }
                    return word_end;
                }
                if package && state.innermost_body().is_some() {
                    self.mark_innermost(Hazard::STRICT, state);
                } else {
                    self.complete = false;
                }
                return parsed.end;
            }
            DefinedName::FromUseSite | DefinedName::OpenCsname => {
                // The name comes from where the enclosing command is used. When that command
                // takes arguments, or the name is half a `\csname`, the use cannot be read.
                if let Some(body) = state.innermost_body() {
                    let unreadable =
                        body.takes_args || matches!(parsed.name, DefinedName::OpenCsname);
                    let body = body.name.clone();
                    let parse_as = static_definer(parse_cmd);
                    self.aliases
                        .insert(body.clone(), Alias::Opaque { parse_as });
                    if unreadable {
                        self.mark_hazard(&body, Hazard::STRICT);
                    }
                } else if uncertain && !package {
                    self.complete = false;
                }
                return parsed.end;
            }
            DefinedName::None => {
                if uncertain && !package {
                    self.complete = false;
                }
                return cmd_end;
            }
            DefinedName::Ignored => {
                self.watch_ignored(text, i, parse_cmd, parsed.end, state);
                return skip_let_target(text, parse_cmd, parsed.end);
            }
            DefinedName::Dynamic { parameter } => {
                if package || parameter {
                    if parameter {
                        self.unresolvable(package, Hazard::STRICT, state);
                    }
                    if self.prove_prefixes {
                        self.complete = false;
                    }
                    return parsed.end;
                }
                let candidate = computed_target(text, i, cmd_end, parsed.end);
                let Some(candidate) = candidate.filter(|_| {
                    !self.in_body && alias.is_none() && !parsed.braced && i >= state.header_end
                }) else {
                    self.complete = false;
                    return parsed.end;
                };
                if self.prefixes.names.len() >= MAX_OPAQUE
                    || ["the", "end", "if"]
                        .iter()
                        .any(|stem| candidate.prefix.starts_with(stem))
                    || proof_names().any(|name| name.starts_with(candidate.prefix))
                {
                    self.complete = false;
                    return parsed.end;
                }
                self.prefixes.names.insert(candidate.prefix.to_owned());
                if !self.prove_prefixes {
                    self.complete = false;
                    return parsed.end;
                }
                // Follow the same header and body hazards as a literal definition.
                // A backslash keeps this internal name distinct from every parsed name.
                self.private_definitions += 1;
                private_name = format!("\\{}", self.private_definitions);
                (private_name.as_str(), true)
            }
            // After `\expandafter` the parameter is expanded before the definer reads it.
            DefinedName::Parameter => {
                let kind = if follows_expandafter(text, i, &self.expanders) {
                    Hazard::STRICT
                } else {
                    Hazard::DEFINES
                };
                self.unresolvable(package, kind, state);
                return parsed.end;
            }
            DefinedName::Text(name) => (name, false),
            DefinedName::Word { name, clean } => (name, clean),
        };
        // A kernel or package command always exists, so `\providecommand` cannot change it.
        if cmd == "providecommand" && is_reserved(name) {
            self.watch_ignored(text, i, parse_cmd, parsed.end, state);
            return parsed.end;
        }
        // A top-level definition of a name ends an alias it was; TeX restores a nested one
        // after its group, so from there the alias is uncertain.
        if top {
            self.aliases.remove(name);
            self.include_aliases.remove(name);
            self.expanders.remove(name);
        } else if let Some(existing) = self.aliases.get_mut(name) {
            *existing = Alias::Opaque {
                parse_as: existing.parse_as(),
            };
        }
        if package {
            // The standard meanings of `\bf`, `\it`, … (the same lines as article.cls).
            if cmd == "DeclareOldFontCommand" && OLD_FONT_COMMANDS.contains(&name) {
                self.watch_ignored(text, i, parse_cmd, parsed.end, state);
                return parsed.end;
            }
            // The extractor no longer knows what its own definers do.
            if parsed_definer(name).is_some() {
                self.complete = false;
                return parsed.end;
            }
            if is_reserved(name) {
                self.watch_ignored(text, i, parse_cmd, parsed.end, state);
                return skip_let_target(text, parse_cmd, parsed.end);
            }
        }
        let after = skip_let_target(text, parse_cmd, parsed.end);
        if after > parsed.end {
            let target = text[parsed.end..after].trim_start_matches([' ', '\t', '\n', '=']);
            let target = target.strip_prefix('\\').unwrap_or(target);
            if let Some(alias) = self.alias_of(target, false, top) {
                self.aliases.insert(name.to_string(), alias);
            }
            // A copy of an include command reads files; a copy of a hazard is a hazard.
            let include = match target {
                "input" | "@input" | "@@input" | "@input@" => Some("input"),
                "include" | "subfile" | "InputIfFileExists" | "import" | "subimport" => {
                    INCLUDE_COMMANDS
                        .iter()
                        .find(|word| **word == target)
                        .copied()
                }
                other => self.include_aliases.get(other).copied(),
            };
            if let Some(include) = include {
                self.include_aliases.insert(name.to_string(), include);
            }
            if target == "expandafter" || self.expanders.contains(target) {
                self.expanders.insert(name.to_string());
            }
            self.copy_command(target, name);
        }
        let form = definer_form(parse_cmd);
        // A header inside another header was read with it; its body is not followed.
        let readable_name = clean || matches!(parsed.name, DefinedName::Text(_));
        let header = (form != DefinerForm::Let && readable_name && i >= state.header_end)
            .then(|| state.read_header(text, form, parsed.end));
        match header.as_ref().map(|header| &header.body) {
            Some(HeaderBody::Group(open)) => {
                let open = *open;
                if let Some(header) = header.as_ref() {
                    // Only these definers read their arguments as the header says.
                    let simple = header.simple
                        && match form {
                            DefinerForm::Def => {
                                matches!(parse_cmd, "def" | "gdef" | "edef" | "xdef")
                            }
                            DefinerForm::Latex => !parse_cmd.ends_with('x'),
                            DefinerForm::Document => true,
                            DefinerForm::Let | DefinerForm::Other => false,
                        };
                    self.watch_body(text, name, open, header, simple, state);
                }
            }
            Some(HeaderBody::Token(start, end)) => {
                let (start, end) = (*start, *end);
                // `\newcommand\nc\renewcommand`: a single-token body that is a definer makes
                // a use-site alias whose use cannot be read.
                if text.as_bytes()[start] == b'\\' && end > start + 1 {
                    let word = &text[start + 1..end];
                    if is_definer(word) || self.aliases.contains_key(word) {
                        self.mark_hazard(name, Hazard::STRICT);
                    } else {
                        self.copy_command(word, name);
                        self.one_word_body(name, word);
                    }
                }
                self.record_definition(cmd, name, None);
                return end;
            }
            Some(HeaderBody::EndsGroup) => {
                // The header runs into the end of the enclosing body: both are unreadable.
                self.mark_innermost(Hazard::STRICT, state);
                self.mark_hazard(name, Hazard::STRICT);
            }
            Some(HeaderBody::Unreadable) => self.mark_hazard(name, Hazard::STRICT),
            Some(HeaderBody::Missing) | None => {}
        }
        let tracked = matches!(
            cmd,
            "def"
                | "DeclareMathOperator"
                | "newcommand"
                | "renewcommand"
                | "providecommand"
                | "DeclareRobustCommand"
        ) || alias.is_some();
        if top && clean && tracked {
            match header {
                Some(header) => self.open_definition(cmd, name, &parsed, &header, state),
                None => self.record_definition(cmd, name, None),
            }
            return parsed.end;
        }
        self.record_definition(cmd, name, None);
        after
    }

    /// Follows the body of the definition of `name`, which opens at `body_open`.
    fn watch_body(
        &mut self,
        text: &str,
        name: &str,
        body_open: usize,
        header: &Header,
        simple: bool,
        state: &mut FileState,
    ) {
        if state.watches.last().is_some_and(|watch| !watch.armed) {
            state.watches.pop();
        }
        let default = header.default_text.map(|(start, end)| &text[start..end]);
        // A default longer than any argument read at a use cannot be read either.
        let simple = simple && default.is_none_or(|text| text.len() <= MAX_PACKAGE_ARG_BYTES);
        self.arities.insert(
            name.to_string(),
            Arity {
                mandatory: header.mandatory,
                optional: header.optional,
                simple,
                default: default.filter(|_| simple).map(Rc::from),
            },
        );
        // The body this definition sits in contains its body.
        if let Some(outer) = state.innermost_body() {
            self.add_edge(name, &outer.name, true);
        }
        if state.watches.len() >= MAX_WATCHED_BODIES {
            // A body too deep to follow may hold anything the watch would have seen.
            self.mark_hazard(name, Hazard::STRICT);
            return;
        }
        state.watches.push(Watch {
            name: name.to_string(),
            body_open,
            depth: 0,
            armed: false,
            takes_args: header.takes_args,
        });
    }

    /// The body of a definition whose name is ignored is still a body, not top-level code. It
    /// is followed under a name no control word can have, so a hazard on it stays inert.
    fn watch_ignored(
        &mut self,
        text: &str,
        i: usize,
        parse_cmd: &str,
        name_end: usize,
        state: &mut FileState,
    ) {
        let form = definer_form(parse_cmd);
        if form == DefinerForm::Let || i < state.header_end {
            return;
        }
        let header = state.read_header(text, form, name_end);
        if let HeaderBody::Group(open) = header.body {
            self.watch_body(text, &format!(" {i}"), open, &header, false, state);
        }
    }

    /// `name` is made equal to `target`: it takes the same arguments and the same hazard.
    fn copy_command(&mut self, target: &str, name: &str) {
        match self.arities.get(target).cloned() {
            Some(arity) => self.arities.insert(name.to_string(), arity),
            None => self.arities.remove(name),
        };
        self.add_edge(target, name, true);
    }

    /// Decides a top-level definition from its header; the body is then read by the scan
    /// itself and decided when its closing brace is reached.
    fn open_definition(
        &mut self,
        cmd: &str,
        name: &str,
        parsed: &ParsedName,
        header: &Header,
        state: &mut FileState,
    ) {
        let HeaderBody::Group(body_open) = header.body else {
            return self.record_definition(cmd, name, None);
        };
        let Some(args) = header.args.filter(|_| !header.default) else {
            return self.record_definition(cmd, name, None);
        };
        let form = match cmd {
            "def" if parsed.starred || parsed.braced => {
                return self.record_definition(cmd, name, None);
            }
            "def" | "newcommand" | "renewcommand" => BodyForm::Plain,
            "DeclareMathOperator" if args == 0 => BodyForm::MathOperator {
                starred: parsed.starred,
            },
            "DeclareMathOperator" => return self.record_definition(cmd, name, None),
            _ => BodyForm::Opaque {
                provide: cmd == "providecommand",
            },
        };
        state.pending = Some(Pending {
            form,
            name: name.to_string(),
            args,
            body_open,
            started: false,
            contains_definer: false,
        });
    }

    fn close_definition(&mut self, text: &str, close: usize, pending: Pending) {
        let body = &text[pending.body_open + 1..close];
        if pending.contains_definer {
            // Pending definitions are top level; only a parameterless plain body is read
            // through as its definer.
            let readable = pending.args == 0 && matches!(pending.form, BodyForm::Plain);
            if let Some(alias) = self.alias_body(body, readable) {
                self.aliases.insert(pending.name.clone(), alias);
            }
        }
        let cmd = pending.cmd();
        let accepted = if pending.contains_definer {
            None
        } else {
            match pending.form {
                BodyForm::Plain => is_allowed_macro(&pending.name, body).then(|| PreambleMacro {
                    args: pending.args,
                    body: body.to_string(),
                }),
                BodyForm::MathOperator { starred } => {
                    let star = if starred { "*" } else { "" };
                    let full = format!("\\operatorname{star}{{{body}}}");
                    is_allowed_macro(&pending.name, &full).then_some(PreambleMacro {
                        args: 0,
                        body: full,
                    })
                }
                BodyForm::Opaque { .. } => None,
            }
        };
        // Pending definitions are top level and decided where they stand.
        self.lasting = false;
        self.record_definition(cmd, &pending.name, accepted);
    }

    /// A body that is a definer alone (`\newcommand`, `\global\def`, `\renewcommand*`): the
    /// command it belongs to defines whatever name follows it. `readable` when the body
    /// belongs to a top-level definition without parameters.
    fn alias_body(&self, body: &str, readable: bool) -> Option<Alias> {
        let bytes = body.as_bytes();
        let mut at = skip_ws(body, 0);
        let mut prefixed = false;
        while bytes.get(at) == Some(&b'\\') {
            let word_end = scan_cmd_end(bytes, at + 1);
            let word = &body[at + 1..word_end];
            if NAME_PREFIXES.contains(&word) {
                prefixed = true;
                at = skip_ws(body, word_end);
                continue;
            }
            let mut rest = skip_ws(body, word_end);
            let starred = bytes.get(rest) == Some(&b'*');
            if starred {
                rest = skip_ws(body, rest + 1);
            }
            if rest != body.len() || word_end == at + 1 {
                return None;
            }
            return self.alias_of(word, starred, readable && !prefixed);
        }
        None
    }

    /// The alias a name becomes when it is made equal to `target`, if `target` is a definer.
    fn alias_of(&self, target: &str, starred: bool, readable: bool) -> Option<Alias> {
        let alias = match (parsed_definer(target), self.aliases.get(target)) {
            (Some(cmd), _) => Alias::Parsed {
                cmd,
                starred,
                hops: 1,
            },
            (
                None,
                Some(Alias::Parsed {
                    cmd,
                    starred: inner,
                    hops,
                }),
            ) if *hops < MAX_ALIAS_HOPS => Alias::Parsed {
                cmd,
                starred: starred || *inner,
                hops: hops + 1,
            },
            (None, Some(other)) => Alias::Opaque {
                parse_as: other.parse_as(),
            },
            (None, None) if is_definer(target) => Alias::Opaque {
                parse_as: static_definer(target),
            },
            (None, None) => return None,
        };
        Some(if readable {
            alias
        } else {
            Alias::Opaque {
                parse_as: alias.parse_as(),
            }
        })
    }

    /// Single decision point for every defined name: macro, opaque, or nothing.
    fn record_definition(&mut self, cmd: &str, name: &str, accepted: Option<PreambleMacro>) {
        if self.in_body {
            self.mark_opaque(name);
            return;
        }
        if cmd == "providecommand" {
            if !self.macros.contains_key(name) {
                self.mark_opaque(name);
            }
            return;
        }
        if let Some(value) = accepted {
            // An earlier body, hook or helper may define the name again after this
            // definition; anything else that made it opaque has already run.
            if self.lasting_opaque.contains(name) {
                return;
            }
            if let Some(existing) = self.macros.get_mut(name) {
                *existing = value;
                self.opaque.remove(name);
                return;
            }
            if self.macros.len() >= MAX_MACROS {
                self.complete = false;
                return;
            }
            self.opaque.remove(name);
            self.macros.insert(name.to_string(), value);
        } else {
            self.mark_opaque(name);
        }
    }

    fn mark_opaque(&mut self, name: &str) {
        if self.lasting {
            self.mark_lasting(name);
        }
        self.macros.remove(name);
        if self.opaque.contains(name) {
            return;
        }
        if self.opaque.len() >= MAX_OPAQUE {
            self.complete = false;
            return;
        }
        self.opaque.insert(name.to_string());
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StripState {
    Normal { in_control_word: bool },
    AfterBackslash,
    InComment { need_space_before_cmd: bool },
    AfterCommentNewline { need_space_before_cmd: bool },
}

struct CommentStripper {
    state: StripState,
    pending_cr: bool,
}

impl CommentStripper {
    fn new() -> Self {
        Self {
            state: StripState::Normal {
                in_control_word: false,
            },
            pending_cr: false,
        }
    }

    fn push_str(&mut self, chunk: &str, out: &mut String) {
        for ch in chunk.chars() {
            if self.pending_cr {
                self.pending_cr = false;
                if ch == '\n' {
                    continue;
                }
            }
            let ch = if ch == '\r' {
                self.pending_cr = true;
                '\n'
            } else {
                ch
            };
            self.push_normalized_char(ch, out);
        }
    }

    fn push_normalized_char(&mut self, ch: char, out: &mut String) {
        let is_cmd = ch.is_ascii() && is_cmd_byte(ch as u8);
        match self.state {
            StripState::Normal { in_control_word } => {
                if ch == '\\' {
                    out.push('\\');
                    self.state = StripState::AfterBackslash;
                } else if ch == '%' {
                    self.state = StripState::InComment {
                        need_space_before_cmd: in_control_word,
                    };
                } else {
                    out.push(ch);
                    self.state = StripState::Normal {
                        in_control_word: in_control_word && is_cmd,
                    };
                }
            }
            StripState::AfterBackslash => {
                out.push(ch);
                self.state = StripState::Normal {
                    in_control_word: is_cmd,
                };
            }
            StripState::InComment {
                need_space_before_cmd,
            } => {
                if ch == '\n' {
                    self.state = StripState::AfterCommentNewline {
                        need_space_before_cmd,
                    };
                }
            }
            StripState::AfterCommentNewline {
                need_space_before_cmd,
            } => {
                if ch == ' ' || ch == '\t' {
                    return;
                }
                if ch == '%' {
                    self.state = StripState::InComment {
                        need_space_before_cmd,
                    };
                    return;
                }
                if ch == '\n' {
                    // The line after the comment was blank: a paragraph break.
                    out.push_str("\n\n");
                    self.state = StripState::Normal {
                        in_control_word: false,
                    };
                    return;
                }
                if ch == '\\' {
                    out.push('\\');
                    self.state = StripState::AfterBackslash;
                    return;
                }
                if is_cmd && need_space_before_cmd {
                    out.push(' ');
                }
                out.push(ch);
                self.state = StripState::Normal {
                    in_control_word: false,
                };
            }
        }
    }
}

fn match_document_arg(text: &str, after_begin: usize) -> Option<usize> {
    let at = skip_ws(text, after_begin);
    if text.as_bytes().get(at) != Some(&b'{') {
        return None;
    }
    let inner = skip_ws(text, at + 1);
    let rest = text[inner..].strip_prefix("document")?;
    let after_doc = skip_ws(rest, 0);
    (rest.as_bytes().get(after_doc) == Some(&b'}'))
        .then_some(inner + "document".len() + after_doc + 1)
}

fn environment_name(text: &str, after: usize) -> Option<&str> {
    let bytes = text.as_bytes();
    let open = skip_ws(text, after);
    if bytes.get(open) != Some(&b'{') {
        return None;
    }
    let limit = (open + 1 + MAX_ENVIRONMENT_NAME_BYTES).min(bytes.len());
    let close = (open + 1..limit).find(|&at| matches!(bytes[at], b'}' | b'{' | b'\\'))?;
    (bytes[close] == b'}')
        .then(|| text[open + 1..close].trim())
        .filter(|name| !name.is_empty())
}

fn contains_name_reference(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut at = 0;
    while let Some(offset) = bytes[at..].iter().position(|&b| b == b'\\') {
        let start = at + offset + 1;
        let end = scan_cmd_end(bytes, start);
        let name = &bytes[start..end];
        for key in ["nameref", "titleref"] {
            if name
                .windows(key.len())
                .any(|s| s.eq_ignore_ascii_case(key.as_bytes()))
            {
                return true;
            }
        }
        at = end + usize::from(bytes.get(start) == Some(&b'\\'));
    }
    false
}

pub(super) fn contains_definition(text: &str) -> bool {
    text.match_indices('\\').any(|(i, _)| {
        let start = i + 1;
        let name = &text[start..scan_cmd_end(text.as_bytes(), start)];
        is_definer(name) || is_let_definer(name)
    })
}

fn is_definer(cmd: &str) -> bool {
    // `\ifdef`, `\ifcsdef`, … test a name; they define nothing.
    if NOT_DEFINERS.contains(&cmd) || cmd.starts_with("if") {
        return false;
    }
    EXTRA_DEFINERS.contains(&cmd)
        || cmd.ends_with("def")
        || [
            "new", "renew", "provide", "Declare", "New", "Renew", "Provide",
        ]
        .iter()
        .any(|prefix| cmd.starts_with(prefix))
}

/// An etoolbox test of a control word (`\ifdef\x{…}{…}`), which TeX reads as no conditional.
fn is_etoolbox_test(cmd: &str) -> bool {
    matches!(
        cmd,
        "ifdef"
            | "ifundef"
            | "ifdefempty"
            | "ifdefvoid"
            | "ifdefequal"
            | "ifdefstring"
            | "ifdefstrequal"
            | "ifdefmacro"
            | "ifdefparam"
            | "ifdefprefix"
            | "ifdefprotected"
            | "ifdefltxprotect"
            | "ifdefcounter"
            | "ifdeflength"
            | "ifdefdimen"
    )
}

/// One or two tested control words, then a brace: the arguments of an etoolbox test.
fn tested_names_then_brace(text: &str, cmd_end: usize) -> bool {
    let bytes = text.as_bytes();
    let mut at = skip_ws(text, cmd_end);
    for _ in 0..2 {
        if bytes.get(at) != Some(&b'\\') {
            return false;
        }
        let word_end = scan_cmd_end(bytes, at + 1);
        at = if word_end > at + 1 {
            skip_ws(text, word_end)
        } else {
            skip_ws(text, next_char_boundary(text, at + 1))
        };
        if bytes.get(at) == Some(&b'{') {
            return true;
        }
    }
    false
}

/// The mandatory arguments of an xparse specification, and whether optional ones exist:
/// `o`, `O{…}`, `s`, `t…`, `d…`, `D…`, `e{…}`, `E{…}{…}` are optional.
fn xparse_arity(spec: &str) -> (u8, bool) {
    let (mut mandatory, mut optional, mut depth) = (0u8, false, 0usize);
    for byte in spec.bytes() {
        match byte {
            b'{' => depth += 1,
            b'}' => depth = depth.saturating_sub(1),
            b'o' | b'O' | b's' | b't' | b'd' | b'D' | b'e' | b'E' if depth == 0 => optional = true,
            byte if depth == 0 && byte.is_ascii_alphabetic() => {
                mandatory = mandatory.saturating_add(1).min(9);
            }
            _ => {}
        }
    }
    (mandatory, optional)
}

/// What a call's arguments are, as far as they can be read with certainty.
enum CallArgs<'a> {
    /// Every argument.
    Read(Vec<&'a str>),
    /// The enclosing group or the text ends before every mandatory argument is given.
    Short,
}

/// A call's arguments (`None`: they cannot be read with certainty) and the bytes read.
struct CallRead<'a> {
    args: Option<CallArgs<'a>>,
    cost: usize,
}

impl CallRead<'_> {
    const UNREADABLE: CallRead<'static> = CallRead {
        args: None,
        cost: 0,
    };
}

/// The arguments of a call starting at `start` of a command with a simple header: an
/// optional bracket group (or the default it stands for), then each mandatory argument as a
/// brace group or a single ordinary token. Anything else (`\expandafter`, `\csname`, `*`, a
/// bracket, a group that does not close within its bound) cannot be read with certainty.
fn read_call_args<'a>(
    text: &'a str,
    start: usize,
    arity: &'a Arity,
    at_letter: bool,
) -> CallRead<'a> {
    let bytes = text.as_bytes();
    let (mut args, mut at, mut cost) = (Vec::new(), start, 0usize);
    let unreadable = |at: usize, cost: usize| CallRead {
        args: None,
        cost: cost + at.saturating_sub(start),
    };
    let Some(mandatory) = arity.mandatory else {
        return CallRead::UNREADABLE;
    };
    if arity.optional {
        let next = skip_ws(text, at);
        if bytes.get(next) == Some(&b'[') {
            let Some(close) = bracket_end(text, next, MAX_PACKAGE_ARG_BYTES) else {
                return unreadable((next + MAX_PACKAGE_ARG_BYTES).min(text.len()), cost);
            };
            args.push(&text[next + 1..close - 1]);
            at = close;
        } else if let Some(default) = &arity.default {
            args.push(default);
            cost += default.len();
        } else {
            return unreadable(next, cost);
        }
    }
    for _ in 0..mandatory {
        let next = skip_ws(text, at);
        at = match bytes.get(next) {
            None | Some(b'}') => {
                return CallRead {
                    args: Some(CallArgs::Short),
                    cost: cost + next - start,
                };
            }
            Some(b'{') => {
                let Some(close) = group_end(text, next, MAX_PACKAGE_ARG_BYTES) else {
                    return unreadable((next + MAX_PACKAGE_ARG_BYTES).min(text.len()), cost);
                };
                args.push(&text[next + 1..close - 1]);
                close
            }
            Some(b'\\') => {
                let name_end = scan_name_end(bytes, next + 1, at_letter);
                let end = if name_end > next + 1 {
                    name_end
                } else {
                    next_char_boundary(text, next + 1)
                };
                if EXPANDING_WORDS.contains(&&text[next + 1..end]) {
                    return unreadable(end, cost);
                }
                args.push(&text[next..end]);
                end
            }
            Some(b'#') => {
                // A parameter token: `#` and the digit or `#` after it.
                let end = next_char_boundary(text, next_char_boundary(text, next));
                args.push(&text[next..end]);
                end
            }
            Some(b'*' | b'[' | b']') => return unreadable(next, cost),
            Some(_) => {
                let end = next_char_boundary(text, next);
                args.push(&text[next..end]);
                end
            }
        };
    }
    CallRead {
        cost: cost + at - start,
        args: Some(CallArgs::Read(args)),
    }
}

/// Whether the brace group opening at `at` may be an argument or a token list: it follows a
/// control sequence, a `]`, a `}` or an `=`, a starred control word (`\hook*{…}`), or a
/// numbered token register whose `=` is left out (`\toks0{…}`).
fn may_be_argument(text: &str, at: usize) -> bool {
    let before = text[..at].trim_end();
    let bytes = before.as_bytes();
    let Some(&last) = bytes.last() else {
        return false;
    };
    // A `\` before an ASCII last byte makes that byte a control symbol.
    let control_symbol = bytes.len() > 1 && bytes[bytes.len() - 2] == b'\\';
    match last {
        b']' | b'}' | b'=' => true,
        b'*' => control_symbol || ends_with_control_word(before[..before.len() - 1].trim_end()),
        b'0'..=b'9' => {
            control_symbol
                || before
                    .trim_end_matches(|ch: char| ch.is_ascii_digit())
                    .trim_end()
                    .ends_with("\\toks")
        }
        b'a'..=b'z' | b'A'..=b'Z' | b'@' => ends_with_control_word(before),
        _ if last.is_ascii() => control_symbol,
        _ => before.chars().rev().nth(1) == Some('\\'),
    }
}

/// Whether `text` ends with a control word.
fn ends_with_control_word(text: &str) -> bool {
    let word = text.trim_end_matches(|ch: char| ch.is_ascii_alphabetic() || ch == '@');
    word.len() < text.len() && word.ends_with('\\')
}

/// Whether the control word at `at` comes right after `\expandafter` or a copy of it, which
/// expands what follows it first.
fn follows_expandafter(text: &str, at: usize, expanders: &BTreeSet<String>) -> bool {
    let before = text[..at].trim_end();
    // `\csname expandafter\endcsname`.
    if let Some(open) = before
        .strip_suffix("\\endcsname")
        .and_then(|rest| rest.rfind("\\csname").map(|open| (rest, open)))
    {
        let (rest, open) = open;
        let word = rest[open + 7..].trim();
        return word == "expandafter" || expanders.contains(word);
    }
    let start = before
        .trim_end_matches(|ch: char| ch.is_ascii_alphabetic() || ch == '@')
        .len();
    if start == before.len() || !before[..start].ends_with('\\') {
        return false;
    }
    let word = &before[start..];
    !before[..start - 1].ends_with('\\') && (word == "expandafter" || expanders.contains(word))
}

/// The name of an argument that is exactly one control word, bare or alone in its group.
fn single_control_word(arg: &str, at_letter: bool) -> Option<&str> {
    // `{{\S}}`: LaTeX strips the braces of a group that is the whole argument.
    let is_space = |ch: char| ch.is_ascii_whitespace();
    let opened = arg.trim_start_matches(|ch| ch == '{' || is_space(ch));
    let inner = opened.trim_end_matches(|ch| ch == '}' || is_space(ch));
    let open = arg.len() - opened.len();
    if arg[..open].matches('{').count() != opened[inner.len()..].matches('}').count() {
        return None;
    }
    let arg = inner;
    let name_end = scan_name_end(arg.as_bytes(), 1, at_letter);
    (arg.starts_with('\\') && name_end > 1 && name_end == arg.len()).then(|| &arg[1..])
}

enum DefinedName<'a> {
    /// A control word; `clean` when nothing but its closing brace follows a braced name.
    Word {
        name: &'a str,
        clean: bool,
    },
    /// A name given as a string (`\csname`, `\@namedef{…}`, `\csdef{…}`): never accepted.
    Text(&'a str),
    /// A name the Reader cannot know: too long, or holding a character that is not a letter.
    Ignored,
    /// A name the extractor cannot read: built from macros, or from a parameter (or not
    /// readable to its end).
    Dynamic {
        parameter: bool,
    },
    /// A parameter right after the definer: the name is an argument of the enclosing call.
    Parameter,
    /// The definer ends its group: the name follows where the enclosing command is used.
    FromUseSite,
    /// A `\csname` the enclosing group closes before `\endcsname`.
    OpenCsname,
    None,
}

struct ParsedName<'a> {
    name: DefinedName<'a>,
    end: usize,
    starred: bool,
    braced: bool,
}

/// Reads what a definer defines. `end` never skips an opening brace whose closing brace it
/// does not also skip, so the scan's brace depth stays right.
fn parse_defined_name<'a>(
    text: &'a str,
    cmd: &str,
    cmd_end: usize,
    at_letter: bool,
) -> ParsedName<'a> {
    let bytes = text.as_bytes();
    let mut at = skip_ws(text, cmd_end);
    let starred = bytes.get(at) == Some(&b'*');
    if starred {
        at = skip_ws(text, at + 1);
    }
    while bytes.get(at) == Some(&b'\\') {
        let word_end = scan_cmd_end(bytes, at + 1);
        if !NAME_PREFIXES.contains(&&text[at + 1..word_end]) {
            break;
        }
        at = skip_ws(text, word_end);
    }
    let parsed = |name, end, braced| ParsedName {
        name,
        end,
        starred,
        braced,
    };

    if NAME_STRING_DEFINERS.contains(&cmd) {
        if bytes.get(at) != Some(&b'{') {
            return parsed(DefinedName::Dynamic { parameter: true }, at, false);
        }
        // A name string that does not close within its bound cannot be read.
        return match group_end(text, at, MAX_NAME_STRING_BYTES) {
            Some(close) => parsed(classify_name_string(&text[at + 1..close - 1]), close, true),
            None => parsed(DefinedName::Dynamic { parameter: true }, at, true),
        };
    }

    let braced = bytes.get(at) == Some(&b'{');
    let inner = if braced { skip_ws(text, at + 1) } else { at };
    match bytes.get(inner) {
        Some(b'#') => parsed(
            DefinedName::Parameter,
            if braced { at } else { inner },
            braced,
        ),
        Some(b'\\') => {
            let word_end = scan_cmd_end(bytes, inner + 1);
            if &text[inner + 1..word_end] == "csname" {
                let (name, end) = parse_csname(text, at, word_end, braced);
                return parsed(name, end, braced);
            }
            let name_end = scan_name_end(bytes, inner + 1, at_letter);
            if name_end == inner + 1 {
                // A control symbol: a name the Reader does not expand.
                let symbol_end = next_char_boundary(text, inner + 1);
                let end = if !braced {
                    symbol_end
                } else {
                    let after = skip_ws(text, symbol_end);
                    if bytes.get(after) == Some(&b'}') {
                        after + 1
                    } else {
                        at
                    }
                };
                return parsed(DefinedName::Ignored, end, braced);
            }
            let name = &text[inner + 1..name_end];
            let (end, clean) = if braced {
                let after = skip_ws(text, name_end);
                if bytes.get(after) == Some(&b'}') {
                    (after + 1, true)
                } else {
                    (at, false)
                }
            } else {
                (name_end, true)
            };
            let kind = if name.len() > MAX_MACRO_NAME_BYTES
                || !name.bytes().all(|byte| byte.is_ascii_alphabetic())
            {
                DefinedName::Ignored
            } else {
                DefinedName::Word { name, clean }
            };
            parsed(kind, end, braced)
        }
        Some(b'}') | None if !braced => parsed(DefinedName::FromUseSite, cmd_end, false),
        _ => parsed(DefinedName::None, cmd_end, braced),
    }
}

/// `\csname <name>\endcsname`, read at most `MAX_NAME_STRING_BYTES` ahead.
fn parse_csname<'a>(
    text: &'a str,
    at: usize,
    csname_end: usize,
    braced: bool,
) -> (DefinedName<'a>, usize) {
    const END: &str = "\\endcsname";
    let start = skip_ws(text, csname_end);
    let limit = floor_char_boundary(text, start + MAX_NAME_STRING_BYTES + END.len());
    let window = &text[start..limit];
    let unconsumed = if braced { at } else { csname_end };
    // `\def\nc{\expandafter\def\csname}`: the name is finished where `\nc` is used.
    if let Some(close) = window.find('}') {
        if !braced && window.find(END).is_none_or(|offset| close < offset) {
            return (DefinedName::OpenCsname, unconsumed);
        }
    }
    let Some(offset) = window.find(END) else {
        let name = match classify_name_string(window) {
            DefinedName::Dynamic { .. } => DefinedName::Dynamic { parameter: true },
            other => other,
        };
        return (name, unconsumed);
    };
    let content = &window[..offset];
    let after = start + offset + END.len();
    let end = if content.contains(['{', '}']) {
        unconsumed
    } else if braced {
        let close = skip_ws(text, after);
        if text.as_bytes().get(close) == Some(&b'}') {
            close + 1
        } else {
            unconsumed
        }
    } else {
        after
    };
    (classify_name_string(content), end)
}

/// A name string: literal letters name a command; `#` or `\` make it dynamic; any other
/// literal character means the Reader cannot know the command.
fn classify_name_string(content: &str) -> DefinedName<'_> {
    let bytes = content.as_bytes();
    let mut dynamic = false;
    let mut parameter = false;
    let mut letters = 0usize;
    let mut at = 0usize;
    while at < bytes.len() {
        match bytes[at] {
            b'\\' => {
                dynamic = true;
                let word_end = scan_cmd_end(bytes, at + 1);
                at = if word_end > at + 1 {
                    let mut next = word_end;
                    while next < bytes.len() && bytes[next].is_ascii_whitespace() {
                        next += 1;
                    }
                    next
                } else {
                    next_char_boundary(content, at + 1)
                };
            }
            b'#' => {
                dynamic = true;
                parameter = true;
                at = next_char_boundary(content, at + 1);
            }
            byte if byte.is_ascii_alphabetic() => {
                letters += 1;
                at += 1;
            }
            _ => return DefinedName::Ignored,
        }
    }
    if letters > MAX_MACRO_NAME_BYTES {
        DefinedName::Ignored
    } else if dynamic {
        DefinedName::Dynamic { parameter }
    } else if letters == 0 {
        DefinedName::Ignored
    } else {
        DefinedName::Text(content)
    }
}

fn skip_let_target(text: &str, cmd: &str, name_end: usize) -> usize {
    if !matches!(cmd, "let" | "futurelet" | "glet" | "cslet") {
        return name_end;
    }
    let bytes = text.as_bytes();
    let mut at = skip_ws(text, name_end);
    if bytes.get(at) == Some(&b'=') {
        at = skip_ws(text, at + 1);
    }
    if bytes.get(at) != Some(&b'\\') {
        return name_end;
    }
    if at + 1 < bytes.len() && !is_cmd_byte(bytes[at + 1]) {
        return next_char_boundary(text, at + 1);
    }
    scan_cmd_end(bytes, at + 1).max(at + 1)
}

fn parse_simple_def_params(param_spec: &str) -> Option<u8> {
    if param_spec.is_empty() {
        return Some(0);
    }
    let bytes = param_spec.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let count = bytes.len() / 2;
    if count > 9 {
        return None;
    }
    for idx in 0..count {
        if bytes[idx * 2] != b'#' || bytes[idx * 2 + 1] != b'1' + (idx as u8) {
            return None;
        }
    }
    Some(count as u8)
}

fn is_allowed_macro(name: &str, body: &str) -> bool {
    body.len() <= MAX_MACRO_BODY_BYTES && !is_reserved(name) && !is_unsafe_body(body)
}

fn is_reserved(name: &str) -> bool {
    RESERVED_NAMES.contains(&name)
}

fn is_unsafe_body(body: &str) -> bool {
    let bytes = body.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        if bytes.get(i + 1) == Some(&b'\\') {
            i += 2;
            continue;
        }
        let start = i + 1;
        let end = scan_cmd_end(bytes, start);
        if end > start && UNSAFE_COMMANDS.contains(&&body[start..end]) {
            return true;
        }
        i = if end > start { end } else { start };
    }
    false
}

fn is_cmd_byte(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'@'
}

/// End of a control word for command recognition: `@` counts as a letter, so that internal
/// commands such as `\@namedef` are recognised wherever they appear.
fn scan_cmd_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while end < bytes.len() && is_cmd_byte(bytes[end]) {
        end += 1;
    }
    end
}

/// End of a defined name: `@` is a letter only where TeX would read it as one.
fn scan_name_end(bytes: &[u8], start: usize, at_letter: bool) -> usize {
    let mut end = start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphabetic() || (at_letter && bytes[end] == b'@'))
    {
        end += 1;
    }
    end
}

fn skip_ws(text: &str, at: usize) -> usize {
    for (offset, ch) in text[at..].char_indices() {
        if !ch.is_whitespace() {
            return at + offset;
        }
    }
    text.len()
}

fn next_char_boundary(text: &str, at: usize) -> usize {
    if at >= text.len() {
        return text.len();
    }
    at + text[at..].chars().next().map_or(0, char::len_utf8)
}

fn floor_char_boundary(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The first unescaped brace from `start`, opening or closing.
fn find_unescaped_brace(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut at = start;
    while at < bytes.len() {
        match bytes[at] {
            b'\\' => at += 2,
            b'{' | b'}' => return Some(at),
            _ => at += 1,
        }
    }
    None
}

/// End (exclusive) of the brace group opening at `open`, read at most `cap` bytes ahead.
fn group_end(text: &str, open: usize, cap: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let limit = open.saturating_add(cap).min(bytes.len());
    let mut depth = 0usize;
    let mut at = open;
    while at < limit {
        match bytes[at] {
            b'\\' => at += 1,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(at + 1);
                }
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// End (exclusive) of the optional argument opening at `open`: the first `]` outside braces,
/// as LaTeX reads it. `None` when it does not close within `cap` bytes or a brace is unbalanced.
fn bracket_end(text: &str, open: usize, cap: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let limit = open.saturating_add(cap).min(bytes.len());
    let mut depth = 0usize;
    let mut at = open + 1;
    while at < limit {
        match bytes[at] {
            b'\\' => at += 1,
            b'{' => depth += 1,
            b'}' if depth == 0 => return None,
            b'}' => depth -= 1,
            b']' if depth == 0 => return Some(at + 1),
            _ => {}
        }
        at += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "papertok-preamble-{label}-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                id
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn macro_def(args: u8, body: &str) -> PreambleMacro {
        PreambleMacro {
            args,
            body: body.to_string(),
        }
    }

    fn letter_name(prefix: &str, idx: usize) -> String {
        format!(
            "{prefix}{}{}{}",
            (b'a' + ((idx / (26 * 26)) % 26) as u8) as char,
            (b'a' + ((idx / 26) % 26) as u8) as char,
            (b'a' + (idx % 26) as u8) as char,
        )
    }

    #[test]
    fn extracts_newcommand_renewcommand_providecommand_def_and_math_operator() {
        let dir = TempDir::new("forms");
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
\newcommand{\R}{\mathbb{R}}
\newcommand*\norm[1]{\left\|#1\right\|}
\newcommand{\ip}[2]{\langle #1, #2 \rangle}
\renewcommand{\R}{\mathbf{R}}
\renewcommand*{\norm}[1]{\|#1\|}
\providecommand{\R}{SHOULD_NOT_OVERRIDE}
\providecommand*{\fresh}[1]{(#1)}
\def\eps{\varepsilon}
\def\pair#1#2{(#1,#2)}
\DeclareMathOperator{\tr}{tr}
\DeclareMathOperator*{\argmin}{arg\,min}
\DeclareMathOperator\diag{diag}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        let macros = &result.macros;
        assert_eq!(macros.get("R"), Some(&macro_def(0, r"\mathbf{R}")));
        assert_eq!(macros.get("norm"), Some(&macro_def(1, r"\|#1\|")));
        assert_eq!(
            macros.get("ip"),
            Some(&macro_def(2, r"\langle #1, #2 \rangle"))
        );
        assert!(!macros.contains_key("fresh"));
        assert_eq!(macros.get("eps"), Some(&macro_def(0, r"\varepsilon")));
        assert_eq!(macros.get("pair"), Some(&macro_def(2, "(#1,#2)")));
        assert_eq!(macros.get("tr"), Some(&macro_def(0, r"\operatorname{tr}")));
        assert_eq!(
            macros.get("argmin"),
            Some(&macro_def(0, r"\operatorname*{arg\,min}"))
        );
        assert_eq!(
            macros.get("diag"),
            Some(&macro_def(0, r"\operatorname{diag}"))
        );
        assert_eq!(macros.len(), 8);
        assert_eq!(result.opaque, vec!["fresh"]);
        assert!(result.complete);
    }

    #[test]
    fn inlines_local_input_and_stops_at_begin_document() {
        let dir = TempDir::new("input");
        fs::write(
            dir.path().join("macros.tex"),
            r"% macros file
\newcommand{\frommacros}{OK}
",
        )
        .unwrap();
        fs::write(
            dir.path().join("body_macros.tex"),
            r"\newcommand{\frombody}{NO}
",
        )
        .unwrap();
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
% \begin{document}
\input{macros}
\newcommand{\before}{YES}
\begin{document}
\newcommand{\late}{NO}
\input{body_macros}
\end{document}
",
        )
        .unwrap();
        project::open(dir.path()).unwrap();

        let result = extract(dir.path(), None).unwrap().unwrap();
        assert_eq!(result.macros.get("frommacros"), Some(&macro_def(0, "OK")));
        assert_eq!(result.macros.get("before"), Some(&macro_def(0, "YES")));
        assert!(!result.macros.contains_key("late"));
        assert!(!result.macros.contains_key("frombody"));
        assert_eq!(result.opaque, vec!["frombody", "late"]);
        assert!(result.complete);
    }

    #[test]
    fn handles_cyclic_input_and_rejects_path_traversal() {
        let outer = TempDir::new("cycle-outer");
        fs::write(
            outer.path().join("secret.tex"),
            r"\newcommand{\leaked}{SECRET}",
        )
        .unwrap();
        let project_dir = outer.path().join("project");
        fs::create_dir(&project_dir).unwrap();
        fs::write(
            project_dir.join("a.tex"),
            r"\documentclass{article}
\newcommand{\fromA}{A}
\input{b}
\input{../secret.tex}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();
        fs::write(
            project_dir.join("b.tex"),
            r"\newcommand{\fromB}{B}
\input{a}
",
        )
        .unwrap();

        let result = extract(&project_dir, Some("a.tex")).unwrap().unwrap();
        assert_eq!(result.macros.get("fromA"), Some(&macro_def(0, "A")));
        assert_eq!(result.macros.get("fromB"), Some(&macro_def(0, "B")));
        assert!(!result.macros.contains_key("leaked"));
        assert!(!result.complete);
        assert!(extract(&project_dir, Some("../secret.tex")).is_err());
    }

    #[test]
    fn skips_optional_default_args_delimited_def_unsafe_bodies_and_reserved_names() {
        let dir = TempDir::new("filters");
        let exact_400 = "a".repeat(400);
        let over_400 = "b".repeat(401);
        let name_64 = "n".repeat(64);
        let name_65 = "m".repeat(65);
        let source = format!(
            r"\documentclass{{article}}
\newcommand{{\opt}}[2][x]{{#1#2}}
\def\pair(#1,#2){{#1}}
\def\sp#1 {{body #1}}
\def\okarg #1{{ok #1}}
\def\okzero {{ok0}}
\newcommand{{\bad}}{{\csname foo\endcsname}}
\newcommand{{\badinput}}{{\input{{other}}}}
\newcommand{{\badat}}{{\@ifstar{{a}}{{b}}}}
\newcommand{{\okprefix}}{{\definition}}
\renewcommand{{\section}}{{nope}}
\DeclareMathOperator{{\cite}}{{nope}}
\newcommand{{\exact}}{{{exact_400}}}
\newcommand{{\toolong}}{{{over_400}}}
\newcommand{{\{name_64}}}{{ok64}}
\newcommand{{\{name_65}}}{{no65}}
\begin{{document}}
Body.
\end{{document}}
"
        );
        fs::write(dir.path().join("main.tex"), source).unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        let macros = &result.macros;
        assert!(!macros.contains_key("opt"));
        assert!(!macros.contains_key("pair"));
        assert!(!macros.contains_key("sp"));
        assert!(!macros.contains_key("bad"));
        assert!(!macros.contains_key("badinput"));
        assert!(!macros.contains_key("badat"));
        assert!(!macros.contains_key("section"));
        assert!(!macros.contains_key("cite"));
        assert!(!macros.contains_key("toolong"));
        assert!(!macros.contains_key(&name_65));
        assert_eq!(macros.get("okarg"), Some(&macro_def(1, "ok #1")));
        assert_eq!(macros.get("okzero"), Some(&macro_def(0, "ok0")));
        assert_eq!(macros.get("okprefix"), Some(&macro_def(0, r"\definition")));
        assert_eq!(macros.get("exact"), Some(&macro_def(0, &exact_400)));
        assert_eq!(macros.get(&name_64), Some(&macro_def(0, "ok64")));
        assert_eq!(
            result.opaque,
            vec!["bad", "badat", "badinput", "cite", "opt", "pair", "section", "sp", "toolong"]
        );
        assert!(result.complete);
    }

    #[test]
    fn returns_none_when_project_or_root_file_is_missing() {
        let outer = TempDir::new("missing");
        let nonexistent = outer.path().join("does-not-exist");
        assert_eq!(extract(&nonexistent, None).unwrap(), None);
        assert!(!nonexistent.exists());

        let bare = outer.path().join("bare");
        fs::create_dir(&bare).unwrap();
        assert_eq!(extract(&bare, None).unwrap(), None);
        assert!(!bare.join(".research").exists());
        assert_eq!(extract(&bare, Some("missing.tex")).unwrap(), None);

        let empty_project = outer.path().join("empty-project");
        fs::create_dir(&empty_project).unwrap();
        project::open(&empty_project).unwrap();
        assert_eq!(extract(&empty_project, None).unwrap(), None);
    }

    #[test]
    fn enforces_depth_file_count_preamble_size_and_macro_count_limits() {
        // Depth > 8 stops early and marks the result incomplete; depth 8 is read.
        let depth_dir = TempDir::new("depth");
        for level in 0..=9 {
            let name = letter_name("depth", level);
            let next = if level < 9 {
                format!("\\input{{level{}}}", level + 1)
            } else {
                String::new()
            };
            let suffix = if level == 0 {
                "\n\\begin{document}\nBody.\n\\end{document}\n"
            } else {
                "\n"
            };
            fs::write(
                depth_dir.path().join(format!("level{level}.tex")),
                format!("\\newcommand{{\\{name}}}{{{level}}}\n{next}{suffix}"),
            )
            .unwrap();
        }
        let depth_result = extract(depth_dir.path(), Some("level0.tex"))
            .unwrap()
            .unwrap();
        for level in 0..=8 {
            let name = letter_name("depth", level);
            assert!(
                depth_result.macros.contains_key(&name),
                "depth {level} should be included"
            );
        }
        assert!(
            !depth_result.macros.contains_key(&letter_name("depth", 9)),
            "depth 9 must not be included"
        );
        assert!(!depth_result.complete);

        // File count > 128 stops reading additional files and marks incomplete.
        let files_dir = TempDir::new("file-count");
        let mut main_src = String::from("\\documentclass{article}\n");
        for idx in 1..=130 {
            let name = letter_name("file", idx);
            fs::write(
                files_dir.path().join(format!("f{idx}.tex")),
                format!("\\newcommand{{\\{name}}}{{{idx}}}\n"),
            )
            .unwrap();
            main_src.push_str(&format!("\\input{{f{idx}}}\n"));
        }
        main_src.push_str("\\begin{document}\n\\end{document}\n");
        fs::write(files_dir.path().join("main.tex"), main_src).unwrap();
        let file_result = extract(files_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        // main.tex is file #1, so f1..=f127 are files #2..=#128; f128..=f130 exceed the bound.
        assert!(file_result.macros.contains_key(&letter_name("file", 127)));
        assert!(!file_result.macros.contains_key(&letter_name("file", 128)));
        assert!(!file_result.complete);

        // Macro count > 1024 keeps at most 1024 macros and marks incomplete.
        let count_dir = TempDir::new("macro-count");
        let mut many = String::from("\\documentclass{article}\n");
        for idx in 0..1050 {
            let name = letter_name("m", idx);
            many.push_str(&format!("\\newcommand{{\\{name}}}{{{idx}}}\n"));
        }
        many.push_str("\\begin{document}\n\\end{document}\n");
        fs::write(count_dir.path().join("main.tex"), many).unwrap();
        let many_result = extract(count_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert_eq!(many_result.macros.len(), 1024);
        assert!(!many_result.complete);

        // Preamble > 512 KiB stops early and marks incomplete.
        let size_dir = TempDir::new("preamble-size");
        let mut huge = String::from("\\documentclass{article}\n\\newcommand{\\early}{1}\n");
        huge.push_str(&" ".repeat(512 * 1024));
        huge.push_str("\n\\newcommand{\\afterlimit}{2}\n\\begin{document}\n\\end{document}\n");
        fs::write(size_dir.path().join("main.tex"), huge).unwrap();
        let size_result = extract(size_dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(size_result.macros.get("early"), Some(&macro_def(0, "1")));
        assert!(!size_result.macros.contains_key("afterlimit"));
        assert!(!size_result.complete);
    }

    #[test]
    fn handles_escaped_percent_linebreaks_non_utf8_and_subfile_includes() {
        let dir = TempDir::new("edge");
        fs::write(dir.path().join("badutf.tex"), [0xff, 0xfe, 0xfd]).unwrap();
        fs::write(dir.path().join("inc.tex"), "\\newcommand{\\frominc}{I}\n").unwrap();
        fs::write(dir.path().join("sub.tex"), "\\newcommand{\\fromsub}{S}\n").unwrap();
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
\newcommand{\pct}{100\%} % trailing comment
\newcommand{\afterbr}{a \\% comment after double backslash
b}
\include{inc}
\subfile{./sub}
\input{badutf}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(result.macros.get("pct"), Some(&macro_def(0, r"100\%")));
        assert_eq!(result.macros.get("afterbr"), Some(&macro_def(0, "a \\\\b")));
        assert_eq!(result.macros.get("frominc"), Some(&macro_def(0, "I")));
        assert_eq!(result.macros.get("fromsub"), Some(&macro_def(0, "S")));
        assert!(!result.complete);
    }

    #[test]
    fn handles_pathological_unclosed_inputs_at_preamble_bound() {
        let def_unclosed_dir = TempDir::new("linear-def-unclosed");
        let mut def_unclosed = String::from("\\newcommand{\\early}{1}\n");
        while def_unclosed.len() < MAX_PREAMBLE_BYTES {
            def_unclosed.push_str("\\def\\a{");
        }
        fs::write(def_unclosed_dir.path().join("main.tex"), def_unclosed).unwrap();
        let result = extract(def_unclosed_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert_eq!(result.macros.len(), 1);
        assert_eq!(result.macros.get("early"), Some(&macro_def(0, "1")));
        assert_eq!(result.opaque, vec!["a"]);
        assert!(result.complete);

        let def_no_brace_dir = TempDir::new("linear-def-no-brace");
        let mut def_no_brace = String::from("\\newcommand{\\before}{ok}\n");
        while def_no_brace.len() < MAX_PREAMBLE_BYTES {
            def_no_brace.push_str("\\def\\a ");
        }
        fs::write(def_no_brace_dir.path().join("main.tex"), def_no_brace).unwrap();
        let result = extract(def_no_brace_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert_eq!(result.macros.len(), 1);
        assert_eq!(result.macros.get("before"), Some(&macro_def(0, "ok")));
        assert_eq!(result.opaque, vec!["a"]);
        assert!(!result.complete);

        let begin_unclosed_dir = TempDir::new("linear-begin-unclosed");
        let mut begin_unclosed = String::new();
        while begin_unclosed.len() < MAX_PREAMBLE_BYTES + 64 * 1024 {
            begin_unclosed.push_str("\\begin{");
        }
        begin_unclosed.push_str("\n\\newcommand{\\after}{NO}\n\\begin{document}\n");
        fs::write(begin_unclosed_dir.path().join("main.tex"), begin_unclosed).unwrap();
        let result = extract(begin_unclosed_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert!(result.macros.is_empty());
        assert!(result.opaque.is_empty());
        assert!(!result.complete);
    }

    #[test]
    fn drops_earlier_definition_when_redefinition_is_rejected() {
        let dir = TempDir::new("rejected-redef");
        let over_400 = "x".repeat(401);
        let source = format!(
            "\\documentclass{{article}}\n\
\\newcommand{{\\foo}}{{OLD}}\n\
\\renewcommand{{\\foo}}[1][default]{{NEW #1}}\n\
\\newcommand{{\\bar}}{{OLD_BAR}}\n\
\\renewcommand{{\\bar}}{{\\ifmmode A\\else B\\fi}}\n\
\\newcommand{{\\baz}}{{OLD_BAZ}}\n\
\\def\\baz(#1,#2){{#1+#2}}\n\
\\newcommand{{\\overlen}}{{OLD_LEN}}\n\
\\newcommand{{\\overlen}}{{{over_400}}}\n\
\\newcommand{{\\badarg}}{{OLD_ARG}}\n\
\\renewcommand{{\\badarg}}[10]{{TOO_MANY}}\n\
\\newcommand{{\\badop}}{{OLD_OP}}\n\
\\DeclareMathOperator{{\\badop}}{{\\csname op\\endcsname}}\n\
\\newcommand{{\\spacedef}}{{OLD_SP}}\n\
\\def\\spacedef#1 {{body #1}}\n\
\\newcommand{{\\kept}}{{STILL_HERE}}\n\
\\begin{{document}}\n\
\\end{{document}}\n"
        );
        fs::write(dir.path().join("main.tex"), source).unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        let macros = &result.macros;
        assert!(!macros.contains_key("foo"));
        assert!(!macros.contains_key("bar"));
        assert!(!macros.contains_key("baz"));
        assert!(!macros.contains_key("overlen"));
        assert!(!macros.contains_key("badarg"));
        assert!(!macros.contains_key("badop"));
        assert!(!macros.contains_key("spacedef"));
        assert_eq!(macros.get("kept"), Some(&macro_def(0, "STILL_HERE")));
        assert_eq!(
            result.opaque,
            vec!["badarg", "badop", "bar", "baz", "foo", "overlen", "spacedef"]
        );
        assert!(result.complete);
    }

    #[test]
    fn providecommand_keeps_existing_definition_when_new_form_is_rejected() {
        let dir = TempDir::new("providecommand-keep");
        let over_400 = "x".repeat(401);
        let source = format!(
            "\\documentclass{{article}}\n\
\\newcommand{{\\first}}{{KEEP}}\n\
\\providecommand{{\\first}}{{IGNORED}}\n\
\\providecommand{{\\first}}[1][default]{{IGNORED_OPT}}\n\
\\providecommand{{\\first}}{{\\ifmmode A\\else B\\fi}}\n\
\\providecommand{{\\first}}[10]{{IGNORED_ARGS}}\n\
\\providecommand{{\\first}}{{{over_400}}}\n\
\\begin{{document}}\n\
\\end{{document}}\n"
        );
        fs::write(dir.path().join("main.tex"), source).unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(result.macros.get("first"), Some(&macro_def(0, "KEEP")));
        assert!(result.opaque.is_empty());
        assert!(result.complete);
    }

    #[test]
    fn strips_tex_comments_newlines_and_indent_while_preserving_control_word_boundary() {
        let dir = TempDir::new("tex-comments");
        fs::write(
            dir.path().join("main.tex"),
            "\\documentclass{article}\n\
\\newcommand{\\word}{hello%\n\
world}\n\
\\newcommand{\\wrapped}{%\n\
  PaperTok%\n\
}\n\
\\newcommand{\\tabbed}{%\n\
\tPaperTok%\n\
}\n\
\\newcommand{\\cmdsep}{\\alpha%\n\
beta}\n\
\\newcommand{\\cmdsepindent}{\\alpha%\n\
  beta}\n\
\\newcommand{\\cmdsepmulti}{\\alpha%\n\
  % middle comment\n\
  beta}\n\
\\newcommand{\\cmdnosep}{\\alpha%\n\
\\beta}\n\
\\newcommand{\\cmdend}{%\n\
  \\alpha%\n\
}\n\
\\newcommand{\\afterdouble}{\\\\alpha%\n\
beta}\n\
\\newcommand{\\pct}{100\\%}\n\
\\newcommand{\\dblpct}{a \\\\% comment\n\
b}\n\
% \\begin{document}\n\
\\newcommand{\\aftercommentedbegin}{YES}\n\
\\begin{document}\n\
\\newcommand{\\afterrealbegin}{NO}\n\
\\end{document}\n",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        let macros = &result.macros;
        assert_eq!(macros.get("word"), Some(&macro_def(0, "helloworld")));
        assert_eq!(macros.get("wrapped"), Some(&macro_def(0, "PaperTok")));
        assert_eq!(macros.get("tabbed"), Some(&macro_def(0, "PaperTok")));
        assert_eq!(macros.get("cmdsep"), Some(&macro_def(0, r"\alpha beta")));
        assert_eq!(
            macros.get("cmdsepindent"),
            Some(&macro_def(0, r"\alpha beta"))
        );
        assert_eq!(
            macros.get("cmdsepmulti"),
            Some(&macro_def(0, r"\alpha beta"))
        );
        assert_eq!(macros.get("cmdnosep"), Some(&macro_def(0, r"\alpha\beta")));
        assert_eq!(macros.get("cmdend"), Some(&macro_def(0, r"\alpha")));
        assert_eq!(
            macros.get("afterdouble"),
            Some(&macro_def(0, r"\\alphabeta"))
        );
        assert_eq!(macros.get("pct"), Some(&macro_def(0, r"100\%")));
        assert_eq!(macros.get("dblpct"), Some(&macro_def(0, r"a \\b")));
        assert_eq!(
            macros.get("aftercommentedbegin"),
            Some(&macro_def(0, "YES"))
        );
        assert!(!macros.contains_key("afterrealbegin"));
        assert_eq!(result.opaque, vec!["afterrealbegin"]);
        assert!(result.complete);
    }

    #[test]
    fn reports_names_defined_in_forms_it_cannot_expand_as_opaque() {
        let dir = TempDir::new("opaque-forms");
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
\let\epsilon\varepsilon
\DeclareRobustCommand{\S}{Sys}
\NewDocumentCommand{\P}{m}{#1}
\renewcommand{\O}[1][x]{#1}
\def\L(#1){#1}
\renewcommand{\emph}[1]{\textbf{#1}}
\providecommand{\H}{h}
\newcommand{\ok}{fine}
\newtheorem{thm}{Theorem}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(
            result.opaque,
            vec!["H", "L", "O", "P", "S", "emph", "epsilon"]
        );
        assert_eq!(result.macros.len(), 1);
        assert_eq!(result.macros.get("ok"), Some(&macro_def(0, "fine")));
        assert!(result.complete);
    }

    #[test]
    fn a_later_accepted_definition_clears_an_opaque_name_and_a_rejected_one_sets_it() {
        let dir = TempDir::new("order-wins");
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
\let\a\b
\renewcommand{\a}{A}
\newcommand{\c}{C}
\renewcommand{\c}[1][x]{#1}
\newcommand{\d}{D}
\providecommand{\d}{E}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        // `\a` was a copy that has already run when the later definition is read.
        assert_result(&result, &[("a", 0, "A"), ("d", 0, "D")], &["c"], true);
    }

    #[test]
    fn names_defined_in_the_document_body_are_opaque_even_when_the_preamble_defined_them() {
        let dir = TempDir::new("body-opaque");
        fs::write(
            dir.path().join("section.tex"),
            r"\renewcommand{\x}{Z}
\def\w{W}
",
        )
        .unwrap();
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{article}
\newcommand{\x}{X}
\newcommand{\y}{Y}
\begin{document}
\input{section}
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(result.macros.len(), 1);
        assert_eq!(result.macros.get("y"), Some(&macro_def(0, "Y")));
        assert_eq!(result.opaque, vec!["w", "x"]);
        assert!(result.complete);
    }

    #[test]
    fn reads_local_packages_and_classes_and_ignores_missing_ones() {
        let dir = TempDir::new("local-pkg-cls");
        fs::write(dir.path().join("local.cls"), "\\newcommand{\\cls}{C}\n").unwrap();
        fs::write(
            dir.path().join("mine.sty"),
            "\\newcommand{\\sty}{S}\n\\let\\q\\r\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("main.tex"),
            r"\documentclass{local}
\usepackage[opt]{mine,amsmath}
\begin{document}
Body.
\end{document}
",
        )
        .unwrap();

        let result = extract(dir.path(), Some("main.tex")).unwrap().unwrap();
        assert_eq!(result.macros.get("cls"), Some(&macro_def(0, "C")));
        assert_eq!(result.macros.get("sty"), Some(&macro_def(0, "S")));
        assert_eq!(result.macros.len(), 2);
        assert_eq!(result.opaque, vec!["q"]);
        assert!(result.complete);

        // Also follow \LoadClass and \RequirePackage recursively from local classes/packages.
        let nested_dir = TempDir::new("local-loadclass-require");
        fs::write(
            nested_dir.path().join("base.cls"),
            "\\newcommand{\\frombase}{B}\n",
        )
        .unwrap();
        fs::write(
            nested_dir.path().join("helper.sty"),
            "\\newcommand{\\fromhelper}{H}\n",
        )
        .unwrap();
        fs::write(
            nested_dir.path().join("child.cls"),
            "\\LoadClass[11pt]{base}\n\\RequirePackage[utf8]{helper,hyperref}\n",
        )
        .unwrap();
        fs::write(
            nested_dir.path().join("main.tex"),
            "\\documentclass{child}\n\\begin{document}\nBody.\n\\end{document}\n",
        )
        .unwrap();
        let nested = extract(nested_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert_eq!(nested.macros.get("frombase"), Some(&macro_def(0, "B")));
        assert_eq!(nested.macros.get("fromhelper"), Some(&macro_def(0, "H")));
        assert!(nested.opaque.is_empty());
        assert!(nested.complete);
    }

    #[test]
    fn is_incomplete_when_a_bound_is_reached_or_an_existing_file_cannot_be_read() {
        // File count > 128 -> incomplete.
        let files_dir = TempDir::new("incomplete-files");
        let mut main_src = String::from("\\documentclass{article}\n\\begin{document}\n");
        for idx in 1..=128 {
            fs::write(files_dir.path().join(format!("s{idx}.tex")), "hello\n").unwrap();
            main_src.push_str(&format!("\\input{{s{idx}}}\n"));
        }
        main_src.push_str("\\end{document}\n");
        fs::write(files_dir.path().join("main.tex"), main_src).unwrap();
        assert!(
            !extract(files_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Preamble bytes > 512 KiB -> incomplete.
        let pre_dir = TempDir::new("incomplete-preamble");
        let mut pre_src = String::from("\\documentclass{article}\n");
        pre_src.push_str(&" ".repeat(512 * 1024 + 1));
        pre_src.push_str("\n\\begin{document}\n\\end{document}\n");
        fs::write(pre_dir.path().join("main.tex"), pre_src).unwrap();
        assert!(
            !extract(pre_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Total bytes > 8 MiB -> incomplete.
        let total_dir = TempDir::new("incomplete-total");
        let half = "a".repeat(4 * 1024 * 1024 + 1024);
        fs::write(total_dir.path().join("part1.tex"), &half).unwrap();
        fs::write(total_dir.path().join("part2.tex"), &half).unwrap();
        fs::write(
            total_dir.path().join("main.tex"),
            "\\begin{document}\n\\input{part1}\n\\input{part2}\n\\end{document}\n",
        )
        .unwrap();
        assert!(
            !extract(total_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Macro count > 1024 -> incomplete.
        let macro_dir = TempDir::new("incomplete-macros");
        let mut macro_src = String::new();
        for idx in 0..1025 {
            let name = letter_name("m", idx);
            macro_src.push_str(&format!("\\newcommand{{\\{name}}}{{x}}\n"));
        }
        macro_src.push_str("\\begin{document}\n\\end{document}\n");
        fs::write(macro_dir.path().join("main.tex"), macro_src).unwrap();
        assert!(
            !extract(macro_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Opaque count > 4096 -> incomplete.
        let opaque_dir = TempDir::new("incomplete-opaque");
        let mut opaque_src = String::new();
        for idx in 0..4097 {
            let name = letter_name("o", idx);
            opaque_src.push_str(&format!("\\let\\{name}\\relax\n"));
        }
        opaque_src.push_str("\\begin{document}\n\\end{document}\n");
        fs::write(opaque_dir.path().join("main.tex"), opaque_src).unwrap();
        let opaque_result = extract(opaque_dir.path(), Some("main.tex"))
            .unwrap()
            .unwrap();
        assert_eq!(opaque_result.opaque.len(), 4096);
        assert!(!opaque_result.complete);

        // Include depth > 8 -> incomplete.
        let depth_dir = TempDir::new("incomplete-depth");
        for level in 0..=9 {
            let next = if level < 9 {
                format!("\\input{{d{}}}\n", level + 1)
            } else {
                String::new()
            };
            fs::write(depth_dir.path().join(format!("d{level}.tex")), next).unwrap();
        }
        assert!(
            !extract(depth_dir.path(), Some("d0.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Symbolic link to a file inside the project -> incomplete.
        let sym_dir = TempDir::new("incomplete-symlink");
        fs::write(sym_dir.path().join("real.tex"), "\\newcommand{\\r}{R}\n").unwrap();
        platform::symlink(
            sym_dir.path().join("real.tex"),
            sym_dir.path().join("link.tex"),
        )
        .unwrap();
        fs::write(
            sym_dir.path().join("main.tex"),
            "\\input{link}\n\\begin{document}\n\\end{document}\n",
        )
        .unwrap();
        assert!(
            !extract(sym_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Non-UTF-8 file -> incomplete.
        let utf_dir = TempDir::new("incomplete-utf8");
        fs::write(utf_dir.path().join("bad.tex"), [0xff, 0xfe]).unwrap();
        fs::write(
            utf_dir.path().join("main.tex"),
            "\\input{bad}\n\\begin{document}\n\\end{document}\n",
        )
        .unwrap();
        assert!(
            !extract(utf_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );

        // Missing file -> still complete.
        let missing_dir = TempDir::new("complete-missing");
        fs::write(
            missing_dir.path().join("main.tex"),
            "\\input{nope}\n\\begin{document}\n\\input{also_nope}\n\\end{document}\n",
        )
        .unwrap();
        assert!(
            extract(missing_dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        );
    }

    fn project(files: &[(&str, &str)]) -> Preamble {
        let dir = TempDir::new("round3");
        for (name, content) in files {
            let path = dir.path().join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, content).unwrap();
        }
        extract(dir.path(), Some("main.tex")).unwrap().unwrap()
    }

    fn preamble(lines: &str) -> String {
        format!(
            "\\documentclass{{article}}\n{lines}\n\\begin{{document}}\nBody.\n\\end{{document}}\n"
        )
    }

    fn run_preamble(lines: &str) -> Preamble {
        project(&[("main.tex", &preamble(lines))])
    }

    /// Expected macros: name, argument count and body.
    type Macros<'a> = &'a [(&'a str, u8, &'a str)];

    fn assert_result(
        result: &Preamble,
        macros: &[(&str, u8, &str)],
        opaque: &[&str],
        complete: bool,
    ) {
        let expected: PreambleMacros = macros
            .iter()
            .map(|(name, args, body)| (name.to_string(), macro_def(*args, body)))
            .collect();
        assert_eq!(result.macros, expected);
        assert_eq!(result.opaque, opaque);
        assert_eq!(result.complete, complete);
    }

    #[test]
    fn name_references_include_opaque_and_expandable_definitions() {
        for (definition, name) in [
            (
                r"\NewDocumentCommand{\hiddenref}{m}{\nameref{#1}}",
                "hiddenref",
            ),
            (r"\let\myref\nameref", "myref"),
        ] {
            let result = project(&[
                ("main.tex", &preamble(r"\input{defs}")),
                ("defs.tex", definition),
            ]);
            assert_result(&result, &[], &[name], true);
            assert!(result.name_references);
        }
        let wrapper = run_preamble(r"\newcommand{\myref}[1]{\Nameref{#1}}");
        assert_result(&wrapper, &[("myref", 1, r"\Nameref{#1}")], &[], true);
        let json = serde_json::to_value(&wrapper).unwrap();
        assert_eq!(json["nameReferences"], true);
    }

    #[test]
    fn name_references_cover_read_files_even_past_the_preamble_bound() {
        for word in [r"\mynameref", r"\zTiTleRef", r"\titleref"] {
            let result = project(&[
                ("main.tex", &preamble(r"\usepackage{local}")),
                ("local.sty", word),
            ]);
            assert!(result.name_references);
        }
        let large = format!(
            r"\newcommand{{\bigref}}[1]{{{}\nameref{{#1}}}}",
            "x".repeat(MAX_MACRO_BODY_BYTES)
        );
        let result = run_preamble(&large);
        assert!(result.name_references);
        assert_result(&result, &[], &["bigref"], true);
        let long = format!("{}\\nameref", "x".repeat(MAX_PREAMBLE_BYTES + 1));
        let result = run_preamble(&long);
        assert!(!result.complete);
        assert!(result.name_references);
        let body = project(&[("main.tex", r"\begin{document}\titleref{x}\end{document}")]);
        assert!(body.name_references);
    }

    #[test]
    fn name_references_require_a_control_word_and_default_to_false() {
        for line in [
            "",
            r"\usepackage{nameref}",
            r"% \Nameref",
            r"\\nameref",
            r"\ref{x}",
        ] {
            assert!(!run_preamble(line).name_references, "{line}");
        }
        let old = r#"{"macros":{},"opaque":[],"complete":true}"#;
        assert!(
            !serde_json::from_str::<Preamble>(old)
                .unwrap()
                .name_references
        );
    }

    #[test]
    fn a_definition_is_accepted_only_at_top_level() {
        for (line, opaque) in [
            (
                r"\DeclareRobustCommand{\setup}{\renewcommand{\S}{X}}",
                &["S", "setup"][..],
            ),
            (r"\newenvironment{e}{\renewcommand{\S}{X}}{}", &["S"]),
            (r"{\renewcommand{\S}{X}}", &["S"]),
            (r"\begingroup\renewcommand{\S}{X}\endgroup", &["S"]),
            (r"\ifx\S\undefined\def\S{X}\fi", &["S"]),
            (r"\@ifundefined{S}{\newcommand{\S}{X}}{}", &["S"]),
            (r"\iffalse\renewcommand{\S}{X}\fi", &["S"]),
        ] {
            let result = run_preamble(line);
            assert_eq!(result.opaque, opaque, "{line}");
            assert!(result.macros.is_empty(), "{line}: {:?}", result.macros);
            assert!(result.complete, "{line}");
        }

        let after_closed =
            run_preamble(r"\newif\ifdraft\ifdraft\newcommand{\a}{A}\fi\newcommand{\b}{B}");
        assert_result(&after_closed, &[("b", 0, "B")], &["a", "ifdraft"], true);
        let newif_alone = run_preamble(r"\newif\ifdraft\newcommand{\c}{C}");
        assert_result(&newif_alone, &[("c", 0, "C")], &["ifdraft"], true);
        let ifthenelse =
            run_preamble(r"\ifthenelse{\boolean{x}}{\newcommand{\a}{A}}{}\newcommand{\d}{D}");
        assert_result(&ifthenelse, &[("d", 0, "D")], &["a"], true);
        let filecontents = run_preamble(
            r"\begin{filecontents}{x.tex}\newcommand{\S}{X}\end{filecontents}\newcommand{\e}{E}",
        );
        assert_result(&filecontents, &[("e", 0, "E")], &["S"], true);
        let optional_argument =
            run_preamble(r"\DeclareRobustCommand\x[1][\newcommand{\b}{X}]{#1}\newcommand{\f}{F}");
        assert_result(&optional_argument, &[("f", 0, "F")], &["b", "x"], true);
        let endinput = run_preamble(r"\newcommand{\a}{A}\endinput\newcommand{\b}{B}");
        assert_result(&endinput, &[("a", 0, "A")], &["b"], true);
    }

    #[test]
    fn definitions_inside_bodies_and_groups_are_seen() {
        let nested = run_preamble(r"\newcommand{\setup}{\renewcommand{\S}{X}}");
        assert_result(&nested, &[], &["S", "setup"], true);
        let let_inside = run_preamble(r"\def\setup{\let\S\relax}");
        assert_result(&let_inside, &[], &["S", "setup"], true);
        let argument = run_preamble(r"\AtBeginDocument{\renewcommand{\S}{X}}\newcommand{\ok}{K}");
        assert_result(&argument, &[("ok", 0, "K")], &["S"], true);
        let deep = run_preamble(r"\newcommand{\wrap}{\def\inner{\def\S{X}}}");
        assert_result(&deep, &[], &["S", "inner", "wrap"], true);

        // A command whose body is a definer alone is a definer too: what it defines is read
        // as that definer would. A body that merely holds a definer does not make one.
        let alias = run_preamble(
            r"\newcommand{\nc}{\newcommand}\nc{\rnc}{\renewcommand}\nc{\bra}[1]{<#1|}\rnc{\O}{Z}\newcommand{\ok}{K}",
        );
        assert_result(
            &alias,
            &[("O", 0, "Z"), ("bra", 1, "<#1|"), ("ok", 0, "K")],
            &["nc", "rnc"],
            true,
        );
        let let_alias = run_preamble(r"\let\ncm\newcommand\ncm{\P}{Y}");
        assert_result(&let_alias, &[("P", 0, "Y")], &["ncm"], true);
        let not_alias = project(&[(
            "main.tex",
            "\\newcommand{\\setup}{\\def\\x{}}\n\\begin{document}\n\\setup\\emph{a}\n\\end{document}\n",
        )]);
        assert_result(&not_alias, &[], &["setup", "x"], true);
    }

    #[test]
    fn definitions_written_with_an_alias_of_a_definer_are_read_as_that_definer() {
        let nc = run_preamble(r"\newcommand{\nc}{\newcommand}\nc{\foo}{bar}\nc{\two}[1]{<#1>}");
        assert_result(&nc, &[("foo", 0, "bar"), ("two", 1, "<#1>")], &["nc"], true);
        let rnc = run_preamble(r"\let\rnc\renewcommand\newcommand{\a}{A}\rnc{\a}{B}");
        assert_result(&rnc, &[("a", 0, "B")], &["rnc"], true);
        let opt = run_preamble(r"\newcommand{\nc}{\newcommand}\nc{\opt}[1][x]{#1}");
        assert_result(&opt, &[], &["nc", "opt"], true);
        let grouped = run_preamble(r"{\newcommand{\nc}{\newcommand}}\nc{\foo}{bar}");
        assert_result(&grouped, &[], &["foo", "nc"], true);
        let ended =
            run_preamble(r"\newcommand{\nc}{\newcommand}\renewcommand{\nc}{X}\nc{\foo}{bar}");
        // The alias ends; its definition was not accepted, which has already run.
        assert!(!ended.macros.contains_key("foo"));
        assert_result(&ended, &[("nc", 0, "X")], &[], true);
        let chained = run_preamble(
            r"\newcommand{\nc}{\newcommand}\let\ncc=\nc\ncc{\b}{B}\def\dd{\def}\dd\e{E}",
        );
        assert_result(
            &chained,
            &[("b", 0, "B"), ("e", 0, "E")],
            &["dd", "nc", "ncc"],
            true,
        );
    }

    #[test]
    fn computed_name_rejects_a_loops_literal_readback() {
        let answer = project(&[
            ("main.tex", &preamble(r"\input{drawing}\drawentry")),
            (
                "drawing.tex",
                r"\newcommand{\drawentry}{\foreach \piece in {one,two}{\expandafter\xdef\csname shelf\piece\endcsname{entry}\csname shelf\piece\endcsname}\csname shelfone\endcsname}",
            ),
        ]);
        assert!(!answer.complete);
    }

    #[test]
    fn computed_name_rejects_an_aliased_terminator() {
        let result = run_preamble(
            r"\let\piece\endcsname\expandafter\def\csname shelf\piece\endcsname{entry}",
        );
        assert!(!result.complete);
        for (alias, complete) in [("other", true), ("piece", false)] {
            let source = format!(
                r"\let\{alias}\value;\expandafter\def\csname shelf\piece\endcsname{{entry}}"
            );
            assert_eq!(run_preamble(&source).complete, complete, "{alias}");
        }
    }

    #[test]
    fn computed_name_accepts_a_loop_with_private_readbacks() {
        let body = r"\foreach \index in {one,two}{\expandafter\xdef\csname slot\index\endcsname{entry}}\csname slot\nextindex\endcsname";
        assert!(run_preamble(&format!(r"\newcommand{{\drawentry}}{{{body}}}\drawentry")).complete);
        for definer in ["def", "edef", "gdef", "xdef"] {
            assert!(
                run_preamble(&format!(
                    r"\def\piece{{A2}}\expandafter\{definer}\csname slot\piece\endcsname{{entry}}"
                ))
                .complete
            );
        }
    }

    #[test]
    fn computed_name_rejects_early_tail() {
        assert!(!run_preamble(r"\let\stopword\endcsname{\expandafter\let\csname slot\stopword\let\later\value\endcsname\relax}").complete);
    }

    #[test]
    fn computed_name_rejects_consumed_expansion() {
        assert!(
            !run_preamble(r"{\noexpand\expandafter\def\csname slot\piece\endcsname{entry}}")
                .complete
        );
    }

    #[test]
    fn computed_name_rejects_indirect_case_fold() {
        assert!(
            !run_preamble(
                r"\csname lowercase\endcsname{\expandafter\def\csname SLOT\piece\endcsname{entry}}"
            )
            .complete
        );
    }

    #[test]
    fn computed_name_rejects_environment_collision() {
        assert!(
            !run_preamble(
                r"\newenvironment{slotone}{}{}\expandafter\def\csname slot\piece\endcsname{entry}"
            )
            .complete
        );
    }

    #[test]
    fn computed_name_rejects_generated_counter_prefix() {
        assert!(
            !run_preamble(r"\newcounter{row}\expandafter\def\csname thero\piece\endcsname{entry}")
                .complete
        );
    }

    #[test]
    fn computed_name_rejects_switch_definer() {
        assert!(
            !run_preamble(r"\def\piece{one}\expandafter\newif\csname ifslot\piece\endcsname")
                .complete
        );
        for (definer, complete) in [("def", true), ("newif", false)] {
            let source =
                format!(r"{{\expandafter\{definer}\csname slot\piece\endcsname{{entry}}}}");
            assert_eq!(run_preamble(&source).complete, complete, "{definer}");
        }
    }

    #[test]
    fn computed_name_rejects_word_after_verbatim_delimiter() {
        assert!(!run_preamble(r"\def\piece{X}\expandafter\def\csname LaTe\piece\endcsname{entry}\verb\example\\LaTeX").complete);
    }

    #[test]
    fn computed_name_rejects_late_delimiter() {
        assert!(!run_preamble(r"\def\slotter#1{\expandafter\def\csname row\iffalse\endcsname\fi#1\endcsname{entry}}").complete);
    }

    #[test]
    fn computed_name_checks_the_whole_written_form() {
        for (prefix, complete) in [("qzv", true), ("qz", false)] {
            let source = format!(r";\expandafter\def\csname {prefix}\piece\endcsname{{entry}}");
            assert_eq!(run_preamble(&source).complete, complete, "{prefix}");
        }
        for definition in [
            r"\;\expandafter\def\csname slot\piece\endcsname{entry}",
            r"=\expandafter\def\csname slot\piece\endcsname{entry}",
            r";\expandafter\def{\csname slot\piece\endcsname}{entry}",
            r";\expandafter\def\csname sl\piece\endcsname{entry}",
            r";\expandafter\def\csname slot\piece\endcsname#1{entry}",
            r";\let\make\def;\expandafter\make\csname slot\piece\endcsname{entry}",
            r";\let\expandit\expandafter;\expandit\def\csname slot\piece\endcsname{entry}",
        ] {
            assert!(!run_preamble(definition).complete, "{definition}");
        }
    }

    #[test]
    fn computed_name_checks_its_suffix_in_every_file() {
        let drawing = r"{\expandafter\def\csname slot\piece\endcsname{entry}}";
        for other in [
            r"\let\piece\relax",
            r"\futurelet\piece\helper",
            r"\def\piece#1{one}",
            r"\def\piece{\other}\def\piece{one}",
            r"\newcommand{\piece}[1]{one}",
            r"\ifsl condition\fi",
            r"\csname slot\meaning\endcsname",
            r"\csname slot\ifcase\endcsname",
            r"\csname other\piece\endcsname",
            r"\@nameuse{other}",
            r"\csuse{other}",
            r"% the word slot is in a comment",
        ] {
            for main in [
                r"\input{other}\input{drawing}",
                r"\input{drawing}\input{other}",
            ] {
                assert!(
                    !project(&[
                        ("main.tex", &preamble(main)),
                        ("drawing.tex", drawing),
                        ("other.tex", other)
                    ])
                    .complete,
                    "{other}"
                );
            }
        }
    }

    #[test]
    fn computed_name_requires_contiguous_tokens_at_each_boundary() {
        for (left, right) in [
            (r";\expandafter", r"\def\csname slot\piece\endcsname{entry}"),
            (r";\expandafter\def", r"\csname slot\piece\endcsname{entry}"),
            (r";\expandafter\def\csname", r"slot\piece\endcsname{entry}"),
            (
                r";\expandafter\def\csname slot\piece",
                r"\second\endcsname{entry}",
            ),
            (r";\expandafter\def\csname slot\piece", r"\endcsname{entry}"),
            (r";\expandafter\def\csname slot\piece\endcsname", "{entry}"),
        ] {
            for (separator, complete) in [(" \n ", true), (" \n \n ", false)] {
                let source = format!("{left}{separator}{right}");
                assert_eq!(run_preamble(&source).complete, complete, "{source}");
            }
        }
    }

    #[test]
    fn computed_name_requires_classifiable_suffix_words() {
        let candidate = r"{\expandafter\def\csname slot\piece\endcsname{entry}}";
        assert!(
            run_preamble(&format!(r"\DeclareFontFamily{{T1}}{{demo}}{{}}{candidate}")).complete
        );
        for (target, complete) in [("other", true), ("piece", false)] {
            let source = format!(r"\def\{target}@suffix{{one}}{candidate}");
            assert_eq!(run_preamble(&source).complete, complete, "{target}");
        }
        for (length, complete) in [
            (MAX_MACRO_NAME_BYTES, true),
            (MAX_MACRO_NAME_BYTES + 1, false),
        ] {
            let word = "z".repeat(length);
            let source = format!(r"{{\expandafter\def\csname slot\{word}\endcsname{{entry}}}}");
            assert_eq!(run_preamble(&source).complete, complete);
        }
    }

    #[test]
    fn computed_name_checks_raw_input_and_the_readback_position() {
        let definition = r"{\expandafter\def\csname slot\piece\endcsname{entry}}";
        for (extra, complete) in [
            ("% ordinary comment", true),
            ("% contains ^^", false),
            (r"% \aftergroup", false),
            (r"% \afterassignment", false),
            (r"% \UseName", false),
            (r"\relax\csname slot\piece\endcsname", true),
            (r"\expandafter\relax\csname slot\piece\endcsname", false),
            (r"\expandafter\font\csname slot\piece\endcsname", false),
            (r"\!\csname slot\piece\endcsname", true),
            (r"\expandafter\!\csname slot\piece\endcsname", false),
        ] {
            assert_eq!(
                run_preamble(&format!("{definition}\n{extra}")).complete,
                complete,
                "{extra}"
            );
        }
    }

    #[test]
    fn computed_names_use_the_literal_macro_and_opaque_capacity() {
        for (definer, limit) in [("def", MAX_MACROS), ("gdef", MAX_OPAQUE)] {
            let mut source = String::new();
            for i in 0..limit - 1 {
                let name = letter_name("entry", i);
                source.push_str(&format!(r"\{definer}\{name}{{one}}"));
            }
            for (count, complete) in [(1, true), (2, false)] {
                let private = format!(r"\expandafter\{definer}\csname slot\piece\endcsname{{one}}");
                let actual = run_preamble(&format!("{source}{}", private.repeat(count)));
                assert_eq!(actual.complete, complete, "{definer} {count}");
            }
        }
    }

    #[test]
    fn computed_name_requires_literal_initial_letters_and_no_parameter() {
        for name in [r"\piece", "#1", "shelf#1"] {
            let source =
                format!(r"\def\drawentry#1{{\expandafter\xdef\csname {name}\endcsname{{entry}}}}");
            assert!(!run_preamble(&source).complete, "{name}");
        }
    }

    #[test]
    fn computed_name_must_be_disjoint_from_written_and_string_defined_names() {
        let drawing = r"{\expandafter\def\csname shelf\piece\endcsname{entry}}";
        for conflict in [
            r"\def\shelf{previous}",
            r"\shelfone",
            r"\csdef{shelfone}{previous}",
            r"\csdef{shelf@one}{previous}",
            r"\@namedef{shelfone}{previous}",
            r"\expandafter\def\csname shelfone\endcsname{previous}",
        ] {
            for main in [
                preamble(&format!(r"{conflict}\input{{drawing}}")),
                format!(r"\input{{drawing}}\begin{{document}}{conflict}\end{{document}}"),
            ] {
                assert!(
                    !project(&[("main.tex", &main), ("drawing.tex", drawing)]).complete,
                    "{main}"
                );
            }
        }
    }

    #[test]
    fn computed_name_checks_a_word_after_a_verbatim_percent() {
        let main = "\\input{drawing}\n\\begin{document}\n\\verb|%|\\shelfone\n\\end{document}";
        let drawing = r"\def\piece{one}\expandafter\def\csname shelf\piece\endcsname{Printed text}";
        assert!(!project(&[("main.tex", main), ("drawing.tex", drawing)]).complete);
    }

    #[test]
    fn computed_name_must_be_disjoint_from_reserved_and_unsafe_names() {
        for prefix in ["sec", "the", "openo"] {
            let source = format!(r"\expandafter\def\csname {prefix}\piece\endcsname{{entry}}");
            assert!(!run_preamble(&source).complete, "{prefix}");
        }
    }

    #[test]
    fn computed_name_requires_stable_letter_tokens() {
        for transform in [r"\lowercase{ABC}", r"\uppercase{abc}", r"\catcode115=13"] {
            let main = format!(r"\input{{drawing}}\begin{{document}}{transform}\end{{document}}");
            assert!(
                !project(&[
                    ("main.tex", &main),
                    (
                        "drawing.tex",
                        r"{\expandafter\def\csname shelf\piece\endcsname{entry}}"
                    )
                ])
                .complete
            );
        }
    }

    #[test]
    fn computed_name_preserves_a_literal_definers_unreadable_body() {
        for definition in [
            r"\def\fresh",
            r"\expandafter\def\csname shelf\piece\endcsname",
        ] {
            let main = format!(r"\newcommand{{\drawentry}}{{{definition}}}\drawentry");
            assert!(!run_preamble(&main).complete, "{definition}");
        }
    }

    #[test]
    fn computed_name_needs_exactly_one_expansion_before_the_definer() {
        for definition in [
            r"\def\csname shelf\piece\endcsname{entry}",
            r"\expandafter\expandafter\expandafter\def\csname shelf\piece\endcsname{entry}",
            r"\expandafter\def\expandafter\csname shelf\piece\endcsname{entry}",
        ] {
            assert!(!run_preamble(definition).complete, "{definition}");
        }
    }

    #[test]
    fn computed_name_conflict_returns_the_original_partial_preamble() {
        let result = run_preamble(
            r"\def\earlier{yes}\expandafter\xdef\csname shelf\piece\endcsname{entry}\def\later{no}\shelfone",
        );
        assert_result(&result, &[("earlier", 0, "yes")], &[], false);
    }

    #[test]
    fn names_given_through_csname_name_strings_and_parameters() {
        let review = run_preamble(
            r"\expandafter\def\csname S\endcsname{X}\@namedef{P}{Y}\expandafter\let\csname O\endcsname\relax",
        );
        assert_result(&review, &[], &["O", "P", "S"], true);
        let dynamic = run_preamble(r"\expandafter\def\csname foo#1\endcsname{}");
        assert!(!dynamic.complete);
        let non_letter = run_preamble(r"\expandafter\def\csname ver@#1\endcsname{}");
        assert_result(&non_letter, &[], &[], true);
        let parameter = run_preamble(r"\newcommand{\mk}[1]{\def#1{x}}");
        assert!(!parameter.complete);
        let strings = run_preamble(
            r"\csdef{T}{x}\cslet{U}\relax\letcs\V{W}\undef\Z\csdef{a1}{no}\let\expandafter\Q\csname Y\endcsname\expandafter\newcommand\csname R\endcsname{r}",
        );
        assert_result(&strings, &[], &["Q", "R", "T", "U", "V", "Z"], true);
    }

    #[test]
    fn local_classes_and_packages_are_infrastructure() {
        let class = r"\def\section{\@startsection{section}{1}{0pt}{1ex}{1ex}{\bfseries}}
\renewcommand\footnote[1]{[#1]}
\expandafter\def\csname foo#1\endcsname{}
\def\x@y{XY}
\newcommand{\cls}{C}
\let\H\relax
";
        let result = project(&[
            ("local.cls", class),
            (
                "main.tex",
                "\\documentclass{local}\n\\begin{document}\nBody.\n\\end{document}\n",
            ),
        ]);
        assert_result(&result, &[("cls", 0, "C")], &["H"], true);
        let in_root = run_preamble(r"\def\section{X}");
        assert_result(&in_root, &[], &["section"], true);
    }

    #[test]
    fn every_way_of_reading_a_file_is_followed() {
        let redefines = r"\let\epsilon\varepsilon";
        let body = |inner: &str| {
            format!("\\documentclass{{article}}\n\\begin{{document}}\n{inner}\n\\end{{document}}\n")
        };
        let cases: Vec<Vec<(&str, String)>> = vec![
            vec![("main.tex", preamble(r"\input macros"))],
            vec![("main.tex", body(r"\input macros"))],
            vec![(
                "main.tex",
                preamble(r"\IfFileExists{macros.tex}{\input{macros}}{}"),
            )],
            vec![("main.tex", preamble(r"\InputIfFileExists{macros}{}{}"))],
            vec![("main.tex", preamble(r"\ifdefined\x\include{macros}\fi"))],
            vec![("main.tex", preamble(r"{\subfile{macros}}"))],
            vec![
                ("main.tex", preamble(r"\import{sub/}{macros}")),
                ("sub/macros.tex", redefines.to_string()),
            ],
            vec![
                ("main.tex", preamble(r"\subimport{sub/}{macros}")),
                ("sub/macros.tex", redefines.to_string()),
            ],
            vec![
                (
                    "main.tex",
                    "\\documentclass{d}\n\\begin{document}\n\\end{document}\n".to_string(),
                ),
                ("d.cls", r"\LoadClassWithOptions{base}".to_string()),
                ("base.cls", redefines.to_string()),
            ],
            vec![
                ("main.tex", preamble(r"\usepackage{p}")),
                ("p.sty", r"\RequirePackageWithOptions{q}".to_string()),
                ("q.sty", redefines.to_string()),
            ],
        ];
        for mut files in cases {
            if !files.iter().any(|(name, _)| {
                name.contains('/') || name.ends_with(".cls") || name.ends_with(".sty")
            }) {
                files.push(("macros.tex", redefines.to_string()));
            }
            let borrowed: Vec<(&str, &str)> = files
                .iter()
                .map(|(name, text)| (*name, text.as_str()))
                .collect();
            let result = project(&borrowed);
            assert_result(&result, &[], &["epsilon"], true);
        }

        let grouped = project(&[
            ("main.tex", &preamble(r"{\input{defs}}\newcommand{\ok}{K}")),
            ("defs.tex", r"\newcommand{\x}{X}"),
        ]);
        assert_result(&grouped, &[("ok", 0, "K")], &["x"], true);

        let tex_first = project(&[
            ("main.tex", &preamble(r"\input{macros}")),
            ("macros.tex", redefines),
            ("macros", r"\newcommand{\zz}{plain}"),
        ]);
        assert_result(&tex_first, &[], &["epsilon"], true);

        let outside = run_preamble(r"\import{../}{x}");
        assert!(!outside.complete);
        let inside_import = project(&[
            ("main.tex", &preamble(r"\import{sub/}{a}")),
            ("sub/a.tex", r"\input{b}"),
        ]);
        assert!(!inside_import.complete);
    }

    #[test]
    fn include_resolution_is_bounded() {
        let repeated = "\\input{a}\\input{nope}".repeat(600);
        let result = project(&[
            ("main.tex", &preamble(&repeated)),
            ("a.tex", r"\newcommand{\froma}{A}"),
        ]);
        assert_result(&result, &[("froma", 0, "A")], &[], true);

        // No `\documentclass` line here: a class name is an include target too.
        let distinct = |count: usize| {
            let inputs: String = (0..count)
                .map(|index| format!("\\input{{nope{index}}}"))
                .collect();
            project(&[(
                "main.tex",
                &format!("{inputs}\n\\begin{{document}}\n\\end{{document}}\n"),
            )])
        };
        assert!(distinct(512).complete);
        assert!(!distinct(513).complete);
    }

    #[test]
    fn blanks_before_star_at_signs_comment_paragraphs_and_words_without_names() {
        let star = run_preamble(r"\renewcommand *{\S}{X}");
        assert_result(&star, &[("S", 0, "X")], &[], true);

        let at_in_tex = run_preamble(r"\def\S@x{Z}");
        assert_result(&at_in_tex, &[], &["S"], true);
        let at_letter = run_preamble(r"\makeatletter\def\T@x{Z}\makeatother\def\U@x{Z}");
        assert_result(&at_letter, &[], &["U"], true);
        let at_in_package = project(&[
            ("main.tex", &preamble(r"\usepackage{p}")),
            ("p.sty", r"\def\V@x{Z}"),
        ]);
        assert_result(&at_in_package, &[], &[], true);

        let paragraph = run_preamble("\\newcommand{\\y}{a%\n\n b}");
        assert_result(&paragraph, &[("y", 0, "a\n\n b")], &[], true);

        let no_names = project(&[(
            "main.tex",
            "\\documentclass{article}\n\\newcommand{\\br}{x\\newline y}\n\\begin{document}\n\
\\newblock \\emph{T}\na\\newline\\textbf{b} \\newpage\\noindent\n\
\\newgeometry{margin=1in}\\newcolumn\\newlinechar\\newpagestyle{x}\n\\end{document}\n",
        )]);
        assert_result(&no_names, &[("br", 0, r"x\newline y")], &[], true);
    }

    #[test]
    fn a_package_command_that_hides_a_file_or_a_name_is_judged_by_its_arguments() {
        let cases: [(&str, &str, &str, bool); 3] = [
            (
                r"\newcommand{\defcmd}[2]{\newcommand{#1}{#2}}",
                r"\defcmd{\S}{X}",
                "defcmd",
                true,
            ),
            (
                r"\def\defcmd#1#2{\def#1{#2}}",
                r"\defcmd\S{X}",
                "defcmd",
                true,
            ),
            (
                r"\newcommand{\inc}[1]{\input{#1}}",
                r"\inc{defs}",
                "inc",
                false,
            ),
        ];
        for (package, use_line, name, defines) in cases {
            let lines = format!("\\usepackage{{mine}}\n{use_line}");
            let used = project(&[
                ("main.tex", &preamble(&lines)),
                ("mine.sty", package),
                ("defs.tex", r"\renewcommand{\S}{X}"),
            ]);
            // A name defined there is opaque; a file named there cannot be known.
            if defines {
                assert_result(&used, &[], &["S", name], true);
            } else {
                assert_result(&used, &[], &[name], false);
            }
            let unused = project(&[
                ("main.tex", &preamble(r"\usepackage{mine}")),
                ("mine.sty", package),
            ]);
            assert_result(&unused, &[], &[name], true);
        }
    }

    #[test]
    fn an_alias_redefined_in_a_group_or_found_only_at_its_use_is_uncertain() {
        for line in [
            r"\let\nc\newcommand{\let\nc\relax}\nc{\S}{X}",
            r"\newcommand{\nc}{\newcommand}\begingroup\def\nc{y}\endgroup\nc{\S}{X}",
            r"\newcommand{\nc}{\relax\newcommand}\nc{\S}{X}",
            "{\\gdef\\nc{                                                                      \\newcommand}}\\nc{\\S}{X}",
        ] {
            assert_result(&run_preamble(line), &[], &["S", "nc"], true);
        }
        let mycs = run_preamble(r"\let\mycs\csdef\mycs{S}{X}");
        assert_result(&mycs, &[], &["S", "mycs"], true);
        let nd = run_preamble(r"\makeatletter\let\nd\@namedef\nd{S}{X}\makeatother");
        assert_result(&nd, &[], &["S", "nd"], true);
        let at_use = project(&[(
            "main.tex",
            "\\documentclass{article}\n\\AtBeginDocument{\\newcommand{\\nc}[0]{\\newcommand}}\n\\begin{document}\n\\nc{\\S}{X}\n\\end{document}\n",
        )]);
        assert_result(&at_use, &[], &["S", "nc"], true);
        let no_name = run_preamble(r"\newcommand{\nc}[1]{\newcommand}\nc{z}{\S}{X}");
        assert!(!no_name.complete);
        // Only a top-level redefinition ends an alias.
        let ended = run_preamble(r"\let\nc\newcommand\let\nc\relax\nc{\S}{X}");
        assert_result(&ended, &[], &["nc"], true);
    }

    #[test]
    fn providecommand_of_a_reserved_name_and_standard_font_commands_are_ignored() {
        let body = project(&[(
            "main.tex",
            "\\documentclass{article}\n\\usepackage{url}\n\\begin{document}\n\\providecommand{\\url}[1]{#1}\n\\providecommand \\href [0]{x}\n\\end{document}\n",
        )]);
        assert_result(&body, &[], &[], true);
        let pre = run_preamble(r"\providecommand*{\url}[1]{#1}\providecommand{\Tr}{T}");
        assert_result(&pre, &[], &["Tr"], true);
        let fonts = r"\DeclareOldFontCommand{\bf}{\normalfont\bfseries}{\mathbf}
\DeclareOldFontCommand{\it}{\normalfont\itshape}{\mathit}
\DeclareOldFontCommand{\xx}{\normalfont}{\relax}";
        let in_class = project(&[
            (
                "main.tex",
                "\\documentclass{local}\n\\begin{document}\n\\end{document}\n",
            ),
            ("local.cls", fonts),
        ]);
        assert_result(&in_class, &[], &["xx"], true);
        let in_tex = run_preamble(fonts);
        assert_result(&in_tex, &[], &["bf", "it", "xx"], true);
    }

    #[test]
    fn tests_and_stringified_words_are_not_definers() {
        let ifdef =
            run_preamble(r"\ifdef\foo{}{}\ifundef\url{}{}\ifcsdef{x}{}{}\newcommand{\T}{Y}");
        assert_result(&ifdef, &[("T", 0, "Y")], &[], true);
        let string = run_preamble(r"\immediate\write\x{\string\gdef\string\S{X}}");
        assert_result(&string, &[], &[], true);
        // A conditional the paper declares stays a conditional.
        let own = run_preamble(r"\newif\ifdefault\ifdefault\newcommand{\S}{X}\fi");
        assert_result(&own, &[], &["S", "ifdefault"], true);
    }

    #[test]
    fn a_local_package_that_redefines_a_parsed_definer_makes_the_result_incomplete() {
        let result = project(&[
            (
                "main.tex",
                &preamble(r"\usepackage{mine}\newcommand{\S}{X}"),
            ),
            ("mine.sty", r"\let\newcommand\providecommand"),
        ]);
        assert!(!result.complete);
    }

    #[test]
    fn exhausting_the_path_check_budget_makes_the_result_incomplete() {
        let deep = "d/".repeat(40);
        let dir = TempDir::new("budget");
        fs::create_dir_all(dir.path().join(&deep)).unwrap();
        let run = |count: usize| {
            let inputs: String = (0..count)
                .map(|index| format!("\\input{{{deep}nope{index}}}"))
                .collect();
            fs::write(
                dir.path().join("main.tex"),
                format!("{inputs}\n\\begin{{document}}\n\\end{{document}}\n"),
            )
            .unwrap();
            extract(dir.path(), Some("main.tex"))
                .unwrap()
                .unwrap()
                .complete
        };
        assert!(run(150));
        assert!(!run(250));
    }

    fn with_package(package: (&str, &str), use_line: &str) -> Preamble {
        let lines = format!("\\usepackage{{mine}}\n{use_line}");
        let main = if package.0.ends_with(".cls") {
            format!(
                "\\documentclass{{mine}}\n{use_line}\n\\begin{{document}}\nx\n\\end{{document}}\n"
            )
        } else {
            preamble(&lines)
        };
        project(&[
            ("main.tex", &main),
            package,
            ("defs.tex", r"\renewcommand{\S}{X}"),
        ])
    }

    #[test]
    fn a_package_hazard_is_followed_through_headers_helpers_wrappers_and_copies() {
        let wrapper = "\\newcommand{\\inc}[1]{\\input{#1}}\n\\newcommand{\\myinput}[1]{\\inc{#1}}";
        let defcmd_then_mk =
            "\\newcommand{\\defcmd}[2]{\\newcommand{#1}{#2}}\n\\newcommand{\\mk}[2]{\\defcmd{#1}{#2}}";
        let copy = "\\newcommand{\\inc}[1]{\\input{#1}}\n\\let\\myinc\\inc";
        let same_package = "\\newcommand{\\inc}[1]{\\input{#1}}\n\\inc{defs}";
        let mk_then_defcmd =
            "\\newcommand{\\mk}[2]{\\defcmd{#1}{#2}}\n\\newcommand{\\defcmd}[2]{\\newcommand{#1}{#2}}";
        // A name built from the package's own macros is fixed by the package.
        let macro_built = "\\def\\num{1}\n\\newcommand{\\settab}{\\expandafter\\def\\csname tab\\num\\endcsname{Y}}\n\\settab\n\\newcommand{\\go}{Z}";
        // (package file and content, use line, macros, opaque, complete)
        type Case<'a> = ((&'a str, &'a str), &'a str, Macros<'a>, &'a [&'a str], bool);
        let cases: [Case; 14] = [
            (
                ("mine.sty", r"\NewDocumentCommand{\inc}{m}{\input{#1}}"),
                r"\inc{defs}",
                &[],
                &["inc"],
                false,
            ),
            (
                (
                    "mine.sty",
                    r"\NewDocumentCommand{\defcmd}{mm}{\newcommand{#1}{#2}}",
                ),
                r"\defcmd{\S}{X}",
                &[],
                &["S", "defcmd"],
                true,
            ),
            (
                (
                    "mine.sty",
                    r"\NewDocumentCommand\defcmd{mm}{\newcommand{#1}{#2}}",
                ),
                r"\defcmd{\S}{X}",
                &[],
                &["S", "defcmd"],
                true,
            ),
            (
                (
                    "mine.cls",
                    r"\NewDocumentCommand\defcmd{mm}{\newcommand{#1}{#2}}",
                ),
                r"\defcmd{\S}{X}",
                &[],
                &["S", "defcmd"],
                true,
            ),
            (
                ("mine.sty", r"\newcommand{\inc}[1][{defs}]{\input{#1}}"),
                r"\inc[defs]",
                &[],
                &["inc"],
                false,
            ),
            (
                (
                    "mine.sty",
                    r"\newcommand{\defcmd}[2][{}]{\newcommand{#2}{X}}",
                ),
                r"\defcmd{\S}",
                &[],
                &["S", "defcmd"],
                true,
            ),
            (
                (
                    "mine.sty",
                    r"\newcommand{\defcmd}[2]{\def\tmp{\newcommand{#1}{#2}}\tmp}",
                ),
                r"\defcmd{\S}{X}",
                &[],
                &["S", "defcmd", "tmp"],
                true,
            ),
            (
                ("mine.sty", r"\newcommand{\inc}[1]{\def\x{\input{#1}}\x}"),
                r"\inc{defs}",
                &[],
                &["inc", "x"],
                false,
            ),
            (
                ("mine.sty", wrapper),
                r"\myinput{defs}",
                &[("myinput", 1, r"\inc{#1}")],
                &["inc"],
                false,
            ),
            (
                ("mine.sty", defcmd_then_mk),
                r"\mk{\S}{X}",
                &[("mk", 2, r"\defcmd{#1}{#2}")],
                &["S", "defcmd"],
                true,
            ),
            (
                ("mine.sty", copy),
                r"\myinc{defs}",
                &[],
                &["inc", "myinc"],
                false,
            ),
            (("mine.sty", same_package), "", &[], &["inc"], false),
            // A body that named the helper before it became a hazard is judged later.
            (
                ("mine.sty", mk_then_defcmd),
                r"\mk{\S}{X}",
                &[("mk", 2, r"\defcmd{#1}{#2}")],
                &["S", "defcmd"],
                true,
            ),
            (
                ("mine.sty", macro_built),
                r"\go\settab",
                &[("go", 0, "Z"), ("num", 0, "1")],
                &["settab"],
                true,
            ),
        ];
        for (package, use_line, macros, opaque, complete) in cases {
            assert_result(&with_package(package, use_line), macros, opaque, complete);
        }

        // A parameter in an argument passes the hazard to the enclosing body, in a `.tex`
        // definition too.
        let passed = with_package(
            ("mine.sty", r"\newcommand{\defcmd}[2]{\newcommand{#1}{#2}}"),
            r"\newcommand{\mine}[1]{\defcmd{#1}{Y}}\mine{\P}",
        );
        assert_result(
            &passed,
            &[("mine", 1, r"\defcmd{#1}{Y}")],
            &["P", "defcmd"],
            true,
        );
        // Arguments that cannot be read, a file named by a macro, a name built with
        // `\csname` from a parameter.
        for (package, use_line) in [
            (
                r"\newcommand{\defcmd}[2]{\newcommand{#1}{#2}}",
                r"\defcmd{\S}{X",
            ),
            (r"\newcommand{\inc}[1]{\input{#1}}", r"\inc{\jobname}"),
            (
                r"\newcommand{\defcmd}[2]{\expandafter\def\csname #1\endcsname{#2}}",
                r"\defcmd{S}{X}",
            ),
        ] {
            assert!(
                !with_package(("mine.sty", package), use_line).complete,
                "{use_line}"
            );
        }

        let unused = with_package(
            ("mine.sty", "\\NewDocumentCommand{\\inc}{m}{\\input{#1}}\n\\newcommand{\\myinput}[1]{\\inc{#1}}\n\\let\\myinc\\inc"),
            r"\newcommand{\T}{Y}",
        );
        assert_result(
            &unused,
            &[("T", 0, "Y"), ("myinput", 1, r"\inc{#1}")],
            &["inc", "myinc"],
            true,
        );
    }

    #[test]
    fn an_alias_whose_definition_takes_arguments_or_cannot_be_read_makes_its_use_unreadable() {
        for line in [
            r"\newcommand{\nc}[1]{\newcommand}\nc{\z}{\S}{X}",
            r"\def\nc#1{\renewcommand}\nc\z\S{X}",
            r"\def\nc#1.{\renewcommand}\nc a.\S{X}",
            r"\newcommand{\nc}[2]{\renewcommand}\nc{\a}{\b}{\S}{X}",
            r"\newcommand{\nc}[1][{x}]{\renewcommand}\nc{\S}{X}",
            r"\newcommand\nc\renewcommand \nc\S{X}",
            r"\newcommand{\nc}\renewcommand \nc{\S}{X}",
            r"\def\nc{\expandafter\def\csname}\nc S\endcsname{X}",
        ] {
            assert_result(&run_preamble(line), &[], &["nc"], false);
        }
        let package = with_package(
            ("mine.sty", r"\newcommand{\nc}[1]{\renewcommand}"),
            r"\nc{\z}{\S}{X}",
        );
        assert_result(&package, &[], &["nc"], false);
        // Without arguments the use site's name is readable: it is opaque.
        let xparse = run_preamble(r"\NewDocumentCommand{\nc}{}{\newcommand}\nc{\S}{X}");
        assert_result(&xparse, &[], &["S", "nc"], true);
        // The xparse family never yields a macro.
        let plain =
            run_preamble(r"\NewDocumentCommand{\foo}{}{bar}\DeclareDocumentCommand\baz{m}{#1}");
        assert_result(&plain, &[], &["baz", "foo"], true);
    }

    #[test]
    fn control_symbols_etoolbox_names_include_copies_and_reserved_aliases() {
        let symbol = run_preamble(r"\let\&=\renewcommand{\S}{X}");
        assert_result(&symbol, &[], &[], true);
        let not_etoolbox = run_preamble(r"\ifdefx\relax{}\renewcommand{\S}{X}\fi");
        assert_result(&not_etoolbox, &[], &["S"], true);

        let let_input = project(&[
            ("main.tex", &preamble(r"\let\inc\input\inc{defs}")),
            ("defs.tex", r"\renewcommand{\S}{X}"),
        ]);
        assert_result(&let_input, &[("S", 0, "X")], &["inc"], true);
        let at_input = project(&[
            (
                "main.tex",
                &preamble(r"\makeatletter\@input{defs}\makeatother"),
            ),
            ("defs.tex", r"\renewcommand{\S}{X}"),
        ]);
        assert_result(&at_input, &[("S", 0, "X")], &[], true);
        let let_input_sty = with_package(("mine.sty", r"\let\inc\input"), r"\inc{defs}");
        assert_result(&let_input_sty, &[("S", 0, "X")], &["inc"], true);

        let reserved_alias = project(&[
            (
                "main.tex",
                &preamble(r"\let\url\renewcommand\usepackage{mine}\url{\S}{X}"),
            ),
            ("mine.sty", r"\def\url#1{#1}"),
        ]);
        assert_result(&reserved_alias, &[], &["url"], true);
    }

    /// Files, then the expected macros, opaque names and `complete`.
    type ProjectCase<'a> = (Vec<(&'a str, String)>, Macros<'a>, &'a [&'a str], bool);

    /// Runs `cases` and reports every mismatch at once.
    fn assert_cases(cases: &[ProjectCase]) {
        let mut failures = Vec::new();
        for (files, macros, opaque, complete) in cases {
            let files: Vec<(&str, &str)> = files.iter().map(|(n, c)| (*n, c.as_str())).collect();
            let result = project(&files);
            let expected: PreambleMacros = macros
                .iter()
                .map(|(name, args, body)| (name.to_string(), macro_def(*args, body)))
                .collect();
            if result.macros != expected || result.opaque != *opaque || result.complete != *complete
            {
                failures.push(format!(
                    "{:?}\n  got macros={:?} opaque={:?} complete={}",
                    files[1..]
                        .iter()
                        .chain(&files[..1])
                        .map(|(_, c)| *c)
                        .collect::<Vec<_>>(),
                    result
                        .macros
                        .iter()
                        .map(|(k, v)| (k.as_str(), v.args, v.body.as_str()))
                        .collect::<Vec<_>>(),
                    result.opaque,
                    result.complete
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    /// main.tex loading mine.sty, then `use_line`, with defs.tex and any `extra` files.
    fn sty_case<'a>(
        package: &str,
        use_line: &str,
        extra: &[(&'a str, &str)],
    ) -> Vec<(&'a str, String)> {
        let mut files = vec![
            (
                "main.tex",
                preamble(&format!("\\usepackage{{mine}}\n{use_line}")),
            ),
            ("mine.sty", package.to_string()),
            ("defs.tex", r"\renewcommand{\S}{X}".to_string()),
        ];
        files.extend(
            extra
                .iter()
                .map(|(name, content)| (*name, content.to_string())),
        );
        files
    }

    #[test]
    fn a_helper_use_is_judged_only_when_its_arguments_can_be_read_with_certainty() {
        let defcmd = r"\newcommand{\defcmd}[2]{\newcommand{#1}{#2}}";
        let inc = r"\newcommand{\inc}[1]{\input{#1}}";
        let then = |a: &str, b: &str| format!("{a}\n{b}");
        let cases: Vec<ProjectCase> = vec![
            // I-1: a body that calls a hazard without all its arguments.
            (
                sty_case(
                    &then(defcmd, r"\newcommand\mk{\defcmd}"),
                    r"\mk{\S}{X}",
                    &[],
                ),
                &[("mk", 0, r"\defcmd")],
                &["defcmd"],
                false,
            ),
            (
                sty_case(defcmd, r"\newcommand\mk{\defcmd}\mk{\S}{X}", &[]),
                &[("mk", 0, r"\defcmd")],
                &["defcmd"],
                false,
            ),
            (
                sty_case(defcmd, r"\def\mk{\defcmd}\mk\S{X}", &[]),
                &[("mk", 0, r"\defcmd")],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    defcmd,
                    r"\newcommand\mk{\defcmd{\T}{Y}\defcmd}\mk{\S}{X}",
                    &[],
                ),
                &[("mk", 0, r"\defcmd{\T}{Y}\defcmd")],
                &["T", "defcmd"],
                false,
            ),
            (
                sty_case(
                    &then(inc, r"\newcommand\loaddefs{\inc}"),
                    r"\loaddefs{defs}",
                    &[],
                ),
                &[("loaddefs", 0, r"\inc")],
                &["inc"],
                false,
            ),
            (
                sty_case(inc, r"\newcommand\loaddefs{\inc}\loaddefs{defs}", &[]),
                &[],
                &["inc", "loaddefs"],
                false,
            ),
            (
                sty_case(
                    &then(r"\newcommand\mk{\defcmd}", defcmd),
                    r"\mk{\S}{X}",
                    &[],
                ),
                &[("mk", 0, r"\defcmd")],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    &then(r"\newcommand\loaddefs{\inc}", inc),
                    r"\loaddefs{defs}",
                    &[],
                ),
                &[("loaddefs", 0, r"\inc")],
                &["inc"],
                false,
            ),
            // I-2 (a): xparse argument types other than `m`.
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{smm}{\newcommand{#3}{#2}}",
                    r"\defcmd*{X}{\S}",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{t+mm}{\newcommand{#3}{#2}}",
                    r"\defcmd+{X}{\S}",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{d()mm}{\newcommand{#3}{#2}}",
                    r"\defcmd(a){X}{\S}",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{e{_}mm}{\newcommand{#3}{#2}}",
                    r"\defcmd_{a}{X}{\S}",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{vm}{\newcommand{#2}{#1}}",
                    r"\defcmd|abc|\S",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\defcmd}{lm}{\newcommand{#2}{#1}}",
                    r"\defcmd abc{\S}",
                    &[],
                ),
                &[],
                &["defcmd"],
                false,
            ),
            // I-2 (b): a delimited parameter text.
            (
                sty_case(r"\def\defcmd(#1){\def#1{X}}", r"\defcmd(\S)", &[]),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(r"\def\defcmd#1:#2.{\def#2{#1}}", r"\defcmd X:\S.", &[]),
                &[],
                &["defcmd"],
                false,
            ),
            // I-2 (c): arguments given after expansion.
            (
                sty_case(defcmd, r"\expandafter\defcmd\csname S\endcsname{X}", &[]),
                &[],
                &["defcmd"],
                false,
            ),
            (
                sty_case(defcmd, r"\def\nm{\S}\expandafter\defcmd\nm{X}", &[]),
                &[("nm", 0, r"\S")],
                &["defcmd"],
                false,
            ),
            (
                sty_case(
                    &then(
                        defcmd,
                        r"\newcommand{\mk}[1]{\expandafter\defcmd\csname #1\endcsname}",
                    ),
                    r"\mk{S}{X}",
                    &[],
                ),
                &[],
                &["defcmd", "mk"],
                false,
            ),
            (
                sty_case(
                    r"\newcommand{\defcmd}[2]{\expandafter\newcommand#1{#2}}",
                    r"\def\nm{\S}\defcmd\nm{X}",
                    &[],
                ),
                &[("nm", 0, r"\S")],
                &["defcmd"],
                false,
            ),
            // In a package body, unreadable arguments make the body unreadable; it is harmless
            // until used.
            (
                sty_case(
                    &then(
                        defcmd,
                        r"\newcommand{\mk}[1]{\expandafter\defcmd\csname #1\endcsname}",
                    ),
                    r"\newcommand{\T}{Y}",
                    &[],
                ),
                &[("T", 0, "Y")],
                &["defcmd", "mk"],
                true,
            ),
            (
                sty_case(
                    &then(
                        defcmd,
                        r"\def\mk#1#2{\expandafter\defcmd\expandafter#1\expandafter{#2}}",
                    ),
                    r"\mk\S{X}",
                    &[],
                ),
                &[],
                &["defcmd", "mk"],
                false,
            ),
            // I-2 (d): an omitted optional argument is its default.
            (
                sty_case(
                    r"\newcommand{\defcmd}[1][\S]{\newcommand{#1}{X}}",
                    r"\defcmd",
                    &[],
                ),
                &[],
                &["S", "defcmd"],
                true,
            ),
            (
                sty_case(r"\newcommand{\inc}[1][defs]{\input{#1}}", r"\inc", &[]),
                &[],
                &["inc"],
                false,
            ),
            (
                sty_case(r"\newcommand{\inc}[1][{defs}]{\input{#1}}", r"\inc", &[]),
                &[],
                &["inc"],
                false,
            ),
            (
                sty_case(
                    r"\NewDocumentCommand{\inc}{O{defs}}{\input{#1}}",
                    r"\inc",
                    &[],
                ),
                &[],
                &["inc"],
                false,
            ),
            // A name alone in a doubled group.
            (
                sty_case(defcmd, r"\defcmd{{\S}}{X}", &[]),
                &[],
                &["S", "defcmd"],
                true,
            ),
            // I-3: a file named in a call is never read from the argument.
            (
                sty_case(
                    r"\newcommand{\inc}[1]{\begingroup\input{#1}\endgroup}",
                    r"\newcommand{\S}{A}\inc{defs}",
                    &[],
                ),
                &[("S", 0, r"A")],
                &["inc"],
                false,
            ),
            (
                sty_case(
                    r"\newcommand{\inc}[1]{{\input{#1}}}",
                    r"\newcommand{\S}{A}\inc{defs}",
                    &[],
                ),
                &[("S", 0, r"A")],
                &["inc"],
                false,
            ),
            (
                sty_case(
                    r"\newif\ifloaddefs\newcommand{\inc}[1]{\ifloaddefs\input{#1}\fi}",
                    r"\newcommand{\S}{A}\inc{defs}",
                    &[],
                ),
                &[("S", 0, r"A")],
                &["ifloaddefs", "inc"],
                false,
            ),
            (
                sty_case(
                    r"\newcommand{\loadif}[2]{\ifx y#1\input{#2}\fi}",
                    r"\newcommand{\S}{A}\loadif{n}{defs}",
                    &[],
                ),
                &[("S", 0, r"A")],
                &["loadif"],
                false,
            ),
            (
                sty_case(
                    r"\newcommand{\inc}[2]{\section{#1}\input{#2}}",
                    r"\newcommand{\T}{A}\inc{other}{defs}",
                    &[("other.tex", r"\renewcommand{\T}{B}")],
                ),
                &[("T", 0, r"A")],
                &["inc"],
                false,
            ),
            (
                sty_case(
                    r"\newcommand{\inc}[2][x]{\input{#2}}",
                    r"\newcommand{\T}{A}\inc[other]{defs}",
                    &[("other.tex", r"\renewcommand{\T}{B}")],
                ),
                &[("T", 0, r"A")],
                &["inc"],
                false,
            ),
            // A quoted file name: the quotes are not part of the name.
            (
                sty_case("", r#"\input{"defs"}"#, &[]),
                &[("S", 0, "X")],
                &[],
                true,
            ),
            (
                sty_case("", "\\input \"defs\" ", &[]),
                &[("S", 0, "X")],
                &[],
                true,
            ),
            (sty_case(inc, r#"\inc{"defs"}"#, &[]), &[], &["inc"], false),
        ];
        assert_cases(&cases);
    }

    #[test]
    fn judging_stored_bodies_again_is_bounded() {
        let letters: Vec<char> = ('a'..='z').chain('A'..='Z').collect();
        let names: Vec<String> = (0..4000)
            .map(|i| {
                let (a, b, c) = (i / (52 * 52), i / 52 % 52, i % 52);
                format!("w{}{}{}", letters[a], letters[b], letters[c])
            })
            .collect();
        let calls: String = names.iter().map(|name| format!("\\{name} ")).collect();
        let defcmd = r"\newcommand{\defcmd}[2]{\newcommand{#1}{#2}}";
        // A 7 MB body calls 4,000 names that each become a copy of a hazard afterwards.
        let lets: String = names
            .iter()
            .map(|name| format!("\\let\\{name}\\defcmd\n"))
            .collect();
        let body = format!(
            "\\newcommand\\big{{{}{calls}}}\n{lets}",
            "x".repeat(7_000_000)
        );
        let main = format!(
            "\\documentclass{{article}}\n\\usepackage{{mine}}\n\\begin{{document}}\n{body}\\end{{document}}\n"
        );
        // The same in a package: a 400 KB body, then 4,000 hazards it calls.
        let defs: String = names
            .iter()
            .map(|name| format!("\\def\\{name}#1{{\\def#1}}\n"))
            .collect();
        let package = format!(
            "\\newcommand\\big{{{}{calls}}}\n{defs}",
            "x".repeat(400_000)
        );
        for (main, package) in [
            (main, defcmd.to_string()),
            (preamble(r"\usepackage{mine}"), package),
        ] {
            let result = project(&[("main.tex", &main), ("mine.sty", &package)]);
            // The bound is reached after a few bodies, wherever that falls.
            assert!(result.macros.is_empty());
            assert!(!result.complete);
            assert!(result.opaque.iter().any(|name| name == "big"));
            assert!(result
                .opaque
                .iter()
                .all(|name| ["big", "defcmd"].contains(&name.as_str()) || names.contains(name)));
        }
    }

    #[test]
    fn a_name_once_unreadable_is_never_accepted_again() {
        let one = |lines: &str| vec![("main.tex", preamble(lines))];
        let mut failures = Vec::new();
        for (lines, macros, opaque) in [
            (
                r"\newcommand\setQ{\renewcommand\Q{X}}\newcommand\Q{A}\setQ",
                &[][..],
                &["Q", "setQ"][..],
            ),
            (
                r"\AtBeginDocument{\renewcommand\Q{X}}\newcommand\Q{A}",
                &[],
                &["Q"],
            ),
            (
                r"\newcommand\Q{A}\AtBeginDocument{\renewcommand\Q{X}}",
                &[],
                &["Q"],
            ),
            (r"\newcommand\Q{A}\renewcommand\Q{B}", &[("Q", 0, "B")], &[]),
            // Opacity from something that has already run is cleared by a later definition.
            (
                r"\let\C\undefined\newcommand{\C}{\mathbb{C}}",
                &[("C", 0, r"\mathbb{C}")],
                &[],
            ),
            (
                r"\ifx\Q\undefined\def\Q{X}\fi\newcommand\Q{A}",
                &[("Q", 0, "A")],
                &[],
            ),
            // A deferred source wins over a later `\let`.
            (
                r"\newcommand\setC{\renewcommand\C{X}}\let\C\undefined\newcommand{\C}{A}",
                &[],
                &["C", "setC"],
            ),
        ] {
            let files = one(lines);
            let files: Vec<(&str, &str)> = files.iter().map(|(n, c)| (*n, c.as_str())).collect();
            let result = project(&files);
            let expected: PreambleMacros = macros
                .iter()
                .map(|(name, args, body): &(&str, u8, &str)| {
                    (name.to_string(), macro_def(*args, body))
                })
                .collect();
            if result.macros != expected || result.opaque != opaque || !result.complete {
                failures.push(format!(
                    "{lines}: {:?} {:?} {}",
                    result.macros, result.opaque, result.complete
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[test]
    fn a_definition_expanded_before_it_is_read_is_unreadable() {
        let setup = r"\newcommand\Q{A}\newcommand\R{X}\newcommand\target{\Q}";
        let mut failures = Vec::new();
        for line in [
            r"\expandafter\renewcommand\target{X}",
            r"\expandafter\def\target{X}",
            r"\expandafter\let\target\R",
            r"\let\ea\expandafter \ea\renewcommand\target{X}",
        ] {
            let result = run_preamble(&format!("{setup}{line}"));
            if result.complete {
                failures.push(format!("{line}: {:?} {:?}", result.macros, result.opaque));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
        // A name built with `\csname` keeps its own path.
        let csname = run_preamble(r"\expandafter\def\csname foo\endcsname{x}");
        assert_result(&csname, &[], &["foo"], true);
        // `\expandafter\def\expandafter\name\expandafter{…}`: the name is the word written;
        // only the body is expanded.
        let robust = run_preamble(
            r"\newcommand\centercr{A}\expandafter\DeclareRobustCommand\expandafter\centercr\expandafter{\centercr}",
        );
        assert_result(&robust, &[], &["centercr"], true);
        let def = run_preamble(
            r"\newcommand\Q{A}\newcommand\R{X}\expandafter\def\expandafter\Q\expandafter{\R}",
        );
        assert_result(&def, &[("R", 0, "X")], &["Q"], true);
    }

    #[test]
    fn expanded_bodies_hooks_in_groups_and_token_lists_and_one_word_bodies_are_judged() {
        let tex = |lines: &str| {
            vec![
                ("main.tex", preamble(lines)),
                ("defs.tex", r"\renewcommand{\Zz}{X}".to_string()),
            ]
        };
        let setup = r"\newcommand\Q{A}\newcommand\R{X}\newcommand\target{\Q}";
        let cases: Vec<ProjectCase> = vec![
            // A name defined through an expanded body may be anything, a definer included.
            (tex(r"\newcommand\Zz{A}\expandafter\def\expandafter\nc\expandafter{\renewcommand}\nc\Zz{X}"), &[("Zz", 0, "A")], &["nc"], false),
            (
                sty_case(r"\expandafter\def\expandafter\nc\expandafter{\renewcommand}", r"\newcommand\Zz{A}\nc\Zz{X}", &[]),
                &[("Zz", 0, "A")],
                &["nc"],
                false,
            ),
            (tex(r"\newcommand\Q{A}\expandafter\let\expandafter\rnc\csname renewcommand\endcsname\rnc\Q{X}"), &[("Q", 0, "A")], &["rnc"], false),
            // A hook inside a bare group, and a token list run later, may run after the
            // definitions that follow.
            (tex("\\count255=0\n{\\AtBeginDocument{\\def\\Q{X}}}\\newcommand\\Q{A}"), &[], &["Q"], true),
            (
                sty_case("\\newcommand\\Q{Z}\n\\catcode`\\@=11\n{\\catcode`\\~=13 \\AtBeginDocument{\\def\\Q{X}}}", r"\renewcommand\Q{A}", &[]),
                &[],
                &["Q"],
                true,
            ),
            (sty_case(r"{\AtBeginDocument{\def\Q{X}}}", r"\newcommand\Q{A}", &[]), &[], &["Q"], true),
            (tex(r"\newtoks\T \T={\def\Q{X}}\AtBeginDocument{\the\T}\newcommand\Q{A}"), &[], &["Q", "T"], true),
            (tex(r"\toks0={\def\Q{X}}\edef\code{\the\toks0}\AtBeginDocument{\code}\newcommand\Q{A}"), &[], &["Q", "code"], true),
            // The `=` of a register assignment is optional, and a starred command takes its
            // argument after the star.
            (tex(r"\toks0{\renewcommand\Q{X}}\AtBeginDocument{\the\toks0}\newcommand\Q{A}"), &[], &["Q"], true),
            (tex(r"\AtBeginDocument*{\renewcommand\Q{X}}\newcommand\Q{A}"), &[], &["Q"], true),
            // Many expanded definitions of one name, each body mentioning it.
            (
                tex(&r"\expandafter\def\expandafter\x\expandafter{\x}".repeat(2000)),
                &[],
                &["x"],
                true,
            ),
            // A body that is one control word is that word.
            (tex(&format!(r"{setup}\def\ea{{\expandafter}}\ea\renewcommand\target{{X}}")), &[("Q", 0, "A"), ("R", 0, "X"), ("target", 0, r"\Q")], &["ea"], false),
            (tex(&format!(r"{setup}\newcommand\ea{{\expandafter}}\ea\renewcommand\target{{X}}")), &[("Q", 0, "A"), ("R", 0, "X"), ("target", 0, r"\Q")], &["ea"], false),
            (tex(&format!(r"{setup}\csname expandafter\endcsname\renewcommand\target{{X}}")), &[("Q", 0, "A"), ("R", 0, "X"), ("target", 0, r"\Q")], &[], false),
            (
                tex(&format!(r"{setup}\expandafter\let\expandafter\ea\csname expandafter\endcsname\ea\renewcommand\target{{X}}")),
                &[("Q", 0, "A"), ("R", 0, "X"), ("target", 0, r"\Q")],
                &["ea"],
                false,
            ),
            (tex(r"\newcommand\Zz{A}\def\inc{\input}\inc{defs}"), &[("Zz", 0, "A")], &["inc"], false),
            (tex(r"\newcommand\Zz{A}\newcommand\inc{\input}\inc{defs}"), &[("Zz", 0, "A")], &["inc"], false),
            // Code appended to a hook through an expanded definition runs when the hook does.
            (
                tex(r"\makeatletter\expandafter\def\expandafter\@begindocumenthook\expandafter{\@begindocumenthook\gdef\Zz{X}}\makeatother\newcommand\Zz{A}"),
                &[],
                &["@begindocumenthook", "Zz"],
                true,
            ),
            (
                sty_case(r"\expandafter\def\expandafter\@begindocumenthook\expandafter{\@begindocumenthook\gdef\Zz{X}}", r"\newcommand\Zz{A}", &[]),
                &[],
                &["Zz"],
                true,
            ),
            (
                sty_case(r"\expandafter\def\expandafter\@maketitle\expandafter{\@maketitle\gdef\Zz{X}}", r"\newcommand\Zz{A}", &[]),
                &[],
                &["Zz"],
                true,
            ),
            // aastex701.cls 675-725, reduced: a class's internal name read through
            // `\expandafter\let` stays as it was, though a later group the scan cannot see
            // uses it at what looks like the top level.
            (
                vec![
                    ("main.tex", "\\documentclass{mine}\n\\newcommand\\Q{A}\n\\begin{document}\nB\n\\end{document}\n".to_string()),
                    (
                        "mine.cls",
                        concat!(
                            "\\def\\total@float#1{\\expandafter\\let\\expandafter\\@tempa\n",
                            "  \\csname fbox@\\csname ftype@#1\\endcsname\\endcsname\\@ifhbox\\@tempa{}{}}\n",
                            "\\begingroup\n",
                            "\\catcode`\\[\\the\\catcode`\\{\\catcode`\\]\\the\\catcode`\\}\\@makeother\\{\\@makeother\\}\n",
                            "\\gdef\\float@end@tag#1\\end{#2}#3\\@nul[\\def\\@tempa[#2]\\@ifx[\\@tempa\\@tempb][\\end[#2]][]]\n",
                            "\\endgroup\n",
                        )
                        .to_string(),
                    ),
                ],
                &[("Q", 0, "A")],
                &[],
                true,
            ),
        ];
        assert_cases(&cases);
    }

    #[test]
    fn computed_names_flag_marks_only_complete_computed_preambles() {
        let computed = run_preamble(r"{\expandafter\xdef\csname shelf\piece\endcsname{entry}}");
        assert!(computed.complete);
        assert!(computed.computed_names);
        assert!(serde_json::to_string(&computed)
            .unwrap()
            .contains(r#""computedNames":true"#));

        let plain = run_preamble(r"\newcommand\Q{A}");
        assert!(plain.complete);
        assert!(!plain.computed_names);
        assert!(!serde_json::to_string(&plain)
            .unwrap()
            .contains("computedNames"));

        let incomplete = run_preamble(r"\expandafter\xdef\csname \piece\endcsname{entry}");
        assert!(!incomplete.complete);
        assert!(!incomplete.computed_names);
    }
}
