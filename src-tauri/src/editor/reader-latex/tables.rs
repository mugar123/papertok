//! Tables: rows of cells, their spans, and which rows are the header.
use super::*;
use environments::Env;
use figures::FloatKind;
use model::{Block, Cell, Inline, Wrap};

/// Rows before the first rule that are still a header, for booktabs' rules and for `\hline`.
const MAX_HEADER: usize = 4;
const MAX_LINED_HEADER: usize = 2;
/// The most columns one cell may span.
const MAX_SPAN: usize = 1000;

#[derive(Default)]
struct Row {
    cells: Vec<Vec<Tok>>,
    /// The rule over it, when it crosses the whole table.
    rule: Option<Rule>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Rule {
    Middle,
    Line,
}

#[derive(Default)]
struct Rows {
    rows: Vec<Row>,
    /// Rows a `longtable` repeats over pages, and those it prints at the foot.
    repeated: usize,
    /// How many rows stand before `\endfirsthead` or `\endhead`.
    head: Option<usize>,
    caption: Option<Vec<Tok>>,
    labels: Vec<String>,
}

fn covers(command: &str) -> Option<Rule> {
    match command {
        "midrule" | "toprule" | "bottomrule" | "specialrule" | "colrule" => Some(Rule::Middle),
        "hline" | "Xhline" | "hhline" | "Hline" | "tableline" => Some(Rule::Line),
        _ => None,
    }
}

fn is_blank(toks: &[Tok]) -> bool {
    toks.iter().all(|tok| matches!(tok, Tok::Space | Tok::Par))
}

impl Converter<'_> {
    pub(super) fn tabular(&mut self, name: &str) -> Result<()> {
        let base = name.trim_end_matches('*');
        match base {
            "tabu" | "longtabu" => {
                // `to 5cm {columns}`
                while !matches!(self.peek()?, Tok::Open | Tok::Stop | Tok::Par) {
                    self.next()?;
                }
                self.skip_arguments("m")?;
            }
            "tabularx" | "tabulary" | "xltabular" => self.skip_arguments("omom")?,
            "NiceTabular" => self.skip_arguments("omo")?,
            _ if name == "tabular*" => self.skip_arguments("mom")?,
            _ => self.skip_arguments("om")?,
        }
        let long = matches!(
            base,
            "longtable" | "longtabu" | "xltabular" | "supertabular" | "xtabular" | "mpxtabular"
        );
        let nested = self.out.inline_only;
        if !nested {
            self.end_paragraph()?;
        }
        let rows = self.table_rows(name, None)?;
        // The pictures of a float set in columns belong to the float.
        let own = self.pictures.open.is_empty();
        if own {
            self.pictures.open.push(Vec::new());
        }
        let caption = rows.caption.clone().filter(|_| long);
        let labels = rows.labels.clone();
        let header = header_rows(&rows);
        // What a cell draws in a line is a mark, except in a figure set in columns.
        let marks = self.pictures.marks;
        self.pictures.marks |= own
            || self
                .out
                .find(|env| matches!(env, Env::Float(_)))
                .is_some_and(
                    |env| matches!(env, Env::Float(float) if float.kind == FloatKind::Table),
                );
        let cells = self.cells(rows, header)?;
        self.pictures.marks = marks;
        let pictures = if own {
            self.pictures.open.pop().unwrap_or_default()
        } else {
            Vec::new()
        };
        let blank = cells
            .iter()
            .flatten()
            .all(|cell| model::blank(&cell.content));
        if blank {
            for (image, _) in pictures {
                self.place(image, false)?;
            }
            if caption.is_none() {
                return Ok(());
            }
        }
        if nested {
            // A table in a cell only breaks its lines.
            for row in cells {
                self.line_break();
                for cell in row {
                    self.space();
                    self.inlines(cell.content);
                }
            }
            return Ok(());
        }
        let mut cells = cells;
        let mut found = (None, None, Vec::new());
        if let Some(caption) = caption {
            let mut toks = self.lex("\\caption");
            toks.extend(caption);
            found = self.long_caption(toks)?;
        } else if self.generated && long {
            found = self.generated_caption();
            mark_generated_header(&mut cells);
        } else if self.pictures.open.is_empty() {
            if let Some(waiting) = self.table_caption() {
                found = waiting;
            }
        }
        for label in labels {
            self.label(label);
        }
        let (id, label, caption) = found;
        self.block(Block::Table {
            id,
            label,
            caption,
            rows: cells,
        })
    }

    /// A `longtable`'s own caption, numbered as a table's.
    fn long_caption(
        &mut self,
        toks: Vec<Tok>,
    ) -> Result<(Option<String>, Option<String>, Vec<Inline>)> {
        let toks = self.apart(toks, |this| {
            this.next()?;
            let star = this.star()?;
            this.argument().map(|toks| (star, toks))
        })?;
        self.numbered_caption(!toks.0, toks.1)
    }
    /// The paragraph `reader-source.ts` writes over a table: its target, label and caption.
    fn generated_caption(&mut self) -> (Option<String>, Option<String>, Vec<Inline>) {
        let Some(Block::Paragraph(content)) = self.out.blocks.last() else {
            return (None, None, Vec::new());
        };
        let target = blocks::target_of(content);
        let mut rest = blocks::without_target(content.clone());
        let label = match rest.first() {
            Some(Inline::Wrapped(Wrap::Strong, label)) => Some(model::plain(label)),
            _ => None,
        };
        let titled = label
            .as_deref()
            .is_some_and(|label| label.starts_with("Table"));
        if target.is_none() && !titled {
            return (None, None, Vec::new());
        }
        if label.is_some() {
            rest.remove(0);
            if let Some(Inline::Text(text)) = rest.first_mut() {
                *text = text.trim_start().to_owned();
            }
        }
        if let Some(target) = &target {
            self.numbers.ids.insert(target.clone());
            if let Some(anchor) = self.numbers.targets.get_mut(target) {
                anchor.id = Some(target.clone());
            }
        }
        self.out.blocks.pop();
        (target, label, rest)
    }

    /// Reads rows up to `\end{name}`, or to the command `until`, or to the end of the input.
    fn table_rows(&mut self, name: &str, until: Option<&str>) -> Result<Rows> {
        let mut out = Rows::default();
        let mut row = Row::default();
        let mut cell: Vec<Tok> = Vec::new();
        let mut depth = 0usize;
        let mut rule = None;
        macro_rules! end_row {
            () => {{
                row.cells.push(std::mem::take(&mut cell));
                if row.cells.len() > 1 || !is_blank(&row.cells[0]) {
                    row.rule = rule.take();
                    out.rows.push(std::mem::take(&mut row));
                } else {
                    row.cells.clear();
                }
            }};
        }
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => break,
                Tok::Open => depth += 1,
                Tok::Close if depth == 0 => continue,
                Tok::Close => depth -= 1,
                Tok::Align if depth == 0 => {
                    self.count(1, 0)?;
                    row.cells.push(std::mem::take(&mut cell));
                    continue;
                }
                Tok::Cs(id) if depth == 0 && self.expand(id)? => continue,
                Tok::Cs(_) | Tok::Prim(_) => {
                    let (Some(found), Some(command)) = (self.name(tok), self.command_of(tok))
                    else {
                        continue;
                    };
                    if depth > 0 {
                        cell.push(tok);
                        continue;
                    }
                    if until == Some(&*found) {
                        break;
                    }
                    if self.conditional(command)? {
                        continue;
                    }
                    if is_blank(&cell) && row.cells.is_empty() {
                        if let Some(found) = covers(&found) {
                            rule = rule.max_with(found);
                        }
                    }
                    match command {
                        Command::Begin => {
                            let inner = self.word()?;
                            if environments::document_level(&inner) {
                                // The end of this table is missing.
                                let back = self.reopened(tok, &inner);
                                self.input.push(back);
                                break;
                            }
                            if let Some(own) = self.environments.get(inner.as_str()).cloned() {
                                self.own_environment(&own, &inner)?;
                                continue;
                            }
                            let body = self.tokens_to_end(&inner)?;
                            cell.extend(self.reopened(tok, &inner));
                            cell.extend(body);
                            let end = self.cs("end");
                            cell.extend(self.reopened(end, &inner));
                        }
                        Command::End => {
                            let ended = self.word()?;
                            if ended == name && until.is_none() {
                                break;
                            }
                            if self.environments.contains_key(ended.as_str())
                                && !self.out.is_open(&ended)
                            {
                                continue;
                            }
                            if self.out.is_open(&ended) || ended == "document" {
                                let back = self.reopened(tok, &ended);
                                self.input.push(back);
                                break;
                            }
                        }
                        // Only a line of its cell.
                        Command::LineBreak if matches!(&*found, "newline" | "linebreak") => {
                            cell.push(tok);
                        }
                        Command::LineBreak => {
                            self.star()?;
                            self.row_space()?;
                            end_row!();
                        }
                        Command::Input => self.input_here()?,
                        Command::EndInput => self.input.end_file(),
                        Command::Heading(_) => {
                            self.input.push([tok]);
                            break;
                        }
                        Command::Caption => {
                            let star = self.star()?;
                            self.optional()?;
                            let mut toks = self.argument()?;
                            if star {
                                toks = vec![Tok::Char('*'), Tok::Open]
                                    .into_iter()
                                    .chain(toks)
                                    .chain([Tok::Close])
                                    .collect();
                            } else {
                                toks.insert(0, Tok::Open);
                                toks.push(Tok::Close);
                            }
                            out.caption.get_or_insert(toks);
                        }
                        Command::Label => out.labels.push(self.word()?),
                        Command::Skip(signature) => match &*found {
                            "multicolumn" | "multirow" => {
                                cell.push(tok);
                                for part in if &*found == "multirow" {
                                    "ommom"
                                } else {
                                    "mmm"
                                }
                                .chars()
                                {
                                    if part == 'o' {
                                        if self.peek()? == Tok::Char('[') {
                                            if let Some(option) = self.optional()? {
                                                cell.push(Tok::Char('['));
                                                cell.extend(option);
                                                cell.push(Tok::Char(']'));
                                            }
                                        }
                                        continue;
                                    }
                                    let argument = self.argument()?;
                                    cell.push(Tok::Open);
                                    cell.extend(argument);
                                    cell.push(Tok::Close);
                                }
                            }
                            "endfirsthead" | "endhead" | "endfoot" | "endlastfoot" => {
                                end_row!();
                                let start = out.repeated;
                                if &*found == "endfirsthead"
                                    || (&*found == "endhead" && out.head.is_none())
                                {
                                    out.head = Some(out.rows.len());
                                    out.repeated = out.rows.len();
                                } else {
                                    out.rows.truncate(start);
                                }
                                rule = None;
                            }
                            _ => self.skip_arguments(signature)?,
                        },
                        Command::Unknown
                            if matches!(&*found, "cutinhead" | "sidehead" | "multicolumn*") =>
                        {
                            cell.extend(self.argument()?);
                            end_row!();
                        }
                        Command::Unknown if &*found == "tablebreak" => {}
                        _ => cell.push(tok),
                    }
                    continue;
                }
                _ => {}
            }
            cell.push(tok);
        }
        end_row!();
        // The rule that ends the table counts as one after the last row.
        Ok(out)
    }
    /// An environment of the paper's own inside a table: its code runs in place.
    fn own_environment(&mut self, own: &macros::Environment, name: &str) -> Result<()> {
        let body = self.tokens_to_end(name)?;
        let mut toks = body;
        toks.extend(own.end.iter().copied());
        self.input.push(toks);
        self.call(&own.begin)
    }
    fn reopened(&mut self, tok: Tok, name: &str) -> Vec<Tok> {
        let mut toks = vec![tok, Tok::Open];
        toks.extend(name.chars().map(Tok::Char));
        toks.push(Tok::Close);
        toks
    }

    /// The rows as cells. A cell that spans rows covers the empty ones LaTeX has under it.
    fn cells(&mut self, rows: Rows, header: usize) -> Result<Vec<Vec<Cell>>> {
        let mut out: Vec<Vec<Cell>> = Vec::with_capacity(rows.rows.len());
        // For each column, the rows still covered and the cell that covers them.
        let mut covered: Vec<(usize, usize, usize)> = Vec::new();
        for (index, row) in rows.rows.into_iter().enumerate() {
            let out_index = out.len();
            let mut cells: Vec<Cell> = Vec::with_capacity(row.cells.len());
            let mut place = 0;
            let mut blank = true;
            let mut spanned = false;
            for toks in row.cells {
                let cell = self.cell(toks, index < header)?;
                let empty = model::blank(&cell.content);
                blank &= empty;
                // A row has no more columns than one cell may span: the rest share the last.
                let column = place.min(MAX_SPAN - 1);
                let width = cell.columns.min(MAX_SPAN - column);
                let cell = Cell {
                    columns: width,
                    ..cell
                };
                place += width;
                if covered.len() < column + width {
                    covered.resize(column + width, (0, 0, 0));
                }
                let under = covered[column..column + width]
                    .iter()
                    .any(|(rows, _, _)| *rows > 0);
                if under && empty {
                    spanned = true;
                    // Only the columns beside the span keep a cell.
                    let free = covered[column..column + width]
                        .iter()
                        .filter(|(rows, _, _)| *rows == 0)
                        .count();
                    if free > 0 {
                        cells.push(Cell {
                            columns: free,
                            ..cell
                        });
                    }
                } else {
                    if under {
                        // Two cells claim one place: the span ends here.
                        for (rows, at, place) in &mut covered[column..column + width] {
                            if *rows > 0 {
                                if let Some(above) =
                                    out.get_mut(*at).and_then(|row| row.get_mut(*place))
                                {
                                    above.rows = above.rows.min(out_index - *at);
                                }
                                *rows = 0;
                            }
                        }
                    }
                    if cell.rows > 1 {
                        for slot in &mut covered[column..column + width] {
                            // One more: this row takes its own away below.
                            *slot = (cell.rows, out_index, cells.len());
                        }
                    }
                    cells.push(cell);
                }
            }
            for (rows, _, _) in &mut covered {
                *rows = rows.saturating_sub(1);
            }
            if !blank || spanned {
                out.push(cells);
            }
        }
        let height = out.len();
        for (index, row) in out.iter_mut().enumerate() {
            for cell in row {
                cell.rows = cell.rows.clamp(1, height - index);
            }
        }
        Ok(out)
    }
    fn cell(&mut self, toks: Vec<Tok>, header: bool) -> Result<Cell> {
        let (columns, rows, content) = self.apart(toks, |this| this.spans())?;
        let content = self.inline_of(content)?;
        self.count(1, 0)?;
        Ok(Cell {
            header,
            columns,
            rows,
            content,
        })
    }
    /// Reads `\multicolumn` and `\multirow` off the start of a cell.
    fn spans(&mut self) -> Result<(usize, usize, Vec<Tok>)> {
        let mut columns = 1;
        let mut rows = 1;
        for _ in 0..4 {
            while matches!(self.peek()?, Tok::Space | Tok::Par) {
                self.next()?;
            }
            let tok = self.peek()?;
            match self.name(tok).as_deref() {
                Some("multicolumn") => {
                    self.next()?;
                    let count = self.word()?.parse().unwrap_or(1usize);
                    columns = count.clamp(1, MAX_SPAN);
                    self.argument()?;
                    let content = self.argument()?;
                    self.input.push(content);
                }
                Some("multirow") => {
                    self.next()?;
                    self.optional()?;
                    // A negative count spans the rows above, which are already written.
                    rows = self.word()?.parse().unwrap_or(1i64).clamp(1, 1000) as usize;
                    self.optional()?;
                    self.argument()?;
                    self.optional()?;
                    let content = self.argument()?;
                    self.input.push(content);
                }
                _ => break,
            }
        }
        let mut content = Vec::new();
        loop {
            match self.next()? {
                Tok::Stop => break,
                tok => content.push(tok),
            }
        }
        Ok((columns, rows, content))
    }

    // AASTeX.

    pub(super) fn deluxe_table(&mut self, name: &str) -> Result<()> {
        self.skip_arguments("om")?;
        self.end_paragraph()?;
        let body = self.tokens_to_end(name)?;
        let (caption, rows, header, notes) = self.apart(body, |this| {
            let mut caption = None;
            let mut rows = Rows::default();
            let mut header = 0;
            let mut notes: Vec<Vec<Tok>> = Vec::new();
            loop {
                let tok = this.next()?;
                if tok == Tok::Stop {
                    break;
                }
                if let Tok::Cs(id) = tok {
                    if this.expand(id)? {
                        continue;
                    }
                }
                let (Some(found), Some(command)) = (this.name(tok), this.command_of(tok)) else {
                    continue;
                };
                match &*found {
                    "tablecaption" | "caption" => caption = Some(this.argument()?),
                    "tablehead" => {
                        let toks = this.argument()?;
                        let head = this.apart(toks, |this| this.table_rows("", None))?;
                        header = head.rows.len();
                        rows = head;
                    }
                    "startdata" => {
                        let data = this.table_rows("", Some("enddata"))?;
                        rows.rows.extend(data.rows);
                    }
                    "tablecomments" | "tablerefs" => {
                        let text = if &*found == "tablerefs" {
                            "\\textbf{References.} "
                        } else {
                            "\\textbf{Note.} "
                        };
                        let mut note = this.lex(text);
                        note.extend(this.argument()?);
                        notes.push(note);
                    }
                    "tablenotetext" => {
                        let mut note = this.lex("\\textsuperscript");
                        note.push(Tok::Open);
                        note.extend(this.argument()?);
                        note.extend([Tok::Close, Tok::Space]);
                        note.extend(this.argument()?);
                        notes.push(note);
                    }
                    "label" => rows.labels.push(this.word()?),
                    _ => {
                        if let Command::Skip(signature) = command {
                            this.skip_arguments(signature)?;
                        }
                    }
                }
            }
            Ok((caption, rows, header, notes))
        })?;
        let labels = rows.labels.clone();
        let before = self.numbers.current.clone();
        let cells = self.cells(rows, header)?;
        let (id, label, caption) =
            self.numbered_caption(caption.is_some(), caption.unwrap_or_default())?;
        for label in labels {
            self.label(label);
        }
        self.numbers.current = before;
        if cells.is_empty() && caption.is_empty() {
            return Ok(());
        }
        self.block(Block::Table {
            id,
            label,
            caption,
            rows: cells,
        })?;
        for note in notes {
            let mut blocks = self.blocks_of(note, false)?;
            self.out.blocks.append(&mut blocks);
        }
        Ok(())
    }
    /// `\tablenotetext{a}{…}` outside a table that reads its own.
    pub(super) fn table_note(&mut self, mark: Vec<Tok>, text: Vec<Tok>) -> Result<()> {
        let mark = self.inline_of(mark)?;
        self.end_paragraph()?;
        self.inline(Inline::Wrapped(Wrap::Sup, mark));
        self.space();
        self.input.push([Tok::Par]);
        self.input.push(text);
        Ok(())
    }
}

trait Stronger {
    fn max_with(self, other: Rule) -> Self;
}
impl Stronger for Option<Rule> {
    /// booktabs' rules say more about the header than `\hline`, which often boxes each row.
    fn max_with(self, other: Rule) -> Self {
        match self {
            Some(Rule::Middle) => self,
            _ => Some(other),
        }
    }
}

/// How many rows are the header: those over the first rule that has rows on both sides.
fn header_rows(rows: &Rows) -> usize {
    if let Some(head) = rows.head {
        return if head < rows.rows.len() { head } else { 0 };
    }
    let first = |rule: Rule, most: usize| {
        rows.rows
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, row)| row.rule == Some(rule))
            .map(|(at, _)| at)
            .filter(|at| *at <= most)
    };
    first(Rule::Middle, MAX_HEADER)
        .or_else(|| first(Rule::Line, MAX_LINED_HEADER))
        .unwrap_or(0)
}

/// `reader-source.ts` sets a header cell in bold. Its table has no rule under the header.
fn mark_generated_header(rows: &mut [Vec<Cell>]) {
    for row in rows {
        let bold = |cell: &Cell| {
            matches!(cell.content.as_slice(), [Inline::Wrapped(Wrap::Strong, _)])
                || model::blank(&cell.content)
        };
        if !row.iter().all(bold) || row.iter().all(|cell| model::blank(&cell.content)) {
            return;
        }
        for cell in row {
            cell.header = true;
            if let Some(Inline::Wrapped(Wrap::Strong, children)) = cell.content.pop() {
                cell.content = children;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(rules: &[Option<Rule>]) -> Rows {
        Rows {
            rows: rules
                .iter()
                .map(|rule| Row {
                    cells: vec![vec![Tok::Char('x')]],
                    rule: *rule,
                })
                .collect(),
            ..Rows::default()
        }
    }

    #[test]
    fn the_header_ends_at_the_first_rule_with_rows_on_both_sides() {
        let (middle, line) = (Some(Rule::Middle), Some(Rule::Line));
        assert_eq!(header_rows(&rows(&[middle, None, middle, None])), 2);
        assert_eq!(header_rows(&rows(&[line, line, line])), 1);
        assert_eq!(header_rows(&rows(&[line, None, None, None, line])), 0);
        assert_eq!(header_rows(&rows(&[None, None])), 0);
    }
}
