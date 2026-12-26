//! Formulas: the paper's macros expand, what only TeX's page needs goes, and what remains is
//! TeX that KaTeX and Temml set.
use super::*;
use model::{Block, Inline};
use numbering::Pending;
use std::sync::OnceLock;

/// Marks a reference inside a formula, around its place in `Numbers::in_formulas`.
pub(super) const REFERENCE: char = '\u{e001}';
/// Braces and environments open at once in one formula. KaTeX recurses on them.
const MAX_GROUPS: usize = 128;

/// The commands KaTeX and Temml set. Others still pass: the Reader shows their source.
const KNOWN: &str = "
  alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi pi varpi rho
  varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
  left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr bigm Bigm biggm Biggm langle rangle
  lceil rceil lfloor rfloor lbrace rbrace lbrack rbrack lvert rvert lVert rVert vert Vert parallel perp mid nmid
  backslash infty partial nabla ell hbar hslash imath jmath frac dfrac tfrac cfrac binom dbinom tbinom genfrac sqrt
  overline underline overbrace underbrace overset underset stackrel boxed hat widehat check vec dot ddot dddot tilde
  widetilde bar breve acute grave mathring overrightarrow overleftarrow overleftrightarrow prime cdot circ bullet star
  ast times div pm mp cap cup setminus smallsetminus oplus ominus odot otimes oslash wedge vee land lor lnot neg sum
  prod coprod bigcup bigcap bigoplus bigotimes bigodot bigvee bigwedge biguplus bigsqcup sqcup sqcap int iint iiint oint
  limits nolimits substack lim limsup liminf varlimsup varliminf inf sup min max argmin argmax arg det dim ker gcd log
  ln lg exp sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth hom deg Pr injlim projlim mod pmod bmod pod
  equiv approx approxeq asymp sim simeq cong propto varpropto le leq leqslant ge geq geqslant ne neq ll gg lll ggg
  lesssim gtrsim lessapprox gtrapprox lessgtr gtrless prec succ preceq succeq precsim succsim subset supset subseteq
  supseteq subsetneq supsetneq sqsubset sqsupset sqsubseteq sqsupseteq in notin ni owns not exists nexists forall
  emptyset varnothing Re Im wp aleph beth complement angle measuredangle triangle square blacksquare Box Diamond
  lozenge blacklozenge bigstar flat sharp natural clubsuit diamondsuit heartsuit spadesuit to mapsto longmapsto gets
  rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow longrightarrow longleftarrow
  longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow uparrow downarrow updownarrow Uparrow Downarrow
  Updownarrow nearrow searrow swarrow nwarrow rightharpoonup rightharpoondown leftharpoonup leftharpoondown
  rightleftharpoons leftrightharpoons hookrightarrow hookleftarrow rightsquigarrow leadsto twoheadrightarrow
  rightrightarrows leftleftarrows xrightarrow xleftarrow xmapsto implies impliedby iff dots ldots cdots vdots ddots
  dotsc dotsb dotsm dotsi dotso text textrm textnormal textit textbf texttt textsf textup textmd mathrm mathit mathsf
  mathbf mathcal mathbb mathfrak mathscr mathtt boldsymbol bm pmb rm bf it sf tt cal operatorname mathop mathbin mathrel
  mathord mathopen mathclose mathpunct mathinner quad qquad enspace thinspace medspace thickspace negthinspace
  negmedspace negthickspace displaystyle textstyle scriptstyle scriptscriptstyle phantom vphantom hphantom smash
  mathstrut mathrlap mathllap mathclap rlap llap clap raisebox cancel bcancel xcancel sout fbox underbar utilde
  bowtie models vdash dashv Vdash vDash Vvdash nvdash nvDash top bot because therefore doteq doteqdot triangleq
  coloneqq eqqcolon colonequals vcentcolon Coloneqq trianglelefteq trianglerighteq triangleleft triangleright
  vartriangleleft vartriangleright vartriangle lhd rhd unlhd unrhd ltimes rtimes divideontimes dotplus intercal circledast
  circledcirc boxplus boxminus boxtimes boxdot barwedge veebar curlywedge curlyvee Cap Cup wr amalg dagger ddagger dag
  ddag S P copyright pounds degree checkmark maltese eth digamma gimel daleth Finv Game mho Bbbk ulcorner urcorner
  llcorner lrcorner lmoustache rmoustache lgroup rgroup over atop choose above brace brack middle ket bra braket Ket Bra
  Braket nsim ncong nleq ngeq nless ngtr nsubseteq nsupseteq nrightarrow nleftarrow nLeftrightarrow nRightarrow
  subseteqq supseteqq leqq geqq eqsim thicksim thickapprox backsim between pitchfork smile frown shortmid
  shortparallel overgroup undergroup overbracket underbracket set Set lt gt colon hline hdashline arraystretch
  textunderscore textasciitilde textbackslash textless textgreater textbar varGamma varDelta varTheta varLambda varXi
  varPi varSigma varUpsilon varPhi varPsi varOmega sideset mathnormal overparen underparen Join curvearrowright
  curvearrowleft circlearrowleft circlearrowright restriction upharpoonright iddots oiint oiiint smallint
  xRightarrow xLeftarrow xleftrightarrow xhookrightarrow xrightleftharpoons
";

pub(super) fn known(name: &str) -> bool {
    static NAMES: OnceLock<HashSet<&'static str>> = OnceLock::new();
    let names = NAMES.get_or_init(|| KNOWN.split_whitespace().collect());
    names.contains(name)
        || matches!(
            name,
            "," | ";" | ":" | ">" | "!" | "|" | "{" | "}" | "%" | "&" | "$" | "#" | "_" | " "
        )
}

/// Commands whose argument is text, set in the font around it.
fn text(name: &str) -> bool {
    matches!(
        name,
        "text"
            | "textrm"
            | "textnormal"
            | "textit"
            | "textbf"
            | "texttt"
            | "textsf"
            | "textup"
            | "textmd"
            | "fbox"
            | "llap"
            | "rlap"
            | "clap"
    )
}

fn accent(name: &str) -> bool {
    matches!(
        name,
        "hat"
            | "widehat"
            | "bar"
            | "vec"
            | "tilde"
            | "widetilde"
            | "dot"
            | "ddot"
            | "check"
            | "widecheck"
            | "acute"
            | "grave"
            | "breve"
            | "overline"
            | "underline"
            | "mathring"
    )
}

/// Commands that set their one argument in another alphabet.
fn font(name: &str) -> bool {
    matches!(
        name,
        "mathrm"
            | "mathbf"
            | "mathit"
            | "mathsf"
            | "mathtt"
            | "mathcal"
            | "mathbb"
            | "mathfrak"
            | "mathscr"
            | "mathnormal"
            | "boldsymbol"
            | "bm"
            | "operatorname"
    )
}

/// The command KaTeX and Temml have for one they lack.
fn renamed(name: &str) -> Option<&'static str> {
    Some(match name {
        "mbox" | "textsc" => "text",
        "emph" | "textsl" => "textit",
        "mathbbm" | "mathds" | "Bbb" | "mathbbold" | "mathbbmss" => "mathbb",
        "EuScript" | "mathpzc" | "mathcalligra" | "mathrsfs" => "mathscr",
        "mathbold" | "mathbfit" | "mathbfsf" | "bold" | "boldmathsymbol" => "boldsymbol",
        "mathsfit" | "mathsl" => "mathsf",
        "mathup" | "mathtext" => "mathrm",
        "slashed" => "not",
        "shortstack" => "substack",
        "upalpha" => "alpha",
        "upbeta" => "beta",
        "upgamma" => "gamma",
        "updelta" => "delta",
        "upepsilon" => "epsilon",
        "uptheta" => "theta",
        "uplambda" => "lambda",
        "upmu" => "mu",
        "upnu" => "nu",
        "upxi" => "xi",
        "uppi" => "pi",
        "uprho" => "rho",
        "upsigma" => "sigma",
        "uptau" => "tau",
        "upphi" => "phi",
        "upchi" => "chi",
        "uppsi" => "psi",
        "upomega" => "omega",
        "Upgamma" => "Gamma",
        "Updelta" => "Delta",
        "Upomega" => "Omega",
        "longequal" => "=",
        _ => return None,
    })
}

/// Commands of physics, mathtools and their kin, by argument count.
const PACKAGED: [(&str, u8, &str); 57] = [
    ("abs", 1, r"\left|#1\right|"),
    ("absolutevalue", 1, r"\left|#1\right|"),
    ("norm", 1, r"\left\|#1\right\|"),
    ("order", 1, r"\mathcal{O}\left(#1\right)"),
    ("eval", 1, r"\left.#1\right|"),
    ("comm", 2, r"\left[#1,#2\right]"),
    ("commutator", 2, r"\left[#1,#2\right]"),
    ("acomm", 2, r"\left\{#1,#2\right\}"),
    ("anticommutator", 2, r"\left\{#1,#2\right\}"),
    ("pb", 2, r"\left\{#1,#2\right\}"),
    ("expval", 1, r"\left\langle #1\right\rangle"),
    ("ev", 1, r"\left\langle #1\right\rangle"),
    (
        "mel",
        3,
        r"\left\langle #1\middle|#2\middle|#3\right\rangle",
    ),
    (
        "matrixel",
        3,
        r"\left\langle #1\middle|#2\middle|#3\right\rangle",
    ),
    ("ketbra", 2, r"\left|#1\right\rangle\left\langle #2\right|"),
    ("dyad", 2, r"\left|#1\right\rangle\left\langle #2\right|"),
    (
        "outerproduct",
        2,
        r"\left|#1\right\rangle\left\langle #2\right|",
    ),
    ("op", 2, r"\left|#1\right\rangle\left\langle #2\right|"),
    ("vb", 1, r"\mathbf{#1}"),
    ("vectorbold", 1, r"\mathbf{#1}"),
    ("va", 1, r"\vec{\mathbf{#1}}"),
    ("vu", 1, r"\hat{\mathbf{#1}}"),
    ("vdot", 0, r"\boldsymbol{\cdot}"),
    ("cross", 0, r"\times"),
    ("grad", 0, r"\nabla"),
    ("gradient", 0, r"\nabla"),
    ("divergence", 0, r"\nabla\cdot"),
    ("curl", 0, r"\nabla\times"),
    ("laplacian", 0, r"\nabla^{2}"),
    ("tr", 0, r"\operatorname{tr}"),
    ("Tr", 0, r"\operatorname{Tr}"),
    ("trace", 0, r"\operatorname{tr}"),
    ("rank", 0, r"\operatorname{rank}"),
    ("erf", 0, r"\operatorname{erf}"),
    ("Res", 0, r"\operatorname{Res}"),
    ("principalvalue", 0, r"\mathcal{P}"),
    ("qq", 1, r"\quad\text{#1}\quad"),
    ("qand", 0, r"\quad\text{and}\quad"),
    ("qor", 0, r"\quad\text{or}\quad"),
    ("qif", 0, r"\quad\text{if}\quad"),
    ("qfor", 0, r"\quad\text{for}\quad"),
    ("qthen", 0, r"\quad\text{then}\quad"),
    ("qwhere", 0, r"\quad\text{where}\quad"),
    ("flatfrac", 2, r"\left.#1\middle/#2\right."),
    ("nicefrac", 2, r"{#1}/{#2}"),
    ("sfrac", 2, r"{#1}/{#2}"),
    ("mqty", 1, r"\begin{matrix}#1\end{matrix}"),
    ("pmqty", 1, r"\begin{pmatrix}#1\end{pmatrix}"),
    ("bmqty", 1, r"\begin{bmatrix}#1\end{bmatrix}"),
    ("vmqty", 1, r"\begin{vmatrix}#1\end{vmatrix}"),
    ("bigO", 1, r"\mathcal{O}\left(#1\right)"),
    ("prescript", 3, r"{}^{#1}_{#2}#3"),
    ("splitfrac", 2, r"\substack{#1\\#2}"),
    ("adjustlimits", 0, r""),
    ("cramped", 1, r"#1"),
    ("mathlarger", 1, r"#1"),
    ("mathsmaller", 1, r"#1"),
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Shape {
    /// One formula with one number.
    Single,
    /// Rows aligned at `&`, each with its number.
    Aligned,
    Gathered,
    /// One formula broken over lines, with one number.
    Multline,
    /// `numcases`, whose brace the environment adds.
    Cases,
}

/// The display a mathematics environment sets, by its name without a star.
pub(super) fn environment(name: &str) -> Option<Shape> {
    Some(match name {
        "equation" | "displaymath" | "math" | "dmath" => Shape::Single,
        "align" | "flalign" | "alignat" | "xalignat" | "xxalignat" | "eqnarray"
        | "IEEEeqnarray" | "subeqnarray" | "dseries" => Shape::Aligned,
        "gather" | "dgroup" => Shape::Gathered,
        "multline" => Shape::Multline,
        "numcases" | "subnumcases" => Shape::Cases,
        _ => return None,
    })
}

/// The environment KaTeX and Temml have for one inside a formula.
fn inner_environment(name: &str) -> Option<&'static str> {
    Some(match name.strip_suffix('*').unwrap_or(name) {
        "matrix" | "NiceMatrix" => "matrix",
        "pmatrix" | "pNiceMatrix" | "psmallmatrix" => "pmatrix",
        "bmatrix" | "bNiceMatrix" | "bsmallmatrix" => "bmatrix",
        "Bmatrix" => "Bmatrix",
        "vmatrix" | "vNiceMatrix" => "vmatrix",
        "Vmatrix" => "Vmatrix",
        "smallmatrix" => "smallmatrix",
        "cases" | "numcases" => "cases",
        "dcases" => "dcases",
        "rcases" => "rcases",
        "array" | "darray" | "tabular" | "subarray" | "NiceArray" => "array",
        "aligned" | "align" | "eqnarray" | "IEEEeqnarraybox" | "flalign" | "split"
        | "alignedat" | "alignat" => "aligned",
        "gathered" | "gather" | "multlined" | "multline" | "lgathered" | "rgathered" => "gathered",
        "CD" => "CD",
        _ => return None,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Until<'a> {
    Dollar,
    DoubleDollar,
    Paren,
    Bracket,
    Environment(&'a str),
    /// The end of the tokens being converted.
    Stop,
}

enum Group {
    Brace,
    /// The argument of `\text`, and whether a `$` in it is open.
    Text(bool),
    /// An environment by its name in the source and in the formula.
    Environment(String, Option<&'static str>),
    /// Too deep to keep.
    Silent,
}

#[derive(Default)]
struct Formula {
    toks: Vec<Tok>,
    groups: Vec<Group>,
    /// Pictures and footnotes, read once the formula is set.
    left: Vec<Tok>,
    /// What stands in `toks` between two places, or was left out there, as the source has it.
    source: Vec<(usize, usize, Vec<Tok>)>,
    closed: bool,
}

enum Flow {
    Go,
    Closed,
    Broken,
}

impl Formula {
    /// Leaves `toks` for after the formula.
    fn leave(&mut self, toks: Vec<Tok>) {
        let at = self.toks.len();
        self.left.extend(&toks);
        self.source.push((at, at, toks));
    }
    /// The tokens of a formula that was none, with nothing taken out of its text.
    fn unread(self) -> Vec<Tok> {
        let mut out = Vec::with_capacity(self.toks.len());
        let mut read = 0;
        for (start, end, toks) in self.source {
            let start = start.clamp(read, self.toks.len());
            out.extend(&self.toks[read..start]);
            out.extend(toks);
            read = end.clamp(start, self.toks.len());
        }
        out.extend(&self.toks[read..]);
        out
    }
    fn in_text(&self) -> bool {
        self.groups
            .iter()
            .rev()
            .find_map(|group| match group {
                Group::Text(open) => Some(!open),
                Group::Environment(..) => Some(false),
                _ => None,
            })
            .unwrap_or(false)
    }
}

/// One row of a display, without what only its number needs.
#[derive(Default)]
struct Row {
    toks: Vec<Tok>,
    labels: Vec<String>,
    tag: Option<(bool, Vec<Tok>)>,
    unnumbered: bool,
}

fn blank(toks: &[Tok]) -> bool {
    toks.iter()
        .all(|tok| matches!(tok, Tok::Space | Tok::Align))
}

/// The columns of an `array` as KaTeX reads them: letters and rules.
fn columns(specification: &str) -> String {
    /// Characters read in total, the repeated ones each time, and the longest text read.
    const MAX_READ: usize = 4096;
    fn read(
        chars: &mut std::iter::Peekable<std::str::Chars>,
        out: &mut String,
        depth: usize,
        left: &mut usize,
    ) {
        fn group(chars: &mut std::iter::Peekable<std::str::Chars>, left: &mut usize) -> String {
            while chars.next_if(|char| char.is_whitespace()).is_some() {}
            if chars.peek() != Some(&'{') {
                return chars.next().map(String::from).unwrap_or_default();
            }
            chars.next();
            let mut inner = String::new();
            let mut open = 0usize;
            for char in chars.by_ref() {
                if *left == 0 {
                    break;
                }
                *left -= 1;
                match char {
                    '{' => open += 1,
                    '}' if open == 0 => break,
                    '}' => open -= 1,
                    _ => {}
                }
                inner.push(char);
            }
            inner
        }
        while let Some(char) = chars.next() {
            if out.len() >= 64 || *left == 0 {
                return;
            }
            *left -= 1;
            match char {
                'l' | 'c' | 'r' | '|' => out.push(char),
                'X' | 'L' | 'R' | 'C' | 'S' => out.push('c'),
                'p' | 'm' | 'b' => {
                    group(chars, left);
                    out.push('l');
                }
                '@' | '!' | '>' | '<' => {
                    group(chars, left);
                }
                '*' => {
                    let count = group(chars, left).trim().parse().unwrap_or(1usize).min(64);
                    let inner = group(chars, left);
                    if depth < 3 {
                        for _ in 0..count {
                            read(&mut inner.chars().peekable(), out, depth + 1, left);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    let mut out = String::new();
    let end = specification.char_indices().nth(MAX_READ);
    let specification = &specification[..end.map_or(specification.len(), |(at, _)| at)];
    let mut left = MAX_READ;
    read(
        &mut specification.chars().peekable(),
        &mut out,
        0,
        &mut left,
    );
    if out.is_empty() {
        out.push('c');
    }
    out
}

/// A formula as a line of text can show it, for an accessible name or a citation.
pub(super) fn readable(tex: &str) -> String {
    let mut out = String::with_capacity(tex.len());
    let mut chars = tex.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '\\' => {
                let mut name = String::new();
                while let Some(letter) = chars.next_if(char::is_ascii_alphabetic) {
                    name.push(letter);
                }
                if name.is_empty() {
                    match chars.next() {
                        Some(',' | ';' | ':' | '!' | '\\' | ' ') => out.push(' '),
                        Some(char) => out.push(char),
                        None => {}
                    }
                    continue;
                }
                out.push_str(match name.as_str() {
                    "alpha" => "α",
                    "beta" => "β",
                    "gamma" => "γ",
                    "delta" => "δ",
                    "epsilon" | "varepsilon" => "ε",
                    "zeta" => "ζ",
                    "eta" => "η",
                    "theta" => "θ",
                    "kappa" => "κ",
                    "lambda" => "λ",
                    "mu" => "μ",
                    "nu" => "ν",
                    "xi" => "ξ",
                    "pi" => "π",
                    "rho" => "ρ",
                    "sigma" => "σ",
                    "tau" => "τ",
                    "phi" | "varphi" => "φ",
                    "chi" => "χ",
                    "psi" => "ψ",
                    "omega" => "ω",
                    "Gamma" => "Γ",
                    "Delta" => "Δ",
                    "Theta" => "Θ",
                    "Lambda" => "Λ",
                    "Sigma" => "Σ",
                    "Phi" => "Φ",
                    "Psi" => "Ψ",
                    "Omega" => "Ω",
                    "times" => "×",
                    "pm" => "±",
                    "cdot" => "·",
                    "circ" => "°",
                    "sim" => "∼",
                    "approx" => "≈",
                    "leq" | "le" => "≤",
                    "geq" | "ge" => "≥",
                    "neq" | "ne" => "≠",
                    "to" | "rightarrow" => "→",
                    "infty" => "∞",
                    "ell" => "ℓ",
                    "prime" => "′",
                    "dagger" => "†",
                    "ast" => "∗",
                    "partial" => "∂",
                    "nabla" => "∇",
                    "sum" => "∑",
                    "in" => "∈",
                    "ldots" | "dots" | "cdots" => "…",
                    "log" | "ln" | "exp" | "sin" | "cos" | "tan" | "min" | "max" => &name,
                    "quad" | "qquad" => " ",
                    _ => "",
                });
            }
            '{' | '}' | '$' | '^' | '_' => {}
            '~' => out.push(' '),
            char => out.push(char),
        }
    }
    model::clean(&out)
}

impl Converter<'_> {
    pub(super) fn dollar(&mut self) -> Result<()> {
        if self.peek()? == Tok::Dollar {
            self.next()?;
            return self.display_formula("$$");
        }
        self.inline_formula(Until::Dollar)
    }

    pub(super) fn inline_formula(&mut self, until: Until) -> Result<()> {
        let mut formula = self.formula(until)?;
        if !formula.closed && matches!(until, Until::Dollar | Until::Paren) {
            // The other `$` is missing, so this one was text.
            if until == Until::Dollar {
                self.put('$');
            }
            self.input.push(formula.unread());
            return Ok(());
        }
        self.balance(&mut formula);
        let row = self.row(formula.toks)?;
        let toks = self.unaligned(row.toks);
        let tex = self.tex(&toks);
        self.add_formula(tex)?;
        for label in row.labels {
            self.label(label);
        }
        self.after(formula.left)
    }
    /// A formula whose tokens are already apart, as in `\ensuremath{…}`.
    pub(super) fn formula_of(&mut self, toks: Vec<Tok>) -> Result<()> {
        self.apart(toks, |this| this.inline_formula(Until::Stop))
    }
    pub(super) fn add_formula(&mut self, tex: String) -> Result<()> {
        if !tex.is_empty() {
            self.count(0, tex.len())?;
            self.inline(Inline::Math(tex));
        }
        Ok(())
    }
    /// What stood in a formula and is no mathematics follows it.
    fn after(&mut self, left: Vec<Tok>) -> Result<()> {
        if !left.is_empty() {
            self.input.push(left);
        }
        Ok(())
    }

    /// A display: `$$`, `\[` or an environment, by the name it opened with.
    pub(super) fn display_formula(&mut self, name: &str) -> Result<()> {
        let base = name.strip_suffix('*').unwrap_or(name);
        let shape = environment(base).unwrap_or(Shape::Single);
        let until = match name {
            "$$" => Until::DoubleDollar,
            "\\[" => Until::Bracket,
            _ => Until::Environment(name),
        };
        if base == "math" {
            return self.inline_formula(until);
        }
        let numbered = base == name && !matches!(name, "$$" | "\\[" | "displaymath" | "xxalignat");
        self.skip_arguments(match base {
            "alignat" | "xalignat" | "xxalignat" => "m",
            "IEEEeqnarray" => "om",
            "dmath" | "dgroup" | "dseries" => "o",
            _ => "",
        })?;
        let left_side = if shape == Shape::Cases {
            Some(self.argument()?)
        } else {
            None
        };
        let mut formula = self.formula(until)?;
        if !formula.closed && until == Until::DoubleDollar {
            self.input.push(formula.unread());
            return Ok(());
        }
        self.balance(&mut formula);
        self.drawn = formula
            .left
            .first()
            .is_some_and(|tok| self.command_of(*tok) == Some(Command::Begin));
        if base.ends_with("eqnarray") {
            formula.toks = self.two_columns(formula.toks);
        }
        self.end_paragraph()?;
        if let Some(left_side) = left_side {
            let toks = self.cases(left_side, formula.toks)?;
            self.equations(Shape::Single, numbered, toks)?;
            return self.after(formula.left);
        }
        let intertext = |this: &Self, tok: Tok| {
            this.name(tok)
                .is_some_and(|name| matches!(&*name, "intertext" | "shortintertext"))
        };
        let mut rest = formula.toks.as_slice();
        while let Some(at) = rest.iter().position(|tok| intertext(self, *tok)) {
            self.equations(shape, numbered, rest[..at].to_vec())?;
            let (text, after) = split_argument(&rest[at + 1..]);
            let content = self.inline_of(text.to_vec())?;
            if !model::blank(&content) {
                self.block(Block::Paragraph(content))?;
            }
            rest = after;
        }
        self.equations(shape, numbered, rest.to_vec())?;
        self.after(formula.left)
    }
    /// `a &=& b` as `a &= b`: `eqnarray` sets the relation in a column of its own.
    fn two_columns(&self, toks: Vec<Tok>) -> Vec<Tok> {
        let mut seen = 0;
        let mut second = Vec::new();
        for (at, tok) in self.outer(&toks) {
            if tok == Tok::Align {
                seen += 1;
                if seen == 2 {
                    second.push(at);
                }
            } else if self.command_of(tok) == Some(Command::LineBreak) {
                seen = 0;
            }
        }
        let mut second = second.into_iter().peekable();
        toks.into_iter()
            .enumerate()
            .filter(|(at, _)| second.next_if_eq(at).is_none())
            .map(|(_, tok)| tok)
            .collect()
    }

    fn cases(&mut self, left_side: Vec<Tok>, toks: Vec<Tok>) -> Result<Vec<Tok>> {
        let mut out = self
            .apart(left_side, |this| this.formula(Until::Stop))?
            .toks;
        out.extend(self.lex("\\begin{cases}"));
        out.extend(toks);
        out.extend(self.lex("\\end{cases}"));
        Ok(out)
    }

    fn equations(&mut self, shape: Shape, numbered: bool, toks: Vec<Tok>) -> Result<()> {
        let mut rows = Vec::new();
        for toks in self.rows(toks) {
            let row = self.row(toks)?;
            if !blank(&row.toks) || !row.labels.is_empty() || row.tag.is_some() {
                rows.push(row);
            }
        }
        if rows.is_empty() {
            return Ok(());
        }
        if matches!(shape, Shape::Aligned | Shape::Gathered) {
            // A row without a number belongs with the next one that has it.
            let mut waiting: Vec<Row> = Vec::new();
            let mut groups: Vec<Vec<Row>> = Vec::new();
            for row in rows {
                let shown = row.tag.is_some() || (numbered && !row.unnumbered);
                waiting.push(row);
                if shown {
                    groups.push(std::mem::take(&mut waiting));
                }
            }
            match groups.last_mut() {
                Some(last) => last.append(&mut waiting),
                None => groups.push(waiting),
            }
            for group in groups {
                self.equation(shape, numbered, group)?;
            }
            return Ok(());
        }
        self.equation(shape, numbered, rows)
    }

    fn equation(&mut self, shape: Shape, numbered: bool, rows: Vec<Row>) -> Result<()> {
        let mut labels = Vec::new();
        let mut tag = None;
        let mut unnumbered = 0;
        let mut lines = Vec::new();
        for row in rows {
            labels.extend(row.labels);
            tag = row.tag.or(tag);
            unnumbered += usize::from(row.unnumbered);
            if !blank(&row.toks) {
                lines.push(row.toks);
            }
        }
        let numbered = numbered
            && match shape {
                Shape::Aligned | Shape::Gathered => unnumbered < lines.len().max(1),
                _ => unnumbered == 0,
            };
        let given = match tag {
            Some((star, toks)) => {
                let text = self.text_of(toks)?;
                let number = text.trim_matches(['(', ')']).to_owned();
                let label = if star { text } else { format!("({text})") };
                Some((label, number))
            }
            None if numbered => {
                let number = self.equation_number()?;
                Some((format!("({number})"), number))
            }
            None => None,
        };
        let reserved = self
            .numbers
            .sub_equations
            .as_mut()
            .and_then(|sub| sub.id.take());
        let id = match reserved {
            Some(id) => Some(id),
            None if given.is_some() || !labels.is_empty() || !self.out.targets.is_empty() => {
                Some(self.block_id("eq"))
            }
            None => None,
        };
        if id.is_some() && (given.is_some() || !labels.is_empty()) {
            let number = match &given {
                Some((_, number)) => number.as_str().into(),
                None => self
                    .numbers
                    .current
                    .as_ref()
                    .map_or_else(|| "".into(), |anchor| anchor.number.clone()),
            };
            self.count(0, number.len())?;
            let before = self.numbers.current.take();
            self.anchor(&number, "equation", id.clone(), "");
            for label in labels {
                self.label(label);
            }
            if given.is_none() {
                self.numbers.current = before;
            }
        }
        let tex = self.lines(shape, lines);
        if !tex.is_empty() {
            self.count(0, tex.len())?;
            self.block(Block::Equation {
                id,
                label: given.map(|(label, _)| label),
                tex,
            })?;
        } else if self.drawn {
            self.number_drawing(id, given.map(|(label, _)| label));
        }
        Ok(())
    }
    fn equation_number(&mut self) -> Result<String> {
        if let Some(sub) = &mut self.numbers.sub_equations {
            sub.count = sub.count.saturating_add(1);
            let letter = numbering::styled(sub.count, 'a');
            return Ok(format!("{}{letter}", sub.parent));
        }
        self.numbers.step("equation");
        self.counter_text("equation")
    }

    /// The rows as one formula.
    fn lines(&mut self, shape: Shape, mut lines: Vec<Vec<Tok>>) -> String {
        if lines.len() < 2 {
            let line = lines.pop().unwrap_or_default();
            let line = self.unaligned(line);
            return self.tex(&line);
        }
        let aligned = shape == Shape::Multline
            || lines
                .iter()
                .any(|line| self.outer(line).any(|(_, tok)| tok == Tok::Align));
        let name = if aligned { "aligned" } else { "gathered" };
        let mut tex = format!("\\begin{{{name}}}");
        for (index, line) in lines.iter().enumerate() {
            let line = self.tex(line);
            if index > 0 {
                tex.push_str(" \\\\ ");
                // Brackets after a line break would be its height.
                if line.starts_with(['[', '*']) && shape != Shape::Multline {
                    tex.push_str("{}");
                }
            } else {
                tex.push(' ');
            }
            if shape == Shape::Multline {
                tex.push_str(if index == 0 { "& " } else { "&\\quad " });
            }
            tex.push_str(&line);
        }
        tex.push_str(&format!(" \\end{{{name}}}"));
        tex
    }

    /// The tokens outside every brace and environment, by their place.
    pub(super) fn outer<'b>(&'b self, toks: &'b [Tok]) -> impl Iterator<Item = (usize, Tok)> + 'b {
        let mut depth = 0usize;
        toks.iter().enumerate().filter_map(move |(at, tok)| {
            let outside = depth == 0;
            match self.command_of(*tok) {
                Some(Command::Begin) => depth += 1,
                Some(Command::End) => depth = depth.saturating_sub(1),
                _ => match tok {
                    Tok::Open => depth += 1,
                    Tok::Close => depth = depth.saturating_sub(1),
                    _ => {}
                },
            }
            outside.then_some((at, *tok))
        })
    }
    pub(super) fn rows(&self, toks: Vec<Tok>) -> Vec<Vec<Tok>> {
        let breaks: Vec<usize> = self
            .outer(&toks)
            .filter(|(_, tok)| self.command_of(*tok) == Some(Command::LineBreak))
            .map(|(at, _)| at)
            .collect();
        let mut rows = Vec::with_capacity(breaks.len() + 1);
        let mut start = 0;
        for at in breaks {
            rows.push(toks[start..at].to_vec());
            start = at + 1;
        }
        rows.push(toks[start..].to_vec());
        rows
    }
    /// A single line without its alignment. The space between two pairs of columns stays.
    fn unaligned(&mut self, toks: Vec<Tok>) -> Vec<Tok> {
        let places: Vec<usize> = self
            .outer(&toks)
            .filter(|(_, tok)| *tok == Tok::Align)
            .map(|(at, _)| at)
            .collect();
        if places.is_empty() {
            return toks;
        }
        let quad = self.cs("quad");
        let mut out = Vec::with_capacity(toks.len());
        let mut places = places.into_iter().enumerate().peekable();
        for (at, tok) in toks.into_iter().enumerate() {
            match places.next_if(|(_, place)| *place == at) {
                Some((index, _)) if index % 2 == 1 => out.push(quad),
                Some(_) => out.push(Tok::Space),
                None => out.push(tok),
            }
        }
        out
    }
    /// Takes the labels, the tag and `\nonumber` out of a row.
    fn row(&mut self, toks: Vec<Tok>) -> Result<Row> {
        let marked = toks.iter().any(|tok| {
            self.name(*tok)
                .is_some_and(|name| matches!(&*name, "label" | "tag" | "nonumber"))
        });
        if !marked {
            return Ok(Row {
                toks,
                ..Row::default()
            });
        }
        let mut row = Row::default();
        let mut rest = toks.as_slice();
        while let Some((tok, after)) = rest.split_first() {
            rest = after;
            match self.name(*tok).as_deref() {
                Some("nonumber") => row.unnumbered = true,
                Some("label") => {
                    let (key, after) = split_argument(rest);
                    row.labels.push(self.source_text(key).trim().to_owned());
                    rest = after;
                }
                Some("tag") => {
                    let star = rest.first() == Some(&Tok::Char('*'));
                    let (tag, after) = split_argument(&rest[usize::from(star)..]);
                    row.tag = Some((star, tag.to_vec()));
                    rest = after;
                }
                _ => row.toks.push(*tok),
            }
        }
        Ok(row)
    }

    fn tex(&self, toks: &[Tok]) -> String {
        let text = self.source_text(toks);
        let mut out = String::with_capacity(text.len());
        let mut spaced = true;
        for char in text.trim().chars() {
            let space = char == ' ' || char == '\n';
            if !(space && spaced) {
                out.push(if space { ' ' } else { char });
            }
            spaced = space;
        }
        // `\ ` at the end lost its space to the trim.
        while out.chars().rev().take_while(|char| *char == '\\').count() % 2 == 1 {
            out.pop();
            out.truncate(out.trim_end().len());
        }
        out
    }

    // Reading.

    fn formula(&mut self, until: Until) -> Result<Formula> {
        let in_math = std::mem::replace(&mut self.in_math, true);
        let mut formula = Formula::default();
        let result = self.read_formula(until, &mut formula);
        self.in_math = in_math;
        result.map(|()| formula)
    }
    /// Closes what the formula leaves open, so that it still sets.
    fn balance(&mut self, formula: &mut Formula) {
        while let Some(group) = formula.groups.pop() {
            self.close_group(formula, group);
        }
    }
    /// Closes the environment `name` of the formula with every group inside it. Whether the
    /// formula has it open.
    fn end_groups(&mut self, formula: &mut Formula, name: &str) -> bool {
        let open = formula
            .groups
            .iter()
            .rposition(|group| matches!(group, Group::Environment(open, _) if open == name));
        let Some(open) = open else {
            return false;
        };
        while formula.groups.len() > open {
            if let Some(group) = formula.groups.pop() {
                self.close_group(formula, group);
            }
        }
        true
    }
    fn close_group(&mut self, formula: &mut Formula, group: Group) {
        match group {
            Group::Brace | Group::Text(false) => formula.toks.push(Tok::Close),
            Group::Text(true) => formula.toks.extend([Tok::Dollar, Tok::Close]),
            Group::Environment(_, Some(name)) => {
                let begin = self.lex(&format!("\\begin{{{name}}}"));
                let shown = formula.toks.iter().rposition(|tok| *tok != Tok::Space);
                let toks = &formula.toks[..shown.map_or(0, |at| at + 1)];
                if toks.ends_with(&begin) {
                    formula.toks.truncate(toks.len() - begin.len());
                    return;
                }
                let end = self.lex(&format!("\\end{{{name}}}"));
                formula.toks.extend(end);
            }
            Group::Environment(_, None) | Group::Silent => {}
        }
    }

    fn read_formula(&mut self, until: Until, formula: &mut Formula) -> Result<()> {
        loop {
            let tok = self.next()?;
            match tok {
                Tok::Stop => {
                    formula.closed = until == Until::Stop;
                    return Ok(());
                }
                Tok::Par => {
                    if matches!(until, Until::Dollar | Until::DoubleDollar | Until::Paren) {
                        self.input.push([Tok::Par]);
                        return Ok(());
                    }
                    formula.toks.push(Tok::Space);
                }
                Tok::Dollar => {
                    if let Some(Group::Text(open)) = formula
                        .groups
                        .iter_mut()
                        .rev()
                        .find(|group| matches!(group, Group::Text(_)))
                    {
                        *open = !*open;
                        formula.toks.push(tok);
                        continue;
                    }
                    match until {
                        Until::Dollar => {
                            formula.closed = true;
                            return Ok(());
                        }
                        Until::DoubleDollar => {
                            if self.peek()? == Tok::Dollar {
                                self.next()?;
                                formula.closed = true;
                                return Ok(());
                            }
                        }
                        _ => {}
                    }
                }
                Tok::Open => self.open_group(formula, Group::Brace),
                Tok::Close => match formula.groups.last() {
                    Some(Group::Environment(..)) => {}
                    Some(_) => {
                        if let Some(group) = formula.groups.pop() {
                            self.close_group(formula, group);
                        }
                    }
                    None if matches!(until, Until::Dollar | Until::Paren) => {
                        self.input.push([Tok::Close]);
                        return Ok(());
                    }
                    None => {}
                },
                Tok::Hash => {
                    let escaped = self.cs("#");
                    formula.toks.push(escaped);
                }
                Tok::Param(_) => {}
                Tok::Char(macros::MARKER_FIRST..=macros::MARKER_LAST) => {}
                Tok::Cs(id) if self.expand(id)? => {}
                Tok::Cs(_) | Tok::Prim(_) => match self.formula_command(tok, until, formula)? {
                    Flow::Go => {}
                    Flow::Closed => {
                        formula.closed = true;
                        return Ok(());
                    }
                    Flow::Broken => return Ok(()),
                },
                tok => formula.toks.push(tok),
            }
        }
    }
    fn open_group(&mut self, formula: &mut Formula, group: Group) {
        if formula.groups.len() >= MAX_GROUPS {
            formula.groups.push(Group::Silent);
            return;
        }
        formula.toks.push(Tok::Open);
        formula.groups.push(group);
    }
    /// Words set upright: text inside `\text`, or in one of its own.
    fn literal(&mut self, formula: &mut Formula, text: &str) {
        let wrapped = !formula.in_text();
        if wrapped {
            let command = self.cs("text");
            formula.toks.extend([command, Tok::Open]);
        }
        for char in text.chars() {
            if "{}$&#%_".contains(char) {
                let mut buffer = [0; 4];
                let escaped = self.cs(char.encode_utf8(&mut buffer));
                formula.toks.push(escaped);
            } else if !"\\^~".contains(char) {
                formula.toks.push(Tok::Char(char));
            }
        }
        if wrapped {
            formula.toks.push(Tok::Close);
        }
    }
    /// A command with its arguments as they stand, to run after the formula.
    fn set_aside(&mut self, tok: Tok, formula: &mut Formula, arguments: bool) -> Result<()> {
        let mut toks = vec![tok];
        if self.star()? {
            toks.push(Tok::Char('*'));
        }
        if let Some(option) = self.optional()? {
            toks.push(Tok::Char('['));
            toks.extend(option);
            toks.push(Tok::Char(']'));
        }
        if arguments {
            toks.push(Tok::Open);
            toks.extend(self.argument()?);
            toks.push(Tok::Close);
        }
        formula.leave(toks);
        Ok(())
    }

    fn formula_command(&mut self, tok: Tok, until: Until, formula: &mut Formula) -> Result<Flow> {
        let (Some(name), Some(command)) = (self.name(tok), self.command_of(tok)) else {
            return Ok(Flow::Go);
        };
        if let Some(new) = renamed(&name) {
            let tok = if new == "=" {
                Tok::Char('=')
            } else {
                self.cs(new)
            };
            self.set_command(tok, new, formula)?;
            return Ok(Flow::Go);
        }
        match &*name {
            "nonumber" | "notag" => {
                let tok = self.cs("nonumber");
                formula.toks.push(tok);
                return Ok(Flow::Go);
            }
            "tag" | "intertext" | "shortintertext" | "label" => {
                formula.toks.push(tok);
                if self.star()? {
                    formula.toks.push(Tok::Char('*'));
                }
                formula.toks.push(Tok::Open);
                formula.toks.extend(self.argument()?);
                formula.toks.push(Tok::Close);
                return Ok(Flow::Go);
            }
            "hspace" => {
                self.star()?;
                let width = self.word()?;
                if !width.starts_with('-') && !width.starts_with("0") && !width.is_empty() {
                    let quad = self.cs("quad");
                    formula.toks.push(quad);
                }
                return Ok(Flow::Go);
            }
            "mathchoice" => {
                let first = self.argument()?;
                self.skip_arguments("mmm")?;
                self.input.push(first);
                return Ok(Flow::Go);
            }
            // Boxes the paper typeset elsewhere. A display centres one that holds a table.
            "copy" | "box" | "unhbox" | "unhcopy" | "unvbox" | "unvcopy" | "usebox" | "vbox"
            | "vtop" => {
                self.skip_arguments("t")?;
                let toks = self.argument()?;
                if until == Until::DoubleDollar && formula.groups.is_empty() {
                    let mut left = vec![Tok::Par, tok, Tok::Open];
                    left.extend(toks);
                    left.extend([Tok::Close, Tok::Par]);
                    formula.leave(left);
                }
                return Ok(Flow::Go);
            }
            // KaTeX refuses the lengths TeX computes for a raised box.
            "hbox" | "raisebox" => {
                self.skip_arguments(if &*name == "hbox" { "t" } else { "moo" })?;
                let text = self.cs("text");
                self.set_command(text, "text", formula)?;
                return Ok(Flow::Go);
            }
            // How classes stack one sign on another. The first row is the columns' template.
            "halign" | "ialign" => {
                let toks = self.argument()?;
                let rows: Vec<Vec<Tok>> = self.rows(toks);
                let mut out = self.lex("\\begin{smallmatrix}");
                let line = self.cs("\\");
                for row in rows.into_iter().skip(1).filter(|row| !blank(row)) {
                    out.extend(row.into_iter().filter(|tok| *tok != Tok::Dollar));
                    out.push(line);
                }
                out.extend(self.lex("\\end{smallmatrix}"));
                self.input.push(out);
                return Ok(Flow::Go);
            }
            "buildrel" => {
                let over = self.cs("over");
                let mut toks = vec![self.cs("stackrel"), Tok::Open];
                loop {
                    match self.next()? {
                        Tok::Stop => break,
                        tok if tok == over => break,
                        tok => toks.push(tok),
                    }
                }
                toks.push(Tok::Close);
                self.input.push(toks);
                return Ok(Flow::Go);
            }
            // Plain TeX takes the rows as an argument.
            "matrix" | "pmatrix" | "cases" | "eqalign" | "eqalignno" | "leqalignno"
            | "displaylines" => {
                self.skip_spaces()?;
                if self.peek()? == Tok::Open {
                    let environment = match &*name {
                        "matrix" => "matrix",
                        "pmatrix" => "pmatrix",
                        "cases" => "cases",
                        "displaylines" => "gathered",
                        _ => "aligned",
                    };
                    let mut toks = self.lex(&format!("\\begin{{{environment}}}"));
                    toks.extend(self.argument()?);
                    toks.extend(self.lex(&format!("\\end{{{environment}}}")));
                    self.input.push(toks);
                }
                return Ok(Flow::Go);
            }
            _ => {}
        }
        if known(&name) {
            self.set_command(tok, &name, formula)?;
            return Ok(Flow::Go);
        }
        self.structure_in_formula(tok, &name, command, until, formula)
    }
    /// A command the formula keeps, with its text argument tracked.
    fn set_command(&mut self, tok: Tok, name: &str, formula: &mut Formula) -> Result<()> {
        formula.toks.push(tok);
        if accent(name) {
            // `\hat\mathbf x`: TeX reads on, KaTeX wants the braces.
            loop {
                self.skip_spaces()?;
                let next = self.peek()?;
                let Tok::Cs(id) = next else { break };
                self.next()?;
                if self.expand(id)? {
                    continue;
                }
                let takes = self
                    .name(next)
                    .is_some_and(|name| accent(&name) || font(&name) || text(&name));
                if takes {
                    self.skip_spaces()?;
                    if matches!(
                        self.peek()?,
                        Tok::Cs(_) | Tok::Stop | Tok::Close | Tok::Dollar
                    ) {
                        self.input.push([next]);
                        break;
                    }
                    let mut toks = vec![Tok::Open, next, Tok::Open];
                    toks.extend(self.argument()?);
                    toks.extend([Tok::Close, Tok::Close]);
                    self.input.push(toks);
                } else {
                    self.input.push([next]);
                }
                break;
            }
        }
        if text(name) {
            self.skip_spaces()?;
            if self.peek()? == Tok::Open {
                self.next()?;
                self.open_group(formula, Group::Text(false));
            }
        }
        Ok(())
    }

    fn structure_in_formula(
        &mut self,
        tok: Tok,
        name: &str,
        command: Command,
        until: Until,
        formula: &mut Formula,
    ) -> Result<Flow> {
        if self.definition(command)? || self.conditional(command)? {
            return Ok(Flow::Go);
        }
        match command {
            Command::Begin => return self.begin_in_formula(tok, formula),
            Command::End => return self.end_in_formula(tok, until, formula),
            Command::CloseEnvironment => {
                let name = self.word()?;
                if !self.end_groups(formula, &name) {
                    self.close_environment(&name)?;
                }
            }
            Command::MathClose => {
                let found = if name == ")" {
                    Until::Paren
                } else {
                    Until::Bracket
                };
                if formula.in_text() || !formula.groups.is_empty() && until != found {
                    if let Some(Group::Text(open)) = formula
                        .groups
                        .iter_mut()
                        .rev()
                        .find(|group| matches!(group, Group::Text(_)))
                    {
                        if *open {
                            *open = false;
                            formula.toks.push(Tok::Dollar);
                        }
                    }
                } else if until == found {
                    return Ok(Flow::Closed);
                }
            }
            Command::MathOpen { .. } => {
                if let Some(Group::Text(open @ false)) = formula.groups.last_mut() {
                    *open = true;
                    formula.toks.push(Tok::Dollar);
                }
            }
            Command::EnsureMath => {
                let toks = self.argument()?;
                let edge = if formula.in_text() {
                    [Tok::Dollar, Tok::Dollar]
                } else {
                    [Tok::Open, Tok::Close]
                };
                let mut back = vec![edge[0]];
                back.extend(toks);
                back.push(edge[1]);
                self.input.push(back);
            }
            Command::Par if matches!(name, "par" | "endgraf") => {
                self.input.push([Tok::Par]);
            }
            Command::Par => {}
            Command::LineBreak => {
                self.star()?;
                self.row_space()?;
                let line = self.cs("\\");
                formula.toks.push(line);
                if self.peek()? == Tok::Char('[') {
                    formula.toks.extend([Tok::Open, Tok::Close]);
                }
            }
            Command::Heading(_)
            | Command::Item
            | Command::Caption
            | Command::Bibliography
            | Command::PrintBibliography
            | Command::BibItem
            | Command::MakeTitle
            | Command::Appendix => {
                self.input.push([tok]);
                return Ok(Flow::Broken);
            }
            Command::Ref(_) | Command::Cite(_) => {
                let mut toks = vec![tok];
                if self.star()? {
                    toks.push(Tok::Char('*'));
                }
                while let Some(option) = self.optional()? {
                    toks.push(Tok::Char('['));
                    toks.extend(option);
                    toks.push(Tok::Char(']'));
                }
                toks.push(Tok::Open);
                toks.extend(self.argument()?);
                toks.push(Tok::Close);
                let start = formula.toks.len();
                for item in self.inline_of(toks.clone())? {
                    if let Inline::Pending(pending) = item {
                        self.pend(*pending, formula);
                    }
                }
                formula.source.push((start, formula.toks.len(), toks));
            }
            Command::Footnote | Command::Graphics => self.set_aside(tok, formula, true)?,
            Command::FootnoteMark => self.set_aside(tok, formula, false)?,
            Command::Qed | Command::QedHere => formula.leave(vec![tok]),
            Command::Input => self.input_here()?,
            Command::EndInput => self.input.end_file(),
            Command::BeginGroup => self.open_group(formula, Group::Brace),
            Command::EndGroup => {
                if matches!(formula.groups.last(), Some(Group::Brace)) {
                    formula.groups.pop();
                    formula.toks.push(Tok::Close);
                }
            }
            Command::Quantity
            | Command::Number
            | Command::Unit
            | Command::QuantityRange
            | Command::Chemistry => {
                let tex = self.quantity(tok, command)?;
                let toks = self.lex(&tex);
                let text = formula.in_text();
                if text {
                    formula.toks.push(Tok::Dollar);
                }
                formula.toks.extend(toks);
                if text {
                    formula.toks.push(Tok::Dollar);
                }
            }
            Command::Print(shown) => self.literal(formula, shown),
            Command::Accent(mark) => {
                let toks = self.argument()?;
                let text = self.text_of(toks)?;
                let mut chars = text.chars();
                if let Some(base) = chars.next() {
                    let shown = accents::compose(base, mark) + chars.as_str();
                    self.literal(formula, &shown);
                }
            }
            Command::Style(Style::Sup) if !formula.in_text() => formula.toks.push(Tok::Sup),
            Command::Style(Style::Sub) if !formula.in_text() => formula.toks.push(Tok::Sub),
            Command::CounterValue(style) => {
                let name = self.word()?;
                let shown = self.counter_styled(&name, style);
                self.literal(formula, &shown);
            }
            Command::CounterText => {
                let shown = self.counter_text(name.trim_start_matches("the"))?;
                self.literal(formula, &shown);
            }
            Command::Quoted => {
                let mut toks = self.argument()?;
                toks.insert(0, Tok::Char('“'));
                toks.push(Tok::Char('”'));
                self.input.push(toks);
            }
            Command::Href => {
                self.argument()?;
            }
            Command::HyperTarget
            | Command::HyperLink
            | Command::Passage
            | Command::ForeignLanguage => {
                self.skip_arguments("om")?;
            }
            Command::HyperRef | Command::Uppercase | Command::Stacked => {
                self.skip_arguments("oo")?;
            }
            Command::DrawingInline => {
                let toks = self.drawing_tokens(tok)?;
                if name == "xymatrix" {
                    formula.leave(toks);
                }
            }
            Command::Setup(signature) => self.setup(name, signature)?,
            Command::Skip(signature) => self.skip_arguments(signature)?,
            Command::Unknown
                if name.starts_with(|c: char| c.is_ascii_alphabetic()) && !name.contains('@') =>
            {
                formula.toks.push(tok);
            }
            _ => {}
        }
        Ok(Flow::Go)
    }
    fn pend(&mut self, pending: Pending, formula: &mut Formula) {
        let wrapped = !formula.in_text();
        if wrapped {
            let command = self.cs("text");
            formula.toks.extend([command, Tok::Open]);
        }
        let place = self.numbers.in_formulas.len().to_string();
        self.numbers.in_formulas.push(pending);
        formula.toks.push(Tok::Char(REFERENCE));
        formula.toks.extend(place.chars().map(Tok::Char));
        formula.toks.push(Tok::Char(REFERENCE));
        if wrapped {
            formula.toks.push(Tok::Close);
        }
    }

    fn named(&mut self, tok: Tok, name: &str) -> Vec<Tok> {
        let mut toks = vec![tok, Tok::Open];
        toks.extend(name.chars().map(Tok::Char));
        toks.push(Tok::Close);
        toks
    }
    fn begin_in_formula(&mut self, tok: Tok, formula: &mut Formula) -> Result<Flow> {
        let name = self.word()?;
        if let Some(own) = self.environments.get(name.as_str()).cloned() {
            formula.groups.push(Group::Environment(name, None));
            self.call(&own.begin)?;
            return Ok(Flow::Go);
        }
        if environments::drawing(&name) {
            let mut drawing = self.named(tok, &name);
            drawing.extend(self.tokens_to_end(&name)?);
            let end = self.cs("end");
            drawing.extend(self.named(end, &name));
            formula.leave(drawing);
            return Ok(Flow::Go);
        }
        let Some(inner) = inner_environment(&name) else {
            if environments::block_level(&name) {
                let back = self.named(tok, &name);
                self.input.push(back);
                return Ok(Flow::Broken);
            }
            formula.groups.push(Group::Environment(name, None));
            return Ok(Flow::Go);
        };
        self.skip_arguments("o")?;
        let mut begin = format!("\\begin{{{inner}}}");
        match &*name {
            "alignedat" | "alignat" | "tabular*" => self.skip_arguments("m")?,
            _ => {}
        }
        if inner == "array" {
            let specification = self.word()?;
            begin.push_str(&format!("{{{}}}", columns(&specification)));
        }
        if formula.groups.len() >= MAX_GROUPS {
            formula.groups.push(Group::Environment(name, None));
            return Ok(Flow::Go);
        }
        formula.toks.extend(self.lex(&begin));
        formula.groups.push(Group::Environment(name, Some(inner)));
        Ok(Flow::Go)
    }
    fn end_in_formula(&mut self, tok: Tok, until: Until, formula: &mut Formula) -> Result<Flow> {
        let name = self.word()?;
        if self.end_groups(formula, &name) {
            if let Some(own) = self.environments.get(name.as_str()).cloned() {
                let depth = self.input.depth();
                self.input.expand(own.end, depth);
            }
            return Ok(Flow::Go);
        }
        if until == Until::Environment(&name) {
            return Ok(Flow::Closed);
        }
        if self.environments.contains_key(name.as_str()) {
            self.finish_environment(&name)?;
            return Ok(Flow::Go);
        }
        if self.out.is_open(&name) || name == "document" {
            let back = self.named(tok, &name);
            self.input.push(back);
            return Ok(Flow::Broken);
        }
        Ok(Flow::Go)
    }

    /// Commands of well-known packages PaperTok has no other meaning for.
    pub(super) fn expand_known_package(&mut self, id: u32) -> Result<bool> {
        let name = self.names.text(id);
        if name.starts_with("if") && self.package_test(&name)? {
            return Ok(true);
        }
        if &*name == "texorpdfstring" {
            let printed = self.argument()?;
            self.argument()?;
            self.input.push(printed);
            return Ok(true);
        }
        if !self.in_math {
            return Ok(false);
        }
        match &*name {
            "braket" | "ip" | "innerproduct" => {
                let first = self.argument()?;
                self.skip_spaces()?;
                let mut toks = self.lex("\\left\\langle ");
                toks.extend(first);
                if self.peek()? == Tok::Open {
                    toks.extend(self.lex("\\middle|"));
                    toks.extend(self.argument()?);
                }
                toks.extend(self.lex("\\right\\rangle "));
                self.input.push(toks);
                return Ok(true);
            }
            "dv" | "pdv" | "fdv" | "derivative" | "partialderivative" | "odv" => {
                self.derivative(&name)?;
                return Ok(true);
            }
            "dd" | "differential" => {
                let order = self.optional()?;
                let mut toks = self.lex("\\,\\mathrm{d}");
                if let Some(order) = order {
                    toks.extend([Tok::Sup, Tok::Open]);
                    toks.extend(order);
                    toks.push(Tok::Close);
                }
                self.input.push(toks);
                return Ok(true);
            }
            _ => {}
        }
        if self.names.get(id).math {
            return Ok(false);
        }
        let Some((_, count, body)) = PACKAGED.iter().find(|(known, _, _)| *known == &*name) else {
            return Ok(false);
        };
        let toks = self.lex(body);
        let found = macros::Macro::with(*count, None, macros::body(toks));
        if *count > 0 {
            self.star()?;
        }
        self.call(&found)?;
        Ok(true)
    }
    /// physics' `\dv[n]{f}{x}`, `\dv{x}` and `\pdv{f}{x}{y}`.
    fn derivative(&mut self, name: &str) -> Result<()> {
        self.star()?;
        let order = self.optional()?;
        let first = self.argument()?;
        self.skip_spaces()?;
        let second = if self.peek()? == Tok::Open {
            Some(self.argument()?)
        } else {
            None
        };
        self.skip_spaces()?;
        let third = if second.is_some() && name.starts_with('p') && self.peek()? == Tok::Open {
            Some(self.argument()?)
        } else {
            None
        };
        let sign = self.lex(match name {
            "dv" | "derivative" | "odv" => "\\mathrm{d}",
            "fdv" => "\\delta ",
            _ => "\\partial ",
        });
        let (above, below) = match second {
            Some(second) => (first, second),
            None => (Vec::new(), first),
        };
        let raised = |toks: &mut Vec<Tok>| {
            if let Some(order) = &order {
                toks.extend([Tok::Sup, Tok::Open]);
                toks.extend(order);
                toks.push(Tok::Close);
            }
        };
        let mut toks = vec![self.cs("frac"), Tok::Open];
        toks.extend(&sign);
        raised(&mut toks);
        if third.is_some() {
            toks.extend([Tok::Sup, Tok::Char('2')]);
        }
        toks.extend(above);
        toks.extend([Tok::Close, Tok::Open]);
        toks.extend(&sign);
        toks.extend(below);
        raised(&mut toks);
        if let Some(third) = third {
            toks.extend(&sign);
            toks.extend(third);
        }
        toks.push(Tok::Close);
        self.input.push(toks);
        Ok(())
    }

    /// The tokens up to `\end{name}`, as the source has them. The code of the paper's own
    /// environment that began `name` ends it too.
    pub(super) fn tokens_to_end(&mut self, name: &str) -> Result<Vec<Tok>> {
        let mut out = Vec::new();
        let mut depth = 0usize;
        let mut inside: Vec<String> = Vec::new();
        loop {
            let tok = self.next()?;
            if tok == Tok::Stop {
                return Ok(out);
            }
            let command = self.command_of(tok);
            if matches!(command, Some(Command::Begin | Command::End)) && self.peek()? == Tok::Open {
                let found = self.word()?;
                if found == name {
                    if command == Some(Command::Begin) {
                        depth += 1;
                    } else if depth == 0 {
                        return Ok(out);
                    } else {
                        depth -= 1;
                    }
                } else if self.ends_in(&found, name) {
                    if command == Some(Command::Begin) {
                        inside.push(found.clone());
                    } else if let Some(at) = inside.iter().rposition(|own| *own == found) {
                        inside.truncate(at);
                    } else {
                        self.finish_environment(&found)?;
                        continue;
                    }
                }
                out.extend(self.named(tok, &found));
                continue;
            }
            out.push(tok);
        }
    }
}

/// The braced argument at the start of `toks`, and what follows it.
pub(super) fn split_argument(toks: &[Tok]) -> (&[Tok], &[Tok]) {
    if toks.first() != Some(&Tok::Open) {
        return (&[], toks);
    }
    let mut depth = 0usize;
    for (at, tok) in toks.iter().enumerate() {
        match tok {
            Tok::Open => depth += 1,
            Tok::Close => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return (&toks[1..at], &toks[at + 1..]);
                }
            }
            _ => {}
        }
    }
    (&[], toks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn array_columns_keep_what_katex_reads() {
        assert_eq!(columns("@{}l*{3}{c}|p{2cm}@{}"), "lccc|l");
        assert_eq!(columns(">{\\bfseries}r"), "r");
        assert_eq!(columns(""), "c");
        // Repeated columns that show nothing are given up before what follows them.
        let nothing = format!("*{{64}}{{*{{64}}{{*{{64}}{{{}}}}}}}ll", "x".repeat(8));
        assert_eq!(columns(&nothing), "c");
        // What a column's own group holds counts too, and a long specification is still read.
        let hidden = format!("*{{64}}{{*{{64}}{{@{{{}}}}}}}ll", "x".repeat(4000));
        assert_eq!(columns(&hidden), "c");
        let centred = "*{20}{>{\\centering\\arraybackslash}p{1cm}}";
        assert_eq!(columns(centred), "l".repeat(20));
    }

    #[test]
    fn a_formula_reads_as_text() {
        assert_eq!(readable("^{13}\\mathrm{C}"), "13C");
        assert_eq!(readable("\\alpha_{s}\\leq 0.1"), "αs≤ 0.1");
    }
}
