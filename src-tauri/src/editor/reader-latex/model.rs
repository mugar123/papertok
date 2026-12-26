//! The Reader's `FullText`, as `src/utils/full-text.ts` declares it, before it becomes JSON.
use super::{numbering::Pending, *};
use serde_json::{json, Map, Value};

/// `parseNativeFullText` refuses a document with inlines nested deeper than 32.
const MAX_INLINE_DEPTH: usize = 28;
/// The same, for blocks nested deeper than 16.
const MAX_BLOCK_DEPTH: usize = 12;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Wrap {
    Em,
    Strong,
    Sup,
    Sub,
    Code,
    Link(String),
    Ref { target: String, cites: bool },
    Highlight { token: String, color: &'static str },
    Language(String),
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Inline {
    Text(String),
    Break,
    Math(String),
    Wrapped(Wrap, Vec<Inline>),
    /// A reference or citation whose number is known only once the whole source is read.
    Pending(Box<Pending>),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Image {
    /// Empty for a panel whose picture is missing, which keeps its place and caption.
    pub src: String,
    pub panel: Option<usize>,
    pub mime: Option<&'static str>,
    pub size: Option<(u32, u32)>,
    pub alt: Option<String>,
    pub id: Option<String>,
    pub label: Option<String>,
    pub caption: Vec<Inline>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Cell {
    pub header: bool,
    pub columns: usize,
    pub rows: usize,
    pub content: Vec<Inline>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Block {
    Heading {
        level: u8,
        id: String,
        label: Option<String>,
        children: Vec<Inline>,
    },
    Paragraph(Vec<Inline>),
    Equation {
        id: Option<String>,
        label: Option<String>,
        tex: String,
    },
    List {
        ordered: bool,
        items: Vec<Vec<Block>>,
    },
    Figure {
        id: Option<String>,
        label: Option<String>,
        images: Vec<Image>,
        caption: Vec<Inline>,
    },
    Table {
        id: Option<String>,
        label: Option<String>,
        caption: Vec<Inline>,
        rows: Vec<Vec<Cell>>,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Reference {
    pub id: String,
    pub label: String,
    pub authors: Vec<String>,
    pub year: Option<String>,
    pub title: Option<String>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub arxiv: Option<String>,
    pub url: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Note {
    pub id: String,
    pub label: String,
    pub content: Vec<Inline>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Issue {
    pub figure: bool,
    pub target: Option<String>,
    pub label: Option<String>,
}

#[derive(Default)]
pub(super) struct Article {
    pub title: Vec<Inline>,
    pub lang: Option<&'static str>,
    pub affiliations: Vec<String>,
    pub abstract_: Vec<Block>,
    pub body: Vec<Block>,
    pub references: Vec<Reference>,
    pub notes: Vec<Note>,
    pub issues: Vec<Issue>,
}

/// The text of `content`; a formula stays as its TeX.
pub(super) fn plain(content: &[Inline]) -> String {
    fn walk(content: &[Inline], out: &mut String) {
        for item in content {
            match item {
                Inline::Text(text) => out.push_str(text),
                Inline::Break => out.push('\n'),
                Inline::Math(tex) => out.push_str(&math::readable(tex)),
                Inline::Wrapped(_, children) => walk(children, out),
                Inline::Pending(_) => {}
            }
        }
    }
    let mut out = String::new();
    walk(content, &mut out);
    out
}

/// `text` on one line, with single spaces.
pub(super) fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

pub(super) fn blank(content: &[Inline]) -> bool {
    content.iter().all(|item| match item {
        Inline::Text(text) => text.trim().is_empty(),
        Inline::Break => true,
        Inline::Math(_) | Inline::Pending(_) => false,
        Inline::Wrapped(_, children) => blank(children),
    })
}

/// The blocks as one run of inline content, a line apart, as the Reader joins a list item's.
pub(super) fn joined(blocks: Vec<Block>) -> Vec<Inline> {
    let mut out: Vec<Inline> = Vec::new();
    let mut add = |run: Vec<Inline>| {
        if run.is_empty() {
            return;
        }
        if !out.is_empty() {
            out.push(Inline::Text("\n".into()));
        }
        out.extend(run);
    };
    for block in blocks {
        match block {
            Block::Heading { children, .. } | Block::Paragraph(children) => add(children),
            Block::Equation { tex, .. } => add(vec![Inline::Math(tex)]),
            Block::List { items, .. } => items.into_iter().for_each(|item| add(joined(item))),
            Block::Figure { caption, .. } => add(caption),
            Block::Table { caption, rows, .. } => {
                add(caption);
                for row in rows {
                    let mut cells = Vec::new();
                    for cell in row {
                        if !cells.is_empty() {
                            cells.push(Inline::Text(" ".into()));
                        }
                        cells.extend(cell.content);
                    }
                    add(cells);
                }
            }
        }
    }
    out
}

fn inline_json(item: &Inline, depth: usize) -> Value {
    match item {
        Inline::Text(text) => json!({ "t": "text", "text": text }),
        Inline::Break => json!({ "t": "break" }),
        Inline::Math(tex) => json!({ "t": "math", "mathml": "", "tex": tex }),
        Inline::Pending(_) => json!({ "t": "text", "text": "" }),
        Inline::Wrapped(_, children) if depth >= MAX_INLINE_DEPTH => {
            json!({ "t": "text", "text": plain(children) })
        }
        Inline::Wrapped(wrap, children) => {
            let children = inlines_json(children, depth + 1);
            match wrap {
                Wrap::Em => json!({ "t": "em", "children": children }),
                Wrap::Strong => json!({ "t": "strong", "children": children }),
                Wrap::Sup => json!({ "t": "sup", "children": children }),
                Wrap::Sub => json!({ "t": "sub", "children": children }),
                Wrap::Code => json!({ "t": "code", "children": children }),
                Wrap::Link(href) => json!({ "t": "link", "href": href, "children": children }),
                Wrap::Ref {
                    target,
                    cites: true,
                } => {
                    json!({ "t": "ref", "target": target, "cites": true, "children": children })
                }
                Wrap::Ref { target, .. } => {
                    json!({ "t": "ref", "target": target, "children": children })
                }
                Wrap::Highlight { token, color } => {
                    json!({ "t": "highlight", "token": token, "color": color, "children": children })
                }
                Wrap::Language(lang) => {
                    json!({ "t": "language", "lang": lang, "children": children })
                }
            }
        }
    }
}

fn inlines_json(content: &[Inline], depth: usize) -> Value {
    content
        .iter()
        .map(|item| inline_json(item, depth))
        .collect::<Vec<_>>()
        .into()
}

fn object(kind: &str) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("t".into(), kind.into());
    map
}

fn put(map: &mut Map<String, Value>, key: &str, value: Option<&str>) {
    if let Some(value) = value {
        map.insert(key.into(), value.into());
    }
}

/// What a list item's blocks hold, one run per block, as `blockInlines` lists them.
fn item_runs(blocks: &[Block]) -> Vec<&[Inline]> {
    let mut runs: Vec<&[Inline]> = Vec::new();
    for block in blocks {
        match block {
            Block::Heading { children, .. } | Block::Paragraph(children) => runs.push(children),
            Block::Equation { .. } => {}
            Block::List { items, .. } => {
                items.iter().for_each(|item| runs.extend(item_runs(item)));
            }
            Block::Figure {
                images, caption, ..
            } => {
                runs.extend(images.iter().map(|image| image.caption.as_slice()));
                runs.push(caption);
            }
            Block::Table { caption, rows, .. } => {
                runs.push(caption);
                runs.extend(rows.iter().flatten().map(|cell| cell.content.as_slice()));
            }
        }
    }
    runs
}

fn block_json(block: &Block, depth: usize) -> Value {
    let map = match block {
        Block::Heading {
            level,
            id,
            label,
            children,
        } => {
            let mut map = object("heading");
            map.insert("level".into(), (*level).into());
            put(&mut map, "id", Some(id));
            put(&mut map, "label", label.as_deref());
            map.insert("children".into(), inlines_json(children, 0));
            map
        }
        Block::Paragraph(children) => {
            let mut map = object("p");
            map.insert("children".into(), inlines_json(children, 0));
            map
        }
        Block::Equation { id, label, tex } => {
            let mut map = object("equation");
            put(&mut map, "id", id.as_deref());
            put(&mut map, "label", label.as_deref());
            put(&mut map, "tex", Some(tex));
            map
        }
        Block::List { ordered, items } => {
            let mut map = object("list");
            map.insert("ordered".into(), (*ordered).into());
            let runs = |item: &Vec<Block>| {
                let mut out = Vec::new();
                for run in item_runs(item) {
                    if !out.is_empty() {
                        out.push(json!({ "t": "text", "text": "\n" }));
                    }
                    out.extend(run.iter().map(|part| inline_json(part, 0)));
                }
                Value::from(out)
            };
            map.insert("items".into(), items.iter().map(runs).collect());
            if depth < MAX_BLOCK_DEPTH {
                let nested = |item: &Vec<Block>| Value::from(blocks_json(item, depth + 1));
                map.insert("itemBlocks".into(), items.iter().map(nested).collect());
            }
            map
        }
        Block::Figure {
            id,
            label,
            images,
            caption,
        } => {
            let mut map = object("figure");
            put(&mut map, "id", id.as_deref());
            put(&mut map, "label", label.as_deref());
            map.insert("images".into(), images.iter().map(image_json).collect());
            map.insert("caption".into(), inlines_json(caption, 0));
            map
        }
        Block::Table {
            id,
            label,
            caption,
            rows,
        } => {
            let mut map = object("table");
            put(&mut map, "id", id.as_deref());
            put(&mut map, "label", label.as_deref());
            map.insert("caption".into(), inlines_json(caption, 0));
            let cell = |cell: &Cell| {
                json!({
                    "header": cell.header,
                    "colSpan": cell.columns,
                    "rowSpan": cell.rows,
                    "content": inlines_json(&cell.content, 0),
                })
            };
            map.insert(
                "rows".into(),
                rows.iter()
                    .map(|row| Value::from(row.iter().map(cell).collect::<Vec<_>>()))
                    .collect(),
            );
            map
        }
    };
    map.into()
}

fn blocks_json(blocks: &[Block], depth: usize) -> Vec<Value> {
    blocks
        .iter()
        .map(|block| block_json(block, depth))
        .collect()
}

fn image_json(image: &Image) -> Value {
    let mut map = Map::new();
    map.insert("src".into(), image.src.as_str().into());
    if let Some(panel) = image.panel {
        map.insert("panelIndex".into(), panel.into());
    }
    put(&mut map, "mimeType", image.mime);
    if let Some((width, height)) = image.size {
        map.insert("width".into(), width.into());
        map.insert("height".into(), height.into());
    }
    put(&mut map, "alt", image.alt.as_deref());
    put(&mut map, "id", image.id.as_deref());
    put(&mut map, "label", image.label.as_deref());
    if !image.caption.is_empty() {
        map.insert("caption".into(), inlines_json(&image.caption, 0));
    }
    map.into()
}

fn reference_json(reference: &Reference) -> Value {
    let mut map = Map::new();
    put(&mut map, "id", Some(&reference.id));
    put(&mut map, "label", Some(&reference.label));
    map.insert("authors".into(), reference.authors.clone().into());
    put(&mut map, "year", reference.year.as_deref());
    put(&mut map, "title", reference.title.as_deref());
    put(&mut map, "venue", reference.venue.as_deref());
    put(&mut map, "doi", reference.doi.as_deref());
    put(&mut map, "arxiv", reference.arxiv.as_deref());
    put(&mut map, "url", reference.url.as_deref());
    put(&mut map, "text", Some(&reference.text));
    map.into()
}

impl Article {
    pub fn json(&self) -> Value {
        let mut map = Map::new();
        map.insert("source".into(), "editor".into());
        map.insert("sourceUrl".into(), "".into());
        put(&mut map, "lang", self.lang);
        if !self.affiliations.is_empty() {
            map.insert("affiliations".into(), self.affiliations.clone().into());
        }
        if !blank(&self.title) {
            map.insert(
                "title".into(),
                json!({ "t": "heading", "level": 1, "children": inlines_json(&self.title, 0) }),
            );
        }
        map.insert("abstract".into(), blocks_json(&self.abstract_, 0).into());
        map.insert("body".into(), blocks_json(&self.body, 0).into());
        map.insert(
            "references".into(),
            self.references.iter().map(reference_json).collect(),
        );
        let note = |note: &Note| json!({ "id": note.id, "label": note.label, "content": inlines_json(&note.content, 0) });
        map.insert("notes".into(), self.notes.iter().map(note).collect());
        let conversions = self.issues.iter().filter(|issue| !issue.figure).count();
        map.insert("conversionErrors".into(), conversions.into());
        let issue = |issue: &Issue| {
            let mut map = Map::new();
            let kind = if issue.figure { "figure" } else { "conversion" };
            put(&mut map, "kind", Some(kind));
            put(&mut map, "target", issue.target.as_deref());
            put(&mut map, "label", issue.label.as_deref());
            Value::from(map)
        };
        map.insert(
            "readingIssues".into(),
            self.issues.iter().map(issue).collect(),
        );
        map.into()
    }
}
