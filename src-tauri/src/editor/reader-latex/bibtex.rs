//! Reading `.bib` files, and the data lists biber writes in a `.bbl`.
use super::*;

/// A cited work as its database gives it, still in TeX.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Entry {
    pub key: String,
    pub kind: String,
    pub fields: HashMap<String, String>,
    pub names: Vec<Name>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Name {
    pub family: String,
    pub given: String,
}

impl Name {
    /// `and others` in a `.bib` file.
    pub fn is_others(&self) -> bool {
        self.family == "others" && self.given.is_empty()
    }
}

impl Entry {
    /// The first of `names` the entry has, unless it is empty.
    pub fn field(&self, names: &[&str]) -> Option<&str> {
        names
            .iter()
            .filter_map(|name| self.fields.get(*name))
            .map(|value| value.trim())
            .find(|value| !value.is_empty())
    }
}

/// A reader over text that never leaves a character boundary.
struct Scan<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Scan<'a> {
    fn new(text: &'a str) -> Self {
        Self { text, at: 0 }
    }
    fn rest(&self) -> &'a str {
        &self.text[self.at..]
    }
    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }
    fn next(&mut self) -> Option<char> {
        let char = self.peek()?;
        self.at += char.len_utf8();
        Some(char)
    }
    fn skip_space(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.next();
        }
    }
    fn take(&mut self, char: char) -> bool {
        self.skip_space();
        let found = self.peek() == Some(char);
        if found {
            self.next();
        }
        found
    }
    /// Moves past the next `text`. False when there is none.
    fn find(&mut self, text: &str) -> bool {
        match self.rest().find(text) {
            Some(found) => {
                self.at += found + text.len();
                true
            }
            None => false,
        }
    }
    fn word(&mut self) -> &'a str {
        self.skip_space();
        let start = self.at;
        while self
            .peek()
            .is_some_and(|char| !char.is_whitespace() && !"{}(),=\"#%\\".contains(char))
        {
            self.next();
        }
        &self.text[start..self.at]
    }
    /// The content of the group that opens here with `{`.
    fn group(&mut self) -> Option<&'a str> {
        if !self.take('{') {
            return None;
        }
        self.until_close('}')
    }
    /// Up to `close` outside every brace, which is read too.
    fn until_close(&mut self, close: char) -> Option<&'a str> {
        let start = self.at;
        let mut depth = 0usize;
        while let Some(char) = self.next() {
            match char {
                '\\' => {
                    self.next();
                }
                char if char == close && depth == 0 => {
                    return Some(&self.text[start..self.at - char.len_utf8()]);
                }
                '{' => depth += 1,
                '}' => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
        None
    }
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

/// The abbreviations a `.bib` file defines with `@string`.
struct Strings {
    known: HashMap<String, String>,
    /// How much text they may still write out: each can name others, and grow with them.
    left: usize,
}

/// The entries of a `.bib` file whose key is `wanted`, with their abbreviations written out.
pub(super) fn read(text: &str, wanted: impl Fn(&str) -> bool) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut strings = Strings {
        known: HashMap::new(),
        left: TEXT_LIMIT,
    };
    let mut scan = Scan::new(text);
    while scan.find("@") {
        let kind = scan.word().to_ascii_lowercase();
        let close = if scan.take('{') {
            '}'
        } else if scan.take('(') {
            ')'
        } else {
            continue;
        };
        match kind.as_str() {
            "comment" | "preamble" => {
                let start = scan.at;
                if scan.until_close(close).is_none() {
                    scan.at = start;
                }
            }
            "string" => {
                let name = scan.word().to_ascii_lowercase();
                if scan.take('=') {
                    let value = value(&mut scan, Some(&mut strings));
                    strings.known.insert(name, value);
                }
            }
            _ => {
                let mut entry = Entry {
                    kind,
                    ..Entry::default()
                };
                scan.skip_space();
                let start = scan.at;
                while scan
                    .peek()
                    .is_some_and(|char| char != ',' && char != close && char != '\n')
                {
                    scan.next();
                }
                entry.key = scan.text[start..scan.at].trim().to_owned();
                let wanted = !entry.key.is_empty() && wanted(&entry.key);
                loop {
                    while scan.take(',') {}
                    let name = scan.word().to_ascii_lowercase();
                    if name.is_empty() || !scan.take('=') {
                        break;
                    }
                    let value = value(&mut scan, wanted.then_some(&mut strings));
                    if wanted {
                        entry.fields.entry(name).or_insert(value);
                    }
                }
                if wanted {
                    let authors = entry.field(&["author", "editor"]).unwrap_or("");
                    entry.names = names(authors);
                    entries.push(entry);
                }
            }
        }
    }
    entries
}

/// `{…}`, `"…"`, a number or an abbreviation, joined with `#`. An abbreviation stays as its
/// name without `strings`, or once they have written out all they may.
fn value(scan: &mut Scan, mut strings: Option<&mut Strings>) -> String {
    let mut out = String::new();
    loop {
        scan.skip_space();
        match scan.peek() {
            Some('{') => out.push_str(scan.group().unwrap_or("")),
            Some('"') => {
                scan.next();
                out.push_str(scan.until_close('"').unwrap_or(""));
            }
            _ => {
                let word = scan.word();
                let name = word.to_ascii_lowercase();
                let written = strings.as_mut().and_then(|strings| {
                    let value = strings.known.get(&name)?;
                    strings.left = strings.left.checked_sub(value.len())?;
                    Some(value)
                });
                match written {
                    Some(value) => out.push_str(value),
                    None if MONTHS.contains(&name.as_str()) => {}
                    None => out.push_str(word),
                }
            }
        }
        if !scan.take('#') {
            return out;
        }
    }
}

/// `text` cut where `cut` finds a separator outside braces.
fn split(text: &str, cut: impl Fn(&str) -> Option<usize>) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut skip = 0;
    for (at, char) in text.char_indices() {
        if at < skip {
            continue;
        }
        match char {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            _ if depth == 0 => {
                if let Some(length) = cut(&text[at..]) {
                    parts.push(&text[start..at]);
                    start = at + length;
                    skip = start;
                }
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    parts
}

/// The authors of `Last, First and First von Last and others`.
pub(super) fn names(text: &str) -> Vec<Name> {
    let text = model::clean(text);
    split(&text, |rest| {
        rest.get(..5)
            .is_some_and(|word| word.eq_ignore_ascii_case(" and "))
            .then_some(5)
    })
    .into_iter()
    .map(str::trim)
    .filter(|name| !name.is_empty())
    .map(|name| {
        let parts = split(name, |rest| rest.starts_with(',').then_some(1));
        if let [family, .., given] = parts.as_slice() {
            return Name {
                family: family.trim().to_owned(),
                given: given.trim().to_owned(),
            };
        }
        let words = split(name, |rest| rest.starts_with(' ').then_some(1));
        // `Ludwig van Beethoven`: the family name starts at its first lowercase word.
        let first = words
            .iter()
            .enumerate()
            .take(words.len() - 1)
            .find(|(at, word)| *at > 0 && word.starts_with(|c: char| c.is_lowercase()))
            .map_or(words.len() - 1, |(at, _)| at);
        Name {
            family: words[first..].join(" "),
            given: words[..first].join(" "),
        }
    })
    .collect()
}

/// Whether a `.bbl` holds biber's data and not a `thebibliography`.
pub(super) fn is_data(text: &str) -> bool {
    text.contains("\\endentry") && text.contains("\\entry{")
}

/// The entries of the first data list in biber's `.bbl`, in the order it prints them.
pub(super) fn read_data(text: &str) -> Vec<Entry> {
    let text = match text.find("\\enddatalist") {
        Some(end) => &text[..end],
        None => text,
    };
    let mut entries = Vec::new();
    for part in text.split("\\entry{").skip(1) {
        let body = part.split("\\endentry").next().unwrap_or(part);
        let mut scan = Scan::new(body);
        let Some(key) = scan.until_close('}') else {
            continue;
        };
        let mut entry = Entry {
            key: key.trim().to_owned(),
            kind: scan.group().unwrap_or("").to_owned(),
            ..Entry::default()
        };
        while scan.find("\\") {
            match scan.word() {
                "field" | "strng" | "range" => {
                    if let (Some(name), Some(value)) = (scan.group(), scan.group()) {
                        entry
                            .fields
                            .insert(name.to_owned(), value.replace("\\bibrangedash", "--"));
                    }
                }
                "list" => {
                    let name = scan.group().unwrap_or("").to_owned();
                    scan.group();
                    let value = scan.group().unwrap_or("").replace("%\n", "");
                    entry.fields.insert(name, value);
                }
                "verb" => {
                    // \verb{doi}, a line `\verb 10.…`, then \endverb.
                    if let Some(name) = scan.group() {
                        let name = name.to_owned();
                        if scan.find("\\verb ") {
                            let line = scan.rest().lines().next().unwrap_or("");
                            entry.fields.insert(name, line.trim().to_owned());
                        }
                    }
                }
                "name" => {
                    let role = scan.group().unwrap_or("").to_owned();
                    scan.group();
                    scan.group();
                    let list = scan.group().unwrap_or("");
                    let known = role == "author" || entry.names.is_empty() && role == "editor";
                    if known {
                        entry.names = data_names(list);
                    }
                }
                _ => {}
            }
        }
        entries.push(entry);
    }
    entries
}
fn data_names(list: &str) -> Vec<Name> {
    // Each person's block has one `family=`; `familyi=` is its initial.
    let part = |text: &str, key: &str| {
        let at = text.find(&format!("{key}={{"))? + key.len() + 1;
        Scan::new(&text[at..]).group().map(model::clean)
    };
    list.split("hash=")
        .skip(1)
        .filter_map(|person| {
            let family = part(person, "family")?;
            let prefix = part(person, "prefix")
                .map(|prefix| prefix + " ")
                .unwrap_or_default();
            Some(Name {
                family: prefix + &family,
                given: part(person, "given").unwrap_or_default(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_database_reads_strings_quotes_and_broken_entries() {
        let entries = read(
            r#"@string{jfm = "J. Fluid " # {Mech.}}
            @Article{taylor:23, author = "Taylor, G. I. and Ludwig van Beethoven and others",
              title={Stability of a {V}iscous {L}iquid}, journal=jfm, year = 1923, month = jan}
            @comment{ignored}
            @book(knuth, title = {The {\TeX}book}, publisher = {A--W},)
            @misc{open, title = {never closed"#,
            |_| true,
        );
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].key, "taylor:23");
        assert_eq!(entries[0].field(&["journal"]), Some("J. Fluid Mech."));
        assert_eq!(entries[0].field(&["year"]), Some("1923"));
        assert_eq!(
            entries[0]
                .names
                .iter()
                .map(|name| name.family.as_str())
                .collect::<Vec<_>>(),
            ["Taylor", "van Beethoven", "others"]
        );
        assert_eq!(entries[1].field(&["title"]), Some("The {\\TeX}book"));
    }

    #[test]
    fn abbreviations_that_multiply_stop_being_written_out() {
        // s10 is 16 KB long, and a thousand works name it.
        let mut text = format!("@string{{s0 = {{{}}}}}\n", "x".repeat(16));
        for at in 1..=10 {
            text.push_str(&format!("@string{{s{at} = s{0} # s{0}}}\n", at - 1));
        }
        for at in 0..1000 {
            text.push_str(&format!("@misc{{k{at}, title = s10 # {{ on}}}}\n"));
        }
        let entries = read(&text, |_| true);
        assert_eq!(entries.len(), 1000);
        let title = |at: usize| entries[at].fields["title"].clone();
        assert_eq!(title(0), "x".repeat(16 * 1024) + " on");
        assert_eq!(title(999), "s10 on");
        // The works nobody asks for leave the others theirs.
        let entries = read(&text, |key| key == "k999");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].fields["title"], title(0));
    }

    #[test]
    fn biber_data_reads_as_entries() {
        let entries = read_data(
            "\\refsection{0}\n\\datalist[entry]{nty/global}\n\\entry{noether}{article}{}\n\
             \\name{author}{1}{}{%\n{{hash=1a}{%\nfamily={Noether},\nfamilyi={N\\bibinitperiod},\n\
             given={Emmy},\ngiveni={E\\bibinitperiod}}}%\n}\n\\field{title}{Invariante}\n\
             \\field{year}{1918}\n\\verb{doi}\n\\verb 10.1000/xyz\n\\endverb\n\\endentry\n\\enddatalist",
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].names,
            [Name {
                family: "Noether".into(),
                given: "Emmy".into()
            }]
        );
        assert_eq!(entries[0].field(&["doi"]), Some("10.1000/xyz"));
        assert_eq!(entries[0].field(&["year"]), Some("1918"));
    }
}
