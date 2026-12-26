//! The paper's own commands: reading their definitions, expanding their calls and deciding
//! TeX's conditionals. A command's definition ends with its group, as in TeX; environments,
//! counters and toggles are global. A form PaperTok cannot follow is ignored.
use super::*;

/// Macro calls in one document. A paper dense with macros makes tens of thousands.
const MAX_EXPANSIONS: usize = 2_000_000;

/// The tokens a definition inside a group counts as, for the meaning kept until it ends.
const LOCAL_COST: usize = 64;

/// The most tokens an `\edef` or `\xdef` body may expand to.
const MAX_EXPANDED_BODY: usize = 65_536;

/// What stands for an absent optional argument, and for a star that was or was not given.
const NO_VALUE: Tok = Tok::Char(MARKER_FIRST);
const STARRED: Tok = Tok::Char('\u{e009}');
const UNSTARRED: Tok = Tok::Char(MARKER_LAST);
pub(super) const MARKER_FIRST: char = '\u{e008}';
pub(super) const MARKER_LAST: char = '\u{e00a}';

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Param {
    Mandatory,
    Optional(Vec<Tok>),
    Star,
    /// Up to these tokens, as `\def\f#1;{…}` reads it.
    Delimited(Vec<Tok>),
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Macro {
    /// Tokens a `\def` expects before its first parameter.
    pub prefix: Vec<Tok>,
    pub params: Vec<Param>,
    pub body: Rc<[Tok]>,
}

#[derive(Clone)]
pub(super) struct Environment {
    pub begin: Rc<Macro>,
    pub end: Rc<[Tok]>,
}

impl Macro {
    /// The tokens a copy of it writes out.
    fn length(&self) -> usize {
        let params = self.params.iter().map(|param| match param {
            Param::Optional(toks) | Param::Delimited(toks) => toks.len(),
            Param::Mandatory | Param::Star => 0,
        });
        self.body.len() + self.prefix.len() + params.sum::<usize>()
    }
    fn constant(body: Vec<Tok>) -> Self {
        Self {
            prefix: Vec::new(),
            params: Vec::new(),
            body: body.into(),
        }
    }
    pub fn with(count: u8, default: Option<Vec<Tok>>, body: Vec<Tok>) -> Self {
        let mut params = Vec::new();
        for index in 0..count {
            params.push(match (index, &default) {
                (0, Some(default)) => Param::Optional(default.clone()),
                _ => Param::Mandatory,
            });
        }
        Self {
            prefix: Vec::new(),
            params,
            body: body.into(),
        }
    }
}

/// The definitions made inside open groups, the last one last, as TeX's save stack.
#[derive(Default)]
pub(super) struct Locals {
    groups: usize,
    kept: Vec<Local>,
    /// Whether the definition being read is `\global`.
    global: bool,
}

struct Local {
    id: u32,
    /// What the command meant before, unless a `\global` definition came after.
    before: Option<Meaning>,
    /// Its line in the preamble of the drawings.
    line: std::ops::Range<usize>,
}

impl Locals {
    /// A group begins. Answers what `end_definitions` takes when it ends.
    pub fn begin(&mut self) -> usize {
        self.groups += 1;
        self.kept.len()
    }
    /// The group that just began is none.
    pub fn ignore(&mut self) {
        self.groups -= 1;
    }
}

/// `#1` and `##` as a definition's body means them.
pub(super) fn body(toks: Vec<Tok>) -> Vec<Tok> {
    let mut out = Vec::with_capacity(toks.len());
    let mut toks = toks.into_iter().peekable();
    while let Some(tok) = toks.next() {
        if tok == Tok::Hash {
            match toks.peek() {
                Some(Tok::Char(digit @ '1'..='9')) => {
                    out.push(Tok::Param(*digit as u8 - b'0'));
                    toks.next();
                    continue;
                }
                Some(Tok::Hash) => {
                    toks.next();
                }
                _ => {}
            }
        }
        out.push(tok);
    }
    out
}

/// The argument a parameter stands for.
fn given(arguments: &[Vec<Tok>], number: u8) -> &[Tok] {
    let index = usize::from(number).checked_sub(1);
    index.and_then(|at| arguments.get(at)).map_or(&[], |a| a)
}
fn substitute(body: &[Tok], arguments: &[Vec<Tok>]) -> Vec<Tok> {
    let mut out = Vec::with_capacity(body.len());
    for tok in body {
        match tok {
            Tok::Param(number) => out.extend_from_slice(given(arguments, *number)),
            tok => out.push(*tok),
        }
    }
    out
}

fn trimmed(toks: &[Tok]) -> &[Tok] {
    let start = toks
        .iter()
        .position(|tok| *tok != Tok::Space)
        .unwrap_or(toks.len());
    let end = toks
        .iter()
        .rposition(|tok| *tok != Tok::Space)
        .map_or(start, |at| at + 1);
    &toks[start..end]
}

/// Whether a name no file of the paper defines reads as a conditional of TeX, which ends at
/// `\fi`. `\iff` is mathematics. Before a brace it is a test that takes its branches as
/// arguments, as those of etoolbox and biblatex do.
fn branching(name: &str, next: Tok) -> bool {
    name.starts_with("if")
        && name != "iff"
        && next != Tok::Open
        && matches!(test_arguments(name), None | Some(0))
}

/// How many arguments a package's test reads before its two branches.
fn test_arguments(name: &str) -> Option<usize> {
    Some(match name {
        "ifdraft" | "ifoptionfinal" | "ifthispageodd" | "ifciteseen" | "iffirstcitekey"
        | "iflastcitekey" | "ifciteibid" | "ifciteidem" | "ifopcit" | "ifloccit" | "ifcitation"
        | "ifbibliography" | "ifsingletitle" | "iffootnote" => 0,
        "iflanguage" | "ifundef" | "ifcsundef" | "ifdef" | "ifcsdef" | "ifdefmacro"
        | "ifcsmacro" | "ifdefempty" | "ifcsempty" | "ifdefvoid" | "ifcsvoid" | "ifnumodd"
        | "ifboolexpr" | "ifentrytype" | "ifentryseen" | "iffieldundef" | "iflistundef"
        | "ifnameundef" | "iffieldbibstring" | "iffieldint" | "iffieldnum" | "iffieldpages"
        | "ifinteger" | "ifnumeral" | "ifnumerals" | "ifpages" | "ifkeyword" | "ifcategory" => 1,
        "ifstrequal" | "ifcsequal" | "ifdefequal" | "ifdefstring" | "ifcsstring"
        | "ifdefstrequal" | "ifcsstrequal" | "ifinlist" | "ifinlistcs" | "ifnumequal"
        | "ifnumgreater" | "ifnumless" | "ifdimequal" | "ifdimgreater" | "ifdimless"
        | "iffieldsequal" | "iffieldequals" | "iffieldequalstr" | "ifnamesequal"
        | "ifnameequals" | "iflistsequal" | "iflistequals" => 2,
        "ifnumcomp" | "ifdimcomp" => 3,
        _ if name.starts_with("ifdef") || name.starts_with("ifcsdef") => 1,
        _ => return None,
    })
}

impl Converter<'_> {
    /// Replaces a call of one of the paper's own commands with what it stands for. False when
    /// the command is LaTeX's.
    pub(super) fn expand(&mut self, id: u32) -> Result<bool> {
        match &self.names.get(id).meaning {
            Meaning::Original => {
                if self.names.get(id).command != Command::Unknown {
                    return Ok(false);
                }
                return self.expand_known_package(id);
            }
            Meaning::Conditional(toggle) => {
                let value = self.toggles.contains(&**toggle);
                self.branch(value)?;
            }
            Meaning::SetConditional(toggle, value) => {
                let toggle = toggle.to_string();
                if *value {
                    self.toggles.insert(toggle);
                } else {
                    self.toggles.remove(&toggle);
                }
            }
            Meaning::Macro(found) => {
                let found = found.clone();
                self.call(&found)?;
            }
        }
        Ok(true)
    }

    pub(super) fn call(&mut self, found: &Macro) -> Result<()> {
        let depth = self.input.depth();
        self.numbers.expansions += 1;
        if self.numbers.expansions > MAX_EXPANSIONS {
            return Err(reader_document::LIMIT.into());
        }
        let arguments = self.call_arguments(found)?;
        // Measured before it is written out: a short body can use a long argument many times.
        let uses = found.body.iter().map(|tok| match tok {
            Tok::Param(number) => given(&arguments, *number).len(),
            _ => 0,
        });
        let length = uses.fold(found.body.len(), usize::saturating_add);
        self.input.charge(length)?;
        self.input
            .expand(substitute(&found.body, &arguments), depth);
        Ok(())
    }

    fn call_arguments(&mut self, found: &Macro) -> Result<Vec<Vec<Tok>>> {
        if !found.prefix.is_empty() {
            self.until(&found.prefix)?;
        }
        let mut arguments = Vec::with_capacity(found.params.len());
        for param in &found.params {
            let argument = match param {
                Param::Mandatory => self.argument()?,
                Param::Optional(default) => {
                    if self.peek()? == Tok::Space {
                        self.skip_spaces()?;
                    }
                    match self.optional()? {
                        Some(given) => given,
                        None => {
                            self.input.charge(default.len())?;
                            default.clone()
                        }
                    }
                }
                Param::Star => {
                    vec![if self.star()? { STARRED } else { UNSTARRED }]
                }
                Param::Delimited(end) => self.until(end)?,
            };
            arguments.push(argument);
        }
        Ok(arguments)
    }

    /// Everything up to the tokens of `end`, which are read too.
    fn until(&mut self, end: &[Tok]) -> Result<Vec<Tok>> {
        let mut out: Vec<Tok> = Vec::new();
        let mut depth = 0usize;
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => return Ok(out),
                Tok::Open => depth += 1,
                Tok::Close if depth == 0 => {
                    self.input.push([Tok::Close]);
                    return Ok(out);
                }
                Tok::Close => depth -= 1,
                _ => {}
            }
            out.push(tok);
            if depth == 0 && out.ends_with(end) {
                out.truncate(out.len() - end.len());
                // TeX strips the braces of an argument that is one group.
                if out.first() == Some(&Tok::Open) && out.last() == Some(&Tok::Close) {
                    let mut depth = 0usize;
                    let whole = out[..out.len() - 1].iter().all(|tok| {
                        match tok {
                            Tok::Open => depth += 1,
                            Tok::Close => depth -= 1,
                            _ => {}
                        }
                        depth > 0
                    });
                    if whole {
                        out.pop();
                        out.remove(0);
                    }
                }
                return Ok(out);
            }
        }
    }

    /// The command a definition names: `\name`, `{\name}` or a `\csname`.
    fn defined_name(&mut self) -> Result<Option<u32>> {
        self.skip_spaces()?;
        let tok = self.next()?;
        let tok = if tok == Tok::Open {
            let inner = self.group()?;
            match trimmed(&inner).first() {
                Some(tok) => *tok,
                None => return Ok(None),
            }
        } else {
            tok
        };
        match tok {
            Tok::Cs(id) | Tok::Prim(id) => Ok(Some(id)),
            tok => {
                if tok != Tok::Stop {
                    self.input.push([tok]);
                }
                Ok(None)
            }
        }
    }
    fn parameter_count(&mut self) -> Result<(u8, Option<Vec<Tok>>)> {
        let Some(count) = self.optional()? else {
            return Ok((0, None));
        };
        let count = self.source_text(&count).trim().parse().unwrap_or(0u8);
        let default = if count > 0 { self.optional()? } else { None };
        Ok((count.min(9), default))
    }

    /// Gives a command the paper's meaning, unless it is one whose meaning is the structure.
    fn define(&mut self, id: u32, found: Macro) -> Result<()> {
        let name = self.names.get(id);
        if structural(name.command) {
            return Ok(());
        }
        if self.input.in_package() {
            // A style's internals drive TeX's own typesetting.
            let internal = |tok: &Tok| match tok {
                Tok::Cs(id) | Tok::Prim(id) => self.names.get(*id).text.contains('@'),
                _ => false,
            };
            if name.command != Command::Unknown
                || name.text.contains('@')
                || found.body.iter().any(internal)
            {
                return Ok(());
            }
        }
        let line = match self.definition_text(id, &found) {
            Some(text) => self.pictures.setup(&text),
            None => 0..0,
        };
        let before = self.names.mean(id, Meaning::Macro(Rc::new(found)));
        if self.locals.global {
            self.input.charge(self.locals.kept.len())?;
            for local in self.locals.kept.iter_mut().filter(|local| local.id == id) {
                local.before = None;
            }
        } else if self.locals.groups > 0 {
            self.input.charge(LOCAL_COST)?;
            self.locals.kept.push(Local {
                id,
                before: Some(before),
                line,
            });
        }
        Ok(())
    }
    /// A group ends: the commands defined since `kept` mean what they meant before it.
    pub(super) fn end_definitions(&mut self, kept: usize) {
        self.locals.groups -= 1;
        // The last one first, so what each drop moves back is no line still to be dropped.
        while self.locals.kept.len() > kept {
            let Some(local) = self.locals.kept.pop() else {
                return;
            };
            if let Some(before) = local.before {
                self.names.mean(local.id, before);
            }
            self.pictures.forget(local.line);
        }
    }

    /// `\global` before a definition, with what TeX passes over between them. Before anything
    /// else it changes nothing the Reader shows.
    fn global_definition(&mut self) -> Result<()> {
        loop {
            let tok = self.next()?;
            let id = match tok {
                Tok::Space => continue,
                Tok::Stop => return Ok(()),
                Tok::Cs(id) | Tok::Prim(id) => id,
                tok => {
                    self.input.push([tok]);
                    return Ok(());
                }
            };
            let name = self.names.get(id);
            let original = matches!(tok, Tok::Prim(_)) || matches!(name.meaning, Meaning::Original);
            let prefix = matches!(
                &*name.text,
                "global" | "long" | "outer" | "protected" | "relax"
            );
            match name.command {
                _ if original && prefix => {}
                Command::ExpandAfter if original => self.expand_after()?,
                command @ (Command::Define
                | Command::DefineMissing
                | Command::Def { .. }
                | Command::Let { .. }
                | Command::DefineByParameters)
                    if original =>
                {
                    let was_global = std::mem::replace(&mut self.locals.global, true);
                    let result = self.definition(command);
                    self.locals.global = was_global;
                    return result.map(|_| ());
                }
                _ => {
                    self.input.push([tok]);
                    return Ok(());
                }
            }
        }
    }

    /// The definition as a drawing's preamble repeats it.
    fn definition_text(&self, id: u32, found: &Macro) -> Option<String> {
        let name = &self.names.get(id).text;
        let text = |toks: &[Tok]| {
            let mut twice = Vec::with_capacity(toks.len());
            for tok in toks {
                twice.push(*tok);
                if *tok == Tok::Hash {
                    twice.push(Tok::Hash);
                }
            }
            self.source_text(&twice)
        };
        let body = text(&found.body);
        let mandatory = |params: &[Param]| params.iter().all(|param| *param == Param::Mandatory);
        match found.params.as_slice() {
            [Param::Optional(default), rest @ ..] if mandatory(rest) => Some(format!(
                "\\providecommand{{\\{name}}}{{}}\\renewcommand{{\\{name}}}[{}][{}]{{{body}}}",
                rest.len() + 1,
                text(default)
            )),
            params
                if params
                    .iter()
                    .all(|param| matches!(param, Param::Mandatory | Param::Delimited(_))) =>
            {
                let mut pattern = text(&found.prefix);
                for (index, param) in params.iter().enumerate() {
                    pattern.push_str(&format!("#{}", index + 1));
                    if let Param::Delimited(end) = param {
                        pattern.push_str(&text(end));
                    }
                }
                Some(format!("\\def\\{name}{pattern}{{{body}}}"))
            }
            _ => None,
        }
    }

    /// Runs a command that defines something. False when `command` defines nothing.
    pub(super) fn definition(&mut self, command: Command) -> Result<bool> {
        match command {
            Command::Define | Command::DefineMissing => {
                self.star()?;
                let Some(id) = self.defined_name()? else {
                    return Ok(true);
                };
                let (count, default) = self.parameter_count()?;
                let toks = self.argument()?;
                if command == Command::DefineMissing
                    && (self.names.get(id).command != Command::Unknown
                        || self.names.macro_of(id).is_some())
                {
                    return Ok(true);
                }
                self.define(id, Macro::with(count, default, body(toks)))?;
            }
            Command::Global => self.global_definition()?,
            Command::Def {
                global: true,
                expanded,
            } => {
                let was_global = std::mem::replace(&mut self.locals.global, true);
                let result = self.primitive_definition(expanded);
                self.locals.global = was_global;
                result?;
            }
            Command::Def {
                global: false,
                expanded,
            } => self.primitive_definition(expanded)?,
            Command::Let { global: true } => {
                let was_global = std::mem::replace(&mut self.locals.global, true);
                let result = self.let_definition();
                self.locals.global = was_global;
                result?;
            }
            Command::Let { global: false } => self.let_definition()?,
            Command::DefineByParameters => {
                let Some(id) = self.defined_name()? else {
                    return Ok(true);
                };
                let specification = self.argument()?;
                let toks = self.argument()?;
                if let Some(params) = document_parameters(&specification) {
                    self.define(
                        id,
                        Macro {
                            prefix: Vec::new(),
                            params,
                            body: body(toks).into(),
                        },
                    )?;
                }
            }
            Command::MathOperator => {
                let star = self.star()?;
                let Some(id) = self.defined_name()? else {
                    return Ok(true);
                };
                let mut toks = vec![self.cs("operatorname")];
                if star {
                    toks.push(Tok::Char('*'));
                }
                toks.push(Tok::Open);
                toks.extend(self.argument()?);
                toks.push(Tok::Close);
                self.define(id, Macro::constant(toks))?;
            }
            Command::PairedDelimiter => {
                let Some(id) = self.defined_name()? else {
                    return Ok(true);
                };
                let left = self.argument()?;
                let right = self.argument()?;
                self.pictures.setup(&format!(
                    "\\ifdefined\\DeclarePairedDelimiter\\DeclarePairedDelimiter{{\\{}}}{{{}}}{{{}}}\\fi",
                    self.names.get(id).text,
                    self.source_text(&left),
                    self.source_text(&right)
                ));
                let mut toks = vec![
                    self.cs("IfBooleanTF"),
                    Tok::Param(1),
                    Tok::Open,
                    self.cs("left"),
                ];
                toks.extend(&left);
                toks.push(Tok::Param(3));
                toks.push(self.cs("right"));
                toks.extend(&right);
                toks.extend([Tok::Close, Tok::Open]);
                toks.extend(&left);
                toks.push(Tok::Param(3));
                toks.extend(&right);
                toks.push(Tok::Close);
                self.define(
                    id,
                    Macro {
                        prefix: Vec::new(),
                        params: vec![Param::Star, Param::Optional(Vec::new()), Param::Mandatory],
                        body: toks.into(),
                    },
                )?;
            }
            Command::NewEnvironment => {
                self.star()?;
                let name = self.word()?;
                let (count, default) = self.parameter_count()?;
                let begin = self.argument()?;
                let end = self.argument()?;
                let internal = self.input.in_package()
                    && (self.source_text(&begin).contains('@')
                        || self.source_text(&end).contains('@'));
                if !internal && !environments::structural(&name) {
                    self.environments.insert(
                        name.into(),
                        Environment {
                            begin: Rc::new(Macro::with(count, default, body(begin))),
                            end: body(end).into(),
                        },
                    );
                }
            }
            Command::NewListing { minted, after } => {
                // Only `\newminted` names its environment in brackets, or after its language.
                let given = self.optional()?.map(|toks| self.source_text(&toks));
                let word = self.word()?;
                let (count, default) = self.parameter_count()?;
                self.skip_arguments(after)?;
                if minted {
                    let name = given.unwrap_or_else(|| format!("{word}code"));
                    self.listings.insert(format!("{name}*"), 1);
                    self.listings.insert(name, 0);
                } else if !environments::structural(&word) {
                    let braced = count - u8::from(default.is_some());
                    self.listings.insert(word, braced);
                }
            }
            Command::NewTheorem => self.new_theorem()?,
            Command::NewIf => {
                let Some(id) = self.defined_name()? else {
                    return Ok(true);
                };
                let name = self.names.text(id);
                let toggle: Rc<str> = name.strip_prefix("if").unwrap_or(&name).into();
                let on = self.names.id(&format!("{toggle}true"));
                let off = self.names.id(&format!("{toggle}false"));
                self.toggles.remove(&*toggle);
                self.names.mean(id, Meaning::Conditional(toggle.clone()));
                self.names
                    .mean(on, Meaning::SetConditional(toggle.clone(), true));
                self.names.mean(off, Meaning::SetConditional(toggle, false));
            }
            Command::NewLength => {
                if let Some(id) = self.defined_name()? {
                    self.names.declare_length(id);
                    let name = self.names.text(id);
                    // TeX refuses to declare one twice.
                    if !self.input.in_package() && !self.pictures.declares(&format!("\\{name}")) {
                        self.pictures.setup(&format!("\\newlength{{\\{name}}}"));
                    }
                }
            }
            Command::SetBox => self.set_box()?,
            Command::SaveBox => self.save_box()?,
            Command::NewCounter => {
                let name = self.word()?;
                let within = self.optional()?.map(|toks| self.source_text(&toks));
                self.numbers.declare(&name, within.as_deref());
            }
            Command::NumberWithin => {
                self.star()?;
                self.optional()?;
                let name = self.word()?;
                let within = self.word()?;
                self.number_within(&name, &within);
            }
            Command::NumberWithout => {
                self.star()?;
                let name = self.word()?;
                let parent = self.word()?;
                self.numbers.free(&name, &parent);
            }
            Command::SetCounter | Command::AddToCounter => {
                let name = self.word()?;
                let toks = self.argument()?;
                let value = self.integer(&toks).unwrap_or(0);
                let value = if command == Command::AddToCounter {
                    self.numbers.value(&name).saturating_add(value)
                } else {
                    value
                };
                self.numbers.set(&name, value);
            }
            Command::StepCounter => {
                let name = self.word()?;
                self.numbers.step(&name);
            }
            Command::SetToggle(value) => {
                let name = self.word()?;
                if value {
                    self.toggles.insert(name);
                } else {
                    self.toggles.remove(&name);
                }
            }
            Command::CrefName { capital } => {
                let kind = self.word()?;
                let one = self.argument()?;
                let many = self.argument()?;
                let one = self.text_of(one)?;
                let many = self.text_of(many)?;
                self.numbers.name_references(&kind, capital, one, many);
            }
            Command::AtLetter(value) => self.names.at_letter = value,
            Command::ExpandAfter => self.expand_after()?,
            Command::CsName => {
                let tok = self.computed_name()?;
                self.input.push([tok]);
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    /// `\def`, `\edef`, `\gdef` or `\xdef`: `\def\name<parameters>{body}`.
    fn primitive_definition(&mut self, expanded: bool) -> Result<()> {
        let Some(id) = self.defined_name()? else {
            return self.active_character();
        };
        let mut prefix = Vec::new();
        let mut params = Vec::new();
        let mut count = 0u8;
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => return Ok(()),
                Tok::Open => break,
                Tok::Hash => match self.peek()? {
                    Tok::Char('1'..='9') => {
                        self.next()?;
                        count += 1;
                        params.push(Param::Mandatory);
                    }
                    // `#{`: the argument ends at the body's brace.
                    _ => continue,
                },
                tok => match params.last_mut() {
                    None => prefix.push(tok),
                    Some(Param::Delimited(end)) => end.push(tok),
                    Some(last) => *last = Param::Delimited(vec![tok]),
                },
            }
            if count > 9 || prefix.len() > 32 {
                return Ok(());
            }
        }
        let toks = self.group()?;
        // `\def\a{#1}` inside another macro's body arrives with its own `#` already single.
        let body = body(toks);
        let body = if expanded {
            self.expand_definition_body(body)?
        } else {
            body
        };
        self.define(
            id,
            Macro {
                prefix,
                params,
                body: body.into(),
            },
        )
    }

    /// Expands an `\edef` or `\xdef` replacement text when the macro is defined, leaving
    /// unexpandable commands, assignments and parameter tokens untouched.
    fn expand_definition_body(&mut self, toks: Vec<Tok>) -> Result<Vec<Tok>> {
        let conditionals = std::mem::take(&mut self.open_conditionals);
        let global = std::mem::take(&mut self.locals.global);
        let result = self.apart(toks, |this| {
            let mut out = Vec::new();
            loop {
                let tok = this.next()?;
                match tok {
                    Tok::Stop => break,
                    Tok::Cs(id) | Tok::Prim(id) => {
                        let original = if matches!(tok, Tok::Prim(_)) {
                            true
                        } else {
                            match &this.names.get(id).meaning {
                                Meaning::Macro(found) => {
                                    let found = found.clone();
                                    this.call(&found)?;
                                    continue;
                                }
                                Meaning::Conditional(toggle) => {
                                    let value = this.toggles.contains(&**toggle);
                                    this.branch(value)?;
                                    continue;
                                }
                                Meaning::SetConditional(_, _) => false,
                                Meaning::Original => true,
                            }
                        };
                        if original {
                            let command = this.names.get(id).command;
                            let name = this.names.text(id);
                            if &*name == "noexpand" {
                                let protected = this.next()?;
                                if protected != Tok::Stop {
                                    if out.len() >= MAX_EXPANDED_BODY {
                                        return Err(reader_document::LIMIT.into());
                                    }
                                    out.push(protected);
                                }
                                continue;
                            }
                            if &*name == "unexpanded" {
                                this.skip_spaces()?;
                                loop {
                                    let next = this.peek()?;
                                    if this.command_of(next) != Some(Command::ExpandAfter) {
                                        break;
                                    }
                                    this.next()?;
                                    this.expand_after()?;
                                    this.skip_spaces()?;
                                }
                                let protected = this.argument()?;
                                if out.len().saturating_add(protected.len()) > MAX_EXPANDED_BODY {
                                    return Err(reader_document::LIMIT.into());
                                }
                                this.input.charge(protected.len())?;
                                out.extend(protected);
                                continue;
                            }
                            match command {
                                Command::ExpandAfter => {
                                    this.expand_after()?;
                                    continue;
                                }
                                Command::CsName => {
                                    let computed = this.computed_name()?;
                                    this.input.push([computed]);
                                    continue;
                                }
                                Command::CounterValue(style) => {
                                    let counter = this.word()?;
                                    let shown = this.counter_styled(&counter, style);
                                    let added = shown.chars().count();
                                    if out.len().saturating_add(added) > MAX_EXPANDED_BODY {
                                        return Err(reader_document::LIMIT.into());
                                    }
                                    this.input.charge(added)?;
                                    out.extend(shown.chars().map(Tok::Char));
                                    continue;
                                }
                                Command::CounterText => {
                                    let shown =
                                        this.counter_text(name.trim_start_matches("the"))?;
                                    let added = shown.chars().count();
                                    if out.len().saturating_add(added) > MAX_EXPANDED_BODY {
                                        return Err(reader_document::LIMIT.into());
                                    }
                                    this.input.charge(added)?;
                                    out.extend(shown.chars().map(Tok::Char));
                                    continue;
                                }
                                _ if this.conditional(command)? => continue,
                                Command::Unknown if this.expand_known_package(id)? => continue,
                                _ => {}
                            }
                        }
                        if out.len() >= MAX_EXPANDED_BODY {
                            return Err(reader_document::LIMIT.into());
                        }
                        out.push(tok);
                    }
                    tok => {
                        if out.len() >= MAX_EXPANDED_BODY {
                            return Err(reader_document::LIMIT.into());
                        }
                        out.push(tok);
                    }
                }
            }
            Ok(out)
        });
        self.locals.global = global;
        self.open_conditionals = conditionals;
        result
    }
    /// `\let\name=<token>`.
    fn let_definition(&mut self) -> Result<()> {
        let Some(id) = self.defined_name()? else {
            return Ok(());
        };
        self.skip_spaces()?;
        self.take('=')?;
        self.skip_spaces()?;
        match self.next()? {
            Tok::Stop => Ok(()),
            Tok::Cs(other) => match self.names.macro_of(other) {
                Some(found) => self.define(id, (*found).clone()),
                None => self.define(id, Macro::constant(vec![Tok::Prim(other)])),
            },
            tok => self.define(id, Macro::constant(vec![tok])),
        }
    }

    /// `\expandafter`: the token after the next one is expanded first.
    fn expand_after(&mut self) -> Result<()> {
        let first = self.next()?;
        if first == Tok::Stop {
            return Ok(());
        }
        let second = self.next()?;
        if self.command_of(second) == Some(Command::CsName) {
            let name = self.computed_name()?;
            self.input.push([first, name]);
            return Ok(());
        }
        let expanded = match second {
            Tok::Cs(id) => match self.names.macro_of(id) {
                Some(found) => {
                    self.call(&found)?;
                    true
                }
                None => false,
            },
            _ => false,
        };
        if !expanded && second != Tok::Stop {
            self.input.push([second]);
        }
        self.input.push([first]);
        Ok(())
    }
    /// The command `\csname … \endcsname` names.
    fn computed_name(&mut self) -> Result<Tok> {
        let mut toks = Vec::new();
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => break,
                Tok::Cs(id) => {
                    if self.names.get(id).command == Command::EndCsName {
                        break;
                    }
                    if self.expand(id)? {
                        continue;
                    }
                }
                _ => {}
            }
            toks.push(tok);
        }
        let name = self.source_text(&toks);
        Ok(self.cs(&name))
    }

    /// Runs a conditional. False when `command` is none.
    pub(super) fn conditional(&mut self, command: Command) -> Result<bool> {
        match command {
            Command::If(kind) => {
                let value = match kind {
                    If::True => true,
                    If::False | If::Unknown => false,
                    If::Math => self.in_math,
                    If::Same => {
                        self.skip_spaces()?;
                        let first = self.next()?;
                        let second = if first == Tok::Stop {
                            first
                        } else {
                            self.next()?
                        };
                        for tok in [first, second] {
                            if let Tok::Cs(id) = tok {
                                let found = self.names.macro_of(id);
                                self.input.charge(found.map_or(0, |found| found.length()))?;
                            }
                        }
                        self.same(first, second)
                    }
                    If::Number => self.compare_numbers()?,
                    If::Defined => {
                        self.skip_spaces()?;
                        let tok = self.next()?;
                        !self.undefined(tok)
                    }
                    If::NameDefined => {
                        let tok = self.computed_name()?;
                        !self.undefined(tok)
                    }
                };
                self.branch(value)?;
            }
            Command::Else => {
                if self.open_conditionals > 0 {
                    self.open_conditionals -= 1;
                    self.skip_branch(false)?;
                }
            }
            Command::Fi => self.open_conditionals = self.open_conditionals.saturating_sub(1),
            Command::IfThenElse => {
                let test = self.argument()?;
                let value = self.test(&test)?;
                self.choose(value)?;
            }
            Command::IfToggle => {
                let name = self.word()?;
                let value = self.toggles.contains(&name);
                self.choose(value)?;
            }
            Command::IfEmpty => {
                let toks = self.argument()?;
                self.choose(trimmed(&toks).is_empty())?;
            }
            Command::IfMarker(kind) => {
                let toks = self.argument()?;
                let marker = toks.first().copied();
                self.choose(match kind {
                    'b' => marker == Some(STARRED),
                    'n' => marker == Some(NO_VALUE),
                    _ => marker != Some(NO_VALUE),
                })?;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
    fn choose(&mut self, value: bool) -> Result<()> {
        let yes = self.argument()?;
        let no = self.argument()?;
        self.input.push(if value { yes } else { no });
        Ok(())
    }
    pub(super) fn branch(&mut self, value: bool) -> Result<()> {
        if value || self.skip_branch(true)? {
            self.open_conditionals += 1;
        }
        Ok(())
    }
    /// Runs a test of a package PaperTok did not read. What it cannot decide is false. False
    /// when `name` is no such test, or one PaperTok does not know, whose texts then stay.
    pub(super) fn package_test(&mut self, name: &str) -> Result<bool> {
        let next = self.peek()?;
        if branching(name, next) {
            self.branch(false)?;
            return Ok(true);
        }
        let Some(count) = test_arguments(name) else {
            return Ok(false);
        };
        let mut arguments = Vec::with_capacity(count);
        for _ in 0..count {
            arguments.push(self.argument()?);
        }
        let first = arguments.first().map_or(&[][..], |toks| trimmed(toks));
        let second = arguments.get(1).map_or(&[][..], |toks| trimmed(toks));
        let command = first.first().copied();
        let known = |tok: Option<Tok>| tok.is_some_and(|tok| !self.undefined(tok));
        let value = match name {
            "iflanguage" => blocks::language(&self.source_text(first))
                .is_some_and(|language| language == self.lang.unwrap_or("en")),
            "ifundef" => !known(command),
            "ifdef" => known(command),
            "ifcsundef" | "ifcsdef" => {
                let named = self.source_text(first);
                let tok = self.cs(&named);
                self.undefined(tok) == (name == "ifcsundef")
            }
            "ifdefempty" | "ifdefvoid" => match self.name(command.unwrap_or(Tok::Stop)) {
                Some(_) if name == "ifdefvoid" && !known(command) => true,
                _ => match command {
                    Some(Tok::Cs(id)) => self
                        .names
                        .macro_of(id)
                        .is_some_and(|found| found.body.is_empty()),
                    _ => false,
                },
            },
            "ifstrequal" => first == second,
            "ifnumequal" => self.compared(first, '=', second),
            "ifnumgreater" => self.compared(first, '>', second),
            "ifnumless" => self.compared(first, '<', second),
            "ifnumcomp" => match second.first() {
                Some(Tok::Char(relation)) => {
                    self.compared(first, *relation, trimmed(&arguments[2]))
                }
                _ => false,
            },
            _ => false,
        };
        self.choose(value)?;
        Ok(true)
    }
    /// Passes over a branch not taken. True when it ended at its own `\else`.
    fn skip_branch(&mut self, to_else: bool) -> Result<bool> {
        let package = self.input.in_package();
        let mut depth = 0usize;
        loop {
            let tok = self.next()?;
            let Tok::Cs(id) = tok else {
                if tok == Tok::Stop {
                    // The text left out may be the paper's, not a style's code.
                    if !package {
                        self.missing_source();
                    }
                    return Ok(false);
                }
                continue;
            };
            let next = self.peek()?;
            let name = self.names.get(id);
            match name.command {
                Command::Fi if depth == 0 => return Ok(false),
                Command::Fi => depth -= 1,
                Command::Else if depth == 0 && to_else => return Ok(true),
                Command::If(_) => depth += 1,
                Command::Unknown
                    if matches!(name.meaning, Meaning::Conditional(_))
                        || (matches!(name.meaning, Meaning::Original)
                            && branching(&name.text, next)) =>
                {
                    depth += 1;
                }
                _ => {}
            }
        }
    }

    fn undefined(&self, tok: Tok) -> bool {
        let Tok::Cs(id) = tok else {
            return false;
        };
        let name = self.names.get(id);
        matches!(name.meaning, Meaning::Original)
            && (name.command == Command::Unknown || &*name.text == "relax")
            && !math::known(&name.text)
    }
    fn same(&self, first: Tok, second: Tok) -> bool {
        if first == second || (self.undefined(first) && self.undefined(second)) {
            return true;
        }
        let meaning = |tok| match tok {
            Tok::Cs(id) => self.names.macro_of(id),
            _ => None,
        };
        match (meaning(first), meaning(second)) {
            (Some(first), Some(second)) => first == second,
            // `\ifx\empty#1`.
            (Some(found), None) | (None, Some(found)) => {
                found.body.is_empty()
                    && [first, second].iter().any(|tok| {
                        self.name(*tok)
                            .is_some_and(|name| matches!(&*name, "empty" | "@empty"))
                    })
            }
            (None, None) => false,
        }
    }
    fn compare_numbers(&mut self) -> Result<bool> {
        let mut left = Vec::new();
        let relation = loop {
            match self.next()? {
                Tok::Char(relation @ ('<' | '=' | '>')) => break relation,
                Tok::Stop => return Ok(false),
                tok => left.push(tok),
            }
            if left.len() > 64 {
                return Ok(false);
            }
        };
        self.skip_spaces()?;
        let mut right = Vec::new();
        loop {
            match self.peek()? {
                Tok::Char(char) if char.is_ascii_digit() || (char == '-' && right.is_empty()) => {
                    right.push(self.next()?);
                }
                Tok::Cs(_) if right.is_empty() => {
                    right.push(self.next()?);
                    if self.name(right[0]).as_deref() == Some("value") {
                        right.push(Tok::Open);
                        right.extend(self.argument()?);
                        right.push(Tok::Close);
                    }
                    break;
                }
                Tok::Space => {
                    self.next()?;
                    break;
                }
                _ => break,
            }
        }
        Ok(self.compared(&left, relation, &right))
    }
    /// Whether two numbers are so related. False when either is none PaperTok reads.
    fn compared(&self, left: &[Tok], relation: char, right: &[Tok]) -> bool {
        let (Some(left), Some(right)) = (self.integer(left), self.integer(right)) else {
            return false;
        };
        match relation {
            '<' => left < right,
            '>' => left > right,
            _ => left == right,
        }
    }
    /// A number as TeX's own digits, `\value{counter}` or a counter register.
    fn integer(&self, toks: &[Tok]) -> Option<i64> {
        let text = self.source_text(trimmed(toks));
        let text = text.trim();
        if let Some(name) = text
            .strip_prefix("\\value{")
            .and_then(|rest| rest.strip_suffix('}'))
        {
            return Some(self.numbers.value(name));
        }
        if let Some(name) = text.strip_prefix("\\c@") {
            return Some(self.numbers.value(name));
        }
        if text == "\\pdfoutput" {
            return Some(1);
        }
        text.parse().ok()
    }
    /// The test of `\ifthenelse`: `\equal`, `\boolean`, `\isundefined`, a comparison, `\NOT`.
    fn test(&mut self, toks: &[Tok]) -> Result<bool> {
        let mut toks = trimmed(toks);
        let mut denied = false;
        while let Some((tok, rest)) = toks.split_first() {
            if !matches!(self.name(*tok).as_deref(), Some("NOT" | "not")) {
                break;
            }
            denied = !denied;
            toks = trimmed(rest);
        }
        Ok(self.plain_test(toks)? != denied)
    }
    fn plain_test(&mut self, toks: &[Tok]) -> Result<bool> {
        let name = toks.first().and_then(|tok| self.name(*tok));
        let rest = toks.get(1..).unwrap_or(&[]).to_vec();
        match name.as_deref() {
            Some("equal") => {
                let (first, second) = self.apart(rest, |this| {
                    let first = this.argument()?;
                    let second = this.argument()?;
                    Ok((first, second))
                })?;
                Ok(self.text_of(first)? == self.text_of(second)?)
            }
            Some("boolean") => {
                let name = self.apart(rest, |this| this.word())?;
                Ok(self.toggles.contains(&name))
            }
            Some("isundefined") => {
                let tok = self.apart(rest, |this| this.argument())?;
                Ok(tok.first().is_some_and(|tok| self.undefined(*tok)))
            }
            _ => {
                let toks = toks.to_vec();
                self.apart(toks, |this| this.compare_numbers())
            }
        }
    }
    /// Runs `read` over `toks` alone.
    pub(super) fn apart<T>(
        &mut self,
        toks: Vec<Tok>,
        read: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        self.input.barrier();
        self.input.push(toks);
        let result = read(self);
        self.input.lift();
        result
    }

    /// The macros `preamble-macros.rs` can prove have the body the PDF uses replace the
    /// converter's own best effort at reading them.
    pub(super) fn adopt_proven_macros(&mut self) -> Result<()> {
        // It reads the project again, by itself, up to the text a project may have.
        self.input.charge(TEXT_LIMIT / 4)?;
        let Ok(Some(preamble)) =
            preamble_macros::extract(self.sources.snapshot(), Some(self.sources.root()))
        else {
            return Ok(());
        };
        for (name, proven) in preamble.macros {
            let id = self.names.id(&name);
            // A name LaTeX has, which only a class gave another body, keeps LaTeX's meaning.
            let known = self.names.get(id).command != Command::Unknown
                && matches!(self.names.get(id).meaning, Meaning::Original);
            if known || proven.body.contains('@') {
                continue;
            }
            let toks = self.lex(&proven.body);
            let found = Macro::with(proven.args, None, body(toks));
            self.names.mean(id, Meaning::Macro(Rc::new(found)));
        }
        Ok(())
    }
    /// The tokens of a text PaperTok writes or has already read, whose length was counted.
    pub(super) fn lex(&mut self, text: &str) -> Vec<Tok> {
        let mut input = Input::default();
        input.push_text(Text::new(text.into(), "".into(), "".into(), false));
        let mut out = Vec::new();
        loop {
            match input.next(&mut self.names) {
                Tok::Stop => return out,
                tok => out.push(tok),
            }
        }
    }
}

/// The parameters of `\NewDocumentCommand`, or None for a kind PaperTok does not read.
fn document_parameters(specification: &[Tok]) -> Option<Vec<Param>> {
    let mut params = Vec::new();
    let mut toks = specification.iter().peekable();
    while let Some(tok) = toks.next() {
        match tok {
            Tok::Space | Tok::Char('+' | '>') => {}
            Tok::Char('m') => params.push(Param::Mandatory),
            Tok::Char('o') => params.push(Param::Optional(vec![NO_VALUE])),
            Tok::Char('s') => params.push(Param::Star),
            Tok::Char('O') if toks.peek() == Some(&&Tok::Open) => {
                toks.next();
                let mut default = Vec::new();
                let mut depth = 0usize;
                for tok in toks.by_ref() {
                    match tok {
                        Tok::Open => depth += 1,
                        Tok::Close if depth == 0 => break,
                        Tok::Close => depth -= 1,
                        _ => {}
                    }
                    default.push(*tok);
                }
                params.push(Param::Optional(default));
            }
            _ => return None,
        }
    }
    (params.len() <= 9).then_some(params)
}
