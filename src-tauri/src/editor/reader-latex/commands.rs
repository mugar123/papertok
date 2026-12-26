//! What each LaTeX command means to the Reader. A command absent from this table is dropped
//! and the text of its arguments stays, because the braces around them only group.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Style {
    Em,
    Strong,
    Sup,
    Sub,
    Code,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RefKind {
    Number,
    Equation,
    Auto,
    Clever { capital: bool },
    Page,
    Name,
    Panel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CiteKind {
    /// `\cite`, whose form the bibliography style decides.
    Plain,
    Parenthetical,
    Textual,
    /// No brackets: `\citealp`, `\citenum`.
    Bare,
    BareTextual,
    Author,
    Year,
    YearParenthetical,
    Superscript,
    Footnote,
    Title,
    /// The short name `\defcitealias` gives a work.
    Alias,
    AliasParenthetical,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum If {
    True,
    False,
    Math,
    Same,
    Number,
    Defined,
    NameDefined,
    /// A conditional PaperTok cannot decide. TeX takes the other branch when it is false.
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Command {
    Unknown,
    /// Shows nothing. The signature lists the arguments it reads: `*` a star, `o` brackets,
    /// `m` one argument, `p` parentheses, `d` a dimension after an optional `=`, `t` the
    /// size of a box and `c` the character `\catcode` changes.
    Skip(&'static str),
    /// Like `Skip`, and a drawing needs it in its preamble.
    Setup(&'static str),
    Print(&'static str),
    Style(Style),
    Switch(Style),
    /// A combining accent over its argument.
    Accent(char),

    /// `\newcommand`, `\renewcommand` and their kin.
    Define,
    /// `\providecommand`, which leaves a known command alone.
    DefineMissing,
    /// `\def`, `\edef`, `\gdef` and `\xdef` (and `\let` / `\glet`), with `global` outliving
    /// the group they stand in and `expanded` expanding the body when defined.
    Def {
        global: bool,
        expanded: bool,
    },
    Let {
        global: bool,
    },
    /// `\global`, before a definition.
    Global,
    DefineByParameters,
    MathOperator,
    PairedDelimiter,
    NewEnvironment,
    /// `\lstnewenvironment` and its kin: an environment that holds code. `after` are the
    /// arguments that follow its name and theirs.
    NewListing {
        minted: bool,
        after: &'static str,
    },
    NewTheorem,
    NewIf,
    NewCounter,
    /// `\newdimen`, `\newlength`, `\newcount`.
    NewLength,
    SetBox,
    SaveBox,
    UseBox,
    /// `\halign`.
    Rows,
    NumberWithin,
    NumberWithout,
    SetCounter,
    AddToCounter,
    StepCounter,
    CounterValue(char),
    CounterText,
    SetToggle(bool),
    CrefName {
        capital: bool,
    },
    SetCiteStyle,
    SetMinted,

    If(If),
    Else,
    Fi,
    IfThenElse,
    IfToggle,
    IfEmpty,
    IfMarker(char),
    CsName,
    EndCsName,
    ExpandAfter,
    AtLetter(bool),

    DocumentClass,
    UsePackage,
    PassOptions,
    GraphicsPath,
    Input,
    Include,
    IncludeOnly,
    Import {
        relative: bool,
    },
    Subfile,
    EndInput,
    ListingFile,

    Begin,
    End,
    /// Ends the scope of one of the paper's own environments, once its code has run.
    CloseEnvironment,
    BeginGroup,
    EndGroup,
    Heading(u8),
    Appendix,
    Par,
    LineBreak,
    Item,
    Caption,
    CaptionOf,
    ContinuedFloat,
    Subfloat,
    Graphics,
    DrawingInline,
    TableNote,

    Title,
    Author,
    Affiliation,
    AffiliationWithKey,
    AuthorBlock,
    Abstract,
    MakeTitle,
    Acknowledgments,
    Statement(&'static str),
    Bracketed,

    Label,
    Ref(RefKind),
    HyperRef,
    Cite(CiteKind),
    NoCite,
    CiteAlias,
    HyperTarget,
    HyperLink,
    Href,
    Url,
    Footnote,
    FootnoteMark,
    FootnoteText,

    Bibliography,
    BibliographyFile,
    PrintBibliography,
    BibliographyStyle,
    BibItem,
    NewBlock,
    BibInfo,
    BibHref,

    MathOpen {
        display: bool,
    },
    MathClose,
    EnsureMath,
    Verb,
    Passage,
    ForeignLanguage,
    MainLanguage,
    Qed,
    QedHere,
    XSpace,
    Quantity,
    Number,
    Unit,
    QuantityRange,
    Chemistry,
    Uppercase,
    Quoted,
    Stacked,
    Diagonal,
    Symbol,
    Algorithm(&'static str),
}

/// Commands a paper may not redefine for the converter: their meaning is the document's
/// structure, which a redefinition only restyles.
pub(super) fn structural(command: Command) -> bool {
    use Command as C;
    !matches!(
        command,
        C::Unknown
            | C::Print(_)
            | C::Style(_)
            | C::Switch(_)
            | C::Accent(_)
            | C::Skip(_)
            | C::Ref(RefKind::Equation | RefKind::Auto | RefKind::Clever { .. })
            | C::Qed
            | C::XSpace
            | C::Quantity
            | C::Number
            | C::Unit
            | C::Uppercase
            | C::Quoted
            | C::Diagonal
            | C::Symbol
            | C::UseBox
            | C::Statement(_)
            | C::Algorithm(_)
            | C::Affiliation
            | C::AffiliationWithKey
            | C::Chemistry
            | C::Stacked
            | C::ForeignLanguage
            | C::AuthorBlock
            | C::Bracketed
            | C::TableNote
            | C::NewBlock
            | C::HyperRef
            | C::ListingFile
            | C::IfEmpty
            | C::CounterText
    )
}

pub(super) fn command(name: &str) -> Command {
    use Command as C;
    use Command::{Print, Skip, Statement};
    match name {
        // Definitions.
        "newcommand"
        | "renewcommand"
        | "DeclareRobustCommand"
        | "newrobustcmd"
        | "renewrobustcmd" => C::Define,
        "providecommand" | "providerobustcmd" => C::DefineMissing,
        "def" => C::Def {
            global: false,
            expanded: false,
        },
        "edef" => C::Def {
            global: false,
            expanded: true,
        },
        "gdef" => C::Def {
            global: true,
            expanded: false,
        },
        "xdef" => C::Def {
            global: true,
            expanded: true,
        },
        "let" => C::Let { global: false },
        "glet" => C::Let { global: true },
        "global" => C::Global,
        "NewDocumentCommand"
        | "RenewDocumentCommand"
        | "DeclareDocumentCommand"
        | "ProvideDocumentCommand" => C::DefineByParameters,
        "DeclareMathOperator" => C::MathOperator,
        "DeclarePairedDelimiter" => C::PairedDelimiter,
        "newenvironment" | "renewenvironment" | "provideenvironment" => C::NewEnvironment,
        "lstnewenvironment" | "DefineVerbatimEnvironment" => C::NewListing {
            minted: false,
            after: "mm",
        },
        "newtcblisting" | "renewtcblisting" => C::NewListing {
            minted: false,
            after: "m",
        },
        "newminted" => C::NewListing {
            minted: true,
            after: "m",
        },
        "newtheorem" | "spnewtheorem" | "declaretheorem" | "newproclaim" => C::NewTheorem,
        "newif" => C::NewIf,
        "newbool" | "newtoggle" | "providebool" | "providetoggle" => Skip("m"),
        "newcounter" => C::NewCounter,
        "newdimen" | "newskip" | "newcount" | "newlength" | "newmuskip" => C::NewLength,
        "setbox" => C::SetBox,
        "sbox" | "savebox" => C::SaveBox,
        "copy" | "box" | "unhbox" | "unhcopy" | "unvbox" | "unvcopy" | "usebox" => C::UseBox,
        "halign" | "ialign" => C::Rows,
        "catcode" | "lccode" | "uccode" | "sfcode" | "mathcode" => Skip("c"),
        "pushQED" => Skip("m"),
        "popQED" | "omit" => Skip(""),
        "setlength" | "addtolength" => C::Setup("mm"),
        "numberwithin" | "counterwithin" => C::NumberWithin,
        "counterwithout" => C::NumberWithout,
        "setcounter" => C::SetCounter,
        "addtocounter" => C::AddToCounter,
        "stepcounter" | "refstepcounter" => C::StepCounter,
        "arabic" => C::CounterValue('1'),
        "roman" => C::CounterValue('i'),
        "Roman" => C::CounterValue('I'),
        "alph" => C::CounterValue('a'),
        "Alph" => C::CounterValue('A'),
        "fnsymbol" => C::CounterValue('*'),
        "thesection" | "thesubsection" | "thesubsubsection" | "theparagraph" | "thechapter"
        | "theequation" | "thefigure" | "thetable" | "thefootnote" | "thepart" | "thealgorithm"
        | "theparentequation" | "thesubequation" => C::CounterText,
        "booltrue" | "toggletrue" => C::SetToggle(true),
        "boolfalse" | "togglefalse" => C::SetToggle(false),
        "crefname" => C::CrefName { capital: false },
        "Crefname" => C::CrefName { capital: true },
        "setcitestyle" | "bibpunct" => C::SetCiteStyle,
        "setminted" => C::SetMinted,

        // Conditionals.
        "iftrue" => C::If(If::True),
        "iffalse" => C::If(If::False),
        "ifmmode" => C::If(If::Math),
        "ifx" => C::If(If::Same),
        "ifnum" => C::If(If::Number),
        "ifdefined" => C::If(If::Defined),
        "ifcsname" => C::If(If::NameDefined),
        "if"
        | "ifcat"
        | "ifdim"
        | "ifodd"
        | "ifvmode"
        | "ifhmode"
        | "ifinner"
        | "ifvoid"
        | "ifhbox"
        | "ifvbox"
        | "ifeof"
        | "ifcase"
        | "iftwocolumn"
        | "iftwoside"
        | "ifpdf"
        | "ifxetex"
        | "ifluatex"
        | "ifCLASSOPTIONcompsoc"
        | "ifCLASSINFOpdf"
        | "ifCLASSOPTIONcaptionsoff"
        | "ifCLASSOPTIONonecolumn"
        | "ifCLASSOPTIONtwocolumn"
        | "ifCLASSOPTIONdraftcls"
        | "ifCLASSOPTIONpeerreview"
        | "ifarxiv" => C::If(If::Unknown),
        "else" => C::Else,
        "fi" => C::Fi,
        "ifthenelse" => C::IfThenElse,
        "iftoggle" | "ifbool" => C::IfToggle,
        "ifstrempty" | "ifblank" => C::IfEmpty,
        "IfNoValueTF" => C::IfMarker('n'),
        "IfValueTF" => C::IfMarker('v'),
        "IfBooleanTF" => C::IfMarker('b'),
        "csname" => C::CsName,
        "endcsname" => C::EndCsName,
        "expandafter" => C::ExpandAfter,
        "makeatletter" => C::AtLetter(true),
        "makeatother" => C::AtLetter(false),

        // Files.
        "documentclass" | "documentstyle" | "LoadClass" | "LoadClassWithOptions" => {
            C::DocumentClass
        }
        "usepackage" | "RequirePackage" | "RequirePackageWithOptions" => C::UsePackage,
        "PassOptionsToPackage" => C::PassOptions,
        "graphicspath" => C::GraphicsPath,
        "input" | "@input" | "InputIfFileExists" => C::Input,
        "include" => C::Include,
        "includeonly" => C::IncludeOnly,
        "import" | "inputfrom" | "includefrom" => C::Import { relative: false },
        "subimport" | "subinputfrom" | "subincludefrom" => C::Import { relative: true },
        "subfile" | "subfileinclude" | "includestandalone" => C::Subfile,
        "endinput" => C::EndInput,
        "lstinputlisting" | "verbatiminput" | "inputminted" | "VerbatimInput" => C::ListingFile,

        // Structure.
        "begin" => C::Begin,
        "end" => C::End,
        " close" => C::CloseEnvironment,
        "begingroup" | "bgroup" => C::BeginGroup,
        "endgroup" | "egroup" => C::EndGroup,
        "part" | "chapter" => C::Heading(1),
        "section" => C::Heading(2),
        "subsection" => C::Heading(3),
        "subsubsection" => C::Heading(4),
        "paragraph" => C::Heading(5),
        "subparagraph" => C::Heading(6),
        "appendix" | "appendices" => C::Appendix,
        "par" | "endgraf" | "smallskip" | "medskip" | "bigskip" | "newpage" | "clearpage"
        | "cleardoublepage" | "pagebreak" | "filbreak" => C::Par,
        "\\" | "newline" | "linebreak" | "tabularnewline" | "cr" | "crcr" => C::LineBreak,
        "item" => C::Item,
        "caption" | "subcaption" | "tablecaption" | "figcaption" | "tcaption" | "tbl" => C::Caption,
        "captionof" => C::CaptionOf,
        "ContinuedFloat" => C::ContinuedFloat,
        "subfloat" | "subfigure" | "subcaptionbox" | "subtable" => C::Subfloat,
        "includegraphics" | "ReaderPDF" | "epsfbox" | "plotone" | "plottwo" | "epsffile"
        | "includesvg" | "includepdf" | "psfig" | "epsfig" => C::Graphics,
        "tikz" | "xymatrix" => C::DrawingInline,
        "tablenotetext" => C::TableNote,
        "PackageError" | "ClassError" => Skip("mmm"),
        "PackageWarning" | "ClassWarning" | "PackageInfo" | "ClassInfo" => Skip("mm"),
        "errmessage" => Skip("m"),

        // Title page.
        "title" | "icmltitle" => C::Title,
        "affiliation" | "affil" | "address" | "institute" | "institution" => C::Affiliation,
        "icmlaffiliation" => C::AffiliationWithKey,
        "IEEEauthorblockA" => C::AuthorBlock,
        "abstract" => C::Abstract,
        "maketitle" | "IEEEpeerreviewmaketitle" => C::MakeTitle,
        "author" => C::Author,
        "date"
        | "email"
        | "ead"
        | "thanks"
        | "keywords"
        | "pacs"
        | "preprint"
        | "homepage"
        | "collaboration"
        | "orcid"
        | "orcidlink"
        | "titlerunning"
        | "authorrunning"
        | "shorttitle"
        | "shortauthors"
        | "shortauthor"
        | "icmltitlerunning"
        | "icmlkeywords"
        | "submitjournal"
        | "journal"
        | "received"
        | "revised"
        | "accepted"
        | "published"
        | "altaffiliation"
        | "altaffilmark"
        | "correspondingauthor"
        | "affilnum"
        | "subtitle"
        | "subjclass"
        | "dedicatory"
        | "curraddr"
        | "urladdr"
        | "authornote"
        | "authornotemark"
        | "dates"
        | "offprints"
        | "reportnumber"
        | "DOI"
        | "doublespace"
        | "toctitle"
        | "tocauthor"
        | "fnmsep"
        | "journalname"
        | "volnopage"
        | "PACS" => Skip("*om"),
        "icmlauthor" | "icmlcorrespondingauthor" | "altaffiltext" => Skip("omm"),
        "tnotetext" | "fntext" | "cortext" | "tnoteref" | "fnref" | "corref" => Skip("om"),
        "cormark" | "fnmark" | "tnotemark" => Skip("o"),
        "printAffiliationsAndNotice" => Skip("m"),
        "icmlsetsymbol" => Skip("mm"),
        "icmlEqualContribution" | "maketitlesupplementary" => Skip(""),
        "acknowledgments" | "acknowledgements" | "acknowledgment" | "acknowledgement" | "ack" => {
            C::Acknowledgments
        }
        "software" => Statement("Software:"),
        "facility" | "facilities" => Statement("Facilities:"),
        "twocolumn" => C::Bracketed,

        // References.
        "label" => C::Label,
        "ref" | "thmref" | "vref" => C::Ref(RefKind::Number),
        "eqref" => C::Ref(RefKind::Equation),
        "autoref" => C::Ref(RefKind::Auto),
        "cref" | "labelcref" => C::Ref(RefKind::Clever { capital: false }),
        "Cref" => C::Ref(RefKind::Clever { capital: true }),
        "pageref" => C::Ref(RefKind::Page),
        "nameref" => C::Ref(RefKind::Name),
        "subref" => C::Ref(RefKind::Panel),
        "hyperref" => C::HyperRef,
        "cite" | "Cite" | "citen" | "shortcite" => C::Cite(CiteKind::Plain),
        "citep" | "Citep" | "parencite" | "Parencite" | "autocite" | "Autocite" | "parencites"
        | "autocites" | "citetext" => C::Cite(CiteKind::Parenthetical),
        "citet" | "Citet" | "textcite" | "Textcite" | "citeA" | "citeasnoun" | "textcites"
        | "citeN" => C::Cite(CiteKind::Textual),
        "citealp" | "Citealp" | "citenum" | "onlinecite" | "citeNP" => C::Cite(CiteKind::Bare),
        "citealt" | "Citealt" => C::Cite(CiteKind::BareTextual),
        "citeauthor" | "Citeauthor" | "citefullauthor" => C::Cite(CiteKind::Author),
        "citeyear" | "citedate" => C::Cite(CiteKind::Year),
        "citeyearpar" => C::Cite(CiteKind::YearParenthetical),
        "supercite" | "textsupercite" => C::Cite(CiteKind::Superscript),
        "footcite" | "footfullcite" => C::Cite(CiteKind::Footnote),
        "citetitle" => C::Cite(CiteKind::Title),
        "citetalias" => C::Cite(CiteKind::Alias),
        "citepalias" => C::Cite(CiteKind::AliasParenthetical),
        "defcitealias" => C::CiteAlias,
        "nocite" => C::NoCite,
        "hypertarget" => C::HyperTarget,
        "hyperlink" => C::HyperLink,
        "href" => C::Href,
        "url" | "nolinkurl" | "path" => C::Url,
        "footnote" | "endnote" | "tablefootnote" => C::Footnote,
        "footnotemark" => C::FootnoteMark,
        "footnotetext" => C::FootnoteText,

        // Bibliography.
        "bibliography" => C::Bibliography,
        "addbibresource" => C::BibliographyFile,
        "printbibliography" | "printreferences" => C::PrintBibliography,
        "bibliographystyle" => C::BibliographyStyle,
        "bibitem" => C::BibItem,
        "newblock" => C::NewBlock,
        "bibinfo" => C::BibInfo,
        "href@noop" | "@noop" => Skip("m"),
        "bibfield" => Skip("m"),
        "BibitemShut"
        | "bibAnnoteFile"
        | "BIBdecl"
        | "BIBentrySTDinterwordspacing"
        | "BIBentryALTinterwordspacing" => {
            if name == "BibitemShut" {
                Skip("m")
            } else {
                Skip("")
            }
        }
        "Eprint" => C::BibHref,
        "doibase" => Print("https://doi.org/"),
        "bibnamedelima" | "bibnamedelimb" | "bibnamedelimc" | "bibnamedelimd" | "bibnamedelimi" => {
            Print("\u{a0}")
        }
        "bibinitperiod" => Print("."),
        "bibinitdelim" => Print("\u{a0}"),
        "bibinithyphendelim" => Print("-"),

        // Mathematics.
        "(" => C::MathOpen { display: false },
        "[" => C::MathOpen { display: true },
        ")" | "]" => C::MathClose,
        "ensuremath" => C::EnsureMath,

        // Text.
        "verb" | "lstinline" | "mintinline" | "Verb" => C::Verb,
        "PaperTokPassage" => C::Passage,
        "foreignlanguage" | "textlang" => C::ForeignLanguage,
        "setmainlanguage" | "setdefaultlanguage" => C::MainLanguage,
        "qed" => C::Qed,
        "qedhere" => C::QedHere,
        "xspace" => C::XSpace,
        "SI" => C::Quantity,
        "qty" => C::Quantity,
        "num" | "ang" | "numrange" => C::Number,
        "si" | "unit" => C::Unit,
        "SIrange" | "qtyrange" => C::QuantityRange,
        "ce" | "cf@ce" => C::Chemistry,
        "MakeUppercase" | "uppercase" => C::Uppercase,
        "enquote" => C::Quoted,
        "shortstack" | "makecell" | "thead" | "specialcell" => C::Stacked,
        "diagbox" | "backslashbox" | "slashbox" => C::Diagonal,
        "ding" => C::Symbol,
        "emph" | "textit" | "textsl" | "mathit" => C::Style(Style::Em),
        "textbf" | "mathbf" => C::Style(Style::Strong),
        "texttt" => C::Style(Style::Code),
        "textsuperscript" | "tablenotemark" | "tnote" | "tmark" => C::Style(Style::Sup),
        "textsubscript" => C::Style(Style::Sub),
        "bf" | "bfseries" | "boldmath" => C::Switch(Style::Strong),
        "it" | "itshape" | "sl" | "slshape" | "em" => C::Switch(Style::Em),
        "tt" | "ttfamily" => C::Switch(Style::Code),
        "'" => C::Accent('\u{301}'),
        "`" => C::Accent('\u{300}'),
        "^" => C::Accent('\u{302}'),
        "\"" => C::Accent('\u{308}'),
        "~" => C::Accent('\u{303}'),
        "=" => C::Accent('\u{304}'),
        "." => C::Accent('\u{307}'),
        "u" => C::Accent('\u{306}'),
        "v" => C::Accent('\u{30c}'),
        "H" => C::Accent('\u{30b}'),
        "c" => C::Accent('\u{327}'),
        "k" => C::Accent('\u{328}'),
        "r" => C::Accent('\u{30a}'),
        "b" => C::Accent('\u{331}'),
        "d" => C::Accent('\u{323}'),
        "t" => C::Accent('\u{361}'),
        "ss" => Print("ß"),
        "SS" => Print("SS"),
        "ae" => Print("æ"),
        "AE" => Print("Æ"),
        "oe" => Print("œ"),
        "OE" => Print("Œ"),
        "aa" => Print("å"),
        "AA" => Print("Å"),
        "o" => Print("ø"),
        "O" => Print("Ø"),
        "l" => Print("ł"),
        "L" => Print("Ł"),
        "i" => Print("ı"),
        "j" => Print("ȷ"),
        "dh" => Print("ð"),
        "DH" => Print("Ð"),
        "th" => Print("þ"),
        "TH" => Print("Þ"),
        "dj" => Print("đ"),
        "DJ" => Print("Đ"),
        "ng" => Print("ŋ"),
        "%" => Print("%"),
        "&" => Print("&"),
        "$" | "textdollar" => Print("$"),
        "#" => Print("#"),
        "_" | "textunderscore" => Print("_"),
        "{" | "textbraceleft" | "lbrace" => Print("{"),
        "}" | "textbraceright" | "rbrace" => Print("}"),
        " " | "space" | "enspace" | "enskip" | "nobreakspace" => Print(" "),
        "quad" | "qquad" => Print("\u{2003}"),
        "," | "thinspace" | ";" | ":" | ">" => Print("\u{202f}"),
        "ldots" | "dots" | "textellipsis" | "dotsc" | "dotsb" | "cdots" => Print("…"),
        "textbackslash" | "backslash" => Print("\\"),
        "textasciitilde" => Print("~"),
        "textasciicircum" => Print("^"),
        "textless" => Print("<"),
        "textgreater" => Print(">"),
        "textbar" => Print("|"),
        "textemdash" => Print("—"),
        "textendash" => Print("–"),
        "textquoteleft" | "lq" => Print("‘"),
        "textquoteright" | "rq" => Print("’"),
        "textquotesingle" => Print("'"),
        "textquotedblleft" => Print("“"),
        "textquotedblright" => Print("”"),
        "textquotedbl" => Print("\""),
        "quotedblbase" | "glqq" => Print("„"),
        "grqq" => Print("“"),
        "quotesinglbase" => Print("‚"),
        "guillemotleft" | "guillemetleft" | "flqq" | "og" => Print("«"),
        "guillemotright" | "guillemetright" | "frqq" | "fg" => Print("»"),
        "textbullet" | "labelitemi" => Print("•"),
        "textperiodcentered" | "textcdot" => Print("·"),
        "textdegree" | "degree" | "arcdeg" | "degr" | "fdg" => Print("°"),
        "fatsemi" => Print("⨟"),
        "arcmin" | "farcm" => Print("′"),
        "arcsec" | "farcs" => Print("″"),
        "textmu" | "micro" => Print("µ"),
        "texttimes" => Print("×"),
        "textpm" => Print("±"),
        "texttrademark" => Print("™"),
        "textregistered" => Print("®"),
        "textcopyright" | "copyright" => Print("©"),
        "textdagger" | "dag" | "dagger" => Print("†"),
        "textdaggerdbl" | "ddag" | "ddagger" => Print("‡"),
        "textasteriskcentered" => Print("∗"),
        "textordfeminine" => Print("ª"),
        "textordmasculine" => Print("º"),
        "S" | "textsection" => Print("§"),
        "P" | "textparagraph" => Print("¶"),
        "pounds" | "textsterling" => Print("£"),
        "euro" | "texteuro" | "EUR" => Print("€"),
        "textyen" => Print("¥"),
        "textcent" => Print("¢"),
        "textexclamdown" => Print("¡"),
        "textquestiondown" => Print("¿"),
        "textrightarrow" => Print("→"),
        "textleftarrow" => Print("←"),
        "textonehalf" => Print("½"),
        "textnumero" => Print("№"),
        "checkmark" | "cmark" => Print("✓"),
        "xmark" => Print("✗"),
        "TeX" => Print("TeX"),
        "LaTeX" => Print("LaTeX"),
        "LaTeXe" => Print("LaTeX2ε"),
        "BibTeX" => Print("BibTeX"),
        "nodata" => Print("…"),
        "slash" => Print("/"),
        "hfill" | "hfil" | "dotfill" | "hrulefill" | "hss" => Print(" "),
        "today" => Skip(""),
        "etal" => Print("et al."),

        // Drawings keep these for their own preamble.
        "usetikzlibrary" | "usepgfplotslibrary" | "pgfplotsset" | "tikzset" | "usepgflibrary"
        | "ctikzset" | "usegdlibrary" | "pgfkeys" | "pgfdeclarelayer" | "pgfsetlayers"
        | "tikzfeynmanset" | "tikzcdset" => C::Setup("m"),
        "definecolor" => C::Setup("mmm"),
        "colorlet" => C::Setup("mm"),
        "tikzstyle" => C::Setup("ms"),

        // Layout.
        "vspace" | "hspace" | "addvspace" | "enlargethispage" => Skip("*m"),
        "vskip"
        | "hskip"
        | "vglue"
        | "hglue"
        | "kern"
        | "mskip"
        | "mkern"
        | "parindent"
        | "parskip"
        | "textwidth"
        | "textheight"
        | "topmargin"
        | "oddsidemargin"
        | "evensidemargin"
        | "baselineskip"
        | "columnsep"
        | "tabcolsep"
        | "arraycolsep"
        | "abovedisplayskip"
        | "belowdisplayskip"
        | "abovedisplayshortskip"
        | "belowdisplayshortskip"
        | "hsize"
        | "vsize"
        | "hoffset"
        | "voffset"
        | "itemsep"
        | "parsep"
        | "topsep"
        | "partopsep"
        | "leftmargin"
        | "rightmargin"
        | "leftskip"
        | "rightskip"
        | "footskip"
        | "headheight"
        | "headsep"
        | "abovecaptionskip"
        | "belowcaptionskip"
        | "floatsep"
        | "textfloatsep"
        | "intextsep"
        | "dbltextfloatsep"
        | "dblfloatsep"
        | "marginparwidth"
        | "marginparsep"
        | "fboxsep"
        | "fboxrule"
        | "columnwidth"
        | "linewidth"
        | "lineskip"
        | "lineskiplimit"
        | "emergencystretch"
        | "hangindent"
        | "jot"
        | "unitlength"
        | "paperwidth"
        | "paperheight"
        | "footnotesep"
        | "topskip"
        | "maxdepth"
        | "itemindent"
        | "labelsep"
        | "labelwidth"
        | "listparindent"
        | "baselinestretch"
        | "arraystretch" => Skip("d"),
        "hbox" | "vbox" | "vtop" | "vcenter" => Skip("t"),
        "openup" | "lastskip" => Skip("d"),
        "raise" | "lower" | "moveleft" | "moveright" => Skip("d"),
        "wd" | "ht" | "dp" => Skip("md"),
        "tolerance"
        | "hbadness"
        | "vbadness"
        | "hfuzz"
        | "vfuzz"
        | "penalty"
        | "clubpenalty"
        | "widowpenalty"
        | "interlinepenalty"
        | "hyphenpenalty"
        | "exhyphenpenalty"
        | "brokenpenalty"
        | "displaywidowpenalty"
        | "predisplaypenalty"
        | "postdisplaypenalty"
        | "binoppenalty"
        | "relpenalty"
        | "pdfoutput"
        | "pdfminorversion"
        | "pdfsuppresswarningpagegroup"
        | "looseness"
        | "hangafter"
        | "showboxdepth"
        | "showboxbreadth"
        | "count"
        | "interfootnotelinepenalty"
        | "pdfcompresslevel" => Skip("d"),
        "settowidth"
        | "settoheight"
        | "settodepth"
        | "fontsize"
        | "AtBeginEnvironment"
        | "AtEndEnvironment"
        | "PassOptionsToClass"
        | "newcolumntype"
        | "titlespacing"
        | "DeclareGraphicsRule"
        | "SetKwInOut"
        | "SetKwInput"
        | "SetKw"
        | "SetKwData"
        | "SetKwFunction"
        | "DeclareUnicodeCharacter"
        | "algnewcommand"
        | "algrenewcommand"
        | "markboth"
        | "DeclareSIUnit"
        | "SetMathAlphabet"
        | "newlist"
        | "DeclareFieldFormat"
        | "lstdefinelanguage" => Skip("*omm"),
        "setenumerate" | "setitemize" => Skip("o*m"),
        "restylefloat" => Skip("*m"),
        "patchcmd" | "titleformat" | "DeclareMathSymbol" | "DeclareFontShape"
        | "DeclareSymbolFont" | "xpatchcmd" => Skip("*mmmm"),
        "apptocmd" | "pretocmd" => Skip("mmmm"),
        "setlist"
        | "captionsetup"
        | "geometry"
        | "hypersetup"
        | "pagestyle"
        | "thispagestyle"
        | "pagenumbering"
        | "linespread"
        | "selectlanguage"
        | "index"
        | "glossary"
        | "markright"
        | "phantom"
        | "hphantom"
        | "vphantom"
        | "phantomsection"
        | "typeout"
        | "message"
        | "hyphenation"
        | "newsavebox"
        | "newbox"
        | "allowdisplaybreaks"
        | "lstset"
        | "sisetup"
        | "DeclareGraphicsExtensions"
        | "listoffigures"
        | "listoftables"
        | "tableofcontents"
        | "fancyhead"
        | "fancyfoot"
        | "fancyhf"
        | "lhead"
        | "rhead"
        | "chead"
        | "lfoot"
        | "cfoot"
        | "rfoot"
        | "soulregister"
        | "sethlcolor"
        | "theoremstyle"
        | "newtheoremstyle"
        | "mathtoolsset"
        | "urlstyle"
        | "urldef"
        | "usefonttheme"
        | "Urlmuskip"
        | "tablewidth"
        | "tabletypesize"
        | "tablenum"
        | "tablecolumns"
        | "rotate"
        | "rowcolor"
        | "cellcolor"
        | "columncolor"
        | "arrayrulecolor"
        | "color"
        | "pagecolor"
        | "todo"
        | "marginpar"
        | "marginnote"
        | "vadjust"
        | "special"
        | "write18"
        | "pdfinfo"
        | "pdfbookmark"
        | "bookmarksetup"
        | "noalign"
        | "fontfamily"
        | "fontseries"
        | "fontshape"
        | "fontencoding"
        | "numberofauthors"
        | "conferenceinfo"
        | "CopyrightYear"
        | "crdata"
        | "copyrightyear"
        | "acmYear"
        | "acmDOI"
        | "acmConference"
        | "acmBooktitle"
        | "acmPrice"
        | "acmISBN"
        | "acmJournal"
        | "acmVolume"
        | "acmNumber"
        | "acmArticle"
        | "acmMonth"
        | "setcopyright"
        | "acmSubmissionID"
        | "ccsdesc"
        | "authorsaddresses"
        | "settopmatter"
        | "citestyle"
        | "pubyear"
        | "pagerange"
        | "lstdefinestyle"
        | "newfloat"
        | "floatstyle"
        | "floatname"
        | "biboptions"
        | "DeclareBibliographyCategory"
        | "defbibheading"
        | "externaldocument"
        | "minitoc" => Skip(skipped_arguments(name)),
        "xymatrixrowsep" | "xymatrixcolsep" => Skip("m"),
        "addcontentsline" => Skip("mmm"),
        "addtocontents" => Skip("mm"),
        // `\color` names a colour; its text follows.
        "textcolor" | "colorbox" | "scalebox" | "raisebox" => {
            Skip(if name == "raisebox" { "moo" } else { "om" })
        }
        "resizebox" => Skip("*mm"),
        "rotatebox" => Skip("om"),
        "adjustbox" => Skip("om"),
        "fcolorbox" => Skip("omm"),
        "parbox" => Skip("ooom"),
        "makebox" | "framebox" => Skip("poo"),
        "rule" => Skip("omm"),
        "multicolumn" => Skip("mm"),
        "multirow" => Skip("ommo"),
        "cline" | "cmidrule" => Skip("opm"),
        "hline" | "toprule" | "midrule" | "bottomrule" | "Xhline" | "hhline" | "addlinespace"
        | "specialrule" | "colrule" | "tableline" => Skip(match name {
            "Xhline" | "hhline" => "m",
            "specialrule" => "mmm",
            _ => "o",
        }),

        // Algorithms, as algorithmic, algpseudocode and algorithm2e write them.
        "State" | "STATE" | "Statex" => C::Algorithm("line"),
        "Require" | "REQUIRE" => C::Algorithm("Require:"),
        "Ensure" | "ENSURE" => C::Algorithm("Ensure:"),
        "Input" | "INPUT" | "KwIn" => C::Algorithm("Input:"),
        "Output" | "OUTPUT" | "KwOut" => C::Algorithm("Output:"),
        "KwData" => C::Algorithm("Data:"),
        "KwResult" => C::Algorithm("Result:"),
        "Return" | "RETURN" | "KwRet" => C::Algorithm("return"),
        "If" | "IF" | "uIf" | "lIf" => C::Algorithm("if"),
        "eIf" => C::Algorithm("if else"),
        "ElsIf" | "ELSIF" | "ElseIf" | "ELSEIF" | "uElseIf" | "lElseIf" => C::Algorithm("else if"),
        "Else" | "ELSE" | "uElse" | "lElse" => C::Algorithm("else"),
        "EndIf" | "ENDIF" => C::Algorithm("end if"),
        "For" | "FOR" | "lFor" => C::Algorithm("for"),
        "ForAll" | "FORALL" | "ForEach" | "lForEach" => C::Algorithm("for all"),
        "EndFor" | "ENDFOR" => C::Algorithm("end for"),
        "While" | "WHILE" | "lWhile" => C::Algorithm("while"),
        "EndWhile" | "ENDWHILE" => C::Algorithm("end while"),
        "Repeat" | "REPEAT" => C::Algorithm("repeat"),
        "Until" | "UNTIL" => C::Algorithm("until"),
        "Loop" | "LOOP" => C::Algorithm("loop"),
        "EndLoop" | "ENDLOOP" => C::Algorithm("end loop"),
        "Function" => C::Algorithm("function"),
        "EndFunction" => C::Algorithm("end function"),
        "Procedure" => C::Algorithm("procedure"),
        "EndProcedure" => C::Algorithm("end procedure"),
        "Comment" | "COMMENT" | "tcp" | "tcc" => C::Algorithm("comment"),
        "Call" => C::Algorithm("call"),

        // Commands without arguments whose brackets, if any, are text.
        "noindent"
        | "indent"
        | "centering"
        | "raggedright"
        | "raggedleft"
        | "flushbottom"
        | "raggedbottom"
        | "sloppy"
        | "fussy"
        | "normalsize"
        | "small"
        | "footnotesize"
        | "scriptsize"
        | "tiny"
        | "large"
        | "Large"
        | "LARGE"
        | "huge"
        | "Huge"
        | "normalfont"
        | "rm"
        | "rmfamily"
        | "sf"
        | "sffamily"
        | "sc"
        | "scshape"
        | "upshape"
        | "mdseries"
        | "selectfont"
        | "relax"
        | "protect"
        | "leavevmode"
        | "long"
        | "outer"
        | "protected"
        | "noexpand"
        | "unexpanded"
        | "unskip"
        | "ignorespaces"
        | "ignorespacesafterend"
        | "nobreak"
        | "allowbreak"
        | "break"
        | "strut"
        | "null"
        | "/"
        | "-"
        | "@"
        | "!"
        | "+"
        | "<"
        | "balance"
        | "onecolumn"
        | "columnbreak"
        | "nopagebreak"
        | "nolinebreak"
        | "frontmatter"
        | "mainmatter"
        | "backmatter"
        | "linenumbers"
        | "nolinenumbers"
        | "FloatBarrier"
        | "unboldmath"
        | "vfill"
        | "vfil"
        | "vss"
        | "samepage"
        | "nonumber"
        | "notag"
        | "displaystyle"
        | "textstyle"
        | "scriptstyle"
        | "BibitemOpen"
        | "singlespacing"
        | "doublespacing"
        | "onehalfspacing"
        | "nonfrenchspacing"
        | "frenchspacing"
        | "startdata"
        | "enddata"
        | "endhead"
        | "endfoot"
        | "endfirsthead"
        | "endlastfoot"
        | "tightlist"
        | "mathindent"
        | "cprotect"
        | "lowercase"
        | "center"
        | "and"
        | "And"
        | "AND"
        | "nocorr"
        | "mbox"
        | "llap"
        | "rlap"
        | "smash"
        | "underline"
        | "uline"
        | "fbox"
        | "textrm"
        | "textsf"
        | "textsc"
        | "textup"
        | "textmd"
        | "textnormal"
        | "text"
        | "mathrm"
        | "hl"
        | "sout"
        | "offinterlineskip"
        | "nointerlineskip"
        | "thicklines"
        | "thinlines"
        | "fnsep"
        | "immediate"
        | "makeindex"
        | "printindex"
        | "makeglossaries"
        | "printglossary"
        | "printglossaries"
        | "listfiles"
        | "batchmode"
        | "nonstopmode"
        | "obeylines"
        | "obeyspaces"
        | "endcenter" => Skip(""),
        _ => C::Unknown,
    }
}

/// The arguments of a layout command that shows nothing.
fn skipped_arguments(name: &str) -> &'static str {
    match name {
        "phantomsection" | "listoffigures" | "listoftables" | "tableofcontents"
        | "allowdisplaybreaks" | "minitoc" => "o",
        "rotate" => "",
        "newbox" => "m",
        "newtheoremstyle" => "mmmmmmmmm",
        "urldef" => "mm",
        "fontfamily" | "fontseries" | "fontshape" | "fontencoding" => "m",
        "rowcolor" | "columncolor" => "omoo",
        "lstdefinestyle" | "newfloat" | "floatname" | "defbibheading" => "mm",
        _ => "*om",
    }
}
