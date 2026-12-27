//! Translation uses byte ranges in the original source. Even line endings between units
//! belong to the paper and must survive assembly.

use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Unit {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) followed_by: Option<&'static str>,
}

#[derive(Debug)]
pub(crate) struct Passage {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) new_text: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Block {
    Equation,
    Figure,
    Drawing,
    Table,
    Code,
    Literal,
    Settings(usize),
    Input,
    Import,
    Other,
}

impl Block {
    fn context(self) -> &'static str {
        match self {
            Self::Equation => "equation",
            Self::Drawing | Self::Figure => "figure",
            Self::Table => "table",
            Self::Code | Self::Literal => "code",
            Self::Settings(_) | Self::Input | Self::Import | Self::Other => "other",
        }
    }
}

fn frozen_environment(name: &str) -> Option<Block> {
    Some(match name.trim_end_matches('*') {
        "equation" | "align" | "alignat" | "flalign" | "gather" | "multline" | "eqnarray"
        | "displaymath" | "math" | "subequations" | "IEEEeqnarray" | "subeqnarray" | "empheq"
        | "dmath" | "dgroup" | "xalignat" | "xxalignat" | "mathpar" => Block::Equation,
        "figure" | "wrapfigure" | "subfigure" | "sidewaysfigure" => Block::Figure,
        "table" | "wraptable" | "subtable" | "sidewaystable" | "longtable" | "tabular"
        | "tabularx" | "array" | "tabulary" | "tabu" | "longtabu" | "supertabular"
        | "xltabular" | "tblr" | "longtblr" | "talltblr" | "NiceTabular" | "NiceTabularX"
        | "NiceArray" | "NiceMatrix" | "deluxetable" | "splitdeluxetable" | "tabbing" => {
            Block::Table
        }
        "tikzpicture" | "pgfpicture" | "axis" | "picture" | "pspicture" | "circuitikz"
        | "forest" | "tikzcd" => Block::Drawing,
        "algorithm" | "algorithmic" | "algorithm2e" => Block::Code,
        "lstlisting" | "verbatim" | "Verbatim" | "minted" | "alltt" | "tcblisting" | "listing"
        | "pycode" | "pyconsole" | "sagecode" => Block::Literal,
        "filecontents" | "comment" | "thebibliography" => Block::Other,
        _ => return None,
    })
}

fn command(s: &str, at: usize) -> (&str, usize) {
    let start = at + 1;
    let mut end = start;
    while s
        .as_bytes()
        .get(end)
        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'@')
    {
        end += 1;
    }
    if end == start {
        end += s[start..].chars().next().map_or(0, char::len_utf8);
    }
    (&s[start..end], end)
}

fn line_end(s: &str, at: usize) -> usize {
    s[at..].find(['\r', '\n']).map_or(s.len(), |i| at + i)
}

fn blank_line(s: &str, after_newline: usize) -> bool {
    s[after_newline..]
        .trim_start_matches([' ', '\t', '\r'])
        .starts_with('\n')
}

fn spaces(s: &str, mut at: usize) -> usize {
    loop {
        at = s.len() - s[at..].trim_start().len();
        if s.as_bytes().get(at) != Some(&b'%') {
            return at;
        }
        at = line_end(s, at);
    }
}

// Balanced braces shield closing brackets in optional arguments. A comment can
// contain either delimiter, so looking for the next closing byte is insufficient.
fn group_end(s: &str, open: usize) -> Option<usize> {
    balanced_end(s, open, false)
}

fn balanced_end(s: &str, open: usize, definition: bool) -> Option<usize> {
    group_tail(s, open + 1, s.as_bytes()[open] == b'[', definition)
}

fn group_tail(s: &str, mut at: usize, optional: bool, definition: bool) -> Option<usize> {
    let mut braces = usize::from(!optional);
    while at < s.len() {
        match s.as_bytes()[at] {
            b'\\' => {
                let (name, end) = command(s, at);
                at = match name {
                    "verb" => verb_end(s, end).unwrap_or(end),
                    "url" | "href" | "nolinkurl" => url_end(s, end).unwrap_or(end),
                    "iffalse" if !definition => conditional_end(s, end)?,
                    _ => end,
                };
                continue;
            }
            b'%' => {
                at = line_end(s, at);
                continue;
            }
            b'{' => braces += 1,
            b'}' => braces = braces.checked_sub(1)?,
            b']' if optional && braces == 0 => return Some(at + 1),
            b'\n' if optional && blank_line(s, at + 1) => return None,
            _ => {}
        }
        at += 1;
        if braces == 0 && !optional {
            return Some(at);
        }
    }
    None
}

fn argument(s: &str, at: usize) -> Option<(usize, usize)> {
    let open = spaces(s, at);
    if s.as_bytes().get(open) != Some(&b'{') {
        return None;
    }
    Some((open, group_end(s, open)?))
}

// In a literal URL a percent escape is data, even when another command follows
// on the same line. Leave complex arguments to the regular group scanner.
fn url_end(s: &str, at: usize) -> Option<usize> {
    let open = spaces(s, at);
    let raw = s[open..].strip_prefix('{')?;
    let close = raw.find(['}', '{', '\\', '\r', '\n'])?;
    (raw.as_bytes()[close] == b'}').then_some(open + close + 2)
}

fn paragraph_breaks(gap: &str) -> usize {
    gap.split_inclusive('\n')
        .skip(1)
        .filter(|line| line.ends_with('\n') && line.trim().is_empty())
        .count()
}

fn options(s: &str, mut at: usize) -> usize {
    if s.as_bytes().get(at) == Some(&b'*') {
        at += 1;
    }
    loop {
        let open = spaces(s, at);
        if s.as_bytes().get(open) != Some(&b'[') || paragraph_breaks(&s[at..open]) > 0 {
            return at;
        }
        let Some(end) = group_end(s, open) else {
            return at;
        };
        at = end;
    }
}

// An unfamiliar macro can mix optional and mandatory arguments. Don't
// mistake a group in the next paragraph for another argument.
fn command_groups(
    s: &str,
    name: &str,
    mut at: usize,
    mut visit: impl FnMut(std::ops::Range<usize>),
) -> Option<usize> {
    let mut grouped = false;
    at += usize::from(s[at..].starts_with('*'));
    loop {
        let open = spaces(s, at);
        if !matches!(s.as_bytes().get(open), Some(b'{' | b'['))
            // After a group, reserve adjacent options for macros with mixed arguments.
            || (grouped && s.as_bytes()[open] == b'[' && (open != at || prose_command(name)))
            || paragraph_breaks(&s[at..open]) > 0
        {
            return Some(at);
        }
        // A half-open interval after a command is ordinary text.
        let Some(end) = group_end(s, open) else {
            return (s.as_bytes()[open] == b'[').then_some(at);
        };
        at = end;
        grouped = true;
        visit(open..at);
    }
}

fn verb_end(s: &str, at: usize) -> Option<usize> {
    let open = at + usize::from(s.as_bytes().get(at) == Some(&b'*'));
    if open == s.len() || s[open..].starts_with(['\r', '\n']) {
        return Some(at);
    }
    let delimiter = s[open..].chars().next()?;
    let from = open + delimiter.len_utf8();
    Some(from + s[from..line_end(s, from)].find(delimiter)? + delimiter.len_utf8())
}

fn environment(s: &str, at: usize) -> Option<(&str, usize)> {
    let (open, end) = argument(s, at)?;
    let name = s[open + 1..end - 1].trim();
    if name.is_empty() || name.contains(['\\', '{', '}', '%', '\n', '\r']) {
        return None;
    }
    Some((name, end))
}

fn environment_end<'a>(s: &'a str, mut at: usize, name: &'a str) -> Option<usize> {
    let mut stack = vec![name];
    while let Some(&current) = stack.last() {
        if frozen_environment(current) == Some(Block::Literal)
            || matches!(current.trim_end_matches('*'), "comment" | "filecontents")
        {
            // A percent sign in literal code does not start a TeX comment.
            let close = format!("\\end{{{current}}}");
            let body = &s[at..];
            let (offset, _) = body.match_indices(&close).find(|(offset, _)| {
                // In a multiline listing an end marker quoted inside a line
                // is literal code. The closing command starts its own line.
                body[..*offset]
                    .rsplit_once(['\r', '\n'])
                    .is_none_or(|(_, prefix)| prefix.trim().is_empty())
            })?;
            at += offset + close.len();
            stack.pop();
            continue;
        }
        at += s[at..].find(['\\', '%'])?;
        if s.as_bytes()[at] == b'%' {
            at = line_end(s, at);
            continue;
        }
        let (cmd, end) = command(s, at);
        at = end;
        match cmd {
            "begin" | "end" => {
                let (nested, end) = environment(s, at)?;
                at = end;
                if cmd == "begin" {
                    stack.push(nested);
                } else if stack.pop() != Some(nested) {
                    return None;
                }
            }
            "verb" | "lstinline" | "iffalse" => at = command_end(s, cmd, at)?,
            "url" | "href" | "nolinkurl" => at = url_end(s, at).unwrap_or(at),
            _ => {}
        }
    }
    Some(at)
}

fn math_end(s: &str, mut at: usize, close: &str) -> Option<usize> {
    let mut depth = 0usize;
    while at < s.len() {
        let byte = s.as_bytes()[at];
        if depth == 0 && matches!(byte, b'$' | b'\\') && s[at..].starts_with(close) {
            return Some(at + close.len());
        }
        match byte {
            b'\\' => at = command(s, at).1,
            b'%' => at = line_end(s, at),
            b'{' => {
                depth += 1;
                at += 1;
            }
            b'}' => {
                depth = depth.checked_sub(1)?;
                at += 1;
            }
            b'\n' if blank_line(s, at + 1) => return None,
            _ => at += 1,
        }
    }
    None
}

fn frozen_command(name: &str) -> Option<Block> {
    Some(match name {
        "input" | "include" | "subfile" | "subfileinclude" | "InputIfFileExists" => Block::Input,
        "let" | "futurelet" => Block::Other,
        "import" | "subimport" | "inputfrom" | "subinputfrom" | "includefrom"
        | "subincludefrom" => Block::Import,
        "includegraphics" => Block::Figure,
        "verb" | "lstinline" | "makeatletter" | "ExplSyntaxOn" | "iffalse" => Block::Code,
        "tikzset" | "pgfplotsset" | "pgfkeys" | "usetikzlibrary" | "usepgfplotslibrary"
        | "ctikzset" | "tcbset" | "hypersetup" | "lstset" | "captionsetup" | "sisetup"
        | "geometry" | "theoremstyle" | "graphicspath" | "setlist" | "pagestyle"
        | "thispagestyle" => Block::Other,
        "lstdefinestyle" | "lstdefinelanguage" | "colorlet" | "setlength" | "addtolength"
        | "setcounter" | "addtocounter" | "newtheorem" | "tablenotetext" => Block::Settings(2),
        "definecolor" | "newenvironment" | "renewenvironment" => Block::Settings(3),
        "titlespacing" => Block::Settings(4),
        "titleformat" => Block::Settings(5),
        "caption"
        | "captionof"
        | "bibliography"
        | "bibliographystyle"
        | "usepackage"
        | "newcommand"
        | "renewcommand"
        | "providecommand"
        | "def"
        | "gdef"
        | "edef"
        | "xdef"
        | "label"
        | "author"
        | "affiliation"
        | "affil"
        | "address"
        | "institute"
        | "email"
        | "thanks"
        | "altaffiliation"
        | "tablecaption"
        | "tablehead"
        | "tablecomments"
        | "figcaption"
        | "date"
        | "documentclass"
        | "DeclareRobustCommand"
        | "DeclareMathOperator" => Block::Other,
        _ => return None,
    })
}

// A nested label is already protected by the invariant check. Other frozen
// blocks, definitions, token assignments, category-code switches and verbatim
// readers need a boundary before prose can safely resume.
fn freezes_candidate(name: &str) -> bool {
    (name != "label" && frozen_command(name).is_some())
        || name.ends_with("DocumentCommand")
        || name.ends_with("DocumentEnvironment")
        || matches!(
            name,
            "glet"
                | "cslet"
                | "csletcs"
                | "letcs"
                | "csdef"
                | "csgdef"
                | "csedef"
                | "csxdef"
                | "undef"
                | "csundef"
                | "csgundef"
                | "chardef"
                | "mathchardef"
                | "countdef"
                | "dimendef"
                | "skipdef"
                | "muskipdef"
                | "toksdef"
                | "catcode"
                | "makeatother"
                | "ExplSyntaxOff"
                | "provideenvironment"
                | "newrobustcmd"
                | "renewrobustcmd"
                | "providerobustcmd"
                | "newcommandx"
                | "renewcommandx"
                | "providecommandx"
                | "Verb"
                | "SaveVerb"
                | "mintinline"
        )
}

// TeX skips conditional tokens even when the discarded braces are unbalanced,
// and typesets what follows the conditional's own \else. \iff opens no
// conditional, and neither does a package test that takes braced arguments.
fn conditional_end(s: &str, mut at: usize) -> Option<usize> {
    let mut depth = 1;
    while depth > 0 {
        at += s[at..].find(['\\', '%'])?;
        if s.as_bytes()[at] == b'%' {
            at = line_end(s, at);
            continue;
        }
        let (name, end) = command(s, at);
        at = end;
        if name == "fi" {
            depth -= 1;
        } else if name == "else" && depth == 1 {
            return Some(at);
        } else if primitive_conditional(name)
            || (name.starts_with("if") && name != "iff" && !s[at..].trim_start().starts_with('{'))
        {
            depth += 1;
        }
    }
    Some(at)
}

fn primitive_conditional(name: &str) -> bool {
    matches!(
        name,
        "if" | "ifx"
            | "ifcat"
            | "ifnum"
            | "ifdim"
            | "ifodd"
            | "ifcase"
            | "iftrue"
            | "iffalse"
            | "ifmmode"
            | "ifhmode"
            | "ifvmode"
            | "ifinner"
            | "ifvoid"
            | "ifhbox"
            | "ifvbox"
            | "ifeof"
            | "ifdefined"
            | "ifcsname"
    )
}

// These switches can enclose several paragraphs. A closing switch in a
// definition body or a comment does not restore normal tokenization.
fn syntax_end(s: &str, mut at: usize, close: &str) -> Option<usize> {
    loop {
        at += s[at..].find(['\\', '%', '{'])?;
        match s.as_bytes()[at] {
            b'%' => at = line_end(s, at),
            b'{' => at = group_end(s, at)?,
            _ => {
                let start = at;
                let (name, end) = command(s, at);
                at = end;
                match name {
                    _ if name == close => return Some(at),
                    "verb" | "lstinline" | "let" | "futurelet" | "iffalse" => {
                        at = command_end(s, name, end)?
                    }
                    "begin" => {
                        let (env, after) = environment(s, end)?;
                        if env == "document" {
                            return Some(start);
                        }
                        if frozen_environment(env).is_some() {
                            at = environment_end(s, after, env)?;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

// A control sequence in a token assignment is data, even when it normally
// opens an environment, reads a file or takes an argument.
fn assignment_end(s: &str, name: &str, mut at: usize) -> Option<usize> {
    let tokens = if name == "futurelet" { 3 } else { 2 };
    for i in 0..tokens {
        at = spaces(s, at);
        if i == 1 && name == "let" && s[at..].starts_with('=') {
            at = spaces(s, at + 1);
        }
        at = match s[at..].chars().next()? {
            '\\' => command(s, at).1,
            '{' | '}' => return Some(at),
            ch => at + ch.len_utf8(),
        };
    }
    Some(at)
}

fn command_end(s: &str, name: &str, after: usize) -> Option<usize> {
    match name {
        "let" | "futurelet" => return assignment_end(s, name, after),
        "verb" => return verb_end(s, after),
        "iffalse" => return conditional_end(s, after),
        "makeatletter" => return syntax_end(s, after, "makeatother"),
        "ExplSyntaxOn" => return syntax_end(s, after, "ExplSyntaxOff"),
        _ => {}
    }
    let mut at = options(s, after);
    // Stop at the last argument. A following group can contain prose or
    // an input that still needs to be discovered.
    if let Some(Block::Settings(mut count)) = frozen_command(name) {
        if name == "titleformat" && s[after..].starts_with('*') {
            count = 2;
        }
        let first = spaces(s, at);
        if matches!(name, "setlength" | "addtolength") && s[first..].starts_with('\\') {
            at = command(s, first).1;
            count -= 1;
        }
        while count > 0 {
            let Some((_, end)) = argument(s, at) else {
                return Some(at);
            };
            at = end;
            count -= 1;
            if count > 0
                || matches!(
                    name,
                    "newtheorem" | "titleformat" | "titlespacing" | "lstdefinelanguage"
                )
            {
                at = options(s, end);
                if name == "lstdefinelanguage" && count == 1 && at != end {
                    // A base dialect option is followed by the base language.
                    at = argument(s, at)?.1;
                }
            }
        }
        return Some(at);
    }
    let definition = match name {
        "lstinline" if s[at..].starts_with('{') => return group_end(s, at),
        "lstinline" => return verb_end(s, at),
        "footnotemark" => return Some(at),
        "captionof" => {
            let Some((_, end)) = argument(s, at) else {
                return Some(after);
            };
            at = options(s, end);
            false
        }
        "def" | "gdef" | "edef" | "xdef" => {
            let start = spaces(s, at);
            if start == s.len() || paragraph_breaks(&s[at..start]) > 0 {
                return Some(after);
            }
            loop {
                at += s[at..].find(['\\', '%', '{'])?;
                match s.as_bytes()[at] {
                    b'\\' => at = command(s, at).1,
                    b'%' => at = line_end(s, at),
                    _ => break,
                }
            }
            true
        }
        "newcommand"
        | "renewcommand"
        | "providecommand"
        | "DeclareRobustCommand"
        | "DeclareMathOperator" => {
            let start = spaces(s, at);
            let end = if s.as_bytes().get(start) == Some(&b'\\') {
                command(s, start).1
            } else if let Some((_, end)) = argument(s, start) {
                end
            } else {
                return Some(after);
            };
            at = options(s, end);
            true
        }
        "input" => {
            let start = spaces(s, at);
            if s.as_bytes().get(start) != Some(&b'{') {
                let file = s[start..]
                    .split([' ', '\t', '\n', '\r', '%', '\\', '{', '}'])
                    .next()?;
                return Some(start + file.len());
            }
            false
        }
        _ => false,
    };
    if frozen_command(name).is_some() && !s[spaces(s, at)..].starts_with('{') {
        return Some(after);
    }
    if definition {
        // A definition stores its tokens. An iffalse there does not skip braces.
        let open = spaces(s, at);
        if s.as_bytes().get(open) != Some(&b'{') {
            return None;
        }
        return balanced_end(s, open, true);
    }
    let mut end = argument(s, at)?.1;
    if citation(name) {
        // Multi-cite commands repeat an optional note and a mandatory key group.
        while let Some((_, next)) = argument(s, options(s, end)) {
            end = next;
        }
    }
    Some(end)
}

/// Preserve the entire outer drawing or listing, including its options and delimiters.
pub(crate) fn graphics(text: &str) -> Vec<&str> {
    let mut result = Vec::new();
    let mut at = 0;
    while let Some(offset) = text[at..].find(['\\', '%']) {
        let start = at + offset;
        if text.as_bytes()[start] == b'%' {
            at = line_end(text, start);
            continue;
        }
        let (name, end) = command(text, start);
        at = end;
        match name {
            "url" | "href" | "nolinkurl" => {
                at = url_end(text, end).unwrap_or(end);
                continue;
            }
            "includegraphics" => at = command_end(text, name, end).unwrap_or(text.len()),
            "begin" => {
                let Some((env, after)) = environment(text, end) else {
                    continue;
                };
                if !matches!(
                    frozen_environment(env),
                    Some(Block::Drawing | Block::Literal)
                ) {
                    continue;
                }
                at = environment_end(text, after, env).unwrap_or(text.len());
            }
            "verb" => {
                at = verb_end(text, end).unwrap_or(text.len());
                continue;
            }
            _ => continue,
        }
        result.push(&text[start..at]);
    }
    result
}

fn citation(name: &str) -> bool {
    name.as_bytes()
        .windows(4)
        .any(|word| word.eq_ignore_ascii_case(b"cite"))
}

fn invariant(name: &str) -> bool {
    frozen_command(name).is_some()
        || citation(name)
        || matches!(
            name,
            "ref"
                | "eqref"
                | "autoref"
                | "cref"
                | "Cref"
                | "pageref"
                | "url"
                | "nolinkurl"
                | "href"
                | "footnotemark"
                | "PaperTokPassage"
        )
}

// These commands can take a single translatable word as an argument.
fn prose_command(name: &str) -> bool {
    matches!(
        name,
        "part"
            | "chapter"
            | "section"
            | "subsection"
            | "subsubsection"
            | "paragraph"
            | "subparagraph"
            | "item"
            | "footnote"
            | "footnotetext"
            | "emph"
            | "textbf"
            | "textit"
            | "textsl"
            | "textmd"
            | "textnormal"
            | "textrm"
            | "textsf"
            | "textup"
            | "textsc"
            | "textsuperscript"
            | "textsubscript"
            | "underline"
            | "em"
            | "it"
            | "itshape"
            | "bf"
            | "bfseries"
            | "rm"
            | "rmfamily"
            | "normalfont"
            | "noindent"
            | "indent"
            | "par"
            | "smallskip"
            | "medskip"
            | "bigskip"
            | "newline"
            | "linebreak"
            | "newpage"
            | "clearpage"
            | "maketitle"
            | "appendix"
            | "centering"
            | "quad"
            | "qquad"
            | "ldots"
            | "dots"
            | "textellipsis"
            | "textemdash"
            | "textendash"
            | "textquotedblleft"
            | "textquotedblright"
            | "textquoteleft"
            | "textquoteright"
            | "textdegree"
            | "textregistered"
            | "texttrademark"
            | "LaTeX"
            | "TeX"
    )
}

// A frozen block inside an otherwise invariant span still excludes the unit.
fn contains_frozen(s: &str) -> bool {
    let mut at = 0;
    let mut environments = Vec::new();
    while let Some(offset) = s[at..].find(['\\', '%']) {
        at += offset;
        if s.as_bytes()[at] == b'%' {
            at = line_end(s, at);
            continue;
        }
        let (name, end) = command(s, at);
        if freezes_candidate(name) || name == "[" {
            return true;
        }
        at = end;
        if matches!(name, "begin" | "end") {
            let Some((env, after)) = environment(s, end) else {
                return true;
            };
            if env == "document" || frozen_environment(env).is_some() {
                return true;
            }
            if name == "begin" {
                environments.push(env);
            } else if environments.pop() != Some(env) {
                return true;
            }
            at = after;
        }
    }
    !environments.is_empty()
}

#[derive(Default)]
struct Features<'a> {
    math: Vec<&'a str>,
    invariants: Vec<&'a str>,
    identifiers: Vec<(&'a str, &'a str)>,
    comments: Vec<&'a str>,
    ends_in_comment: bool,
    commands: Vec<&'a str>,
    environments: Vec<&'a str>,
    special: [usize; 6],
    balance: i32,
    minimum: i32,
    word: bool,
    uncertain: bool,
}

fn features(s: &str) -> Option<Features<'_>> {
    let mut result = Features::default();
    let mut at = 0;
    let mut letter = false;
    let mut identifiers = Vec::<std::ops::Range<usize>>::new();
    while at < s.len() {
        let start = at;
        let ch = s[at..].chars().next()?;
        at += ch.len_utf8();
        let alphabetic = ch.is_alphabetic();
        if !result.word && letter && alphabetic {
            result.word = !identifiers.iter().any(|range| range.contains(&start));
        }
        letter = alphabetic;
        match ch {
            '$' | '\\' if ch == '$' || s[at..].starts_with(['(', '[']) => {
                let (open, close) = match (ch, s.as_bytes().get(at)) {
                    ('$', Some(b'$')) => ("$$", "$$"),
                    ('$', _) => ("$", "$"),
                    ('\\', Some(b'[')) => ("\\[", "\\]"),
                    _ => ("\\(", "\\)"),
                };
                at = start + open.len();
                at = math_end(s, at, close)?;
                let span = &s[start..at];
                result.uncertain |= matches!(open, "$$" | "\\[") || contains_frozen(span);
                result.math.push(span);
            }
            '\\' => {
                let (name, end) = command(s, start);
                at = end;
                if matches!(name, "" | "]" | ")") {
                    return None;
                }
                if !name.as_bytes()[0].is_ascii_alphabetic() && !name.starts_with('@') {
                    continue;
                }
                result.commands.push(name);
                result.uncertain |= freezes_candidate(name);
                if matches!(name, "begin" | "end") {
                    let (env, after) = environment(s, end)?;
                    at = if name == "begin" && frozen_environment(env).is_some() {
                        environment_end(s, after, env)?
                    } else {
                        after
                    };
                    result.environments.push(&s[start..at]);
                    result.uncertain = true;
                } else if invariant(name) {
                    // For href and PaperTokPassage the second argument is prose.
                    let url = match name {
                        "url" | "href" | "nolinkurl" => url_end(s, end),
                        _ => None,
                    };
                    if let Some(after) = url {
                        at = after;
                    } else {
                        at = command_end(s, name, end)?;
                        result.uncertain |= contains_frozen(&s[end..at]);
                    }
                    result.invariants.push(&s[start..at]);
                } else if !prose_command(name) {
                    // Look ahead without consuming the groups. Their prose can
                    // contain nested commands, comments or mathematics.
                    command_groups(s, name, end, |range| {
                        let arg = &s[range.clone()];
                        if !arg.contains(char::is_whitespace) {
                            result.identifiers.push((name, arg));
                            identifiers.push(range);
                        }
                    })?;
                }
            }
            '%' => {
                at = line_end(s, start);
                result.ends_in_comment = at == s.len();
                result.comments.push(&s[start..at]);
            }
            '&' => result.special[0] += 1,
            '#' => result.special[1] += 1,
            '_' => result.special[2] += 1,
            '^' => result.special[3] += 1,
            '[' => result.special[4] += 1,
            ']' => result.special[5] += 1,
            '{' => result.balance += 1,
            '}' => {
                result.balance -= 1;
                result.minimum = result.minimum.min(result.balance);
            }
            _ => {}
        }
    }
    result.math.sort_unstable();
    result.invariants.sort_unstable();
    result.identifiers.sort_unstable();
    result.comments.sort_unstable();
    result.commands.sort_unstable();
    Some(result)
}

// TeX decodes these before it reads commands or comments.
fn character_escapes(text: &str) -> impl Iterator<Item = &str> {
    text.match_indices("^^").map(|(at, _)| {
        let tail = &text[at + 2..];
        if let Some(hex) = tail.get(..2).filter(|pair| {
            pair.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        }) {
            hex
        } else {
            &tail[..tail.chars().next().map_or(0, char::len_utf8)]
        }
    })
}

fn minimum_length(bytes: usize) -> usize {
    if bytes >= 200 {
        (bytes * 3).div_ceil(10)
    } else {
        1
    }
}

pub(super) fn minimum_passage_bytes(original: &str) -> usize {
    let normalized = original.len() - original.matches("\r\n").count();
    original.len() + minimum_length(normalized)
}

pub(crate) fn check(original: &str, translated: &str) -> Result<(), &'static str> {
    let original = original.replace("\r\n", "\n");
    let translated = translated.replace("\r\n", "\n");
    let (original, translated) = (original.as_str(), translated.as_str());
    if character_escapes(original).ne(character_escapes(translated)) {
        return Err("A TeX character escape changed.");
    }
    if paragraph_breaks(original) != paragraph_breaks(translated) {
        return Err("The number of paragraph breaks changed.");
    }
    if translated.trim().is_empty()
        || translated
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        return Err("The translation is blank or contains a control character.");
    }
    // pdfLaTeX's default font encoding has no guillemets or low quotes, and a
    // symbol the passage lacks can also be a marker copied from the request.
    if translated.chars().any(|c| {
        !c.is_ascii() && !c.is_alphabetic() && !matches!(c, '¿' | '¡') && !original.contains(c)
    }) {
        return Err("The translation adds a symbol the passage does not have.");
    }
    if translated.len() < minimum_length(original.len())
        || (original.len() >= 200 && translated.len() > original.len() * 4)
    {
        return Err("The translation is too short or too long.");
    }
    let old = features(original).ok_or("Cannot parse the original LaTeX.")?;
    let new = features(translated).ok_or("Cannot parse the translated LaTeX.")?;
    if old.math != new.math {
        return Err("Inline mathematics changed.");
    }
    if old.invariants != new.invariants {
        return Err("A citation, reference, link, file or annotation changed.");
    }
    if old.identifiers != new.identifiers {
        return Err("A LaTeX command identifier changed.");
    }
    if old.comments != new.comments || (!old.ends_in_comment && new.ends_in_comment) {
        return Err("A LaTeX comment changed.");
    }
    if old.commands != new.commands {
        return Err("LaTeX commands changed.");
    }
    if old.environments != new.environments {
        return Err("The environment sequence changed.");
    }
    if old.special != new.special {
        return Err("The number of unescaped &, #, _, ^, [ or ] characters changed.");
    }
    if old.balance != new.balance || (old.minimum == 0 && new.minimum < 0) {
        return Err("Brace balance changed.");
    }
    Ok(())
}

fn add_unit(
    out: &mut Scan<'_>,
    s: &str,
    from: usize,
    to: usize,
    followed_by: Option<Block>,
) -> Option<()> {
    let text = s[from..to].trim();
    if text.is_empty() {
        return Some(());
    }
    let f = features(text)?;
    if f.balance != 0 || f.minimum < 0 {
        return None;
    }
    if f.word && f.uncertain {
        // The reader is told how many paragraphs stayed in the original.
        let mut blank = true;
        for line in text.lines() {
            out.frozen += usize::from(blank && !line.trim().is_empty());
            blank = line.trim().is_empty();
        }
    } else if f.word {
        let start = to - s[from..to].trim_start().len();
        out.units.push(Unit {
            start,
            end: start + text.len(),
            followed_by: followed_by.map(Block::context),
        });
    }
    Some(())
}

#[derive(Default)]
pub(crate) struct Scan<'a> {
    pub(super) frozen: usize,
    pub(crate) units: Vec<Unit>,
    pub(crate) includes: Vec<Include<'a>>,
    pub(crate) preamble_end: Option<usize>,
    pub(crate) body_end: Option<usize>,
    pub(crate) preamble_prose: Vec<std::ops::Range<usize>>,
    pub(crate) preamble_inputs: Vec<Include<'a>>,
    pub(crate) unresolved_preamble: bool,
    pub(crate) include_only: Option<&'a str>,
    pub(crate) conditional: Vec<std::ops::Range<usize>>,
    pub(crate) names: ReaderNames,
    environments: Vec<(&'a str, std::ops::Range<usize>)>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Include<'a> {
    pub(crate) filtered: bool,
    pub(crate) path: &'a str,
    pub(crate) subfile: bool,
}

fn literal_input<'a>(s: &'a str, name: &str, after: usize, end: usize) -> Option<Include<'a>> {
    let arg = s.get(spaces(s, after)..end)?;
    let path = if let Some(group) = arg.strip_prefix('{') {
        group.strip_suffix('}')?.trim()
    } else {
        // A control sequence can expand to the rest of an unbraced filename.
        if s[end..].starts_with('{')
            || (s[end..].starts_with('\\') && !matches!(command(s, end).0, "end" | "relax"))
        {
            return None;
        }
        arg
    };
    let path = path
        .strip_prefix('"')
        .and_then(|p| p.strip_suffix('"'))
        .unwrap_or(path);
    if path.is_empty() || path.contains(['\\', '{', '}', '%', '#', '$', '^', '~', '"']) {
        return None;
    }
    Some(Include {
        filtered: name == "include",
        path,
        subfile: matches!(name, "subfile" | "subfileinclude"),
    })
}

// Keep groups together for translation, but follow their inputs in source order.
fn nested_inputs<'a>(s: &'a str, includes: &mut Vec<Include<'a>>) -> Option<()> {
    let mut at = 0;
    let mut syntax_until = 0;
    while let Some(offset) = s[at..].find(['\\', '%', '$']) {
        at += offset;
        match s.as_bytes()[at] {
            b'%' => at = line_end(s, at),
            b'$' => {
                let delimiter = if s[at..].starts_with("$$") { "$$" } else { "$" };
                at = math_end(s, at + delimiter.len(), delimiter).unwrap_or(at + 1);
            }
            _ => {
                let (name, end) = command(s, at);
                match frozen_command(name) {
                    Some(Block::Import) => return None,
                    Some(Block::Input) if at < syntax_until => return None,
                    Some(Block::Input) => {
                        at = command_end(s, name, end)?;
                        includes.push(literal_input(s, name, end, at)?);
                        continue;
                    }
                    Some(_) if matches!(name, "makeatletter" | "ExplSyntaxOn") => {
                        syntax_until = syntax_until.max(command_end(s, name, end)?);
                    }
                    Some(_) if at >= syntax_until => {
                        at = command_end(s, name, end)?;
                        continue;
                    }
                    _ => {}
                }
                at = match name {
                    "verb" | "lstinline" | "let" | "futurelet" | "iffalse" => {
                        command_end(s, name, end)
                    }
                    "url" | "href" | "nolinkurl" => url_end(s, end),
                    "[" => math_end(s, end, "\\]"),
                    "(" => math_end(s, end, "\\)"),
                    "begin" => environment(s, end)
                        .filter(|(env, _)| frozen_environment(env).is_some())
                        .and_then(|(env, after)| environment_end(s, after, env)),
                    _ => None,
                }
                .unwrap_or(end);
            }
        }
    }
    Some(())
}

fn reader_literal(env: &str) -> bool {
    matches!(
        env.trim_end_matches('*'),
        "verbatim" | "Verbatim" | "lstlisting" | "minted" | "comment"
    )
}

fn switch(name: &str, braced: bool) -> bool {
    primitive_conditional(name)
        || matches!(
            name,
            "ifincsname"
                | "iffontchar"
                | "ifprimitive"
                | "ifpdfprimitive"
                | "ifabsnum"
                | "ifabsdim"
        )
        || (!braced && name.starts_with("if") && name != "iff")
}

#[derive(Default)]
pub(crate) struct ReaderNames {
    definitions: Vec<(String, Vec<String>)>,
    declared: BTreeSet<String>,
    used: BTreeSet<String>,
    braced: BTreeSet<String>,
    opened: BTreeSet<String>,
    local: BTreeSet<String>,
    configured: BTreeSet<String>,
    affected: BTreeSet<String>,
}

impl ReaderNames {
    fn define(&mut self, name: &str) {
        if reader_literal(name) {
            self.local.insert(name.trim_end_matches('*').into());
        }
        self.definitions.push((name.into(), Vec::new()));
    }

    pub(crate) fn merge(&mut self, other: Self) {
        self.definitions.extend(other.definitions);
        self.declared.extend(other.declared);
        self.used.extend(other.used);
        self.braced.extend(other.braced);
        self.opened.extend(other.opened);
        self.local.extend(other.local);
        self.configured.extend(other.configured);
        self.affected.extend(other.affected);
    }

    pub(crate) fn safe(&self) -> bool {
        if !self.configured.is_disjoint(&self.affected)
            || !self.opened.is_disjoint(&self.local)
            || !self.braced.is_disjoint(&self.declared)
        {
            return false;
        }
        // A wrapper may close a switch opened by another macro. Track both the
        // unmatched closing tokens and the net depth, without expanding text.
        let mut definitions = BTreeMap::<&str, Vec<&[String]>>::new();
        for (name, body) in &self.definitions {
            definitions.entry(name).or_default().push(body);
        }
        let mut pending: Vec<_> = self.used.iter().map(String::as_str).collect();
        let mut reachable = Vec::new();
        while let Some(name) = pending.pop() {
            if let Some(bodies) = definitions.remove(name) {
                for body in bodies {
                    pending.extend(body.iter().map(String::as_str));
                    reachable.push((name, body));
                }
            }
        }
        let mut aliases = BTreeMap::new();
        for _ in 0..32 {
            let mut next = BTreeMap::new();
            for &(name, body) in &reachable {
                let (mut low, mut depth) = (0i32, 0i32);
                for token in body {
                    let (minimum, delta) = match token.as_str() {
                        "if" => (0, 1),
                        "fi" => (-1, -1),
                        _ if self.declared.contains(token) => (0, 1),
                        _ => aliases.get(token.as_str()).copied().unwrap_or_default(),
                    };
                    let (Some(prefix), Some(total)) =
                        (depth.checked_add(minimum), depth.checked_add(delta))
                    else {
                        return false;
                    };
                    low = low.min(prefix);
                    depth = total;
                }
                if (low, depth) != (0, 0)
                    && next
                        .insert(name, (low, depth))
                        .is_some_and(|prior| prior != (low, depth))
                {
                    return false;
                }
            }
            if next == aliases {
                return !next.keys().any(|name| self.used.contains(*name));
            }
            aliases = next;
        }
        false
    }
}

impl Scan<'_> {
    pub(crate) fn mark_changes(&mut self, changes: &[std::ops::Range<usize>]) {
        for (name, range) in &self.environments {
            let first = changes.partition_point(|change| change.end <= range.start);
            if changes
                .get(first)
                .is_some_and(|change| change.start < range.end)
            {
                self.names.affected.insert((*name).into());
            }
        }
    }
}

fn read_command(name: &str) -> bool {
    matches!(name, "@input" | "@@input" | "@input@")
        || matches!(frozen_command(name), Some(Block::Input | Block::Import))
}

pub(crate) fn named_read(s: &str, at: usize) -> bool {
    environment(s, at).is_some_and(|(name, _)| read_command(name))
}

// These tests take a fixed number of operands followed by two arms.
fn test_operands(name: &str) -> Option<usize> {
    match name {
        "ifthenelse" | "IfFileExists" | "ifstrempty" | "ifblank" | "notblank" | "ifbool"
        | "notbool" | "iftoggle" | "nottoggle" | "ifboolexpr" | "ifboolexpe" | "ifnumodd"
        | "ifdef" | "ifundef" | "ifcsdef" | "ifcsundef" | "ifdefempty" | "ifcsempty"
        | "ifdefvoid" | "ifcsvoid" | "ifdefmacro" | "ifcsmacro" => Some(1),
        "ifstrequal" | "ifdefequal" | "ifcsequal" | "ifdefstrequal" | "ifcsstrequal"
        | "ifdefstring" | "ifcsstring" | "ifnumequal" | "ifnumgreater" | "ifnumless"
        | "ifdimequal" | "ifdimgreater" | "ifdimless" | "ifinlist" | "ifinlistcs" => Some(2),
        "ifnumcomp" | "ifdimcomp" => Some(3),
        _ => None,
    }
}

fn tex_spaces(s: &str, mut at: usize) -> Option<usize> {
    let mut after_line_end = false;
    loop {
        at = s.len() - s[at..].trim_start_matches([' ', '\t']).len();
        match s.as_bytes().get(at) {
            Some(b'%') => {
                at = line_end(s, at);
                after_line_end = false;
            }
            Some(b'\r' | b'\n') => {
                // A blank line can supply a \par token in place of the next argument.
                if after_line_end {
                    return None;
                }
                after_line_end = true;
                at += if s[at..].starts_with("\r\n") { 2 } else { 1 };
            }
            _ => return Some(at),
        }
    }
}

// Number of arguments before the uncertain ones, then the number of uncertain arguments.
fn hidden_arguments(name: &str) -> Option<(usize, usize)> {
    match name {
        "phantom" | "hphantom" | "vphantom" => Some((0, 1)),
        "settowidth" | "settoheight" | "settodepth" => Some((1, 1)),
        "texorpdfstring" => Some((0, 2)),
        _ => None,
    }
}

fn operand_end(s: &str, at: usize, arm: bool) -> Option<usize> {
    match s[at..].chars().next()? {
        '{' => group_end(s, at),
        '}' => None,
        '\\' => {
            let (name, end) = command(s, at);
            let read = read_command(name);
            // Unicode engines can include even a combining mark in a control word.
            let first = *name.as_bytes().first()?;
            let word = first.is_ascii_alphabetic() || first == b'@';
            let continues = word && s.as_bytes().get(end).is_some_and(|b| !b.is_ascii());
            if !first.is_ascii() || continues || (name.contains('@') && !read) {
                return None;
            }
            if arm && (read || test_operands(name).is_some() || hidden_arguments(name).is_some()) {
                return None;
            }
            Some(end)
        }
        // pdfLaTeX can consume the bytes of a bare UTF-8 character as separate tokens.
        ch => ch.is_ascii().then_some(at + 1),
    }
}

fn argument_range(
    s: &str,
    mut at: usize,
    skip: usize,
    count: usize,
    test: bool,
) -> Option<std::ops::Range<usize>> {
    for _ in 0..skip {
        at = tex_spaces(s, operand_end(s, at, false)?)?;
    }
    let first = at;
    for _ in 0..count {
        at = operand_end(s, tex_spaces(s, at)?, test)?;
    }
    Some(first..at)
}

fn uncertain_reads(
    s: &str,
    name: &str,
    at: usize,
    operands: Option<usize>,
) -> Option<std::ops::Range<usize>> {
    let (skip, count) = match operands {
        Some(n) => (n, 2),
        None => hidden_arguments(name.split_once('@').map_or(name, |(base, _)| base))?,
    };
    let rest = || at..group_tail(s, at, false, false).unwrap_or(s.len());
    if name.contains('@') {
        return Some(rest());
    }
    let Some(first) = tex_spaces(s, at) else {
        return Some(rest());
    };
    if first == s.len() || s[first..].starts_with('}') {
        return None;
    }
    Some(argument_range(s, first, skip, count, operands.is_some()).unwrap_or_else(rest))
}

// Translation also freezes executable material. Only skip known literal content here.
fn reader_structure<'a>(s: &'a str, scanned: &mut Scan<'a>) -> Option<()> {
    let start = scanned.preamble_end.unwrap_or(0);
    let end = scanned.body_end.unwrap_or(s.len());
    let s = &s[..end];
    scanned.includes.clear();
    let mut at = 0;
    let mut depth = 0usize;
    let mut open = 0;
    let mut definition_end = 0;
    let names = &mut scanned.names;
    let mut loops = 0usize;
    let mut unless = None;
    let mut uncertain = Vec::<std::ops::Range<usize>>::new();
    let mut open_envs = BTreeMap::<&str, Vec<(usize, usize)>>::new();
    while let Some(offset) = s[at..].find(['\\', '%']) {
        at += offset;
        if s.as_bytes()[at] == b'%' {
            at = line_end(s, at);
            continue;
        }
        let pos = at;
        let (name, next) = command(s, at);
        at = next;
        let braced = name.starts_with("if") && s[spaces(s, at)..].starts_with('{');
        // An unless prefix qualifies the next test. It does not open a second range.
        let operands = test_operands(name.split_once('@').map_or(name, |(base, _)| base));
        let opener = (operands.is_none() && switch(name, braced && unless != Some(pos)))
            || names.declared.contains(name);
        unless = (name == "unless").then(|| spaces(s, at));
        if pos < definition_end {
            names
                .definitions
                .last_mut()?
                .1
                .push(if opener { "if" } else { name }.into());
        } else {
            names.used.insert(name.into());
            if braced && !opener {
                names.braced.insert(name.into());
            }
        }
        let name = match name {
            "@input" | "@@input" | "@input@" => "input",
            other => other,
        };
        // A test nested in an operand can finish before the outer arms start.
        while uncertain.last().is_some_and(|range| pos >= range.end) {
            uncertain.pop();
        }
        let uncertain_read = uncertain.last().is_some_and(|range| range.contains(&pos));
        if !uncertain_read && pos >= start && pos >= definition_end {
            if let Some(range) = uncertain_reads(s, name, at, operands) {
                uncertain.push(range);
            }
        }
        match name {
            "@nameuse" if named_read(s, at) => return None,
            "csname" => {
                let from = spaces(s, at);
                let len = s[from..]
                    .bytes()
                    .take_while(|b| b.is_ascii_alphabetic() || *b == b'@')
                    .count();
                let word = &s[from..from + len];
                if read_command(word) && s[spaces(s, from + len)..].starts_with("\\endcsname") {
                    return None;
                }
            }
            "verb" | "lstinline" => at = command_end(s, name, at)?,
            "includecomment" | "excludecomment" | "specialcomment" => {
                let (env, after) = environment(s, at)?;
                names.configured.insert(env.into());
                at = after;
            }
            "begin" => {
                if let Some((env, after)) = environment(s, at) {
                    if reader_literal(env) {
                        names.opened.insert(env.trim_end_matches('*').into());
                        at = environment_end(s, after, env)?;
                        let body = &s[after..at - "\\end{}".len() - env.len()];
                        if body.contains('\\') {
                            names.affected.insert(env.into());
                        }
                        scanned.environments.push((env, pos..at));
                    } else {
                        open_envs
                            .entry(env)
                            .or_default()
                            .push((scanned.environments.len(), scanned.includes.len()));
                        scanned.environments.push((env, pos..end));
                    }
                }
            }
            "end" => {
                if let Some((env, after)) = environment(s, at) {
                    if let Some((index, reads)) = open_envs.get_mut(env).and_then(Vec::pop) {
                        scanned.environments[index].1.end = after;
                        if reads != scanned.includes.len() {
                            names.affected.insert(env.into());
                        }
                    }
                }
            }
            "let" | "futurelet" => {
                at = command_end(s, name, at)?;
                let target = spaces(s, next);
                if s[target..].starts_with('\\') {
                    let (dest, end) = command(s, target);
                    if let Some((_, source)) = s[end..at].rsplit_once('\\') {
                        if matches!(source, "fi" | "else") || read_command(source) {
                            return None;
                        }
                        if pos >= definition_end {
                            names.define(dest);
                            names
                                .definitions
                                .last_mut()?
                                .1
                                .push(if switch(source, false) { "if" } else { source }.into());
                        }
                    }
                }
            }
            _ if pos >= start && frozen_command(name) == Some(Block::Input) => {
                if uncertain_read || depth > 0 || loops > 0 || pos < definition_end {
                    return None;
                }
                at = command_end(s, name, at)?;
                scanned.includes.push(literal_input(s, name, next, at)?);
            }
            _ if pos >= start && frozen_command(name) == Some(Block::Import) => return None,
            "includeonly" => {
                if pos >= start
                    || depth > 0
                    || loops > 0
                    || pos < definition_end
                    || scanned.include_only.is_some()
                {
                    return None;
                }
                let (open, end) = argument(s, at)?;
                let list = &s[open + 1..end - 1];
                if !list.split(',').all(|entry| {
                    entry
                        .trim()
                        .chars()
                        .all(|c| c.is_alphanumeric() || ".-_/".contains(c))
                }) {
                    return None;
                }
                scanned.include_only = Some(list);
                at = end;
            }
            _ if pos < definition_end => {}
            "loop" => {
                if loops == 0 && depth == 0 {
                    open = pos;
                }
                loops += 1;
            }
            "repeat" => {
                loops = loops.checked_sub(1)?;
                if loops == 0 && depth == 0 {
                    scanned.conditional.push(open..at);
                }
            }
            _ if loops > 0 => {}
            "newenvironment"
            | "renewenvironment"
            | "NewDocumentEnvironment"
            | "RenewDocumentEnvironment" => {
                let (open, end) = argument(s, options(s, at))?;
                names.define(s[open + 1..end - 1].trim());
                definition_end = command_end(s, name, at)?;
            }
            "newif" => {
                let name = spaces(s, at);
                if s[name..].starts_with('\\') {
                    let (declared, end) = command(s, name);
                    names.declared.insert(declared.into());
                    at = end;
                }
            }
            "def"
            | "gdef"
            | "edef"
            | "xdef"
            | "newcommand"
            | "providecommand"
            | "renewcommand"
            | "DeclareRobustCommand" => {
                definition_end = command_end(s, name, at)?;
                // A definer passed as an argument has no definition of its own.
                if definition_end == at {
                    continue;
                }
                let target =
                    s[at..definition_end].trim_start_matches([' ', '\n', '\t', '\r', '{', '*']);
                if !target.starts_with('\\') {
                    return None;
                }
                let (dest, end) = command(target, 0);
                names.define(dest);
                at = definition_end - target.len() + end;
            }
            "else" if depth == 0 => return None,
            "fi" => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    scanned.conditional.push(open..at);
                }
            }
            _ if opener => {
                let mut operand = at;
                let tokens = match name {
                    "if" | "ifx" | "ifcat" => 2,
                    "ifdefined" | "ifmeaning" => 1,
                    _ => 0,
                };
                for _ in 0..tokens {
                    operand = spaces(s, operand);
                    if s[operand..].starts_with('%') {
                        return None;
                    }
                    if s[operand..].starts_with('\\') {
                        let (arg, next) = command(s, operand);
                        if matches!(arg, "fi" | "else" | "repeat") {
                            return None;
                        }
                        operand = next;
                    } else {
                        operand += s[operand..].chars().next()?.len_utf8();
                    }
                }
                if depth == 0 {
                    open = pos;
                }
                depth += 1;
            }
            _ => {}
        }
    }
    for (env, pending) in open_envs {
        if !pending.is_empty() {
            names.affected.insert(env.into());
        }
    }
    if depth > 0 || loops > 0 {
        scanned.conditional.push(open..end);
    }
    Some(())
}

pub(crate) fn reader_dependency(s: &str, names: &mut ReaderNames) -> bool {
    let mut scanned = Scan {
        preamble_end: Some(s.len()),
        ..Scan::default()
    };
    if reader_structure(s, &mut scanned).is_none() || scanned.include_only.is_some() {
        return false;
    }
    names.definitions.extend(scanned.names.definitions);
    names.declared.extend(scanned.names.declared);
    names.local.extend(scanned.names.local);
    names.configured.extend(scanned.names.configured);
    true
}

pub(crate) fn reader_inputs<'a>(s: &'a str, names: &mut ReaderNames) -> Option<Vec<Include<'a>>> {
    let mut scanned = Scan::default();
    reader_structure(s, &mut scanned)?;
    names.merge(scanned.names);
    Some(scanned.includes)
}

pub(crate) fn reader_scan(s: &str) -> Option<Scan<'_>> {
    let mut scanned = scan(s)?;
    reader_structure(s, &mut scanned)?;
    Some(scanned)
}

// Discover inputs at the same boundaries as prose. A partial scan cannot
// establish either the text to translate or the files that belong to it.
pub(crate) fn scan(content: &str) -> Option<Scan<'_>> {
    let mut unresolved = false;
    let mut out = Scan::default();
    let mut front_matter = Scan::default();
    let mut saw_title = false;
    let mut title_index = None;
    let mut groups = 0usize;
    let mut conditionals = 0usize;
    let mut environments = Vec::new();
    let mut document = false;
    let mut from = 0;
    let mut at = 0;
    let bytes = content.as_bytes();
    while at < content.len() {
        let start = at;
        let mut block = Some(Block::Other);
        match bytes[at] {
            b'\n' => {
                at += 1;
                let next = content[at..].trim_start_matches([' ', '\t', '\r']);
                if !next.starts_with('\n') {
                    continue;
                }
                at = content.len() - next.len() + 1;
                block = None;
            }
            b'%' => {
                at = line_end(content, at);
                continue;
            }
            b'{' => {
                // A frozen block inside a group makes the entire candidate unsafe.
                // Keep the group together and let features inspect its contents.
                at = group_end(content, at)?;
                unresolved |= nested_inputs(&content[start..at], &mut out.includes).is_none();
                continue;
            }
            b'$' if bytes.get(at + 1) == Some(&b'$') => {
                at = math_end(content, at + 2, "$$")?;
                block = Some(Block::Equation);
            }
            b'$' => {
                at = math_end(content, at + 1, "$")?;
                continue;
            }
            b'\\' => {
                let (name, end) = command(content, at);
                at = end;
                if !document {
                    match name {
                        "begingroup" | "bgroup" => groups += 1,
                        "endgroup" | "egroup" => groups = groups.saturating_sub(1),
                        "fi" => conditionals = conditionals.saturating_sub(1),
                        _ if name != "iffalse" && primitive_conditional(name) => conditionals += 1,
                        _ => {}
                    }
                }
                match name {
                    "url" | "href" | "nolinkurl" => {
                        at = url_end(content, end).unwrap_or(end);
                        continue;
                    }
                    "(" | "[" => {
                        let close = if name == "(" { "\\)" } else { "\\]" };
                        at = math_end(content, at, close)?;
                        if name == "(" {
                            continue;
                        }
                        block = Some(Block::Equation);
                    }
                    "endinput" => {
                        at = start;
                        break;
                    }
                    "title" | "subtitle" | "abstract" | "keywords" => {
                        let Some((open, end)) = argument(content, options(content, at)) else {
                            continue;
                        };
                        unresolved |= nested_inputs(&content[at..end], &mut out.includes).is_none();
                        add_unit(&mut out, content, from, start, None)?;
                        let before = out.units.len();
                        let frozen = out.frozen;
                        add_unit(&mut out, content, open + 1, end - 1, None)?;
                        if !document {
                            let title = name == "title";
                            if title && saw_title {
                                if let Some(index) = title_index.take() {
                                    front_matter.preamble_prose.remove(index);
                                }
                            } else if groups == 0
                                && conditionals == 0
                                && environments.is_empty()
                                && !content[at..open].contains('*')
                            {
                                if let Some(unit) = out.units.get(before) {
                                    if title {
                                        title_index = Some(front_matter.preamble_prose.len());
                                    }
                                    front_matter.preamble_prose.push(unit.start..unit.end);
                                }
                            }
                            saw_title |= title;
                            front_matter.units.extend_from_slice(&out.units[before..]);
                            front_matter.frozen += out.frozen - frozen;
                        }
                        from = end;
                        at = end;
                        continue;
                    }
                    "begin" | "end" => {
                        let (env, after) = environment(content, at)?;
                        at = after;
                        if env == "document" {
                            if !environments.is_empty() {
                                return None;
                            }
                            if name == "end" {
                                add_unit(&mut out, content, from, start, None)?;
                                out.body_end = Some(start);
                                return (document && !unresolved).then_some(out);
                            }
                            if document {
                                return None;
                            }
                            // A file without a document opener is a body fragment.
                            front_matter.preamble_end = Some(start);
                            front_matter.preamble_inputs = out.includes;
                            front_matter.unresolved_preamble = unresolved;
                            out = std::mem::take(&mut front_matter);
                            unresolved = false;
                            document = true;
                            from = at;
                            continue;
                        }
                        if name == "end" {
                            if environments.pop() != Some(env) {
                                return None;
                            }
                        } else if let Some(kind) = frozen_environment(env) {
                            at = environment_end(content, at, env)?;
                            block = Some(kind);
                        } else {
                            loop {
                                let open = spaces(content, at);
                                if !matches!(bytes.get(open), Some(b'[' | b'{'))
                                    || paragraph_breaks(&content[at..open]) > 0
                                {
                                    break;
                                }
                                let Some(end) = group_end(content, open) else {
                                    break;
                                };
                                if (bytes[open] == b'{' || content[at..open].contains(['\r', '\n']))
                                    && content[open..end].contains(char::is_whitespace)
                                {
                                    break;
                                }
                                unresolved |=
                                    nested_inputs(&content[open..end], &mut out.includes).is_none();
                                at = end;
                            }
                            add_unit(&mut out, content, from, start, block)?;
                            environments.push(env);
                            from = at;
                            continue;
                        }
                    }
                    _ => {
                        let Some(kind) = frozen_command(name) else {
                            // Keep frozen blocks inside optional arguments from
                            // exposing a partial group as a separate unit.
                            if name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '@') {
                                at = command_groups(content, name, end, |range| {
                                    unresolved |=
                                        nested_inputs(&content[range], &mut out.includes).is_none();
                                })?;
                            }
                            continue;
                        };
                        if kind == Block::Import {
                            // The import package changes the base for nested paths.
                            unresolved = true;
                            at = command_groups(content, name, end, |_| {})?;
                        } else {
                            at = command_end(content, name, at)?;
                        }
                        if kind == Block::Input {
                            if let Some(include) = literal_input(content, name, end, at) {
                                out.includes.push(include);
                            } else {
                                unresolved = true;
                            }
                        } else if matches!(name, "makeatletter" | "ExplSyntaxOn") {
                            unresolved |=
                                nested_inputs(&content[start..at], &mut out.includes).is_none();
                        }
                        block = Some(kind);
                    }
                }
            }
            _ => {
                at += 1;
                continue;
            }
        }
        add_unit(&mut out, content, from, start, block)?;
        from = at;
    }
    if document || !environments.is_empty() || unresolved {
        return None;
    }
    add_unit(&mut out, content, from, at, None)?;
    Some(out)
}

fn units(content: &str) -> Vec<Unit> {
    scan(content).map_or_else(Vec::new, |file| file.units)
}

// If a rival occurrence matches all available left context, the only way to
// exclude it is to extend right past their common prefix. This also handles
// overlapping occurrences, which str::matches would miss.
fn unique_range(
    s: &str,
    start: usize,
    end: usize,
    left: usize,
    right: usize,
    budget: usize,
) -> Option<(usize, usize)> {
    let mut hi = end;
    loop {
        let remaining = budget.checked_sub(hi - end)?;
        let lo = s.ceil_char_boundary(left.max(start.saturating_sub(remaining)));
        let text = &s[lo..hi];
        let first = s.find(text)?;
        let rival = if first != lo { first } else { s.rfind(text)? };
        if rival == lo {
            // We used the least possible right context. Trim surplus left context.
            let mut low = lo;
            let mut high = start;
            while low < high {
                let mid = s.ceil_char_boundary(low + (high - low).div_ceil(2));
                let candidate = &s[mid..hi];
                if s.find(candidate) == s.rfind(candidate) {
                    low = mid;
                } else {
                    high = s.floor_char_boundary(mid - 1);
                }
            }
            return Some((low, hi));
        }
        let same = s[hi..right]
            .bytes()
            .zip(s[rival + text.len()..].bytes())
            .take_while(|(a, b)| a == b)
            .count();
        if same == right - hi {
            return None;
        }
        hi = s.ceil_char_boundary(hi + same + 1);
    }
}

pub(crate) fn passages(
    content: &str,
    translated: &[(Unit, String)],
    text_limit: usize,
) -> (Vec<Passage>, usize) {
    let mut result: Vec<Passage> = Vec::new();
    let mut all_units = None;
    let mut kept = 0;
    let mut i = 0;
    'group: while i < translated.len() {
        let start = translated[i].0.start;
        let mut end = start;
        let mut new_text = String::new();
        let mut next = i;
        for (unit, replacement) in &translated[i..] {
            let gap = &content[end..unit.start];
            if unit.end - start + new_text.len() + gap.len() + replacement.len() > text_limit {
                break;
            }
            new_text.push_str(gap);
            new_text.push_str(replacement);
            end = unit.end;
            next += 1;
        }
        while next > i {
            let old = &content[start..end];
            let range = if content.find(old) == content.rfind(old) {
                Some((start, end))
            } else {
                // A job can supply only one part of a file. Never borrow prose
                // belonging to another part, even if it has no translation yet.
                let all = all_units.get_or_insert_with(|| units(content));
                let before = all.partition_point(|u| u.end <= start);
                let after = all.partition_point(|u| u.start < end);
                let left = all[..before]
                    .last()
                    .map_or(0, |u| u.end)
                    .max(result.last().map_or(0, |p| p.end));
                let right = all.get(after).map_or(content.len(), |u| u.start);
                let budget = (text_limit - old.len() - new_text.len()) / 2;
                unique_range(content, start, end, left, right, budget)
            };
            if let Some((lo, hi)) = range {
                new_text.insert_str(0, &content[lo..start]);
                new_text.push_str(&content[end..hi]);
                result.push(Passage {
                    start: lo,
                    end: hi,
                    new_text,
                });
                i = next;
                continue 'group;
            }
            // A repeated group may fill the budget on its own. Make room for
            // distinguishing context before counting any unit as unplaceable.
            next -= 1;
            if next > i {
                end = translated[next - 1].0.end;
                let (last, replacement) = &translated[next];
                new_text.truncate(new_text.len() - replacement.len() - (last.start - end));
            }
        }
        kept += 1;
        i += 1;
    }
    (result, kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(content: &str) -> Vec<&str> {
        scan(content)
            .unwrap()
            .units
            .iter()
            .map(|u| &content[u.start..u.end])
            .collect()
    }

    fn translated(content: &str, replacement: &str) -> Vec<(Unit, String)> {
        units(content)
            .into_iter()
            .map(|u| (u, replacement.to_owned()))
            .collect()
    }

    fn apply(content: &str, edits: &[Passage]) -> String {
        let mut result = content.to_owned();
        for edit in edits.iter().rev() {
            result.replace_range(edit.start..edit.end, &edit.new_text);
        }
        result
    }

    #[test]
    fn body_inputs_must_resolve_without_expansion_or_directory_changes() {
        let paper = r"\import{setup/}{config}\input{\dir/style}\begin{document}
            \subfile{sections/intro}\input{plots/data.csv}
            \begin{figure}\import{images/}{plot}\end{figure}\end{document}";
        assert_eq!(
            scan(paper)
                .unwrap()
                .includes
                .iter()
                .map(|i| i.path)
                .collect::<Vec<_>>(),
            ["sections/intro", "plots/data.csv"]
        );
        for body in [
            r"\import{sections/}{method}",
            r"\subimport{sections/}{method}",
            r"\inputfrom{sections/}{method}",
            r"\subinputfrom{sections/}{method}",
            r"\includefrom{sections/}{method}",
            r"\subincludefrom{sections/}{method}",
            r"\input{\dir/intro}",
            r"\input sections/\chaptername",
            r"\input chapter\thechapter.tex",
            r"\input \dir/intro",
            r"\include \chaptername",
            r"\subfile \chaptername",
            r"\input{chapter#1}",
            r"\include{#1}",
            r"\subfile{chapter\thechapter}",
            r"{\small\input{\dir/f}}",
            r"\emph{\input{\dir/g}}",
            r"\textbf{\subfile{\dir/g}}",
            r"\title{Words \input{\dir/g}}",
            r"\begin{claim}[\input{\dir/g}]Words.\end{claim}",
            r"\footnote{\import{sections/}{method}}",
            r"\tikzset{line width=1pt}{\input{\dir/other}}",
        ] {
            let paper = format!(r"\begin{{document}}Some text. {body}\end{{document}}");
            assert!(scan(&paper).is_none(), "{body}");
        }
    }

    #[test]
    fn body_loaders_follow_literal_paths_even_in_groups_and_arguments() {
        for (body, path) in [
            (r"{\small\input{f}}", "f"),
            (r"\emph{\input{g}}", "g"),
            (r"\textbf{\subfile{g}}", "g"),
            (r"\tikzset{line width=1pt}{\input{other}}", "other"),
            (r"\title{Words \input{title}}", "title"),
            (r"\begin{claim}[\input{env}]Words.\end{claim}", "env"),
            (r"\IfFileExists{x}{\input{x}}{}", "x"),
            (r"\input intro\relax", "intro"),
            (
                r"\resizebox{\linewidth}{!}{\input{figs/circuit.tikz}}",
                "figs/circuit.tikz",
            ),
            (r"\InputIfFileExists{file}{}{}", "file"),
            (r"\subfileinclude{file}", "file"),
        ] {
            let paper = format!(r"\begin{{document}}Some text. {body}\end{{document}}");
            let file = scan(&paper).expect(body);
            assert_eq!(
                file.includes.iter().map(|i| i.path).collect::<Vec<_>>(),
                [path],
                "{body}"
            );
        }
    }

    #[test]
    fn syntax_switches_end_at_the_body_and_cannot_hide_body_loaders() {
        let paper = r"\ExplSyntaxOn\input{setup}\begin{document}Body text.\end{document}";
        assert_eq!(texts(paper), ["Body text."]);
        assert!(scan(paper).unwrap().includes.is_empty());
        for code in [
            r"\makeatletter\input{sections/extra}\makeatother",
            r"\ExplSyntaxOn{\subfileinclude{chapter}}\ExplSyntaxOff",
            r"{\makeatletter\input{chapter}\makeatother}",
        ] {
            assert!(scan(code).is_none(), "{code}");
        }
    }

    #[test]
    fn nested_inputs_respect_frozen_commands_and_url_escapes() {
        let paper = r"{\caption{Words \input{caption}}}
            \footnote{\url{https://a.b/a%20b}\input{notes}}";
        let file = scan(paper).unwrap();
        assert_eq!(file.includes.len(), 1);
        assert_eq!(file.includes[0].path, "notes");
    }

    #[test]
    fn preamble_prose_and_same_line_body_groups_are_units() {
        let paper = r"\title{Title words}\subtitle{Subtitle words}\abstract{Abstract words}
            \keywords{Some keywords}\author{Someone}\affiliation{A place}\address{A street}
            \institute{University}\email{An address}\thanks{Thank you}\date{This year}
            \begin{document}\begin{quote}{\itshape A quotation of several words.}\end{quote}
            \begin{center}{\Large\bf Supplementary Material}\end{center}\end{document}";
        assert_eq!(
            texts(paper),
            [
                "Title words",
                "Subtitle words",
                "Abstract words",
                "Some keywords",
                r"{\itshape A quotation of several words.}",
                r"{\Large\bf Supplementary Material}"
            ]
        );
    }

    #[test]
    fn counted_candidates_exclude_intentional_blocks_and_settings() {
        let paper = r"\begin{document}
            Words {\tiny\begin{align}x=y\end{align}}

            {Words % }
            \begin{quote}Quoted words.\end{quote}
            \section{Lost section}
            }

            {\begin{table}Cell words\end{table}}\caption{Caption words}
            {\caption{Nested caption}}\lstset{language=Rust}
            \begin{figure}Figure words\end{figure}\lstset{language=Rust}
            \begin{equation}x=y\end{equation}\begin{verbatim}Code words\end{verbatim}
            \begin{thebibliography}{1}Book title\end{thebibliography}
            After.\end{document}";
        assert_eq!(texts(paper), ["After."]);
        assert_eq!(scan(paper).unwrap().frozen, 2);
    }

    #[test]
    fn grouped_assignments_do_not_parse_the_assigned_control_sequence() {
        let paper = "{\\let\\oldbegin=\\begin Some words.}\n\nAfter.";
        assert_eq!(texts(paper), ["After."]);
        assert_eq!(scan(paper).unwrap().frozen, 1);
    }

    #[test]
    fn braced_inline_listings_leave_surrounding_prose_available() {
        for listing in [r"\lstinline{code}", r"\lstinline[language=C]{int x;}"] {
            let paper = format!("Before {listing} After");
            assert_eq!(texts(&paper), ["Before", "After"]);
        }
    }

    #[test]
    fn percent_escapes_inside_groups_are_part_of_the_url() {
        for link in [
            r"\url{http://a.b/c%20d}",
            r"\nolinkurl{http://a.b/c%20d}",
            r"\href{http://a.b/c%20d}{the link}",
        ] {
            for paragraph in [
                format!(r"Words\footnote{{See {link}.}} here."),
                format!(r"{{\small See {link}.}}"),
            ] {
                assert_eq!(texts(&paragraph), [paragraph.as_str()]);
                assert!(check(&paragraph, &paragraph.replace("%20", "%21")).is_err());
            }
        }
    }

    #[test]
    fn false_conditionals_skip_nested_tests_and_dead_endinput() {
        let paper = r"Before \iffalse { \ifnum 1=2 \fi % \fi
            \endinput \input{missing} \fi After";
        assert_eq!(texts(paper), ["Before", "After"]);
        assert!(scan(paper).unwrap().includes.is_empty());
        assert!(scan(r"Text \iffalse unfinished").is_none());
    }

    #[test]
    fn a_false_conditional_hides_only_what_comes_before_its_else() {
        let paper = "Before.\n\n\\iffalse Dead words. \\else Live words. \\fi\n\nAfter.";
        assert_eq!(texts(paper), ["Before.", r"Live words. \fi", "After."]);
        assert_eq!(scan(paper).unwrap().frozen, 0);

        // A nested conditional's \else belongs to that conditional.
        let nested = r"Before \iffalse \ifnum 1=2 a \else b \fi Dead \fi After";
        assert_eq!(texts(nested), ["Before", "After"]);
        let grouped = "{\\small\\iffalse Dead }\\else Live words.\\fi}\n\nAfter.";
        // A discarded brace leaves the group unreadable: it is counted, not lost.
        assert_eq!(texts(grouped), ["After."]);
        assert_eq!(scan(grouped).unwrap().frozen, 1);
    }

    #[test]
    fn only_tex_conditionals_nest_inside_a_false_conditional() {
        for inner in [
            r"$a \iff b$",
            r"\ifthenelse{\isodd{1}}{a}{b}",
            r"\ifthenelse {\isodd{1}}{a}{b}",
            r"\iftoggle{draft}{a}{b}",
            r"\def\d{\ifmmode{\rm d}\else{d}\fi}",
        ] {
            let paper = format!(r"Before \iffalse {inner} \fi After");
            assert_eq!(texts(&paper), ["Before", "After"], "{inner}");
        }
    }

    #[test]
    fn a_frozen_candidate_counts_each_of_its_paragraphs() {
        let paper =
            "{\\let\\old=\\begin First words.\n\n\n\nSecond words.\n\nThird words.}\n\nAfter.";
        assert_eq!(texts(paper), ["After."]);
        assert_eq!(scan(paper).unwrap().frozen, 3);
    }

    #[test]
    fn a_frozen_title_before_the_body_is_counted_once() {
        let paper = "\\title{A study\\thanks{Funded by a grant.}}\n\\begin{document}\nBody words.\n\\end{document}";
        assert_eq!(texts(paper), ["Body words."]);
        assert_eq!(scan(paper).unwrap().frozen, 1);
    }

    #[test]
    fn journal_blocks_and_author_details_are_never_units() {
        for env in [
            "deluxetable",
            "splitdeluxetable",
            "subeqnarray",
            "empheq",
            "dmath",
            "dgroup",
            "xalignat",
            "xxalignat",
            "mathpar",
            "tabbing",
        ] {
            for star in ["", "*"] {
                let paper =
                    format!(r"Before \begin{{{env}{star}}}Hidden words.\end{{{env}{star}}} After");
                assert_eq!(texts(&paper), ["Before", "After"], "{env}");
                assert_eq!(scan(&paper).unwrap().frozen, 0);
            }
        }
        for name in [
            "author",
            "affiliation",
            "affil",
            "address",
            "institute",
            "email",
            "thanks",
            "altaffiliation",
            "tablecaption",
            "tablehead",
            "tablecomments",
            "tablenotetext{a}",
            "figcaption",
        ] {
            let paper = format!(r"Before \{name}{{Hidden words.}} After");
            assert_eq!(texts(&paper), ["Before", "After"], "{name}");
            assert_eq!(scan(&paper).unwrap().frozen, 0);
        }
    }

    #[test]
    fn translations_preserve_blank_lines_even_inside_arguments() {
        for bad in ["Preface\n\nWords.", "Words.\r\n \t\r\nNote."] {
            assert!(check("Words.", bad).is_err());
        }
        assert!(check(r"\emph{Two words}", "\\emph{Dos\n\npalabras}").is_err());
        assert!(check("Two\n\nwords", "Dos\npalabras").is_err());
        assert!(check("Two\n\nwords", "Dos\r\n\r\npalabras").is_ok());
    }

    #[test]
    fn grouped_displays_freeze_only_their_paragraph() {
        for paragraph in [
            r"{\color{blue} Revised words \[ a=b \] more.}",
            r"\textcolor{red}{Some words \[ a=b \] more.}",
            "{\\small\n$$ a = b $$\n}",
            r"Intro words\footnote{A note with \[ x \] inside.}",
            r"\fbox{\parbox{\textwidth}{Some words \[ a = b \] more.}}",
        ] {
            let paper = format!("Before.\n\n{paragraph}\n\nAfter.");
            assert_eq!(texts(&paper), ["Before.", "After."], "{paragraph}");
        }
        for broken in [r"{Words \[ x}", r"\emph{Words $$x}"] {
            assert!(scan(broken).is_none());
        }
    }

    #[test]
    fn assignments_and_bare_command_tokens_leave_following_prose_available() {
        for code in [
            r"\let\oldtitle\title",
            r"\let\oldincludegraphics\includegraphics",
            r"\let\code=\lstinline",
            r"\date\today",
            r"\let\oldlabel\label",
            r"\let\oldcaption\caption",
            r"\futurelet\next\inspect\caption",
            r"\expandafter\title\mytitle",
            r"\expandafter\label\mylabel",
            r"\let\load=\input",
            r"\let\saveverb\verb",
            r"\let\oldbegin\begin",
            r"\expandafter\lstinline",
            r"\expandafter\verb",
            r"\expandafter\newcommand",
            r"\expandafter\def",
            r"\makeatletter\let\oldbegin\begin\makeatother",
        ] {
            let paper = format!("Before.\n\n{code}\n\nAfter.");
            assert_eq!(texts(&paper), ["Before.", "After."], "{code}");
        }
    }

    #[test]
    fn package_settings_and_definitions_are_never_prose() {
        assert_eq!(
            texts("\\tikzset{line width=1pt}\n{Body text.}"),
            ["{Body text.}"]
        );
        for setting in [
            r"\tikzset{line width=1pt, every node/.style={very thick}}",
            r"\pgfplotsset{compat=newest, width=5cm}",
            r"\pgfkeys{/some key/.initial=abc}",
            r"\usetikzlibrary{arrows, shapes}",
            r"\usepgfplotslibrary{fillbetween, groupplots}",
            r"\ctikzset{bipoles/length=1 cm}",
            r"\tcbset{colback=red, boxrule=0pt}",
            r"\hypersetup{pdftitle={Some words}}",
            r"\lstset{language=Rust, numbers=left}",
            r"\lstdefinestyle{code}{basicstyle=\small, numbers=left}",
            r"\lstdefinelanguage{custom}{morekeywords={one, two}}",
            r"\lstdefinelanguage[demo]{custom}[base]{parent}{morekeywords={one, two}}",
            r"\captionsetup[figure]{font=small, labelfont=bf}",
            r"\sisetup{detect-all, mode=text}",
            r"\geometry{left=1cm, right=2cm}",
            r"\definecolor{blue}{rgb}{0, 0, 1}",
            r"\colorlet{highlight}{red!50!blue}",
            r"\setlength{\parskip}{1pt plus 2pt}",
            r"\setlength\parskip{1pt plus 2pt}",
            r"\addtolength{\parskip}{1pt plus 2pt}",
            r"\setcounter{section}{42}",
            r"\addtocounter{section}{2}",
            r"\newtheorem{lemma}[theorem]{Main lemma}",
            r"\newtheorem{lemma} [theorem] {Main lemma}",
            r"\DeclareMathOperator\op{Some operator}",
            r"\theoremstyle{plain}",
            r"\graphicspath{{figures/}{more figures/}}",
            r"\DeclareMathOperator*{\op}{Some operator}",
            r"\DeclareRobustCommand{\foo}[1]{Some code #1}",
            r"\newenvironment{demo}[1]{Start #1}{End here}",
            r"\renewenvironment{demo}{Start here}{End here}",
            r"\setlist[itemize]{leftmargin=*, label=--}",
            r"\titleformat{\section}[block]{\large}{}{1em}{Before title}[After title]",
            r"\titleformat*{\section}{\large\bfseries}",
            r"\titlespacing*{\section}{0pt}{2pt plus 1pt}{3pt}",
            r"\pagestyle{empty}",
            r"\thispagestyle{plain}",
        ] {
            assert_eq!(
                texts(&format!("Before {setting} After")),
                ["Before", "After"],
                "{setting}"
            );
        }
    }

    #[test]
    fn intervals_do_not_end_the_scan() {
        for paragraph in [
            r"\noindent [0,1) interval words.",
            r"Text with a range \ldots [a,b) and more.",
            r"\textbf{Note:} [0,1) denotes the half-open interval.",
            r"\textbf{Interval:}[0,1) is half-open.",
            r"\item[Interval] [0,1) is half-open.",
            r"See \cite{key} [0,1) for the range.",
            r"\item[$[0,1)$] the unit interval.",
            r"\item[{]} $[0,1)$] another interval.",
        ] {
            let paper = format!("\\begin{{document}}{paragraph}\n\nMore text.\\end{{document}}");
            assert_eq!(texts(&paper), [paragraph, "More text."]);
            assert!(check(paragraph, paragraph).is_ok());
        }
        let paper = r"\begin{theorem}[On $[0,1)$]A result.\end{theorem}More text.";
        assert_eq!(texts(paper), ["A result.", "More text."]);
        for math in [
            r"\be f: X \to [0,\infty) \ee",
            r"\begin{mathpar}\inferrule{a \in [0,1)}{b}\end{mathpar}",
        ] {
            assert_eq!(texts(&format!("{math}\n\nMore text.")), ["More text."]);
        }
        let paper = "\\noindent [0,1) interval.\n\nAnother [range].";
        assert_eq!(
            texts(paper),
            [r"\noindent [0,1) interval.", "Another [range]."]
        );
    }

    #[test]
    fn incomplete_scans_cannot_return_just_the_title() {
        for body in [
            r"\begin{abstract}Text.\end{abstract*}",
            r"\ifarxiv \begin{abstract} \else \begin{abstract*} \fi Text.\end{abstract}",
            r"\begin{quote}Text.",
            r"\begin{figure}Text.",
            r"{\small Text.",
            r"Text $x",
            r"Text \[x",
            r"Text $$x",
            r"Text \emph{unfinished $x}.",
            r"Text } mismatched.",
        ] {
            let paper = format!(r"\title{{A title}}\begin{{document}}{body}\end{{document}}");
            assert!(scan(&paper).is_none(), "{body}");
        }
    }

    #[test]
    fn environment_arguments_stop_before_the_first_body_line() {
        let paper = "\\begin{minipage}\n[t]\n{0.5\\textwidth}\nSome words.\\end{minipage}";
        assert_eq!(texts(paper), ["Some words."]);
        for (env, body) in [
            ("abstract", r"{\bf Background.} We study things."),
            ("quote", r"{\em A quotation.}"),
        ] {
            let paper = format!("\\begin{{{env}}}[option]{{parameter}}\r\n{body}\\end{{{env}}}");
            assert_eq!(texts(&paper), [body]);
        }
    }

    #[test]
    fn exposed_brackets_must_survive_translation() {
        let paper = "\\begin{claim}\n[Main result] Some words.\\end{claim}";
        let paragraph = "[Main result] Some words.";
        assert_eq!(texts(paper), [paragraph]);
        assert!(check(paragraph, "[Resultado principal] Unas palabras.").is_ok());
        for bad in [
            "Resultado principal.",
            "[Resultado principal.",
            "Resultado principal]",
        ] {
            assert!(check(paragraph, bad).is_err());
        }
    }

    #[test]
    fn identifier_arguments_alone_have_no_prose() {
        assert!(texts(r"\vspace{1em} \custom[width]{key}").is_empty());
        assert_eq!(texts(r"\vspace{1em} Text."), [r"\vspace{1em} Text."]);
        assert_eq!(texts(r"\custom{two words}"), [r"\custom{two words}"]);
    }

    #[test]
    fn rejects_new_scripts_and_tex_character_escapes() {
        assert!(check(r"my\_var", "mi_var").is_err());
        assert!(check(r"my\^var", "mi^var").is_err());
        assert!(check("Text ^ a ^ b", "Texto ^^5cinput").is_err());
        assert!(check("Text ^^41", "Texto ^^5cinput").is_err());
        assert!(check("Text ^^41", "Texto ^^41").is_ok());
        assert!(check(r"Text $x_i^2$ \_ \^", r"Texto $x_i^2$ \_ \^").is_ok());
    }

    #[test]
    fn validation_accepts_both_line_endings_in_protected_text() {
        let lf = "Text $a\n+b$ \\cite[see\nhere]{key} % note\nmore.";
        let crlf = lf.replace('\n', "\r\n");
        assert!(check(&crlf, lf).is_ok());
        assert!(check(lf, &crlf).is_ok());
        assert!(check(&crlf, &lf.replace("note", "other")).is_err());
    }

    #[test]
    fn package_tables_and_code_stay_in_the_source() {
        let tables = [
            "tabulary",
            "tabu",
            "longtabu",
            "supertabular",
            "xltabular",
            "tblr",
            "longtblr",
            "talltblr",
            "NiceTabular",
            "NiceTabularX",
            "NiceArray",
            "NiceMatrix",
        ];
        let code = [
            "alltt",
            "tcblisting",
            "listing",
            "pycode",
            "pyconsole",
            "sagecode",
        ];
        for env in tables.into_iter().chain(code) {
            for star in ["", "*"] {
                let block = format!(r"\begin{{{env}{star}}}Hidden words.\end{{{env}{star}}}");
                let paper = format!("Before {block} After");
                assert_eq!(texts(&paper), ["Before", "After"], "{env}{star}");
                if code.contains(&env) {
                    assert_eq!(graphics(&paper), [block.as_str()]);
                }
            }
        }
    }

    #[test]
    fn identity_reassembles_the_source() {
        for content in [
            r"\documentclass{article}
\title{A study of $x$}
\begin{document}
\section{Results}
First \PaperTokPassage{abc}{important observation}. % note
\begin{enumerate}
\item More \(x\) here.
\item Next \[ y = x \] result.
\end{enumerate}
\begin{figure}\begin{tikzpicture}\draw (0,0);\end{tikzpicture}\caption{A drawing}\end{figure}
\begin{table}Data\end{table}
\begin{verbatim}
% \end{document} {
\end{verbatim}
Last paragraph.
\begin{thebibliography}{99}An entry\end{thebibliography}
\end{document}",
            "Étude de données.\r\n\r\n  Δοκιμή \\\\% note\r\nMore text.",
            r"One \% value. $$x+y$$ Another \footnote{An aside}.",
        ] {
            let originals: Vec<_> = units(content)
                .into_iter()
                .map(|u| {
                    let text = content[u.start..u.end].to_owned();
                    (u, text)
                })
                .collect();
            assert!(originals.len() >= 2);
            let (edits, kept) = passages(content, &originals, 10_000);
            assert_eq!(kept, 0);
            assert_eq!(edits.len(), 1);
            assert_eq!(apply(content, &edits), content);
        }
    }

    #[test]
    fn frozen_material_is_never_in_a_unit() {
        for env in [
            "equation",
            "align",
            "alignat",
            "flalign",
            "gather",
            "multline",
            "eqnarray",
            "displaymath",
            "math",
            "subequations",
            "IEEEeqnarray",
            "figure",
            "table",
            "wrapfigure",
            "wraptable",
            "subfigure",
            "subtable",
            "sidewaysfigure",
            "sidewaystable",
            "longtable",
            "tabular",
            "tabularx",
            "array",
            "tikzpicture",
            "pgfpicture",
            "axis",
            "picture",
            "pspicture",
            "circuitikz",
            "forest",
            "tikzcd",
            "algorithm",
            "algorithmic",
            "algorithm2e",
            "lstlisting",
            "verbatim",
            "Verbatim",
            "minted",
            "filecontents",
            "comment",
            "thebibliography",
        ] {
            for star in ["", "*"] {
                let content = format!(
                    r"Before \begin{{{env}{star}}}Frozen \caption{{Caption}}\end{{{env}{star}}} After"
                );
                assert_eq!(texts(&content), ["Before", "After"], "{env}{star}");
            }
        }
        for block in [
            r"\[ a \]",
            "$$a$$",
            r"\caption*[Short]{Long {nested} text}",
            r"\captionof{figure}[Short]{Caption}",
            r"\includegraphics*[width={2cm}]{a.pdf}",
            r"\input{source}",
            r"\input source.tex",
            r"\include{source}",
            r"\bibliography{refs}",
            r"\bibliographystyle{plain}",
            r"\usepackage[options]{name}",
            r"\newcommand{\foo}[2][x]{Text #1}",
            r"\renewcommand\foo[1]{Text #1}",
            r"\providecommand{\bar}{Text}",
            r"\def\foo#1{Text #1}",
            "\\def\n  \\foo#1{Text #1}",
            r"\label{sec:study}",
            "\\caption% hidden }\n{Hidden % }\n caption}",
            "\\begin{figure}% \\end{figure}\n\\begin{figure}Nested\\end{figure}Hidden\\end{figure}",
            r"\verb|code % {}|",
        ] {
            assert_eq!(
                texts(&format!("Before {block} After")),
                ["Before", "After"],
                "{block}"
            );
        }
    }

    #[test]
    fn prose_is_found() {
        let content = r"% \begin{document}
\documentclass{article}
\title[Short]{A long title}
\author{First Author}
\begin{document}
\begin{abstract}Abstract prose.\end{abstract}
\section{Main result}\label{main}
\begin{itemize}
\item First item.
\item Second item with a \footnote{Short note}.
\end{itemize}
\begin{lemma}[Optional title]
Some claim.
\end{lemma}
\PaperTokPassage{token}{Marked prose.}

\maketitle \cite{longkey} \ref{longref} $math$ \url{https://example.org}
\end{document}Trailer";
        assert_eq!(
            texts(content),
            [
                "A long title",
                "Abstract prose.",
                r"\section{Main result}",
                "\\item First item.\n\\item Second item with a \\footnote{Short note}.",
                "Some claim.",
                r"\PaperTokPassage{token}{Marked prose.}",
            ]
        );
    }

    #[test]
    fn uncertain_regions_stay_frozen() {
        for region in [
            r"Some {unbalanced words",
            r"Some } words",
            r"Lost $math here",
            r"\begin{figure}Never closed",
            r"\begin{claim}Some claim.\end{proof}",
            r"\begin{outer}Text \begin{inner}More text.\end{outer}",
        ] {
            assert!(scan(region).is_none(), "{region}");
        }
        for region in [
            r"Some \emph{hidden \caption{caption}} here.",
            r"Text \emph{before $$x$$ after}",
        ] {
            assert!(scan(region).unwrap().units.is_empty(), "{region}");
        }
    }

    #[test]
    fn unfamiliar_commands_keep_the_paragraph_together() {
        let text = r"Some \abbr words \custom*[opt]{sec:key}{a short note} and \other{more prose}.";
        assert_eq!(texts(text), [text]);
        let nested = r"Some \custom{a note with \caption{hidden words}} here.";
        assert!(scan(nested).unwrap().units.is_empty());
        assert!(
            scan(r"Some \custom{key}[with \caption{hidden words}] here.")
                .unwrap()
                .units
                .is_empty()
        );
        let unclosed = r"Some \custom[unclosed options here.";
        assert_eq!(texts(unclosed), [unclosed]);
        assert_eq!(
            texts(r"Some \custom[unclosed \caption{hidden} still inside."),
            [r"Some \custom[unclosed", "still inside."]
        );
        assert_eq!(
            texts("First \\abbr\n\n{Another paragraph}"),
            ["First \\abbr", "{Another paragraph}"]
        );
    }

    #[test]
    fn checks_identifiers_per_command_and_allows_prose_arguments() {
        let original = r"\first*[opt][short note]{id}{long note}{key} \second{val} \emph{Hello}";
        let good = r"\second{val} \first*[opt][nota breve]{id}{nota larga}{key} \emph{Hola}";
        assert_eq!(check(original, good), Ok(()));
        for bad in [
            good.replace("opt", "otro"),
            good.replace("id", "new id"),
            good.replace("key", "id"),
            good.replace("[opt]", "{opt}"),
        ] {
            assert!(check(original, &bad).is_err(), "{bad}");
        }
        assert!(check(r"\outer{see \inner{abc}}", r"\outer{ver \inner{xyz}}").is_err());
        assert!(check(r"\first{id}\second{key}", r"\first{key}\second{id}").is_err());
    }

    #[test]
    fn comments_are_opaque_and_must_survive_translation() {
        let original = "Before \\% here.%\n% } $ \\caption{ & #\nAfter. % note";
        let good = "Antes \\% aquí.%\n% } $ \\caption{ & #\nDespués. % note";
        assert_eq!(texts(original), [original]);
        assert_eq!(check(original, good), Ok(()));
        assert!(check(original, &good.replace("note", "nota")).is_err());
        assert!(check(original, &good.replace("%\n", "\n")).is_err());
        assert!(check(original, &good.replace("% }", "% {")).is_err());
        // A trailing comment could swallow the next frozen block on this line.
        assert!(check("Text % note\nmore", "Texto más % note").is_err());
        assert!(check("Text % one\nmore % two", "Texto % two\nmás % one").is_ok());
        assert!(scan("% only comments\n% } $ \\cite{a}\n\n$x$ % more words")
            .unwrap()
            .units
            .is_empty());
        let nested = "Text \\footnote{A % } \\caption{words}\nnote.} and $a % } $\n + b$.";
        assert_eq!(texts(nested), [nested]);
        assert!(check(nested, &nested.replace("words", "texto")).is_err());
    }

    #[test]
    fn labels_do_not_hide_headings_or_prose() {
        let text = r"\section{Title}\label{sec:x} Some prose.";
        assert_eq!(texts(text), [r"\section{Title}", "Some prose."]);
        let nested = r"\section{Title\label{sec:x}} Some prose.";
        assert_eq!(texts(nested), [nested]);
        assert_eq!(
            check(nested, r"\section{Título\label{sec:x}} Algo más."),
            Ok(())
        );
        assert!(check(text, &text.replace("sec:x", "sec:y")).is_err());
        assert!(scan(r"See \cite[with \caption{bad}]{key}.")
            .unwrap()
            .units
            .is_empty());
    }

    #[test]
    fn parser_changes_definitions_and_verbatim_stay_out_of_units() {
        for code in [
            r"\newenvironment{demo}[1]{Start #1}{End here}",
            r"\DeclareMathOperator*{\op}{Some operator}",
            r"\NewDocumentCommand{\mycmd}{m}{Some code #1}",
            r"\let\alias=\original",
            r"\csdef{internal}{Some code}",
            r"\catcode`\@=11",
            r"\makeatletter
\def\internal@name{Code here}

Internal code \@something
% \makeatother
\makeatother",
            r"\verb|code % {}|",
            r"\makeatletter
\begin{verbatim}
\makeatother

Still code.

\end{verbatim}
\makeatother",
        ] {
            let source = format!("Before.\n\n{code}\n\nAfter.");
            assert_eq!(texts(&source), ["Before.", "After."], "{code}");
            assert!(
                scan(&format!("Words {{{code}}} here."))
                    .unwrap()
                    .units
                    .is_empty(),
                "{code}"
            );
        }
        assert!(scan("\\makeatletter\n\nInternal code.").is_none());
        assert_eq!(
            texts("\\makeatletter\n\\def\\a@b{Code here}\n\\begin{document}\nBody words.\n\\end{document}"),
            ["Body words."]
        );
        assert!(scan("\\ExplSyntaxOn\n\nInternal code.\n\n\\ExplSyntaxOff")
            .unwrap()
            .units
            .is_empty());
        let nested = scan(r"Some \foo{words \input{source}}.").unwrap();
        assert_eq!(nested.includes.len(), 1);
        assert_eq!(nested.includes[0].path, "source");
        assert!(nested.units.is_empty());
        assert!(scan(r"Some \foo{words \includegraphics{image}}.")
            .unwrap()
            .units
            .is_empty());
        assert!(scan(r"Some \foo{words \verb|}| after} here.")
            .unwrap()
            .units
            .is_empty());
    }

    #[test]
    fn a_paragraph_around_an_equation_is_two_units() {
        for math in [r"\[a + b\]", "$$a+b$$", r"\begin{align*}a&=b\end{align*}"] {
            let content = format!("We have\n{math}\nwhere this holds.");
            assert_eq!(texts(&content), ["We have", "where this holds."]);
            let found = units(&content);
            assert_eq!(found[0].followed_by, Some("equation"));
            assert_eq!(found[1].followed_by, None);
            assert_eq!(units(&format!("First.\n\n{math}"))[0].followed_by, None);
        }
    }

    #[test]
    fn unclosed_document_invalidates_the_scan() {
        let content = r"\title{A title}\begin{document}First paragraph.

Second paragraph.";
        assert!(scan(content).is_none());
    }

    #[test]
    fn a_fake_end_in_listing_source_cannot_expose_the_rest_of_the_code() {
        let code = r#"\begin{lstlisting}
print("\end{lstlisting}")

This is still code.
\end{lstlisting}"#;
        let content = format!("Before {code} After");
        assert_eq!(texts(&content), ["Before", "After"]);
        assert_eq!(graphics(&content), [code]);
    }

    #[test]
    fn percent_encoded_urls_do_not_hide_the_rest_of_the_line() {
        let link = r"\href{https://example.org/a%20b}{the link}";
        let image = r"\includegraphics{photo}";
        let content = format!("Follow {link}. {image} More text.");
        assert_eq!(graphics(&content), [image]);
        assert_eq!(
            texts(&content),
            [format!("Follow {link}."), "More text.".into()]
        );
        assert!(check(link, &link.replace("the link", "el enlace")).is_ok());
        assert!(check(link, &link.replace("%20", "%21")).is_err());
    }

    #[test]
    fn growing_a_repeated_unit_does_not_take_the_next_units_only_context() {
        let content = "α\n\nHead\n\nβ\n\nHead\n\n";
        let (edits, kept) = passages(content, &translated(content, "Word"), 16);
        assert_eq!(kept, 0);
        assert_eq!(apply(content, &edits), "α\n\nWord\n\nβ\n\nWord\n\n");
    }

    #[test]
    fn text_symbols_are_prose_but_environment_arguments_are_structure() {
        let content = r"\begin{claim}{identifier}
First\textemdash second\textellipsis\ and $42\%$.
\end{claim}";
        assert_eq!(
            texts(content),
            [r"First\textemdash second\textellipsis\ and $42\%$."]
        );
    }

    #[test]
    fn frozen_commands_inside_inline_math_freeze_the_candidate() {
        assert!(scan(r"Logo $\includegraphics{image.pdf}$ here.")
            .unwrap()
            .units
            .is_empty());
        assert!(scan(r"Some $\begin{array}{c} a \\ b \end{array}$ text.")
            .unwrap()
            .units
            .is_empty());
    }

    #[test]
    fn balanced_environments_in_inline_math_are_already_protected() {
        let text = r"Given $x=\begin{pmatrix}a \\ b\end{pmatrix}$ we obtain the result.";
        assert_eq!(texts(text), [text]);
        assert!(check(text, &text.replace("a \\", "c \\")).is_err());
        for unsafe_math in [
            r"\begin{outer}x\end{inner}",
            r"\begin{outer}x",
            r"\end{outer}",
            r"\begin{outer}\begin{array}x\end{array}\end{outer}",
            r"\begin{outer}\includegraphics{image}\end{outer}",
        ] {
            assert!(scan(&format!("Before ${unsafe_math}$ after."))
                .unwrap()
                .units
                .is_empty());
        }
    }

    #[test]
    fn multiple_citation_arguments_stay_intact() {
        assert!(check(
            r"See \cites{one}[p. 2]{two}",
            r"Ver \cites{one}[p. 2]{three}"
        )
        .is_err());
        assert!(check(r"See \cites{one}{two}", r"Ver \cites{one}{two}").is_ok());
    }

    #[test]
    fn a_repeated_group_can_use_a_smaller_passage_to_fit_the_context() {
        let content = "α\n\nHead\n\nBody\n\nβ\n\nγ\n\nHead\n\nBody\n\nδ";
        let (edits, kept) = passages(content, &translated(content, "Word"), 20);
        assert_eq!(kept, 0);
        assert_eq!(
            apply(content, &edits),
            "α\n\nWord\n\nWord\n\nβ\n\nγ\n\nWord\n\nWord\n\nδ"
        );
    }

    #[test]
    fn offsets_follow_utf8_and_crlf() {
        let content =
            "  Été.\r\n \t\r\n  説明です。\r\n\\begin{table}No text\\end{table} Très bien.  ";
        assert_eq!(texts(content), ["Été.", "説明です。", "Très bien."]);
        let found = units(content);
        assert!(found.windows(2).all(|pair| pair[0].end <= pair[1].start));
        assert_eq!(found[1].followed_by, Some("table"));
    }

    #[test]
    fn check_accepts_a_faithful_translation() {
        assert_eq!(
            check(
                r"See $x$ and \(y\), \citep[see][p. 5]{a,b}, \href{url}{here} and \PaperTokPassage{abc}{this} \%.",
                r"Ver \(y\) y $x$, \PaperTokPassage{abc}{esto} y \href{url}{aquí}, \citep[see][p. 5]{a,b} \,.",
            ),
            Ok(())
        );
        assert!(check("Text\nwith\ttabs", "Más\ncon\ttab").is_ok());
    }

    #[test]
    fn rejects_changed_math() {
        for altered in [
            r"$x$ \(z\)",
            r"$x$ $x$ \(y\)",
            r"$x$ \(y",
            r"$x$ \(y\) $$z$$",
        ] {
            assert!(check(r"$x$ \(y\)", altered).is_err());
        }
    }

    #[test]
    fn rejects_symbols_the_passage_does_not_have() {
        for added in ["«Hola»", "„Hallo“", "Hola\n⟨equation⟩", "5 €"] {
            assert!(check("Hello", added).is_err(), "{added}");
        }
        assert!(check("«Hello» costs 5 €", "«Hola» cuesta 5 €").is_ok());
        assert!(check("Is it 1st? Yes!", "¿Es el 1.º? ¡Sí!").is_ok());
    }

    #[test]
    fn rejects_changed_citations_and_references() {
        assert!(check(r"See \cite{abc}", "Ver").is_err());
        for cmd in [
            "cite",
            "Citet",
            "parencite",
            "ref",
            "eqref",
            "autoref",
            "cref",
            "Cref",
            "pageref",
            "label",
            "url",
            "href",
            "includegraphics",
            "input",
            "include",
            "footnotemark",
        ] {
            let before = format!(r"\{cmd}[one]{{key}}");
            assert!(
                check(&before, &before.replace("one", "two")).is_err(),
                "{cmd}"
            );
            if cmd != "footnotemark" {
                assert!(
                    check(&before, &before.replace("key", "changed")).is_err(),
                    "{cmd}"
                );
            }
        }
        assert!(check(r"\cite{a}\cite{b}", r"\cite{a}\cite{a}").is_err());
    }

    #[test]
    fn rejects_changed_mark_token() {
        assert!(check(r"\PaperTokPassage{a}{text}", r"\PaperTokPassage{b}{texto}").is_err());
    }

    #[test]
    fn rejects_renamed_or_repeated_commands() {
        assert!(check(r"\emph{Some}", r"\textit{Algo}").is_err());
        assert!(check(r"\emph{Some}", r"\emph{\emph{Algo}}").is_err());
    }

    #[test]
    fn rejects_changed_environment_sequence() {
        assert!(check(
            r"\begin{a}\begin{b}\end{b}\end{a}",
            r"\begin{b}\begin{a}\end{a}\end{b}"
        )
        .is_err());
    }

    #[test]
    fn rejects_bare_special_characters() {
        for symbol in ["%", "&", "#"] {
            assert!(check(&format!(r"One \{symbol}"), &format!("Uno {symbol}")).is_err());
            assert!(check("One", &format!(r"Uno \\{symbol}")).is_err());
        }
    }

    #[test]
    fn rejects_broken_braces() {
        assert!(check("Text {here}", "Texto {aquí").is_err());
        assert!(check("Text {here}", "Texto }aquí{").is_err());
        assert!(check(r"Text \{", r"Texto \{").is_ok());
    }

    #[test]
    fn rejects_blank_or_control_characters() {
        for text in ["  \t\n", "a\0b", "a\rb", "a\u{85}b"] {
            assert!(check("Some text", text).is_err());
        }
    }

    #[test]
    fn rejects_extreme_lengths_only_for_long_sources() {
        let original = "é".repeat(100);
        for size in [59, 801] {
            assert!(check(&original, &"a".repeat(size)).is_err());
        }
        for size in [60, 800] {
            assert!(check(&original, &"a".repeat(size)).is_ok());
        }
        assert!(check(&"a".repeat(199), "Short").is_ok());
    }

    #[test]
    fn passages_have_unique_old_text() {
        let content =
            "α\n\nHeading\n\nRepeated sentence.\n\nβ\n\nHeading\n\nRepeated sentence.\n\nγ";
        let (edits, kept) = passages(content, &translated(content, "Texto"), 47);
        assert_eq!(kept, 0);
        assert!(edits.len() > 1);
        for edit in &edits {
            let old = &content[edit.start..edit.end];
            assert_eq!(content.find(old), content.rfind(old));
            assert!(old.len() + edit.new_text.len() <= 47);
        }
        assert_eq!(
            apply(content, &edits),
            "α\n\nTexto\n\nTexto\n\nβ\n\nTexto\n\nTexto\n\nγ"
        );
    }

    #[test]
    fn passages_respect_the_limit() {
        let content = "First\n\nNext\n\nLast";
        let (edits, kept) = passages(content, &translated(content, "Hola"), 21);
        assert_eq!(kept, 0);
        assert_eq!(edits.len(), 2);
        assert_eq!(edits[0].new_text, "Hola\n\nHola");
        assert_eq!(apply(content, &edits), "Hola\n\nHola\n\nHola");
    }

    #[test]
    fn units_that_cannot_be_placed_are_counted() {
        let content = "Repeat\n\nRepeat\n\nUnique";
        let (edits, kept) = passages(content, &translated(content, "Nuevo"), 11);
        assert_eq!(kept, 2);
        assert_eq!(apply(content, &edits), "Repeat\n\nRepeat\n\nNuevo");
        assert_eq!(passages(content, &translated(content, "Nuevo"), 1).1, 3);
        let unit = Unit {
            start: 0,
            end: 3,
            followed_by: None,
        };
        assert_eq!(passages("aaaa", &[(unit, "xyz".into())], 6).1, 1);
    }

    #[test]
    fn graphics_lists_drawings_images_and_code() {
        let image = r"\includegraphics*[width={0.8\linewidth}]{a{b}.pdf}";
        let drawing = r"\begin{tikzpicture}\begin{axis}Plot\end{axis}\end{tikzpicture}";
        let code = "\\begin{verbatim*}\n% a { \n\\end{verbatim*}";
        let content = format!("Text {drawing} with {image}\n% {image}\n{code}");
        assert_eq!(graphics(&content), [drawing, image, code]);
        let changed = content.replace("Text", "Texto");
        assert_eq!(graphics(&content), graphics(&changed));
        assert_ne!(
            graphics(&content),
            graphics(&content.replace("Plot", "Graph"))
        );
        assert_ne!(graphics(&content), graphics(&content.replace("pdf", "png")));
    }
}
