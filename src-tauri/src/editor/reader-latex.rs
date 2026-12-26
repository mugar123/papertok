//! A LaTeX source tree as the Reader's structured text, without running TeX.
//!
//! The source is read as TeX reads it: characters become tokens, the paper's macros expand
//! in place, and what remains drives one loop that builds blocks. The input is untrusted
//! and often malformed, so nothing here recurses on it without a depth limit, every read
//! counts against one budget, and a construct PaperTok does not know keeps its text.
use super::*;
use commands::*;
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};
use tokens::*;

#[path = "reader-latex/accents.rs"]
mod accents;
#[path = "reader-latex/bibliography.rs"]
mod bibliography;
#[path = "reader-latex/bibtex.rs"]
mod bibtex;
#[path = "reader-latex/blocks.rs"]
mod blocks;
#[path = "reader-latex/boxes.rs"]
mod boxes;
#[path = "reader-latex/builder.rs"]
mod builder;
#[path = "reader-latex/commands.rs"]
mod commands;
#[path = "reader-latex/environments.rs"]
mod environments;
#[path = "reader-latex/figures.rs"]
mod figures;
#[path = "reader-latex/macros.rs"]
mod macros;
#[path = "reader-latex/math.rs"]
mod math;
#[path = "reader-latex/model.rs"]
mod model;
#[path = "reader-latex/numbering.rs"]
mod numbering;
#[path = "reader-latex/quantities.rs"]
mod quantities;
#[path = "reader-latex/sources.rs"]
mod sources;
#[path = "reader-latex/tables.rs"]
mod tables;
#[cfg(test)]
#[path = "reader-latex/tests.rs"]
mod tests;
#[path = "reader-latex/tokens.rs"]
mod tokens;

/// Bumped whenever the output for the same input can change; part of the cache key.
pub(super) const FORMAT_VERSION: u32 = 3;

/// The most inlines, blocks and cells one document may hold, as the Reader's own bound.
const MAX_NODES: usize = 400_000;
/// The most text and mathematics one document may hold.
const MAX_OUTPUT: usize = 16 * 1024 * 1024;
/// Arguments converted inside one another: a footnote in a caption in a table cell.
const MAX_ARGUMENT_DEPTH: usize = 12;
/// Unclosed groups whose text is read again. Each one can hold the rest of the source.
const MAX_RUNAWAYS: usize = 64;

pub(super) struct Converted {
    /// The FullText document, as the frontend's `parseNativeFullText` reads it.
    pub full_text: serde_json::Value,
    pub assets: Vec<Asset>,
}

pub(super) struct Asset {
    /// `<sha256 of the bytes, lowercase hex>.<png|jpg|gif|webp|pdf>`; the extension follows
    /// the magic bytes.
    pub name: String,
    pub mime_type: &'static str,
    /// Absolute path of the file to copy (inside the snapshot, or what `Drawings` rendered).
    pub file: PathBuf,
    pub bytes: u64,
}

/// A code-drawn figure (tikzpicture, pgfplots axis, circuitikz) to turn into a one-page PDF.
pub(super) struct Drawing {
    /// What the drawing needs before `\begin{document}`, without a `\documentclass`.
    pub preamble: String,
    /// The drawing's environment, verbatim.
    pub body: String,
}

pub(super) trait Drawings {
    /// The rendered PDF, or None when it cannot be rendered here.
    fn render(&self, drawing: &Drawing, stop: &dyn Fn() -> bool) -> Option<PathBuf>;
    /// The PostScript figure in `file` as a PDF, or None when it cannot be converted here.
    fn convert(&self, file: &Path, stop: &dyn Fn() -> bool) -> Option<PathBuf>;
}

/// Renders nothing: every drawing and PostScript figure keeps its caption and is reported as
/// missing.
pub(super) struct NoDrawings;

impl Drawings for NoDrawings {
    fn render(&self, _: &Drawing, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        None
    }
    fn convert(&self, _: &Path, _: &dyn Fn() -> bool) -> Option<PathBuf> {
        None
    }
}

/// Converts the paper whose root file is `document`, a path inside `snapshot` (an untrusted
/// private copy of the source). `stop` is polled while reading; when it returns true the
/// conversion fails with `compile::CANCELLED`.
pub(super) fn convert(
    snapshot: &Path,
    document: &str,
    drawings: &dyn Drawings,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<Converted, reader_document::ConversionFailure> {
    files::safe_file(snapshot, document)?;
    let mut converter = Converter::new(snapshot, document, drawings, stop);
    let article = converter.article()?;
    if article.body.is_empty() {
        return Err(reader_document::ConversionFailure {
            message:
                "The LaTeX source has no text the Reader can show. Check the root file and rebuild."
                    .into(),
            template: true,
        });
    }
    Ok(Converted {
        full_text: article.json(),
        assets: converter.pictures.assets,
    })
}

/// How the paper's class sets what the source does not say.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Article,
    /// Chapters, and numbers within them.
    Book,
    Ams,
    RevTex,
    Ieee,
    Aas,
    Elsevier,
    /// Section numbers end in a period.
    Dotted,
}

struct Converter<'a> {
    names: Names,
    input: Input,
    sources: sources::Sources<'a>,
    stop: &'a dyn Fn() -> bool,
    out: builder::Out,
    nodes: usize,
    output: usize,
    /// Arguments being converted inside one another.
    nested: usize,
    in_body: bool,
    done: bool,
    /// Whether `\maketitle` was the last thing the body did.
    after_title: bool,
    /// Whether the tokens being read stand in a formula, for `\ifmmode`.
    in_math: bool,
    /// Whether the display being set holds a drawing.
    drawn: bool,
    open_conditionals: usize,
    runaways: usize,
    /// The definitions that end with a group.
    locals: macros::Locals,
    environments: HashMap<Rc<str>, macros::Environment>,
    /// The paper's own environments that hold code, and how many arguments in braces each
    /// one takes.
    listings: HashMap<String, u8>,
    toggles: HashSet<String>,
    /// What `\setbox` and `\sbox` keep.
    boxes: HashMap<String, Vec<Tok>>,
    /// Characters the next `\halign` uses as blanks.
    blanks: Vec<char>,
    class: Class,
    /// Written by `src/utils/reader-source.ts`: its fixed shapes are read back exactly.
    generated: bool,
    lang: Option<&'static str>,
    numbers: numbering::Numbers,
    pictures: figures::Pictures<'a>,
    bibliography: bibliography::Bibliography,
    article: model::Article,
}

impl<'a> Converter<'a> {
    fn new(
        snapshot: &'a Path,
        document: &str,
        drawings: &'a dyn Drawings,
        stop: &'a dyn Fn() -> bool,
    ) -> Self {
        Self {
            names: Names::default(),
            input: Input::default(),
            sources: sources::Sources::new(snapshot, document),
            stop,
            out: builder::Out::default(),
            nodes: 0,
            output: 0,
            nested: 0,
            in_body: false,
            done: false,
            after_title: false,
            in_math: false,
            drawn: false,
            open_conditionals: 0,
            runaways: 0,
            locals: macros::Locals::default(),
            environments: HashMap::new(),
            listings: HashMap::from([("tcblisting".into(), 1), ("minted".into(), 1)]),
            toggles: HashSet::new(),
            boxes: HashMap::new(),
            blanks: Vec::new(),
            class: Class::Article,
            generated: false,
            lang: None,
            numbers: numbering::Numbers::default(),
            pictures: figures::Pictures::new(drawings),
            bibliography: bibliography::Bibliography::default(),
            article: model::Article::default(),
        }
    }

    fn article(&mut self) -> Result<model::Article> {
        self.default_numbers();
        let root = self.sources.root().to_owned();
        self.read_file(&root, sources::Role::Root)?;
        self.run()?;
        self.close_all()?;
        self.finish_captions()?;
        self.article.body = std::mem::take(&mut self.out.blocks);
        self.finish_bibliography()?;
        self.finish_front_matter();
        self.resolve_references()?;
        self.article.lang = self.lang;
        Ok(std::mem::take(&mut self.article))
    }

    /// The next token, within the reading budget.
    fn next(&mut self) -> Result<Tok> {
        if self.input.steps() & 0xfff == 0 && (self.stop)() {
            return Err(compile::CANCELLED.into());
        }
        if self.input.exhausted() {
            return Err(reader_document::LIMIT.into());
        }
        Ok(self.input.next(&mut self.names))
    }
    fn peek(&mut self) -> Result<Tok> {
        if self.input.exhausted() {
            return Err(reader_document::LIMIT.into());
        }
        Ok(self.input.peek(&mut self.names))
    }

    /// Counts what the document holds against its limits.
    fn count(&mut self, nodes: usize, bytes: usize) -> Result<()> {
        self.nodes += nodes;
        self.output += bytes;
        if self.nodes > MAX_NODES || self.output > MAX_OUTPUT {
            return Err(reader_document::LIMIT.into());
        }
        Ok(())
    }

    fn name(&self, tok: Tok) -> Option<Rc<str>> {
        match tok {
            Tok::Cs(id) | Tok::Prim(id) => Some(self.names.text(id)),
            _ => None,
        }
    }
    fn command_of(&self, tok: Tok) -> Option<Command> {
        match tok {
            Tok::Cs(id) | Tok::Prim(id) => Some(self.names.get(id).command),
            _ => None,
        }
    }
    fn cs(&mut self, name: &str) -> Tok {
        Tok::Cs(self.names.id(name))
    }

    fn skip_spaces(&mut self) -> Result<()> {
        while self.peek()? == Tok::Space {
            self.next()?;
        }
        Ok(())
    }
    /// Reads `char` when it comes next.
    fn take(&mut self, char: char) -> Result<bool> {
        let found = self.peek()? == Tok::Char(char);
        if found {
            self.next()?;
        }
        Ok(found)
    }
    fn star(&mut self) -> Result<bool> {
        self.take('*')
    }

    /// The rest of a group whose opening brace is read. One that never closes ends where TeX
    /// gives up on it, at the paragraph, or before that at the structure around it.
    fn group(&mut self) -> Result<Vec<Tok>> {
        let mut out = Vec::new();
        let mut depth = 0usize;
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => {
                    let end = |tok: &Tok| {
                        *tok == Tok::Par
                            || matches!(
                                self.command_of(*tok),
                                Some(
                                    Command::Heading(_)
                                        | Command::MakeTitle
                                        | Command::Begin
                                        | Command::End
                                        | Command::Item
                                )
                            )
                    };
                    if self.runaways < MAX_RUNAWAYS {
                        if let Some(end) = out.iter().position(end) {
                            self.runaways += 1;
                            let rest = out.split_off(end);
                            self.input.push(rest);
                        }
                    }
                    break;
                }
                Tok::Open => depth += 1,
                Tok::Close if depth == 0 => break,
                Tok::Close => depth -= 1,
                _ => {}
            }
            out.push(tok);
        }
        Ok(out)
    }
    /// One argument: a group's content, or a single token.
    fn argument(&mut self) -> Result<Vec<Tok>> {
        loop {
            match self.peek()? {
                Tok::Space => {
                    self.next()?;
                }
                Tok::Open => {
                    self.next()?;
                    return self.group();
                }
                Tok::Stop | Tok::Close | Tok::Par => return Ok(Vec::new()),
                _ => return Ok(vec![self.next()?]),
            }
        }
    }
    /// The bracketed argument that comes next, if there is one.
    fn optional(&mut self) -> Result<Option<Vec<Tok>>> {
        self.delimited('[', ']')
    }
    fn delimited(&mut self, open: char, close: char) -> Result<Option<Vec<Tok>>> {
        self.skip_spaces()?;
        if !self.take(open)? {
            return Ok(None);
        }
        let mut out = Vec::new();
        let mut depth = 0usize;
        loop {
            let tok = self.next()?;
            match tok {
                // TeX refuses a paragraph here. The brackets were text.
                Tok::Stop | Tok::Par => {
                    out.insert(0, Tok::Char(open));
                    if tok == Tok::Par {
                        out.push(tok);
                    }
                    self.input.push(out);
                    return Ok(None);
                }
                Tok::Open => depth += 1,
                Tok::Close => depth = depth.saturating_sub(1),
                Tok::Char(char) if char == close && depth == 0 => return Ok(Some(out)),
                _ => {}
            }
            out.push(tok);
        }
    }
    /// An argument that is a name, a path or a number, without the spaces around it.
    fn word(&mut self) -> Result<String> {
        let mut toks = self.argument()?;
        let expands = |tok: &Tok| matches!(tok, Tok::Cs(id) if matches!(self.names.get(*id).meaning, Meaning::Macro(_)));
        if toks.iter().any(expands) {
            toks = self.apart(toks, |this| {
                let mut out = Vec::new();
                loop {
                    match this.next()? {
                        Tok::Stop => return Ok(out),
                        Tok::Cs(id) if this.expand(id)? => {}
                        tok => out.push(tok),
                    }
                }
            })?;
        }
        Ok(self.source_text(&toks).trim().to_owned())
    }
    fn source_text(&self, toks: &[Tok]) -> String {
        let mut out = String::new();
        write(toks, &self.names, &mut out);
        out
    }

    /// Reads the arguments a signature lists (`Command::Skip`) and drops them.
    fn skip_arguments(&mut self, signature: &str) -> Result<()> {
        for part in signature.chars() {
            match part {
                '*' => {
                    self.star()?;
                }
                'o' => {
                    if self.peek()? == Tok::Char('[') {
                        self.optional()?;
                    }
                }
                'p' => {
                    if self.peek()? == Tok::Char('(') {
                        self.delimited('(', ')')?;
                    }
                }
                'd' => self.skip_dimension()?,
                't' => self.skip_box_size()?,
                'c' => {
                    self.skip_spaces()?;
                    if self.take('`')? {
                        self.next()?;
                    }
                    self.skip_dimension()?;
                }
                _ => {
                    self.argument()?;
                }
            }
        }
        Ok(())
    }
    /// The `to 5cm` or `spread 2pt` of a box, before its brace.
    fn skip_box_size(&mut self) -> Result<()> {
        self.skip_spaces()?;
        let mut word = Vec::new();
        while let (Tok::Char(char), true) = (self.peek()?, word.len() < 6) {
            if !"tospread".contains(char) {
                break;
            }
            self.next()?;
            word.push(Tok::Char(char));
        }
        let read: String = self.source_text(&word);
        if matches!(&*read, "to" | "spread") {
            return self.skip_dimension();
        }
        self.input.push(word);
        Ok(())
    }
    /// A dimension or number after an optional `=`, with its `plus` and `minus` parts.
    fn skip_dimension(&mut self) -> Result<()> {
        self.skip_spaces()?;
        self.take('=')?;
        loop {
            self.skip_spaces()?;
            let mut read = false;
            while let Tok::Char(char) = self.peek()? {
                let numeric = char.is_ascii_digit() || "+-.,".contains(char);
                if !numeric {
                    break;
                }
                read = true;
                self.next()?;
            }
            self.skip_spaces()?;
            // `\parskip=\baselineskip` and `\hsize=0.5\textwidth`.
            let next = self.peek()?;
            if let Some(Command::Skip(signature)) = self.command_of(next) {
                let box_size = signature == "md";
                if signature == "d" || box_size {
                    self.next()?;
                    if box_size {
                        self.argument()?;
                    }
                    return Ok(());
                }
            }
            if !read {
                return Ok(());
            }
            let mut unit = String::new();
            while let (Tok::Char(char), true) = (self.peek()?, unit.len() < 2) {
                if !char.is_ascii_alphabetic() {
                    break;
                }
                unit.push(char);
                self.next()?;
            }
            let known = [
                "pt", "em", "ex", "cm", "mm", "in", "pc", "bp", "sp", "dd", "cc", "mu", "fi",
            ];
            if !known.contains(&unit.as_str()) {
                if !unit.is_empty() {
                    let toks: Vec<Tok> = unit.chars().map(Tok::Char).collect();
                    self.input.push(toks);
                }
                return Ok(());
            }
            self.skip_spaces()?;
            let mut stretch = Vec::new();
            while let (Tok::Char(char), true) = (self.peek()?, stretch.len() < 5) {
                if !"plusmin".contains(char) {
                    break;
                }
                stretch.push(self.next()?);
            }
            let word: String = stretch
                .iter()
                .filter_map(|tok| match tok {
                    Tok::Char(char) => Some(*char),
                    _ => None,
                })
                .collect();
            if word != "plus" && word != "minus" {
                if !stretch.is_empty() {
                    self.input.push(stretch);
                }
                return Ok(());
            }
        }
    }

    /// Text for a drawing's preamble, kept in the order the paper gives it. In `signature`,
    /// `m` is an argument and `s` the options of a `\tikzstyle`.
    fn setup(&mut self, name: &str, signature: &str) -> Result<()> {
        let mut text = format!("\\{name}");
        let mut length = None;
        for part in signature.chars() {
            if part == 'm' {
                let toks = self.argument()?;
                let argument = self.source_text(&toks);
                text.push('{');
                text.push_str(&argument);
                text.push('}');
                length.get_or_insert(argument);
            } else {
                // `\tikzstyle{name}+=[options]`.
                self.skip_spaces()?;
                for sign in ['+', '='] {
                    if self.take(sign)? {
                        text.push(sign);
                    }
                }
                let options = self.optional()?.unwrap_or_default();
                text.push_str(&format!("[{}]", self.source_text(&options)));
            }
        }
        // The lengths of the page would resize the drawing's, and it lacks those of the
        // packages it does not load.
        let kept = match (name, length) {
            ("setlength" | "addtolength", Some(length)) => {
                self.pictures.declares(&length)
                    || matches!(
                        &*length,
                        "\\unitlength"
                            | "\\fboxsep"
                            | "\\fboxrule"
                            | "\\tabcolsep"
                            | "\\arraycolsep"
                    )
            }
            _ => true,
        };
        if kept {
            self.pictures.setup(&text);
        }
        Ok(())
    }

    fn missing_source(&mut self) {
        self.article.issues.push(model::Issue {
            figure: false,
            target: None,
            label: None,
        });
    }
}
