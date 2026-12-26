//! `\begin` and `\end`: lists, theorems, verbatim text and what else an environment adds.
use super::*;
use builder::Closer;
use figures::{Float, FloatKind, Panel};
use model::{Block, Inline, Wrap};
use sources::Role;

/// The Reader refuses blocks nested deeper than 16. A deeper list goes on as paragraphs.
const MAX_LISTS: usize = 8;
/// Steps an algorithm's line moves in at most.
const MAX_INDENT: usize = 12;
/// The name of the scope around a block of algorithm2e.
const BLOCK: &str = " block";

pub(super) enum Env {
    /// Braces, or an environment of the paper's own: only what is open in it ends with it.
    Group,
    Plain,
    Abstract,
    /// Front matter the Reader does not show.
    Hidden,
    List(List),
    /// A list set inside a paragraph (`inparaenum`).
    InlineList(i64),
    Proof {
        marked: bool,
        /// How many blocks stood before it.
        start: usize,
    },
    Float(Box<Float>),
    Panel(Box<Panel>),
    Bibliography,
    /// Its depth, and whether braces hold its blocks, as algorithm2e writes them.
    Algorithm(usize, bool),
    SubEquations,
    /// `center` in a source `reader-source.ts` wrote, where it is a figure, or the affiliations
    /// when it follows the title.
    GeneratedFigure(bool),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListKind {
    Bulleted,
    Numbered,
    Described,
    Inline,
}

pub(super) struct List {
    kind: ListKind,
    items: Vec<Vec<Block>>,
    started: bool,
    /// What goes around an item's number and how it is written, when it is not `1.`.
    style: Option<(String, char, String)>,
    counter: i64,
    /// Items whose label the source writes: the Reader's own numbers would contradict it.
    labelled: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Unknown,
    /// Its text goes on as normal blocks, after the arguments of the signature.
    Plain(&'static str),
    Document,
    Formula,
    Verbatim,
    Comment,
    FileContents,
    Tabular,
    DeluxeTable,
    Float(FloatKind),
    Panel,
    List(ListKind),
    Abstract,
    Hidden,
    Acknowledgments,
    Bibliography,
    Proof,
    Drawing,
    /// `overpic`, a picture with labels set over it.
    Overpic,
    Algorithmic,
    SubEquations,
    Appendices,
}

fn kind(name: &str) -> Kind {
    let base = name.strip_suffix('*').unwrap_or(name);
    if math::environment(base).is_some() {
        return Kind::Formula;
    }
    match base {
        "document" => Kind::Document,
        "verbatim" | "Verbatim" | "BVerbatim" | "LVerbatim" | "lstlisting" | "minted" | "alltt"
        | "verbatimtab" | "SaveVerbatim" | "Highlighting" => Kind::Verbatim,
        "comment" | "CCSXML" => Kind::Comment,
        "filecontents" => Kind::FileContents,
        "tabular" | "tabularx" | "tabulary" | "tabu" | "longtable" | "longtabu"
        | "supertabular" | "xtabular" | "mpxtabular" | "NiceTabular" | "xltabular" | "tblr" => {
            Kind::Tabular
        }
        "deluxetable" | "splitdeluxetable" => Kind::DeluxeTable,
        "figure" | "wrapfigure" | "SCfigure" | "sidewaysfigure" | "floatingfigure"
        | "marginfigure" | "teaserfigure" | "figwindow" | "wrapfloat" => {
            Kind::Float(FloatKind::Figure)
        }
        "table" | "wraptable" | "sidewaystable" | "margintable" | "SCtable" => {
            Kind::Float(FloatKind::Table)
        }
        "algorithm" | "algorithm2e" => Kind::Float(FloatKind::Algorithm),
        "listing" => Kind::Float(FloatKind::Listing),
        "subfigure" | "subtable" => Kind::Panel,
        "itemize" | "compactitem" | "asparaitem" | "list" | "trivlist" | "tasks" => {
            Kind::List(ListKind::Bulleted)
        }
        "enumerate" | "compactenum" | "asparaenum" => Kind::List(ListKind::Numbered),
        "description" | "compactdesc" | "asparadesc" | "labeling" => {
            Kind::List(ListKind::Described)
        }
        "inparaenum" | "inparaitem" => Kind::List(ListKind::Inline),
        "abstract" | "onecolabstract" => Kind::Abstract,
        "keywords" | "keyword" | "IEEEkeywords" | "icmlauthorlist" | "highlights"
        | "graphicalabstract" | "tablecomments" => Kind::Hidden,
        "acknowledgments" | "acknowledgements" | "acknowledgment" | "acknowledgement" | "ack"
        | "acks" => Kind::Acknowledgments,
        "thebibliography" | "references" => Kind::Bibliography,
        "proof" | "IEEEproof" | "pf" => Kind::Proof,
        "tikzpicture" | "axis" | "circuitikz" | "tikzcd" | "pgfpicture" | "picture" | "forest"
        | "pspicture" | "prooftree" | "quantikz" | "feynman" | "dependency" | "asy" | "xy"
        | "groupplot" | "semilogxaxis" | "semilogyaxis" | "loglogaxis" => Kind::Drawing,
        "overpic" => Kind::Overpic,
        "algorithmic" => Kind::Algorithmic,
        "subequations" => Kind::SubEquations,
        "appendices" | "appendix" => Kind::Appendices,
        "quote" | "quotation" | "verse" | "center" | "flushleft" | "flushright" | "frontmatter"
        | "titlepage" | "landscape" | "sloppypar" | "small" | "footnotesize" | "threeparttable"
        | "tablenotes" | "ThreePartTable" | "TableNotes" | "credits" | "singlespace"
        | "subfigures" | "doublespace" | "turnpage" | "widetext" | "strip" | "raggedright"
        | "scriptsize" | "large" | "samepage" | "linenumbers" | "abstracts" | "displayquote"
        | "onecolumn" | "twocolumn" | "scope" | "CJK*" | "frame" | "rotate" | "fullwidth" => {
            Kind::Plain("o")
        }
        "multicols" | "spacing" | "otherlanguage" | "turn" | "tabbing*" | "savenotes*"
        | "adjustwidth*" => Kind::Plain("m"),
        "minipage" => Kind::Plain("ooom"),
        "adjustbox" | "CJK" | "adjustwidth" | "changemargin" => {
            Kind::Plain(if base == "adjustbox" { "m" } else { "mm" })
        }
        _ => Kind::Unknown,
    }
}

/// Environments whose meaning a paper's own definition does not change.
pub(super) fn structural(name: &str) -> bool {
    !matches!(kind(name), Kind::Unknown | Kind::Plain(_) | Kind::Hidden)
}
/// Pictures the paper draws with code.
pub(super) fn drawing(name: &str) -> bool {
    kind(name) == Kind::Drawing
}
/// Environments that never stand in a table.
pub(super) fn document_level(name: &str) -> bool {
    matches!(
        kind(name),
        Kind::Float(_) | Kind::DeluxeTable | Kind::Abstract | Kind::Bibliography | Kind::Document
    )
}
/// Environments that end a formula left open.
pub(super) fn block_level(name: &str) -> bool {
    matches!(
        kind(name),
        Kind::Float(_)
            | Kind::DeluxeTable
            | Kind::Abstract
            | Kind::Bibliography
            | Kind::Proof
            | Kind::Document
            | Kind::List(_)
            | Kind::Formula
    )
}

/// The name an environment's theorem has when only its class defines it.
fn class_theorem(name: &str) -> Option<&'static str> {
    Some(match name {
        "theorem" | "thm" => "Theorem",
        "lemma" | "lem" => "Lemma",
        "proposition" | "prop" => "Proposition",
        "corollary" | "cor" => "Corollary",
        "definition" | "defn" => "Definition",
        "remark" | "rem" => "Remark",
        "example" => "Example",
        "claim" => "Claim",
        "conjecture" => "Conjecture",
        "assumption" => "Assumption",
        "property" => "Property",
        "problem" => "Problem",
        "question" => "Question",
        "exercise" => "Exercise",
        "note" => "Note",
        "case" => "Case",
        "observation" => "Observation",
        "fact" => "Fact",
        "hypothesis" => "Hypothesis",
        _ => return None,
    })
}

/// How a list's items are numbered: enumitem's `label=(\roman*)` or enumerate's `(i)`.
fn item_style(options: &str) -> Option<(String, char, String)> {
    let label = match options.find("label=") {
        Some(at) => {
            let rest = &options[at + "label=".len()..];
            let mut depth = 0usize;
            let end = rest.find(|char| {
                match char {
                    '{' => depth += 1,
                    '}' => depth = depth.saturating_sub(1),
                    ',' => return depth == 0,
                    _ => {}
                }
                false
            });
            &rest[..end.unwrap_or(rest.len())]
        }
        None if options.contains('=') => return None,
        None => options,
    };
    let plain = |text: &str| {
        let mut out = String::new();
        let mut chars = text.chars().peekable();
        while let Some(char) = chars.next() {
            match char {
                '\\' => while chars.next_if(char::is_ascii_alphabetic).is_some() {},
                '{' | '}' | '*' => {}
                char => out.push(char),
            }
        }
        out.trim().to_owned()
    };
    for (command, style) in [
        ("\\arabic", '1'),
        ("\\alph", 'a'),
        ("\\Alph", 'A'),
        ("\\roman", 'i'),
        ("\\Roman", 'I'),
    ] {
        if let Some(at) = label.find(command) {
            let after = &label[at + command.len()..];
            return Some((plain(&label[..at]), style, plain(after)));
        }
    }
    let at = label.find(['1', 'a', 'A', 'i', 'I'])?;
    let style = label[at..].chars().next()?;
    let alone = |char: Option<char>| char.is_none_or(|char| !char.is_alphanumeric());
    (alone(label[..at].chars().next_back()) && alone(label[at + 1..].chars().next()))
        .then(|| (plain(&label[..at]), style, plain(&label[at + 1..])))
}

impl Converter<'_> {
    pub(super) fn begin_environment(&mut self) -> Result<()> {
        let name = self.word()?;
        if let Some(own) = self.environments.get(name.as_str()).cloned() {
            self.begin_scope(Closer::Environment(name.as_str().into()), Env::Group);
            return self.call(&own.begin);
        }
        let base = name.strip_suffix('*').unwrap_or(&name);
        let listing = [name.as_str(), base]
            .iter()
            .find_map(|name| self.listings.get(*name).copied());
        let kind = match listing {
            Some(_) => Kind::Verbatim,
            None => kind(&name),
        };
        if !self.in_body {
            return match kind {
                Kind::Document => self.begin_document(),
                Kind::FileContents => self.file_contents(&name),
                Kind::Comment | Kind::Verbatim => {
                    self.raw_environment(&name)?;
                    Ok(())
                }
                Kind::Abstract => {
                    // Some classes take the abstract before the document begins.
                    let toks = self.tokens_to_end(&name)?;
                    let blocks = self.blocks_of(toks, false)?;
                    self.article.abstract_.extend(blocks);
                    Ok(())
                }
                _ => Ok(()),
            };
        }
        let closer = Closer::Environment(name.as_str().into());
        match kind {
            Kind::Document => {}
            Kind::Formula => self.display_formula(&name)?,
            Kind::Verbatim => {
                let text = self.raw_environment(&name)?;
                self.listing(listing.unwrap_or(0), &text)?;
            }
            Kind::Comment => {
                self.raw_environment(&name)?;
            }
            Kind::FileContents => self.file_contents(&name)?,
            Kind::Tabular => self.tabular(&name)?,
            Kind::DeluxeTable => self.deluxe_table(&name)?,
            Kind::Drawing => self.drawing(&name)?,
            Kind::Overpic => {
                let picture = self.cs("includegraphics");
                self.graphics(picture)?;
                self.tokens_to_end(&name)?;
            }
            Kind::Float(kind) => {
                self.end_paragraph()?;
                self.begin_float(kind, &name, closer)?;
            }
            Kind::Panel => {
                self.skip_arguments("ooo")?;
                self.argument()?;
                self.end_paragraph()?;
                self.begin_panel(closer)?;
            }
            Kind::List(kind) => self.begin_list(kind, &name, closer)?,
            Kind::Abstract => {
                self.skip_arguments("o")?;
                self.end_paragraph()?;
                self.begin_container(closer, Env::Abstract);
            }
            Kind::Hidden => {
                self.end_paragraph()?;
                self.begin_container(closer, Env::Hidden);
            }
            Kind::Acknowledgments => {
                self.skip_arguments("o")?;
                self.acknowledgments(&name)?;
                self.begin_scope(closer, Env::Plain);
            }
            Kind::Bibliography => {
                self.argument()?;
                self.begin_references(closer)?;
            }
            Kind::Proof => {
                let title = self.optional()?;
                let mut title = match title {
                    Some(title) => self.inline_of(title)?,
                    None => vec![Inline::Text(self.word_for_proof().into())],
                };
                title.push(Inline::Text(".".into()));
                self.end_paragraph()?;
                let start = self.out.blocks.len();
                self.begin_scope(
                    closer,
                    Env::Proof {
                        marked: false,
                        start,
                    },
                );
                self.inline(Inline::Wrapped(Wrap::Strong, title));
                self.space();
            }
            Kind::Algorithmic => {
                self.skip_arguments("o")?;
                self.end_paragraph()?;
                self.begin_scope(closer, Env::Algorithm(0, false));
            }
            Kind::SubEquations => {
                self.begin_scope(closer, Env::SubEquations);
                self.begin_subequations()?;
            }
            Kind::Appendices => {
                self.begin_scope(closer, Env::Plain);
                self.begin_appendix();
            }
            Kind::Plain(signature) => {
                self.skip_arguments(signature)?;
                self.end_paragraph()?;
                if self.generated && name == "center" {
                    let titled = std::mem::take(&mut self.after_title);
                    self.begin_pictures(closer, Env::GeneratedFigure(titled));
                } else {
                    self.begin_scope(closer, Env::Plain);
                }
            }
            Kind::Unknown => {
                if self.begin_theorem(&name, &closer)? {
                    return Ok(());
                }
                self.unknown_arguments()?;
                self.end_paragraph()?;
                self.begin_scope(closer, Env::Plain);
            }
        }
        Ok(())
    }

    /// The options of an environment PaperTok does not know. A dimension or a number in
    /// braces is an argument; braces around anything else hold text.
    fn unknown_arguments(&mut self) -> Result<()> {
        self.skip_arguments("o")?;
        while self.peek()? == Tok::Open {
            self.next()?;
            let toks = self.group()?;
            let text = self.source_text(&toks);
            let size = !text.trim().is_empty()
                && text
                    .trim_start_matches(['-', '.'])
                    .starts_with(|c: char| c.is_ascii_digit() || c == '\\')
                && text.len() < 40
                && !text.contains(' ');
            if !size {
                let mut back = vec![Tok::Open];
                back.extend(toks);
                back.push(Tok::Close);
                self.input.push(back);
                break;
            }
        }
        Ok(())
    }

    pub(super) fn finish_environment(&mut self, name: &str) -> Result<()> {
        if let Some(own) = self.environments.get(name).cloned() {
            // The scope closes after the code the paper runs at its end.
            self.input.charge(own.end.len())?;
            let mut toks = own.end.to_vec();
            toks.push(self.cs(" close"));
            toks.push(Tok::Open);
            toks.extend(name.chars().map(Tok::Char));
            toks.push(Tok::Close);
            let depth = self.input.depth();
            self.input.expand(toks, depth);
            return Ok(());
        }
        if kind(name) == Kind::Document {
            self.done = true;
            return Ok(());
        }
        self.close_environment(name)
    }

    fn begin_document(&mut self) -> Result<()> {
        self.adopt_proven_macros()?;
        // A group the preamble left open keeps its definitions.
        self.out = builder::Out::default();
        self.locals = macros::Locals::default();
        self.names.at_letter = false;
        self.in_body = true;
        Ok(())
    }

    /// The text of an environment TeX reads character by character.
    pub(super) fn raw_environment(&mut self, name: &str) -> Result<String> {
        let mut names: Vec<Rc<str>> = vec![name.into()];
        names.extend(
            self.environments
                .keys()
                .filter(|own| self.out.is_open(own) && self.ends_in(own, name))
                .cloned(),
        );
        let ends: Vec<String> = names
            .iter()
            .map(|name| format!("\\end{{{name}}}"))
            .collect();
        let mut text = String::new();
        if let Some((read, end)) = self.input.raw_until(&ends) {
            text = read;
            match end {
                Some(own) if own > 0 => self.finish_environment(&names[own])?,
                _ => return Ok(text),
            }
        }
        let toks = self.tokens_to_end(name)?;
        text.push_str(&self.source_text(&toks));
        Ok(text)
    }
    /// Whether the code at the end of the paper's own environment `own` ends `name`.
    pub(super) fn ends_in(&self, own: &str, name: &str) -> bool {
        self.environments.get(own).is_some_and(|own| {
            self.source_text(&own.end)
                .contains(&format!("\\end{{{name}}}"))
        })
    }
    fn file_contents(&mut self, name: &str) -> Result<()> {
        let text = self.raw_environment(name)?;
        let text = text.trim_start();
        let text = match text.strip_prefix('[').and_then(|rest| rest.split_once(']')) {
            Some((_, rest)) => rest,
            None => text,
        };
        if let Some((file, content)) = text
            .trim_start()
            .strip_prefix('{')
            .and_then(|rest| rest.split_once('}'))
        {
            if self.sources.written.len() < 16 {
                self.sources
                    .written
                    .insert(file.trim().to_owned(), content.into());
            }
        }
        Ok(())
    }

    /// A block of code: its lines as one code inline, as the Reader shows `verbatim`.
    /// Its options in brackets come first, then `braced` arguments.
    fn listing(&mut self, braced: u8, text: &str) -> Result<()> {
        let mut text = text;
        let mut options = "";
        if let Some(rest) = text.strip_prefix('[') {
            if let Some((given, rest)) = rest.split_once(']') {
                options = given;
                text = rest;
            }
        }
        for _ in 0..braced {
            let argument = text.trim_start();
            if argument.starts_with('{') {
                if let Some(end) = tokens::group_end(argument) {
                    text = &argument[end + 1..];
                }
            }
        }
        self.end_paragraph()?;
        let option = |key: &str| {
            let at = options.find(&format!("{key}="))?;
            let value = &options[at + key.len() + 1..];
            Some(match value.strip_prefix('{') {
                Some(value) => value.split_once('}').map_or(value, |(value, _)| value),
                None => value.split_once(',').map_or(value, |(value, _)| value),
            })
        };
        if let Some(caption) = option("caption") {
            let number = self.number("listing", "listing", None)?;
            let toks = self.lex(caption);
            let caption = self.inline_of(toks)?;
            self.inline(Inline::Wrapped(
                Wrap::Strong,
                vec![Inline::Text(format!("Listing {number}"))],
            ));
            self.space();
            self.inlines(caption);
            self.end_paragraph()?;
        }
        if let Some(label) = option("label") {
            self.label(label.trim().to_owned());
        }
        self.code_block(text)
    }
    pub(super) fn code_block(&mut self, text: &str) -> Result<()> {
        // The line `\begin{verbatim}` stands on holds no code.
        let text = match text.split_once('\n') {
            Some((first, rest)) if first.trim().is_empty() => rest,
            _ => text,
        };
        let mut children = Vec::new();
        for line in text.trim_end().split('\n') {
            if !children.is_empty() {
                children.push(Inline::Break);
            }
            let mut out = String::with_capacity(line.len());
            let mut previous = ' ';
            for char in line.trim_end().chars() {
                // The Reader's paragraphs collapse spaces, so indentation keeps its own.
                match char {
                    '\t' => out.push_str("\u{a0}\u{a0}\u{a0}\u{a0}"),
                    ' ' if previous == ' ' => out.push('\u{a0}'),
                    char => out.push(char),
                }
                previous = char;
            }
            children.push(Inline::Text(out));
        }
        self.count(children.len(), text.len())?;
        if !model::blank(&children) {
            self.block(Block::Paragraph(vec![Inline::Wrapped(
                Wrap::Code,
                children,
            )]))?;
        }
        Ok(())
    }
    /// `\lstinputlisting{file}` and its kin.
    pub(super) fn listing_file(&mut self, tok: Tok) -> Result<()> {
        self.star()?;
        self.optional()?;
        if self.name(tok).as_deref() == Some("inputminted") {
            self.argument()?;
        }
        let name = self.word()?;
        let folder = self.input.folder();
        let Some((path, _)) = self.sources.find(&folder, &name, &["", ".tex"]) else {
            self.missing_source();
            return Ok(());
        };
        if let Some(text) = self.read_optional(&path) {
            self.end_paragraph()?;
            self.code_block(&format!("\n{text}"))?;
        }
        Ok(())
    }

    fn begin_list(&mut self, kind: ListKind, name: &str, closer: Closer) -> Result<()> {
        let options = self.optional()?.map(|toks| self.source_text(&toks));
        if matches!(name, "list" | "labeling") {
            self.skip_arguments(if name == "list" { "mm" } else { "m" })?;
        }
        if kind == ListKind::Inline {
            self.begin_scope(closer, Env::InlineList(0));
            return Ok(());
        }
        self.end_paragraph()?;
        if self.out.lists() >= MAX_LISTS {
            self.begin_scope(closer, Env::Plain);
            return Ok(());
        }
        let style = options
            .as_deref()
            .filter(|_| kind == ListKind::Numbered)
            .and_then(item_style)
            .filter(|(before, style, _)| *style != '1' || !before.is_empty());
        self.begin_container(
            closer,
            Env::List(List {
                kind,
                items: Vec::new(),
                started: false,
                labelled: style.is_some(),
                style,
                counter: 0,
            }),
        );
        Ok(())
    }

    pub(super) fn environment_item(&mut self) -> Result<()> {
        if let Some(Env::InlineList(count)) = self.out.environment() {
            *count += 1;
            let shown = format!("({count}) ");
            let given = self.optional()?;
            self.space();
            match given {
                Some(toks) => {
                    let label = self.inline_of(toks)?;
                    self.inlines(label);
                    self.space();
                }
                None => self.put_str(&shown),
            }
            return Ok(());
        }
        if !matches!(self.out.environment(), Some(Env::List(_))) {
            // Outside a list, or in one too deep for the Reader.
            self.end_paragraph()?;
            if let Some(toks) = self.optional()? {
                let label = self.inline_of(toks)?;
                self.inline(Inline::Wrapped(Wrap::Strong, label));
                self.space();
            }
            return Ok(());
        }
        self.close_groups()?;
        self.end_paragraph()?;
        let given = self.optional()?;
        let blocks = std::mem::take(&mut self.out.blocks);
        let Some(Env::List(list)) = self.out.environment() else {
            return Ok(());
        };
        if list.started {
            list.items.push(blocks);
        }
        list.started = true;
        let kind = list.kind;
        let style = list.style.clone();
        if given.is_none() {
            list.counter += 1;
        } else if kind == ListKind::Numbered {
            list.labelled = true;
        }
        let counter = list.counter;
        if let Some(toks) = given {
            let label = self.inline_of(toks)?;
            let shown = model::plain(&label);
            self.anchor(shown.trim(), "enumi", None, "");
            if !model::blank(&label) {
                let label = if kind == ListKind::Described {
                    vec![Inline::Wrapped(Wrap::Strong, label)]
                } else {
                    label
                };
                self.inlines(label);
                self.space();
            }
        } else if kind == ListKind::Numbered {
            let number = match style {
                Some((before, style, after)) => {
                    self.numbers.set("enumi", counter);
                    let number = self.counter_styled("enumi", style);
                    let shown = format!("{before}{number}{after}");
                    self.put_str(&shown);
                    self.space();
                    shown
                }
                None => counter.to_string(),
            };
            self.anchor(&number, "enumi", None, "");
        }
        Ok(())
    }

    /// `\begin{theorem}[Noether]`. False when no theorem has this name.
    fn begin_theorem(&mut self, name: &str, closer: &Closer) -> Result<bool> {
        let theorem = match self.numbers.theorems.get(name) {
            Some(theorem) => theorem.clone(),
            None => {
                let starred = name.ends_with('*');
                let Some(title) = class_theorem(name.trim_end_matches('*')) else {
                    return Ok(false);
                };
                if !starred && !self.numbers.has(name) {
                    self.numbers.declare(name, None);
                }
                Rc::new(numbering::Theorem {
                    title: vec![Inline::Text(title.into())],
                    code: Vec::new(),
                    counter: (!starred).then(|| name.to_owned()),
                })
            }
        };
        let note = self.optional()?;
        self.end_paragraph()?;
        self.begin_scope(closer.clone(), Env::Plain);
        self.count(theorem.title.len(), model::plain(&theorem.title).len())?;
        self.input.charge(theorem.code.len())?;
        let mut heading = theorem.title.clone();
        if !theorem.code.is_empty() {
            heading = self.inline_of(theorem.code.clone())?;
        }
        if let Some(counter) = &theorem.counter {
            let number = self.number(counter, name, None)?;
            heading.push(Inline::Text(format!(" {number}")));
        }
        if let Some(note) = note {
            let note = self.inline_of(note)?;
            if !model::blank(&note) {
                heading.push(Inline::Text(" (".into()));
                heading.extend(note);
                heading.push(Inline::Text(")".into()));
            }
        }
        heading.push(Inline::Text(".".into()));
        self.inline(Inline::Wrapped(Wrap::Strong, heading));
        self.space();
        Ok(true)
    }
    fn word_for_proof(&self) -> &'static str {
        match self.lang {
            Some("es") => "Demostración",
            Some("fr") => "Démonstration",
            Some("de") => "Beweis",
            Some("it") => "Dimostrazione",
            Some("pt" | "pt-BR") => "Demonstração",
            Some("ca") => "Demostració",
            _ => "Proof",
        }
    }
    /// The square that ends a proof, once.
    pub(super) fn end_mark(&mut self) {
        if let Some(Env::Proof { marked, .. }) =
            self.out.find(|env| matches!(env, Env::Proof { .. }))
        {
            if *marked {
                return;
            }
            *marked = true;
        }
        self.space();
        self.put('□');
    }

    /// The depth of the algorithm being read, and whether braces hold its blocks.
    pub(super) fn algorithm(&mut self) -> Option<(usize, bool)> {
        let found = self
            .out
            .find(|env| matches!(env, Env::Algorithm(..) | Env::Float(_)))?;
        match found {
            Env::Algorithm(depth, braces) => Some((*depth, *braces)),
            Env::Float(float) if float.kind == FloatKind::Algorithm => Some((0, true)),
            _ => None,
        }
    }
    /// Starts a line of an algorithm at `depth`.
    pub(super) fn algorithm_line(&mut self, depth: usize) {
        if self.out.end_line() {
            self.line_break();
        }
        for _ in 0..depth.min(MAX_INDENT) {
            self.inline(Inline::Text("\u{2003}".into()));
        }
    }
    fn keyword(&mut self, word: &str) {
        self.inline(Inline::Wrapped(
            Wrap::Strong,
            vec![Inline::Text(word.into())],
        ));
        self.space();
    }
    /// One command of an algorithm, as algorithmic, algpseudocode or algorithm2e write it.
    pub(super) fn algorithm_step(&mut self, step: &str) -> Result<()> {
        let Some((depth, braces)) = self.algorithm() else {
            return Ok(());
        };
        match step {
            "comment" => {
                self.space();
                self.put('▷');
                self.space();
                return Ok(());
            }
            "call" => {
                let name = self.argument()?;
                return self.signature(name);
            }
            "line" => {
                self.algorithm_line(depth);
                return self.skip_arguments("o");
            }
            _ => {}
        }
        let closes = step.starts_with("end ") || step.starts_with("else") || step == "until";
        let opens = matches!(
            step,
            "if" | "if else"
                | "else"
                | "else if"
                | "for"
                | "for all"
                | "while"
                | "repeat"
                | "loop"
                | "function"
                | "procedure"
        );
        let depth = if closes && !braces {
            depth.saturating_sub(1)
        } else {
            depth
        };
        if !braces {
            if let Some(Env::Algorithm(at, _)) =
                self.out.find(|env| matches!(env, Env::Algorithm(..)))
            {
                *at = depth + usize::from(opens);
            }
        }
        self.algorithm_line(depth);
        self.keyword(if step == "if else" { "if" } else { step });
        let then = match step {
            "if" | "if else" | "else if" => "then",
            "for" | "for all" | "while" => "do",
            "function" | "procedure" => {
                let name = self.argument()?;
                self.signature(name)?;
                ""
            }
            "until" => "",
            _ if !opens => return Ok(()),
            _ => "",
        };
        if !then.is_empty() || step == "until" || (step == "repeat" && braces) {
            let condition = self.argument()?;
            let condition = self.inline_of(condition)?;
            self.inlines(condition);
            if !then.is_empty() {
                self.space();
                self.keyword(then);
            }
        }
        if braces && opens {
            let mut toks = self.argument()?;
            let close = self.cs(" close");
            toks.extend([close, Tok::Open]);
            toks.extend(BLOCK.chars().map(Tok::Char));
            toks.push(Tok::Close);
            toks.push(self.cs(if step == "if else" { "Else" } else { "State" }));
            self.begin_scope(
                Closer::Environment(BLOCK.into()),
                Env::Algorithm(depth + 1, true),
            );
            self.algorithm_line(depth + 1);
            self.input.push(toks);
        }
        Ok(())
    }
    /// `Name(arguments)`.
    fn signature(&mut self, name: Vec<Tok>) -> Result<()> {
        let mut toks = name;
        toks.push(Tok::Char('('));
        self.skip_spaces()?;
        if self.peek()? == Tok::Open {
            toks.extend(self.argument()?);
        }
        toks.push(Tok::Char(')'));
        let content = self.inline_of(toks)?;
        self.inlines(content);
        Ok(())
    }

    /// Closes the braces still open inside the innermost environment.
    pub(super) fn close_groups(&mut self) -> Result<()> {
        while self
            .out
            .scopes
            .last()
            .is_some_and(|scope| matches!(scope.env, Env::Group))
        {
            self.close_scope()?;
        }
        Ok(())
    }

    /// What the innermost environment adds when it ends. It is still the last scope.
    pub(super) fn end_environment(&mut self) -> Result<()> {
        let Some(scope) = self.out.scopes.last_mut() else {
            return Ok(());
        };
        let env = std::mem::replace(&mut scope.env, Env::Plain);
        if let Env::InlineList(_) = env {
            return Ok(());
        }
        if let Env::Proof { marked, start } = env {
            if !marked {
                if self.out.started {
                    self.end_mark();
                } else if self.out.blocks.len() > start {
                    let mark = Inline::Text(" □".into());
                    match self.out.blocks.last_mut() {
                        Some(Block::Paragraph(content)) => content.push(mark),
                        _ => self.put('□'),
                    }
                }
            }
            return self.end_paragraph();
        }
        self.end_paragraph()?;
        if let Env::SubEquations = env {
            self.numbers.sub_equations = None;
            return Ok(());
        }
        let Some(before) = self
            .out
            .scopes
            .last_mut()
            .and_then(|scope| scope.before.take())
        else {
            return Ok(());
        };
        let mut blocks = std::mem::replace(&mut self.out.blocks, before);
        match env {
            Env::List(mut list) => {
                if list.started {
                    list.items.push(blocks);
                    let ordered = list.kind == ListKind::Numbered && !list.labelled;
                    self.block(Block::List {
                        ordered,
                        items: list.items,
                    })?;
                } else {
                    self.out.blocks.append(&mut blocks);
                }
            }
            Env::Abstract => self.article.abstract_.append(&mut blocks),
            Env::Hidden => {}
            Env::Float(float) => self.end_float(*float, blocks)?,
            Env::Panel(panel) => self.end_panel(*panel, blocks)?,
            Env::GeneratedFigure(titled) => self.generated_figure(titled, blocks)?,
            Env::Bibliography => self.end_references(blocks)?,
            _ => self.out.blocks.append(&mut blocks),
        }
        Ok(())
    }

    /// Reads a file named by `\input` inside a formula or a table, where only tokens count.
    pub(super) fn input_here(&mut self) -> Result<()> {
        let name = self.input_name()?;
        self.include(&name, Role::Input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn item_labels_are_read_from_both_packages() {
        let style = |options| item_style(options);
        assert_eq!(
            style("label=(\\roman*), leftmargin=1em"),
            Some(("(".into(), 'i', ")".into()))
        );
        assert_eq!(
            style("label=\\textbf{A\\arabic*.}"),
            Some(("A".into(), '1', ".".into()))
        );
        assert_eq!(style("(a)"), Some(("(".into(), 'a', ")".into())));
        assert_eq!(style("leftmargin=*"), None);
        assert_eq!(style("Step one"), None);
    }
}
