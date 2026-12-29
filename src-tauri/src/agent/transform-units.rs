//! The prose of a paper's LaTeX, as byte ranges a transformation replaces, and what each
//! replacement must keep. Even line endings between units belong to the paper and must survive
//! assembly.

use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Unit {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) followed_by: Option<&'static str>,
    /// It is the whole argument of a command, such as a caption or a title.
    pub(crate) argument: bool,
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

fn literal_environment(name: &str) -> bool {
    frozen_environment(name) == Some(Block::Literal)
        || matches!(name.trim_end_matches('*'), "comment" | "filecontents")
}

fn environment_end<'a>(s: &'a str, mut at: usize, name: &'a str) -> Option<usize> {
    let mut stack = vec![name];
    while let Some(&current) = stack.last() {
        if literal_environment(current) {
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

/// Commands whose argument is the prose under a figure, a table or an algorithm.
fn caption(name: &str) -> bool {
    matches!(
        name,
        "caption" | "captionof" | "subcaption" | "tablecaption" | "figcaption"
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
    /// The passage of each `\PaperTokPassage`, without its braces. `None` when it has none.
    passages: Vec<(&'a str, Option<&'a str>)>,
    paragraphs: Placed,
    headings: Placed,
    special: [usize; 6],
    balance: i32,
    minimum: i32,
    word: bool,
    uncertain: bool,
}

/// How many of something a text has, and how many of them are inside an argument.
#[derive(Clone, Copy, Default)]
struct Placed {
    all: usize,
    nested: usize,
}

impl Placed {
    fn add(&mut self, nested: bool) {
        self.all += 1;
        self.nested += usize::from(nested);
    }
}

fn heading(name: &str) -> bool {
    matches!(
        name,
        "part"
            | "chapter"
            | "section"
            | "subsection"
            | "subsubsection"
            | "paragraph"
            | "subparagraph"
    )
}

fn features(s: &str) -> Option<Features<'_>> {
    let mut result = Features::default();
    // Where the optional arguments of the last command that has them end.
    let mut options_end = 0;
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
                let nested = result.balance > 0 || start < options_end;
                if name == "par" {
                    result.paragraphs.add(nested);
                } else if heading(name) {
                    result.headings.add(nested);
                }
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
                    if name == "PaperTokPassage" {
                        let passage = argument(s, at).map(|(open, end)| &s[open + 1..end - 1]);
                        result.passages.push((&s[start..at], passage));
                    }
                    continue;
                }
                let optional = options(s, end);
                options_end = options_end.max(optional);
                let bracket = spaces(s, optional);
                if s[bracket..].starts_with('[')
                    && paragraph_breaks(&s[end..bracket]) == 0
                    && group_end(s, bracket).is_none()
                {
                    // A blank line ends the search for the bracket that closes an option.
                    result.paragraphs.add(true);
                }
                if !prose_command(name) {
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
            '\n' if blank_line(s, at) => {
                let nested = result.balance > 0 || start < options_end;
                result.paragraphs.add(nested);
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

/// Letters of a script other than Latin. Its punctuation is not ASCII either.
fn other_script(c: char) -> bool {
    c.is_alphabetic()
        && matches!(u32::from(c),
            0x370..=0x1cff | 0x1f00..=0x1fff | 0x2d30..=0x2dff | 0x3040..=0xa71f
                | 0xa800..=0xabff | 0xac00..=0xd7ff | 0xf900..=0xfaff | 0xfb1d..=0xfdff
                | 0xfe70..=0xfefc | 0x20000..=0x3ffff)
}

/// Punctuation, digits, vowel signs and joiners that come with those scripts.
fn script_symbol(c: char) -> bool {
    matches!(c, '«' | '»' | '·')
        || matches!(u32::from(c),
            0x300..=0x1cff | 0x200c..=0x200f | 0x2010..=0x2027 | 0x2030..=0x205e
                | 0x3000..=0x30ff | 0xa800..=0xabff | 0xfe10..=0xfe4f | 0xff00..=0xffef)
}

/// What no replacement may do, whatever was asked for.
fn check_text(original: &str, replacement: &str) -> Result<(), &'static str> {
    if character_escapes(original).ne(character_escapes(replacement)) {
        return Err("A TeX character escape changed.");
    }
    if replacement.trim().is_empty()
        || replacement
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        return Err("The text is blank or contains a control character.");
    }
    // pdfLaTeX's default font encoding has no guillemets or low quotes, and a
    // symbol the passage lacks can also be a marker copied from the request. Text in another
    // script needs another engine anyway, and its own punctuation.
    let script = replacement
        .chars()
        .any(|c| other_script(c) && !original.contains(c));
    if replacement.chars().any(|c| {
        !c.is_ascii()
            && !c.is_alphabetic()
            && !matches!(c, '¿' | '¡')
            && !(script && script_symbol(c))
            && !original.contains(c)
    }) {
        return Err("The text adds a symbol the passage does not have.");
    }
    Ok(())
}

/// Whether `text` has a letter or a digit outside the names of its commands.
fn says(text: &str) -> bool {
    let mut at = 0;
    while let Some(ch) = text[at..].chars().next() {
        match ch {
            '\\' => at = command(text, at).1,
            _ if ch.is_alphanumeric() => return true,
            _ => at += ch.len_utf8(),
        }
    }
    false
}

/// Whether each saved highlight of `old` still marks a passage in `new`. What it says cannot be
/// checked, only that it was not left out or cut to a word or two: a fifth of the bytes is
/// less than a translation or a shorter wording needs.
fn check_passages(old: &Features, new: &Features) -> Result<(), &'static str> {
    for (mark, passage) in &old.passages {
        let Some(passage) = passage else { continue };
        let rewritten = new.passages.iter().find(|(found, _)| found == mark);
        let Some(rewritten) = rewritten.and_then(|(_, passage)| *passage) else {
            return Err("A \\PaperTokPassage mark lost the braces with its text.");
        };
        if (says(passage) && !says(rewritten)) || rewritten.trim().len() * 5 < passage.trim().len()
        {
            return Err("A \\PaperTokPassage mark lost most of its text.");
        }
    }
    Ok(())
}

/// Whether the new text of a whole argument, such as a caption or a title, has no paragraph
/// break or heading that `original` lacks: LaTeX stops at them there.
pub(crate) fn check_argument(original: &str, rewritten: &str) -> Result<(), &'static str> {
    let original = original.replace("\r\n", "\n");
    let rewritten = rewritten.replace("\r\n", "\n");
    let old = features(&original).ok_or("Cannot parse the original LaTeX.")?;
    let new = features(&rewritten).ok_or("Cannot parse the rewritten LaTeX.")?;
    if new.paragraphs.all > old.paragraphs.all || new.headings.all > old.headings.all {
        return Err("A caption, title or similar argument got a paragraph break or heading.");
    }
    Ok(())
}

/// Whether `translated` changes only the prose of `original`.
pub(crate) fn check_translation(original: &str, translated: &str) -> Result<(), &'static str> {
    let original = original.replace("\r\n", "\n");
    let translated = translated.replace("\r\n", "\n");
    let (original, translated) = (original.as_str(), translated.as_str());
    check_text(original, translated)?;
    if paragraph_breaks(original) != paragraph_breaks(translated) {
        return Err("The number of paragraph breaks changed.");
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
    check_passages(&old, &new)
}

/// Commands a rewrite may add or drop: the headings and formatting of prose.
fn free_command(name: &str) -> bool {
    prose_command(name)
        && !matches!(
            name,
            "part" | "chapter" | "item" | "maketitle" | "appendix" | "newpage" | "clearpage"
        )
}

/// References that may repeat. A label or a saved highlight exists exactly once.
fn repeatable(invariant: &str) -> bool {
    let name = command(invariant, 0).0;
    citation(name)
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
        )
}

/// Whether `rewritten` keeps what a rewrite of `original` cannot decide. Its prose, paragraphs,
/// headings and formatting are free. Each formula, citation and reference stays, in any order
/// and number, and no other appears; labels, files, highlights and structure stay as they are.
pub(crate) fn check_rewrite(original: &str, rewritten: &str) -> Result<(), &'static str> {
    let original = original.replace("\r\n", "\n");
    let rewritten = rewritten.replace("\r\n", "\n");
    let (original, rewritten) = (original.as_str(), rewritten.as_str());
    check_text(original, rewritten)?;
    // A paragraph can become much shorter, but one that all but disappears was cut off.
    if (original.len() >= 200 && rewritten.len() < original.len() / 10)
        || rewritten.len() > original.len().max(200) * 4
    {
        return Err("The text is too short or too long.");
    }
    let old = features(original).ok_or("Cannot parse the original LaTeX.")?;
    let new = features(rewritten).ok_or("Cannot parse the rewritten LaTeX.")?;
    let distinct = |items: &[&str]| {
        items
            .iter()
            .map(|&item| item.to_owned())
            .collect::<BTreeSet<_>>()
    };
    if distinct(&old.math) != distinct(&new.math) {
        return Err("A formula was added, changed or dropped.");
    }
    let invariants = |items: &[&'_ str]| -> (BTreeSet<String>, Vec<String>) {
        let (repeatable, unique): (Vec<&str>, Vec<&str>) =
            items.iter().copied().partition(|item| repeatable(item));
        (
            distinct(&repeatable),
            unique.into_iter().map(str::to_owned).collect(),
        )
    };
    if invariants(&old.invariants) != invariants(&new.invariants) {
        return Err(
            "A citation, reference, label, link, file or annotation was added, changed or dropped.",
        );
    }
    if old.identifiers.iter().collect::<BTreeSet<_>>()
        != new.identifiers.iter().collect::<BTreeSet<_>>()
    {
        return Err("A LaTeX command identifier changed.");
    }
    if !distinct(&new.comments).is_subset(&distinct(&old.comments))
        || (!old.ends_in_comment && new.ends_in_comment)
    {
        return Err("A LaTeX comment changed.");
    }
    let structure = |commands: &[&str]| {
        commands
            .iter()
            .filter(|name| !free_command(name))
            .map(|&name| name.to_owned())
            .collect::<BTreeSet<_>>()
    };
    if structure(&old.commands) != structure(&new.commands) {
        return Err("A LaTeX command other than headings and formatting changed.");
    }
    if old.environments != new.environments {
        return Err("The environment sequence changed.");
    }
    if old.special[..4] != new.special[..4] {
        return Err("The number of unescaped &, #, _ or ^ characters changed.");
    }
    // A new bracket can become the option of the command before it.
    if new.special[4] > old.special[4] || new.special[5] > old.special[5] {
        return Err("An unescaped [ or ] was added.");
    }
    if old.balance != new.balance || (old.minimum == 0 && new.minimum < 0) {
        return Err("Brace balance changed.");
    }
    if new.paragraphs.nested > old.paragraphs.nested || new.headings.nested > old.headings.nested {
        return Err("A paragraph break or heading was added inside an argument.");
    }
    check_passages(&old, &new)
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
        // The agent is told which paragraphs stayed in the original.
        let mut at = to - s[from..to].trim_start().len();
        let mut blank = true;
        for line in text.split_inclusive('\n') {
            if !line.trim().is_empty() {
                let end = at + line.trim_end().len();
                match out.frozen.last_mut().filter(|_| !blank) {
                    Some(paragraph) => paragraph.end = end,
                    None => out.frozen.push(at..end),
                }
            }
            blank = line.trim().is_empty();
            at += line.len();
        }
    } else if f.word {
        let start = to - s[from..to].trim_start().len();
        out.units.push(Unit {
            start,
            end: start + text.len(),
            followed_by: followed_by.map(Block::context),
            argument: false,
        });
    }
    Some(())
}

/// `add_unit` for the inside of a command's argument.
fn add_argument(out: &mut Scan<'_>, s: &str, from: usize, to: usize) -> Option<()> {
    let first = out.units.len();
    add_unit(out, s, from, to, None)?;
    out.units[first..]
        .iter_mut()
        .for_each(|unit| unit.argument = true);
    Some(())
}

#[derive(Default)]
pub(crate) struct Scan<'a> {
    /// The paragraphs with prose that cannot be replaced safely.
    pub(super) frozen: Vec<std::ops::Range<usize>>,
    /// Blocks outside every unit whose captions are prose.
    floats: Vec<std::ops::Range<usize>>,
    pub(crate) units: Vec<Unit>,
    pub(crate) includes: Vec<Include<'a>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Include<'a> {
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

fn literal_brace_end(s: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut at = open;
    while at < s.len() {
        match s.as_bytes()[at] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(at + 1);
                }
            }
            b'\n' if blank_line(s, at + 1) => return None,
            _ => {}
        }
        at += 1;
    }
    None
}

fn inline_literal_end(s: &str, at: usize, allow_spaces_before_brace: bool) -> usize {
    let brace = if allow_spaces_before_brace {
        spaces(s, at)
    } else {
        at
    };
    let next = if s.as_bytes().get(brace) == Some(&b'{') {
        literal_brace_end(s, brace)
    } else {
        verb_end(s, at)
    };
    next.unwrap_or_else(|| line_end(s, at))
}

fn document_definition_end(s: &str, name: &str, after: usize) -> Option<usize> {
    let mut at = spaces(s, after);
    let rest = if name.ends_with("DocumentCommand") {
        at = if s.as_bytes().get(at) == Some(&b'\\') {
            command(s, at).1
        } else {
            argument(s, at)?.1
        };
        2
    } else {
        at = argument(s, at)?.1;
        3
    };
    for _ in 0..rest {
        let open = spaces(s, at);
        if s.as_bytes().get(open) != Some(&b'{') {
            return None;
        }
        at = balanced_end(s, open, true)?;
    }
    Some(at)
}

/// Skip a literal environment, verbatim command, discarded conditional branch, URL or definition
/// when scanning for captions or headings.
fn skip_non_executed(s: &str, name: &str, end: usize) -> Option<usize> {
    match name {
        "begin" => {
            let (env, after) = environment(s, end)?;
            if literal_environment(env) {
                Some(environment_end(s, after, env).unwrap_or(after))
            } else {
                Some(after)
            }
        }
        "iffalse" | "ExplSyntaxOn" => Some(command_end(s, name, end).unwrap_or(end)),
        "verb" => Some(command_end(s, name, end).unwrap_or_else(|| line_end(s, end))),
        "lstinline" | "Verb" => Some(inline_literal_end(s, options(s, end), false)),
        "SaveVerb" => {
            let Some((_, after_name)) = argument(s, options(s, end)) else {
                return Some(end);
            };
            Some(inline_literal_end(s, after_name, false))
        }
        "mintinline" => {
            let Some((_, after_lang)) = argument(s, options(s, end)) else {
                return Some(end);
            };
            Some(inline_literal_end(s, after_lang, true))
        }
        "url" | "href" | "nolinkurl" => Some(url_end(s, end).unwrap_or(end)),
        "string" => {
            let next = spaces(s, end);
            (paragraph_breaks(&s[end..next]) == 0 && s[next..].starts_with('\\'))
                .then(|| command(s, next).1)
        }
        "detokenize" => Some(argument(s, end).map_or(end, |(_, close)| close)),
        "let"
        | "futurelet"
        | "def"
        | "gdef"
        | "edef"
        | "xdef"
        | "newcommand"
        | "renewcommand"
        | "providecommand"
        | "DeclareRobustCommand"
        | "newenvironment"
        | "renewenvironment" => Some(command_end(s, name, end).unwrap_or(end)),
        "NewDocumentCommand"
        | "RenewDocumentCommand"
        | "ProvideDocumentCommand"
        | "DeclareDocumentCommand"
        | "NewDocumentEnvironment"
        | "RenewDocumentEnvironment"
        | "ProvideDocumentEnvironment"
        | "DeclareDocumentEnvironment" => {
            Some(document_definition_end(s, name, end).unwrap_or(end))
        }
        _ => None,
    }
}

impl Scan<'_> {
    /// The prose of `content`, this scan's text, in its order: the units, with the captions of
    /// the blocks outside them, and the paragraphs that stay as they are.
    pub(super) fn prose(&self, content: &str) -> (Vec<Unit>, Vec<std::ops::Range<usize>>) {
        let mut found = Scan {
            units: self.units.clone(),
            frozen: self.frozen.clone(),
            ..Scan::default()
        };
        for float in &self.floats {
            let block = &content[..float.end];
            let mut at = float.start;
            while let Some(offset) = block[at..].find(['\\', '%']) {
                at += offset;
                if block.as_bytes()[at] == b'%' {
                    at = line_end(block, at);
                    continue;
                }
                let (name, mut end) = command(block, at);
                at = end;
                if let Some(next) = skip_non_executed(block, name, end) {
                    at = next;
                    continue;
                }
                if !caption(name) {
                    continue;
                }
                if name == "captionof" {
                    let Some((_, kind)) = argument(block, end) else {
                        continue;
                    };
                    end = kind;
                }
                let Some((open, close)) = argument(block, options(block, end)) else {
                    continue;
                };
                at = close;
                // A caption whose LaTeX cannot be read stays as it is, like any other.
                if add_argument(&mut found, content, open + 1, close - 1).is_none() {
                    found.frozen.push(open + 1..close - 1);
                }
            }
        }
        found.units.sort_unstable_by_key(|unit| unit.start);
        found
            .frozen
            .sort_unstable_by_key(|paragraph| paragraph.start);
        (found.units, found.frozen)
    }
}

/// The title and the section headings of `content`, in order.
pub(super) fn headings(content: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(offset) = content[at..].find(['\\', '%']) {
        at += offset;
        if content.as_bytes()[at] == b'%' {
            at = line_end(content, at);
            continue;
        }
        let (name, end) = command(content, at);
        at = end;
        if name == "endinput"
            || (name == "end"
                && environment(content, end).is_some_and(|(env, _)| env == "document"))
        {
            break;
        }
        if let Some(next) = skip_non_executed(content, name, end) {
            at = next;
            continue;
        }
        if matches!(
            name,
            "title" | "part" | "chapter" | "section" | "subsection" | "subsubsection"
        ) {
            if let Some((open, end)) = argument(content, options(content, end)) {
                found.push(content[open + 1..end - 1].trim());
                at = end;
            }
        }
    }
    found
}

// Discover inputs at the same boundaries as prose. A partial scan cannot
// establish either the text to translate or the files that belong to it.
pub(crate) fn scan(content: &str) -> Option<Scan<'_>> {
    let mut unresolved = false;
    let mut out = Scan::default();
    let mut front_matter = Scan::default();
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
                        let frozen = out.frozen.len();
                        add_argument(&mut out, content, open + 1, end - 1)?;
                        if !document {
                            front_matter.units.extend_from_slice(&out.units[before..]);
                            front_matter.frozen.extend_from_slice(&out.frozen[frozen..]);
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
                                return (document && !unresolved).then_some(out);
                            }
                            if document {
                                return None;
                            }
                            // A file without a document opener is a body fragment.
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
                            if matches!(kind, Block::Figure | Block::Table | Block::Code) {
                                out.floats.push(start..at);
                            }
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
                        } else if caption(name) {
                            out.floats.push(start..at);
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

    fn units(content: &str) -> Vec<Unit> {
        scan(content).unwrap().units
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
        assert_eq!(scan(paper).unwrap().frozen.len(), 2);
    }

    #[test]
    fn grouped_assignments_do_not_parse_the_assigned_control_sequence() {
        let paper = "{\\let\\oldbegin=\\begin Some words.}\n\nAfter.";
        assert_eq!(texts(paper), ["After."]);
        assert_eq!(scan(paper).unwrap().frozen.len(), 1);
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
                assert!(check_translation(&paragraph, &paragraph.replace("%20", "%21")).is_err());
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
        assert_eq!(scan(paper).unwrap().frozen.len(), 0);

        // A nested conditional's \else belongs to that conditional.
        let nested = r"Before \iffalse \ifnum 1=2 a \else b \fi Dead \fi After";
        assert_eq!(texts(nested), ["Before", "After"]);
        let grouped = "{\\small\\iffalse Dead }\\else Live words.\\fi}\n\nAfter.";
        // A discarded brace leaves the group unreadable: it is counted, not lost.
        assert_eq!(texts(grouped), ["After."]);
        assert_eq!(scan(grouped).unwrap().frozen.len(), 1);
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
        assert_eq!(scan(paper).unwrap().frozen.len(), 3);
    }

    #[test]
    fn a_frozen_title_before_the_body_is_counted_once() {
        let paper = "\\title{A study\\thanks{Funded by a grant.}}\n\\begin{document}\nBody words.\n\\end{document}";
        assert_eq!(texts(paper), ["Body words."]);
        assert_eq!(scan(paper).unwrap().frozen.len(), 1);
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
                assert_eq!(scan(&paper).unwrap().frozen.len(), 0);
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
            assert_eq!(scan(&paper).unwrap().frozen.len(), 0);
        }
    }

    #[test]
    fn translations_preserve_blank_lines_even_inside_arguments() {
        for bad in ["Preface\n\nWords.", "Words.\r\n \t\r\nNote."] {
            assert!(check_translation("Words.", bad).is_err());
        }
        assert!(check_translation(r"\emph{Two words}", "\\emph{Dos\n\npalabras}").is_err());
        assert!(check_translation("Two\n\nwords", "Dos\npalabras").is_err());
        assert!(check_translation("Two\n\nwords", "Dos\r\n\r\npalabras").is_ok());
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
            assert!(check_translation(paragraph, paragraph).is_ok());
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
        assert!(check_translation(paragraph, "[Resultado principal] Unas palabras.").is_ok());
        for bad in [
            "Resultado principal.",
            "[Resultado principal.",
            "Resultado principal]",
        ] {
            assert!(check_translation(paragraph, bad).is_err());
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
        assert!(check_translation(r"my\_var", "mi_var").is_err());
        assert!(check_translation(r"my\^var", "mi^var").is_err());
        assert!(check_translation("Text ^ a ^ b", "Texto ^^5cinput").is_err());
        assert!(check_translation("Text ^^41", "Texto ^^5cinput").is_err());
        assert!(check_translation("Text ^^41", "Texto ^^41").is_ok());
        assert!(check_translation(r"Text $x_i^2$ \_ \^", r"Texto $x_i^2$ \_ \^").is_ok());
    }

    #[test]
    fn validation_accepts_both_line_endings_in_protected_text() {
        let lf = "Text $a\n+b$ \\cite[see\nhere]{key} % note\nmore.";
        let crlf = lf.replace('\n', "\r\n");
        assert!(check_translation(&crlf, lf).is_ok());
        assert!(check_translation(lf, &crlf).is_ok());
        assert!(check_translation(&crlf, &lf.replace("note", "other")).is_err());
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
            }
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
        assert_eq!(check_translation(original, good), Ok(()));
        for bad in [
            good.replace("opt", "otro"),
            good.replace("id", "new id"),
            good.replace("key", "id"),
            good.replace("[opt]", "{opt}"),
        ] {
            assert!(check_translation(original, &bad).is_err(), "{bad}");
        }
        assert!(check_translation(r"\outer{see \inner{abc}}", r"\outer{ver \inner{xyz}}").is_err());
        assert!(check_translation(r"\first{id}\second{key}", r"\first{key}\second{id}").is_err());
    }

    #[test]
    fn comments_are_opaque_and_must_survive_translation() {
        let original = "Before \\% here.%\n% } $ \\caption{ & #\nAfter. % note";
        let good = "Antes \\% aquí.%\n% } $ \\caption{ & #\nDespués. % note";
        assert_eq!(texts(original), [original]);
        assert_eq!(check_translation(original, good), Ok(()));
        assert!(check_translation(original, &good.replace("note", "nota")).is_err());
        assert!(check_translation(original, &good.replace("%\n", "\n")).is_err());
        assert!(check_translation(original, &good.replace("% }", "% {")).is_err());
        // A trailing comment could swallow the next frozen block on this line.
        assert!(check_translation("Text % note\nmore", "Texto más % note").is_err());
        assert!(check_translation("Text % one\nmore % two", "Texto % two\nmás % one").is_ok());
        assert!(scan("% only comments\n% } $ \\cite{a}\n\n$x$ % more words")
            .unwrap()
            .units
            .is_empty());
        let nested = "Text \\footnote{A % } \\caption{words}\nnote.} and $a % } $\n + b$.";
        assert_eq!(texts(nested), [nested]);
        assert!(check_translation(nested, &nested.replace("words", "texto")).is_err());
    }

    #[test]
    fn labels_do_not_hide_headings_or_prose() {
        let text = r"\section{Title}\label{sec:x} Some prose.";
        assert_eq!(texts(text), [r"\section{Title}", "Some prose."]);
        let nested = r"\section{Title\label{sec:x}} Some prose.";
        assert_eq!(texts(nested), [nested]);
        assert_eq!(
            check_translation(nested, r"\section{Título\label{sec:x}} Algo más."),
            Ok(())
        );
        assert!(check_translation(text, &text.replace("sec:x", "sec:y")).is_err());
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
    }

    #[test]
    fn percent_encoded_urls_do_not_hide_the_rest_of_the_line() {
        let link = r"\href{https://example.org/a%20b}{the link}";
        let image = r"\includegraphics{photo}";
        let content = format!("Follow {link}. {image} More text.");
        assert_eq!(
            texts(&content),
            [format!("Follow {link}."), "More text.".into()]
        );
        assert!(check_translation(link, &link.replace("the link", "el enlace")).is_ok());
        assert!(check_translation(link, &link.replace("%20", "%21")).is_err());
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
        assert!(check_translation(text, &text.replace("a \\", "c \\")).is_err());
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
        assert!(check_translation(
            r"See \cites{one}[p. 2]{two}",
            r"Ver \cites{one}[p. 2]{three}"
        )
        .is_err());
        assert!(check_translation(r"See \cites{one}{two}", r"Ver \cites{one}{two}").is_ok());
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
            check_translation(
                r"See $x$ and \(y\), \citep[see][p. 5]{a,b}, \href{url}{here} and \PaperTokPassage{abc}{this} \%.",
                r"Ver \(y\) y $x$, \PaperTokPassage{abc}{esto} y \href{url}{aquí}, \citep[see][p. 5]{a,b} \,.",
            ),
            Ok(())
        );
        assert!(check_translation("Text\nwith\ttabs", "Más\ncon\ttab").is_ok());
    }

    #[test]
    fn rejects_changed_math() {
        for altered in [
            r"$x$ \(z\)",
            r"$x$ $x$ \(y\)",
            r"$x$ \(y",
            r"$x$ \(y\) $$z$$",
        ] {
            assert!(check_translation(r"$x$ \(y\)", altered).is_err());
        }
    }

    #[test]
    fn rejects_symbols_the_passage_does_not_have() {
        for added in ["«Hola»", "„Hallo“", "Hola\n⟨equation⟩", "5 €"] {
            assert!(check_translation("Hello", added).is_err(), "{added}");
        }
        assert!(check_translation("«Hello» costs 5 €", "«Hola» cuesta 5 €").is_ok());
        assert!(check_translation("Is it 1st? Yes!", "¿Es el 1.º? ¡Sí!").is_ok());
    }

    #[test]
    fn rejects_changed_citations_and_references() {
        assert!(check_translation(r"See \cite{abc}", "Ver").is_err());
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
                check_translation(&before, &before.replace("one", "two")).is_err(),
                "{cmd}"
            );
            if cmd != "footnotemark" {
                assert!(
                    check_translation(&before, &before.replace("key", "changed")).is_err(),
                    "{cmd}"
                );
            }
        }
        assert!(check_translation(r"\cite{a}\cite{b}", r"\cite{a}\cite{a}").is_err());
    }

    #[test]
    fn rejects_changed_mark_token() {
        assert!(
            check_translation(r"\PaperTokPassage{a}{text}", r"\PaperTokPassage{b}{texto}").is_err()
        );
    }

    #[test]
    fn rejects_renamed_or_repeated_commands() {
        assert!(check_translation(r"\emph{Some}", r"\textit{Algo}").is_err());
        assert!(check_translation(r"\emph{Some}", r"\emph{\emph{Algo}}").is_err());
    }

    #[test]
    fn rejects_changed_environment_sequence() {
        assert!(check_translation(
            r"\begin{a}\begin{b}\end{b}\end{a}",
            r"\begin{b}\begin{a}\end{a}\end{b}"
        )
        .is_err());
    }

    #[test]
    fn rejects_bare_special_characters() {
        for symbol in ["%", "&", "#"] {
            assert!(
                check_translation(&format!(r"One \{symbol}"), &format!("Uno {symbol}")).is_err()
            );
            assert!(check_translation("One", &format!(r"Uno \\{symbol}")).is_err());
        }
    }

    #[test]
    fn rejects_broken_braces() {
        assert!(check_translation("Text {here}", "Texto {aquí").is_err());
        assert!(check_translation("Text {here}", "Texto }aquí{").is_err());
        assert!(check_translation(r"Text \{", r"Texto \{").is_ok());
    }

    #[test]
    fn rejects_blank_or_control_characters() {
        for text in ["  \t\n", "a\0b", "a\rb", "a\u{85}b"] {
            assert!(check_translation("Some text", text).is_err());
        }
    }

    #[test]
    fn rejects_extreme_lengths_only_for_long_sources() {
        let original = "é".repeat(100);
        for size in [59, 801] {
            assert!(check_translation(&original, &"a".repeat(size)).is_err());
        }
        for size in [60, 800] {
            assert!(check_translation(&original, &"a".repeat(size)).is_ok());
        }
        assert!(check_translation(&"a".repeat(199), "Short").is_ok());
    }

    #[test]
    fn a_translation_into_another_script_brings_its_punctuation() {
        for translated in [
            "これは「重要」です。",
            "这很重要，而且（通常）很快。",
            "هل هذا مهم؟ نعم، جدًا.",
            "यह हिन्दी में है।",
            "Это «важно» — очень…",
        ] {
            assert_eq!(
                check_translation("This matters (a lot).", translated),
                Ok(())
            );
        }
        // A marker of the request is no punctuation of any script.
        for marked in ["これは⟨equation⟩です。", "Это ⟪M0⟫ важно"] {
            assert!(check_translation("This matters.", marked).is_err());
        }
        // An original with a Greek letter is still a Latin text.
        assert!(check_translation("The α level.", "El nivel «α».").is_err());
    }

    #[test]
    fn a_rewrite_may_change_prose_paragraphs_headings_and_formatting() {
        let original = "\\section{Main results}\\label{sec:main}\nWe \\emph{clearly} find $x$ [here] and again $x$ \\citep[see][]{a}, as \\ref{b} shows. % note\n\nSecond.";
        for rewritten in [
            "\\subsection{Results}\\label{sec:main}\nAs \\ref{b} shows \\citep[see][]{a}, we find $x$.",
            "\\label{sec:main} We find $x$ \\citep[see][]{a}.\n\n\\paragraph{Note} See \\ref{b}.\n\nAgain, \\ref{b} and \\textbf{Second}.",
        ] {
            assert_eq!(check_rewrite(original, rewritten), Ok(()), "{rewritten}");
            assert!(check_translation(original, rewritten).is_err());
        }
    }

    #[test]
    fn a_rewrite_keeps_formulas_references_marks_and_structure() {
        let original = "The value $x$ \\cite{a} \\ref{b}\\label{c} \\PaperTokPassage{t}{is marked}, \\textcolor{red}{here} \\foo.";
        assert_eq!(check_rewrite(original, original), Ok(()));
        for (from, to) in [
            ("$x$", "$y$"),
            ("$x$", ""),
            ("$x$", "$x$ and $z$"),
            ("\\cite{a}", ""),
            ("\\cite{a}", "\\cite{a,b}"),
            ("\\ref{b}", "\\ref{z}"),
            ("\\label{c}", ""),
            ("\\label{c}", "\\label{c}\\label{c}"),
            ("\\PaperTokPassage{t}{is marked}", "is marked"),
            ("{red}", "{blue}"),
            ("\\foo", "\\bar"),
            ("\\foo", "\\foo \\item More"),
            ("The value", "The value % hidden"),
            ("The value", "The value {"),
            ("The value", "The value & more"),
            ("The value", "The value [more]"),
            ("The value", "\\begin{quote}The\\end{quote} value"),
            ("The value", "$$x$$ The value"),
            ("The value", "⟨the⟩ value"),
        ] {
            let rewritten = original.replacen(from, to, 1);
            assert!(check_rewrite(original, &rewritten).is_err(), "{rewritten}");
        }
    }

    #[test]
    fn a_marked_passage_can_be_reworded_but_not_emptied() {
        let original = "We see \\PaperTokPassage{t}{a rather long observation about \\emph{all} the layers} here.";
        let with = |passage: &str| format!("We see \\PaperTokPassage{{t}}{passage} here.");
        for passage in [
            "{that \\emph{all} layers agree}",
            "{\\emph{every} layer}",
            "{在\\emph{所有}层上的观察}",
        ] {
            assert_eq!(check_rewrite(original, &with(passage)), Ok(()), "{passage}");
        }
        for passage in [
            "{}",
            "{ }",
            "{\\emph{}}",
            "{\\emph{.}, --- !!! ... ???}",
            "{\\emph{a}}",
            " a rather long observation about \\emph{all} the layers",
        ] {
            for check in [check_rewrite, check_translation] {
                assert!(check(original, &with(passage)).is_err(), "{passage}");
            }
        }
        // A short passage can become shorter, and one without words stays as it was.
        let short = "It is \\PaperTokPassage{t}{very good} and \\PaperTokPassage{u}{$x$}.";
        assert_eq!(
            check_rewrite(short, &short.replace("very good", "ok")),
            Ok(())
        );
    }

    #[test]
    fn a_rewrite_adds_no_paragraph_or_heading_inside_an_argument() {
        let original = "Some \\emph{words here} and \\citep[see][]{a} {a group} of more words.";
        for (from, to) in [
            ("words here", "words\n\nhere"),
            ("words here", "words\n \t\nhere"),
            ("words here", "words % a comment\n\nhere"),
            ("words here", "words\\par here"),
            ("words here", "\\section{Words} here"),
            ("a group", "a\n\ngroup"),
        ] {
            let rewritten = original.replace(from, to);
            assert!(check_rewrite(original, &rewritten).is_err(), "{rewritten}");
        }
        let free = original.replace("Some ", "\\section{Title}\n\nSome\\par\n\n");
        assert_eq!(check_rewrite(original, &free), Ok(()));
        // What the paper already has inside braces stays allowed.
        let nested = "{Some words.\n\nMore words.}";
        assert_eq!(check_rewrite(nested, "{Words.\n\nMore.}"), Ok(()));
        assert!(check_rewrite(nested, "{Words.\n\nMore.\n\nAnd more.}").is_err());

        // An optional argument, with and without the bracket that closes it in reach.
        let option = "\\section[Short title]{Long title} Text.";
        for bad in [
            "\\section[Short\n\ntitle]{Long title} Text.",
            "\\section[Short\\par title]{Long title} Text.",
        ] {
            assert!(check_rewrite(option, bad).is_err(), "{bad}");
        }
        assert_eq!(
            check_rewrite(option, "\\section[Title]{Title} Text."),
            Ok(())
        );
    }

    #[test]
    fn a_whole_argument_gets_no_paragraph_or_heading() {
        for bad in ["One.\n\nTwo.", "One.\\par Two.", "\\section{One} Two."] {
            assert!(check_argument("One and two.", bad).is_err(), "{bad}");
        }
        assert_eq!(check_argument("One and two.", "One,\ntwo."), Ok(()));
        assert_eq!(check_argument("One.\n\nTwo.", "One.\r\n\r\n2."), Ok(()));
        let content = "\\title{A title}\n\\begin{document}\nText.\n\\begin{figure}\\caption{A caption}\\end{figure}\n\\end{document}";
        let (units, _) = scan(content).unwrap().prose(content);
        let whole: Vec<_> = units.iter().map(|unit| unit.argument).collect();
        assert_eq!(whole, [true, false, true]);
    }

    #[test]
    fn a_rewrite_that_was_cut_off_is_refused() {
        let original = "Some words of a paragraph. ".repeat(20);
        assert!(check_rewrite(&original, "Some words.").is_err());
        assert!(check_rewrite(&original, &"Some words. ".repeat(5)).is_ok());
        assert!(check_rewrite(&original, &original.repeat(5)).is_err());
        assert!(check_rewrite("Short.", &"Longer. ".repeat(50)).is_ok());
    }

    #[test]
    fn captions_join_the_prose_and_the_rest_of_their_block_stays() {
        let content = "Before.\n\\begin{figure}\\includegraphics{a}\n% \\caption{Not this one}\n\\caption[Short one]{A long caption with $x$.\\label{f}}\\end{figure}\n{\\tiny\\verb|a| frozen words}\n\\begin{table}\\captionof{table}{Table caption}\\begin{tabular}{l}Cell words\\end{tabular}\\end{table}\nAfter.";
        let scanned = scan(content).unwrap();
        assert_eq!(texts(content), ["Before.", "After."]);
        let (units, frozen) = scanned.prose(content);
        let prose: Vec<_> = units.iter().map(|u| &content[u.start..u.end]).collect();
        assert_eq!(
            prose,
            [
                "Before.",
                "A long caption with $x$.\\label{f}",
                "Table caption",
                "After."
            ]
        );
        let frozen: Vec<_> = frozen.into_iter().map(|range| &content[range]).collect();
        assert_eq!(frozen, ["{\\tiny\\verb|a| frozen words}"]);
    }

    #[test]
    fn headings_are_listed_in_order_without_commented_ones() {
        let content = "\\title[Short]{The title}\n% \\section{Old}\n\\section*{First}\\label{a} Text.\n\\subsection{Inner \\emph{one}}";
        assert_eq!(
            headings(content),
            ["The title", "First", "Inner \\emph{one}"]
        );
    }

    #[test]
    fn captions_ignore_literal_environments_and_non_executed_regions() {
        for env in [
            "verbatim",
            "verbatim*",
            "Verbatim",
            "lstlisting",
            "minted",
            "alltt",
            "comment",
            "filecontents*",
        ] {
            let content = format!(
                "Before.\n\\begin{{figure}}\n\\begin{{{env}}}\n\\caption{{Literal example}}\n\\end{{{env}}}\n\\caption{{Real figure caption.}}\n\\end{{figure}}\nAfter."
            );
            let (units, frozen) = scan(&content).expect(env).prose(&content);
            let prose: Vec<_> = units.iter().map(|u| &content[u.start..u.end]).collect();
            assert_eq!(
                prose,
                ["Before.", "Real figure caption.", "After."],
                "{env}"
            );
            assert!(frozen.is_empty(), "{env}");
        }

        let multiline_listing = concat!(
            "\\begin{algorithm}\n",
            "\\begin{lstlisting}[language=TeX]\n",
            "print(\"\\end{lstlisting}\")\n",
            "\\caption{Quoted listing caption}\n",
            "\\end{lstlisting}\n",
            "\\caption{Real algorithm caption.}\n",
            "\\end{algorithm}"
        );
        let (units, _) = scan(multiline_listing).unwrap().prose(multiline_listing);
        let prose: Vec<_> = units
            .iter()
            .map(|u| &multiline_listing[u.start..u.end])
            .collect();
        assert_eq!(prose, ["Real algorithm caption."]);

        let inline_and_conditionals = concat!(
            "\\begin{table}\n",
            "\\verb|\\caption{Verb fake}| ",
            "\\lstinline|\\caption{Inline fake}| ",
            "\\lstinline{\\caption{Braced fake}} ",
            "\\Verb[fontsize=\\small]|\\caption{FancyVerb fake}| ",
            "\\Verb{\\caption{Braced Verb fake}} ",
            "\\Verb{50%} \\caption{After braced Verb.}\n",
            "\\SaveVerb{saved}|\\caption{Saved bar fake}| ",
            "\\SaveVerb{braced}{\\caption{Saved braced fake}} ",
            "\\SaveVerb{ok}{code} \\caption{After braced SaveVerb.}\n",
            "\\mintinline{latex}{\\caption{Minted fake}} ",
            "\\mintinline[breaklines]{latex}|\\caption{Minted bar fake}|\n",
            "\\parbox{5cm}{\\mintinline{c}{\"%d\"}\n",
            "\\caption{After percent mintinline.}}\n",
            "\\parbox{5cm}{\\lstinline[language=C]{\"%d\"}\n",
            "\\caption{After percent lstinline.}}\n",
            "\\parbox{5cm}{\\url{https://a.b/a\\_b%20c}\n",
            "\\caption{After escaped URL.}}\n",
            "\\verb|50% \\begin{verbatim}| ",
            "\\url{https://example.org/a%20b} \\caption{After URL.}\n",
            "\\href{https://example.org/a%20b}{link} \\caption{After href.}\n",
            "\\nolinkurl{https://example.org/a%20b} \\caption{After nolinkurl.}\n",
            "\\iffalse \\caption{Dead branch} \\else \\caption{Live branch.} \\fi\n",
            "\\iffalse \\caption{Discarded branch} \\fi\n",
            "\\ExplSyntaxOn \\caption{Expl fake} \\ExplSyntaxOff\n",
            "\\def\\template{\\caption{Macro body}}\n",
            "\\newcommand{\\other}[1]{\\caption{#1}}\n",
            "\\newenvironment{wrapped}{\\begin{center}}{\\caption{Env fake}\\end{center}}\n",
            "\\let\\oldcaption\\caption \\futurelet\\next\\inspect\\caption\n",
            "\\texttt{\\string\\caption{Stringified} \\string \\caption{Spaced} \\detokenize{\\caption{Detokenized}}}\n",
            "\\caption{Final table caption.}\n",
            "\\end{table}"
        );
        let (units, _) = scan(inline_and_conditionals)
            .unwrap()
            .prose(inline_and_conditionals);
        let prose: Vec<_> = units
            .iter()
            .map(|u| &inline_and_conditionals[u.start..u.end])
            .collect();
        assert_eq!(
            prose,
            [
                "After braced Verb.",
                "After braced SaveVerb.",
                "After percent mintinline.",
                "After percent lstinline.",
                "After escaped URL.",
                "After URL.",
                "After href.",
                "After nolinkurl.",
                "Live branch.",
                "Final table caption.",
            ]
        );

        let subfigure_content = concat!(
            "\\begin{figure}\n",
            "\\begin{subfigure}{0.5\\textwidth}\n",
            "\\begin{verbatim}\\caption{Subfigure code}\\end{verbatim}\n",
            "\\caption{Subfigure caption.}\n",
            "\\end{subfigure}\n",
            "\\caption{Main caption.}\n",
            "\\end{figure}"
        );
        let (units, _) = scan(subfigure_content).unwrap().prose(subfigure_content);
        let prose: Vec<_> = units
            .iter()
            .map(|u| &subfigure_content[u.start..u.end])
            .collect();
        assert_eq!(prose, ["Subfigure caption.", "Main caption."]);
    }

    #[test]
    fn headings_skip_literal_environments_conditionals_and_definitions() {
        let content = concat!(
            "\\makeatletter\n",
            "\\NewDocumentEnvironment{code}{m}\n",
            "{\\VerbatimEnvironment\\begin{minted}{#1}}\n",
            "{\\end{minted}}\n",
            "\\NewDocumentCommand{\\myheading}{m}{\\section{#1}}\n",
            "\\makeatother\n",
            "\\newcommand{\\mysec}[1]{\\section{#1}}\n",
            "\\title{Real title}\n",
            "\\begin{document}\n",
            "\\section{Introduction}\n",
            "\\begin{minted}{c}\n",
            "\\section{Minted code}\n",
            "\\end{minted}\n",
            "\\begin{verbatim}\n",
            "\\section{Example in code}\n",
            "\\end{verbatim}\n",
            "\\iffalse\n",
            "\\section{Cut section}\n",
            "\\else\n",
            "\\section{Active section}\n",
            "\\fi\n",
            "\\verb|\\section{Inline code}|\n",
            "\\section{Conclusion}\n",
            "\\end{document}\n",
            "\\section{Trailer section}"
        );
        assert_eq!(
            headings(content),
            ["Real title", "Introduction", "Active section", "Conclusion"]
        );
    }
}
