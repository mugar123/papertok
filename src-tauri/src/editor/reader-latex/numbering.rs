//! LaTeX's counters, labels and references. A reference can come before what it names, so
//! it stays pending until the whole source is read.
use super::*;
use bibliography::Citation;
use model::{plain, Block, Inline, Wrap};

/// Counters that print one another (`\numberwithin`), before a cycle is cut.
const MAX_PARENTS: usize = 8;

/// What a `\label` names.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Anchor {
    /// The Reader block to land on. Paragraphs have none: a theorem's label lands on its section.
    pub id: Option<String>,
    pub section: Option<String>,
    pub number: Rc<str>,
    /// The counter or environment, which decides the word `\cref` and `\autoref` add.
    pub kind: Rc<str>,
    pub title: Rc<str>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Pending {
    Reference {
        kind: RefKind,
        keys: Vec<String>,
    },
    /// `\hyperref[label]{…}`.
    Label {
        key: String,
        children: Vec<Inline>,
    },
    /// `\hyperlink{target}{…}`.
    Link {
        target: String,
        children: Vec<Inline>,
    },
    Cite(Citation),
}

struct Counter {
    value: i64,
    style: char,
    /// The counter printed before this one, and what separates them.
    parent: Option<(String, &'static str)>,
    resets: Vec<String>,
}

pub(super) struct Theorem {
    pub title: Vec<Inline>,
    /// A title that counts, `\addtocounter{thm}{1}\arabic{thm}`, read anew each time.
    pub code: Vec<Tok>,
    pub counter: Option<String>,
}

/// An open `subequations`: its number, the letters used and the first equation's id, which
/// a label of the whole group lands on.
pub(super) struct SubEquations {
    pub parent: String,
    pub id: Option<String>,
    pub count: i64,
}

#[derive(Default)]
pub(super) struct Numbers {
    counters: HashMap<String, Counter>,
    pub labels: HashMap<String, Anchor>,
    pub targets: HashMap<String, Anchor>,
    /// What a `\label` here would name.
    pub current: Option<Anchor>,
    pub section: Option<String>,
    pub ids: HashSet<String>,
    pub theorems: HashMap<Rc<str>, Rc<Theorem>>,
    /// `\crefname`, by kind and by whether it is `\Crefname`.
    names: HashMap<(String, bool), (String, String)>,
    pub clever_capital: bool,
    pub clever_full: bool,
    pub appendix: bool,
    pub sub_equations: Option<SubEquations>,
    /// Macro calls so far.
    pub expansions: usize,
    /// References inside formulas, whose TeX holds only their place in this list.
    pub in_formulas: Vec<Pending>,
}

pub(super) fn styled(value: i64, style: char) -> String {
    let letter = |first: u8| {
        u8::try_from(value.saturating_sub(1))
            .ok()
            .filter(|at| *at < 26)
            .map_or_else(|| value.to_string(), |at| char::from(first + at).into())
    };
    match style {
        'I' => roman(value),
        'i' => roman(value).to_ascii_lowercase(),
        'A' => letter(b'A'),
        'a' => letter(b'a'),
        '*' => usize::try_from(value.saturating_sub(1))
            .ok()
            .and_then(|at| ["∗", "†", "‡", "§", "¶", "‖", "∗∗", "††", "‡‡"].get(at))
            .map_or_else(|| value.to_string(), |mark| (*mark).into()),
        _ => value.to_string(),
    }
}

fn roman(value: i64) -> String {
    if !(1..4000).contains(&value) {
        return value.to_string();
    }
    let mut rest = value;
    let mut out = String::new();
    for (amount, digits) in [
        (1000, "M"),
        (900, "CM"),
        (500, "D"),
        (400, "CD"),
        (100, "C"),
        (90, "XC"),
        (50, "L"),
        (40, "XL"),
        (10, "X"),
        (9, "IX"),
        (5, "V"),
        (4, "IV"),
        (1, "I"),
    ] {
        while rest >= amount {
            out.push_str(digits);
            rest -= amount;
        }
    }
    out
}

impl Numbers {
    fn counter(&mut self, name: &str) -> &mut Counter {
        self.counters
            .entry(name.to_owned())
            .or_insert_with(|| Counter {
                value: 0,
                style: '1',
                parent: None,
                resets: Vec::new(),
            })
    }
    pub fn declare(&mut self, name: &str, within: Option<&str>) {
        self.counter(name);
        if let Some(within) = within {
            self.counter(within).resets.push(name.to_owned());
        }
    }
    pub fn has(&self, name: &str) -> bool {
        self.counters.contains_key(name)
    }
    pub fn value(&self, name: &str) -> i64 {
        self.counters.get(name).map_or(0, |counter| counter.value)
    }
    pub fn set(&mut self, name: &str, value: i64) {
        self.counter(name).value = value;
    }
    pub fn style(&mut self, name: &str, style: char) {
        self.counter(name).style = style;
    }
    pub fn parent(&mut self, name: &str, parent: &str, separator: &'static str) {
        self.counter(name).parent = Some((parent.to_owned(), separator));
        let resets = &mut self.counter(parent).resets;
        if !resets.iter().any(|reset| reset == name) {
            resets.push(name.to_owned());
        }
    }
    /// `\counterwithout`: the counter runs through the document, without its parent's number.
    pub fn free(&mut self, name: &str, parent: &str) {
        self.counter(name).parent = None;
        self.counter(parent).resets.retain(|reset| reset != name);
    }
    pub fn step(&mut self, name: &str) {
        let counter = self.counter(name);
        counter.value = counter.value.saturating_add(1);
        let mut pending = counter.resets.clone();
        let mut seen = HashSet::from([name.to_owned()]);
        while let Some(reset) = pending.pop() {
            if seen.insert(reset.clone()) {
                let counter = self.counter(&reset);
                counter.value = 0;
                pending.extend(counter.resets.iter().cloned());
            }
        }
    }
    /// A new block id, `fig-3`.
    pub fn fresh(&mut self, prefix: &str) -> String {
        let mut number = self.counter(&format!(" {prefix}")).value;
        loop {
            number += 1;
            let id = format!("{prefix}-{number}");
            if self.ids.insert(id.clone()) {
                self.counter(&format!(" {prefix}")).value = number;
                return id;
            }
        }
    }
    pub fn name_references(&mut self, kind: &str, capital: bool, one: String, many: String) {
        self.names.insert((kind.to_owned(), capital), (one, many));
    }
}

impl Converter<'_> {
    pub(super) fn default_numbers(&mut self) {
        let numbers = &mut self.numbers;
        numbers.set("secnumdepth", 3);
        numbers.parent("subsection", "section", ".");
        numbers.parent("subsubsection", "subsection", ".");
        numbers.parent("paragraph", "subsubsection", ".");
        numbers.parent("subparagraph", "paragraph", ".");
        numbers.style("part", 'I');
        for name in ["equation", "figure", "table", "algorithm", "footnote"] {
            numbers.declare(name, None);
        }
    }
    pub(super) fn set_class(&mut self, class: Class) {
        self.class = class;
        let numbers = &mut self.numbers;
        match class {
            Class::Book => {
                numbers.set("secnumdepth", 2);
                numbers.parent("section", "chapter", ".");
                for name in ["equation", "figure", "table"] {
                    numbers.parent(name, "chapter", ".");
                }
            }
            Class::RevTex | Class::Ieee => {
                let separator = if class == Class::Ieee { "-" } else { "\u{a0}" };
                numbers.style("section", 'I');
                numbers.style("subsection", 'A');
                numbers.style("table", 'I');
                numbers.parent("subsection", "section", separator);
                numbers.parent("subsubsection", "subsection", separator);
            }
            _ => {}
        }
    }
    pub(super) fn number_within(&mut self, name: &str, within: &str) {
        self.numbers.parent(name, within, ".");
    }
    pub(super) fn begin_appendix(&mut self) {
        self.numbers.appendix = true;
        let top = if self.class == Class::Book {
            "chapter"
        } else {
            "section"
        };
        self.numbers.set(top, 0);
        self.numbers.style(top, 'A');
        self.numbers.set("subsection", 0);
        let separator = match self.class {
            Class::RevTex | Class::Aas => "",
            Class::Elsevier => ".",
            _ => return,
        };
        self.numbers.style("subsection", '1');
        self.numbers.set("equation", 0);
        self.numbers.parent("equation", "section", separator);
    }

    /// What `\the<name>` prints.
    pub(super) fn counter_text(&mut self, name: &str) -> Result<String> {
        let mut out = String::new();
        let mut parts = Vec::new();
        let mut name = name.to_owned();
        for _ in 0..MAX_PARENTS {
            let command = format!("the{name}");
            let redefined = self
                .names
                .known(&command)
                .is_some_and(|known| matches!(known.meaning, Meaning::Macro(_)));
            if redefined {
                let tok = self.cs(&command);
                parts.push(self.text_of(vec![tok])?);
                break;
            }
            let counter = self.numbers.counter(&name);
            parts.push(styled(counter.value, counter.style));
            let Some((parent, separator)) = counter.parent.clone() else {
                break;
            };
            parts.push(separator.to_owned());
            name = parent;
        }
        for part in parts.iter().rev() {
            out.push_str(part);
        }
        Ok(out)
    }
    pub(super) fn counter_styled(&mut self, name: &str, style: char) -> String {
        styled(self.numbers.value(name), style)
    }

    /// Steps a counter and makes it what a `\label` names from here on.
    pub(super) fn number(
        &mut self,
        counter: &str,
        kind: &str,
        id: Option<String>,
    ) -> Result<String> {
        self.numbers.step(counter);
        let number = self.counter_text(counter)?;
        self.anchor(&number, kind, id, "");
        Ok(number)
    }
    pub(super) fn anchor(&mut self, number: &str, kind: &str, id: Option<String>, title: &str) {
        self.numbers.current = Some(Anchor {
            id,
            section: self.numbers.section.clone(),
            number: number.into(),
            kind: kind.into(),
            title: title.into(),
        });
    }
    pub(super) fn label(&mut self, key: String) {
        let anchor = self.numbers.current.clone().unwrap_or_else(|| Anchor {
            id: None,
            section: self.numbers.section.clone(),
            number: "".into(),
            kind: "".into(),
            title: "".into(),
        });
        self.numbers.labels.insert(key, anchor);
    }

    pub(super) fn begin_subequations(&mut self) -> Result<()> {
        self.numbers.step("equation");
        let parent = self.counter_text("equation")?;
        let id = self.numbers.fresh("eq");
        self.anchor(&parent, "equation", Some(id.clone()), "");
        self.numbers.sub_equations = Some(SubEquations {
            parent,
            id: Some(id),
            count: 0,
        });
        Ok(())
    }

    /// The number the class prints before a heading.
    pub(super) fn heading_label(&mut self, name: &str) -> Result<String> {
        let number = self.counter_text(name)?;
        let top = matches!(name, "section" | "chapter");
        Ok(match self.class {
            _ if name == "part" => format!("Part {number}"),
            Class::Article | Class::Book => number,
            Class::Ams | Class::Elsevier if top && self.numbers.appendix => {
                format!("Appendix {number}.")
            }
            Class::RevTex if top && self.numbers.appendix => format!("Appendix {number}:"),
            Class::Ieee if top && self.numbers.appendix => format!("Appendix {number}"),
            Class::RevTex | Class::Ieee => {
                let last = number.rsplit(['\u{a0}', '-']).next().unwrap_or(&number);
                if self.class == Class::Ieee && name == "subsubsection" {
                    format!("{last})")
                } else {
                    format!("{last}.")
                }
            }
            _ => format!("{number}."),
        })
    }

    /// `\newtheorem{name}[shared]{Title}[within]`, and thmtools' and llncs' own forms.
    pub(super) fn new_theorem(&mut self) -> Result<()> {
        let star = self.star()?;
        let options = self.optional()?.map(|toks| self.source_text(&toks));
        let name = self.word()?;
        if let Some(options) = options {
            // \declaretheorem[name=Theorem,numberwithin=section]{thm}
            let option = |key: &str| {
                options.split(',').find_map(|option| {
                    let (found, value) = option.split_once('=')?;
                    (found.trim() == key).then(|| value.trim().trim_matches(['{', '}']).to_owned())
                })
            };
            let shared = option("sibling").or_else(|| option("sharenumber"));
            let title = option("name")
                .or_else(|| option("title"))
                .unwrap_or_else(|| {
                    let mut chars = name.chars();
                    chars
                        .next()
                        .map(|first| first.to_uppercase().collect::<String>() + chars.as_str())
                        .unwrap_or_default()
                });
            let within = option("numberwithin")
                .or_else(|| option("within"))
                .or_else(|| option("parent"));
            let numbered = option("numbered").as_deref() != Some("no");
            let title = vec![Inline::Text(title)];
            self.add_theorem(&name, shared, (title, Vec::new()), within, numbered);
            return Ok(());
        }
        let shared = self.optional()?.map(|toks| self.source_text(&toks));
        let title = self.argument()?;
        let counts = |tok: &Tok| {
            matches!(
                self.command_of(*tok),
                Some(Command::StepCounter | Command::AddToCounter)
            )
        };
        let title = if title.iter().any(counts) {
            (Vec::new(), title)
        } else {
            (self.inline_of(title)?, Vec::new())
        };
        let within = self.optional()?.map(|toks| self.source_text(&toks));
        self.add_theorem(&name, shared, title, within, !star);
        Ok(())
    }
    fn add_theorem(
        &mut self,
        name: &str,
        shared: Option<String>,
        (title, code): (Vec<Inline>, Vec<Tok>),
        within: Option<String>,
        numbered: bool,
    ) {
        let counter = numbered.then(|| {
            let shared = shared.map(|shared| match self.numbers.theorems.get(shared.as_str()) {
                Some(theorem) => theorem.counter.clone().unwrap_or(shared),
                None => shared,
            });
            shared.unwrap_or_else(|| {
                self.numbers.declare(name, None);
                if let Some(within) = &within {
                    self.numbers.parent(name, within.trim(), ".");
                }
                name.to_owned()
            })
        });
        let theorem = Theorem {
            title,
            code,
            counter,
        };
        self.numbers.theorems.insert(name.into(), Rc::new(theorem));
    }

    // Resolving, once everything is numbered.

    pub(super) fn resolve_references(&mut self) -> Result<()> {
        let mut article = std::mem::take(&mut self.article);
        // An id is given before its block is known to stay: only those that did are linked.
        let works = article.references.iter().map(|work| work.id.clone());
        let mut ids: HashSet<String> = works.collect();
        ids.extend(article.notes.iter().map(|note| note.id.clone()));
        held_ids(&article.abstract_, &mut ids);
        held_ids(&article.body, &mut ids);
        self.numbers.ids = ids;
        self.article.references = std::mem::take(&mut article.references);
        article
            .title
            .retain(|item| !matches!(item, Inline::Pending(_)));
        self.settle(&mut article.title)?;
        self.settle_blocks(&mut article.abstract_)?;
        self.settle_blocks(&mut article.body)?;
        for note in &mut article.notes {
            self.settle(&mut note.content)?;
        }
        article.references = std::mem::take(&mut self.article.references);
        self.article = article;
        Ok(())
    }
    fn settle_blocks(&mut self, blocks: &mut [Block]) -> Result<()> {
        for block in blocks {
            match block {
                Block::Heading { children, .. } | Block::Paragraph(children) => {
                    self.settle(children)?;
                }
                Block::Equation { tex, .. } => self.settle_formula(tex)?,
                Block::List { items, .. } => {
                    for item in items {
                        self.settle_blocks(item)?;
                    }
                }
                Block::Figure {
                    images, caption, ..
                } => {
                    self.settle(caption)?;
                    for image in images {
                        self.settle(&mut image.caption)?;
                    }
                }
                Block::Table { caption, rows, .. } => {
                    self.settle(caption)?;
                    for cell in rows.iter_mut().flatten() {
                        self.settle(&mut cell.content)?;
                    }
                }
            }
        }
        Ok(())
    }
    fn settle(&mut self, content: &mut Vec<Inline>) -> Result<()> {
        let mut out = Vec::with_capacity(content.len());
        self.settle_into(content, &mut out)?;
        // One run of text for each stretch between two marks.
        for item in out {
            match (content.last_mut(), item) {
                (Some(Inline::Text(text)), Inline::Text(more)) => text.push_str(&more),
                (_, item) => content.push(item),
            }
        }
        Ok(())
    }
    fn settle_into(&mut self, from: &mut Vec<Inline>, content: &mut Vec<Inline>) -> Result<()> {
        for item in std::mem::take(from) {
            match item {
                Inline::Wrapped(wrap, mut children) => {
                    self.settle(&mut children)?;
                    // The mark of a footnote without text names nothing.
                    let lost = matches!(&wrap, Wrap::Ref { target, .. } if !self.numbers.ids.contains(target));
                    if lost {
                        content.append(&mut children);
                    } else {
                        content.push(Inline::Wrapped(wrap, children));
                    }
                }
                Inline::Math(mut tex) => {
                    self.settle_formula(&mut tex)?;
                    content.push(Inline::Math(tex));
                }
                Inline::Pending(pending) => {
                    let found = self.resolved(*pending)?;
                    self.count(found.len(), 0)?;
                    content.extend(found);
                }
                item => content.push(item),
            }
        }
        Ok(())
    }
    fn settle_formula(&mut self, tex: &mut String) -> Result<()> {
        if !tex.contains(math::REFERENCE) {
            return Ok(());
        }
        let mut out = String::with_capacity(tex.len());
        let mut rest = tex.as_str();
        while let Some(start) = rest.find(math::REFERENCE) {
            out.push_str(&rest[..start]);
            rest = &rest[start + math::REFERENCE.len_utf8()..];
            let end = rest.find(math::REFERENCE).unwrap_or(rest.len());
            if let Some(pending) = rest[..end]
                .parse::<usize>()
                .ok()
                .and_then(|index| self.numbers.in_formulas.get(index).cloned())
            {
                let found = plain(&self.resolved(pending)?);
                for char in found.chars() {
                    if "{}$&#%_^~\\".contains(char) {
                        out.push(if char == '\\' { ' ' } else { '\\' });
                    }
                    if char != '\\' {
                        out.push(char);
                    }
                }
            }
            rest = rest.get(end + math::REFERENCE.len_utf8()..).unwrap_or("");
        }
        out.push_str(rest);
        *tex = out;
        Ok(())
    }
    fn resolved(&mut self, pending: Pending) -> Result<Vec<Inline>> {
        Ok(match pending {
            Pending::Reference { kind, keys } => {
                // Counted before it is written out: a short list can name a long title often.
                for key in &keys {
                    let shown = self.numbers.labels.get(key).map_or(0, |anchor| {
                        anchor.number.len()
                            + match kind {
                                RefKind::Number | RefKind::Equation | RefKind::Panel => 0,
                                RefKind::Name => anchor.title.len(),
                                RefKind::Auto | RefKind::Page => {
                                    self.word_for(anchor, true, false, true).len()
                                }
                                RefKind::Clever { capital } => {
                                    self.word_for(anchor, capital, false, false).len()
                                }
                            }
                    });
                    self.count(0, shown)?;
                }
                self.references(kind, &keys)
            }
            Pending::Label { key, mut children } => {
                self.settle(&mut children)?;
                match self.numbers.labels.get(&key) {
                    Some(anchor) => self.linked(anchor, children),
                    None => children,
                }
            }
            Pending::Link {
                target,
                mut children,
            } => {
                self.settle(&mut children)?;
                match self.numbers.targets.get(&target) {
                    Some(anchor) => self.linked(anchor, children),
                    None => match self.reference_id(&target) {
                        Some(target) => vec![Inline::Wrapped(
                            Wrap::Ref {
                                target,
                                cites: true,
                            },
                            children,
                        )],
                        None => children,
                    },
                }
            }
            Pending::Cite(mut citation) => {
                self.settle(&mut citation.before)?;
                self.settle(&mut citation.after)?;
                for key in &citation.keys {
                    let shown = self.bibliography.shown_length(key);
                    self.count(0, shown)?;
                }
                self.cited(citation)
            }
        })
    }
    /// `children` as a link to what a label names, or as text when no block holds it.
    fn linked(&self, anchor: &Anchor, children: Vec<Inline>) -> Vec<Inline> {
        let target = [&anchor.id, &anchor.section]
            .into_iter()
            .flatten()
            .find(|id| self.numbers.ids.contains(*id));
        match target {
            Some(target) => vec![Inline::Wrapped(
                Wrap::Ref {
                    target: target.clone(),
                    cites: false,
                },
                children,
            )],
            None => children,
        }
    }

    fn references(&self, kind: RefKind, keys: &[String]) -> Vec<Inline> {
        let text = |text: &str| Inline::Text(text.to_owned());
        let mut out = Vec::new();
        let mut index = 0;
        while index < keys.len() {
            if index > 0 {
                let last = index + 1 == keys.len();
                out.push(text(if !last {
                    ", "
                } else if keys.len() == 2 {
                    " and "
                } else {
                    ", and "
                }));
            }
            let Some(anchor) = self.numbers.labels.get(&keys[index]) else {
                out.push(text("??"));
                index += 1;
                continue;
            };
            let equation = &*anchor.kind == "equation";
            let number = |anchor: &Anchor| {
                if anchor.number.is_empty() {
                    "??".to_owned()
                } else {
                    anchor.number.to_string()
                }
            };
            match kind {
                RefKind::Number => out.extend(self.linked(anchor, vec![text(&number(anchor))])),
                RefKind::Equation => {
                    let shown = format!("({})", number(anchor));
                    out.extend(self.linked(anchor, vec![text(&shown)]));
                }
                RefKind::Panel => {
                    let shown = number(anchor);
                    let panel = shown.trim_start_matches(|c: char| !c.is_ascii_alphabetic());
                    out.extend(self.linked(anchor, vec![Inline::Text(format!("({panel})"))]));
                }
                RefKind::Name => {
                    let shown = if anchor.title.is_empty() {
                        number(anchor)
                    } else {
                        anchor.title.to_string()
                    };
                    out.extend(self.linked(anchor, vec![Inline::Text(shown)]));
                }
                RefKind::Auto | RefKind::Page => {
                    let word = self.word_for(anchor, true, false, true);
                    let shown = [word.as_str(), &number(anchor)]
                        .iter()
                        .filter(|part| !part.is_empty())
                        .copied()
                        .collect::<Vec<_>>()
                        .join("\u{a0}");
                    out.extend(self.linked(anchor, vec![Inline::Text(shown)]));
                }
                RefKind::Clever { capital } => {
                    // Labels of one kind in a row share its word: `figs. 1 and 2`.
                    let mut end = index + 1;
                    while keys.get(end).is_some_and(|key| {
                        self.numbers
                            .labels
                            .get(key)
                            .is_some_and(|next| next.kind == anchor.kind)
                    }) {
                        end += 1;
                    }
                    let run = &keys[index..end];
                    let word = self.word_for(anchor, capital, run.len() > 1, false);
                    let shown = |anchor: &Anchor| {
                        if equation {
                            format!("({})", number(anchor))
                        } else {
                            number(anchor)
                        }
                    };
                    if let [_] = run {
                        let content = if word.is_empty() {
                            shown(anchor)
                        } else {
                            format!("{word}\u{a0}{}", shown(anchor))
                        };
                        out.extend(self.linked(anchor, vec![Inline::Text(content)]));
                    } else {
                        if !word.is_empty() {
                            out.push(Inline::Text(format!("{word}\u{a0}")));
                        }
                        for (at, key) in run.iter().enumerate() {
                            if at > 0 {
                                out.push(text(if at + 1 < run.len() { ", " } else { " and " }));
                            }
                            if let Some(anchor) = self.numbers.labels.get(key) {
                                out.extend(self.linked(anchor, vec![Inline::Text(shown(anchor))]));
                            }
                        }
                    }
                    index = end;
                    continue;
                }
            }
            index += 1;
        }
        out
    }

    /// The word before a number: hyperref's for `\autoref`, cleveref's for `\cref`.
    fn word_for(&self, anchor: &Anchor, capital: bool, many: bool, auto: bool) -> String {
        let kind = &*anchor.kind;
        if !auto {
            for (asked, other) in [(capital, false), (!capital, true)] {
                if let Some((one, plural)) = self.numbers.names.get(&(kind.to_owned(), asked)) {
                    let word = if many { plural } else { one };
                    return if other && capital {
                        capitalized(word)
                    } else {
                        word.clone()
                    };
                }
            }
        }
        // `\Cref` starts a sentence, so cleveref writes its word out.
        let short = !auto && !self.numbers.clever_full && !capital;
        let (one, plural) = match kind {
            "equation" if short => ("eq.", "eqs."),
            "equation" => ("equation", "equations"),
            "figure" | "subfigure" if short => ("fig.", "figs."),
            "figure" | "subfigure" => ("figure", "figures"),
            "table" => ("table", "tables"),
            "algorithm" => ("algorithm", "algorithms"),
            "listing" => ("listing", "listings"),
            "enumi" => ("item", "items"),
            "footnote" => ("footnote", "footnotes"),
            "appendix" => ("appendix", "appendices"),
            "part" => ("part", "parts"),
            "chapter" => ("chapter", "chapters"),
            "section" => ("section", "sections"),
            "subsection" | "subsubsection" | "paragraph" if auto => (kind, ""),
            "subsection" | "subsubsection" | "paragraph" => ("section", "sections"),
            _ => {
                let title = self
                    .numbers
                    .theorems
                    .get(kind)
                    .map(|theorem| plain(&theorem.title))
                    .unwrap_or_default();
                let title = if capital || auto {
                    title
                } else {
                    title.to_lowercase()
                };
                return if many && !title.is_empty() {
                    match title.strip_suffix('y') {
                        Some(stem) => format!("{stem}ies"),
                        None => format!("{title}s"),
                    }
                } else {
                    title
                };
            }
        };
        let word = if many { plural } else { one };
        // hyperref writes sections in lowercase and floats and equations with a capital.
        let raised = if auto {
            !matches!(
                kind,
                "section" | "subsection" | "subsubsection" | "paragraph" | "chapter" | "enumi"
            )
        } else {
            capital || self.numbers.clever_capital
        };
        if raised {
            capitalized(word)
        } else {
            word.to_owned()
        }
    }
}

/// The ids the blocks really have.
fn held_ids(blocks: &[Block], ids: &mut HashSet<String>) {
    for block in blocks {
        match block {
            Block::Paragraph(_) => {}
            Block::Heading { id, .. } => {
                ids.insert(id.clone());
            }
            Block::Equation { id, .. } | Block::Table { id, .. } => ids.extend(id.clone()),
            Block::Figure { id, images, .. } => {
                ids.extend(id.clone());
                ids.extend(images.iter().filter_map(|image| image.id.clone()));
            }
            Block::List { items, .. } => items.iter().for_each(|item| held_ids(item, ids)),
        }
    }
}

fn capitalized(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().collect::<String>() + chars.as_str()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_print_as_latex_styles_them() {
        assert_eq!(styled(4, 'I'), "IV");
        assert_eq!(styled(1994, 'i'), "mcmxciv");
        assert_eq!(styled(3, 'A'), "C");
        assert_eq!(styled(27, 'a'), "27");
        assert_eq!(styled(-1, 'A'), "-1");
        assert_eq!(styled(2, '*'), "†");
    }

    #[test]
    fn counters_that_reset_one_another_stop() {
        let mut numbers = Numbers::default();
        numbers.declare("a", Some("b"));
        numbers.declare("b", Some("a"));
        numbers.set("b", 4);
        numbers.step("a");
        assert_eq!((numbers.value("a"), numbers.value("b")), (1, 0));
    }
}
