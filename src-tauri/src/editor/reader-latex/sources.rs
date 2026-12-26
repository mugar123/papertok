//! The project's files: which one a path in the source names, and its characters.
use super::*;
use std::borrow::Cow;

const MAX_OPEN: usize = 8;
const MAX_FILES: usize = 128;
/// The names of one folder of the project, read when a bibliography is searched by extension.
const MAX_LISTED: usize = FILE_LIMIT;

/// Files of the TeX distribution a paper may input. They hold no text.
const DISTRIBUTED: [&str; 10] = [
    "glyphtounicode",
    "epsf",
    "psfig",
    "amssym",
    "amssym.def",
    "amssym.tex",
    "xy",
    "colordvi",
    "supp-pdf",
    "babel",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Role {
    Root,
    Input,
    /// A standalone document read inside another: only its body.
    Body,
}

pub(super) struct Sources<'a> {
    snapshot: &'a Path,
    root: String,
    /// The root file's folder, with its final slash, or an empty string.
    folder: String,
    files: usize,
    /// What the text's own files weigh, and what those it can do without do.
    bytes: [usize; 2],
    /// The files already read, by their path.
    texts: HashMap<String, Rc<str>>,
    /// Those the document does without, which are not read again.
    refused: HashSet<String>,
    pub only: Option<Vec<String>>,
    /// Files the source writes itself with `filecontents`.
    pub written: HashMap<String, Rc<str>>,
}

/// `path` without `.` and `..`, or None when it leaves the project.
fn normal(path: &str) -> Option<String> {
    let path = path.trim().trim_matches('"').trim();
    if path.is_empty() || path.starts_with('/') || path.len() > 1024 {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// The bytes as text. Those that are not UTF-8 are Latin-1, read as its Windows superset.
fn decode(bytes: &[u8]) -> String {
    /// Windows-1252 from 0x80 to 0x9f; the five unassigned bytes show nothing.
    const WINDOWS: &str = "€\u{0}‚ƒ„…†‡ˆ‰Š‹Œ\u{0}Ž\u{0}\u{0}‘’“”•–—˜™š›œ\u{0}žŸ";
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => Cow::Borrowed(text),
        Err(_) => {
            let windows: Vec<char> = WINDOWS.chars().collect();
            let mut text = String::with_capacity(bytes.len());
            for run in bytes.utf8_chunks() {
                text.push_str(run.valid());
                text.extend(run.invalid().iter().map(|byte| match byte {
                    0x80..=0x9f => windows[usize::from(byte - 0x80)],
                    _ => char::from(*byte),
                }));
            }
            Cow::Owned(text)
        }
    };
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push('\n');
                }
            }
            '\0' | '\u{feff}' | MARK_FIRST..=MARK_LAST => {}
            '\u{c}' | '\u{b}' => out.push('\n'),
            char => out.push(char),
        }
    }
    out
}

/// Private characters the converter marks its own text with; a source's are dropped.
pub(super) const MARK_FIRST: char = '\u{e000}';
pub(super) const MARK_LAST: char = '\u{e00f}';

impl<'a> Sources<'a> {
    pub fn new(snapshot: &'a Path, document: &str) -> Self {
        let folder = document
            .rfind('/')
            .map_or("", |slash| &document[..=slash])
            .to_owned();
        Self {
            snapshot,
            root: document.to_owned(),
            folder,
            files: 0,
            bytes: [0; 2],
            texts: HashMap::new(),
            refused: HashSet::new(),
            only: None,
            written: HashMap::new(),
        }
    }
    pub fn snapshot(&self) -> &'a Path {
        self.snapshot
    }
    pub fn root(&self) -> &str {
        &self.root
    }
    /// The root file's path without its extension.
    pub fn stem(&self) -> &str {
        let name = self.root.rfind('/').map_or(0, |slash| slash + 1);
        match self.root[name..].rfind('.') {
            Some(dot) if dot > 0 => &self.root[..name + dot],
            _ => &self.root,
        }
    }
    /// The project file `path` names, with the first of `extensions` that exists. LaTeX looks
    /// beside the root file; `\import` adds its folder.
    pub fn find(&self, import: &str, path: &str, extensions: &[&str]) -> Option<(String, PathBuf)> {
        let path = path.trim().trim_matches('"');
        let mut folders = vec![import, &self.folder, ""];
        folders.dedup();
        for folder in folders {
            for extension in extensions {
                let Some(candidate) = normal(&format!("{folder}{path}{extension}")) else {
                    continue;
                };
                if let Ok(file) = files::safe_file(self.snapshot, &candidate) {
                    return Some((candidate, file));
                }
            }
        }
        None
    }
    /// The only file in the project with this extension.
    pub fn only_with(&self, extension: &str) -> Option<String> {
        let mut found = None;
        for entry in walkdir::WalkDir::new(self.snapshot)
            .follow_links(false)
            .max_depth(8)
            .into_iter()
            .filter_entry(|entry| {
                entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
            })
            .take(MAX_LISTED)
            .flatten()
        {
            let path = entry.path();
            if entry.file_type().is_file() && path.extension().is_some_and(|e| e == extension) {
                if found.is_some() {
                    return None;
                }
                found = platform::slashed(path.strip_prefix(self.snapshot).ok()?).map(Into::into);
            }
        }
        found
    }
    /// The text of a project file, within the reading budget. None when there is none.
    pub fn read(&mut self, path: &str) -> Result<Option<Rc<str>>> {
        if let Some(text) = self.known(path) {
            return Ok(Some(text));
        }
        if self.files >= MAX_FILES {
            return Ok(None);
        }
        let text = self.load(path, 0)?;
        self.files += usize::from(text.is_some());
        Ok(text)
    }
    fn known(&self, path: &str) -> Option<Rc<str>> {
        let known = self.written.get(path).or_else(|| self.texts.get(path));
        known.cloned()
    }
    fn load(&mut self, path: &str, budget: usize) -> Result<Option<Rc<str>>> {
        let Ok(file) = files::safe_file(self.snapshot, path) else {
            return Ok(None);
        };
        let left = TEXT_LIMIT - self.bytes[budget];
        let Ok(bytes) = files::read_bytes(&file, left as u64) else {
            return Err(reader_document::LIMIT.into());
        };
        self.bytes[budget] += bytes.len();
        let text: Rc<str> = decode(&bytes).into();
        self.texts.insert(path.to_owned(), text.clone());
        Ok(Some(text))
    }
}

impl Converter<'_> {
    /// The text of a file the document can do without: a database, a bibliography or a
    /// listing. One too large or that cannot be read is reported as missing.
    pub(super) fn read_optional(&mut self, path: &str) -> Option<Rc<str>> {
        if let Some(text) = self.sources.known(path) {
            return Some(text);
        }
        if !self.sources.refused.contains(path) {
            if let Ok(text) = self.sources.load(path, 1) {
                return text;
            }
            self.sources.refused.insert(path.to_owned());
        }
        self.missing_source();
        None
    }
    /// Reads a project file next. False when it is missing or already being read.
    pub(super) fn read_file(&mut self, path: &str, role: Role) -> Result<bool> {
        let folder = self.input.folder();
        self.read_file_in(path, role, folder)
    }
    fn read_file_in(&mut self, path: &str, role: Role, folder: Rc<str>) -> Result<bool> {
        if self.input.reading(path) || self.input.files_open() >= MAX_OPEN {
            return Ok(false);
        }
        let Some(text) = self.sources.read(path)? else {
            return Ok(false);
        };
        if role == Role::Root {
            self.generated =
                text.starts_with("% Generated from the saved PaperTok Reader version.");
        }
        let body = if role == Role::Body || (role == Role::Input && self.in_body) {
            standalone_body(&text)
        } else {
            None
        };
        let whole = 0..text.len();
        let text = Text::new(text, path.into(), folder, false).part(body.unwrap_or(whole));
        self.input.push_text(text);
        Ok(true)
    }

    /// `\input`, `\include`, `\subfile`: the named file's text goes here.
    pub(super) fn include(&mut self, name: &str, role: Role) -> Result<()> {
        let folder = self.input.folder();
        self.include_in(name, role, folder)
    }
    fn include_in(&mut self, name: &str, role: Role, folder: Rc<str>) -> Result<()> {
        let name = name.trim().trim_matches('"');
        if let Some((path, _)) = self.sources.find(&folder, name, &[".tex", ""]) {
            if self.read_file_in(&path, role, folder)? {
                return Ok(());
            }
        }
        let distributed = DISTRIBUTED.contains(&name) || name.ends_with(".fd");
        if !name.is_empty() && !distributed && !self.input.in_package() {
            self.missing_source();
        }
        Ok(())
    }
    /// `\import{folder}{file}`: the file's own paths start at that folder.
    pub(super) fn import(&mut self, relative: bool) -> Result<()> {
        self.star()?;
        let mut folder = self.word()?;
        let file = self.word()?;
        if !folder.is_empty() && !folder.ends_with('/') {
            folder.push('/');
        }
        if relative {
            folder = format!("{}{folder}", self.input.folder());
        }
        self.include_in(&file, Role::Input, folder.into())
    }
    /// `\input{file}`, or the primitive's `\input file`.
    pub(super) fn input_name(&mut self) -> Result<String> {
        self.skip_spaces()?;
        if self.peek()? == Tok::Open {
            return self.word();
        }
        let mut name = String::new();
        while let Tok::Char(char) = self.peek()? {
            self.next()?;
            name.push(char);
        }
        Ok(name)
    }

    /// Reads a local package or class for the macros it defines. It runs apart from the
    /// document, so whatever its code leaves open ends with it.
    pub(super) fn read_package(&mut self, name: &str, extension: &str) -> Result<()> {
        let Some((path, _)) = self.sources.find("", name, &[extension]) else {
            return Ok(());
        };
        if self.input.reading(&path) || self.input.files_open() >= MAX_OPEN {
            return Ok(());
        }
        let Some(text) = self.sources.read(&path)? else {
            return Ok(());
        };
        self.input.barrier();
        self.input
            .push_text(Text::new(text, path.as_str().into(), "".into(), true));
        let open = std::mem::take(&mut self.open_conditionals);
        let result = self.run();
        self.open_conditionals = open;
        self.input.lift();
        result
    }
}

/// Where the body of a complete document inside `text` is, when it is one.
fn standalone_body(text: &str) -> Option<std::ops::Range<usize>> {
    if !text.contains("\\documentclass") {
        return None;
    }
    let start = text.find("\\begin{document}")? + "\\begin{document}".len();
    let end = text[start..]
        .find("\\end{document}")
        .map_or(text.len(), |at| start + at);
    Some(start..end)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_project() {
        assert_eq!(normal("./a//b.tex").as_deref(), Some("a/b.tex"));
        assert_eq!(normal("a/../b.tex").as_deref(), Some("b.tex"));
        assert_eq!(normal("../secret"), None);
        assert_eq!(normal("a/../../secret"), None);
        assert_eq!(normal("/etc/passwd"), None);
    }

    #[test]
    fn bytes_that_are_not_utf8_are_read_as_latin1() {
        assert_eq!(
            decode(b"\xef\xbb\xbfcaf\xc3\xa9\r\nx\ry"),
            "caf\u{e9}\nx\ny"
        );
        assert_eq!(decode(b"caf\xe9 \x93a\x94"), "caf\u{e9} \u{201c}a\u{201d}");
        // One stray byte does not change how the rest of the file reads.
        assert_eq!(
            decode(b"\xc3\xa9t\xc3\xa9 \xe9t\xe9 \xe2\x82\xac \xe2\x82"),
            "\u{e9}t\u{e9} \u{e9}t\u{e9} \u{20ac} \u{e2}\u{201a}"
        );
    }
}
