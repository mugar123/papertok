//! Conservative source positions for annotations, without expanding TeX.
//! Literal-region exclusion follows Lattice's project/symbols.rs `latex_literal_mask`
//! (Apache-2.0); the prose parser additionally rejects syntax unsafe inside a soul mark.
use super::Result;
use std::collections::BTreeSet;

const DEPTH_LIMIT: usize = 64;
const MARKER: &str = "PaperTokPassage";
const FONTS: &[&str] = &[
    "emph",
    "textbf",
    "textit",
    "textmd",
    "textnormal",
    "textrm",
    "textsf",
    "texttt",
    "textup",
    "textsl",
    "textsc",
];
const PROSE_ENVIRONMENTS: &[&str] = &[
    "abstract",
    "quote",
    "quotation",
    "center",
    "flushleft",
    "flushright",
    "itemize",
    "enumerate",
    "description",
];
/// Commands that define another command with the syntax `definition` reads.
const DEFINERS: &[&str] = &[
    "def",
    "gdef",
    "edef",
    "xdef",
    "newcommand",
    "renewcommand",
    "providecommand",
    "DeclareRobustCommand",
    "NewDocumentCommand",
    "RenewDocumentCommand",
    "ProvideDocumentCommand",
    "DeclareDocumentCommand",
    "newenvironment",
    "renewenvironment",
];
/// Commands that change how LaTeX reads what follows them, or give a command a name or a
/// meaning behind the analysis's back. `lexical_safety` says where each is accepted.
const UNSAFE: &[&str] = &[
    "catcode",
    "mathcode",
    "lccode",
    "uccode",
    "delcode",
    "endlinechar",
    "escapechar",
    "obeylines",
    "obeyspaces",
    "scantokens",
    "csname",
    "let",
    "futurelet",
    "ExplSyntaxOn",
    "ExplSyntaxOff",
    "makeatletter",
    "makeatother",
    "includeonly",
    "chardef",
    "mathchardef",
    "countdef",
    "dimendef",
    "skipdef",
    "muskipdef",
    "toksdef",
];
/// Sectioning commands and `\label`: their arguments are skipped and prose follows.
const SECTIONS: &[&str] = &[
    "section",
    "subsection",
    "subsubsection",
    "paragraph",
    "subparagraph",
    "chapter",
    "part",
    "label",
];
/// Commands of the root preamble whose arguments are skipped.
const PREAMBLE: &[&str] = &[
    "documentclass",
    "usepackage",
    "RequirePackage",
    "PassOptionsToPackage",
    "title",
    "author",
    "date",
    "hypersetup",
    "bibliographystyle",
];
/// Environments whose body is literal text. As a command (`\verbatim` for
/// `\begin{verbatim}`) each starts reading literal text where it is used.
const LITERAL: &[&str] = &[
    "verbatim",
    "verbatim*",
    "Verbatim",
    "BVerbatim",
    "SaveVerbatim",
    "lstlisting",
    "minted",
    "comment",
];
/// LaTeX kernel commands refused between `\makeatletter` and `\makeatother`: they change
/// category codes where they are used, so the change outlasts `\makeatother`.
const AT_READERS: &[&str] = &[
    "@makeother",
    "@sanitize",
    "@vobeyspaces",
    "@vobeytabs",
    "@noligs",
    "do@noligs",
    "@verb",
    "@sverb",
    "@@sverb",
    "@verbatim",
    "@sverbatim",
    "@xverbatim",
    "@sxverbatim",
    "nfss@catcodes",
    "obeycr",
    "restorecr",
];
/// The kernel's `\input`, refused there too: the file would be read with `@` as a letter.
const AT_INPUTS: &[&str] = &["@input", "@@input", "@iinput"];
/// The kernel's `\csname`, refused there as `\csname` is.
const AT_NAMERS: &[&str] = &["@namedef", "@nameuse"];
/// Commands that open or close a group or a formula. Between `\makeatletter` and
/// `\makeatother`, outside a definition, one of them would put the two at different levels.
const GROUPERS: &[&str] = &[
    "(",
    ")",
    "[",
    "]",
    "begin",
    "end",
    "begingroup",
    "endgroup",
    "bgroup",
    "egroup",
];
/// Commands that take the command after them instead of running it.
const TAKERS: &[&str] = &[
    "string",
    "noexpand",
    "meaning",
    "show",
    "afterassignment",
    "aftergroup",
    "@gobble",
    "@gobbletwo",
    "@gobblefour",
    "@firstoftwo",
    "@secondoftwo",
];
/// Commands whose effect outlasts the TeX group they are used in.
const ESCAPES: &[&str] = &[
    "global",
    "globaldefs",
    "gdef",
    "xdef",
    "aftergroup",
    "g@addto@macro",
    "protected@xdef",
    "AddToHook",
    "AddToHookNext",
    "AtBeginEnvironment",
    "AtEndEnvironment",
    "BeforeBeginEnvironment",
    "AfterEndEnvironment",
    "gappto",
    "xappto",
    "gpreto",
    "xpreto",
    "csgdef",
    "csxdef",
    "csgappto",
    "csxappto",
    "csgpreto",
    "csxpreto",
];
const UNCLOSED: &str = "\\makeatletter is not closed by \\makeatother in the same file and group. Add \\makeatother after the definitions that need it.";

/// Whether the analysis relies on what this command or environment does, so that a source
/// that defines it again is refused.
fn recognised(name: &str) -> bool {
    FONTS.contains(&name)
        || PROSE_ENVIRONMENTS.contains(&name)
        || matches!(
            name,
            MARKER
                | "begin"
                | "end"
                | "input"
                | "include"
                | "verb"
                | "makeatletter"
                | "makeatother"
        )
}

/// Whether the analysis acts on this command's name: `analyze_at` gives it a branch of its
/// own, `literal_mask` reads it, or `lexical_safety` looks for it. Another name for it would
/// hide it from them, and another meaning under it would make them read it wrongly.
fn read_by_name(name: &str) -> bool {
    recognised(name)
        || name.starts_with("if")
        || [DEFINERS, SECTIONS, PREAMBLE, ESCAPES, GROUPERS, TAKERS]
            .iter()
            .any(|names| names.contains(&name))
        || matches!(
            name,
            "lstinline" | "endinput" | "par" | "item" | "fi" | "else" | "or" | "newif" | "let"
        )
}

fn reads(name: &str) -> String {
    format!("\\{name} changes how LaTeX is read; this source cannot be annotated safely.")
}

fn line_breaks(value: &str) -> usize {
    let bytes = value.as_bytes();
    bytes
        .iter()
        .enumerate()
        .filter(|(index, byte)| {
            **byte == b'\n' || (**byte == b'\r' && bytes.get(index + 1) != Some(&b'\n'))
        })
        .count()
}

#[derive(Debug)]
pub(super) struct Document {
    pub prose: Vec<Prose>,
    pub wrappers: Vec<Wrapper>,
    pub inputs: Vec<String>,
    /// Literal body references, even after a command such as \noindent stops
    /// prose matching. These can veto a location but never authorize a read.
    pub literal_inputs: Vec<String>,
    /// Literal commands in the root preamble, separate from searchable body files.
    pub preamble_inputs: Vec<String>,
    pub preamble_end: Option<usize>,
    /// Skipped environments, macro blocks and suppressed paragraphs cannot take a mark.
    skipped: Vec<(usize, usize)>,
    /// The skipped environments that hold a listed command.
    contained: Vec<Contained>,
}

/// A skipped environment that holds a listed command: the source relies on the command's
/// effect ending with the environment's group.
#[derive(Debug)]
struct Contained {
    listed: String,
    environment: String,
    start: usize,
    end: usize,
}

#[derive(Debug)]
pub(super) struct Wrapper {
    pub token: String,
    pub start: usize,
    pub end: usize,
    pub body_start: usize,
    pub body_end: usize,
}

#[derive(Debug)]
pub(super) struct Prose {
    pub start: usize,
    pub end: usize,
    pub text: String,
    units: Vec<Unit>,
    groups: Vec<Group>,
}

#[derive(Debug)]
struct Unit {
    character: char,
    start: usize,
    end: usize,
}

#[derive(Debug)]
struct Group {
    start: usize,
    end: usize,
    first: usize,
    last: usize,
}

#[derive(Default)]
struct Text {
    units: Vec<Unit>,
    groups: Vec<Group>,
}

// Reader text can contain the glyphs produced by typesetting these source sequences.
fn spelling(character: char) -> Option<&'static str> {
    Some(match character {
        'ﬀ' => "ff",
        'ﬁ' => "fi",
        'ﬂ' => "fl",
        'ﬃ' => "ffi",
        'ﬄ' => "ffl",
        '–' => "--",
        '—' => "---",
        '‘' => "`",
        '’' => "'",
        '“' => "``",
        '”' => "''",
        _ => return None,
    })
}

impl Text {
    fn push(&mut self, character: char, start: usize, end: usize) {
        let character = if character.is_whitespace() || character == '~' {
            ' '
        } else {
            character
        };
        if character == ' ' {
            if let Some(last) = self.units.last_mut().filter(|last| last.character == ' ') {
                last.end = end;
                return;
            }
        }
        // Every letter of a ligature maps to its full glyph. The source range is checked
        // again below so a partial match can never split the glyph.
        if let Some(spelling) = spelling(character) {
            self.units.extend(spelling.chars().map(|character| Unit {
                character,
                start,
                end,
            }));
        } else {
            self.units.push(Unit {
                character,
                start,
                end,
            });
        }
    }

    fn append(&mut self, other: Self) {
        for unit in other.units {
            self.push(unit.character, unit.start, unit.end);
        }
        self.groups.extend(other.groups);
    }

    fn finish(&mut self, into: &mut Vec<Prose>) {
        let mut text = std::mem::take(self);
        while text.units.last().is_some_and(|unit| unit.character == ' ') {
            text.units.pop();
        }
        let leading = text
            .units
            .iter()
            .take_while(|unit| unit.character == ' ')
            .count();
        text.units.drain(..leading);
        let Some(first) = text.units.first() else {
            return;
        };
        let mut start = first.start;
        let mut end = text.units.last().expect("nonempty text").end;
        for group in &text.groups {
            start = start.min(group.start);
            end = end.max(group.end);
        }
        into.push(Prose {
            start,
            end,
            text: text.units.iter().map(|unit| unit.character).collect(),
            units: text.units,
            groups: text.groups,
        });
    }
}

/// The name of the command at `start` and where it ends. A name is ASCII letters, and `@`
/// too when `at_letter` says LaTeX reads it as one there; any other character is a name of
/// its own.
fn word(source: &str, start: usize, at_letter: bool) -> (&str, usize) {
    let tail = &source[start + 1..];
    let length = tail
        .bytes()
        .take_while(|byte| byte.is_ascii_alphabetic() || (at_letter && *byte == b'@'))
        .count();
    let length = if length == 0 {
        tail.chars().next().map_or(0, char::len_utf8)
    } else {
        length
    };
    (&tail[..length], start + 1 + length)
}

fn command(source: &str, start: usize) -> (&str, usize) {
    word(source, start, false)
}

fn spaces(source: &str, mut at: usize) -> usize {
    while let Some(character) = source[at..]
        .chars()
        .next()
        .filter(|character| character.is_whitespace())
    {
        at += character.len_utf8();
    }
    at
}

fn group(
    source: &str,
    start: usize,
    mask: &[bool],
    opening: u8,
    closing: u8,
) -> Result<(usize, usize, usize)> {
    if source.as_bytes().get(start) != Some(&opening) {
        return Err("The LaTeX command needs a literal balanced argument.".into());
    }
    let mut depth = 1;
    let mut at = start + 1;
    while at < source.len() {
        if mask[at] {
            at += 1;
            continue;
        }
        match source.as_bytes()[at] {
            b'\\' => at = command(source, at).1,
            byte if byte == opening => {
                depth += 1;
                if depth > DEPTH_LIMIT {
                    return Err("The LaTeX groups are too deeply nested.".into());
                }
                at += 1;
            }
            byte if byte == closing => {
                depth -= 1;
                if depth == 0 {
                    return Ok((start + 1, at, at + 1));
                }
                at += 1;
            }
            _ => at += 1,
        }
    }
    Err("A LaTeX argument is not closed.".into())
}

fn argument(source: &str, at: usize, mask: &[bool]) -> Result<(usize, usize, usize)> {
    group(source, spaces(source, at), mask, b'{', b'}')
}

fn literal_mask(source: &str) -> Result<Vec<bool>> {
    let mut mask = vec![false; source.len()];
    let mut at = 0;
    while at < source.len() {
        if source.as_bytes()[at] == b'%' {
            let end = source[at..]
                .find('\n')
                .map_or(source.len(), |offset| at + offset);
            mask[at..end].fill(true);
            at = end;
        } else if source.as_bytes()[at] == b'\\' {
            let (name, end) = command(source, at);
            if matches!(name, "verb" | "lstinline") {
                let mut delimiter_at = end;
                if source.as_bytes().get(delimiter_at) == Some(&b'*') {
                    delimiter_at += 1;
                }
                if name == "lstinline" && source.as_bytes().get(delimiter_at) == Some(&b'[') {
                    delimiter_at = group(source, delimiter_at, &mask, b'[', b']')?.2;
                }
                let delimiter = source[delimiter_at..]
                    .chars()
                    .next()
                    .filter(|value| !value.is_alphabetic() && !value.is_whitespace())
                    .ok_or("A literal LaTeX command has no delimiter.")?;
                let content = delimiter_at + delimiter.len_utf8();
                let finish = source[content..]
                    .find(delimiter)
                    .map(|offset| content + offset + delimiter.len_utf8())
                    .ok_or("A literal LaTeX command is not closed.")?;
                mask[at..finish].fill(true);
                at = finish;
            } else if name == "begin" {
                let (from, to, after) = argument(source, end, &mask)?;
                let environment = &source[from..to];
                if LITERAL.contains(&environment) {
                    let closing = format!("\\end{{{environment}}}");
                    let finish = source[after..]
                        .find(&closing)
                        .map(|offset| after + offset + closing.len())
                        .ok_or("A literal LaTeX environment is not closed.")?;
                    mask[at..finish].fill(true);
                    at = finish;
                } else {
                    at = end;
                }
            } else {
                at = end;
            }
        } else {
            at += source[at..]
                .chars()
                .next()
                .expect("source character")
                .len_utf8();
        }
    }
    Ok(mask)
}

/// A span of the source that `analyze_at` did not read command by command.
struct Scope<'a> {
    start: usize,
    end: usize,
    kind: Kind<'a>,
}

enum Kind<'a> {
    /// A group analysed on its own, with its own lexical check.
    Analysed,
    /// The body of an environment the analysis skips whole, by name.
    Environment(&'a str),
    /// A `\makeatletter ... \makeatother` block, both commands included.
    AtLetter,
}

/// Where the block that a `\makeatletter` ending at `at` opens ends: after the first
/// `\makeatother` at the same brace level, before the file or the group ends. Inside it `@`
/// is a letter, so a definition's name is read with it and its body skipped, at any brace
/// level. A formula, a group or an environment that opens or closes there, outside a
/// definition, is refused: `\makeatother` would hold only inside it. When `in_conditional`
/// is set, conditional tokens are refused anywhere in the block (under both `@` category
/// codes), so a false branch skips the block intact and a true branch always reaches
/// `\makeatother`.
fn at_letter_block(
    source: &str,
    mut at: usize,
    mask: &[bool],
    in_conditional: bool,
) -> Result<usize> {
    const LEVELS: &str = "A formula, a group or an environment opens or closes between \\makeatletter and \\makeatother, outside any definition. Close the block with \\makeatother before it.";
    const CONDITIONAL: &str = "A conditional command appears between \\makeatletter and \\makeatother inside a conditional, where PaperTok cannot follow it. Move \\makeatletter outside the conditional.";
    let start = at;
    let mut depth = 0usize;
    while at < source.len() {
        if mask[at] {
            at += 1;
            continue;
        }
        match source.as_bytes()[at] {
            b'{' => {
                depth += 1;
                at += 1;
            }
            b'}' => {
                depth = depth.checked_sub(1).ok_or(UNCLOSED)?;
                at += 1;
            }
            b'$' => return Err(LEVELS.into()),
            b'\\' => {
                let (name, next) = word(source, at, true);
                at = next;
                if DEFINERS.contains(&name) {
                    at = definition(source, name, next, mask, true)?;
                } else if depth == 0 && name == "makeatother" {
                    if in_conditional && has_conditional_token(source, start, next, mask) {
                        return Err(CONDITIONAL.into());
                    }
                    return Ok(next);
                } else if GROUPERS.contains(&name) {
                    // Braces here may be the argument of a command that runs it in place.
                    return Err(LEVELS.into());
                }
            }
            _ => {
                at += source[at..]
                    .chars()
                    .next()
                    .expect("source character")
                    .len_utf8();
            }
        }
    }
    Err(UNCLOSED.into())
}

/// Whether `source[start..end]` contains any conditional token under either `@` category code,
/// or any non-comment masked literal region (`\verb`, `\lstinline`, literal environments),
/// which TeX's false-branch scanner tokenizes normally instead of literally.
fn has_conditional_token(source: &str, start: usize, end: usize, mask: &[bool]) -> bool {
    let mut at = start;
    while at < end {
        if mask[at] {
            if source.as_bytes()[at] == b'%' {
                at = source[at..end]
                    .find('\n')
                    .map_or(end, |offset| at + offset + 1);
                continue;
            }
            return true;
        }
        if source.as_bytes()[at] == b'\\' {
            let (plain, plain_next) = word(source, at, false);
            let (at_word, _) = word(source, at, true);
            if [plain, at_word]
                .into_iter()
                .any(|name| name.starts_with("if") || matches!(name, "else" | "or" | "fi"))
            {
                return true;
            }
            at = plain_next;
        } else {
            at += source[at..]
                .chars()
                .next()
                .expect("source character")
                .len_utf8();
        }
    }
    false
}

/// How many unexpanded tokens immediately following a TeX conditional primitive belong to its
/// test rather than its true branch.
fn conditional_test_tokens(name: &str) -> usize {
    match name {
        "ifdefined" | "ifpdfprimitive" | "ifprimitive" => 1,
        "ifx" => 2,
        _ => 0,
    }
}

/// Conditional primitives whose test expands tokens (so `\makeatletter` can be expanded or
/// read as an internal integer inside the test rather than executed in the true branch).
fn expanding_conditional_test(name: &str) -> bool {
    matches!(
        name,
        "if" | "ifcat"
            | "ifnum"
            | "ifdim"
            | "ifodd"
            | "ifcase"
            | "ifvoid"
            | "ifhbox"
            | "ifvbox"
            | "ifeof"
            | "iffontchar"
            | "ifcsname"
            | "ifpdfabsnum"
            | "ifpdfabsdim"
            | "ifabsnum"
            | "ifabsdim"
            | "ifcondition"
            | "iftok"
    )
}

/// Where the two operands of a `\let` ending at `at` end. Refuses operands that are not
/// two command names, or that name a command the analysis reads by name.
fn renamed(source: &str, at: usize, mask: &[bool], at_letter: bool) -> Result<usize> {
    const SHAPE: &str = "\\let is used on something other than two command names, so PaperTok cannot tell what it renames.";
    const ONE_LINE: &str = "The two commands of \\let must follow it on one line, with no comment or blank line between them.";
    const AT_NAME: &str = "\\let names a command with @ in its name outside \\makeatletter and \\makeatother. Put it between them.";
    let operand = |at: usize| {
        if mask.get(at) == Some(&true) {
            return Err(ONE_LINE);
        }
        if source.as_bytes().get(at) != Some(&b'\\') {
            return Err(SHAPE);
        }
        let (name, next) = word(source, at, at_letter);
        match name.bytes().next() {
            Some(byte) if byte.is_ascii_alphabetic() || (at_letter && byte == b'@') => {
                Ok((name, next))
            }
            Some(b'@') => Err(AT_NAME),
            _ => Err(SHAPE),
        }
    };
    let (target, after_target) = operand(spaces(source, at))?;
    let mut from = spaces(source, after_target);
    if source.as_bytes().get(from) == Some(&b'=') {
        from = spaces(source, from + 1);
    }
    // A blank line is a paragraph command, which would be the operand.
    if line_breaks(&source[at..after_target]) > 1 || line_breaks(&source[after_target..from]) > 1 {
        return Err(ONE_LINE.into());
    }
    let (origin, end) = operand(from)?;
    match [target, origin].into_iter().find(|name| read_by_name(name)) {
        Some(name) => Err(format!(
            "\\let renames \\{name}, which PaperTok reads by name; this source cannot be annotated safely."
        )),
        None => Ok(end),
    }
}

/// The command that `\csname` ending at `at` names, when the name is written out: letters
/// and `@` up to `\endcsname`.
fn built_name(source: &str, at: usize) -> Option<&str> {
    let end = at + source[at..].find('\\')?;
    let name = source[at..end].trim();
    (command(source, end).0 == "endcsname"
        && !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || byte == b'@'))
    .then_some(name)
}

/// The first command anywhere in the file that could carry an effect out of a TeX group: one
/// of `ESCAPES`, with `@` read both ways, or an `\endgroup` outside the environments of
/// `contained`, which could be the one that closes an environment's group by hand. Inside
/// them `lexical_safety` accepts `\endgroup` only in a definition.
fn group_escape<'a>(source: &'a str, mask: &[bool], contained: &[Contained]) -> Option<&'a str> {
    let mut at = 0;
    while let Some(offset) = source[at..].find('\\') {
        let start = at + offset;
        let (name, end) = command(source, start);
        at = end;
        if mask[start] {
            continue;
        }
        if let Some(escape) = [name, word(source, start, true).0]
            .into_iter()
            .find(|name| ESCAPES.contains(name))
        {
            return Some(escape);
        }
        if name == "endgroup"
            && !contained
                .iter()
                .any(|within| within.start <= start && start < within.end)
        {
            return Some(name);
        }
    }
    None
}

/// The listed command, and its environment, of a skipped environment of `doc` that relies
/// on its group to end the command's effect.
pub(super) fn relies_on_group(doc: &Document) -> Option<(&str, &str)> {
    doc.contained
        .first()
        .map(|within| (within.listed.as_str(), within.environment.as_str()))
}

/// Refuses `source` when a command in it could carry an effect out of a TeX group while
/// `relied`, somewhere in the project, relies on one. `doc` is `source` as `analyze` read
/// it, or `None` for a file the analysis does not read, which has no environment of its own
/// to rely on.
pub(super) fn keeps_groups(
    source: &str,
    doc: Option<&Document>,
    relied: (&str, &str),
) -> Result<()> {
    let mask = literal_mask(source)?;
    match group_escape(source, &mask, doc.map_or(&[], |doc| &doc.contained)) {
        Some(escape) => Err(format!(
            "\\{} in the {} environment must end with it, and \\{escape} in this file can carry a change past the end of an environment. Remove one of them.",
            relied.0, relied.1
        )),
        None => Ok(()),
    }
}

/// The path that an `\input` or `\include` ending at `next` names, where it ends, and
/// whether it is written out rather than computed.
fn input_path<'a>(source: &'a str, next: usize, mask: &[bool]) -> Result<(&'a str, usize, bool)> {
    let begin = spaces(source, next);
    let (from, to, end) = if source.as_bytes().get(begin) == Some(&b'{') {
        group(source, begin, mask, b'{', b'}')?
    } else {
        let length = source[begin..]
            .chars()
            .take_while(|value| !value.is_whitespace() && !matches!(value, '%' | '\\' | '{' | '}'))
            .map(char::len_utf8)
            .sum::<usize>();
        (begin, begin + length, begin + length)
    };
    let path = source[from..to].trim();
    let literal = !path.is_empty()
        && !path
            .chars()
            .any(|value| matches!(value, '\\' | '{' | '}' | '%' | '#' | '$' | '^' | '~'));
    Ok((path, end, literal))
}

/// The files that `source` loads by name, wherever the command stands (at its top level,
/// in a definition, in a conditional): `\input`, `\include`, `\InputIfFileExists` and the
/// kernel's `AT_INPUTS`. For text the analysis does not follow: a preamble, or a file one
/// loads. A computed name is refused, since the file cannot be found.
pub(super) fn loaded(source: &str) -> Result<Vec<String>> {
    let mask = literal_mask(source)?;
    let mut paths = Vec::new();
    let mut at = 0;
    while let Some(offset) = source[at..].find('\\') {
        let start = at + offset;
        let (name, end) = command(source, start);
        at = end;
        if mask[start] {
            continue;
        }
        let (kernel, kernel_end) = word(source, start, true);
        let next = if matches!(name, "input" | "include" | "InputIfFileExists") {
            end
        } else if AT_INPUTS.contains(&kernel) {
            kernel_end
        } else {
            continue;
        };
        let (path, after, literal) = input_path(source, next, &mask)?;
        if !literal {
            return Err(format!(
                "\\{name} loads a file whose name is computed, which PaperTok cannot find."
            ));
        }
        paths.push(path.to_owned());
        at = after;
    }
    Ok(paths)
}

/// Refuses the commands of `UNSAFE`, and `^^` character escapes, wherever they could change
/// how the text the analysis reads is read. `scopes` are the spans `analyze_at` skipped, in
/// order. A listed command is accepted in three places:
///
/// - `\let` between two command names, neither read by name: it defines an alias, as a
///   `\def` would, and changes no reading.
/// - `\makeatletter` and the `\makeatother` that closes it, where the analysis read them
///   as commands (`Kind::AtLetter`). Between them `@` is a letter and nothing is prose; the
///   rest of the list, the kernel commands of `AT_READERS`, `AT_INPUTS` and `AT_NAMERS`,
///   and the command form of the `LITERAL` environments, stay refused there.
/// - Inside an environment the analysis skips whole (`Kind::Environment`), where `\begin`
///   opens a TeX group that `\end` closes. Inside a definition made there any listed
///   command is accepted: its tokens are not run where they are read. Outside one, only
///   `\makeatletter`, `\makeatother`, `\let` and a `\csname` whose name is written out,
///   which cannot move the environment's end. Answers each such environment with its
///   first listed command: the caller refuses the project if anything it reads could
///   carry an effect out of a group (`keeps_groups`).
fn lexical_safety<'a>(
    source: &'a str,
    mask: &[bool],
    scopes: &[Scope<'a>],
) -> Result<Vec<(&'a str, &'a str, usize, usize)>> {
    let misplaced = |name: &str| {
        format!("\\{name} is inside braces, mathematics or a conditional, where PaperTok cannot follow it. Move it out, around the definitions that need it.")
    };
    let mut scopes = scopes.iter().peekable();
    // Each skipped environment that holds a listed command: the command, the
    // environment's name and its span.
    let mut contained = Vec::new();
    // In the environment being read: its first listed command, the first command that
    // would let one outlast it, and the span of the definition being read.
    let mut listed = None;
    let mut breach = None;
    let mut definition = 0..0;
    // The command right before this one, when it takes the next command as its argument.
    let mut taker = None;
    let mut at = 0;
    while at < source.len() {
        while scopes.next_if(|scope| scope.end <= at).is_some() {
            (listed, breach) = (None, None);
        }
        let scope = scopes.peek().filter(|scope| scope.start <= at);
        if let Some(Scope {
            kind: Kind::Analysed,
            end,
            ..
        }) = scope
        {
            at = *end;
            taker = None;
            continue;
        }
        if mask[at] {
            at += 1;
            continue;
        }
        if source[at..].starts_with("^^") {
            return Err("TeX character-code escapes cannot be annotated safely.".into());
        }
        if source.as_bytes()[at] != b'\\' {
            let character = source[at..].chars().next().expect("source character");
            if !character.is_whitespace() {
                taker = None;
            }
            at += character.len_utf8();
            continue;
        }
        let taken = taker.take();
        let (name, end) = word(
            source,
            at,
            matches!(
                scope,
                Some(Scope {
                    kind: Kind::AtLetter,
                    ..
                })
            ),
        );
        taker = TAKERS.contains(&name).then_some(name);
        at = match scope {
            Some(Scope {
                kind: Kind::Environment(environment),
                start: from,
                end: until,
            }) => {
                if matches!(name, "ExplSyntaxOn" | "ExplSyntaxOff" | "includeonly") {
                    return Err(reads(name));
                }
                let defining = definition.contains(&at);
                if DEFINERS.contains(&name) {
                    // From the name it defines to the end of its body. A definition the
                    // analysis cannot delimit covers nothing.
                    if let Ok((_, from)) = defined(source, end, mask, true) {
                        if let Ok(to) = definition_end(source, name, from, mask) {
                            definition = from..to.min(*until).max(definition.end);
                        }
                    }
                }
                if UNSAFE.contains(&name) {
                    let run_here = matches!(name, "makeatletter" | "makeatother" | "let")
                        || (name == "csname"
                            && built_name(source, end).is_some_and(|built| {
                                !read_by_name(built)
                                    && ![UNSAFE, AT_READERS, LITERAL, AT_INPUTS, AT_NAMERS]
                                        .iter()
                                        .any(|names| names.contains(&built))
                            }));
                    if !defining && !run_here {
                        return Err(format!(
                            "\\{name} is used in the {environment} environment outside any definition, where it can change how the rest of the source is read; this source cannot be annotated safely."
                        ));
                    }
                    if listed.replace(listed.unwrap_or(name)).is_none() {
                        contained.push((name, *environment, *from, *until));
                    }
                }
                if !defining && breach.is_none() {
                    // Whether `@` is a letter here is not tracked: it is read both ways.
                    let kernel = word(source, at, true).0;
                    if name == "endgroup" {
                        breach = Some(format!(
                            "\\endgroup closes the group of the {environment} environment before its end"
                        ));
                    } else if [AT_READERS, LITERAL, AT_NAMERS]
                        .iter()
                        .any(|names| names.contains(&kernel))
                    {
                        breach = Some(format!(
                            "\\{kernel} is used in the {environment} environment outside any definition"
                        ));
                    }
                }
                if let (Some(listed), Some(breach)) = (listed, &breach) {
                    return Err(format!(
                        "{breach}, so the effect of \\{listed} may reach the text after it; this source cannot be annotated safely."
                    ));
                }
                end
            }
            Some(scope) => {
                // The two commands that delimit the block must be run, not taken.
                let delimits = (name == "makeatletter" && at == scope.start)
                    || (name == "makeatother" && end == scope.end);
                if let Some(taker) = taken.filter(|_| delimits) {
                    return Err(format!(
                        "\\{taker} takes the \\{name} after it instead of running it, so PaperTok cannot tell where @ is a letter. Put \\{name} on its own, around the definitions that need it."
                    ));
                }
                match name {
                    "makeatletter" | "makeatother" if delimits => {}
                    "makeatletter" | "makeatother" => return Err(misplaced(name)),
                    "let" => {
                        renamed(source, end, mask, true)?;
                    }
                    "input" | "include" | "endinput" => {
                        return Err(format!(
                            "\\{name} between \\makeatletter and \\makeatother cannot be followed. Move it after \\makeatother."
                        ));
                    }
                    name if AT_INPUTS.contains(&name) => {
                        return Err(format!(
                            "\\{name} reads a file PaperTok cannot follow. Use \\input after \\makeatother."
                        ));
                    }
                    name if AT_NAMERS.contains(&name) => {
                        return Err(format!(
                            "\\{name} builds a command's name, so PaperTok cannot tell which command it defines or runs."
                        ));
                    }
                    name if [UNSAFE, AT_READERS, LITERAL]
                        .iter()
                        .any(|names| names.contains(&name)) =>
                    {
                        return Err(reads(name));
                    }
                    _ => {}
                }
                end
            }
            None => {
                match name {
                    "let" => {
                        renamed(source, end, mask, false)?;
                    }
                    "makeatletter" | "makeatother" => return Err(misplaced(name)),
                    name if UNSAFE.contains(&name) => return Err(reads(name)),
                    _ => {}
                }
                end
            }
        };
    }
    Ok(contained)
}

fn safe_text(source: &str, start: usize, end: usize, mask: &[bool], depth: usize) -> Result<Text> {
    if depth > DEPTH_LIMIT {
        return Err("The passage has too many nested groups.".into());
    }
    let mut text = Text::default();
    let mut at = start;
    while at < end {
        if mask[at] {
            return Err("The passage crosses a comment or literal region.".into());
        }
        let character = source[at..].chars().next().expect("source character");
        if character == '{' || character == '\\' {
            let (name, next) = if character == '\\' {
                command(source, at)
            } else {
                ("", at)
            };
            if character == '{' || FONTS.contains(&name) {
                let (inner, until, after) = argument(source, next, mask)?;
                if after > end {
                    return Err("The passage cuts through a LaTeX group.".into());
                }
                let mut content = safe_text(source, inner, until, mask, depth + 1)?;
                if let (Some(first), Some(last)) = (
                    content.units.iter().find(|unit| unit.character != ' '),
                    content.units.iter().rfind(|unit| unit.character != ' '),
                ) {
                    content.groups.push(Group {
                        start: at,
                        end: after,
                        first: first.start,
                        last: last.end,
                    });
                }
                text.append(content);
                at = after;
            } else if matches!(name, "%" | "#" | "&" | "_" | "{" | "}" | "$" | " ") {
                text.push(name.chars().next().expect("escaped literal"), at, next);
                at = next;
            } else {
                return Err(format!(
                    "The passage contains an unsupported command: \\{name}."
                ));
            }
        } else if matches!(character, '}' | '$' | '#' | '&' | '_' | '^' | '%') {
            return Err("The passage crosses LaTeX syntax or mathematics.".into());
        } else if character.is_whitespace() {
            let until = spaces(source, at).min(end);
            if line_breaks(&source[at..until]) > 1 {
                return Err("An annotation cannot cross a paragraph break.".into());
            }
            text.push(' ', at, until);
            at = until;
        } else {
            let next = at + character.len_utf8();
            text.push(character, at, next);
            at = next;
        }
    }
    Ok(text)
}

fn skip_arguments(source: &str, mut at: usize, mask: &[bool]) -> Result<usize> {
    if source.as_bytes().get(at) == Some(&b'*') {
        at += 1;
    }
    loop {
        let next = spaces(source, at);
        at = match source.as_bytes().get(next) {
            Some(b'{') => group(source, next, mask, b'{', b'}')?.2,
            Some(b'[') => group(source, next, mask, b'[', b']')?.2,
            _ => return Ok(at),
        };
    }
}

fn skip_math(source: &str, mut at: usize, closing: &str, mask: &[bool]) -> Result<usize> {
    while at < source.len() {
        if mask[at] {
            at += 1;
            continue;
        }
        if source[at..].starts_with(closing) {
            return Ok(at + closing.len());
        }
        if source.as_bytes()[at] == b'\\' {
            at = command(source, at).1;
        } else {
            at += source[at..]
                .chars()
                .next()
                .expect("source character")
                .len_utf8();
        }
    }
    Err("A mathematics region is not closed.".into())
}

fn skip_conditional<'a>(
    source: &'a str,
    opening: &str,
    mut at: usize,
    mask: &[bool],
    scopes: &mut Vec<Scope<'a>>,
) -> Result<usize> {
    let mut depth = 1usize;
    let mut brace_depth = 0usize;
    let mut math: Option<(&'static str, usize)> = None;
    let mut skip_tokens = conditional_test_tokens(opening);
    let mut skip_ws = skip_tokens > 0;
    let mut poisoned = false;
    // Per open conditional: `(current_branch_clean, any_branch_dirty)`. Alternative branches
    // separated by `\else`/`\or` are mutually exclusive, so `current_branch_clean` resets at
    // `\else`/`\or`, while `any_branch_dirty` propagates to the enclosing branch on `\fi`.
    let mut branch_state = vec![(!expanding_conditional_test(opening), false)];
    let mark_dirty = |state: &mut Vec<(bool, bool)>| {
        if let Some(top) = state.last_mut() {
            top.0 = false;
            top.1 = true;
        }
    };
    while at < source.len() {
        if mask[at] {
            if source.as_bytes()[at] == b'%' {
                let line_end = source[at..]
                    .find('\n')
                    .map_or(source.len(), |offset| at + offset + 1);
                if skip_tokens > 0 {
                    // TeX's `%` discards the line end and enters state N (ignoring leading spaces
                    // on the next line); a blank line right after emits `\par`.
                    skip_ws = true;
                    let after_indent = source[line_end..]
                        .bytes()
                        .take_while(|byte| matches!(byte, b' ' | b'\t'))
                        .count();
                    if matches!(
                        source.as_bytes().get(line_end + after_indent),
                        Some(b'\n' | b'\r')
                    ) {
                        poisoned = true;
                    }
                }
                at = line_end;
                continue;
            }
            // Non-comment masked regions (`\verb`, `\lstinline`, literal environments) are
            // tokenized normally by TeX's false-branch scanner, so refuse `\makeatletter` after them.
            poisoned = true;
            while at < source.len() && mask[at] {
                at += 1;
            }
            continue;
        }
        if skip_tokens > 0 {
            let byte = source.as_bytes()[at];
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
                let mut next = at;
                while source
                    .as_bytes()
                    .get(next)
                    .is_some_and(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
                {
                    next += 1;
                }
                if line_breaks(&source[at..next]) > 1 {
                    poisoned = true;
                }
                if !skip_ws {
                    skip_tokens -= 1;
                }
                at = next;
                continue;
            }
            let character = source[at..].chars().next().expect("source character");
            skip_tokens -= 1;
            if character == '\\' {
                let (name, next) = command(source, at);
                skip_ws = name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic());
                if !name.is_ascii() || name.bytes().any(|b| b.is_ascii_control()) {
                    poisoned = true;
                } else if name.starts_with("if") {
                    depth += 1;
                    branch_state.push((false, true));
                    poisoned = true;
                } else if name == "fi" {
                    depth -= 1;
                    branch_state.pop();
                    poisoned = true;
                    if depth == 0 {
                        return Ok(next);
                    }
                } else if matches!(name, "else" | "or") {
                    poisoned = true;
                }
                if depth > DEPTH_LIMIT {
                    return Err("The LaTeX conditionals are too deeply nested.".into());
                }
                at = next;
            } else {
                skip_ws = false;
                if !character.is_ascii()
                    || character.is_control()
                    || matches!(character, '{' | '}' | '$')
                {
                    poisoned = true;
                }
                at += character.len_utf8();
            }
            continue;
        }
        if let Some((closing, math_depth)) = math {
            if brace_depth == math_depth && source[at..].starts_with(closing) {
                math = None;
                at += closing.len();
                continue;
            }
            match source.as_bytes()[at] {
                b'{' => {
                    brace_depth += 1;
                    at += 1;
                }
                b'}' => {
                    if let Some(next_depth) = brace_depth.checked_sub(1) {
                        brace_depth = next_depth;
                        if brace_depth < math_depth {
                            poisoned = true;
                        }
                    } else {
                        poisoned = true;
                    }
                    at += 1;
                }
                b'\\' => {
                    let (name, next) = command(source, at);
                    if name.starts_with("if") {
                        depth += 1;
                        branch_state.push((false, true));
                        poisoned = true;
                    } else if name == "fi" {
                        depth -= 1;
                        branch_state.pop();
                        poisoned = true;
                        if depth == 0 {
                            return Ok(next);
                        }
                    } else if matches!(name, "else" | "or")
                        || GROUPERS.contains(&name)
                        || DEFINERS.contains(&name)
                        || TAKERS.contains(&name)
                        || name == "expandafter"
                    {
                        poisoned = true;
                    }
                    if depth > DEPTH_LIMIT {
                        return Err("The LaTeX conditionals are too deeply nested.".into());
                    }
                    at = next;
                }
                _ => {
                    at += source[at..]
                        .chars()
                        .next()
                        .expect("source character")
                        .len_utf8();
                }
            }
            continue;
        }
        match source.as_bytes()[at] {
            b'$' => {
                let closing = if source[at..].starts_with("$$") {
                    "$$"
                } else {
                    "$"
                };
                math = Some((closing, brace_depth));
                at += closing.len();
                continue;
            }
            b'{' => {
                brace_depth += 1;
                at += 1;
                continue;
            }
            b'}' => {
                if let Some(next_depth) = brace_depth.checked_sub(1) {
                    brace_depth = next_depth;
                } else {
                    poisoned = true;
                }
                at += 1;
                continue;
            }
            b'\\' => {}
            _ => {
                at += source[at..]
                    .chars()
                    .next()
                    .expect("source character")
                    .len_utf8();
                continue;
            }
        }
        let (name, next) = command(source, at);
        if name.starts_with("if") {
            depth += 1;
            if depth > DEPTH_LIMIT {
                return Err("The LaTeX conditionals are too deeply nested.".into());
            }
            branch_state.push((!expanding_conditional_test(name), false));
            skip_tokens = conditional_test_tokens(name);
            skip_ws = skip_tokens > 0;
            at = next;
        } else if name == "fi" {
            depth -= 1;
            let any_dirty = branch_state.pop().is_none_or(|(_, dirty)| dirty);
            if any_dirty {
                mark_dirty(&mut branch_state);
            }
            if brace_depth != 0 {
                poisoned = true;
            }
            if depth == 0 {
                return Ok(next);
            }
            at = next;
        } else if matches!(name, "else" | "or") {
            if brace_depth != 0 {
                poisoned = true;
            } else if let Some(top) = branch_state.last_mut() {
                top.0 = true;
            }
            at = next;
        } else if matches!(name, "(" | "[") {
            math = Some((if name == "(" { "\\)" } else { "\\]" }, brace_depth));
            at = next;
        } else if TAKERS.contains(&name) || name == "expandafter" {
            poisoned = true;
            at = next;
        } else if !poisoned && brace_depth == 0 && DEFINERS.contains(&name) {
            let skipped = defined(source, next, mask, false)
                .and_then(|(_, after_name)| definition_end(source, name, after_name, mask))
                .ok()
                .filter(|&end| !has_conditional_token(source, next, end, mask));
            if let Some(end) = skipped {
                at = end;
            } else {
                poisoned = true;
                at = next;
            }
        } else if !poisoned && brace_depth == 0 && branch_state.iter().all(|&(clean, _)| clean) {
            if name == "makeatletter" {
                let end = at_letter_block(source, next, mask, true)?;
                scopes.push(Scope {
                    start: at,
                    end,
                    kind: Kind::AtLetter,
                });
                at = end;
            } else if GROUPERS.contains(&name) {
                mark_dirty(&mut branch_state);
                at = next;
            } else {
                at = next;
            }
        } else {
            at = next;
        }
    }
    Err("A LaTeX conditional is not closed.".into())
}

fn skip_environment(source: &str, mut at: usize, name: &str, mask: &[bool]) -> Result<usize> {
    let mut depth = 1;
    while at < source.len() {
        if mask[at] {
            at += 1;
            continue;
        }
        if source.as_bytes()[at] != b'\\' {
            at += source[at..]
                .chars()
                .next()
                .expect("source character")
                .len_utf8();
            continue;
        }
        let (command, next) = command(source, at);
        if matches!(command, "begin" | "end") {
            let (from, to, after) = argument(source, next, mask)?;
            if &source[from..to] == name {
                if command == "begin" {
                    depth += 1;
                } else {
                    depth -= 1;
                }
                if depth == 0 {
                    return Ok(after);
                }
                if depth > DEPTH_LIMIT {
                    return Err("The LaTeX environments are too deeply nested.".into());
                }
            }
            at = after;
        } else {
            at = next;
        }
    }
    Err(format!("The {name} environment is not closed."))
}

fn redefines(defined: &str) -> String {
    format!("The source redefines \\{defined}; its passages cannot be annotated safely.")
}

/// The name that a definition command ending at `at` defines, and where that name ends.
fn defined<'a>(
    source: &'a str,
    mut at: usize,
    mask: &[bool],
    at_letter: bool,
) -> Result<(&'a str, usize)> {
    if source.as_bytes().get(at) == Some(&b'*') {
        at += 1;
    }
    at = spaces(source, at);
    if source.as_bytes().get(at) == Some(&b'\\') {
        return Ok(word(source, at, at_letter));
    }
    let (from, to, next) = argument(source, at, mask)?;
    Ok((source[from..to].trim().trim_start_matches('\\'), next))
}

/// Where the definition that the command `name`, ending at `at`, makes ends. `at_letter`
/// says whether `@` is a letter in the name it defines.
fn definition(
    source: &str,
    name: &str,
    at: usize,
    mask: &[bool],
    at_letter: bool,
) -> Result<usize> {
    let (defined, next) = defined(source, at, mask, at_letter)?;
    if recognised(defined) {
        return Err(redefines(defined));
    }
    definition_end(source, name, next, mask)
}

/// Where the definition that the command `name` makes ends, after the name it defines,
/// which ends at `next`.
fn definition_end(source: &str, name: &str, next: usize, mask: &[bool]) -> Result<usize> {
    if matches!(name, "def" | "gdef" | "edef" | "xdef") {
        let mut body = next;
        while body < source.len() && source.as_bytes()[body] != b'{' {
            if mask[body] {
                body += 1;
            } else if source.as_bytes()[body] == b'\\' {
                body = command(source, body).1;
            } else {
                body += source[body..]
                    .chars()
                    .next()
                    .expect("source character")
                    .len_utf8();
            }
        }
        return group(source, body, mask, b'{', b'}').map(|value| value.2);
    }
    // What each definer takes after the name: optional arguments, then braced ones. A
    // group after those is not part of the definition: LaTeX runs it.
    let (optional, braced) = match name {
        "newenvironment" | "renewenvironment" => (2, 2),
        "NewDocumentCommand"
        | "RenewDocumentCommand"
        | "ProvideDocumentCommand"
        | "DeclareDocumentCommand" => (0, 2),
        _ => (2, 1),
    };
    let mut at = next;
    for (opening, closing, count) in [(b'[', b']', optional), (b'{', b'}', braced)] {
        for _ in 0..count {
            let start = spaces(source, at);
            if source.as_bytes().get(start) != Some(&opening) {
                break;
            }
            at = group(source, start, mask, opening, closing)?.2;
        }
    }
    Ok(at)
}

pub(super) fn analyze(source: &str, root: bool) -> Result<Document> {
    analyze_at(source, root, 0)
}

/// Whether the source contains `\PaperTokPassage{token}` literally anywhere, comments and
/// literal text included. `scanned_tokens` skips what a mask hides, and the mask can hide
/// a real mark (after a `%` that LaTeX does not read as a comment, as in a URL).
pub(super) fn names_mark(source: &str, token: &str) -> bool {
    source.contains(&format!("\\{MARKER}{{{token}}}"))
}

/// The tokens of the passage marks found outside comments and literal text, in order and
/// with repeats, by a lexical scan: what is known of a source's marks when `analyze`
/// refuses the source. A source whose literal regions cannot be delimited is scanned
/// whole, which can only find more marks.
pub(super) fn scanned_tokens(source: &str) -> Vec<String> {
    let marks = scanned_marks(source).into_iter();
    marks.map(|(token, _)| token).collect()
}

/// `scanned_tokens`, each with whether its mark still has a passage in braces.
pub(super) fn scanned_marks(source: &str) -> Vec<(String, bool)> {
    let mask = literal_mask(source).unwrap_or_else(|_| vec![false; source.len()]);
    let mut marks = Vec::new();
    let mut at = 0;
    while let Some(offset) = source[at..].find('\\') {
        let start = at + offset;
        let (name, next) = command(source, start);
        at = next;
        if mask[start] || name != MARKER {
            continue;
        }
        let open = spaces(source, next);
        let token = source.get(open + 1..open + 65).filter(|token| {
            token
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        });
        if let (Some(b'{'), Some(token), Some(b'}')) = (
            source.as_bytes().get(open),
            token,
            source.as_bytes().get(open + 65),
        ) {
            at = open + 66;
            let passage = argument(source, at, &mask).is_ok_and(|(from, to, _)| {
                source[from..to]
                    .contains(|c: char| !c.is_whitespace() && !matches!(c, '{' | '}' | '~'))
            });
            marks.push((token.to_owned(), passage));
        }
    }
    marks
}

/// A passage token repeated in the source, in one file or across files. The reader sees
/// this message; the agent learns the token from its own write refusal.
pub(super) const REPEATED_MARK: &str = "A highlight is marked more than once in the source. Delete the extra mark, or restore an earlier version from History.";

fn append_nested(
    doc: &mut Document,
    nested: Document,
    offset: usize,
    tokens: &mut BTreeSet<String>,
) -> Result<()> {
    for mut prose in nested.prose {
        prose.start += offset;
        prose.end += offset;
        for unit in &mut prose.units {
            unit.start += offset;
            unit.end += offset;
        }
        for group in &mut prose.groups {
            group.start += offset;
            group.end += offset;
            group.first += offset;
            group.last += offset;
        }
        doc.prose.push(prose);
    }
    for mut wrapper in nested.wrappers {
        if !tokens.insert(wrapper.token.clone()) {
            return Err(REPEATED_MARK.into());
        }
        wrapper.start += offset;
        wrapper.end += offset;
        wrapper.body_start += offset;
        wrapper.body_end += offset;
        doc.wrappers.push(wrapper);
    }
    doc.inputs.extend(nested.inputs);
    doc.skipped.extend(
        nested
            .skipped
            .into_iter()
            .map(|(start, end)| (start + offset, end + offset)),
    );
    doc.contained
        .extend(nested.contained.into_iter().map(|within| Contained {
            start: within.start + offset,
            end: within.end + offset,
            ..within
        }));
    Ok(())
}

fn analyze_at(source: &str, root: bool, depth: usize) -> Result<Document> {
    if depth > DEPTH_LIMIT {
        return Err("The passage has too many nested groups.".into());
    }
    if source.len() > super::TEXT_LIMIT || source.contains('\0') {
        return Err("The LaTeX source is too large or contains a null character.".into());
    }
    let mask = literal_mask(source)?;
    let mut scopes = Vec::new();
    let mut doc = Document {
        prose: Vec::new(),
        wrappers: Vec::new(),
        inputs: Vec::new(),
        literal_inputs: Vec::new(),
        preamble_inputs: Vec::new(),
        preamble_end: None,
        skipped: Vec::new(),
        contained: Vec::new(),
    };
    let mut text = Text::default();
    let mut tokens = BTreeSet::new();
    let mut body = !root;
    let mut body_end = source.len();
    let mut document_ended = false;
    let mut suppressed = None;
    // Unrecognized syntax cannot authorize a mark. Its remaining paragraph can still
    // disqualify another match when both passages would print the same words.
    let resume = |doc: &mut Document, suppressed: &mut Option<usize>, end| {
        if let Some(start) = suppressed.take() {
            if start < end && start >= doc.preamble_end.unwrap_or(0) {
                doc.skipped.push((start, end));
            }
        }
    };
    let mut environments = Vec::new();
    let mut at = 0;
    while at < source.len() {
        if mask[at] {
            text.finish(&mut doc.prose);
            while at < source.len() && mask[at] {
                at += 1;
            }
            continue;
        }
        let character = source[at..].chars().next().expect("source character");
        if character.is_whitespace() {
            let next = spaces(source, at);
            if line_breaks(&source[at..next]) > 1 {
                text.finish(&mut doc.prose);
                resume(&mut doc, &mut suppressed, at);
            } else if body && suppressed.is_none() {
                text.push(' ', at, next);
            }
            at = next;
            continue;
        }
        if character == '$' {
            text.finish(&mut doc.prose);
            let closing = if source[at..].starts_with("$$") {
                "$$"
            } else {
                "$"
            };
            at = skip_math(source, at + closing.len(), closing, &mask)?;
            continue;
        }
        if character == '{' {
            let (inner, until, next) = group(source, at, &mask, b'{', b'}')?;
            if body && suppressed.is_none() {
                match safe_text(source, at, next, &mask, 0) {
                    Ok(content) => text.append(content),
                    Err(_) => {
                        text.finish(&mut doc.prose);
                        append_nested(
                            &mut doc,
                            analyze_at(&source[inner..until], false, depth + 1)?,
                            inner,
                            &mut tokens,
                        )?;
                        scopes.push(Scope {
                            start: inner,
                            end: until,
                            kind: Kind::Analysed,
                        });
                    }
                }
            }
            at = next;
            continue;
        }
        if character != '\\' {
            if matches!(character, '}' | '#' | '&' | '_' | '^') {
                text.finish(&mut doc.prose);
                suppressed.get_or_insert(at);
            } else if body && suppressed.is_none() {
                text.push(character, at, at + character.len_utf8());
            }
            at += character.len_utf8();
            continue;
        }
        let (name, next) = command(source, at);
        if FONTS.contains(&name) {
            let (inner, until, after) = argument(source, next, &mask)?;
            if body && suppressed.is_none() {
                match safe_text(source, at, after, &mask, 0) {
                    Ok(content) => text.append(content),
                    Err(_) => {
                        text.finish(&mut doc.prose);
                        append_nested(
                            &mut doc,
                            analyze_at(&source[inner..until], false, depth + 1)?,
                            inner,
                            &mut tokens,
                        )?;
                        scopes.push(Scope {
                            start: inner,
                            end: until,
                            kind: Kind::Analysed,
                        });
                    }
                }
            }
            at = after;
            continue;
        }
        if matches!(name, "%" | "#" | "&" | "_" | "{" | "}" | "$" | " ") {
            if body && suppressed.is_none() {
                text.push(name.chars().next().expect("literal"), at, next);
            }
            at = next;
            continue;
        }
        text.finish(&mut doc.prose);
        if name == MARKER {
            if !body || suppressed.is_some() {
                return Err("A PaperTok passage is outside supported body prose.".into());
            }
            let (from, to, after_token) = argument(source, next, &mask)?;
            let token = &source[from..to];
            if token.len() != 64
                || !token
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            {
                return Err("PaperTok passage tokens must be lowercase SHA-256 values.".into());
            }
            if !tokens.insert(token.to_owned()) {
                return Err(REPEATED_MARK.into());
            }
            let (body_start, body_end, end) = argument(source, after_token, &mask)?;
            let mut content = safe_text(source, body_start, body_end, &mask, 0)?;
            if content.units.iter().all(|unit| unit.character == ' ') {
                return Err("A PaperTok passage is empty.".into());
            }
            content.finish(&mut doc.prose);
            doc.wrappers.push(Wrapper {
                token: token.to_owned(),
                start: at,
                end,
                body_start,
                body_end,
            });
            at = end;
        } else if matches!(name, "(" | "[") {
            at = skip_math(source, next, if name == "(" { "\\)" } else { "\\]" }, &mask)?;
        } else if name.starts_with("if") {
            at = skip_conditional(source, name, next, &mask, &mut scopes)?;
        } else if matches!(name, "else" | "or" | "fi") {
            return Err("An unmatched LaTeX conditional prevents safe annotation.".into());
        } else if DEFINERS.contains(&name) {
            at = definition(source, name, next, &mask, false)?;
        } else if name == "let" {
            at = renamed(source, next, &mask, false)?;
            // As after an unknown macro, the rest of its paragraph is not taken for prose.
            suppressed.get_or_insert(at);
        } else if name == "makeatletter" {
            let end = at_letter_block(source, next, &mask, false)?;
            scopes.push(Scope {
                start: at,
                end,
                kind: Kind::AtLetter,
            });
            // Neither command takes an argument, so the text around the block is read as
            // it would be without it.
            at = end;
        } else if name == "makeatother" {
            return Err("\\makeatother has no \\makeatletter to close. Remove it, or add the \\makeatletter it closes.".into());
        } else if name == "newif" {
            let defined = spaces(source, next);
            if source.as_bytes().get(defined) != Some(&b'\\') {
                return Err("A conditional declaration is malformed.".into());
            }
            at = command(source, defined).1;
        } else if matches!(name, "begin" | "end") {
            let (from, to, after) = argument(source, next, &mask)?;
            let environment = &source[from..to];
            if environment == "document" {
                if !root {
                    return Err("An included source contains a document boundary.".into());
                }
                if name == "begin" {
                    if doc.preamble_end.is_some() || document_ended {
                        return Err("The source has more than one document body.".into());
                    }
                    doc.preamble_end = Some(at);
                    body = true;
                } else {
                    if !body || !environments.is_empty() {
                        return Err("The document ends inside an unfinished environment.".into());
                    }
                    body = false;
                    body_end = body_end.min(at);
                    document_ended = true;
                }
                resume(&mut doc, &mut suppressed, at);
                at = after;
            } else if PROSE_ENVIRONMENTS.contains(&environment) {
                if name == "begin" {
                    environments.push(environment.to_owned());
                    if environments.len() > DEPTH_LIMIT {
                        return Err("The LaTeX environments are too deeply nested.".into());
                    }
                    at = skip_arguments(source, after, &mask)?;
                } else {
                    if environments.pop().as_deref() != Some(environment) {
                        return Err("The prose environments are not balanced.".into());
                    }
                    at = after;
                }
                resume(&mut doc, &mut suppressed, at);
            } else if name == "begin" {
                let end = skip_environment(source, after, environment, &mask)?;
                scopes.push(Scope {
                    start: after,
                    end,
                    kind: Kind::Environment(environment),
                });
                at = end;
            } else {
                return Err("A LaTeX environment ends without its opening.".into());
            }
        } else if matches!(name, "input" | "include") {
            let (path, end, literal) = input_path(source, next, &mask)?;
            let preamble = root && !body && !document_ended;
            if (body || preamble) && suppressed.is_none() && !literal {
                return Err(
                    "Only literal LaTeX input paths can be followed for annotations.".into(),
                );
            }
            // A preamble input is never followed: it only says whether the root file loads
            // the support file, whatever command comes before it in its paragraph.
            if preamble && literal {
                doc.preamble_inputs.push(path.to_owned());
            } else if body && suppressed.is_none() {
                doc.inputs.push(path.to_owned());
            }
            at = end;
        } else if name == "endinput" {
            body = false;
            body_end = body_end.min(at);
            at = next;
        } else if matches!(name, "par" | "item") {
            resume(&mut doc, &mut suppressed, at);
            at = if name == "item" && source.as_bytes().get(spaces(source, next)) == Some(&b'[') {
                group(source, spaces(source, next), &mask, b'[', b']')?.2
            } else {
                next
            };
        } else if SECTIONS.contains(&name)
            || (root && !body && !document_ended && PREAMBLE.contains(&name))
        {
            at = skip_arguments(source, next, &mask)?;
            resume(&mut doc, &mut suppressed, at);
        } else {
            at = skip_arguments(source, next, &mask)?;
            // Unknown macros may take unbraced or delimited arguments. Do not guess
            // that the remaining words in their paragraph will be rendered as prose.
            suppressed.get_or_insert(next);
        }
    }
    resume(&mut doc, &mut suppressed, body_end);
    text.finish(&mut doc.prose);
    doc.contained
        .extend(lexical_safety(source, &mask, &scopes)?.into_iter().map(
            |(listed, environment, start, end)| Contained {
                listed: listed.to_owned(),
                environment: environment.to_owned(),
                start,
                end,
            },
        ));
    doc.skipped.extend(
        scopes
            .iter()
            .filter(|scope| !matches!(scope.kind, Kind::Analysed))
            .map(|scope| (scope.start, scope.end)),
    );
    // What a skipped environment contains is only as local as its group: nothing in the
    // file may carry an effect out of one. The caller asks the same of the other files.
    if depth == 0 {
        if let Some(relied) = relies_on_group(&doc) {
            keeps_groups(source, Some(&doc), relied)?;
        }
    }
    if !environments.is_empty() || (root && (doc.preamble_end.is_none() || !document_ended)) {
        return Err("The LaTeX document or its prose environments are not closed.".into());
    }
    // A reserved marker hidden in an unsupported macro argument, definition, or
    // conditional cannot silently disappear from reconciliation.
    let known: BTreeSet<usize> = doc.wrappers.iter().map(|wrapper| wrapper.start).collect();
    let mut at = 0;
    while at < source.len() {
        if mask[at] {
            at += 1;
            continue;
        }
        if source.as_bytes()[at] == b'\\' {
            let (name, next) = command(source, at);
            if name == MARKER && !known.contains(&at) {
                return Err("A PaperTok passage is in unsupported LaTeX syntax.".into());
            }
            if depth == 0
                && at >= doc.preamble_end.unwrap_or(0)
                && at < body_end
                && matches!(name, "input" | "include" | "InputIfFileExists")
            {
                if let Ok((path, _, true)) = input_path(source, next, &mask) {
                    doc.literal_inputs.push(path.to_owned());
                }
            }
            at = next;
        } else {
            at += source[at..]
                .chars()
                .next()
                .expect("source character")
                .len_utf8();
        }
    }
    Ok(doc)
}

pub(super) fn normalized(value: &str) -> String {
    let mut result = String::new();
    for word in value.split_whitespace() {
        if !result.is_empty() {
            result.push(' ');
        }
        for ch in word.chars() {
            if let Some(spelling) = spelling(ch) {
                result.push_str(spelling);
            } else {
                result.push(ch);
            }
        }
    }
    result
}

/// Whether the quote is written, as it is, in a part of the source the analysis does not
/// read: a figure, a table, the references, a `\makeatletter` block. `doc` is `source` as
/// `analyze` read it.
pub(super) fn unmarkable(source: &str, doc: &Document, quote: &str) -> bool {
    let quote = normalized(quote);
    !quote.is_empty()
        && doc
            .skipped
            .iter()
            .any(|(start, end)| normalized(&source[*start..*end]).contains(&quote))
}

fn unformatted(source: &str, include_comments: bool) -> String {
    let mut plain = String::new();
    let mut at = 0;
    while at < source.len() {
        let character = source[at..].chars().next().expect("source character");
        if character == '\\' {
            let (name, next) = command(source, at);
            if matches!(name, "%" | "#" | "&" | "_" | "{" | "}" | "$" | " ") {
                plain.push_str(name);
            }
            at = next;
        } else if character == '%' && !include_comments {
            at += source[at..].find('\n').unwrap_or(source.len() - at);
        } else {
            match character {
                '{' | '}' | '$' => {}
                '~' => plain.push(' '),
                _ => plain.push(character),
            }
            at += character.len_utf8();
        }
    }
    normalized(&plain)
}

/// Either the Reader quote or the source wording can recur inside a formatted
/// caption, footnote or other skipped syntax. This can only veto a suggestion.
pub(super) fn contains_skipped_quote(source: &str, wordings: [&str; 2]) -> bool {
    let text = unformatted(source, true);
    wordings.into_iter().any(|phrase| text.contains(phrase))
}

/// A caption or footnote can repeat a passage even though it cannot take a mark.
pub(super) fn skipped_prose(source: &str, doc: &Document) -> Vec<String> {
    doc.skipped
        .iter()
        .filter_map(|&(start, end)| {
            let span = &source[start..end];
            if start < doc.preamble_end.unwrap_or(0) || span.starts_with(r"\makeatletter") {
                return None;
            }
            // A suppressed paragraph can continue after an environment closes.
            let content = span
                .rsplit_once(r"\end{")
                .filter(|(_, tail)| {
                    tail.strip_suffix('}')
                        .is_some_and(|name| !name.contains(['{', '}']))
                })
                .map_or(span, |(body, _)| body);
            Some(unformatted(content, false))
        })
        .collect()
}

pub(super) fn safe_range(source: &str, root: bool, start: usize, end: usize) -> Result<()> {
    if start >= end || !source.is_char_boundary(start) || !source.is_char_boundary(end) {
        return Err("The passage range must cover complete UTF-8 characters.".into());
    }
    let doc = analyze(source, root)?;
    if !doc.prose.iter().any(|prose| {
        start >= prose.start
            && end <= prose.end
            && (prose.units.iter().any(|unit| unit.start == start)
                || prose.groups.iter().any(|group| group.start == start))
            && (prose.units.iter().any(|unit| unit.end == end)
                || prose.groups.iter().any(|group| group.end == end))
    }) {
        return Err("The selection is not one supported LaTeX prose passage.".into());
    }
    let mask = literal_mask(source)?;
    let text = safe_text(source, start, end, &mask, 0)?;
    if text.units.iter().all(|unit| unit.character == ' ') {
        return Err("The passage contains no text.".into());
    }
    Ok(())
}

// A TeX spacing command ends the prose run. Check the source on either side
// without treating the command itself as safe to put inside a highlight.
fn splits_tex_number(source: &str, first: &Unit, last: &Unit, groups: &[Group]) -> bool {
    const SPACES: &[&str] = &[
        r"\,",
        r"\:",
        r"\;",
        r"\!",
        r"\thinspace",
        r"\medspace",
        r"\thickspace",
        r"\negthinspace",
        r"\nobreakspace",
        r"\enspace",
        r"\quad",
        r"\qquad",
    ];
    let boundary = |c: char| c.is_whitespace() || matches!(c, '{' | '}' | '~');
    if last.character.is_numeric() {
        let after = source[last.end..].trim_start_matches(boundary);
        let following = if let Some(size) = after.strip_prefix(r"\hspace") {
            size.trim_start_matches('*')
                .trim_start()
                .strip_prefix('{')
                .and_then(|value| value.split_once('}'))
                .map(|(_, rest)| rest)
        } else {
            SPACES.iter().find_map(|&space| after.strip_prefix(space))
        };
        if let Some(rest) = following {
            let mut next = rest.trim_start_matches(boundary);
            while next.starts_with('\\') {
                let (name, end) = command(next, 0);
                if !FONTS.contains(&name) {
                    break;
                }
                next = next[end..].trim_start_matches(boundary);
            }
            if next.starts_with(char::is_numeric) {
                return true;
            }
        }
    }
    if first.character.is_numeric() {
        let start = groups
            .iter()
            .filter(|group| group.first == first.start)
            .map(|group| group.start)
            .min()
            .unwrap_or(first.start);
        let before = source[..start].trim_end_matches(boundary);
        let preceding = SPACES
            .iter()
            .find_map(|&space| before.strip_suffix(space))
            .or_else(|| {
                let (command, _) = before.rsplit_once('{')?;
                command
                    .trim_end()
                    .trim_end_matches('*')
                    .strip_suffix(r"\hspace")
            });
        if let Some(rest) = preceding {
            return rest.trim_end_matches(boundary).ends_with(char::is_numeric);
        }
    }
    false
}

impl Prose {
    /// Recover the shortest balanced source range for these visible characters. A font
    /// command may have to travel with its argument when a quote crosses its boundary.
    fn source_range(
        &self,
        source: &str,
        mask: &[bool],
        first: usize,
        last: usize,
        quote: &str,
    ) -> Option<(usize, usize)> {
        // A shorter dash or a truncated measurement number is a different passage.
        let splits = |at: usize| {
            if at == 0 || at == self.units.len() {
                return false;
            }
            let a = self.units[at - 1].character;
            let b = self.units[at].character;
            // Neither side of a decimal point or a separator between digits is a safe cut.
            // Text::push folds spaces, including nonbreaking spaces and TeX '~', to ' '.
            let separator = |c| matches!(c, '.' | ',' | '٫' | '٬' | ' ' | '\'' | 'ʼ');
            // In 1e6 or 1E-6, neither the exponent marker nor its sign is a boundary.
            let exponent = (at.saturating_sub(2)..=at).any(|index| {
                if index == 0
                    || !matches!(self.units[index].character, 'e' | 'E')
                    || !self.units[index - 1].character.is_numeric()
                {
                    return false;
                }
                let sign = self
                    .units
                    .get(index + 1)
                    .is_some_and(|unit| matches!(unit.character, '+' | '-' | '−'));
                let digit = index + 1 + usize::from(sign);
                digit >= at
                    && self
                        .units
                        .get(digit)
                        .is_some_and(|unit| unit.character.is_numeric())
            });
            let sign = matches!(a, '+' | '-' | '−' | '±');
            let decimal = |c| matches!(c, '.' | ',' | '٫');
            let digit_after_point = decimal(b)
                && self
                    .units
                    .get(at + 1)
                    .is_some_and(|next| next.character.is_numeric());
            exponent
                || (sign && digit_after_point)
                || (b.is_numeric() && (a.is_numeric() || sign || decimal(a)))
                || (a.is_numeric()
                    && separator(b)
                    && self
                        .units
                        .get(at + 1)
                        .is_some_and(|next| next.character.is_numeric()))
                || (separator(a)
                    && b.is_numeric()
                    && at >= 2
                    && self.units[at - 2].character.is_numeric())
                || (a == b && matches!(a, '-' | '`' | '\''))
        };
        if splits(first)
            || splits(last + 1)
            || splits_tex_number(source, &self.units[first], &self.units[last], &self.groups)
        {
            return None;
        }
        let raw_start = self.units[first].start;
        let raw_end = self.units[last].end;
        let mut starts = vec![raw_start];
        let mut ends = vec![raw_end];
        for group in &self.groups {
            if group.first == raw_start {
                starts.push(group.start);
            }
            if group.last == raw_end {
                ends.push(group.end);
            }
        }
        let mut candidates = Vec::new();
        for begin in starts {
            for finish in &ends {
                if let Ok(text) = safe_text(source, begin, *finish, mask, 0) {
                    let visible: String = text.units.iter().map(|unit| unit.character).collect();
                    if normalized(&visible) == quote {
                        candidates.push((begin, *finish));
                    }
                }
            }
        }
        candidates
            .into_iter()
            .min_by_key(|(begin, finish)| finish - begin)
    }

    pub(super) fn candidate_range(
        &self,
        source: &str,
        start: usize,
        end: usize,
    ) -> Result<Option<(usize, usize)>> {
        let first = self.text[..start].chars().count();
        let quote = &self.text[start..end];
        let last = first + quote.chars().count() - 1;
        Ok(self.source_range(source, &literal_mask(source)?, first, last, quote))
    }
}

/// At most two distinct ranges: enough to distinguish absent, unique and ambiguous.
/// `doc` is `source` as `analyze` already read it.
pub(super) fn matches(source: &str, doc: &Document, quote: &str) -> Result<Vec<(usize, usize)>> {
    let quote = normalized(quote);
    if quote.is_empty() {
        return Err("An annotation needs an exact quote.".into());
    }
    let mask = literal_mask(source)?;
    let mut found = BTreeSet::new();
    for prose in &doc.prose {
        if !prose.text.contains(&quote) {
            continue;
        }
        let offsets: Vec<usize> = prose
            .text
            .char_indices()
            .map(|(offset, _)| offset)
            .chain(std::iter::once(prose.text.len()))
            .collect();
        let mut from = 0;
        while let Some(relative) = prose.text[from..].find(&quote) {
            let start = from + relative;
            let end = start + quote.len();
            let first = offsets.binary_search(&start).expect("UTF-8 quote start");
            let last = offsets.binary_search(&end).expect("UTF-8 quote end") - 1;
            if let Some(best) = prose.source_range(source, &mask, first, last, &quote) {
                found.insert(best);
                if found.len() == 2 {
                    return Ok(found.into_iter().collect());
                }
            }
            from = offsets[first + 1];
        }
    }
    Ok(found.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Analyses the source first, as the reconciliation does before matching.
    fn matches(source: &str, quote: &str, root: bool) -> Result<Vec<(usize, usize)>> {
        super::matches(source, &analyze(source, root)?, quote)
    }

    fn body(text: &str) -> String {
        format!("\\documentclass{{article}}\n\\begin{{document}}\n{text}\n\\end{{document}}")
    }

    fn slices<'a>(source: &'a str, quote: &str, root: bool) -> Vec<&'a str> {
        matches(source, quote, root)
            .unwrap()
            .iter()
            .map(|(start, end)| &source[*start..*end])
            .collect()
    }

    fn marker(token: char, text: &str) -> String {
        format!(
            "\\PaperTokPassage{{{}}}{{{text}}}",
            token.to_string().repeat(64)
        )
    }

    #[test]
    fn normalizes_visible_spaces_and_preserves_unicode_byte_offsets() {
        let source = body("Before naïve\u{a0}  café~résumé and \\% \\& \\_ \\# \\$ \\{x\\}.");
        assert_eq!(
            slices(&source, "naïve café résumé", true),
            ["naïve\u{a0}  café~résumé"]
        );
        assert_eq!(
            slices(&source, "% & _ # $ {x}", true),
            ["\\% \\& \\_ \\# \\$ \\{x\\}"]
        );
        let (start, end) = matches(&source, "naïve café résumé", true).unwrap()[0];
        safe_range(&source, true, start, end).unwrap();
        let middle = source.find('ï').unwrap() + 1;
        assert!(safe_range(&source, true, middle, end).is_err());
        assert!(matches(&source, "Naïve café résumé", true)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn reader_typography_maps_to_the_original_latex_bytes_without_guessing() {
        let prose = "The ``reader'' measures the field---and the lens's focus at 10--20 Hz.";
        let rendered = "The “reader” measures the ﬁeld—and the lens’s focus at 10–20 Hz.";
        let source = body(&format!("Before café: {prose}"));
        assert_eq!(slices(&source, rendered, true), [prose]);
        let source = body(&format!("{rendered} {prose}"));
        assert_eq!(slices(&source, rendered, true), [rendered, prose]);
        assert_eq!(slices(&source, prose, true), [rendered, prose]);
        assert!(slices(&body("ﬃ ﬁeld ﬁ"), "f", true).is_empty());
        assert!(slices(&body("ﬃ ﬁeld ﬁ"), "Field", true).is_empty());
        assert!(slices(&body("10-20 Hz."), "10–20 Hz.", true).is_empty());
        assert!(slices(&body("10---20 Hz."), "10–", true).is_empty());
        assert!(slices(&body("Measurement 11"), "Measurement 1", true).is_empty());
        assert!(slices(&body("112 samples"), "12 samples", true).is_empty());
        assert_eq!(
            slices(
                &body("café \\textit{efficient} response."),
                "eﬃcient response",
                true
            ),
            ["\\textit{efficient} response"]
        );
    }

    #[test]
    fn typography_does_not_split_a_fraction_or_a_grouped_number() {
        for number in [
            "1.5",
            "1,5",
            "1,500",
            "1.500",
            "1\u{202f}500",
            "1\u{a0}500",
            "1\u{2009}500",
            "1~500",
            "1 500",
            "1'500",
            "1’500",
            "1ʼ500",
        ] {
            let source = body(&format!("The field strength reached {number} samples."));
            for quote in [
                "The ﬁeld strength reached 1",
                "The ﬁeld strength reached 1.",
                "The ﬁeld strength reached 1,",
                "5 samples",
                "500 samples",
                ".5 samples",
                ",500 samples",
            ] {
                assert!(slices(&source, quote, true).is_empty(), "{number}: {quote}");
            }
            assert_eq!(slices(&source, &number.replace('~', " "), true), [number]);
        }
        let ordinary = body("The field strength reached 1 sample.");
        assert_eq!(
            slices(&ordinary, "The ﬁeld strength reached 1", true),
            ["The field strength reached 1"]
        );
        assert_eq!(slices(&ordinary, "1 sample", true), ["1 sample"]);
        assert_eq!(
            slices(&body("The gain reached 1. Next run."), "reached 1.", true),
            ["reached 1."]
        );
    }

    #[test]
    fn a_tex_space_cannot_separate_a_highlight_from_the_rest_of_a_number() {
        for number in [
            r"1\,500",
            r"1\thinspace 500",
            r"1\hspace{0.15em}500",
            r"1{\hspace*{0.15em}}500",
            r"1\thinspace{}500",
            r"1\;500",
            r"1\:500",
            r"1\medspace 500",
            r"1\nobreakspace{}500",
            r"1{\,}500",
            r"\textbf{1}\,\emph{500}",
            r"1{\,}\textbf{500}",
        ] {
            let source = body(&format!("The field strength reached {number} samples."));
            for quote in ["The ﬁeld strength reached 1", "1", "500 samples", "500"] {
                assert!(slices(&source, quote, true).is_empty(), "{number}: {quote}");
            }
        }
        assert_eq!(
            slices(
                &body(r"The field strength reached 1\,T."),
                "The ﬁeld strength reached 1",
                true
            ),
            ["The field strength reached 1"]
        );
    }

    #[test]
    fn a_measurement_keeps_its_sign_and_leading_decimal_point() {
        for value in ["-5", "−5", "+5", "±5", ".5", "-.5", ",5", "٫5"] {
            let text = format!("The temperature was {value} degrees at the first sensor.");
            let source = body(&text);
            assert!(
                slices(&source, "5 degrees at the ﬁrst sensor", true).is_empty(),
                "{value}"
            );
            if value == "-.5" {
                assert!(slices(&source, ".5 degrees at the ﬁrst sensor", true).is_empty());
            }
            let full = format!("{value} degrees at the first sensor");
            assert_eq!(slices(&source, &full, true), [full]);
        }
    }

    #[test]
    fn highlights_cannot_split_a_scientific_exponent() {
        for number in ["1e6", "1E+6", "1e-6", "1e−6"] {
            let source = body(&format!("The field strength reached {number} samples."));
            for quote in [
                "The ﬁeld strength reached 1",
                "6 samples",
                "1e",
                "1E+",
                "-6 samples",
            ] {
                assert!(slices(&source, quote, true).is_empty(), "{number}: {quote}");
            }
            assert_eq!(slices(&source, number, true), [number]);
        }
        let source = body("The field strength reached 1 electron.");
        assert_eq!(slices(&source, "reached 1", true), ["reached 1"]);
    }

    #[test]
    fn balances_font_groups_when_quote_crosses_their_boundaries() {
        let source = body("One \\textbf{bold \\emph{word}} after.");
        assert_eq!(
            slices(&source, "bold word after", true),
            ["\\textbf{bold \\emph{word}} after"]
        );
        assert_eq!(
            slices(&source, "One bold word", true),
            ["One \\textbf{bold \\emph{word}}"]
        );
        assert_eq!(slices(&source, "word", true), ["word"]);
        assert!(matches(&source, "old word after", true).unwrap().is_empty());
        for (start, end) in matches(&source, "One bold word", true).unwrap() {
            safe_range(&source, true, start, end).unwrap();
        }
    }

    #[test]
    fn rejects_manual_slices_through_commands_escapes_or_groups() {
        let source = body("One \\textbf{bold word} after \\% done.");
        let command = source.find("textbf").unwrap();
        assert!(safe_range(&source, true, command, command + 6).is_err());
        let percent = source.find('%').unwrap();
        assert!(safe_range(&source, true, percent, percent + 1).is_err());
        let start = source.find("bold").unwrap();
        let end = source.find("after").unwrap() + 5;
        assert!(safe_range(&source, true, start, end).is_err());
        safe_range(&source, true, start, start + 9).unwrap();
    }

    #[test]
    fn excludes_math_comments_and_literal_examples() {
        let source = body(concat!(
            "visible % hidden\n",
            "$hidden$ $$hidden$$ \\(hidden\\) \\[hidden\\]\n",
            "\\begin{align}hidden\\end{align}\n",
            "\\verb|hidden \\catcode| \\verb*+hidden+ \\lstinline[language=TeX]|hidden|\n",
            "\\begin{verbatim}hidden \\PaperTokPassage{bad}{fake}\\end{verbatim}\n",
            "\\begin{lstlisting}hidden\\end{lstlisting}\n",
            "\\begin{minted}{tex}hidden\\end{minted}\n\nvisible",
        ));
        assert!(matches(&source, "hidden", true).unwrap().is_empty());
        assert_eq!(matches(&source, "visible", true).unwrap().len(), 2);
        assert!(matches(&source, "visible visible", true)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn excludes_preamble_definitions_conditionals_and_unknown_arguments() {
        let source = format!("\\newcommand{{\\hidden}}[1]{{hidden}}\n{}", body(concat!(
            "\\newcommand\\local[2][hidden]{hidden}\n",
            "\\def\\localtwo#1{hidden}\n",
            "\\newif\\ifchoice\n\\ifchoice hidden \\iftrue hidden \\else hidden \\fi \\else hidden \\fi\n",
            "\\unknown[hidden]{hidden}{hidden} hidden\n\nvisible",
        )));
        assert!(matches(&source, "hidden", true).unwrap().is_empty());
        assert_eq!(slices(&source, "visible", true), ["visible"]);
    }

    #[test]
    fn follows_only_literal_body_inputs_in_supported_environments() {
        let source = format!(
            "\\input{{glyphtounicode}}\n{}",
            body(concat!(
                "\\section{Ignored title}\nVisible text.\n",
                "\\input{sections/one}\n\\include sections/two\n",
                "\\begin{itemize}\\item \\input{sections/three}\\end{itemize}\n",
                "\\iffalse \\input{hidden}\\fi\n",
                "\\newcommand{\\example}{\\input{hidden}}\n",
                "\\unknown{\\input{hidden}}\n",
            ))
        );
        let doc = analyze(&source, true).unwrap();
        assert_eq!(
            doc.inputs,
            ["sections/one", "sections/two", "sections/three"]
        );
        assert_eq!(
            &source[doc.preamble_end.unwrap()..][..16],
            "\\begin{document}"
        );
        assert_eq!(slices(&source, "Visible text.", true), ["Visible text."]);
        assert_eq!(analyze("\\input{child}", false).unwrap().inputs, ["child"]);
        assert!(analyze(&body("\\input{\\computed}"), true).is_err());
    }

    #[test]
    fn enumerates_duplicate_quotes_and_overlapping_text_matches() {
        let source = body("same text then same text\n\naaa");
        assert_eq!(matches(&source, "same text", true).unwrap().len(), 2);
        let ranges = matches(&source, "aa", true).unwrap();
        assert_eq!(ranges.len(), 2);
        assert_eq!(ranges[0].0 + 1, ranges[1].0);
    }

    #[test]
    fn repeated_source_stops_after_proving_the_quote_is_ambiguous() {
        let source = "a".repeat(10_000);
        assert_eq!(matches(&source, "aa", false).unwrap(), [(0, 2), (1, 3)]);
        assert_eq!(matches(&source, "a", false).unwrap(), [(0, 1), (1, 2)]);
    }

    #[test]
    fn wrapper_spans_survive_translated_unicode_and_font_commands() {
        let marked = marker('a', "Texte \\textbf{révisé} avec λ.");
        let source = body(&format!("Before {marked} after."));
        let doc = analyze(&source, true).unwrap();
        let wrapper = &doc.wrappers[0];
        assert_eq!(&source[wrapper.start..wrapper.end], marked);
        assert_eq!(
            &source[wrapper.body_start..wrapper.body_end],
            "Texte \\textbf{révisé} avec λ."
        );
        assert_eq!(wrapper.token, "a".repeat(64));
        assert_eq!(
            slices(&source, "Texte révisé avec λ.", true),
            ["Texte \\textbf{révisé} avec λ."]
        );
    }

    #[test]
    fn recognizes_wrappers_inserted_inside_existing_font_groups() {
        let marked = marker('b', "bold word");
        let source = body(&format!("One \\textbf{{{marked}}} after."));
        let doc = analyze(&source, true).unwrap();
        assert_eq!(doc.wrappers.len(), 1);
        assert_eq!(&source[doc.wrappers[0].start..doc.wrappers[0].end], marked);
        assert_eq!(slices(&source, "bold word", true), ["bold word"]);
    }

    #[test]
    fn rejects_duplicate_nested_malformed_and_unsafe_wrappers() {
        for text in [
            format!("{} {}", marker('a', "one"), marker('a', "two")),
            format!("{} \\textbf{{{}}}", marker('a', "one"), marker('a', "two")),
            marker('a', &marker('b', "nested")),
            marker('A', "uppercase token"),
            "\\PaperTokPassage{short}{text}".into(),
            format!("\\PaperTokPassage{{{}}}{{unclosed", "a".repeat(64)),
            marker('a', "one\n\ntwo"),
            marker('a', "one $x$ two"),
            marker('a', "one \\unknown{text} two"),
            marker('a', "one % comment\ntwo"),
            marker('a', "  "),
        ] {
            assert!(analyze(&body(&text), true).is_err(), "accepted {text}");
        }
    }

    #[test]
    fn a_source_the_analysis_refuses_still_shows_its_marks_to_a_lexical_scan() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let source = body(&format!(
            "{} stray \\fi\n\n{} and {}\n\n% {}\n\\verb|{}|\n{} \\PaperTokPassage{{short}}{{x}}",
            marker('a', "one"),
            marker('b', "two"),
            marker('a', "again"),
            marker('c', "commented"),
            marker('d', "literal"),
            "\\PaperTokPassage {".to_owned() + &b + "}{spaced}",
        ));
        assert!(analyze(&source, true).is_err());
        assert_eq!(scanned_tokens(&source), [a.clone(), b.clone(), a, b]);
        // An unclosed literal command: the whole source is scanned.
        assert_eq!(
            scanned_tokens(&format!("\\verb|{}", marker('c', "open"))),
            ["c".repeat(64)]
        );
    }

    #[test]
    fn reserved_wrappers_in_unsupported_contexts_cannot_silently_disappear() {
        let marked = marker('a', "hidden");
        for source in [
            body(&format!("\\unknown{{{marked}}}")),
            body(&format!("\\iffalse {marked} \\fi")),
            body(&format!("${marked}$")),
            body(&format!("\\begin{{equation}}{marked}\\end{{equation}}")),
        ] {
            assert!(analyze(&source, true).is_err());
        }
    }

    #[test]
    fn refuses_lexical_changes_and_redefined_supported_commands() {
        for source in [
            body("\\catcode`\\%=12 visible"),
            body("\\csname catcode\\endcsname visible"),
            body("^^5ccatcode visible"),
            body("\\def\\textbf#1{$#1$} visible"),
            body("\\renewcommand{\\emph}[1]{#1} visible"),
            body("\\let\\textbf\\unknown visible"),
        ] {
            assert!(analyze(&source, true).is_err());
        }
    }

    fn preamble(text: &str) -> String {
        format!(
            "\\documentclass{{article}}\n{text}\n\\begin{{document}}\nvisible\n\\end{{document}}"
        )
    }

    /// One use of each command the lexical check lists.
    const LISTED: [(&str, &str); 25] = [
        ("catcode", "\\catcode`\\@=11 "),
        ("mathcode", "\\mathcode`\\*=\"8000 "),
        ("lccode", "\\lccode`\\A=`\\a "),
        ("uccode", "\\uccode`\\a=`\\A "),
        ("delcode", "\\delcode`\\.=0 "),
        ("endlinechar", "\\endlinechar=-1 "),
        ("escapechar", "\\escapechar=-1 "),
        ("obeylines", "\\obeylines "),
        ("obeyspaces", "\\obeyspaces "),
        ("scantokens", "\\scantokens{x}"),
        ("csname", "\\csname relax\\endcsname "),
        ("let", "\\let\\papertokalias\\relax "),
        ("futurelet", "\\futurelet\\papertokalias\\relax\\relax "),
        ("ExplSyntaxOn", "\\ExplSyntaxOn "),
        ("ExplSyntaxOff", "\\ExplSyntaxOff "),
        ("makeatletter", "\\makeatletter "),
        ("makeatother", "\\makeatother "),
        ("includeonly", "\\includeonly{one}"),
        ("chardef", "\\chardef\\papertokalias=1 "),
        ("mathchardef", "\\mathchardef\\papertokalias=1 "),
        ("countdef", "\\countdef\\papertokalias=1 "),
        ("dimendef", "\\dimendef\\papertokalias=1 "),
        ("skipdef", "\\skipdef\\papertokalias=1 "),
        ("muskipdef", "\\muskipdef\\papertokalias=1 "),
        ("toksdef", "\\toksdef\\papertokalias=1 "),
    ];

    #[test]
    fn each_listed_command_is_accepted_only_where_it_cannot_change_what_is_read() {
        for (name, usage) in LISTED {
            // Where the analysis reads commands, only an alias between two plain names.
            let alias = name == "let";
            for source in [
                preamble(usage),
                preamble(&format!("\\newcommand{{\\papertokmacro}}{{{usage}}}")),
                body(&format!("{usage}\n\nvisible")),
                body(&format!("\\begin{{quote}}{usage}\\end{{quote}}\n\nvisible")),
                body(&format!("\\unknown{{{usage}}}\n\nvisible")),
                body(&format!("${usage}$\n\nvisible")),
                body(&format!("\\iftrue {usage}\\fi\n\nvisible")),
                format!("{usage}\n\nvisible"),
            ] {
                assert_eq!(
                    analyze(&source, true).is_ok() || analyze(&source, false).is_ok(),
                    alias,
                    "{source}"
                );
            }
            // Inside a block, as outside: only the alias.
            let block = preamble(&format!("\\makeatletter\n{usage}\n\\makeatother"));
            assert_eq!(analyze(&block, true).is_ok(), alias, "{block}");
            // Inside an environment the analysis skips. Run where the environment is,
            // only the four that cannot move its end.
            let run = body(&format!(
                "\\begin{{figure}}{usage}\\end{{figure}}\n\nvisible"
            ));
            assert_eq!(
                analyze(&run, true).is_ok(),
                matches!(name, "makeatletter" | "makeatother" | "let" | "csname"),
                "{run}"
            );
            // As the tokens of a definition made there, all but three.
            let contained = !matches!(name, "ExplSyntaxOn" | "ExplSyntaxOff" | "includeonly");
            let defined = body(&format!(
                "\\begin{{figure}}\\def\\papertokmacro{{{usage}}}\\end{{figure}}\n\nvisible"
            ));
            assert_eq!(analyze(&defined, true).is_ok(), contained, "{defined}");
            if contained {
                assert_eq!(slices(&defined, "visible", true), ["visible"]);
            }
            // Refused when anything in the file could carry an effect out of a group,
            // or closes the environment's group by hand.
            for escaped in [
                defined.replace("\\def", "\\global\\def"),
                defined.replace(
                    "\\begin{document}",
                    "\\def\\papertokescape{\\global}\n\\begin{document}",
                ),
                defined.replace("\n\nvisible", "\n\nvisible\n\n{\\aftergroup\\relax}"),
                defined.replace(
                    "\\begin{figure}",
                    "\\begin{table}\\gdef\\papertokescape{}\\end{table}\n\n\\begin{figure}",
                ),
                defined.replace("\\end{figure}", "\\endgroup\\begingroup\\end{figure}"),
                defined.replace("\\begin{figure}", "\\begin{figure}\\endgroup\\begingroup"),
            ] {
                assert!(analyze(&escaped, true).is_err(), "{escaped}");
            }
        }
        // Without a listed command an environment is not read at all, as before.
        for unlisted in [
            "\\begin{figure}\\global\\def\\papertokmacro{}\\end{figure}",
            "\\begin{figure}\\begingroup x\\endgroup\\@makeother\\verbatim\\end{figure}",
            // What one environment holds says nothing about the next.
            "\\begin{figure}\\makeatletter\\end{figure}\n\n\\begin{table}\\@makeother\\verbatim\\end{table}",
        ] {
            let source = body(&format!("{unlisted}\n\nvisible"));
            assert_eq!(slices(&source, "visible", true), ["visible"], "{source}");
        }
    }

    #[test]
    fn a_skipped_environment_cannot_leave_the_reading_changed_nor_move_its_own_end() {
        for (preamble, text) in [
            // A group escape under another name, defined outside the environment.
            (
                "\\let\\papertokescape\\global",
                "\\begin{figure}\\papertokescape\\catcode`\\|=3 \\end{figure}",
            ),
            (
                "\\def\\papertokescape{\\global}",
                "\\begin{figure}\\def\\papertokmacro{\\papertokescape\\catcode`\\|=3 }\\papertokmacro\\end{figure}",
            ),
            // A hook that makes every assignment of the environment global.
            (
                "\\AtBeginEnvironment{figure}{\\globaldefs=1 }",
                "\\begin{figure}\\catcode`\\|=3 \\end{figure}",
            ),
            (
                "\\AtBeginEnvironment{figure}{\\globaldefs=1 }",
                "\\begin{figure}\\def\\papertokmacro{\\catcode`\\|=3 }\\papertokmacro\\end{figure}",
            ),
            // The environment's group closed and opened again by hand.
            (
                "\\newenvironment{plain}{}{}",
                "\\begin{plain}\\endgroup\\catcode`\\|=3 \\begingroup\\makeatletter\\def\\@currenvir{plain}\\end{plain}",
            ),
            // The environment's own definition closes its group, or a command defined
            // outside it does: the \endgroup is not in the environment.
            (
                "\\makeatletter\n\\newenvironment{leaky}{\\endgroup}{\\begingroup\\def\\@currenvir{leaky}}\n\\makeatother",
                "\\begin{leaky}\\def\\papertoky{\\catcode`\\|=0 \\catcode`\\\\=12 }\\end{leaky}\n\n\\papertoky",
            ),
            (
                "\\newenvironment{plain}{}{}\n\\def\\closeit{\\endgroup}",
                "\\begin{plain}\\closeit\\def\\papertoky{\\catcode`\\|=0 }\\begingroup\\makeatletter\\def\\@currenvir{plain}\\end{plain}",
            ),
            (
                "",
                "\\begingroup Grouped words.\\endgroup\n\n\\begin{figure}\\makeatletter\\end{figure}",
            ),
            // A package's own global definer around the change.
            (
                "",
                "\\begin{figure}\\addto\\papertokhook{\\catcode`\\|=3 }\\end{figure}\n\n\\papertokhook",
            ),
            // A change that moves the environment's end: LaTeX ends it at |end{figure}.
            (
                "",
                "\\begin{figure}\\catcode`\\|=0 \\catcode`\\\\=12 \\end{figure}\nVisible text here |end{figure}",
            ),
            // The command that closes the group, given another meaning: the name a
            // definition defines is not part of its body.
            (
                "",
                "\\begin{figure}\\makeatletter\\def\\endgroup{}\\end{figure}",
            ),
            // The environment's name changed, then literal text started as a command:
            // LaTeX reads on to \end{verbatim}, which the analysis takes for a comment.
            (
                "\\newenvironment{plain}{}{}",
                "\\begin{plain}\\makeatletter\\def\\@currenvir{verbatim}\\verbatim\\end{plain}\nVisible text here\n%\\end{verbatim}",
            ),
            (
                "\\newenvironment{plain}{}{}",
                "\\begin{plain}\\makeatletter\\let\\@checkend\\@gobble\\verbatim\\end{plain}\nVisible text here\n%\\end{verbatim}",
            ),
            (
                "\\newenvironment{plain}{}{}",
                "\\begin{plain}\\expandafter\\def\\csname @currenvir\\endcsname{verbatim}\\verbatim\\end{plain}\nVisible text here\n%\\end{verbatim}",
            ),
            (
                "",
                "\\begin{figure}\\csname verbatim\\endcsname\\end{figure}",
            ),
            // The same commands under a built name, or by the kernel's spelling.
            (
                "",
                "\\begin{figure}\\csname catcode\\endcsname`\\|=0 \\end{figure}",
            ),
            (
                "",
                "\\begin{figure}\\csname cat\\papertokmacro\\endcsname`\\|=0 \\end{figure}",
            ),
            (
                "",
                "\\begin{figure}\\csname endgroup\\endcsname\\end{figure}",
            ),
            (
                "",
                "\\begin{figure}\\makeatletter\\@makeother\\|\\end{figure}",
            ),
            (
                "",
                "\\begin{figure}\\@nameuse{catcode}`\\|=0 \\makeatletter\\end{figure}",
            ),
        ] {
            let source = format!(
                "\\documentclass{{article}}\n{preamble}\n\\begin{{document}}\nIntro words.\n\n{text}\n\nThe |velocity| is high.\n\\end{{document}}"
            );
            assert!(analyze(&source, true).is_err(), "{source}");
        }
        // What bibliography styles write outside definitions: a name written out.
        let named = body(concat!(
            "\\begin{thebibliography}{9}\n",
            "\\expandafter\\ifx\\csname natexlab\\endcsname\\relax\\def\\natexlab#1{#1}\\fi\n",
            "\\csname url@samestyle\\endcsname\n",
            "\\makeatletter\\def\\papertok@clean{\\begingroup\\@makeother\\%\\endgroup}\\makeatother\n",
            "\\bibitem{key} A.~Author, Title (2020).\n",
            "\\end{thebibliography}\n\nvisible",
        ));
        assert_eq!(slices(&named, "visible", true), ["visible"]);
    }

    #[test]
    fn a_closed_makeatletter_block_reads_at_as_a_letter_and_holds_no_prose() {
        let marked = marker('a', "marked words");
        let source = format!(
            "{}\n\\begin{{document}}\nBefore the block.\n\n\\makeatletter\n\\@ifundefined{{x}}{{inside braces}}{{b}} inside words\n\n\\@addtoreset{{equation}}{{section}} more inside\n\\makeatother\n\nAfter the block {marked}, write to name@host.org today.\n\\end{{document}}",
            concat!(
                "\\documentclass{article}\n",
                "\\makeatletter\n",
                "\\def\\input@path{{figures/}}\n",
                "\\renewcommand\\@biblabel[1]{#1.}\n",
                "\\makeatother\n",
                "\\input{papertok-annotations}",
            )
        );
        let doc = analyze(&source, true).unwrap();
        assert_eq!(doc.preamble_inputs, ["papertok-annotations"]);
        assert_eq!(doc.wrappers.len(), 1);
        assert_eq!(&source[doc.wrappers[0].start..doc.wrappers[0].end], marked);
        for inside in ["inside braces", "inside words", "more inside"] {
            assert!(
                matches(&source, inside, true).unwrap().is_empty(),
                "{inside}"
            );
        }
        assert_eq!(
            slices(&source, "Before the block.", true),
            ["Before the block."]
        );
        assert_eq!(slices(&source, "name@host.org", true), ["name@host.org"]);
        // The text around a block is read as it would be without it, in two passages.
        let around = body("Start \\makeatletter\\def\\@x{}\\makeatother end of it.");
        assert_eq!(slices(&around, "end of it.", true), ["end of it."]);
        assert!(matches(&around, "Start end of it.", true)
            .unwrap()
            .is_empty());
        // After \makeatother the same definition names \input again, as LaTeX reads it.
        let after = preamble("\\makeatletter\\makeatother\n\\def\\input@path{{figures/}}");
        assert!(analyze(&after, true).is_err());
        // A mark inside a block is not placed prose, and the lexical scan still finds it.
        let inside = body(&format!("\\makeatletter {marked} \\makeatother\n\nvisible"));
        assert!(analyze(&inside, true).is_err());
        assert_eq!(scanned_tokens(&inside), ["a".repeat(64)]);
    }

    #[test]
    fn a_makeatletter_that_is_not_closed_where_it_opens_is_refused() {
        for source in [
            body("Text.\n\n\\makeatletter\n\\def\\@x{}\n\nvisible"),
            preamble("\\makeatletter\n\\def\\@x{}"),
            body("{\\makeatletter\\def\\@x{}}\n\nvisible"),
            body("\\makeatletter{\\makeatother}\n\nvisible"),
            body("\\makeatletter{\\makeatother}\\makeatother\n\nvisible"),
            body("\\makeatother\n\nvisible"),
            preamble("\\newcommand{\\papertokmacro}{\\makeatletter\\makeatother}"),
            preamble("\\AtBeginDocument{\\makeatletter}"),
            body("$\\makeatletter\\makeatother$\n\nvisible"),
            body("\\iftrue\\makeatletter\\else\\makeatother\\fi\n\nvisible"),
            body("\\iftrue\\makeatletter\\fi\\makeatother\n\nvisible"),
            body("\\unknown{\\makeatletter\\makeatother}\n\nvisible"),
            body("\\begin{quote}\\makeatletter text\\end{quote}\n\nvisible"),
        ] {
            assert!(analyze(&source, true).is_err(), "{source}");
        }
        assert!(analyze("\\makeatletter\n\\def\\@x{}\n\nvisible", false).is_err());
        // Closed in the same file, in a group the analysis reads in place, or inside a
        // conditional branch without nested conditionals.
        for source in [
            "\\makeatletter\n\\def\\@x{}\n\\makeatother\n\nvisible".to_owned(),
            "{\\makeatletter\\def\\@x{}\\makeatother}\n\nvisible".to_owned(),
            body("\\iftrue\\makeatletter\\def\\@x{}\\makeatother\\fi\n\nvisible"),
        ] {
            assert_eq!(
                slices(&source, "visible", source.contains("\\begin{document}")),
                ["visible"]
            );
        }
    }

    #[test]
    fn a_balanced_makeatletter_block_inside_a_conditional_is_accepted_and_checked() {
        // The NeurIPS/ICLR \usebigfont preamble pattern (arXiv:2301.13196).
        let bigfont = preamble(concat!(
            "\\ifdefined\\usebigfont\n",
            "\\renewcommand{\\mddefault}{bx}\n",
            "\\renewcommand\\seriesdefault{b}\n",
            "\\renewcommand\\bfdefault{bx} %\n",
            "\\usepackage{times}\n",
            "\\usepackage[fontsize=13pt]{scrextend}\n",
            "\\makeatletter\n",
            "\\@ifpackageloaded{geometry}{\\AtBeginDocument{\\newgeometry{left=1in}}}{\\usepackage[left=1in]{geometry}}\n",
            "\\makeatother\n",
            "\\else\n",
            "\\fi",
        ));
        assert!(analyze(&bigfont, true).is_ok());

        // Also works in an \else branch and after \ifx with two non-makeatletter operands.
        let else_branch = preamble(
            "\\ifx\\foo\\bar\\begingroup\\endgroup\\else\\makeatletter\\@ifundefined{x}{}{}\\makeatother\\fi",
        );
        assert!(analyze(&else_branch, true).is_ok());

        // Adversarial shapes inside a conditional stay refused.
        for bad in [
            // \makeatletter consumed as a conditional test operand or expanded inside a test.
            "\\ifdefined\\makeatletter\\def\\catcode@x{}\\makeatother\\fi",
            "\\ifpdfprimitive\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\ifprimitive\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\ifx\\foo\\makeatletter\\def\\catcode@x{}\\makeatother\\fi",
            "\\ifx\\makeatletter\\foo\\def\\catcode@x{}\\makeatother\\fi",
            "\\ifx a \\begingroup\\makeatletter\\def\\@x{}\\makeatother\\endgroup\\fi",
            "\\ifx a%\n\\makeatletter\\def\\catcode@x{}\\makeatother\\fi",
            "\\ifx\\par%\n\n\\begingroup\\makeatletter\\def\\@x{}\\makeatother\\endgroup\\fi",
            "\\ifx\\\n \\makeatletter\\def\\catcode@x{}\\makeatother\\fi",
            "\\ifdefined\x0c\\def\\foo\\makeatletter{}\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\ifdefined\u{00A0}\\def\\foo\\makeatletter{}\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\ifx é\\def\\foo\\makeatletter{}\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\if\\makeatletter\\relax\\makeatother\\fi",
            "\\if\\relax\\e\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\if\\noexpand\\else\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\iftrue\\begingroup\\string\\else\\makeatletter\\def\\@x{}\\makeatother\\endgroup\\fi",
            "\\iftrue\\def\\foo\\else\\makeatletter{}\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\iftrue$\\def\\foo$\\makeatletter{}\\gdef\\textbf@x#1{$#1$}\\makeatother$\\fi",
            "\\iftrue$\\string$\\makeatletter\\def\\@x{}\\makeatother$\\fi",
            "\\iftrue{$a}\\makeatletter\\def\\@x{}\\makeatother$\\fi",
            "\\ifcat\\makeatletter\\relax\\makeatother\\fi",
            "\\ifnum 12=\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\ifabsnum 12=\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            // Conditional token or literal command inside or before the block.
            "\\iftrue\\makeatletter\\iffalse\\makeatother\\fi\\makeatother\\fi",
            "\\iftrue\\makeatletter\\def\\@x{\\fi}\\makeatother\\fi",
            "\\iftrue\\makeatletter\\if@twocolumn\\fi\\makeatother\\fi",
            "\\iftrue\\makeatletter\\fi@x\\makeatother\\fi",
            "\\iftrue\\makeatletter\\newif\\ifpapertok\\makeatother\\fi",
            "\\iffalse\\makeatletter\\verb|\\fi\\iftrue|\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            "\\iffalse\\verb|\\fi\\iftrue\\def\\foo#1{}|\\foo\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\fi",
            // Inside braces, math (including text boxes and \bgroup inside math), definition parameter text, or after group/expandafter.
            "\\iftrue{\\makeatletter\\makeatother}\\fi",
            "\\iftrue\\unknown{\\makeatletter\\makeatother}\\fi",
            "\\iftrue$\\makeatletter\\makeatother$\\fi",
            "\\iftrue\\(\\makeatletter\\makeatother\\)\\fi",
            "\\iftrue\\(\\hbox{\\(a\\) \\makeatletter\\def\\@x{}\\makeatother}\\)\\fi",
            "\\iftrue$\\hbox{$\\makeatletter\\def\\@x{}\\makeatother$}$\\fi",
            "\\iftrue\\(\\hbox\\bgroup \\(a\\) \\makeatletter\\def\\@x{}\\makeatother \\egroup\\)\\fi",
            "\\iftrue$\\hbox\\bgroup $ \\makeatletter\\def\\@x{}\\makeatother $\\egroup$\\fi",
            "\\ifcsname a\\iftrue b\\else c\\fi\\makeatletter\\makeatother\\endcsname\\fi",
            "\\ifcsname a\\iffalse\\endcsname\\fi\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\endcsname\\fi",
            "\\ifcsname a\\string\\endcsname\\makeatletter\\def\\textbf@x#1{$#1$}\\makeatother\\endcsname\\fi",
            "\\ifcsname relax\\iftrue\\endcsname\\fi\\begingroup\\string\\endcsname\\makeatletter\\def\\@x{}\\makeatother\\endgroup\\fi",
            "\\iftrue\\def\\foo\\makeatletter{}\\makeatother\\fi",
            "\\iftrue\\def\\foo\\makeatletter{\\iftrue\\fi}\\makeatother\\fi",
            "\\iftrue\\begingroup\\makeatletter\\makeatother\\endgroup\\fi",
            "\\iftrue\\iftrue\\begingroup\\else\\fi\\makeatletter\\makeatother\\fi",
            "\\iftrue\\expandafter\\makeatletter\\makeatother\\fi",
            // Taken instead of run, or unsafe commands inside the block.
            "\\iftrue\\noexpand\\makeatletter\\makeatother\\fi",
            "\\iftrue\\string\\makeatletter\\makeatother\\fi",
            "\\iftrue\\makeatletter\\@gobble\\makeatother\\fi",
            "\\iftrue\\makeatletter\\catcode`\\%=12 \\makeatother\\fi",
            "\\iftrue\\makeatletter\\@makeother\\%\\makeatother\\fi",
            "\\iftrue\\makeatletter\\@input{macros}\\makeatother\\fi",
            "\\iftrue\\makeatletter\\input{macros}\\makeatother\\fi",
            "\\iftrue\\makeatletter\\def\\textbf#1{#1}\\makeatother\\fi",
            "\\iftrue\\makeatletter\\begingroup\\makeatother\\endgroup\\fi",
            "\\iftrue\\makeatother\\fi",
            "\\iftrue\\makeatletter\\def\\@x{}\\fi",
        ] {
            for source in [preamble(bad), body(&format!("{bad}\n\nvisible"))] {
                assert!(analyze(&source, true).is_err(), "{source}");
            }
        }
    }

    #[test]
    fn a_block_with_a_formula_a_group_or_an_environment_opening_inside_it_is_refused() {
        // \makeatother would hold only inside what opened, and the text after it would be
        // read as prose where LaTeX reads a formula.
        for inside in [
            "\\makeatletter$\\makeatother velocity\\) is high.",
            "\\makeatletter\\[\\makeatother velocity\\] is high.",
            "\\makeatletter\\(\\makeatother velocity\\) is high.",
            "\\makeatletter$\\makeatother velocity \\makeatletter$\\makeatother is high.",
            "\\makeatletter\\begingroup\\makeatother\\endgroup velocity is high.",
            "\\makeatletter\\bgroup\\makeatother\\egroup velocity is high.",
            "\\makeatletter\\begin{center}\\makeatother velocity\\end{center} is high.",
            "\\begingroup\\makeatletter\\endgroup\\makeatother velocity is high.",
            // Inside braces too: a command may run its argument where it stands.
            "\\makeatletter\\@firstofone{\\(}\\makeatother velocity\\) is high.",
            "\\makeatletter\\@firstofone{$}\\makeatother velocity \\makeatletter\\@firstofone{$}\\makeatother is high.",
            "\\makeatletter\\@firstofone{\\begingroup}\\makeatother\\endgroup velocity is high.",
        ] {
            let source = body(&format!("Intro words.\n\n{inside}\n\nTail words."));
            assert!(analyze(&source, true).is_err(), "{source}");
        }
        let crossing = "\\documentclass{article}\n\\makeatletter\n\\begin{document}\n\\makeatother\nvisible\n\\end{document}";
        assert!(analyze(crossing, true).is_err());
        // A \makeatletter a definition would run later, outside the block: after it LaTeX
        // reads \section@x as one command and the analysis as \section.
        let reopened = "\\documentclass{article}\n\\makeatletter\n\\def\\reopen{\\makeatletter}\n\\def\\section@x#1{\\detokenize{#1}}\n\\makeatother\n\\begin{document}\nIntro words.\n\n\\reopen\n\n\\section@x{Some words here}\n\nTail words.\n\\end{document}".to_string();
        assert!(analyze(&reopened, true).is_err());
        let nested = body("\\makeatletter\\makeatletter\\makeatother\n\nvisible");
        assert!(analyze(&nested, true).is_err());
        // Inside a definition, at any brace level, they open nothing where the block is.
        let conditional = body("\\makeatletter\\@ifundefined{x}{\\def\\papertok@name{$x$\\begingroup}}{}\\makeatother\n\nvisible");
        assert_eq!(slices(&conditional, "visible", true), ["visible"]);
        let defined = body(
            "\\makeatletter\\def\\papertok@name{$x$\\begingroup\\endgroup}\\makeatother\n\nvisible",
        );
        assert_eq!(slices(&defined, "visible", true), ["visible"]);
    }

    #[test]
    fn a_block_whose_commands_are_taken_instead_of_run_is_refused() {
        for block in [
            "\\makeatletter\\let\\papertok@name\\makeatother",
            "\\makeatletter\\@gobble\\makeatother",
            "\\makeatletter\\@gobble\n\\makeatother",
            "\\makeatletter\\def\\papertok@name{}\\string\\makeatother",
            "\\let\\papertokalias\\makeatletter\n\\def\\papertok@name{}\n\\makeatother",
            "\\string\\makeatletter\n\\def\\papertok@name{}\n\\makeatother",
            "\\noexpand \\makeatletter\\def\\papertok@name{}\\makeatother",
            "\\def\\makeatother{}",
            "\\renewcommand{\\makeatletter}{}",
        ] {
            for source in [preamble(block), body(&format!("{block}\n\nvisible"))] {
                assert!(analyze(&source, true).is_err(), "{source}");
            }
        }
        // A taker followed by something else takes that, not the block's command.
        let run =
            preamble("\\string\\papertokalias\\makeatletter\\def\\papertok@name{}\\makeatother");
        assert!(analyze(&run, true).is_ok());
    }

    #[test]
    fn shapes_a_review_tried_against_blocks_and_environments_stay_refused() {
        for text in [
            // The first \makeatother is in a branch LaTeX skips.
            "\\makeatletter\\iffalse\\makeatother\\fi\\makeatother",
            // Character-code escapes, wherever they are.
            "\\makeatletter ^^41\\makeatother",
            "\\begin{figure}^^41\\end{figure}",
            "\\begin{figure}\\def\\papertokmacro{^^41}\\end{figure}",
            // A skipped environment that never ends.
            "\\begin{figure}\\makeatletter",
            // A change handed to a command that runs it later.
            "\\afterpage{\\catcode`\\|=3 }",
            "\\apptocmd{\\papertokmacro}{\\catcode`\\|=3 }{}{}",
            "\\begin{figure}\\makeatletter\\gappto\\papertokmacro{x}\\end{figure}",
        ] {
            let source = body(&format!("{text}\n\nvisible"));
            assert!(analyze(&source, true).is_err(), "{source}");
        }
        // With @ as a letter, \makeatother@x is another command: the block ends later.
        let named = body("\\makeatletter\\def\\makeatother@x{}\\makeatother\n\nvisible");
        assert_eq!(slices(&named, "visible", true), ["visible"]);
    }

    #[test]
    fn a_definition_ends_with_the_arguments_its_command_takes() {
        // What follows them is run by LaTeX, not defined: here it moves the environment's
        // end, or opens a formula inside a block.
        for text in [
            "\\begin{figure}\\newcommand\\papertokx{X}[\\catcode`\\|=0 \\catcode`\\\\=12 ]\\end{figure}\nVisible text here |end{figure}",
            "\\begin{figure}\\newcommand\\papertokx{X}{\\catcode`\\|=0 \\catcode`\\\\=12 }\\end{figure}\nVisible text here |end{figure}",
            "\\begin{figure}\\newenvironment{papertoky}{}{}[\\catcode`\\|=0 \\catcode`\\\\=12 ]\\end{figure}\nVisible text here |end{figure}",
            "\\begin{figure}\\newenvironment{papertoky}{}{}{\\catcode`\\|=0 }\\end{figure}",
            "\\begin{figure}\\NewDocumentCommand\\papertokx{m}{X}{\\catcode`\\|=0 }\\end{figure}",
            "\\begin{figure}\\newcommand\\papertokx[1][d][\\catcode`\\|=0 ]{X}\\end{figure}",
            "\\makeatletter\\newcommand\\papertokx{X}[\\(]\\makeatother velocity\\) is high.",
            "\\makeatletter\\newcommand\\papertokx{X}{$}\\makeatother velocity$ is high.",
        ] {
            let source = body(&format!("Intro words.\n\n{text}\n\nTail words."));
            assert!(analyze(&source, true).is_err(), "{source}");
        }
        // Every argument a definer does take is still part of its definition.
        for text in [
            "\\begin{figure}\\newcommand*{\\papertokx}[2][d]{\\catcode`\\|=0 }\\end{figure}",
            "\\begin{figure}\\newenvironment{papertoky}[1][d]{\\catcode`\\|=0 }{\\catcode`\\|=12 }\\end{figure}",
            "\\begin{figure}\\NewDocumentCommand{\\papertokx}{m}{\\catcode`\\|=0 }\\end{figure}",
            "\\begin{figure}\\providecommand \\papertokx [0]{\\catcode `\\|12\\relax}\\end{figure}",
            "\\begin{figure}\\def\\papertokx#1#2{\\catcode`\\|=0 }\\end{figure}",
        ] {
            let source = body(&format!("{text}\n\nvisible"));
            assert_eq!(slices(&source, "visible", true), ["visible"], "{source}");
        }
        // In prose too, a group after a definition is text LaTeX typesets.
        let prose = body("\\newcommand{\\papertokx}{X}{typeset words}");
        assert_eq!(slices(&prose, "typeset words", true), ["typeset words"]);
    }

    #[test]
    fn inside_a_block_the_commands_that_change_reading_stay_refused() {
        for inside in [
            "\\catcode`\\%=12 ",
            "\\@makeother\\%",
            "\\def\\papertok@clean{\\@sanitize}",
            "\\@input{macros}",
            "\\@namedef{textbf}{x}",
            "\\@nameuse{catcode}",
            "\\csname relax\\endcsname",
            "\\input{macros}",
            "\\endinput",
            "\\def\\textbf#1{#1}",
            "\\renewcommand{\\emph}[1]{#1}",
            "\\let\\papertok@old\\verb",
            "\\let\\textbf\\@gobble",
            "\\futurelet\\papertok@next\\relax\\relax",
            "\\ExplSyntaxOn",
            "\\@vobeytabs",
            "\\verbatim",
            "\\Verbatim",
            "\\do@noligs\\`",
            "\\@verb",
            "\\@sverb",
            "\\obeycr",
            "{\\gdef\\textbf#1{X}}",
            "\\@ifundefined{x}{\\renewcommand{\\emph}[1]{X}}{}",
        ] {
            for source in [
                preamble(&format!("\\makeatletter\n{inside}\n\\makeatother")),
                body(&format!(
                    "\\makeatletter\n{inside}\n\\makeatother\n\nvisible"
                )),
            ] {
                assert!(analyze(&source, true).is_err(), "{source}");
            }
        }
        for inside in [
            "\\let\\papertok@old\\relax",
            "\\let\\newthing\\newthing@old",
            "\\patchcmd\\Some@reader{\\@inputcheck#1 }{\\@inputcheck\"#1\"\\relax}{}{}",
        ] {
            let source = body(&format!(
                "\\makeatletter\n{inside}\n\\makeatother\n\nvisible"
            ));
            assert_eq!(slices(&source, "visible", true), ["visible"], "{source}");
        }
    }

    #[test]
    fn let_is_accepted_between_two_command_names_the_analysis_does_not_read() {
        for alias in [
            "\\let\\papertokalias\\relax",
            "\\let\\papertokalias=\\relax",
            "\\let\\papertokalias= \\relax",
            "\\let \\papertokalias \\relax",
            "\\let \\papertokalias = \\relax",
        ] {
            assert!(analyze(&preamble(alias), true).is_ok(), "{alias}");
            // An alias is a command like any other: its paragraph is not taken for prose.
            let source = body(&format!("{alias} same paragraph\n\nnext paragraph"));
            assert!(matches(&source, "same paragraph", true).unwrap().is_empty());
            assert_eq!(slices(&source, "next paragraph", true), ["next paragraph"]);
        }
        // Inside a definition.
        let defined = preamble("\\newcommand{\\papertokmacro}{\\let\\papertokalias\\relax}");
        assert!(analyze(&defined, true).is_ok());
        for alias in [
            "\\let\\textbf\\unknown",
            "\\let\\papertokalias\\verb",
            "\\let\\papertokalias\\lstinline",
            "\\let\\papertokalias\\begin",
            "\\let\\papertokalias\\end",
            "\\let\\papertokalias\\input",
            "\\let\\papertokalias\\PaperTokPassage",
            "\\let\\papertokalias\\iffalse",
            "\\let\\papertokalias\\fi",
            "\\let\\papertokalias\\endinput",
            "\\let\\oldsection\\section",
            "\\let\\papertokalias\\def",
            "\\let\\papertokalias\\newif",
            "\\let\\papertokalias\\usepackage",
            "\\let\\papertokalias\\global",
            "\\let\\papertokalias\\endgroup",
            "\\let\\papertokalias\\string",
            "\\let\\papertokalias\\makeatletter",
            "\\let\\papertokalias\\makeatother",
            "\\let\\emph\\textit",
            "\\let\n\n\\papertokalias\\relax",
            "\\let\\quote\\relax",
            "\\let\\item\\relax",
            "\\let\\par\\relax",
            "\\let\\papertokalias=a",
            "\\let\\papertokalias={}",
            "\\let\\papertokalias=~",
            "\\let~=\\relax",
            "\\let\\%=x",
            "\\let~\\relax",
            "\\let\\\\\\cr",
            "\\let\\@papertok\\relax",
            "\\let\\@\\relax",
            "\\let\\papertokalias\\catcode",
            "\\let\\papertokalias\n\n\\relax",
            "\\let\\papertokalias% comment\n\\relax",
            "\\newcommand{\\papertokmacro}[1]{\\let\\papertokalias#1}",
        ] {
            for source in [preamble(alias), body(&format!("{alias}\n\nvisible"))] {
                let refusal = analyze(&source, true).unwrap_err();
                // A font command as an operand is refused for the \let, not for its
                // missing argument.
                assert!(
                    !alias.contains("emph") || refusal.contains("\\let"),
                    "{refusal}"
                );
            }
        }
    }

    /// The shape of a paper whose only listed commands are in closed preamble blocks.
    #[test]
    fn a_preamble_with_closed_blocks_and_an_alias_is_analysed() {
        let marked = marker('a', "marked words");
        let source = format!(
            "{}\\begin{{document}}\nVisible text with {marked}.\n\\end{{document}}",
            concat!(
                "\\documentclass{revtex4-1}\n",
                "\\usepackage{etoolbox}\n",
                "\\makeatletter\n",
                "\\patchcmd\\Some@reader{\\@inputcheck#1 }{\\@inputcheck\"#1\"\\relax}{}{}\n",
                "\\makeatother\n",
                "\\usepackage{float}\n",
                "\\makeatletter\n",
                "\\let\\newthing\\newthing@old\n",
                "\\makeatother\n",
                "\\input{papertok-reader-annotations.tex}\n",
            )
        );
        let doc = analyze(&source, true).unwrap();
        assert_eq!(doc.preamble_inputs, ["papertok-reader-annotations.tex"]);
        assert_eq!(doc.wrappers.len(), 1);
        assert_eq!(
            slices(&source, "Visible text with", true),
            ["Visible text with"]
        );
    }

    /// The shape of a paper with an inline bibliography written by BibTeX: its head changes
    /// category codes, never closes \makeatletter, and more text follows the environment.
    fn inline_bibliography(extra: &str) -> String {
        format!(
            "Text before the references.\n\n{}{extra}{}\n\n\\appendix\n\\section{{Proof}}\nText after the references.",
            concat!(
                "\\begin{thebibliography}{9}%\n",
                "\\makeatletter\n",
                "\\providecommand \\@ifnumber [1]{%\n",
                "  \\ifnum #1\\expandafter \\@firstoftwo\n",
                "  \\else \\expandafter \\@secondoftwo\n",
                "  \\fi\n",
                "}%\n",
                "\\providecommand \\@cleanlink [0]{\\catcode `\\\\12\\catcode `\\$12\\catcode `\\%12\\relax}%\n",
                "\\providecommand \\link [0]{\\begingroup\\@cleanlink \\@link }%\n",
                "\\providecommand \\@link [1]{\\endgroup\\texttt {#1}}%\n",
                "\\providecommand \\Shut [1]{\\csname item#1\\endcsname}%\n",
                "\\let\\inner@list\\@empty\n",
            ),
            concat!(
                "\\bibitem [{Author(2020)}]{key}%\n",
                "  A.~Author, \\emph {Title in the references} (2020)\\Shut {Stop}%\n",
                "\\end{thebibliography}",
            )
        )
    }

    #[test]
    fn an_inline_bibliography_keeps_its_commands_and_the_text_after_it_is_read() {
        let source = body(&inline_bibliography(""));
        analyze(&source, true).unwrap();
        for prose in ["Text before the references.", "Text after the references."] {
            assert_eq!(slices(&source, prose, true), [prose]);
        }
        assert!(matches(&source, "Title in the references", true)
            .unwrap()
            .is_empty());
        // A mark after the environment is found where it is.
        let marked = marker('a', "after the references");
        let later = source.replace("after the references", &marked);
        let doc = analyze(&later, true).unwrap();
        assert_eq!(&later[doc.wrappers[0].start..doc.wrappers[0].end], marked);
        // The same head beside a command that outlasts the environment's group.
        for escape in [
            "\\global\\let\\papertokalias\\relax\n",
            "\\g@addto@macro\\papertokmacro{x}\n",
            "\\aftergroup\\makeatletter\n",
            "\\AtBeginEnvironment{quote}{x}\n",
        ] {
            assert!(
                analyze(&body(&inline_bibliography(escape)), true).is_err(),
                "{escape}"
            );
        }
        // Text inside it is in the source, where it cannot be marked.
        let doc = analyze(&source, true).unwrap();
        assert!(unmarkable(&source, &doc, "Title in the  references"));
        assert!(!unmarkable(&source, &doc, "Text after the references."));
        assert!(!unmarkable(&source, &doc, "Words that are nowhere"));
        // A mark inside it is refused, as in any skipped environment.
        let inside = source.replace("Title in the references", &marker('a', "Title"));
        assert!(analyze(&inside, true).is_err());
    }

    #[test]
    fn manual_range_never_crosses_paragraph_math_comment_or_wrapper_boundaries() {
        for middle in [
            "\n\n",
            "$x$",
            "% comment\n",
            "\\unknown{something}",
            "\\par ",
            &marker('a', "middle"),
        ] {
            let source = body(&format!("before {middle} after"));
            let start = source.find("before").unwrap();
            let end = source.find("after").unwrap() + 5;
            assert!(
                safe_range(&source, true, start, end).is_err(),
                "accepted {middle}"
            );
        }
    }

    #[test]
    fn requires_a_real_balanced_root_document() {
        assert!(analyze("plain text", true).is_err());
        assert!(analyze("% \\begin{document}\nplain", true).is_err());
        assert!(analyze("\\begin{document}unfinished", true).is_err());
        assert!(analyze(&body("\\begin{quote}unfinished"), true).is_err());
        assert!(analyze(&body("$unfinished"), true).is_err());
        assert!(analyze(&body("\\iffalse unfinished"), true).is_err());
        assert_eq!(slices("plain text", "plain text", false), ["plain text"]);
        assert!(matches(&(body("inside") + " outside"), "outside", true)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn respects_endinput_and_fails_closed_on_changed_prose_grammar() {
        assert_eq!(
            slices("visible\n\\endinput\n\nhidden", "visible", false),
            ["visible"]
        );
        assert!(matches("visible\n\\endinput\n\nhidden", "hidden", false)
            .unwrap()
            .is_empty());
        assert!(analyze(
            &format!("\\includeonly{{one}}\n{}", body("\\include{two}")),
            true
        )
        .is_err());
        assert!(analyze(
            &body("\\renewenvironment{quote}{$}{$}\n\\begin{quote}hidden\\end{quote}"),
            true
        )
        .is_err());
        assert!(matches("one\r\rtwo", "one two", false).unwrap().is_empty());
        assert_eq!(slices("one\r\ntwo", "one two", false), ["one\r\ntwo"]);
    }

    #[test]
    fn preamble_inputs_are_actual_unconditional_commands_not_comments_or_definitions() {
        let source = concat!(
            "\\documentclass{article}\n\\usepackage{soul}\n",
            "% \\input{commented-support}\n",
            "\\newcommand{\\example}{\\input{definition-support}}\n",
            "\\iffalse\\input{conditional-support}\\else\\input{other-branch}\\fi\n",
            "\\input{papertok-annotations}\n\\include{preamble-file}\n",
            "\\begin{document}\n\\input{body-file}\nVisible text.\n\\end{document}\n",
            "\\input{after-end}",
        );
        let doc = analyze(source, true).unwrap();
        assert_eq!(
            doc.preamble_inputs,
            ["papertok-annotations", "preamble-file"]
        );
        assert_eq!(doc.inputs, ["body-file"]);
        assert!(analyze("\\input{included}", false)
            .unwrap()
            .preamble_inputs
            .is_empty());
        assert!(matches(source, "article", true).unwrap().is_empty());
    }

    #[test]
    fn a_preamble_input_is_found_after_a_command_the_analysis_does_not_know() {
        for before in [
            "\\graphicspath{{figures/}}\n",
            "\\hyphenation{pa-per}\n",
            "\\setlength{\\parindent}{0pt}\n",
            "\\unknown ",
        ] {
            let source = format!(
                "\\documentclass{{article}}\n{before}\\input{{support-file}}\n\\begin{{document}}\nVisible.\n\\end{{document}}"
            );
            assert_eq!(
                analyze(&source, true).unwrap().preamble_inputs,
                ["support-file"],
                "{before}"
            );
        }
        // A computed path there is neither the support file nor a new refusal.
        let computed = "\\documentclass{article}\n\\unknown{x}\n\\input{\\computed}\n\\begin{document}\nVisible.\n\\end{document}";
        assert!(analyze(computed, true).unwrap().preamble_inputs.is_empty());
    }
}
