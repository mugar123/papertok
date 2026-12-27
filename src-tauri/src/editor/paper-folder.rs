//! The folder the file manager opens for a paper: named after it, with the PDF, the reader's highlights
//! and notes, a link to the original and the LaTeX files. The project itself stays where agents
//! and Overleaf know it, under a name nobody can read; `LaTeX` holds links to its files, so
//! an edit made from here is an edit of the paper.
use super::*;
use std::collections::BTreeMap;

const RECORD: &str = ".papertok.json";
const NOTES: &str = "Highlights and notes.md";
const PAPER_LINK: &str = if cfg!(target_os = "macos") {
    "Original paper.webloc"
} else {
    "Original paper.url"
};
const SOURCE: &str = "LaTeX";
const VERSION_SOURCE: &str = "LaTeX of My version";
/// Leaves room for " (2)" and an extension within the 255 bytes of a filename.
const NAME_BYTES: usize = 180;

/// What PaperTok wrote in the folder, so it never replaces or removes a file the reader changed.
#[derive(Default, PartialEq, Serialize, Deserialize)]
struct Record {
    paper: String,
    files: BTreeMap<String, String>,
}

#[derive(Default)]
struct Paper {
    title: String,
    byline: String,
    url: Option<String>,
}

impl Paper {
    fn from(value: Option<&serde_json::Value>) -> Self {
        let text = |field: &str| {
            value
                .and_then(|paper| paper.get(field))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        };
        let authors = value
            .and_then(|paper| paper.get("authors"))
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|author| author.get("name").and_then(serde_json::Value::as_str))
            .collect::<Vec<_>>()
            .join(", ");
        let year = value
            .and_then(|paper| paper.get("year"))
            .and_then(serde_json::Value::as_i64)
            .map(|year| format!("({year})"));
        Self {
            title: text("title").unwrap_or("Paper").into(),
            byline: [Some(authors).filter(|names| !names.is_empty()), year]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" "),
            url: text("landingPageUrl")
                .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
                .map(Into::into),
        }
    }
}

/// The title as a filename: Finder shows ":" as "/" and hides what starts with a dot, and
/// Windows refuses more characters and the names of its devices.
fn folder_name(title: &str) -> String {
    let title = title
        .chars()
        .map(|letter| match letter {
            '/' | '\\' => '-',
            letter if letter.is_control() => ' ',
            '<' | '>' | '"' | '|' | '?' | '*' if cfg!(windows) => ' ',
            letter => letter,
        })
        .collect::<String>()
        .replace(": ", " - ")
        .replace(':', "-")
        .replace('$', "");
    let mut name = String::new();
    for word in title.split_whitespace() {
        if name.len() + word.len() + 1 > NAME_BYTES {
            break;
        }
        if !name.is_empty() {
            name.push(' ');
        }
        name.push_str(word);
    }
    let name = name.trim_matches(|letter: char| letter == '.' || letter == ' ');
    if name.is_empty() {
        "Paper".into()
    } else if cfg!(windows) && is_device(name) {
        format!("Paper {name}")
    } else {
        name.into()
    }
}

/// Windows opens these as devices, whatever extension follows.
fn is_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    let stem = stem.to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|port| matches!(port.as_bytes(), [b'1'..=b'9']))
}

fn numbered(stem: &str, extension: Option<&str>, taken: impl Fn(&str) -> bool) -> String {
    (1..)
        .map(|count| {
            let number = if count == 1 {
                String::new()
            } else {
                format!(" ({count})")
            };
            let extension = extension
                .map(|extension| format!(".{extension}"))
                .unwrap_or_default();
            format!("{stem}{number}{extension}")
        })
        .find(|name| !taken(name))
        .expect("an unused number exists")
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn record(folder: &Path) -> Option<Record> {
    if !fs::symlink_metadata(folder).ok()?.is_dir() {
        return None;
    }
    let bytes = files::read_bytes(&folder.join(RECORD), 1024 * 1024).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// The paper's folder under its current title. It keeps its number while the title is the same.
fn place(library: &Path, paper: &str, name: &str) -> Result<PathBuf> {
    files::private_dir(library)?;
    let own = fs::read_dir(library)
        .map_err(|error| error.to_string())?
        .filter_map(|entry| Some(entry.ok()?.path()))
        .find(|folder| record(folder).is_some_and(|record| record.paper == paper));
    if let Some(folder) = &own {
        let current = folder
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let number = current
            .strip_prefix(name)
            .and_then(|rest| rest.strip_prefix(" (")?.strip_suffix(')'));
        if current == name
            || number
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|digit| digit.is_ascii_digit()))
        {
            return Ok(folder.clone());
        }
    }
    let folder = library.join(numbered(name, None, |name| exists(&library.join(name))));
    match own {
        Some(own) => fs::rename(own, &folder).map_err(|error| error.to_string())?,
        None => files::private_dir(&folder)?,
    }
    Ok(folder)
}

fn unchanged(path: &Path, written: Option<&String>) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
        && written.is_some_and(|hash| fs::read(path).is_ok_and(|bytes| digest(&bytes) == *hash))
}

/// The reader's own file keeps its contents under another name.
fn set_aside(path: &Path) -> Result<()> {
    let folder = path.parent().ok_or("Missing paper folder")?;
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or("A filename is invalid.")?;
    let extension = path.extension().and_then(|extension| extension.to_str());
    let name = numbered(&format!("{stem} - edited"), extension, |name| {
        exists(&folder.join(name))
    });
    fs::rename(path, folder.join(name)).map_err(|error| error.to_string())
}

fn put(folder: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let staged = source::Staging::new(folder)?;
    let temporary = staged.path().join("file");
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    fs::rename(temporary, folder.join(name)).map_err(|error| error.to_string())
}

fn write_files(folder: &Path, paper: &str, wanted: BTreeMap<String, Vec<u8>>) -> Result<()> {
    let before = record(folder).unwrap_or_default();
    for (name, hash) in &before.files {
        if !wanted.contains_key(name) && unchanged(&folder.join(name), Some(hash)) {
            fs::remove_file(folder.join(name)).map_err(|error| error.to_string())?;
        }
    }
    let mut after = Record {
        paper: paper.into(),
        files: BTreeMap::new(),
    };
    for (name, bytes) in wanted {
        let path = folder.join(&name);
        let hash = digest(&bytes);
        if !unchanged(&path, Some(&hash)) {
            if exists(&path) && !unchanged(&path, before.files.get(&name)) {
                set_aside(&path)?;
            }
            put(folder, &name, &bytes)?;
        }
        after.files.insert(name, hash);
    }
    if after != before {
        put(
            folder,
            RECORD,
            &serde_json::to_vec(&after).map_err(|error| error.to_string())?,
        )?;
    }
    Ok(())
}

/// Finder names a linked folder after the folder it leads to, which for a project is a
/// hash, so each of its entries is linked instead.
#[cfg(unix)]
fn link_source(folder: &Path, name: &str, source: Option<&Path>) -> Result<()> {
    let links = folder.join(name);
    let mut wanted = BTreeMap::new();
    if let Some(source) = source {
        for entry in fs::read_dir(source).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_name().to_string_lossy().starts_with('.') {
                wanted.insert(entry.file_name(), entry.path());
            }
        }
        files::private_dir(&links)?;
    } else if !links.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&links).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        let Some(name) = path.file_name() else {
            continue;
        };
        let target = fs::read_link(&path).ok();
        if target.is_some() && target.as_ref() == wanted.get(name) {
            wanted.remove(name);
        } else if target.is_some() {
            fs::remove_file(&path).map_err(|error| error.to_string())?;
        } else if wanted.contains_key(name) {
            set_aside(&path)?;
        }
    }
    for (name, target) in wanted {
        platform::symlink(target, links.join(name)).map_err(|error| error.to_string())?;
    }
    if source.is_none() {
        // Fails, and should, when the reader keeps files of their own in it.
        let _ = fs::remove_dir(&links);
    }
    Ok(())
}

/// Most Windows accounts cannot link files, and every one can make a junction to a folder,
/// which Explorer shows under the junction's own name.
#[cfg(windows)]
fn link_source(folder: &Path, name: &str, source: Option<&Path>) -> Result<()> {
    let link = folder.join(name);
    match fs::read_link(&link) {
        Ok(target) if Some(target.as_path()) == source => return Ok(()),
        // Removes the junction, not what it leads to.
        Ok(_) => fs::remove_dir(&link).map_err(|error| error.to_string())?,
        Err(_) if source.is_some() && exists(&link) => set_aside(&link)?,
        Err(_) => {}
    }
    let Some(source) = source else {
        return Ok(());
    };
    platform::create_junction(&link, source)
        .map_err(|_| String::from("The paper's LaTeX could not be linked in its folder."))
}

fn quoted(text: &str) -> String {
    text.trim()
        .lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn notes(
    paper: &Paper,
    marks: &[reader_annotations::Mark],
    source_notes: &[EditorAnnotation],
) -> Option<String> {
    if marks.is_empty() && source_notes.is_empty() {
        return None;
    }
    let mut parts = vec![format!("# {}", paper.title)];
    parts.extend(Some(paper.byline.clone()).filter(|byline| !byline.is_empty()));
    parts.extend(paper.url.as_ref().map(|url| format!("<{url}>")));
    for mark in marks {
        parts.push(quoted(&mark.quote));
        if let Some(note) = mark
            .note
            .as_deref()
            .map(str::trim)
            .filter(|note| !note.is_empty())
        {
            parts.push(match mark.author {
                reader_annotations::Author::Reader => note.into(),
                reader_annotations::Author::Explanation => format!("AI explanation: {note}"),
                reader_annotations::Author::Agent => format!("Your agent: {note}"),
            });
        }
    }
    if !source_notes.is_empty() {
        parts.push("## Notes in the LaTeX".into());
        for note in source_notes {
            parts.push(quoted(&note.quote));
            parts.push(format!("{} ({})", note.note.trim(), note.path));
        }
    }
    Some(parts.join("\n\n") + "\n")
}

/// The link as the file manager opens it: a `.webloc` on macOS, a `.url` elsewhere.
fn link(url: &str) -> String {
    if cfg!(not(target_os = "macos")) {
        let url: String = url.chars().filter(|letter| !letter.is_control()).collect();
        return format!("[InternetShortcut]\r\nURL={url}\r\n");
    }
    let url = url
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>URL</key><string>{url}</string></dict></plist>\n"
    )
}

fn arrange(
    library: &Path,
    key: &str,
    paper: &Paper,
    root: &Path,
    marks: &[reader_annotations::Mark],
) -> Result<PathBuf> {
    let project = Some(root).filter(|root| has_source_project(root));
    let version = reader::current_source_id(root)
        .ok()
        .flatten()
        .and_then(|id| reader_source::folder(root, &id).ok());
    // A damaged PDF or notes file has its own message in the Reader and the Editor.
    let pdf = reader::shown_pdf(root).ok().flatten();
    let source_notes = project
        .and_then(|root| files::read_annotations(root).ok())
        .map(|document| document.annotations)
        .unwrap_or_default();
    if project.is_none() && version.is_none() && pdf.is_none() {
        return Err(concat!("This paper has no files on ", this_computer!(), " yet.").into());
    }
    let id = digest(key.as_bytes());
    let name = folder_name(&paper.title);
    let folder = place(library, &id, &name)?;
    let mut wanted = BTreeMap::new();
    if let Some(pdf) = pdf {
        wanted.insert(format!("{name}.pdf"), pdf);
    }
    if let Some(notes) = notes(paper, marks, &source_notes) {
        wanted.insert(NOTES.into(), notes.into_bytes());
    }
    if let Some(url) = &paper.url {
        wanted.insert(PAPER_LINK.into(), link(url).into_bytes());
    }
    write_files(&folder, &id, wanted)?;
    link_source(&folder, SOURCE, project.or(version.as_deref()))?;
    link_source(
        &folder,
        VERSION_SOURCE,
        version.as_deref().filter(|_| project.is_some()),
    )?;
    Ok(folder)
}

/// Where one account's folders are; deleting the account removes it.
pub(super) fn library(data_dir: &Path, uid: &str) -> PathBuf {
    data_dir.join("papers").join(digest(uid.as_bytes()))
}

/// A new PDF reaches a folder the reader has already opened; one they never asked for is not made.
pub(super) fn refresh(app: &AppHandle, lease: &Session, paper_key: &str) {
    let paper = digest(paper_key.as_bytes());
    let opened = fs::read_dir(library(&app.data_dir, &lease.uid)).is_ok_and(|entries| {
        entries
            .filter_map(std::result::Result::ok)
            .any(|entry| record(&entry.path()).is_some_and(|record| record.paper == paper))
    });
    if opened {
        // The build is saved already; opening the folder again repeats this and reports what fails.
        let _ = open(app, lease, paper_key);
    }
}

/// Brings the paper's folder up to date and returns it.
pub(super) fn open(app: &AppHandle, lease: &Session, paper_key: &str) -> Result<PathBuf> {
    let _guard = lease.lock()?;
    let root = root_path(app, &lease.uid, paper_key)?;
    let paper = Paper::from(library::paper(app, lease, paper_key)?.as_ref());
    let marks = reader_annotations::marks(&root, lease, paper_key)?;
    lease.commit(|| {
        arrange(
            &library(&app.data_dir, &lease.uid),
            paper_key,
            &paper,
            &root,
            &marks,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper(title: &str) -> Paper {
        Paper::from(Some(&serde_json::json!({
            "title": title, "authors": [{"name": "Ada Lovelace"}, {"name": "Alan Turing"}], "year": 2026,
            "landingPageUrl": "https://arxiv.org/abs/2612.00001?a=1&b=2",
        })))
    }

    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != RECORD)
            .collect();
        names.sort();
        names
    }

    fn project(at: &Path) -> PathBuf {
        let root = at.join("0f3a");
        files::private_dir(&root.join("figures")).unwrap();
        fs::write(
            root.join("main.tex"),
            "\\documentclass{article}\\begin{document}Text\\end{document}",
        )
        .unwrap();
        fs::write(root.join("figures/one.png"), "image").unwrap();
        project::open(&root).unwrap();
        fs::write(root.join(".research/papertok-source"), "arxiv").unwrap();
        root
    }

    fn mark(
        quote: &str,
        note: Option<&str>,
        author: reader_annotations::Author,
    ) -> reader_annotations::Mark {
        reader_annotations::Mark {
            quote: quote.into(),
            note: note.map(Into::into),
            author,
        }
    }

    #[test]
    fn the_folder_is_named_after_the_paper_and_its_latex_is_the_live_one() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project(temporary.path());
        let library = temporary.path().join("papers");
        let marks = [
            mark(
                "A claim.",
                Some("Check this."),
                reader_annotations::Author::Reader,
            ),
            mark(
                "A term.",
                Some("It means…"),
                reader_annotations::Author::Explanation,
            ),
        ];
        let folder = arrange(
            &library,
            "arxiv:1",
            &paper("Attention: is it all/you $need$?"),
            &root,
            &marks,
        )
        .unwrap();
        assert_eq!(
            folder.file_name().unwrap(),
            if cfg!(windows) {
                "Attention - is it all-you need"
            } else {
                "Attention - is it all-you need?"
            }
        );
        assert_eq!(names(&folder), [NOTES, SOURCE, PAPER_LINK]);
        assert_eq!(
            fs::read_to_string(folder.join(NOTES)).unwrap(),
            "# Attention: is it all/you $need$?\n\nAda Lovelace, Alan Turing (2026)\n\n<https://arxiv.org/abs/2612.00001?a=1&b=2>\n\n> A claim.\n\nCheck this.\n\n> A term.\n\nAI explanation: It means…\n"
        );
        assert!(fs::read_to_string(folder.join(PAPER_LINK))
            .unwrap()
            .contains(if cfg!(target_os = "macos") {
                "a=1&amp;b=2"
            } else {
                "a=1&b=2"
            }));
        let visible_source: Vec<String> = names(&folder.join(SOURCE))
            .into_iter()
            .filter(|entry| !cfg!(windows) || !entry.starts_with('.'))
            .collect();
        assert_eq!(visible_source, ["figures", "main.tex"]);
        fs::write(
            folder.join(SOURCE).join("main.tex"),
            "Edited in another app",
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Edited in another app"
        );
    }

    #[test]
    fn opening_it_again_follows_the_project_and_keeps_what_the_reader_wrote() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project(temporary.path());
        let library = temporary.path().join("papers");
        let first = [mark("One.", None, reader_annotations::Author::Reader)];
        let folder = arrange(&library, "arxiv:1", &paper("Paper"), &root, &first).unwrap();
        fs::write(folder.join(NOTES), "My own summary").unwrap();
        fs::write(folder.join("slides.key"), "mine").unwrap();
        fs::remove_file(root.join("main.tex")).unwrap();
        fs::write(root.join("article.tex"), "New main file").unwrap();
        let second = [mark("Two.", None, reader_annotations::Author::Agent)];
        assert_eq!(
            arrange(&library, "arxiv:1", &paper("Paper"), &root, &second).unwrap(),
            folder
        );
        assert_eq!(
            names(&folder),
            [
                "Highlights and notes - edited.md",
                NOTES,
                SOURCE,
                PAPER_LINK,
                "slides.key"
            ]
        );
        assert_eq!(
            fs::read_to_string(folder.join("Highlights and notes - edited.md")).unwrap(),
            "My own summary"
        );
        assert!(fs::read_to_string(folder.join(NOTES))
            .unwrap()
            .contains("> Two."));
        let visible_source: Vec<String> = names(&folder.join(SOURCE))
            .into_iter()
            .filter(|entry| !cfg!(windows) || !entry.starts_with('.'))
            .collect();
        assert_eq!(visible_source, ["article.tex", "figures"]);
        // Without highlights left, only the file PaperTok wrote goes.
        arrange(&library, "arxiv:1", &paper("Paper"), &root, &[]).unwrap();
        assert_eq!(
            names(&folder),
            [
                "Highlights and notes - edited.md",
                SOURCE,
                PAPER_LINK,
                "slides.key"
            ]
        );
    }

    #[test]
    fn a_new_title_renames_the_folder_and_two_papers_never_share_one() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project(temporary.path());
        let library = temporary.path().join("papers");
        let one = arrange(&library, "arxiv:1", &paper("Survey"), &root, &[]).unwrap();
        let two = arrange(&library, "arxiv:2", &paper("Survey"), &root, &[]).unwrap();
        assert_eq!(two.file_name().unwrap(), "Survey (2)");
        assert_eq!(
            arrange(&library, "arxiv:2", &paper("Survey"), &root, &[]).unwrap(),
            two
        );
        let renamed = arrange(&library, "arxiv:1", &paper("Survey of agents"), &root, &[]).unwrap();
        assert_eq!(renamed.file_name().unwrap(), "Survey of agents");
        assert!(!one.exists());
        assert_eq!(names(&library), ["Survey (2)", "Survey of agents"]);
        assert_eq!(
            arrange(&library, "arxiv:2", &paper("Survey"), &root, &[]).unwrap(),
            two
        );
    }

    #[test]
    fn digits_at_the_end_of_a_title_are_not_a_folder_number() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = project(temporary.path());
        let library = temporary.path().join("papers");
        let open = |title| arrange(&library, "arxiv:1", &paper(title), &root, &[]).unwrap();
        let old = open("GPT2");
        fs::write(old.join("notes.txt"), "mine").unwrap();
        let renamed = open("GPT");
        assert_eq!(renamed.file_name().unwrap(), "GPT");
        assert!(!old.exists());
        assert_eq!(fs::read(renamed.join("notes.txt")).unwrap(), b"mine");
    }

    #[test]
    fn a_version_without_a_project_brings_its_pdf_under_the_papers_name() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = temporary.path().join("0f3a");
        files::private_dir(&root.join(".research")).unwrap();
        let library = temporary.path().join("papers");
        assert!(arrange(&library, "arxiv:1", &paper("Paper"), &root, &[]).is_err());
        assert!(!library.exists());
        let native =
            serde_json::json!({"body": [{"t":"p","children":[{"t":"text","text":"Mine."}]}]});
        let saved = reader::persist_native(&root, &"1".repeat(64), native).unwrap();
        reader::select(&root, Some(&saved.build_id)).unwrap();
        reader::attach_pdf(&root, &saved.build_id, b"%PDF-1.6 mine").unwrap();
        let folder = arrange(&library, "arxiv:1", &paper("Paper"), &root, &[]).unwrap();
        assert_eq!(names(&folder), [PAPER_LINK, "Paper.pdf"]);
        assert_eq!(
            fs::read(folder.join("Paper.pdf")).unwrap(),
            b"%PDF-1.6 mine"
        );
    }

    #[test]
    fn any_title_is_a_usable_name() {
        assert_eq!(folder_name("..."), "Paper");
        assert_eq!(folder_name(".hidden\ttitle."), "hidden title");
        assert!(folder_name(&"palabra ".repeat(80)).len() <= NAME_BYTES);
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_handles_percent_vars_and_long_paths() {
        let temporary = source::Staging::new(&std::env::temp_dir()).unwrap();
        let base = temporary
            .path()
            .join("café & %TEMP%")
            .join("nested_segment_".repeat(6));
        files::private_dir(&base).unwrap();
        let root = project(&base);
        let library = base.join("papers");
        let long_title = "palabra ".repeat(80);
        let folder = arrange(&library, "arxiv:long", &paper(&long_title), &root, &[]).unwrap();
        let junction = folder.join(SOURCE);
        assert!(
            junction.to_string_lossy().len() > 260,
            "expected junction path longer than MAX_PATH: {}",
            junction.display()
        );
        let target = fs::read_link(&junction).unwrap();
        assert!(
            target.to_string_lossy().contains("%TEMP%"),
            "junction target must preserve literal %TEMP%: {}",
            target.display()
        );
        fs::write(junction.join("main.tex"), "Edited through long junction").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Edited through long junction"
        );
        // Removing the junction must not delete the original project files.
        link_source(&folder, SOURCE, None).unwrap();
        assert!(!exists(&junction));
        assert_eq!(
            fs::read_to_string(root.join("main.tex")).unwrap(),
            "Edited through long junction"
        );
    }
}
