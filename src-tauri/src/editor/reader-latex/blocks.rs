//! The loop that reads the document and what each command adds to it.
use super::*;
use environments::Env;
use model::{blank, clean, plain, Block, Inline, Note, Wrap};
use numbering::{Anchor, Pending};
use sources::Role;

/// `parseNativeFullText` takes an address of any length; no real one is longer.
const MAX_ADDRESS: usize = 4096;
const MAX_AFFILIATIONS: usize = 256;
/// The longest target a block has as its id.
const MAX_TARGET: usize = 256;

/// The language a babel or polyglossia name stands for.
pub(super) fn language(name: &str) -> Option<&'static str> {
    Some(match name.trim() {
        "english" | "american" | "USenglish" | "usenglish" | "british" | "UKenglish"
        | "ukenglish" | "canadian" | "australian" => "en",
        "spanish" | "es" => "es",
        "french" | "frenchb" | "francais" | "acadian" | "canadien" => "fr",
        "german" | "ngerman" | "austrian" | "naustrian" | "nswissgerman" => "de",
        "italian" => "it",
        "portuguese" | "portuges" => "pt",
        "brazilian" | "brazil" => "pt-BR",
        "catalan" => "ca",
        "galician" => "gl",
        "basque" => "eu",
        "dutch" => "nl",
        "russian" => "ru",
        "ukrainian" => "uk",
        "polish" => "pl",
        "czech" => "cs",
        "slovak" => "sk",
        "slovene" | "slovenian" => "sl",
        "croatian" => "hr",
        "serbian" | "serbianc" => "sr",
        "hungarian" | "magyar" => "hu",
        "romanian" => "ro",
        "bulgarian" => "bg",
        "greek" => "el",
        "turkish" => "tr",
        "swedish" => "sv",
        "danish" => "da",
        "norsk" | "nynorsk" | "norwegian" => "no",
        "finnish" => "fi",
        "estonian" => "et",
        "latvian" => "lv",
        "lithuanian" => "lt",
        "indonesian" | "bahasa" | "indon" => "id",
        "vietnamese" => "vi",
        "arabic" => "ar",
        "hebrew" => "he",
        "japanese" => "ja",
        "korean" => "ko",
        "chinese" | "chinese-simplified" => "zh",
        "latin" => "la",
        _ => return None,
    })
}

/// An address the Reader opens, or None. The page accepts HTTPS only, so HTTP is raised.
pub(super) fn safe_url(text: &str) -> Option<String> {
    let text = text.trim();
    if text.len() > MAX_ADDRESS {
        return None;
    }
    let mut parsed = url::Url::parse(text).ok()?;
    if parsed.scheme() == "http" {
        parsed.set_scheme("https").ok()?;
    }
    let safe = parsed.scheme() == "https"
        && parsed.host_str().is_some_and(|host| !host.is_empty())
        && parsed.username().is_empty()
        && parsed.password().is_none();
    safe.then(|| parsed.to_string())
}

/// An address as the source writes it, without TeX's escapes.
pub(super) fn unescaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text
        .replace("\\textasciitilde", "~")
        .replace("\\textunderscore", "_")
        .replace("\\allowbreak", "")
        .replace("\\penalty0", "")
        .replace("\\doibase", "https://doi.org/")
        .replace("\\string", "")
        .replace("\\-", "")
        .replace("{}", "");
    rest.retain(|char| !char.is_whitespace());
    let mut chars = rest.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '\\' => {
                if let Some(next) = chars.next() {
                    if !next.is_ascii_alphabetic() {
                        out.push(next);
                    }
                }
            }
            '{' | '}' => {}
            char => out.push(char),
        }
    }
    out
}

pub(super) fn without_breaks(content: Vec<Inline>) -> Vec<Inline> {
    content
        .into_iter()
        .map(|item| match item {
            Inline::Break => Inline::Text(" ".into()),
            Inline::Wrapped(wrap, children) => Inline::Wrapped(wrap, without_breaks(children)),
            item => item,
        })
        .collect()
}

impl Converter<'_> {
    /// Reads until the source, or the argument being converted, ends.
    pub(super) fn run(&mut self) -> Result<()> {
        while !self.done {
            let tok = self.next()?;
            let argument = std::mem::take(&mut self.out.argument);
            match tok {
                Tok::Stop => break,
                Tok::Char(char) => self.character(char)?,
                Tok::Space => {
                    self.space();
                    self.out.argument = argument;
                }
                Tok::Par => self.end_paragraph()?,
                Tok::Open if argument => self.begin_argument(),
                Tok::Open => self.begin_scope(builder::Closer::Brace, Env::Group),
                Tok::Close => self.close(&builder::Closer::Brace)?,
                Tok::Dollar => self.dollar()?,
                Tok::Align => self.space(),
                Tok::Sup => self.put('^'),
                Tok::Sub => self.put('_'),
                Tok::Tilde => self.put('\u{a0}'),
                Tok::Hash => self.put('#'),
                Tok::Param(_) => {}
                Tok::Cs(id) => {
                    if !self.expand(id)? {
                        self.command(tok)?;
                    }
                }
                Tok::Prim(_) => self.command(tok)?,
            }
        }
        Ok(())
    }

    /// One character, with the ligatures TeX's text fonts make of dashes and quotes.
    fn character(&mut self, char: char) -> Result<()> {
        if !self.in_body || (macros::MARKER_FIRST..=macros::MARKER_LAST).contains(&char) {
            return Ok(());
        }
        if !self.out.in_code() {
            let last = if matches!(char, '-' | '`' | '\'' | '<' | '>') {
                self.out.last_char()
            } else {
                None
            };
            let joined = match (last, char) {
                (Some('-'), '-') => Some('–'),
                (Some('–'), '-') => Some('—'),
                (Some('‘'), '`') => Some('“'),
                (Some('’'), '\'') => Some('”'),
                (Some('?'), '`') => Some('¿'),
                (Some('!'), '`') => Some('¡'),
                (Some('<'), '<') => Some('«'),
                (Some('>'), '>') => Some('»'),
                _ => None,
            };
            if let Some(joined) = joined {
                self.out.replace_last(joined);
                return Ok(());
            }
            match char {
                '`' => self.put('‘'),
                '\'' => self.put('’'),
                '"' if self.lang == Some("de") => self.german_shorthand()?,
                char => self.put(char),
            }
            return Ok(());
        }
        self.put(char);
        Ok(())
    }
    /// babel's `"a` and its kin in German.
    fn german_shorthand(&mut self) -> Result<()> {
        let Tok::Char(next) = self.peek()? else {
            self.put('"');
            return Ok(());
        };
        let set = match next {
            'a' => "ä",
            'o' => "ö",
            'u' => "ü",
            'A' => "Ä",
            'O' => "Ö",
            'U' => "Ü",
            's' | 'z' => "ß",
            '`' => "„",
            '\'' => "“",
            '=' | '~' => "-",
            '-' | '|' | '"' => "",
            _ => {
                self.put('"');
                return Ok(());
            }
        };
        self.next()?;
        self.put_str(set);
        Ok(())
    }
    pub(super) fn code(&mut self, text: &str) {
        self.output += text.len();
        self.inline(Inline::Wrapped(Wrap::Code, vec![Inline::Text(text.into())]));
    }

    fn command(&mut self, tok: Tok) -> Result<()> {
        let Some(command) = self.command_of(tok) else {
            return Ok(());
        };
        if let Command::Skip(signature) = command {
            return self.skip_arguments(signature);
        }
        self.out.argument = command == Command::Unknown;
        if self.definition_with_anchor(tok, command)?
            || self.definition(command)?
            || self.conditional(command)?
            || self.project_command(tok, command)?
        {
            return Ok(());
        }
        if self.in_body {
            self.text_command(tok, command)?;
        }
        Ok(())
    }
    /// `\refstepcounter`, unlike `\stepcounter`, is what a `\label` then names.
    fn definition_with_anchor(&mut self, tok: Tok, command: Command) -> Result<bool> {
        if command != Command::StepCounter || self.name(tok).as_deref() != Some("refstepcounter") {
            return Ok(false);
        }
        let name = self.word()?;
        self.number(&name, &name.clone(), None)?;
        Ok(true)
    }

    /// Commands that mean the same before and after `\begin{document}`.
    fn project_command(&mut self, tok: Tok, command: Command) -> Result<bool> {
        match command {
            Command::Setup(signature) => {
                if let Some(name) = self.name(tok) {
                    self.setup(&name, signature)?;
                }
            }
            Command::DocumentClass => self.document_class()?,
            Command::UsePackage => self.use_packages()?,
            Command::PassOptions => {
                let options = self.word()?;
                if self.word()? == "natbib" {
                    self.bibliography.set_options(&options);
                }
            }
            Command::MainLanguage => {
                self.optional()?;
                let name = self.word()?;
                self.lang = language(&name).or(self.lang);
            }
            Command::GraphicsPath => {
                let toks = self.argument()?;
                let text = self.source_text(&toks);
                self.pictures.setup(&format!("\\graphicspath{{{text}}}"));
                let folders = text
                    .split(['{', '}'])
                    .map(str::trim)
                    .filter(|folder| !folder.is_empty())
                    .take(32)
                    .map(str::to_owned)
                    .collect();
                self.pictures.look_in(folders);
            }
            Command::Input => {
                let name = self.input_name()?;
                self.include(&name, Role::Input)?;
            }
            Command::Include => {
                let name = self.word()?;
                let wanted = self
                    .sources
                    .only
                    .as_ref()
                    .is_none_or(|only| only.contains(&name));
                if wanted {
                    self.end_paragraph()?;
                    self.include(&name, Role::Input)?;
                }
            }
            Command::IncludeOnly => {
                let names = self.word()?;
                self.sources.only = Some(
                    names
                        .split(',')
                        .map(|name| name.trim().to_owned())
                        .collect(),
                );
            }
            Command::Import { relative } => self.import(relative)?,
            Command::Subfile => {
                self.optional()?;
                let name = self.word()?;
                self.include(&name, Role::Body)?;
            }
            Command::EndInput => self.input.end_file(),
            Command::Begin => self.begin_environment()?,
            Command::End => {
                let name = self.word()?;
                self.finish_environment(&name)?;
            }
            Command::CloseEnvironment => {
                let name = self.word()?;
                self.close_environment(&name)?;
            }
            Command::Title => {
                self.optional()?;
                let toks = self.argument()?;
                let title = without_breaks(self.inline_of(toks)?);
                if !blank(&title) {
                    self.article.title = title;
                }
            }
            Command::Author => {
                self.optional()?;
                let toks = self.argument()?;
                let marked = toks.iter().any(|tok| {
                    matches!(
                        self.command_of(*tok),
                        Some(Command::Affiliation | Command::AuthorBlock)
                    )
                });
                if marked {
                    self.blocks_of(toks, true)?;
                }
            }
            Command::Affiliation | Command::AffiliationWithKey | Command::AuthorBlock => {
                self.star()?;
                self.optional()?;
                if command == Command::AffiliationWithKey {
                    self.argument()?;
                }
                let toks = self.argument()?;
                self.affiliation(toks)?;
            }
            Command::Abstract => self.abstract_command()?,
            Command::BibliographyStyle => {
                let name = self.word()?;
                self.bibliography.set_style(&name);
            }
            Command::SetCiteStyle => {
                self.optional()?;
                let options = self.word()?;
                if self.name(tok).as_deref() == Some("bibpunct") {
                    // Open, close, separator and the style: `n`, `s` or `a`.
                    self.skip_arguments("mm")?;
                    let style = match self.word()?.as_str() {
                        "n" => "numbers",
                        "s" => "super",
                        _ => "authoryear",
                    };
                    self.bibliography.set_options(style);
                    self.bibliography
                        .set_options(if options == "[" { "square" } else { "round" });
                    self.skip_arguments("mm")?;
                } else {
                    self.bibliography.set_options(&options);
                }
            }
            Command::BibliographyFile => {
                self.optional()?;
                let name = self.word()?;
                self.bibliography.files.push(name);
            }
            Command::CiteAlias => {
                let key = self.word()?;
                let toks = self.argument()?;
                let alias = self.text_of(toks)?;
                self.bibliography.aliases.insert(key, alias);
            }
            Command::NoCite => {
                let keys = self.word()?;
                self.cite_keys(&keys);
            }
            Command::BeginGroup => self.begin_scope(builder::Closer::EndGroup, Env::Group),
            Command::EndGroup => self.close(&builder::Closer::EndGroup)?,
            Command::SetMinted => self.skip_arguments("om")?,
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn document_class(&mut self) -> Result<()> {
        let options = self.optional()?.map(|toks| self.source_text(&toks));
        let options = options.unwrap_or_default();
        let name = self.word()?;
        for option in options.split(',') {
            self.lang = language(option).or(self.lang);
        }
        let class = match name.as_str() {
            "article" | "scrartcl" | "extarticle" | "llncs" | "svjour3" | "sn-jnl" | "paper" => {
                Some(Class::Article)
            }
            "book" | "report" | "scrbook" | "scrreprt" | "memoir" | "extreport" => {
                Some(Class::Book)
            }
            "amsart" | "amsproc" => Some(Class::Ams),
            "amsbook" => Some(Class::Book),
            "IEEEtran" => Some(Class::Ieee),
            "elsarticle" | "cas-dc" | "cas-sc" => Some(Class::Elsevier),
            _ if name.starts_with("revtex") => Some(Class::RevTex),
            _ if name.starts_with("aastex") || name.starts_with("emulateapj") => Some(Class::Aas),
            _ => None,
        };
        self.bibliography.class_defaults(&name, &options);
        match class {
            Some(class) => self.set_class(class),
            None => self.read_package(&name, ".cls")?,
        }
        Ok(())
    }
    fn use_packages(&mut self) -> Result<()> {
        let options = self.optional()?.map(|toks| self.source_text(&toks));
        let options = options.unwrap_or_default();
        let names = self.word()?;
        self.skip_arguments("o")?;
        for name in names.split(',').map(str::trim).filter(|n| !n.is_empty()) {
            self.pictures.package(name, &options);
            match name {
                "babel" => {
                    let main = options.split(',').find_map(|option| {
                        let (key, value) = option.split_once('=')?;
                        (key.trim() == "main").then_some(value)
                    });
                    let last = options.split(',').rev().find_map(language);
                    self.lang = main.and_then(language).or(last).or(self.lang);
                    if options.contains("es-tabla") {
                        let name = self.lex("\\def\\tablename{Tabla}");
                        self.input.push(name);
                    }
                }
                "natbib" | "cite" | "biblatex" | "apacite" | "chicago" | "harvard" => {
                    self.bibliography.package(name, &options);
                }
                "cleveref" => {
                    let has = |wanted| options.split(',').any(|option| option.trim() == wanted);
                    self.numbers.clever_capital |= has("capitalise") || has("capitalize");
                    self.numbers.clever_full |= has("noabbrev");
                }
                _ if name.starts_with("icml") => self.set_class(Class::Dotted),
                _ => {}
            }
            if name.starts_with("neurips")
                || name.starts_with("nips")
                || name.starts_with("iclr")
                || name.starts_with("icml")
            {
                let numeric = options.contains("nonatbib");
                self.bibliography
                    .package("natbib", if numeric { "numbers" } else { "" });
            }
            self.bibliography.conference(name);
            self.read_package(name, ".sty")?;
        }
        Ok(())
    }

    /// Affiliations the source marks as such. An address over lines becomes one statement.
    fn affiliation(&mut self, toks: Vec<Tok>) -> Result<()> {
        let parts: Vec<&[Tok]> = toks
            .split(|tok| {
                self.name(*tok)
                    .is_some_and(|name| matches!(&*name, "and" | "And" | "AND"))
            })
            .collect();
        for part in parts {
            let source = self.source_text(part);
            let text = if source.contains("organization") && source.contains('=') {
                // elsarticle: organization={…}, city={…}
                source
                    .split('=')
                    .skip(1)
                    .map(|value| {
                        let end = value.rfind('}').map_or(value.len(), |end| end + 1);
                        value[..end].trim().trim_matches(['{', '}']).to_owned()
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                let mut toks = Vec::with_capacity(part.len());
                for tok in part {
                    let field = self.name(*tok).is_some_and(|name| {
                        matches!(
                            &*name,
                            "institution"
                                | "department"
                                | "streetaddress"
                                | "city"
                                | "state"
                                | "country"
                                | "postcode"
                                | "orgdiv"
                                | "orgname"
                                | "orgaddress"
                        )
                    });
                    let address = self.command_of(*tok) == Some(Command::Affiliation);
                    if field || address {
                        let line = self.cs("\\");
                        toks.push(line);
                    } else {
                        toks.push(*tok);
                    }
                }
                plain(&self.inline_of(toks)?)
            };
            let lines: Vec<String> = text
                .lines()
                .map(|line| clean(line).trim_matches([',', ' ']).to_owned())
                .filter(|line| !line.is_empty() && !line.contains('@'))
                .collect();
            let statement = lines.join(", ");
            let known = &mut self.article.affiliations;
            if statement.chars().any(char::is_alphabetic)
                && statement.len() <= 2000
                && known.len() < MAX_AFFILIATIONS
                && !known.contains(&statement)
            {
                known.push(statement);
            }
        }
        Ok(())
    }

    /// `\abstract{…}`. Astronomy & Astrophysics gives five: context, aims, methods, results
    /// and conclusions.
    fn abstract_command(&mut self) -> Result<()> {
        let mut parts = Vec::new();
        self.skip_arguments("o")?;
        while parts.len() < 5 {
            self.skip_spaces()?;
            if self.peek()? != Tok::Open {
                break;
            }
            parts.push(self.argument()?);
        }
        let structured = parts.len() == 5;
        for (index, part) in parts.into_iter().enumerate() {
            let mut blocks = self.blocks_of(part, false)?;
            if structured {
                let name = ["Context.", "Aims.", "Methods.", "Results.", "Conclusions."][index];
                if let Some(Block::Paragraph(content)) = blocks.first_mut() {
                    content.insert(0, Inline::Text(" ".into()));
                    content.insert(
                        0,
                        Inline::Wrapped(Wrap::Strong, vec![Inline::Text(name.into())]),
                    );
                }
            }
            self.article.abstract_.append(&mut blocks);
        }
        Ok(())
    }

    fn text_command(&mut self, tok: Tok, command: Command) -> Result<()> {
        match command {
            Command::Unknown => {
                // An option before braces goes with the command; brackets before text stay.
                if self.peek()? == Tok::Char('[') {
                    if let Some(option) = self.optional()? {
                        if self.peek()? != Tok::Open {
                            let mut back = vec![Tok::Char('[')];
                            back.extend(option);
                            back.push(Tok::Char(']'));
                            self.input.push(back);
                        }
                    }
                }
            }
            Command::Print(text) => {
                if text == " " {
                    self.space();
                } else if let (Some((depth, true)), Some(";")) =
                    (self.algorithm(), self.name(tok).as_deref())
                {
                    // algorithm2e ends each line with `\;`.
                    self.algorithm_line(depth);
                } else {
                    self.put_str(text);
                }
            }
            Command::Style(style) => self.wrapped_argument(vec![wrap(style)], None)?,
            Command::Switch(style) => self.open(wrap(style)),
            Command::Accent(mark) => self.accent(mark)?,
            Command::Heading(level) => self.heading(tok, level)?,
            Command::Appendix => self.begin_appendix(),
            Command::Par => self.end_paragraph()?,
            Command::LineBreak => {
                self.star()?;
                self.row_space()?;
                self.line_break();
            }
            Command::Item => self.item()?,
            Command::Caption | Command::CaptionOf | Command::ContinuedFloat | Command::Subfloat => {
                self.float_command(tok, command)?;
            }
            Command::Graphics => self.graphics(tok)?,
            Command::DrawingInline => self.inline_drawing(tok)?,
            Command::TableNote => {
                let mark = self.argument()?;
                let text = self.argument()?;
                self.table_note(mark, text)?;
            }
            Command::MakeTitle => {
                self.end_paragraph()?;
                self.out.targets.clear();
                self.after_title = true;
            }
            Command::Acknowledgments => {
                self.optional()?;
                let name = self.name(tok).unwrap_or_else(|| "".into());
                self.acknowledgments(&name)?;
            }
            Command::Statement(label) => {
                let toks = self.argument()?;
                let content = self.inline_of(toks)?;
                self.end_paragraph()?;
                self.inline(Inline::Wrapped(
                    Wrap::Strong,
                    vec![Inline::Text(label.into())],
                ));
                self.space();
                self.inlines(content);
                self.end_paragraph()?;
            }
            Command::Bracketed => {
                if let Some(toks) = self.optional()? {
                    self.input.push(toks);
                }
            }
            Command::Label => {
                let key = self.word()?;
                self.label(key);
            }
            Command::Ref(kind) => {
                self.star()?;
                let text = self.word()?;
                let keys = if matches!(kind, RefKind::Clever { .. }) {
                    text.split(',').map(|key| key.trim().to_owned()).collect()
                } else {
                    vec![text]
                };
                self.inline(Inline::Pending(Box::new(Pending::Reference { kind, keys })));
            }
            Command::HyperRef => {
                let key = self.optional()?.map(|toks| self.source_text(&toks));
                let toks = self.argument()?;
                let children = self.inline_of(toks)?;
                match key {
                    Some(key) => self.inline(Inline::Pending(Box::new(Pending::Label {
                        key: key.trim().to_owned(),
                        children,
                    }))),
                    None => self.inlines(children),
                }
            }
            Command::Cite(kind) => self.cite(tok, kind)?,
            Command::HyperTarget => {
                let name = self.word()?;
                let toks = self.argument()?;
                let anchor = Anchor {
                    id: None,
                    section: self.numbers.section.clone(),
                    number: "".into(),
                    kind: "".into(),
                    title: "".into(),
                };
                self.numbers.targets.insert(name.clone(), anchor);
                if toks.is_empty() {
                    // A block takes it as its id, which every label and link to it repeats.
                    let short = name.len() <= MAX_TARGET;
                    if short && !self.out.started && self.out.targets.len() < 16 {
                        self.out.targets.push(name);
                    }
                } else {
                    self.input.push(toks);
                }
            }
            Command::HyperLink => {
                let target = self.word()?;
                let toks = self.argument()?;
                let children = self.inline_of(toks)?;
                self.inline(Inline::Pending(Box::new(Pending::Link {
                    target,
                    children,
                })));
            }
            Command::Href | Command::BibHref => {
                self.optional()?;
                let address = self.address()?;
                let wraps = safe_url(&address).map(Wrap::Link).into_iter().collect();
                self.wrapped_argument(wraps, None)?;
            }
            Command::Url => {
                let address = self.address()?;
                let shown = vec![Inline::Text(address.clone())];
                self.output += address.len();
                match safe_url(&address) {
                    Some(href) if self.name(tok).as_deref() == Some("url") => {
                        self.inline(Inline::Wrapped(Wrap::Link(href), shown));
                    }
                    _ => self.inlines(shown),
                }
            }
            Command::Footnote | Command::FootnoteMark | Command::FootnoteText => {
                self.footnote(command)?;
            }
            Command::Bibliography => {
                let names = self.word()?;
                self.bibliography
                    .files
                    .extend(names.split(',').map(|name| name.trim().to_owned()));
                self.place_bibliography()?;
            }
            Command::PrintBibliography => {
                self.optional()?;
                self.place_bibliography()?;
            }
            Command::BibItem => self.bibliography_item()?,
            Command::NewBlock => {
                self.space();
                self.put(bibliography::BLOCK);
            }
            Command::BibInfo => {
                let field = self.word()?;
                self.put(bibliography::FIELD);
                self.put(bibliography::field_code(&field));
                self.wrapped_argument(Vec::new(), Some(bibliography::FIELD_END))?;
            }
            Command::MathOpen { display: true } => self.display_formula("\\[")?,
            Command::MathOpen { display: false } => self.inline_formula(math::Until::Paren)?,
            Command::EnsureMath => {
                let toks = self.argument()?;
                self.formula_of(toks)?;
            }
            Command::Verb => self.verb(tok)?,
            Command::Passage => {
                let token = self.word()?;
                let wraps = self.passage(&token).into_iter().collect();
                self.wrapped_argument(wraps, None)?;
            }
            Command::ForeignLanguage => {
                self.optional()?;
                let name = self.word()?;
                let wraps = language(&name)
                    .filter(|lang| Some(*lang) != self.lang)
                    .map(|lang| Wrap::Language(lang.into()))
                    .into_iter()
                    .collect();
                self.wrapped_argument(wraps, None)?;
            }
            Command::UseBox => self.use_box()?,
            Command::Rows => self.aligned_rows()?,
            Command::Qed | Command::QedHere => self.end_mark(),
            Command::XSpace => {
                let follows = match self.peek()? {
                    Tok::Char(char) => !",.'/?;:!-)".contains(char),
                    Tok::Dollar => true,
                    tok @ (Tok::Cs(_) | Tok::Prim(_)) => !matches!(
                        self.command_of(tok),
                        Some(Command::Print(_) | Command::Footnote | Command::FootnoteMark)
                    ),
                    _ => false,
                };
                if follows {
                    self.space();
                }
            }
            Command::Quantity
            | Command::Number
            | Command::Unit
            | Command::QuantityRange
            | Command::Chemistry => {
                let tex = self.quantity(tok, command)?;
                self.add_formula(tex)?;
            }
            Command::Uppercase | Command::Stacked => self.skip_arguments("oo")?,
            Command::Quoted => {
                self.star()?;
                let mut toks = self.argument()?;
                self.put('“');
                toks.push(Tok::Char('”'));
                self.input.push(toks);
            }
            Command::Diagonal => {
                self.optional()?;
                let mut toks = self.argument()?;
                toks.extend([Tok::Space, Tok::Char('/'), Tok::Space]);
                toks.extend(self.argument()?);
                self.input.push(toks);
            }
            Command::Symbol => {
                let shown = match self.word()?.as_str() {
                    "51" | "52" => "✓",
                    "53" | "54" | "55" | "56" => "✗",
                    "72" => "★",
                    "73" => "☆",
                    "43" => "☞",
                    _ => "",
                };
                self.put_str(shown);
            }
            Command::CounterValue(style) => {
                let name = self.word()?;
                let shown = self.counter_styled(&name, style);
                self.put_str(&shown);
            }
            Command::CounterText => {
                if let Some(name) = self.name(tok) {
                    let shown = self.counter_text(name.trim_start_matches("the"))?;
                    self.put_str(&shown);
                }
            }
            Command::ListingFile => self.listing_file(tok)?,
            Command::Algorithm(step) => self.algorithm_step(step)?,
            _ => {}
        }
        Ok(())
    }

    /// The `[2pt]` of a line or row break. Brackets that hold no dimension are text.
    pub(super) fn row_space(&mut self) -> Result<()> {
        if self.peek()? != Tok::Char('[') {
            return Ok(());
        }
        if let Some(toks) = self.optional()? {
            let text = self.source_text(&toks);
            let dimension = text
                .trim()
                .trim_start_matches('-')
                .starts_with(|c: char| c.is_ascii_digit() || c == '.' || c == '\\');
            if !dimension {
                let mut back = vec![Tok::Char('[')];
                back.extend(toks);
                back.push(Tok::Char(']'));
                self.input.push(back);
            }
        }
        Ok(())
    }

    fn accent(&mut self, mark: char) -> Result<()> {
        let toks = self.argument()?;
        let text = self.text_of(toks)?;
        let mut chars = text.chars();
        match chars.next() {
            Some(base) => {
                self.put_str(&accents::compose(base, mark));
                self.put_str(chars.as_str());
            }
            None => self.put_str(accents::alone(mark)),
        }
        Ok(())
    }

    /// An address argument. Read from the file itself, where `%` and `#` are characters.
    fn address(&mut self) -> Result<String> {
        if let Some(text) = self.input.raw_group() {
            return Ok(unescaped(&text));
        }
        let toks = self.argument()?;
        Ok(unescaped(&self.source_text(&toks)))
    }

    /// The id for the next block: the target the source puts before it, or a new one.
    pub(super) fn block_id(&mut self, prefix: &str) -> String {
        let targets = std::mem::take(&mut self.out.targets);
        let given = targets
            .first()
            .filter(|target| self.numbers.ids.insert((*target).clone()))
            .cloned();
        let id = given.unwrap_or_else(|| self.numbers.fresh(prefix));
        for target in targets {
            if let Some(anchor) = self.numbers.targets.get_mut(&target) {
                anchor.id = Some(id.clone());
            }
        }
        id
    }

    fn heading(&mut self, tok: Tok, level: u8) -> Result<()> {
        let star = self.star()?;
        self.optional()?;
        let toks = self.argument()?;
        let name = self.name(tok).unwrap_or_else(|| "section".into());
        if self.out.inline_only {
            let title = self.inline_of(toks)?;
            self.inline(Inline::Wrapped(Wrap::Strong, title));
            self.space();
            return Ok(());
        }
        self.end_paragraph()?;
        let depth = match &*name {
            "part" => -1,
            _ => i64::from(level) - 1,
        };
        let id = self.block_id("sec");
        let mut label = None;
        if !star && depth <= self.numbers.value("secnumdepth") {
            let kind = if self.numbers.appendix && matches!(&*name, "section" | "chapter") {
                "appendix"
            } else {
                &*name
            };
            self.number(&name, kind, Some(id.clone()))?;
            label = Some(self.heading_label(&name)?);
        } else {
            let number = self
                .numbers
                .current
                .take()
                .map_or_else(|| "".into(), |anchor| anchor.number);
            self.anchor(&number, &name, Some(id.clone()), "");
        }
        self.numbers.section = Some(id.clone());
        // A label inside the title names this heading.
        let children = without_breaks(self.inline_of(toks)?);
        if let Some(anchor) = &mut self.numbers.current {
            anchor.title = clean(&plain(&children)).as_str().into();
        }
        if !blank(&children) {
            self.block(Block::Heading {
                level,
                id,
                label,
                children,
            })?;
        }
        Ok(())
    }
    pub(super) fn acknowledgments(&mut self, name: &str) -> Result<()> {
        let title = if name.starts_with("acknowledgement") {
            "Acknowledgements"
        } else {
            "Acknowledgments"
        };
        self.end_paragraph()?;
        let id = self.block_id("sec");
        self.anchor("", "section", Some(id.clone()), title);
        self.numbers.section = Some(id.clone());
        self.block(Block::Heading {
            level: 2,
            id,
            label: None,
            children: vec![Inline::Text(title.into())],
        })
    }

    fn footnote(&mut self, command: Command) -> Result<()> {
        let given = match self.optional()? {
            Some(toks) => Some(self.text_of(toks)?),
            None => None,
        };
        if command == Command::FootnoteText {
            let toks = self.argument()?;
            let content = self.inline_of(toks)?;
            // The text of the last mark that has none yet.
            if let Some(note) = self
                .article
                .notes
                .iter_mut()
                .rev()
                .take(16)
                .find(|note| note.content.is_empty())
            {
                note.content = content;
                return Ok(());
            }
            let label = match given {
                Some(label) => label,
                None => self.counter_text("footnote")?,
            };
            let id = self.numbers.fresh("fn");
            self.article.notes.push(Note { id, label, content });
            return Ok(());
        }
        let id = self.numbers.fresh("fn");
        let label = match given {
            Some(label) => label.trim().to_owned(),
            None => self.number("footnote", "footnote", Some(id.clone()))?,
        };
        self.count(1, 0)?;
        let place = self.article.notes.len();
        self.article.notes.push(Note {
            id: id.clone(),
            label: label.clone(),
            content: Vec::new(),
        });
        self.inline(Inline::Wrapped(
            Wrap::Ref {
                target: id,
                cites: false,
            },
            vec![Inline::Wrapped(Wrap::Sup, vec![Inline::Text(label)])],
        ));
        if command == Command::Footnote {
            let toks = self.argument()?;
            let content = self.inline_of(toks)?;
            self.article.notes[place].content = content;
        }
        Ok(())
    }

    fn verb(&mut self, tok: Tok) -> Result<()> {
        self.star()?;
        match self.name(tok).as_deref() {
            Some("lstinline") => {
                self.optional()?;
            }
            Some("mintinline") => {
                self.optional()?;
                self.argument()?;
            }
            _ => {}
        }
        if let Some(text) = self.input.raw_delimited() {
            self.code(&text);
            return Ok(());
        }
        // Inside an argument the characters are tokens already.
        let delimiter = self.next()?;
        let toks = match delimiter {
            Tok::Stop => return Ok(()),
            Tok::Open => self.group()?,
            delimiter => {
                let mut out = Vec::new();
                loop {
                    match self.next()? {
                        Tok::Stop | Tok::Par => break,
                        tok if tok == delimiter => break,
                        tok => out.push(tok),
                    }
                }
                out
            }
        };
        let text = self.source_text(&toks);
        self.code(&text);
        Ok(())
    }

    /// The highlight `\PaperTokPassage` marks, with the colour its support file names.
    fn passage(&mut self, token: &str) -> Option<Wrap> {
        let valid = token.len() == 64
            && token
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let id = self.names.id(&format!("PaperTokColor:{token}"));
        let body = self.names.macro_of(id)?.body.clone();
        let named = self.source_text(&body);
        let named = named.trim().trim_start_matches("PaperTok");
        let color = ["yellow", "teal", "sky", "violet", "rose"]
            .into_iter()
            .find(|color| *color == named)?;
        valid.then(|| Wrap::Highlight {
            token: token.to_owned(),
            color,
        })
    }

    fn item(&mut self) -> Result<()> {
        self.environment_item()
    }

    /// What the title page left in the body, and shapes only a finished document shows.
    pub(super) fn finish_front_matter(&mut self) {
        let article = &mut self.article;
        article.notes.retain(|note| !note.content.is_empty());
        // An abstract set as an unnumbered first section.
        if article.abstract_.is_empty() {
            let first = article
                .body
                .iter()
                .position(|block| matches!(block, Block::Heading { .. }));
            if let Some(first) = first {
                let named = matches!(&article.body[first], Block::Heading { label: None, children, .. }
                    if plain(children).trim().eq_ignore_ascii_case("abstract"));
                let end = article.body[first + 1..]
                    .iter()
                    .position(|block| matches!(block, Block::Heading { .. }));
                if let (true, Some(length @ 1..)) = (named, end) {
                    article.abstract_ =
                        article.body.drain(first..=first + length).skip(1).collect();
                }
            }
        }
        if self.generated {
            self.read_generated_tail();
            drop_targets(&mut self.article.abstract_);
            drop_targets(&mut self.article.body);
        }
    }
    /// `reader-source.ts` prints notes and references as paragraphs under a heading of their
    /// own. Each starts with its target and label, so they become notes and references again.
    fn read_generated_tail(&mut self) {
        for (title, notes) in [("References", false), ("Notes", true)] {
            let Some(start) = self.article.body.iter().rposition(|block| {
                matches!(block, Block::Heading { label: None, children, .. } if plain(children) == title)
            }) else {
                continue;
            };
            let mut taken = Vec::new();
            for block in &self.article.body[start + 1..] {
                let Block::Paragraph(content) = block else {
                    break;
                };
                let Some((id, label, rest)) = generated_entry(content, notes) else {
                    break;
                };
                taken.push((id, label, rest));
            }
            if taken.is_empty() || start + 1 + taken.len() != self.article.body.len() {
                continue;
            }
            self.article.body.truncate(start);
            for (target, label, content) in taken {
                self.numbers.ids.insert(target.clone());
                if notes {
                    if let Some(anchor) = self.numbers.targets.get_mut(&target) {
                        anchor.id = Some(target.clone());
                    }
                    self.article.notes.push(Note {
                        id: target,
                        label,
                        content,
                    });
                } else {
                    // The link resolves as a citation because no block has this target.
                    self.numbers.targets.remove(&target);
                    let reference = bibliography::reference(target, label, &content);
                    self.article.references.push(reference);
                }
            }
        }
    }
}

fn wrap(style: Style) -> Wrap {
    match style {
        Style::Em => Wrap::Em,
        Style::Strong => Wrap::Strong,
        Style::Sup => Wrap::Sup,
        Style::Sub => Wrap::Sub,
        Style::Code => Wrap::Code,
    }
}

/// The target, label and text of a paragraph `reader-source.ts` wrote for a note
/// (`\textsuperscript{1} …`) or a reference (`\textbf{[1]} …`).
fn generated_entry(content: &[Inline], note: bool) -> Option<(String, String, Vec<Inline>)> {
    let target = target_of(content)?;
    let Inline::Wrapped(wrap, label) = content.get(1)? else {
        return None;
    };
    let label = plain(label);
    let label = match (note, wrap) {
        (true, Wrap::Sup) => label.trim().to_owned(),
        (false, Wrap::Strong) => label
            .trim()
            .strip_prefix('[')?
            .strip_suffix(']')?
            .to_owned(),
        _ => return None,
    };
    let mut rest = content[2..].to_vec();
    if let Some(Inline::Text(text)) = rest.first_mut() {
        *text = text.trim_start().to_owned();
    }
    Some((target, label, rest))
}

/// Wraps the target of a generated paragraph, which has no id of its own to hold it.
const TARGET: char = '\u{e00c}';

pub(super) fn target_mark(target: &str) -> Inline {
    Inline::Text(format!("{TARGET}{target}{TARGET}"))
}
pub(super) fn target_of(content: &[Inline]) -> Option<String> {
    let Some(Inline::Text(mark)) = content.first() else {
        return None;
    };
    let target = mark.strip_prefix(TARGET)?.strip_suffix(TARGET)?;
    Some(target.to_owned())
}
pub(super) fn without_target(mut content: Vec<Inline>) -> Vec<Inline> {
    if target_of(&content).is_some() {
        content.remove(0);
    }
    content
}
fn drop_targets(blocks: &mut [Block]) {
    for block in blocks {
        match block {
            Block::Paragraph(content) => *content = without_target(std::mem::take(content)),
            Block::List { items, .. } => items.iter_mut().for_each(|item| drop_targets(item)),
            _ => {}
        }
    }
}
