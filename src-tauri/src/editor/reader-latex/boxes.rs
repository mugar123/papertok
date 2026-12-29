//! TeX's own boxes and `\halign`, which older papers and some collaborations set tables with.
use super::*;
use math::split_argument;

/// The most boxes a paper may keep at once.
const MAX_BOXES: usize = 256;

/// The cells of a row without the spaces around them.
fn trimmed(toks: &[Tok]) -> &[Tok] {
    let shown = |tok: &Tok| !matches!(tok, Tok::Space | Tok::Par);
    let start = toks.iter().position(shown).unwrap_or(toks.len());
    let end = toks.iter().rposition(shown).map_or(start, |at| at + 1);
    &toks[start..end]
}

impl Converter<'_> {
    /// The name of a box: `0`, `\tablebox` or `{\tablebox}`.
    fn register(&mut self) -> Result<String> {
        self.skip_spaces()?;
        let mut name = String::new();
        while let Tok::Char(char @ '0'..='9') = self.peek()? {
            self.next()?;
            name.push(char);
        }
        if name.is_empty() {
            let toks = self.argument()?;
            name = self.source_text(&toks).trim().to_owned();
        }
        Ok(name)
    }
    /// `\setbox0=\hbox to 5cm{…}`.
    pub(super) fn set_box(&mut self) -> Result<()> {
        let register = self.register()?;
        self.skip_spaces()?;
        self.take('=')?;
        self.skip_spaces()?;
        let tok = self.peek()?;
        let holds = self
            .name(tok)
            .is_some_and(|name| matches!(&*name, "hbox" | "vbox" | "vtop"));
        if holds {
            self.next()?;
            self.skip_arguments("t")?;
            let content = self.argument()?;
            self.keep_box(register, content);
        }
        Ok(())
    }
    /// `\sbox{\x}{…}` and `\savebox{\x}[…][…]{…}`.
    pub(super) fn save_box(&mut self) -> Result<()> {
        let register = self.register()?;
        self.skip_arguments("poo")?;
        let content = self.argument()?;
        self.keep_box(register, content);
        Ok(())
    }
    fn keep_box(&mut self, register: String, content: Vec<Tok>) {
        if self.boxes.len() < MAX_BOXES || self.boxes.contains_key(&register) {
            self.boxes.insert(register, content);
        }
    }
    /// `\box0`, `\copy0`, `\usebox{\x}`: what the box holds goes here. It is emptied first, so
    /// a box that names itself ends.
    pub(super) fn use_box(&mut self) -> Result<()> {
        let register = self.register()?;
        if let Some(content) = self.boxes.remove(&register) {
            self.input.push([Tok::Close]);
            self.input.push(content);
            self.input.push([Tok::Open]);
        }
        Ok(())
    }
    /// `\catcode` and `\def*{\kern\digitwidth}` make a character a blank as wide as a digit.
    pub(super) fn active_character(&mut self) -> Result<()> {
        let Tok::Char(char) = self.peek()? else {
            return Ok(());
        };
        self.next()?;
        if self.peek()? != Tok::Open {
            return Ok(());
        }
        let body = self.argument()?;
        let first = trimmed(&body).first().copied().unwrap_or(Tok::Stop);
        let blank = matches!(self.command_of(first), Some(Command::Skip(_)));
        if blank && !self.blanks.contains(&char) && !char.is_ascii_alphanumeric() {
            self.blanks.push(char);
        }
        Ok(())
    }

    /// `\halign{template\cr a&b\cr}` as the `tabular` it amounts to.
    pub(super) fn aligned_rows(&mut self) -> Result<()> {
        self.skip_arguments("t")?;
        let mut toks = self.argument()?;
        let blanks = std::mem::take(&mut self.blanks);
        if !blanks.is_empty() {
            toks.retain(|tok| !matches!(tok, Tok::Char(char) if blanks.contains(char)));
        }
        let mut rows = self.rows(toks).into_iter();
        let formulas = self.template(rows.next().unwrap_or_default());
        let mut out = self.lex("\\begin{tabular}{c}");
        let end = self.lex("\\\\[0pt]");
        let rule = self.cs("hline");
        for row in rows {
            let mut row = trimmed(&row);
            while let Some("noalign") = row.first().and_then(|tok| self.name(*tok)).as_deref() {
                let (between, rest) = split_argument(trimmed(&row[1..]));
                if self.draws_rule(between)? {
                    out.push(rule);
                }
                row = trimmed(rest);
            }
            if row.is_empty() {
                continue;
            }
            let breaks: Vec<usize> = self
                .outer(row)
                .filter(|(_, tok)| *tok == Tok::Align)
                .map(|(at, _)| at)
                .collect();
            let mut start = 0;
            for (column, at) in breaks.into_iter().chain([row.len()]).enumerate() {
                if column > 0 {
                    out.push(Tok::Align);
                }
                let formula = formulas.get(column).copied().unwrap_or(false);
                let cell = self.aligned_cell(trimmed(&row[start..at]), formula);
                out.extend(cell);
                start = at + 1;
            }
            out.extend(&end);
        }
        out.extend(self.lex("\\end{tabular}"));
        self.input.push(out);
        Ok(())
    }
    /// Whether each column of the template sets its entries as formulas: `$#$`.
    fn template(&self, toks: Vec<Tok>) -> Vec<bool> {
        toks.split(|tok| *tok == Tok::Align)
            .map(|column| {
                let entry = column.iter().position(|tok| *tok == Tok::Hash);
                let before = &column[..entry.unwrap_or(0)];
                before.iter().filter(|tok| **tok == Tok::Dollar).count() % 2 == 1
            })
            .collect()
    }
    fn aligned_cell(&mut self, cell: &[Tok], formula: bool) -> Vec<Tok> {
        let first = cell.first().and_then(|tok| self.name(*tok));
        match first.as_deref() {
            Some("omit") => cell[1..].to_vec(),
            Some("multispan") => {
                let rest = trimmed(&cell[1..]);
                let (columns, rest) = match rest.first() {
                    Some(Tok::Open) => split_argument(rest),
                    Some(_) => rest.split_at(1),
                    None => return Vec::new(),
                };
                let mut out = vec![self.cs("multicolumn"), Tok::Open];
                out.extend(columns);
                out.extend([Tok::Close, Tok::Open, Tok::Char('c'), Tok::Close, Tok::Open]);
                out.extend(rest);
                out.push(Tok::Close);
                out
            }
            _ if formula && !cell.is_empty() => {
                let mut out = vec![Tok::Dollar];
                out.extend(cell);
                out.push(Tok::Dollar);
                out
            }
            _ => cell.to_vec(),
        }
    }
    /// Whether what stands between two rows draws a line, itself or through a command.
    fn draws_rule(&mut self, toks: &[Tok]) -> Result<bool> {
        let rule = self.cs("hrule");
        for tok in toks {
            let Tok::Cs(id) = tok else { continue };
            let found = self.names.macro_of(*id);
            let body = found.as_ref().map_or(&[][..], |found| &found.body);
            self.input.charge(body.len())?;
            if *tok == rule || body.contains(&rule) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
