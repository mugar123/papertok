//! The cited works, from `thebibliography`, a `.bbl` or a `.bib`, and the citations to them.
use super::*;
use bibtex::{Entry, Name};
use blocks::{safe_url, without_breaks};
use builder::Closer;
use environments::Env;
use model::{clean, Block, Inline, Reference, Wrap};
use numbering::Pending;

/// Where `\newblock` stood in an entry.
pub(super) const BLOCK: char = '\u{e002}';
/// Around a `\bibinfo` value: the mark, the field's code and the value, then the end.
pub(super) const FIELD: char = '\u{e003}';
pub(super) const FIELD_END: char = '\u{e004}';

/// Parts of an author line shorter than this are initials, not another author.
const MAX_INITIALS: usize = 9;
/// The most `.bib` files one paper names.
const MAX_DATABASES: usize = 128;

pub(super) fn field_code(name: &str) -> char {
    match name {
        "author" => 'a',
        "title" => 't',
        "journal" | "booktitle" => 'j',
        "year" => 'y',
        "eprint" => 'e',
        "doi" => 'd',
        _ => 'x',
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Citation {
    pub kind: CiteKind,
    pub keys: Vec<String>,
    pub before: Vec<Inline>,
    pub after: Vec<Inline>,
}

#[derive(Default)]
struct Item {
    key: String,
    /// The bracketed label of `\bibitem[…]`.
    label: Option<String>,
    content: Vec<Inline>,
    entry: Option<Entry>,
}

/// How citations name a work.
struct Shown {
    id: String,
    label: String,
    author: String,
    year: String,
    title: String,
}

#[derive(Default)]
pub(super) struct Bibliography {
    pub files: Vec<String>,
    style: String,
    /// Whether the paper asks for numbers or for authors and years. None when it does not say.
    numeric: Option<bool>,
    natbib: bool,
    biblatex: bool,
    superscript: bool,
    square: bool,
    /// Astronomy's `Smith 2012`, without a comma.
    spaced_year: bool,
    unsorted: bool,
    everything: bool,
    cited: Vec<String>,
    seen: HashSet<String>,
    items: Vec<Item>,
    current: Option<Item>,
    works: HashMap<String, usize>,
    shown: Vec<Shown>,
    /// Whether numbers name the works, once they are known.
    numbered: bool,
    /// Whether `\cite` writes `(Smith, 2012)` and not natbib's `Smith (2012)`.
    parenthetical: bool,
    pub aliases: HashMap<String, String>,
}

impl Bibliography {
    /// The most text a citation of `key` can show.
    pub fn shown_length(&self, key: &str) -> usize {
        let alias = self.aliases.get(key).map_or(0, String::len);
        self.works.get(key).map_or(0, |at| {
            let work = &self.shown[*at];
            alias + work.label.len() + work.author.len() + work.year.len() + work.title.len()
        })
    }
    pub fn set_style(&mut self, name: &str) {
        self.style = name.to_owned();
        if name.contains("authoryear") || name.ends_with("-harv") || name.contains("author-year") {
            self.numeric = Some(false);
        }
    }
    /// The options of `\setcitestyle`, natbib and its fellows.
    pub fn set_options(&mut self, options: &str) {
        for option in options.split(',').map(str::trim) {
            match option {
                "numbers" => self.numeric = Some(true),
                "super" => {
                    self.numeric = Some(true);
                    self.superscript = true;
                }
                "authoryear" => self.numeric = Some(false),
                "square" => self.square = true,
                "round" => self.square = false,
                _ => {}
            }
        }
    }
    pub fn class_defaults(&mut self, name: &str, options: &str) {
        let has = |wanted: &str| options.split(',').any(|option| option.trim() == wanted);
        let numeric = match name {
            "mnras" | "aa" => Some(false),
            _ if name.starts_with("aastex") || name.starts_with("emulateapj") => Some(false),
            _ if name.starts_with("revtex") => Some(!has("rmp") && !has("author-year")),
            "elsarticle" => Some(!has("authoryear")),
            "acmart" => Some(true),
            _ => return,
        };
        self.natbib = true;
        self.numeric = numeric;
        self.spaced_year = matches!(name, "mnras" | "aa") || name.starts_with("aastex");
        self.square = numeric == Some(true);
    }
    pub fn package(&mut self, name: &str, options: &str) {
        match name {
            "biblatex" => {
                self.biblatex = true;
                self.numeric = Some(true);
                for option in options.split(',') {
                    let Some((key, value)) = option.split_once('=') else {
                        continue;
                    };
                    let value = value.trim().trim_matches(['{', '}']);
                    match key.trim() {
                        "style" | "citestyle" => {
                            let named = [
                                "authoryear",
                                "apa",
                                "mla",
                                "chicago",
                                "harvard",
                                "authortitle",
                            ]
                            .iter()
                            .any(|style| value.contains(style));
                            self.numeric = Some(!named);
                            self.superscript = value.contains("nature") || value.contains("super");
                            self.unsorted = matches!(value, "ieee" | "nature" | "phys" | "science");
                        }
                        "sorting" => self.unsorted = value == "none",
                        _ => {}
                    }
                }
            }
            "natbib" => {
                self.natbib = true;
                self.set_options(options);
            }
            "cite" => self.superscript |= options.contains("super"),
            _ => {
                self.numeric = Some(false);
                self.parenthetical = true;
            }
        }
    }
    /// The conference styles whose `\cite` puts authors and year in parentheses.
    pub fn conference(&mut self, name: &str) {
        let name = name.to_ascii_lowercase();
        let known = ["acl", "naacl", "eacl", "emnlp", "coling", "aaai", "ijcai"];
        if known.iter().any(|conference| name.starts_with(conference)) {
            self.parenthetical = true;
            self.numeric.get_or_insert(false);
            self.square |= name.starts_with("ijcai");
        }
    }
    fn author_year(&self) -> bool {
        self.numeric == Some(false) || (self.natbib && self.numeric.is_none())
    }
}

/// natbib's label, `Smith et al.(2012)Smith, Jones, and Lee`: the short name and the year.
fn natural(label: &str) -> Option<(String, String)> {
    let open = label.find('(')?;
    let close = open + label[open..].find(')')?;
    let year = label[open + 1..close].trim();
    let dated = year.chars().filter(char::is_ascii_digit).count() >= 4
        || matches!(year, "" | "n.d." | "in press")
        || year.contains("press");
    (dated && open > 0).then(|| (clean(&label[..open]), year.to_owned()))
}

/// The short form of an author list: `Smith`, `Smith and Lee`, `Smith et al.`
fn short(families: &[String], others: bool) -> String {
    match families {
        [] => String::new(),
        [one] if !others => one.clone(),
        [one, two] if !others => format!("{one} and {two}"),
        [first, ..] => format!("{first} et al."),
    }
}

/// The authors of a line such as `A. Vaswani, N. Shazeer, and I. Polosukhin.`
fn author_list(line: &str) -> Vec<String> {
    let line = line.trim();
    let ended = line.ends_with('.');
    let line = line.trim_end_matches('.');
    let mut out: Vec<String> = Vec::new();
    for part in line
        .split(',')
        .flat_map(|part| part.split(" and "))
        .flat_map(|part| part.split(" & "))
    {
        let part = part.trim();
        let part = part.strip_prefix("and ").unwrap_or(part).trim();
        if part.is_empty() || part.starts_with("et al") {
            continue;
        }
        let initials = part.len() < MAX_INITIALS
            && part
                .chars()
                .all(|char| char.is_uppercase() || ".- \u{a0}".contains(char));
        match out.last_mut() {
            // `Vaswani, A.` is one author, and so is `Smith, Jr.`
            Some(last) if initials => *last = format!("{part} {last}"),
            Some(last) if part.starts_with("Jr") => last.push_str(" Jr."),
            _ => out.push(part.to_owned()),
        }
    }
    // The line's last period can be that of an initial.
    let cut = |name: &&mut String| {
        let given = name.split(' ').next().unwrap_or("");
        given.chars().count() == 1 && given.chars().all(char::is_uppercase)
    };
    if let Some(last) = out.last_mut().filter(|_| ended).filter(cut) {
        last.insert(last.chars().next().map_or(0, char::len_utf8), '.');
    }
    out
}

/// The family name of `A. Vaswani`.
fn family(author: &str) -> String {
    let words: Vec<&str> = author.split([' ', '\u{a0}']).collect();
    let first = words
        .iter()
        .position(|word| word.starts_with(|char: char| char.is_lowercase()))
        .filter(|at| *at > 0)
        .unwrap_or(words.len() - 1);
    words[first..].join(" ")
}

fn boundary(text: &str, at: usize) -> bool {
    !text[..at]
        .chars()
        .next_back()
        .is_some_and(|char| char.is_alphanumeric() || char == '_')
}

/// The last year the line states.
fn year_in(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut found = None;
    for at in 0..bytes.len().saturating_sub(3) {
        let four = &bytes[at..at + 4];
        let plausible =
            (four[0] == b'1' && matches!(four[1], b'8' | b'9')) || four.starts_with(b"20");
        if !plausible || !four.iter().all(u8::is_ascii_digit) || !boundary(line, at) {
            continue;
        }
        let after = &line[at + 4..];
        let ends = !after
            .chars()
            .next()
            .is_some_and(|char| char.is_alphanumeric() || char == '_');
        // `2012.0815` is an arXiv number.
        let decimal =
            after.starts_with('.') && after[1..].starts_with(|c: char| c.is_ascii_digit());
        if ends && !decimal {
            found = Some(line[at..at + 4].to_owned());
        }
    }
    found
}
fn doi_in(line: &str) -> Option<String> {
    line.match_indices("10.").find_map(|(at, _)| {
        let rest = &line[at + 3..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if !boundary(line, at) || !(4..=9).contains(&digits) || !rest[digits..].starts_with('/') {
            return None;
        }
        let end = line[at..]
            .find(char::is_whitespace)
            .map_or(line.len(), |end| at + end);
        let doi = line[at..end].trim_end_matches(['.', ',', ';', ')']);
        (doi.len() > 3 + digits + 1).then(|| doi.to_owned())
    })
}
/// An arXiv identifier at the start of `text`: `1810.04805` or `hep-ex/9807003`.
fn arxiv_id(text: &str) -> Option<String> {
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    if digits(text) == 4 && text[4..].starts_with('.') {
        let number = digits(&text[5..]);
        return (4..=5)
            .contains(&number)
            .then(|| text[..5 + number].to_owned());
    }
    let archive = text
        .bytes()
        .take_while(|byte| byte.is_ascii_lowercase() || *byte == b'-')
        .count();
    if archive == 0 || &text[..archive] == "submit" {
        return None;
    }
    let mut rest = &text[archive..];
    if rest.starts_with('.') && rest.len() > 3 && rest.is_char_boundary(3) {
        rest = &rest[3..];
    }
    let number = rest.strip_prefix('/')?;
    (digits(number) == 7).then(|| format!("{}/{}", &text[..archive], &number[..7]))
}
fn arxiv_in(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    for mark in ["arxiv:", "arxiv.org/abs/", "arxiv.org/pdf/"] {
        for (at, _) in lower.match_indices(mark) {
            let rest = line[at + mark.len()..].trim_start();
            if let Some(id) = arxiv_id(rest) {
                return Some(id);
            }
        }
    }
    None
}

fn links(content: &[Inline], out: &mut Vec<String>) {
    for item in content {
        if let Inline::Wrapped(wrap, children) = item {
            if let Wrap::Link(href) = wrap {
                out.push(href.clone());
            }
            links(children, out);
        }
    }
}

/// An entry as the Reader lists it. Its fields come from what the source marks: `\bibinfo`,
/// or the parts `\newblock` separates. The whole citation stays as one line of text.
pub(super) fn reference(id: String, label: String, content: &[Inline]) -> Reference {
    let marked = model::plain(content);
    let mut line = String::with_capacity(marked.len());
    let mut parts = vec![String::new()];
    let mut fields: Vec<(char, String)> = Vec::new();
    let mut open: Vec<usize> = Vec::new();
    let mut chars = marked.chars();
    while let Some(char) = chars.next() {
        match char {
            BLOCK => {
                line.push(' ');
                parts.push(String::new());
            }
            FIELD => {
                if let Some(code) = chars.next() {
                    open.push(fields.len());
                    fields.push((code, String::new()));
                }
            }
            FIELD_END => {
                open.pop();
            }
            char => {
                line.push(char);
                if let Some(part) = parts.last_mut() {
                    part.push(char);
                }
                for at in &open {
                    fields[*at].1.push(char);
                }
            }
        }
    }
    let line = clean(&line);
    let field = |code: char| {
        fields
            .iter()
            .filter(|(found, _)| *found == code)
            .map(|(_, value)| clean(value))
            .find(|value| !value.is_empty())
    };
    let bare = |text: &str| clean(text).trim_end_matches(['.', ',']).trim().to_owned();
    let parts: Vec<String> = parts
        .iter()
        .map(|part| clean(part))
        .filter(|part| !part.is_empty())
        .collect();
    let mut authors: Vec<String> = fields
        .iter()
        .filter(|(code, _)| *code == 'a')
        .map(|(_, value)| clean(value))
        .collect();
    let mut title = field('t');
    let mut venue = field('j');
    if let (None, [first, second, rest @ ..]) = (&title, parts.as_slice()) {
        title = Some(bare(second));
        if authors.is_empty() {
            authors = author_list(first);
        }
        venue = venue.or_else(|| {
            let rest = bare(&rest.join(" "));
            let dated = year_in(&rest).and_then(|year| rest.strip_suffix(&year).map(bare));
            Some(dated.unwrap_or(rest)).filter(|venue| !venue.is_empty())
        });
    }
    let mut addresses = Vec::new();
    links(content, &mut addresses);
    let all = addresses.join(" ");
    let doi = field('d')
        .and_then(|value| doi_in(&value))
        .or_else(|| doi_in(&line))
        .or_else(|| {
            addresses
                .iter()
                .filter(|href| href.contains("doi.org/"))
                .find_map(|href| doi_in(href))
        });
    let arxiv = field('e')
        .and_then(|value| arxiv_id(&value))
        .or_else(|| arxiv_in(&line))
        .or_else(|| arxiv_in(&all));
    let (doi, arxiv) = identifiers(doi, arxiv);
    Reference {
        id,
        label,
        authors,
        year: field('y')
            .and_then(|year| year_in(&year))
            .or_else(|| year_in(&line)),
        title: title.filter(|title| !title.is_empty()),
        venue,
        doi,
        arxiv,
        url: addresses.into_iter().next(),
        text: line,
    }
}
/// arXiv's own DOI names an arXiv paper, so the reference opens it there.
fn identifiers(doi: Option<String>, arxiv: Option<String>) -> (Option<String>, Option<String>) {
    let own = doi.as_deref().and_then(|doi| {
        let lower = doi.to_ascii_lowercase();
        arxiv_id(lower.strip_prefix("10.48550/arxiv.")?)
    });
    match own {
        Some(own) => (None, arxiv.or(Some(own))),
        None => (doi, arxiv),
    }
}

/// `key` as part of an id that a link and `reader-source.ts` both take.
fn safe_key(key: &str) -> String {
    key.chars()
        .take(96)
        .map(|char| match char {
            char if char.is_ascii_alphanumeric() || ".:-".contains(char) => char,
            _ => '-',
        })
        .collect()
}

impl Converter<'_> {
    // Citing.

    pub(super) fn cite_keys(&mut self, keys: &str) {
        for key in keys.split(',').map(str::trim).filter(|key| !key.is_empty()) {
            if key == "*" {
                self.bibliography.everything = true;
            } else if self.bibliography.seen.insert(key.to_owned()) {
                self.bibliography.cited.push(key.to_owned());
            }
        }
    }
    pub(super) fn cite(&mut self, tok: Tok, kind: CiteKind) -> Result<()> {
        let name = self.name(tok).unwrap_or_else(|| "".into());
        self.star()?;
        if &*name == "citetext" {
            let mut toks = vec![Tok::Char('(')];
            toks.extend(self.argument()?);
            toks.push(Tok::Char(')'));
            self.input.push(toks);
            return Ok(());
        }
        let several = matches!(&*name, "parencites" | "autocites" | "textcites");
        loop {
            // Only a bracket on the same line as the command is a note: `\cite{a} [sic]`.
            let first = self.optional()?;
            let second = if first.is_some() {
                self.optional()?
            } else {
                None
            };
            let (before, after) = match (first, second) {
                (Some(before), Some(after)) => (before, after),
                (after, _) => (Vec::new(), after.unwrap_or_default()),
            };
            let keys = self.word()?;
            self.cite_keys(&keys);
            let citation = Citation {
                kind,
                keys: keys
                    .split(',')
                    .map(|key| key.trim().to_owned())
                    .filter(|key| !key.is_empty())
                    .collect(),
                before: self.inline_of(before)?,
                after: self.inline_of(after)?,
            };
            if !citation.keys.is_empty() {
                self.inline(Inline::Pending(Box::new(Pending::Cite(citation))));
            }
            if !several || !matches!(self.peek()?, Tok::Open | Tok::Char('[')) {
                return Ok(());
            }
            self.space();
        }
    }
    /// The Reader's id of a cited work.
    pub(super) fn reference_id(&self, key: &str) -> Option<String> {
        let known = self
            .article
            .references
            .iter()
            .any(|reference| reference.id == key);
        if known {
            return Some(key.to_owned());
        }
        let work = *self.bibliography.works.get(key)?;
        Some(self.bibliography.shown[work].id.clone())
    }
    /// A citation as the paper's style writes it, each work linked on its own.
    pub(super) fn cited(&self, citation: Citation) -> Vec<Inline> {
        use CiteKind as K;
        let bibliography = &self.bibliography;
        let text = |text: &str| Inline::Text(text.to_owned());
        let numbered = bibliography.numbered;
        let kind = match citation.kind {
            K::Footnote => K::Parenthetical,
            K::Plain if numbered => K::Parenthetical,
            K::Plain if bibliography.biblatex => K::Bare,
            K::Plain if bibliography.parenthetical => K::Parenthetical,
            K::Plain => K::Textual,
            kind => kind,
        };
        let raised = kind == K::Superscript
            || (numbered && bibliography.superscript && kind == K::Parenthetical);
        let (open, close) = if numbered || bibliography.square {
            ("[", "]")
        } else {
            ("(", ")")
        };
        let mut works = Vec::new();
        for key in &citation.keys {
            let work = bibliography
                .works
                .get(key.as_str())
                .map(|at| &bibliography.shown[*at]);
            let linked = |shown: String| match work {
                Some(work) => Inline::Wrapped(
                    Wrap::Ref {
                        target: work.id.clone(),
                        cites: true,
                    },
                    vec![Inline::Text(shown)],
                ),
                None => text("?"),
            };
            let Some(work) = work else {
                works.push(vec![text("?")]);
                continue;
            };
            let author = if work.author.is_empty() {
                &work.label
            } else {
                &work.author
            };
            let year = if work.year.is_empty() {
                "n.d."
            } else {
                &work.year
            };
            works.push(match kind {
                K::Alias | K::AliasParenthetical => {
                    let alias = bibliography.aliases.get(key).unwrap_or(author);
                    vec![linked(alias.clone())]
                }
                K::Author => vec![linked(author.clone())],
                K::Year => vec![linked(year.to_owned())],
                K::YearParenthetical => vec![linked(year.to_owned())],
                K::Title => vec![linked(if work.title.is_empty() {
                    author.clone()
                } else {
                    work.title.clone()
                })],
                K::Textual | K::BareTextual if numbered => {
                    vec![
                        text(&format!("{author} ")),
                        text(open),
                        linked(work.label.clone()),
                        text(close),
                    ]
                }
                _ if numbered => vec![linked(work.label.clone())],
                K::Textual => {
                    if citation.keys.len() == 1 && !citation.after.is_empty() {
                        let mut out = vec![linked(format!("{author} {open}{year}")), text(", ")];
                        out.extend(citation.after.iter().cloned());
                        out.push(text(close));
                        out
                    } else {
                        vec![linked(format!("{author} {open}{year}{close}"))]
                    }
                }
                K::BareTextual => vec![linked(format!("{author} {year}"))],
                _ => {
                    let comma = if bibliography.spaced_year { "" } else { "," };
                    vec![linked(format!("{author}{comma} {year}"))]
                }
            });
        }
        let separator = match kind {
            _ if raised => ",",
            K::Textual | K::BareTextual => "; ",
            _ if numbered => ", ",
            K::Author | K::Year | K::YearParenthetical => ", ",
            _ => "; ",
        };
        let mut out = Vec::new();
        let bracketed = matches!(
            kind,
            K::Parenthetical | K::YearParenthetical | K::AliasParenthetical
        ) && !raised;
        if bracketed {
            out.push(text(open));
        }
        if !citation.before.is_empty() {
            out.extend(citation.before);
            out.push(text(" "));
        }
        for (index, work) in works.into_iter().enumerate() {
            if index > 0 {
                out.push(text(separator));
            }
            out.extend(work);
        }
        let noted = kind == K::Textual && !numbered && citation.keys.len() == 1;
        if !citation.after.is_empty() && !noted {
            out.push(text(", "));
            out.extend(citation.after);
        }
        if bracketed {
            out.push(text(close));
        }
        if raised {
            return vec![Inline::Wrapped(Wrap::Sup, out)];
        }
        out
    }

    // Listing.

    /// `\bibliography` or `\printbibliography`: the list goes at the end of the document,
    /// and the Reader heads it itself.
    pub(super) fn place_bibliography(&mut self) -> Result<()> {
        self.end_paragraph()?;
        self.drop_references_heading();
        Ok(())
    }
    fn drop_references_heading(&mut self) {
        let heading = match self.out.blocks.last() {
            Some(Block::Heading { children, .. }) => model::plain(children).trim().to_lowercase(),
            _ => return,
        };
        let known = [
            "references",
            "bibliography",
            "literature cited",
            "referencias",
            "bibliografía",
            "références",
            "bibliographie",
            "literatur",
            "literaturverzeichnis",
        ];
        if known.contains(&heading.as_str()) {
            self.out.blocks.pop();
        }
    }
    pub(super) fn begin_references(&mut self, closer: Closer) -> Result<()> {
        self.end_paragraph()?;
        self.drop_references_heading();
        self.bibliography.current = None;
        self.begin_container(closer, Env::Bibliography);
        Ok(())
    }
    pub(super) fn bibliography_item(&mut self) -> Result<()> {
        let label = self.optional()?;
        let key = self.word()?;
        if self
            .out
            .find(|env| matches!(env, Env::Bibliography))
            .is_none()
        {
            return Ok(());
        }
        self.close_groups()?;
        self.end_paragraph()?;
        let blocks = std::mem::take(&mut self.out.blocks);
        self.finish_item(blocks);
        let label = match label {
            Some(toks) => Some(self.text_of(toks)?).filter(|label| !label.is_empty()),
            None => None,
        };
        self.bibliography.current = Some(Item {
            key,
            label,
            ..Item::default()
        });
        Ok(())
    }
    fn finish_item(&mut self, blocks: Vec<Block>) {
        if let Some(mut item) = self.bibliography.current.take() {
            item.content = without_breaks(model::joined(blocks));
            self.bibliography.items.push(item);
        }
    }
    pub(super) fn end_references(&mut self, blocks: Vec<Block>) -> Result<()> {
        if self.bibliography.current.is_some() || !self.bibliography.items.is_empty() {
            self.finish_item(blocks);
            return Ok(());
        }
        // A list with no \bibitem is text after all.
        self.out.blocks.extend(blocks);
        Ok(())
    }

    /// Finds the works the paper lists and gives each its label.
    pub(super) fn finish_bibliography(&mut self) -> Result<()> {
        if self.bibliography.items.is_empty() && !self.generated {
            let stem = format!("{}.bbl", self.sources.stem());
            if !self.read_references(&stem)? {
                let only = self.sources.only_with("bbl");
                if let Some(only) = only.filter(|only| *only != stem) {
                    self.read_references(&only)?;
                }
            }
            if self.bibliography.items.is_empty() {
                self.read_databases()?;
            }
        }
        // The body is over, and what follows still reads text from the entries.
        self.in_body = true;
        self.done = false;
        let items = std::mem::take(&mut self.bibliography.items);
        let author_year = self.bibliography.author_year()
            && items.iter().any(|item| {
                item.entry.is_some() || item.label.as_deref().is_some_and(|l| natural(l).is_some())
            });
        self.bibliography.numbered = !author_year;
        for (index, item) in items.into_iter().enumerate() {
            let id = self.reference_place(&item.key);
            let short_label = item.label.as_deref().and_then(natural);
            let number = (index + 1).to_string();
            let label = match (&item.label, author_year) {
                (Some(label), false) if short_label.is_none() => label.clone(),
                _ => number,
            };
            let mut found = match &item.entry {
                Some(entry) => self.database_reference(id.clone(), label, entry)?,
                None => reference(id.clone(), label, &item.content),
            };
            let (author, year) = match (short_label, &item.entry) {
                (Some(named), _) => named,
                (None, Some(entry)) => {
                    let mut families = Vec::new();
                    for name in entry.names.iter().take(3).filter(|name| !name.is_others()) {
                        let toks = self.lex(&name.family);
                        families.push(self.text_of(toks)?);
                    }
                    let others = entry.names.iter().any(Name::is_others);
                    let mut year = found.year.clone().unwrap_or_default();
                    if let Some(extra) = entry.field(&[EXTRA_YEAR]) {
                        year.push_str(extra);
                    }
                    (short(&families, others), year)
                }
                (None, None) => {
                    let families: Vec<String> = found.authors.iter().map(|a| family(a)).collect();
                    let year = found.year.clone().unwrap_or_default();
                    (short(&families, false), year)
                }
            };
            if author_year && !author.is_empty() {
                found.label = if year.is_empty() {
                    author.clone()
                } else {
                    format!("{author} ({year})")
                };
            }
            self.count(1, found.text.len())?;
            self.bibliography
                .works
                .entry(item.key)
                .or_insert(self.bibliography.shown.len());
            self.bibliography.shown.push(Shown {
                id,
                label: found.label.clone(),
                author,
                year,
                title: found.title.clone().unwrap_or_default(),
            });
            self.article.references.push(found);
        }
        Ok(())
    }
    fn reference_place(&mut self, key: &str) -> String {
        let id = format!("ref-{}", safe_key(key));
        if self.numbers.ids.insert(id.clone()) {
            id
        } else {
            self.numbers.fresh("reference")
        }
    }

    /// Reads a `.bbl`. False when it holds no work.
    fn read_references(&mut self, path: &str) -> Result<bool> {
        let Some(text) = self.read_optional(path) else {
            return Ok(false);
        };
        if bibtex::is_data(&text) {
            let entries = bibtex::read_data(&text);
            self.bibliography.biblatex = true;
            self.add_entries(entries);
            return Ok(!self.bibliography.items.is_empty());
        }
        let out = std::mem::take(&mut self.out);
        let current = self.numbers.current.take();
        let done = std::mem::replace(&mut self.done, false);
        self.names.at_letter = false;
        self.in_body = true;
        self.input.barrier();
        self.input
            .push_text(Text::new(text, path.into(), "".into(), false));
        self.run()?;
        self.close_all()?;
        self.input.lift();
        self.done = done;
        self.numbers.current = current;
        self.out = out;
        Ok(!self.bibliography.items.is_empty())
    }
    fn read_databases(&mut self) -> Result<()> {
        let mut found: HashMap<String, Entry> = HashMap::new();
        let mut order = Vec::new();
        // A macro can write the same name, or new ones, any number of times.
        let mut named = HashSet::new();
        for file in std::mem::take(&mut self.bibliography.files) {
            if named.len() >= MAX_DATABASES || !named.insert(file.clone()) {
                continue;
            }
            let Some((path, _)) = self.sources.find("", &file, &[".bib", ""]) else {
                continue;
            };
            let Some(text) = self.read_optional(&path) else {
                continue;
            };
            self.input.charge(text.len())?;
            let wanted =
                |key: &str| self.bibliography.everything || self.bibliography.seen.contains(key);
            for entry in bibtex::read(&text, wanted) {
                if !found.contains_key(&entry.key) {
                    order.push(entry.key.clone());
                    found.insert(entry.key.clone(), entry);
                }
            }
        }
        // Citation order, then the rest as the files list them.
        let mut entries = Vec::with_capacity(found.len());
        for key in self.bibliography.cited.iter().chain(&order) {
            entries.extend(found.remove(key));
        }
        let style = self.bibliography.style.to_ascii_lowercase();
        let unsorted = self.bibliography.unsorted
            || [
                "unsrt", "ieeetr", "ieeetran", "-num", "apsrev", "nature", "siam", "iopart",
            ]
            .iter()
            .any(|unsorted| style.contains(unsorted));
        if !unsorted {
            let key = |entry: &Entry| {
                let family = entry
                    .names
                    .first()
                    .map_or(entry.key.as_str(), |name| name.family.as_str());
                let plain = |text: &str| {
                    text.chars()
                        .filter(|char| char.is_alphanumeric() || *char == ' ')
                        .collect::<String>()
                        .to_lowercase()
                };
                (
                    plain(family),
                    entry.field(&["year", "date"]).unwrap_or("").to_owned(),
                    plain(entry.field(&["title"]).unwrap_or("")),
                )
            };
            entries.sort_by_cached_key(key);
        }
        self.add_entries(entries);
        Ok(())
    }
    fn add_entries(&mut self, mut entries: Vec<Entry>) {
        // Styles that print numbers alone, whatever natbib would do with the others.
        let style = self.bibliography.style.to_ascii_lowercase();
        if self.bibliography.numeric.is_none()
            && matches!(
                style.as_str(),
                "plain" | "unsrt" | "abbrv" | "ieeetr" | "siam" | "ieeetran"
            )
        {
            self.bibliography.numeric = Some(true);
        }
        // Two works of the same authors and year are 2012a and 2012b.
        let mut same: HashMap<(String, String), Vec<usize>> = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            let families: Vec<String> = entry
                .names
                .iter()
                .take(3)
                .map(|name| name.family.clone())
                .collect();
            let year = entry.field(&["year", "date"]).unwrap_or("").to_owned();
            if !families.is_empty() && !year.is_empty() {
                let group = same.entry((short(&families, false), year)).or_default();
                group.push(index);
            }
        }
        for group in same.into_values().filter(|group| group.len() > 1) {
            for (at, index) in group.into_iter().enumerate() {
                let letter = numbering::styled(at as i64 + 1, 'a');
                entries[index].fields.insert(EXTRA_YEAR.to_owned(), letter);
            }
        }
        let items = entries.into_iter().map(|entry| Item {
            key: entry.key.clone(),
            entry: Some(entry),
            ..Item::default()
        });
        self.bibliography.items.extend(items);
    }

    /// The Reader's reference for a database entry, whose fields say what each part is.
    fn database_reference(
        &mut self,
        id: String,
        label: String,
        entry: &Entry,
    ) -> Result<Reference> {
        let mut shown = |names: &[&str]| -> Result<Option<String>> {
            let Some(value) = entry.field(names) else {
                return Ok(None);
            };
            let toks = self.lex(value);
            Ok(Some(self.text_of(toks)?).filter(|text| !text.is_empty()))
        };
        let title = shown(&["title"])?;
        let venue = shown(&[
            "journal",
            "journaltitle",
            "booktitle",
            "howpublished",
            "school",
            "institution",
            "publisher",
        ])?;
        let volume = shown(&["volume"])?;
        let number = shown(&["number"])?;
        let pages = shown(&["pages"])?;
        let year = shown(&["year", "date"])?;
        let mut authors = Vec::new();
        for name in entry.names.iter().filter(|name| !name.is_others()) {
            let toks = self.lex(&format!("{} {}", name.given, name.family));
            authors.push(self.text_of(toks)?);
        }
        let others = entry.names.iter().any(Name::is_others);
        let mut text = String::new();
        let mut add = |part: &str, before: &str| {
            if part.is_empty() {
                return;
            }
            if !text.is_empty() {
                let ended = text.ends_with(['.', '?', '!']) && before.starts_with('.');
                text.push_str(if ended { &before[1..] } else { before });
            }
            text.push_str(part);
        };
        let line = match authors.as_slice() {
            [] => String::new(),
            names if others => format!("{} et al.", names.join(", ")),
            [one] => one.clone(),
            [one, two] => format!("{one} and {two}"),
            [names @ .., last] => format!("{}, and {last}", names.join(", ")),
        };
        add(&line, "");
        add(title.as_deref().unwrap_or(""), ". ");
        add(venue.as_deref().unwrap_or(""), ". ");
        let mut place = volume.unwrap_or_default();
        if let Some(number) = number {
            place.push_str(&format!("({number})"));
        }
        if let Some(pages) = pages {
            if !place.is_empty() {
                place.push(':');
            }
            place.push_str(&pages);
        }
        add(&place, ", ");
        add(year.as_deref().unwrap_or(""), ", ");
        if !text.is_empty() && !text.ends_with(['.', '?', '!']) {
            text.push('.');
        }
        let raw = |names: &[&str]| entry.field(names).map(blocks::unescaped);
        let doi = raw(&["doi"]).and_then(|value| doi_in(&value));
        let arxiv = raw(&["eprint"])
            .and_then(|value| arxiv_id(value.trim_start_matches("arXiv:")))
            .or_else(|| venue.as_deref().and_then(arxiv_in))
            .or_else(|| raw(&["url", "note"]).and_then(|value| arxiv_in(&value)));
        let (doi, arxiv) = identifiers(doi, arxiv);
        Ok(Reference {
            id,
            label,
            authors,
            year: year.as_deref().and_then(year_in),
            title,
            venue,
            doi,
            arxiv,
            url: raw(&["url", "howpublished"])
                .and_then(|value| safe_url(value.trim_start_matches("\\url"))),
            text,
        })
    }
}

/// The letter that tells apart two works of one author and year.
const EXTRA_YEAR: &str = " extra year";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_states_its_year_and_identifiers() {
        let line = "A. Vaswani. Attention is all you need. arXiv:1706.03762, 2017.";
        assert_eq!(year_in(line).as_deref(), Some("2017"));
        assert_eq!(arxiv_in(line).as_deref(), Some("1706.03762"));
        assert_eq!(
            arxiv_in("arXiv: math.GT/0309136").as_deref(),
            Some("math/0309136")
        );
        assert_eq!(arxiv_in("arXiv:submit/1234567"), None);
        assert_eq!(year_in("arXiv:2012.0815"), None);
        assert_eq!(
            doi_in("See doi:10.1103/PhysRevLett.116.061102.").as_deref(),
            Some("10.1103/PhysRevLett.116.061102")
        );
    }

    #[test]
    fn author_lines_keep_initials_with_their_name() {
        assert_eq!(
            author_list("A. Vaswani, N. Shazeer, and I. Polosukhin."),
            ["A. Vaswani", "N. Shazeer", "I. Polosukhin"]
        );
        assert_eq!(
            author_list("Vaswani, A., Shazeer, N. M. and Li, X."),
            ["A. Vaswani", "N. M. Shazeer", "X. Li"]
        );
        assert_eq!(family("L. van der Maaten"), "van der Maaten");
    }

    #[test]
    fn natural_labels_split_at_the_year() {
        assert_eq!(
            natural("Smith et al.(2012)Smith, Jones, and Lee"),
            Some(("Smith et al.".into(), "2012".into()))
        );
        assert_eq!(natural("ABC12"), None);
    }
}
