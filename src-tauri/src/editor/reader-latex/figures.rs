//! Floats, their panels and captions, and the image files and drawings they show.
use super::*;
use blocks::without_breaks;
use builder::Closer;
use environments::Env;
use model::{Block, Image, Inline, Issue, Wrap};

/// The preamble one drawing compiles with.
const MAX_SETUP: usize = 256 * 1024;
/// Loose text in a figure shorter than this names a panel its picture already names.
const MIN_LOOSE_TEXT: usize = 12;

/// Packages a drawing's own code may need. Page layout, bibliography and fonts of the
/// document's text stay out: a drawing compiles without them, and faster.
const DRAWING_PACKAGES: [&str; 48] = [
    "xy",
    "xypic",
    "tikz",
    "pgf",
    "pgfplots",
    "pgfplotstable",
    "circuitikz",
    "tikz-cd",
    "tikz-3dplot",
    "tikz-feynman",
    "tikz-dependency",
    "tikz-qtree",
    "tikz-network",
    "tikz-timing",
    "tikz-bayesnet",
    "quantikz",
    "yquant",
    "forest",
    "chemfig",
    "smartdiagram",
    "pgf-pie",
    "bussproofs",
    "ebproof",
    "xcolor",
    "color",
    "graphicx",
    "amsmath",
    "amssymb",
    "amsfonts",
    "amsthm",
    "mathtools",
    "mathrsfs",
    "bm",
    "bbm",
    "dsfont",
    "stmaryrd",
    "physics",
    "siunitx",
    "nicefrac",
    "xfrac",
    "upgreek",
    "xspace",
    "calc",
    "ifthen",
    "etoolbox",
    "fontenc",
    "times",
    "mathptmx",
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum FloatKind {
    Figure,
    Table,
    Algorithm,
    Listing,
}
impl FloatKind {
    fn counter(self) -> &'static str {
        match self {
            FloatKind::Figure => "figure",
            FloatKind::Table => "table",
            FloatKind::Algorithm => "algorithm",
            FloatKind::Listing => "listing",
        }
    }
}

struct Caption {
    id: Option<String>,
    label: Option<String>,
    content: Vec<Inline>,
    /// How many pictures came before it.
    images: usize,
}

pub(super) struct Float {
    pub kind: FloatKind,
    captions: Vec<Caption>,
    /// The panels of the float before it, which `\ContinuedFloat` goes on from.
    panels: i64,
}

pub(super) struct Panel {
    id: String,
    label: Option<String>,
    caption: Vec<Inline>,
}

#[derive(Clone)]
struct Picture {
    name: String,
    mime: &'static str,
    size: Option<(u32, u32)>,
}

pub(super) struct Pictures<'a> {
    drawings: &'a dyn Drawings,
    pub assets: Vec<Asset>,
    /// `\graphicspath`.
    pub folders: Vec<String>,
    setup: String,
    /// The file each path names, or none, by the folder of `\import` and the path. It holds
    /// for the folders of `\graphicspath` it was looked for in.
    found: HashMap<(Rc<str>, String), Option<PathBuf>>,
    /// By the file itself, however its paths spell it: a project's files bound its size.
    known: HashMap<PathBuf, Option<Picture>>,
    bytes: u64,
    /// The pictures of each open float or panel, with the block each one follows.
    pub open: Vec<Vec<(Image, usize)>>,
    /// Whether a table outside a float is being read, where a `\tikz` is a mark in a cell.
    pub marks: bool,
    /// A `\captionof` before what it names.
    waiting: Option<(FloatKind, Caption)>,
}

impl<'a> Pictures<'a> {
    pub fn new(drawings: &'a dyn Drawings) -> Self {
        Self {
            drawings,
            assets: Vec::new(),
            folders: Vec::new(),
            setup: String::new(),
            found: HashMap::new(),
            known: HashMap::new(),
            bytes: 0,
            open: Vec::new(),
            marks: false,
            waiting: None,
        }
    }
    /// `\graphicspath`: where the pictures from here on are.
    pub fn look_in(&mut self, folders: Vec<String>) {
        if self.folders != folders {
            self.folders = folders;
            self.found.clear();
        }
    }
    /// Keeps a line for the preamble of the drawings that follow, and answers where it is.
    pub fn setup(&mut self, text: &str) -> std::ops::Range<usize> {
        let start = self.setup.len();
        if start + text.len() < MAX_SETUP {
            self.setup.push_str(text);
            self.setup.push('\n');
        }
        start..self.setup.len()
    }
    /// Drops a line of the preamble. Those kept after it move back.
    pub fn forget(&mut self, line: std::ops::Range<usize>) {
        self.setup.replace_range(line, "");
    }
    /// Whether the drawings' preamble declares the length `name`.
    pub fn declares(&self, name: &str) -> bool {
        self.setup.contains(&format!("\\newlength{{{name}}}"))
    }
    pub fn package(&mut self, name: &str, options: &str) {
        if DRAWING_PACKAGES.contains(&name) {
            let options = options.trim();
            self.setup(&if options.is_empty() {
                format!("\\usepackage{{{name}}}")
            } else {
                format!("\\usepackage[{options}]{{{name}}}")
            });
        }
    }

    /// What the paper gives its drawings, with the packages its class may load for it. One
    /// the paper loads itself keeps its place: TeX refuses new options for a loaded package.
    fn preamble(&self) -> String {
        let mut out = String::new();
        for name in ["amsmath", "amssymb", "graphicx", "xcolor"] {
            let own = |name: &str| self.setup.contains(&format!("{{{name}}}"));
            if !own(name) && !(name == "xcolor" && own("color")) {
                out.push_str(&format!("\\usepackage{{{name}}}\n"));
            }
        }
        format!("{out}\\makeatletter\n{}\\makeatother\n", self.setup)
    }

    /// The file as an asset of the document, when it is a picture the Reader shows.
    fn asset(&mut self, file: PathBuf, stop: &dyn Fn() -> bool) -> Option<Picture> {
        let same = platform::canonicalize(&file).ok()?;
        if let Some(known) = self.known.get(&same) {
            return known.clone();
        }
        let picture = if self.full() {
            None
        } else if postscript(&file) {
            let converted = self.drawings.convert(&file, stop);
            converted.and_then(|converted| self.read(&converted))
        } else {
            self.read(&file)
        };
        self.known.insert(same, picture.clone());
        picture
    }
    /// Whether the document has no place for another figure file.
    fn full(&self) -> bool {
        self.assets.len() >= reader_document::MAX_ASSETS
            || self.bytes >= reader_document::DOCUMENT_LIMIT
    }
    fn read(&mut self, file: &Path) -> Option<Picture> {
        let bytes = files::read_bytes(file, reader_document::ASSET_LIMIT).ok()?;
        let (extension, mime) = reader_document::figure_type(&bytes)?;
        let name = format!("{:x}.{extension}", Sha256::digest(&bytes));
        let picture = Picture {
            size: size(&bytes, extension),
            name,
            mime,
        };
        if self.assets.iter().any(|asset| asset.name == picture.name) {
            return Some(picture);
        }
        let length = bytes.len() as u64;
        if self.bytes + length > reader_document::DOCUMENT_LIMIT {
            return None;
        }
        self.bytes += length;
        self.assets.push(Asset {
            name: picture.name.clone(),
            mime_type: mime,
            file: file.to_owned(),
            bytes: length,
        });
        Some(picture)
    }
}

/// Whether a file is PostScript: as text, or after the header of an EPS with a preview.
fn postscript(file: &Path) -> bool {
    use std::io::Read;
    let mut start = [0; 4];
    let read = fs::File::open(file).and_then(|mut file| file.read_exact(&mut start));
    read.is_ok() && (start.starts_with(b"%!") || start == [0xc5, 0xd0, 0xd3, 0xc6])
}

/// The width and height in pixels a picture's header states.
fn size(bytes: &[u8], extension: &str) -> Option<(u32, u32)> {
    let number = |at: usize, length: usize, big: bool| -> Option<u32> {
        let part = bytes.get(at..at + length)?;
        let add = |total: u32, byte: &u8| (total << 8) | u32::from(*byte);
        Some(if big {
            part.iter().fold(0, add)
        } else {
            part.iter().rev().fold(0, add)
        })
    };
    let found = match extension {
        "png" => (number(16, 4, true)?, number(20, 4, true)?),
        "gif" => (number(6, 2, false)?, number(8, 2, false)?),
        "jpg" => {
            let mut at = 2;
            loop {
                if *bytes.get(at)? != 0xff {
                    return None;
                }
                let marker = *bytes.get(at + 1)?;
                match marker {
                    0xff => at += 1,
                    0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                        break (number(at + 7, 2, true)?, number(at + 5, 2, true)?);
                    }
                    0x01 | 0xd0..=0xd8 => at += 2,
                    _ => at += 2 + number(at + 2, 2, true)?.max(2) as usize,
                }
            }
        }
        "webp" => match bytes.get(12..16)? {
            b"VP8 " => (
                number(26, 2, false)? & 0x3fff,
                number(28, 2, false)? & 0x3fff,
            ),
            b"VP8L" => {
                let bits = number(21, 4, false)?;
                ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
            }
            b"VP8X" => (number(24, 3, false)? + 1, number(27, 3, false)? + 1),
            _ => return None,
        },
        _ => return None,
    };
    (found.0 > 0 && found.1 > 0).then_some(found)
}

/// The value of `key={…}` or `key=…` in an option list.
fn option_value(options: &str, key: &str) -> Option<String> {
    let start = options.match_indices(key).find_map(|(at, _)| {
        let before = options[..at].trim_end();
        let after = options[at + key.len()..].trim_start();
        ((before.is_empty() || before.ends_with(',')) && after.starts_with('='))
            .then(|| options.len() - after.len() + 1)
    })?;
    let value = options[start..].trim_start();
    if !value.starts_with('{') {
        return Some(value.split(',').next().unwrap_or(value).trim().to_owned());
    }
    let mut depth = 0usize;
    for (at, char) in value.char_indices() {
        match char {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(value[1..at].to_owned());
                }
            }
            _ => {}
        }
    }
    None
}

fn named(label: String, content: Vec<Inline>) -> Block {
    let mut line = vec![Inline::Wrapped(Wrap::Strong, vec![Inline::Text(label)])];
    if !content.is_empty() {
        line.push(Inline::Text(" ".into()));
        line.extend(content);
    }
    Block::Paragraph(line)
}

impl Converter<'_> {
    // Pictures.

    /// `\includegraphics` and the older commands that place a file.
    pub(super) fn graphics(&mut self, tok: Tok) -> Result<()> {
        let name = self.name(tok).unwrap_or_else(|| "".into());
        self.star()?;
        let options = self.optional()?.map(|toks| self.source_text(&toks));
        let options = options.unwrap_or_default();
        self.skip_arguments("o")?;
        let mut paths = vec![self.word()?];
        match &*name {
            "plottwo" => paths.push(self.word()?),
            "psfig" | "epsfig" => {
                let given = option_value(&paths[0], "file")
                    .or_else(|| option_value(&paths[0], "figure"))
                    .unwrap_or_default();
                paths = vec![given];
            }
            _ => {}
        }
        let small = ["height", "width"].iter().any(|key| {
            option_value(&options, key).is_some_and(|value| {
                value.ends_with("em") || value.ends_with("ex") || value.contains("baselineskip")
            })
        });
        for path in paths {
            let mut image = self.picture(&path)?;
            image.alt = option_value(&options, "alt")
                .map(|alt| {
                    let toks = self.lex(&alt);
                    self.text_of(toks)
                })
                .transpose()?
                .filter(|alt| !alt.is_empty());
            self.place(image, small)?;
        }
        Ok(())
    }
    /// The file `\includegraphics` would take for `path`. Its `src` is empty without one.
    fn picture(&mut self, path: &str) -> Result<Image> {
        let key = (self.input.folder(), path.to_owned());
        let file = match self.pictures.found.get(&key) {
            Some(found) => found.clone(),
            None => {
                let found = self.picture_file(&key.0, path)?;
                self.pictures.found.insert(key, found.clone());
                found
            }
        };
        self.shown(file)
    }
    fn picture_file(&mut self, import: &str, path: &str) -> Result<Option<PathBuf>> {
        let lower = path.to_ascii_lowercase();
        let known = [".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp"];
        let drawn = [".eps", ".ps", ".epsi"]
            .iter()
            .find(|extension| lower.ends_with(**extension))
            .map(|extension| path.split_at(path.len() - extension.len()));
        let own;
        let (path, extensions): (&str, &[&str]) = match drawn {
            // A PostScript figure often comes with the PDF pdfTeX made of it.
            Some((stem, extension)) => {
                own = ["-eps-converted-to.pdf", ".pdf", ".png", ".jpg", extension];
                (stem, &own)
            }
            None if known.iter().any(|extension| lower.ends_with(extension)) => (path, &[""]),
            None => (
                path,
                &[
                    ".pdf",
                    ".png",
                    ".jpg",
                    ".jpeg",
                    ".PDF",
                    ".PNG",
                    ".JPG",
                    ".gif",
                    ".webp",
                    "-eps-converted-to.pdf",
                    ".eps",
                    ".EPS",
                    ".ps",
                    "",
                ],
            ),
        };
        let folders = std::iter::once("").chain(self.pictures.folders.iter().map(String::as_str));
        for folder in folders {
            // Each name tried asks the disk several times.
            self.input.charge(16 * extensions.len())?;
            let separator = if folder.is_empty() || folder.ends_with('/') {
                ""
            } else {
                "/"
            };
            let path = format!("{folder}{separator}{path}");
            if let Some((_, file)) = self.sources.find(import, &path, extensions) {
                return Ok(Some(file));
            }
        }
        Ok(None)
    }
    fn shown(&mut self, file: Option<PathBuf>) -> Result<Image> {
        let picture = file.and_then(|file| self.pictures.asset(file, self.stop));
        // A figure cut short is not a figure that cannot be shown.
        if (self.stop)() {
            return Err(compile::CANCELLED.into());
        }
        Ok(match picture {
            Some(picture) => Image {
                src: format!("papertok-asset:{}", picture.name),
                mime: Some(picture.mime),
                size: picture.size,
                ..Image::default()
            },
            None => Image::default(),
        })
    }
    /// Whether `place` leaves the picture out: an icon in a line of text says nothing the text
    /// does not.
    fn left_out(&self, small: bool) -> bool {
        self.pictures.open.is_empty() && (self.out.inline_only || (small && self.out.started))
    }
    /// Puts a picture in the float being read, or in the text as a figure of its own.
    pub(super) fn place(&mut self, image: Image, small: bool) -> Result<()> {
        if !self.in_body {
            return Ok(());
        }
        self.count(1, 0)?;
        let place = self.out.blocks.len();
        let mut image = image;
        if self.generated {
            image.id = self.generated_target();
        }
        if let Some(open) = self.pictures.open.last_mut() {
            open.push((image, place));
            return Ok(());
        }
        if self.left_out(small) {
            return Ok(());
        }
        self.end_paragraph()?;
        if self.out.picture && !image.src.is_empty() {
            if let Some(Block::Figure {
                images,
                caption,
                label: None,
                ..
            }) = self.out.blocks.last_mut()
            {
                if caption.is_empty() && !images.is_empty() {
                    images.push(image);
                    return Ok(());
                }
            }
        }
        let caption = self.waiting(FloatKind::Figure);
        self.figure(vec![image], caption)?;
        self.out.picture = true;
        Ok(())
    }

    fn figure(&mut self, mut images: Vec<Image>, caption: Option<Caption>) -> Result<()> {
        let missing = images.iter().any(|image| image.src.is_empty());
        let caption = caption.unwrap_or_else(|| Caption {
            id: None,
            label: None,
            content: Vec::new(),
            images: 0,
        });
        let mut id = caption.id;
        if missing {
            let bare = |image: &Image| {
                image.src.is_empty() && image.caption.is_empty() && image.label.is_none()
            };
            if images.iter().all(bare) {
                images.clear();
            }
            for (index, image) in images.iter_mut().enumerate() {
                if image.src.is_empty() {
                    image.panel = Some(index);
                }
            }
            let target = match &id {
                Some(id) => id.clone(),
                None => self.block_id("fig"),
            };
            self.article.issues.push(Issue {
                figure: true,
                target: Some(target.clone()),
                label: caption.label.clone(),
            });
            id = Some(target);
        }
        self.block(Block::Figure {
            id,
            label: caption.label,
            images,
            caption: caption.content,
        })
    }

    /// The number of a formula that holds only a drawing is the drawing's.
    pub(super) fn number_drawing(&mut self, id: Option<String>, label: Option<String>) {
        let caption = Caption {
            id,
            label,
            content: Vec::new(),
            images: 0,
        };
        self.pictures.waiting = Some((FloatKind::Figure, caption));
    }

    // Drawings.

    /// A picture the paper draws with code, by its environment.
    pub(super) fn drawing(&mut self, name: &str) -> Result<()> {
        let body = self.raw_environment(name)?;
        self.draw(format!("\\begin{{{name}}}{body}\\end{{{name}}}"), false)
    }
    /// `\tikz[…]{…}`, `\tikz … ;` or `\xymatrix…{…}`.
    pub(super) fn inline_drawing(&mut self, tok: Tok) -> Result<()> {
        let toks = self.drawing_tokens(tok)?;
        let body = self.source_text(&toks);
        // One drawn in a line of text is a mark, as small icons are.
        if self.pictures.marks {
            return Ok(());
        }
        self.draw(body, true)
    }
    pub(super) fn drawing_tokens(&mut self, tok: Tok) -> Result<Vec<Tok>> {
        let mut toks = vec![tok];
        if self.name(tok).as_deref() == Some("xymatrix") {
            while !matches!(self.peek()?, Tok::Open | Tok::Par | Tok::Stop) {
                toks.push(self.next()?);
            }
        }
        if let Some(options) = self.optional()? {
            toks.push(Tok::Char('['));
            toks.extend(options);
            toks.push(Tok::Char(']'));
        }
        self.skip_spaces()?;
        if self.peek()? == Tok::Open {
            toks.push(Tok::Open);
            toks.extend(self.argument()?);
            toks.push(Tok::Close);
        } else {
            let mut depth = 0usize;
            loop {
                let tok = self.next()?;
                match tok {
                    Tok::Stop => break,
                    Tok::Par | Tok::Close if depth == 0 => {
                        self.input.push([tok]);
                        break;
                    }
                    Tok::Open => depth += 1,
                    Tok::Close => depth -= 1,
                    _ => {}
                }
                toks.push(tok);
                if depth == 0 && tok == Tok::Char(';') {
                    break;
                }
            }
        }
        Ok(toks)
    }
    fn draw(&mut self, body: String, small: bool) -> Result<()> {
        if !self.in_body || self.left_out(small) {
            return Ok(());
        }
        let file = if self.pictures.full() {
            None
        } else {
            let preamble = self.pictures.preamble();
            let drawing = Drawing { preamble, body };
            self.pictures.drawings.render(&drawing, self.stop)
        };
        let image = self.shown(file)?;
        self.place(image, small)
    }

    // Floats.

    pub(super) fn begin_float(
        &mut self,
        kind: FloatKind,
        name: &str,
        closer: Closer,
    ) -> Result<()> {
        self.skip_arguments(match name.trim_end_matches('*') {
            "wrapfigure" | "wraptable" => "omom",
            "wrapfloat" => "mmm",
            "floatingfigure" => "om",
            "SCfigure" | "SCtable" => "oo",
            "teaserfigure" => "",
            _ => "o",
        })?;
        let panels = self.numbers.value("subfigure");
        let float = Float {
            kind,
            captions: Vec::new(),
            panels,
        };
        self.numbers.set("subfigure", 0);
        self.begin_pictures(closer, Env::Float(Box::new(float)));
        Ok(())
    }
    /// Begins a scope that keeps its pictures.
    pub(super) fn begin_pictures(&mut self, closer: Closer, env: Env) {
        let scopes = self.out.scopes.len();
        self.begin_container(closer, env);
        if self.out.scopes.len() > scopes {
            self.pictures.open.push(Vec::new());
        }
    }

    pub(super) fn float_command(&mut self, tok: Tok, command: Command) -> Result<()> {
        match command {
            Command::ContinuedFloat => {
                if let Some(Env::Float(float)) = self.out.find(|env| matches!(env, Env::Float(_))) {
                    let (counter, panels) = (float.kind.counter(), float.panels);
                    let value = self.numbers.value(counter);
                    self.numbers.set(counter, value.saturating_sub(1));
                    self.numbers.set("subfigure", panels);
                }
                Ok(())
            }
            Command::Subfloat => self.subfloat(tok),
            Command::CaptionOf => {
                self.star()?;
                let kind = match self.word()?.as_str() {
                    "table" => FloatKind::Table,
                    _ => FloatKind::Figure,
                };
                self.optional()?;
                let toks = self.argument()?;
                let caption = self.caption(kind, true, toks)?;
                self.caption_of(kind, caption)
            }
            _ => {
                let star = self.star()?;
                self.optional()?;
                let toks = self.argument()?;
                let holder = self
                    .out
                    .find(|env| matches!(env, Env::Float(_) | Env::Panel(_)));
                match holder {
                    Some(Env::Panel(_)) => {
                        let content = without_breaks(self.inline_of(toks)?);
                        let label = (!star).then(|| self.panel_label());
                        if let Some(Env::Panel(panel)) =
                            self.out.find(|env| matches!(env, Env::Panel(_)))
                        {
                            panel.label = label;
                            panel.caption = content;
                        }
                        Ok(())
                    }
                    Some(Env::Float(float)) => {
                        let kind = float.kind;
                        let caption = self.caption(kind, !star, toks)?;
                        if let Some(Env::Float(float)) =
                            self.out.find(|env| matches!(env, Env::Float(_)))
                        {
                            float.captions.push(caption);
                        }
                        Ok(())
                    }
                    _ => {
                        let kind = match self.out.blocks.last() {
                            Some(Block::Table { .. }) => FloatKind::Table,
                            _ => FloatKind::Figure,
                        };
                        let caption = self.caption(kind, !star, toks)?;
                        self.caption_of(kind, caption)
                    }
                }
            }
        }
    }
    fn caption(&mut self, kind: FloatKind, numbered: bool, toks: Vec<Tok>) -> Result<Caption> {
        let id = self.block_id(match kind {
            FloatKind::Table => "tab",
            _ => "fig",
        });
        let label = if numbered {
            let counter = kind.counter();
            let number = self.number(counter, counter, Some(id.clone()))?;
            Some(format!("{} {number}", self.float_word(kind)?))
        } else {
            self.anchor("", kind.counter(), Some(id.clone()), "");
            None
        };
        // A label inside the caption names this float.
        let content = without_breaks(self.inline_of(toks)?);
        let title = model::clean(&model::plain(&content));
        if let Some(anchor) = &mut self.numbers.current {
            anchor.title = title.as_str().into();
        }
        Ok(Caption {
            id: Some(id),
            label,
            content,
            images: self.pictures.open.last().map_or(0, Vec::len),
        })
    }
    /// The id, label and content of a caption a table has of its own.
    pub(super) fn numbered_caption(
        &mut self,
        numbered: bool,
        toks: Vec<Tok>,
    ) -> Result<(Option<String>, Option<String>, Vec<Inline>)> {
        let caption = self.caption(FloatKind::Table, numbered, toks)?;
        Ok((caption.id, caption.label, caption.content))
    }
    /// The word before a float's number, in the paper's language or as it renames it.
    fn float_word(&mut self, kind: FloatKind) -> Result<String> {
        let command = match kind {
            FloatKind::Figure => "figurename",
            FloatKind::Table => "tablename",
            FloatKind::Algorithm => "algorithmname",
            FloatKind::Listing => "lstlistingname",
        };
        let own = self
            .names
            .known(command)
            .is_some_and(|known| matches!(known.meaning, Meaning::Macro(_)));
        if own {
            let tok = self.cs(command);
            let word = self.text_of(vec![tok])?;
            if !word.is_empty() {
                return Ok(word);
            }
        }
        Ok(match (kind, self.lang) {
            (FloatKind::Figure, Some("es" | "it" | "pt" | "pt-BR" | "ca")) => "Figura",
            (FloatKind::Figure, Some("de")) => "Abbildung",
            (FloatKind::Figure, _) => "Figure",
            (FloatKind::Table, Some("es")) => "Cuadro",
            (FloatKind::Table, Some("pt" | "pt-BR")) => "Tabela",
            (FloatKind::Table, Some("it")) => "Tabella",
            (FloatKind::Table, Some("ca")) => "Taula",
            (FloatKind::Table, Some("de")) => "Tabelle",
            (FloatKind::Table, _) => "Table",
            (FloatKind::Algorithm, Some("es")) => "Algoritmo",
            (FloatKind::Algorithm, _) => "Algorithm",
            (FloatKind::Listing, _) => "Listing",
        }
        .into())
    }
    /// Gives a caption outside a float to the picture or table it stands under, or keeps it
    /// for the next one.
    fn caption_of(&mut self, kind: FloatKind, caption: Caption) -> Result<()> {
        self.end_paragraph()?;
        match (kind, self.out.blocks.last_mut()) {
            (
                FloatKind::Figure,
                Some(Block::Figure {
                    id,
                    label: label @ None,
                    caption: content,
                    ..
                }),
            )
            | (
                FloatKind::Table,
                Some(Block::Table {
                    id,
                    label: label @ None,
                    caption: content,
                    ..
                }),
            ) if content.is_empty() => {
                *id = caption.id;
                *label = caption.label;
                *content = caption.content;
                Ok(())
            }
            _ => {
                let before = self.pictures.waiting.replace((kind, caption));
                match before {
                    Some((_, before)) => self.written(before),
                    None => Ok(()),
                }
            }
        }
    }
    fn waiting(&mut self, kind: FloatKind) -> Option<Caption> {
        let (waiting, caption) = self.pictures.waiting.take()?;
        if waiting == kind {
            return Some(caption);
        }
        self.pictures.waiting = Some((waiting, caption));
        None
    }
    /// A `\captionof` whose picture or table never came stays as text.
    pub(super) fn finish_captions(&mut self) -> Result<()> {
        match self.pictures.waiting.take() {
            Some((_, caption)) => self.written(caption),
            None => Ok(()),
        }
    }
    /// The caption as a paragraph, when no block of the Reader can hold it.
    fn written(&mut self, caption: Caption) -> Result<()> {
        if let Some(id) = &caption.id {
            self.numbers.ids.remove(id);
        }
        match caption.label {
            Some(label) => self.block(named(label, caption.content)),
            None if !model::blank(&caption.content) => {
                self.block(Block::Paragraph(caption.content))
            }
            None => Ok(()),
        }
    }

    // Panels.

    fn new_panel(&mut self) -> Result<Panel> {
        let holder = self
            .out
            .find(|env| matches!(env, Env::Float(_)))
            .and_then(|env| match env {
                Env::Float(float) => Some((float.kind, !float.captions.is_empty())),
                _ => None,
            });
        let (kind, numbered) = holder.unwrap_or((FloatKind::Figure, false));
        let counter = kind.counter();
        // The float's own number comes with its caption, which is often still to come.
        let value = self.numbers.value(counter);
        if !numbered {
            self.numbers.set(counter, value.saturating_add(1));
        }
        let number = self.counter_text(counter)?;
        self.numbers.set(counter, value);
        let panel = self.numbers.value("subfigure").saturating_add(1);
        let letter = numbering::styled(panel, 'a');
        let id = self.numbers.fresh(if kind == FloatKind::Table {
            "tab"
        } else {
            "fig"
        });
        self.anchor(&format!("{number}{letter}"), counter, Some(id.clone()), "");
        Ok(Panel {
            id,
            label: None,
            caption: Vec::new(),
        })
    }
    fn panel_label(&mut self) -> String {
        self.numbers.step("subfigure");
        format!("({})", self.counter_styled("subfigure", 'a'))
    }
    pub(super) fn begin_panel(&mut self, closer: Closer) -> Result<()> {
        let panel = self.new_panel()?;
        self.begin_pictures(closer, Env::Panel(Box::new(panel)));
        Ok(())
    }
    /// `\subfloat[caption]{…}`, `\subcaptionbox{caption}{…}`.
    fn subfloat(&mut self, tok: Tok) -> Result<()> {
        self.star()?;
        let (caption, content) = if self.name(tok).as_deref() == Some("subcaptionbox") {
            self.optional()?;
            let caption = self.argument()?;
            self.skip_arguments("oo")?;
            (Some(caption), self.argument()?)
        } else {
            let first = self.optional()?;
            let second = self.optional()?;
            (second.or(first), self.argument()?)
        };
        let before = self.numbers.current.clone();
        let mut panel = self.new_panel()?;
        if let Some(caption) = caption {
            panel.caption = without_breaks(self.inline_of(caption)?);
            panel.label = Some(self.panel_label());
        }
        self.pictures.open.push(Vec::new());
        let blocks = self.blocks_of(content, false)?;
        self.end_panel(panel, blocks)?;
        self.numbers.current = before;
        Ok(())
    }
    pub(super) fn end_panel(&mut self, panel: Panel, mut blocks: Vec<Block>) -> Result<()> {
        let mut images: Vec<Image> = self
            .pictures
            .open
            .pop()
            .unwrap_or_default()
            .into_iter()
            .map(|(image, _)| image)
            .collect();
        let table = blocks
            .iter_mut()
            .find(|block| matches!(block, Block::Table { label: None, .. }));
        if let (
            true,
            Some(Block::Table {
                id, label, caption, ..
            }),
        ) = (images.is_empty(), table)
        {
            *id = Some(panel.id);
            *label = panel.label;
            *caption = panel.caption;
            self.out.blocks.append(&mut blocks);
            return Ok(());
        }
        let Some(last) = images.last_mut() else {
            self.numbers.ids.remove(&panel.id);
            self.out.blocks.append(&mut blocks);
            return match panel.label {
                Some(label) => self.block(named(label, panel.caption)),
                None => Ok(()),
            };
        };
        last.id = Some(panel.id);
        last.label = panel.label;
        last.caption = panel.caption;
        blocks.retain(|block| !matches!(block, Block::Paragraph(_)));
        self.out.blocks.append(&mut blocks);
        let place = self.out.blocks.len();
        match self.pictures.open.last_mut() {
            Some(open) => open.extend(images.into_iter().map(|image| (image, place))),
            None => self.figure(images, None)?,
        }
        Ok(())
    }

    // What a float becomes.

    pub(super) fn end_float(&mut self, float: Float, blocks: Vec<Block>) -> Result<()> {
        let images: Vec<Image> = self
            .pictures
            .open
            .pop()
            .unwrap_or_default()
            .into_iter()
            .map(|(image, _)| image)
            .collect();
        let tables = blocks
            .iter()
            .any(|block| matches!(block, Block::Table { .. }));
        match float.kind {
            FloatKind::Algorithm | FloatKind::Listing => {
                for caption in float.captions {
                    self.written(caption)?;
                }
                for block in blocks {
                    self.block(block)?;
                }
                if !images.is_empty() {
                    self.figure(images, None)?;
                }
                Ok(())
            }
            FloatKind::Table if tables => {
                self.end_table(float.captions, blocks)?;
                if images.iter().any(|image| !image.src.is_empty()) {
                    self.figure(images, None)?;
                }
                Ok(())
            }
            _ if !images.is_empty() => self.end_figure(float.captions, images, blocks),
            _ if tables => self.end_table(float.captions, blocks),
            _ => {
                for block in blocks {
                    self.block(block)?;
                }
                for caption in float.captions {
                    self.written(caption)?;
                }
                Ok(())
            }
        }
    }
    fn end_figure(
        &mut self,
        mut captions: Vec<Caption>,
        mut images: Vec<Image>,
        blocks: Vec<Block>,
    ) -> Result<()> {
        let mut others = Vec::new();
        let mut loose = Vec::new();
        for block in blocks {
            match block {
                Block::Paragraph(content) if model::blank(&content) => {}
                Block::Paragraph(content) => loose.push(content),
                block => others.push(block),
            }
        }
        // Text over or under each picture names its panel.
        let named = loose.len() == images.len() && images.len() > 1 && captions.len() == 1;
        if named && images.iter().all(|image| image.caption.is_empty()) {
            for (image, content) in images.iter_mut().zip(loose.drain(..)) {
                image.caption = without_breaks(content);
            }
        }
        loose.retain(|content| model::plain(content).trim().chars().count() > MIN_LOOSE_TEXT);
        if let Some(last) = captions.last_mut() {
            for content in loose.drain(..) {
                if !last.content.is_empty() {
                    last.content.push(Inline::Text(" ".into()));
                }
                last.content.extend(content);
            }
        }
        // Several captions in one float are figures side by side.
        let above = captions.first().is_some_and(|caption| caption.images == 0);
        let ends: Vec<usize> = if above {
            captions.iter().skip(1).map(|c| c.images).collect()
        } else {
            let last = captions.len().saturating_sub(1);
            captions[..last].iter().map(|c| c.images).collect()
        };
        let mut taken = 0;
        let count = captions.len();
        for (index, caption) in captions.into_iter().enumerate() {
            let end = if index + 1 == count {
                images.len()
            } else {
                ends[index].saturating_sub(taken).min(images.len())
            };
            let part: Vec<Image> = images.drain(..end).collect();
            taken += part.len();
            if part.is_empty() {
                self.written(caption)?;
            } else {
                self.figure(part, Some(caption))?;
            }
        }
        if !images.is_empty() {
            self.figure(images, None)?;
        }
        for content in loose {
            self.block(Block::Paragraph(content))?;
        }
        for block in others {
            self.block(block)?;
        }
        Ok(())
    }
    fn end_table(&mut self, captions: Vec<Caption>, blocks: Vec<Block>) -> Result<()> {
        let mut captions = captions
            .into_iter()
            .collect::<std::collections::VecDeque<_>>();
        let mut whole: Option<String> = None;
        for mut block in blocks {
            if let Block::Table {
                id, label, caption, ..
            } = &mut block
            {
                if let Some(panel) = label.as_mut().filter(|label| label.starts_with('(')) {
                    // A panel of the table: `Table 2(a)`, with the shared caption first.
                    if let Some(shared) = captions.pop_front() {
                        whole = shared.label;
                        let mut content = shared.content;
                        if !content.is_empty() && !caption.is_empty() {
                            content.push(Inline::Text(" ".into()));
                        }
                        content.append(caption);
                        *caption = content;
                        if let Some(shared) = shared.id {
                            self.redirect(&shared, id.as_deref());
                        }
                    }
                    if let Some(whole) = &whole {
                        *panel = format!("{whole}{panel}");
                    }
                } else if label.is_none() {
                    if let Some(own) = captions.pop_front() {
                        *id = own.id;
                        *label = own.label;
                        *caption = own.content;
                    }
                }
            }
            self.block(block)?;
        }
        for caption in captions {
            self.written(caption)?;
        }
        Ok(())
    }
    /// Labels that named `from` land on `to`.
    fn redirect(&mut self, from: &str, to: Option<&str>) {
        for anchor in self.numbers.labels.values_mut() {
            if anchor.id.as_deref() == Some(from) {
                anchor.id = to.map(str::to_owned);
            }
        }
        self.numbers.ids.remove(from);
    }
    /// The caption a `\captionof{table}` left for the table that now comes.
    pub(super) fn table_caption(
        &mut self,
    ) -> Option<(Option<String>, Option<String>, Vec<Inline>)> {
        self.waiting(FloatKind::Table)
            .map(|caption| (caption.id, caption.label, caption.content))
    }

    /// `center` in a source `reader-source.ts` wrote: pictures, each with its caption under
    /// it, and then the figure's own label and caption. Without pictures it holds the
    /// affiliations, or a sentence saying the figure is missing.
    pub(super) fn generated_figure(&mut self, titled: bool, mut blocks: Vec<Block>) -> Result<()> {
        let images = self.pictures.open.pop().unwrap_or_default();
        if images.is_empty() {
            if titled && self.article.affiliations.is_empty() {
                self.article.affiliations = blocks
                    .into_iter()
                    .filter_map(|block| match block {
                        Block::Paragraph(content) => Some(model::clean(&model::plain(&content))),
                        _ => None,
                    })
                    .collect();
            } else {
                self.out.blocks.append(&mut blocks);
            }
            return Ok(());
        }
        let labelled = |content: Vec<Inline>| -> (Option<String>, Vec<Inline>) {
            let mut content = blocks::without_target(content);
            match content.first() {
                Some(Inline::Wrapped(Wrap::Strong, label)) => {
                    let label = model::plain(label);
                    content.remove(0);
                    if let Some(Inline::Text(text)) = content.first_mut() {
                        *text = text.trim_start().to_owned();
                    }
                    (Some(label), content)
                }
                _ => (None, content),
            }
        };
        let places: Vec<usize> = images.iter().map(|(_, place)| *place).collect();
        let mut images: Vec<Image> = images.into_iter().map(|(image, _)| image).collect();
        let last = images.len() - 1;
        let after = blocks.len().saturating_sub(places[last]);
        let mut caption = Caption {
            id: None,
            label: None,
            content: Vec::new(),
            images: 0,
        };
        let total = blocks.len();
        for (index, block) in blocks.into_iter().enumerate() {
            let Block::Paragraph(content) = block else {
                continue;
            };
            let (label, content) = labelled(content);
            let panel = places
                .iter()
                .rposition(|place| *place <= index)
                .unwrap_or(0);
            if panel == last && index + 1 == total && (after != 1 || last == 0 || label.is_some()) {
                caption.label = label;
                caption.content = content;
            } else {
                images[panel].label = label;
                images[panel].caption = content;
            }
        }
        // The figure's own target comes first, on the first picture.
        let first = images[0].id.take();
        let mut targets = first.iter().flat_map(|ids| ids.split('\n'));
        caption.id = targets.next().map(str::to_owned);
        let panel = targets.next().map(str::to_owned);
        images[0].id = panel;
        self.figure(images, Some(caption))
    }
    /// The targets a generated picture stands after, kept on it a line each.
    fn generated_target(&mut self) -> Option<String> {
        let targets = std::mem::take(&mut self.out.targets);
        for target in &targets {
            self.numbers.ids.insert(target.clone());
            if let Some(anchor) = self.numbers.targets.get_mut(target) {
                anchor.id = Some(target.clone());
            }
        }
        (!targets.is_empty()).then(|| targets.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_state_the_size_in_pixels() {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend([0, 0, 2, 0, 0, 0, 1, 0]);
        assert_eq!(size(&png, "png"), Some((512, 256)));
        let jpeg = [
            0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 100, 0, 200, 3,
        ];
        assert_eq!(size(&jpeg, "jpg"), Some((200, 100)));
        assert_eq!(size(b"GIF89a\x0a\0\x14\0", "gif"), Some((10, 20)));
        assert_eq!(size(&jpeg[..12], "jpg"), None);
    }

    #[test]
    fn a_full_document_reads_no_other_picture() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let gif = |name: &str| {
            let file = folder.path().join(name);
            fs::write(&file, b"GIF89a\x0a\0\x14\0").unwrap();
            file
        };
        let (first, same) = (gif("first.gif"), gif("same.gif"));
        let mut pictures = Pictures::new(&NoDrawings);
        let shown = pictures.asset(first.clone(), &|| false).unwrap();
        for at in 1..reader_document::MAX_ASSETS {
            pictures.assets.push(Asset {
                name: at.to_string(),
                mime_type: "image/gif",
                file: first.clone(),
                bytes: 1,
            });
        }
        assert!(pictures.asset(same, &|| false).is_none());
        // One already read is still there, by any path to it.
        let again = folder.path().join("./first.gif");
        let again = pictures.asset(again, &|| false).unwrap();
        assert_eq!(again.name, shown.name);
    }

    #[test]
    fn options_hold_braced_values() {
        let options = "width=\\linewidth,alt={A map, drawn by hand}";
        assert_eq!(
            option_value(options, "alt").as_deref(),
            Some("A map, drawn by hand")
        );
        assert_eq!(
            option_value(options, "width").as_deref(),
            Some("\\linewidth")
        );
        assert_eq!(option_value(options, "height"), None);
    }
}
