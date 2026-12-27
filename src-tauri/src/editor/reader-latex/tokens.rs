//! TeX's reading of characters into tokens, and the stack of texts being read. A macro's
//! expansion is one more entry on that stack, so no expansion is recursive here.
use super::*;
use macros::Macro;

/// Nested macro calls before a call is left out: TeX would run out of memory instead.
const MAX_EXPANSION_DEPTH: u32 = 256;
/// Tokens read in total. The largest source allowed (8 MB) holds about a quarter of this.
const MAX_STEPS: u64 = 32 * 1024 * 1024;
/// The longest address or path read as characters.
const MAX_RAW_GROUP: usize = 8 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Tok {
    Char(char),
    Space,
    /// A blank line.
    Par,
    Open,
    Close,
    Dollar,
    Align,
    Sup,
    Sub,
    Tilde,
    Hash,
    /// `#1` to `#9` inside a definition's body.
    Param(u8),
    /// A command, by its place in `Names`.
    Cs(u32),
    /// A command in its original meaning, whatever the paper redefined it to.
    Prim(u32),
    /// The end of what may be read now: the source, or the argument being converted.
    Stop,
}

pub(super) enum Meaning {
    Original,
    Macro(Rc<Macro>),
    /// `\ifname` after `\newif\ifname`, by its toggle.
    Conditional(Rc<str>),
    /// `\nametrue` or `\namefalse`.
    SetConditional(Rc<str>, bool),
}

pub(super) struct Name {
    pub text: Rc<str>,
    pub command: Command,
    /// Whether the Reader's mathematics has it.
    pub math: bool,
    pub meaning: Meaning,
}

#[derive(Default)]
pub(super) struct Names {
    ids: HashMap<Rc<str>, u32>,
    all: Vec<Name>,
    /// Whether `@` is a letter now.
    pub at_letter: bool,
}

impl Names {
    pub fn id(&mut self, name: &str) -> u32 {
        if let Some(id) = self.ids.get(name) {
            return *id;
        }
        let text: Rc<str> = name.into();
        let id = self.all.len() as u32;
        self.all.push(Name {
            text: text.clone(),
            command: command(name),
            math: math::known(name),
            meaning: Meaning::Original,
        });
        self.ids.insert(text, id);
        id
    }
    pub fn get(&self, id: u32) -> &Name {
        &self.all[id as usize]
    }
    pub fn text(&self, id: u32) -> Rc<str> {
        self.all[id as usize].text.clone()
    }
    pub fn known(&self, name: &str) -> Option<&Name> {
        self.ids.get(name).map(|id| self.get(*id))
    }
    /// Gives a name another meaning and answers the one it had.
    pub fn mean(&mut self, id: u32, meaning: Meaning) -> Meaning {
        std::mem::replace(&mut self.all[id as usize].meaning, meaning)
    }
    /// A length or counter the paper declares: like `\parskip`, it shows nothing.
    pub fn declare_length(&mut self, id: u32) {
        let name = &mut self.all[id as usize];
        if matches!(name.command, Command::Unknown | Command::Skip(_)) {
            name.command = Command::Skip("d");
        }
    }
    pub fn macro_of(&self, id: u32) -> Option<Rc<Macro>> {
        match &self.get(id).meaning {
            Meaning::Macro(found) => Some(found.clone()),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    /// At the start of a line.
    New,
    /// After a space or a command: more spaces mean nothing.
    Skip,
    Mid,
}

pub(super) struct Text {
    text: Rc<str>,
    pos: usize,
    end: usize,
    state: State,
    /// The project path of the file, or an empty string for text that is no file.
    pub file: Rc<str>,
    /// The folder `\import` reads from, with its final slash.
    pub folder: Rc<str>,
    /// A local package or class, where `@` is always a letter.
    pub package: bool,
}

impl Text {
    pub fn new(text: Rc<str>, file: Rc<str>, folder: Rc<str>, package: bool) -> Self {
        let end = text.len();
        Self {
            text,
            pos: 0,
            end,
            state: State::New,
            file,
            folder,
            package,
        }
    }
    pub fn part(mut self, range: std::ops::Range<usize>) -> Self {
        self.pos = range.start;
        self.end = range.end;
        self
    }

    fn lex(&mut self, names: &mut Names) -> Option<Tok> {
        let text = self.text.clone();
        let bytes = &text.as_bytes()[..self.end];
        loop {
            let byte = *bytes.get(self.pos)?;
            match byte {
                b'\n' => {
                    self.pos += 1;
                    match std::mem::replace(&mut self.state, State::New) {
                        State::New => return Some(Tok::Par),
                        State::Mid => return Some(Tok::Space),
                        State::Skip => {}
                    }
                }
                b' ' | b'\t' => {
                    self.pos += 1;
                    if self.state == State::Mid {
                        self.state = State::Skip;
                        return Some(Tok::Space);
                    }
                }
                b'%' => {
                    self.pos = bytes[self.pos..]
                        .iter()
                        .position(|b| *b == b'\n')
                        .map_or(self.end, |at| self.pos + at + 1);
                    self.state = State::New;
                }
                b'\\' => {
                    self.pos += 1;
                    let start = self.pos;
                    let at_letter = self.package || names.at_letter;
                    while bytes
                        .get(self.pos)
                        .is_some_and(|b| b.is_ascii_alphabetic() || (at_letter && *b == b'@'))
                    {
                        self.pos += 1;
                    }
                    if self.pos > start {
                        self.state = State::Skip;
                        return Some(Tok::Cs(names.id(&text[start..self.pos])));
                    }
                    let symbol = text[start..self.end].chars().next()?;
                    self.pos += symbol.len_utf8();
                    if symbol.is_ascii_whitespace() {
                        self.state = if symbol == '\n' {
                            State::New
                        } else {
                            State::Skip
                        };
                        return Some(Tok::Cs(names.id(" ")));
                    }
                    self.state = State::Mid;
                    let mut buffer = [0; 4];
                    return Some(Tok::Cs(names.id(symbol.encode_utf8(&mut buffer))));
                }
                _ => {
                    self.state = State::Mid;
                    let tok = match byte {
                        b'{' => Tok::Open,
                        b'}' => Tok::Close,
                        b'$' => Tok::Dollar,
                        b'&' => Tok::Align,
                        b'^' => Tok::Sup,
                        b'_' => Tok::Sub,
                        b'~' => Tok::Tilde,
                        b'#' => Tok::Hash,
                        _ if byte.is_ascii() => Tok::Char(byte as char),
                        _ => {
                            let char = text[self.pos..self.end].chars().next()?;
                            self.pos += char.len_utf8();
                            return Some(Tok::Char(char));
                        }
                    };
                    self.pos += 1;
                    return Some(tok);
                }
            }
        }
    }
}

enum Frame {
    Text(Text),
    List {
        toks: Rc<[Tok]>,
        pos: usize,
        depth: u32,
    },
    /// Nothing below is read until the conversion of an argument is over.
    Barrier,
}

/// The texts and token lists being read, the innermost last.
#[derive(Default)]
pub(super) struct Input {
    frames: Vec<Frame>,
    peeked: Option<(Tok, u32)>,
    /// Where the file stood before `peeked` was read from it.
    before: Option<(usize, State)>,
    /// How many macro calls produced the last token.
    depth: u32,
    steps: u64,
}

impl Input {
    pub fn next(&mut self, names: &mut Names) -> Tok {
        if let Some((tok, depth)) = self.peeked.take() {
            self.depth = depth;
            return tok;
        }
        self.steps += 1;
        loop {
            match self.frames.last_mut() {
                Some(Frame::List { toks, pos, depth }) => {
                    if let Some(tok) = toks.get(*pos) {
                        *pos += 1;
                        self.depth = *depth;
                        return *tok;
                    }
                }
                Some(Frame::Text(text)) => {
                    if let Some(tok) = text.lex(names) {
                        self.depth = 0;
                        return tok;
                    }
                }
                Some(Frame::Barrier) | None => return Tok::Stop,
            }
            self.frames.pop();
        }
    }
    pub fn peek(&mut self, names: &mut Names) -> Tok {
        if let Some((tok, _)) = self.peeked {
            return tok;
        }
        self.before = self.source().map(|text| (text.pos, text.state));
        let open = self.frames.len();
        let tok = self.next(names);
        if self.frames.len() != open {
            self.before = None;
        }
        self.peeked = Some((tok, self.depth));
        tok
    }
    fn settle(&mut self) {
        if let Some((tok, depth)) = self.peeked.take() {
            if tok != Tok::Stop {
                self.frames.push(Frame::List {
                    toks: [tok].into(),
                    pos: 0,
                    depth,
                });
            }
        }
    }
    /// Reads `toks` next, as they stood in the source.
    pub fn push(&mut self, toks: impl Into<Rc<[Tok]>>) {
        self.settle();
        self.frames.push(Frame::List {
            toks: toks.into(),
            pos: 0,
            depth: self.depth,
        });
    }
    /// Reads a macro's expansion next, unless its calls are nested too deeply.
    pub fn expand(&mut self, toks: impl Into<Rc<[Tok]>>, depth: u32) -> bool {
        if depth >= MAX_EXPANSION_DEPTH {
            return false;
        }
        self.settle();
        self.frames.push(Frame::List {
            toks: toks.into(),
            pos: 0,
            depth: depth + 1,
        });
        true
    }
    pub fn depth(&self) -> u32 {
        self.depth
    }
    pub fn steps(&self) -> u64 {
        self.steps
    }
    pub fn exhausted(&self) -> bool {
        self.steps > MAX_STEPS
    }
    /// Counts work that reads no token of its own, before it is done.
    pub fn charge(&mut self, steps: usize) -> Result<()> {
        self.steps = self.steps.saturating_add(steps as u64);
        if self.exhausted() {
            return Err(reader_document::LIMIT.into());
        }
        Ok(())
    }
    pub fn push_text(&mut self, text: Text) {
        self.settle();
        self.frames.push(Frame::Text(text));
    }
    pub fn barrier(&mut self) {
        self.settle();
        self.frames.push(Frame::Barrier);
    }
    /// Drops what is left of the innermost argument, and its barrier.
    pub fn lift(&mut self) {
        self.peeked = None;
        while let Some(frame) = self.frames.pop() {
            if matches!(frame, Frame::Barrier) {
                break;
            }
        }
    }
    /// `\endinput`: the innermost file ends here.
    pub fn end_file(&mut self) {
        self.peeked = None;
        while let Some(frame) = self.frames.last() {
            match frame {
                Frame::Barrier => break,
                Frame::List { .. } => {
                    self.frames.pop();
                }
                Frame::Text(_) => {
                    self.frames.pop();
                    break;
                }
            }
        }
    }
    fn texts(&self) -> impl Iterator<Item = &Text> {
        self.frames.iter().rev().filter_map(|frame| match frame {
            Frame::Text(text) => Some(text),
            _ => None,
        })
    }
    pub fn reading(&self, file: &str) -> bool {
        self.texts().any(|text| &*text.file == file)
    }
    pub fn files_open(&self) -> usize {
        self.texts().count()
    }
    pub fn folder(&self) -> Rc<str> {
        self.texts()
            .next()
            .map_or_else(|| "".into(), |text| text.folder.clone())
    }
    pub fn in_package(&self) -> bool {
        self.texts().next().is_some_and(|text| text.package)
    }

    /// The file being read, once every finished expansion above it is gone.
    fn source(&mut self) -> Option<&mut Text> {
        if self.peeked.is_some() {
            // The characters under a token already seen are read again.
            let (pos, state) = self.before.take()?;
            self.peeked = None;
            if let Some(Frame::Text(text)) = self.frames.last_mut() {
                text.pos = pos;
                text.state = state;
            }
        }
        while let Some(Frame::List { toks, pos, .. }) = self.frames.last() {
            if *pos < toks.len() {
                return None;
            }
            self.frames.pop();
        }
        match self.frames.last_mut() {
            Some(Frame::Text(text)) => Some(text),
            _ => None,
        }
    }
    /// The characters up to the first of `ends`, which is read too, as `verbatim` takes them,
    /// and which of them it was. Without an end, the rest of the file. None when a macro's
    /// expansion is being read instead.
    pub fn raw_until(&mut self, ends: &[String]) -> Option<(String, Option<usize>)> {
        let source = self.source()?;
        let rest = &source.text[source.pos..source.end];
        let mut first: Option<(usize, usize)> = None;
        for (index, end) in ends.iter().enumerate() {
            // An end the file lacks is not searched for past the one already found.
            let before = first.map_or(rest, |(at, _)| &rest[..at]);
            if let Some(at) = before.find(end) {
                first = Some((at, index));
            }
        }
        let (body, read) = match first {
            Some((at, index)) => (&rest[..at], at + ends[index].len()),
            None => (rest, rest.len()),
        };
        let body = body.to_owned();
        source.pos += read;
        source.state = State::Mid;
        self.steps += read as u64 / 4;
        Some((body, first.map(|(_, index)| index)))
    }
    /// The delimited text of `\verb`, which ends on its own line.
    pub fn raw_delimited(&mut self) -> Option<String> {
        let source = self.source()?;
        let rest = &source.text[source.pos..source.end];
        let open = rest.chars().next()?;
        let close = if open == '{' { '}' } else { open };
        let inner = &rest[open.len_utf8()..];
        let at = inner.find([close, '\n'])?;
        if !inner[at..].starts_with(close) {
            return None;
        }
        let body = inner[..at].to_owned();
        source.pos += open.len_utf8() + at + close.len_utf8();
        source.state = State::Mid;
        Some(body)
    }
    /// A group's characters as they stand, `%` and `#` included, as `\url` takes them.
    pub fn raw_group(&mut self) -> Option<String> {
        let source = self.source()?;
        let rest = &source.text[source.pos..source.end];
        let open = rest.len() - rest.trim_start().len();
        if !rest[open..].starts_with('{') {
            return None;
        }
        let end = open + group_end(&rest[open..])?;
        let body = rest[open + 1..end].to_owned();
        source.pos += end + 1;
        source.state = State::Mid;
        Some(body)
    }
}

/// The end of a balanced group that starts at the brace `text` opens with.
pub(super) fn group_end(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    let mut escaped = false;
    for (at, byte) in text.bytes().enumerate().take(MAX_RAW_GROUP) {
        match byte {
            _ if escaped => escaped = false,
            b'\\' => escaped = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(at);
                }
            }
            _ => {}
        }
    }
    None
}

/// Writes `toks` as TeX that reads back as the same tokens.
pub(super) fn write(toks: &[Tok], names: &Names, out: &mut String) {
    let mut after_word = false;
    for tok in toks {
        let mut word = false;
        match tok {
            Tok::Char(char) => {
                if after_word && (char.is_ascii_alphabetic() || *char == '@') {
                    out.push(' ');
                }
                out.push(*char);
            }
            Tok::Space => out.push(' '),
            Tok::Par => out.push_str("\n\n"),
            Tok::Open => out.push('{'),
            Tok::Close => out.push('}'),
            Tok::Dollar => out.push('$'),
            Tok::Align => out.push('&'),
            Tok::Sup => out.push('^'),
            Tok::Sub => out.push('_'),
            Tok::Tilde => out.push('~'),
            Tok::Hash => out.push('#'),
            Tok::Param(number) => {
                out.push('#');
                out.push((b'0' + number) as char);
            }
            Tok::Cs(id) | Tok::Prim(id) => {
                let name = &names.get(*id).text;
                out.push('\\');
                out.push_str(name);
                word = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '@');
            }
            Tok::Stop => {}
        }
        after_word = word;
    }
}
