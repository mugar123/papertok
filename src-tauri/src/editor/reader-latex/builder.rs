//! Building paragraphs and blocks from a flat stream: open groups, styles and environments
//! are a stack, so an unclosed brace costs a wrong style at most, never the rest of the text.
use super::*;
use environments::Env;
use model::{Block, Inline, Wrap};
use numbering::Anchor;

/// Styles, links and highlights open at once. More add nothing a reader can see.
const MAX_OPEN: usize = 16;
/// Groups and environments open at once; deeper braces are only counted.
const MAX_SCOPES: usize = 4096;

struct Open {
    wrap: Option<Wrap>,
    children: Vec<Inline>,
}

/// What closes a scope.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Closer {
    Brace,
    EndGroup,
    Environment(Rc<str>),
}

pub(super) struct Scope {
    pub closer: Closer,
    pub env: Env,
    /// The styles open when it began.
    open: usize,
    /// The blocks before it, when it collects its own.
    pub before: Option<Vec<Block>>,
    /// What a `\label` named when it began.
    anchor: Option<Anchor>,
    /// A mark written when it ends (`\bibinfo`).
    tail: Option<char>,
    /// The definitions kept when it began. None for braces that are no group of TeX: they
    /// hold the argument of a command PaperTok does not know.
    kept: Option<usize>,
}

pub(super) struct Out {
    pub blocks: Vec<Block>,
    open: Vec<Open>,
    pub scopes: Vec<Scope>,
    environments: HashMap<Rc<str>, usize>,
    uncounted: usize,
    /// Inline content only: a table cell, a caption, a footnote.
    pub inline_only: bool,
    /// Whether the paragraph holds anything but space.
    pub started: bool,
    spaced: bool,
    code: usize,
    /// Targets (`\hypertarget`) waiting for the block they stand before.
    pub targets: Vec<String>,
    /// Whether the last block is a picture this paragraph set, so another joins it.
    pub picture: bool,
    /// Whether braces that come next are an argument of an unknown command, or one more.
    pub argument: bool,
}

impl Default for Out {
    fn default() -> Self {
        Self {
            blocks: Vec::new(),
            open: vec![Open {
                wrap: None,
                children: Vec::new(),
            }],
            scopes: Vec::new(),
            environments: HashMap::new(),
            uncounted: 0,
            inline_only: false,
            started: false,
            spaced: true,
            code: 0,
            targets: Vec::new(),
            picture: false,
            argument: false,
        }
    }
}

impl Out {
    fn top(&mut self) -> &mut Vec<Inline> {
        if self.open.is_empty() {
            self.open.push(Open {
                wrap: None,
                children: Vec::new(),
            });
        }
        let last = self.open.len() - 1;
        &mut self.open[last].children
    }
    pub fn in_code(&self) -> bool {
        self.code > 0
    }
    pub fn last_char(&mut self) -> Option<char> {
        match self.top().last() {
            Some(Inline::Text(text)) => text.chars().next_back(),
            _ => None,
        }
    }
    pub fn replace_last(&mut self, char: char) {
        if let Some(Inline::Text(text)) = self.top().last_mut() {
            text.pop();
            text.push(char);
        }
    }
    /// The innermost environment, past the braces inside it.
    pub fn environment(&mut self) -> Option<&mut Env> {
        self.scopes
            .iter_mut()
            .rev()
            .map(|scope| &mut scope.env)
            .find(|env| !matches!(env, Env::Group))
    }
    pub fn find(&mut self, test: impl Fn(&Env) -> bool) -> Option<&mut Env> {
        self.scopes
            .iter_mut()
            .rev()
            .map(|scope| &mut scope.env)
            .find(|env| test(env))
    }
    /// Drops the space at the end of the line. Whether the line holds anything.
    pub fn end_line(&mut self) -> bool {
        let top = self.top();
        while let Some(Inline::Text(text)) = top.last_mut() {
            text.truncate(text.trim_end().len());
            if !text.is_empty() {
                return true;
            }
            top.pop();
        }
        !matches!(top.last(), None | Some(Inline::Break))
    }
    pub fn lists(&self) -> usize {
        self.scopes
            .iter()
            .filter(|scope| matches!(scope.env, Env::List(_)))
            .count()
    }
    pub fn is_open(&self, name: &str) -> bool {
        self.environments.get(name).is_some_and(|count| *count > 0)
    }
}

fn trim_end(content: &mut Vec<Inline>) {
    while let Some(last) = content.last_mut() {
        let empty = match last {
            Inline::Text(text) => {
                text.truncate(text.trim_end().len());
                text.is_empty()
            }
            Inline::Break => true,
            Inline::Wrapped(_, children) => {
                trim_end(children);
                children.is_empty()
            }
            Inline::Math(_) | Inline::Pending(_) => false,
        };
        if !empty {
            return;
        }
        content.pop();
    }
}

impl Converter<'_> {
    /// Adds one character of prose as it is.
    pub(super) fn put(&mut self, char: char) {
        if !self.in_body {
            return;
        }
        self.output += char.len_utf8();
        if !char.is_whitespace() {
            self.out.started = true;
            self.out.picture = false;
        } else if !self.out.started && !self.out.in_code() {
            return;
        }
        self.out.spaced = char == ' ';
        let top = self.out.top();
        if let Some(Inline::Text(text)) = top.last_mut() {
            text.push(char);
        } else {
            top.push(Inline::Text(char.into()));
            self.nodes += 1;
        }
    }
    pub(super) fn put_str(&mut self, text: &str) {
        text.chars().for_each(|char| self.put(char));
    }
    pub(super) fn space(&mut self) {
        if self.out.started && !self.out.spaced {
            self.put(' ');
        }
    }
    pub(super) fn line_break(&mut self) {
        if self.out.started {
            if let Some(Inline::Text(text)) = self.out.top().last_mut() {
                text.truncate(text.trim_end_matches(' ').len());
            }
            self.inline(Inline::Break);
            self.out.spaced = true;
        }
    }
    pub(super) fn inline(&mut self, item: Inline) {
        if !self.in_body {
            return;
        }
        if item != Inline::Break {
            self.out.started = true;
            self.out.picture = false;
            self.out.spaced = false;
        }
        self.nodes += 1;
        self.out.top().push(item);
    }
    pub(super) fn inlines(&mut self, items: Vec<Inline>) {
        items.into_iter().for_each(|item| self.inline(item));
    }

    /// Opens a style or link until the current scope ends.
    pub(super) fn open(&mut self, wrap: Wrap) {
        let repeated = self
            .out
            .open
            .iter()
            .any(|open| open.wrap.as_ref() == Some(&wrap));
        if repeated || self.out.open.len() > MAX_OPEN || !self.in_body {
            return;
        }
        if wrap == Wrap::Code {
            self.out.code += 1;
        }
        self.out.open.push(Open {
            wrap: Some(wrap),
            children: Vec::new(),
        });
    }
    fn close_open(&mut self, length: usize) {
        while self.out.open.len() > length.max(1) {
            let Some(open) = self.out.open.pop() else {
                return;
            };
            let Some(wrap) = open.wrap else { return };
            if wrap == Wrap::Code {
                self.out.code -= 1;
            }
            if !open.children.is_empty() {
                self.nodes += 1;
                self.out.top().push(Inline::Wrapped(wrap, open.children));
            }
        }
    }

    pub(super) fn begin_scope(&mut self, closer: Closer, env: Env) {
        if self.out.scopes.len() >= MAX_SCOPES {
            self.out.uncounted += 1;
            return;
        }
        if let Closer::Environment(name) = &closer {
            *self.out.environments.entry(name.clone()).or_default() += 1;
        }
        let anchor = if matches!(env, Env::Group) {
            None
        } else {
            self.numbers.current.clone()
        };
        self.out.scopes.push(Scope {
            closer,
            env,
            open: self.out.open.len(),
            before: None,
            anchor,
            tail: None,
            kept: Some(self.locals.begin()),
        });
    }
    /// Begins the scope of an unknown command's argument, whose definitions outlive it: such
    /// a command often runs its argument as it stands (`\AtBeginDocument`).
    pub(super) fn begin_argument(&mut self) {
        let length = self.out.scopes.len();
        self.begin_scope(Closer::Brace, Env::Group);
        if self.out.scopes.len() > length {
            self.locals.ignore();
            if let Some(scope) = self.out.scopes.last_mut() {
                scope.kept = None;
            }
        }
    }
    /// Begins a scope whose blocks are collected apart.
    pub(super) fn begin_container(&mut self, closer: Closer, env: Env) {
        let length = self.out.scopes.len();
        self.begin_scope(closer, env);
        if self.out.scopes.len() > length {
            let before = std::mem::take(&mut self.out.blocks);
            if let Some(scope) = self.out.scopes.last_mut() {
                scope.before = Some(before);
            }
        }
    }
    /// A group whose styles are `wraps`. Its braces follow, or one token does.
    pub(super) fn wrapped_argument(&mut self, wraps: Vec<Wrap>, tail: Option<char>) -> Result<()> {
        self.skip_spaces()?;
        match self.peek()? {
            Tok::Open => {
                self.next()?;
            }
            Tok::Stop | Tok::Close | Tok::Par => return Ok(()),
            _ => {
                let tok = self.next()?;
                self.input.push([tok, Tok::Close]);
            }
        }
        let length = self.out.scopes.len();
        self.begin_scope(Closer::Brace, Env::Group);
        if self.out.scopes.len() > length {
            wraps.into_iter().for_each(|wrap| self.open(wrap));
            if let Some(scope) = self.out.scopes.last_mut() {
                scope.tail = tail;
            }
        }
        Ok(())
    }

    /// Closes the innermost scope when `closer` closes it. A brace that closes nothing, or
    /// that would cut an environment short, is dropped.
    pub(super) fn close(&mut self, closer: &Closer) -> Result<()> {
        if self.out.uncounted > 0 {
            self.out.uncounted -= 1;
            return Ok(());
        }
        if self
            .out
            .scopes
            .last()
            .is_some_and(|scope| scope.closer == *closer)
        {
            self.close_scope()?;
        }
        Ok(())
    }
    /// Closes the innermost environment called `name` and every scope left open inside it.
    pub(super) fn close_environment(&mut self, name: &str) -> Result<()> {
        if !self.out.is_open(name) {
            return Ok(());
        }
        self.out.uncounted = 0;
        while let Some(scope) = self.out.scopes.last() {
            let found = matches!(&scope.closer, Closer::Environment(open) if &**open == name);
            self.close_scope()?;
            if found {
                break;
            }
        }
        Ok(())
    }
    pub(super) fn close_all(&mut self) -> Result<()> {
        while !self.out.scopes.is_empty() {
            self.close_scope()?;
        }
        self.end_paragraph()
    }
    pub(super) fn close_scope(&mut self) -> Result<()> {
        let Some(scope) = self.out.scopes.last() else {
            return Ok(());
        };
        let open = scope.open;
        let tail = scope.tail;
        let group = matches!(scope.env, Env::Group);
        if let Closer::Environment(name) = &scope.closer {
            if let Some(count) = self.out.environments.get_mut(name) {
                *count -= 1;
            }
        }
        if let Some(tail) = tail {
            self.put(tail);
        }
        if !group {
            self.end_environment()?;
        }
        let Some(scope) = self.out.scopes.pop() else {
            return Ok(());
        };
        self.close_open(open);
        if !group {
            self.numbers.current = scope.anchor;
        }
        match scope.kept {
            Some(kept) => self.end_definitions(kept),
            None => self.out.argument = true,
        }
        Ok(())
    }

    /// Ends the paragraph. The styles open in it go on in the next one.
    pub(super) fn end_paragraph(&mut self) -> Result<()> {
        let mut content = Vec::new();
        for open in self.out.open.iter_mut().rev() {
            let mut children = std::mem::take(&mut open.children);
            children.append(&mut content);
            content = match &open.wrap {
                Some(wrap) if !children.is_empty() => vec![Inline::Wrapped(wrap.clone(), children)],
                _ => children,
            };
        }
        let started = std::mem::take(&mut self.out.started);
        self.out.spaced = true;
        self.count(self.out.open.len() - 1, 0)?;
        if started {
            trim_end(&mut content);
            if !content.is_empty() {
                if self.generated && !self.out.targets.is_empty() {
                    // The paragraph has no id. Its target goes with it, for what it may be.
                    let target = self.out.targets.remove(0);
                    content.insert(0, blocks::target_mark(&target));
                    self.out.targets.clear();
                }
                self.block(Block::Paragraph(content))?;
            }
        }
        Ok(())
    }
    pub(super) fn block(&mut self, block: Block) -> Result<()> {
        if !self.in_body {
            return Ok(());
        }
        self.count(1, 0)?;
        if !matches!(block, Block::Paragraph(_)) {
            self.out.targets.clear();
        }
        self.out.picture = false;
        self.after_title = false;
        self.out.blocks.push(block);
        Ok(())
    }

    /// `toks` converted on their own, as blocks.
    pub(super) fn blocks_of(&mut self, toks: Vec<Tok>, inline_only: bool) -> Result<Vec<Block>> {
        if self.nested >= MAX_ARGUMENT_DEPTH {
            let text: String = toks
                .iter()
                .filter_map(|tok| match tok {
                    Tok::Char(char) => Some(*char),
                    Tok::Space | Tok::Par | Tok::Tilde => Some(' '),
                    _ => None,
                })
                .collect();
            return Ok(vec![Block::Paragraph(vec![Inline::Text(text)])]);
        }
        let out = Out {
            inline_only,
            ..Out::default()
        };
        let before = std::mem::replace(&mut self.out, out);
        let in_body = std::mem::replace(&mut self.in_body, true);
        let in_math = std::mem::replace(&mut self.in_math, false);
        let conditionals = std::mem::take(&mut self.open_conditionals);
        self.nested += 1;
        self.apart(toks, |this| this.run())?;
        self.close_all()?;
        self.nested -= 1;
        self.open_conditionals = conditionals;
        self.in_math = in_math;
        self.in_body = in_body;
        Ok(std::mem::replace(&mut self.out, before).blocks)
    }
    pub(super) fn inline_of(&mut self, toks: Vec<Tok>) -> Result<Vec<Inline>> {
        Ok(model::joined(self.blocks_of(toks, true)?))
    }
    pub(super) fn text_of(&mut self, toks: Vec<Tok>) -> Result<String> {
        let content = self.inline_of(toks)?;
        Ok(model::clean(&model::plain(&content)))
    }
}
