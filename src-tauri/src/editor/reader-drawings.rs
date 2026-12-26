//! Renders the figures a paper draws with code (TikZ, pgfplots, circuitikz) with the TeX
//! installed on this computer: each one alone, as a one-page PDF the size of the drawing. Its
//! PostScript figures become PDFs too, with the Ghostscript that comes with TeX. Both are as
//! untrusted as the paper, and have what the paper's own build has: the sandbox of
//! `tex_tools`, and the paper's files to read. The PDFs are kept by content for the account.
use super::*;
use reader_latex::Drawing;
use std::{
    cell::Cell,
    time::{Instant, SystemTime},
};

/// Bumped whenever the same drawing can render differently for a reason its text does not show.
pub(super) const FORMAT_VERSION: u32 = 1;
/// Inside the account folder, beside the conversions.
const FOLDER: &str = ".reader-drawings";
/// The most one drawing may take, and all the drawings of one conversion together.
const DRAWING_TIME: Duration = Duration::from_secs(20);
const CONVERSION_TIME: Duration = Duration::from_secs(60);
/// A drawing keeps two: its PDF and the list of files it reads.
const MAX_FILES: usize = 2048;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
/// The most the list of files a drawing reads may weigh.
const READS_LIMIT: u64 = 1024 * 1024;

/// What the rendering of a document's drawings depended on.
pub(super) enum Outcome {
    /// The document has no drawing.
    NoDrawings,
    /// Every drawing was rendered, or cannot be with the TeX installed now.
    Settled,
    /// Some drawing was neither rendered nor found impossible: another conversion goes on.
    Unfinished,
}

/// Renders the drawings of one conversion.
///
/// A document does not stay unfinished for lack of time. Every conversion starts with the
/// whole `time`, and what an earlier one settled costs none of it: a rendered drawing is
/// answered from its PDF, and one that cannot be from its mark. The first drawing left thus
/// has its whole `limit`, which ends with a PDF or a mark, so each conversion settles at
/// least one more.
pub(super) struct Renderer {
    cache: PathBuf,
    source: PathBuf,
    revision: String,
    installed: Option<String>,
    limit: Duration,
    time: Duration,
    spent: Cell<Duration>,
    asked: Cell<bool>,
    unfinished: Cell<bool>,
}

/// Why a drawing has no PDF.
enum Failure {
    /// The figure cannot be rendered by what is installed.
    Figure,
    /// It was stopped before it ended.
    Stopped,
    /// The disk or the system failed, which says nothing about the figure.
    Ours,
}

/// Which programs render figures here, or `None` without any. The answer changes when one is
/// updated or TeX gets a package, as far as TeX Live's own file lists show it.
pub(super) fn installation() -> Option<String> {
    let modified = |path: &Path| {
        let time = fs::metadata(path).ok()?.modified().ok()?;
        Some(time.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_nanos())
    };
    let mut found = String::new();
    for name in ["pdflatex", "gs"] {
        let Ok(program) = platform::canonicalize(tex_tools::locate(name)) else {
            continue;
        };
        found.push_str(&format!("{} {:?}\n", program.display(), modified(&program)));
        for folder in program.ancestors().skip(1) {
            for list in ["texmf-dist/ls-R", "texmf-local/ls-R"] {
                if let Some(time) = modified(&folder.join(list)) {
                    found.push_str(&format!("{time}\n"));
                }
            }
        }
    }
    (!found.is_empty()).then_some(found)
}

impl Renderer {
    /// For the paper in `source`, which it only reads and whose `reader::source_revision` is
    /// `revision`. With nothing `installed`, by its `installation`, it answers with the
    /// figures already kept for `account`.
    pub(super) fn new(
        account: &Path,
        source: &Path,
        revision: &str,
        installed: Option<&str>,
    ) -> Result<Self> {
        Ok(Self {
            cache: account.join(FOLDER),
            source: platform::canonicalize(source).map_err(|error| error.to_string())?,
            revision: revision.into(),
            installed: installed.map(Into::into),
            limit: DRAWING_TIME,
            time: CONVERSION_TIME,
            spent: Cell::default(),
            asked: Cell::default(),
            unfinished: Cell::default(),
        })
    }

    pub(super) fn outcome(&self) -> Outcome {
        if !self.asked.get() {
            Outcome::NoDrawings
        } else if self.unfinished.get() {
            Outcome::Unfinished
        } else {
            Outcome::Settled
        }
    }

    /// Where the PDF is kept: by the figure's text and the files of the paper in `reads`, with
    /// their content. `None` when one of them is gone.
    fn kept(&self, figure: &str, reads: &[String]) -> Option<PathBuf> {
        let mut hash = Sha256::new();
        hash.update(format!("{FORMAT_VERSION}\n{}\n", digest(figure.as_bytes())));
        for path in reads {
            let file = files::safe_file(&self.source, path).ok()?;
            let bytes = files::read_bytes(&file, PROJECT_LIMIT).ok()?;
            hash.update(format!("{path}\0{}\n", digest(&bytes)));
        }
        Some(self.cache.join(format!("{:x}.pdf", hash.finalize())))
    }

    /// The empty file that says `figure` cannot be rendered by this `installation`: in any
    /// source, or only in the one of `revision`.
    fn mark(&self, figure: &str, installation: &str, revision: Option<&str>) -> PathBuf {
        let revision = revision.unwrap_or("any source");
        let figure = digest(figure.as_bytes());
        let name = format!("{FORMAT_VERSION}\n{installation}\n{revision}\n{figure}");
        self.cache
            .join(format!("{}.failed", digest(name.as_bytes())))
    }

    /// Beside the place of the figure's text alone: the paper's files that text reads. A file
    /// it looks for and does not find is not among them, so adding one later does not render
    /// the drawing again.
    fn reads_file(&self, figure: &str) -> Option<PathBuf> {
        Some(self.kept(figure, &[])?.with_extension("json"))
    }

    fn saved(&self, figure: &str) -> Option<PathBuf> {
        let list = self.reads_file(figure)?;
        let reads: Vec<String> = match files::read_bytes(&list, READS_LIMIT) {
            Ok(bytes) => {
                touch(&list)?;
                serde_json::from_slice(&bytes).ok()?
            }
            Err(_) => Vec::new(),
        };
        let kept = self.kept(figure, &reads)?;
        let bytes = files::read_bytes(&kept, reader_document::ASSET_LIMIT).ok()?;
        if !one_page(&bytes) {
            return None;
        }
        touch(&kept)?;
        Some(kept)
    }

    /// Runs the tool in a folder of its own and keeps the page it leaves.
    fn run(
        &self,
        figure: &str,
        tool: &Tool,
        started: Instant,
        stop: &dyn Fn() -> bool,
    ) -> std::result::Result<PathBuf, Failure> {
        files::private_dir(&self.cache).map_err(|_| Failure::Ours)?;
        let staged = source::Staging::new(&self.cache).map_err(|_| Failure::Ours)?;
        let staging = platform::canonicalize(staged.path()).map_err(|_| Failure::Ours)?;
        fs::create_dir(staging.join("home")).map_err(|_| Failure::Ours)?;
        let (program, arguments): (&str, &[&str]) = match tool {
            Tool::Tex => {
                fs::write(staging.join("papertok-drawing.tex"), figure)
                    .map_err(|_| Failure::Ours)?;
                (
                    "pdflatex",
                    &[
                        "-no-shell-escape",
                        "-no-parse-first-line",
                        "-halt-on-error",
                        "-interaction=nonstopmode",
                        "-recorder",
                        // TeX looks in the paper first for a name without a folder, and for the files it
                        // reads by the name of the job, so the name is one no paper gives a file.
                        "./papertok-drawing.tex",
                    ],
                )
            }
            Tool::Ghostscript(file) => {
                fs::copy(file, staging.join("papertok-drawing.eps")).map_err(|_| Failure::Ours)?;
                (
                    "gs",
                    &[
                        "-q",
                        "-dSAFER",
                        "-dBATCH",
                        "-dNOPAUSE",
                        "-sDEVICE=pdfwrite",
                        "-dEPSCrop",
                        "-dAutoRotatePages=/None",
                        "-sOutputFile=papertok-drawing.pdf",
                        "papertok-drawing.eps",
                    ],
                )
            }
        };
        let arguments: Vec<String> = arguments.iter().map(|part| (*part).into()).collect();
        tex_tools::run(
            &staging,
            &staging,
            &self.source,
            program,
            &arguments,
            started,
            stop,
        )
        .map_err(|failure| match failure {
            tex_tools::RunFailure::Cancelled => Failure::Stopped,
            // One of the two programs can be missing where the other is installed.
            tex_tools::RunFailure::Start if tex_tools::locate(program).is_file() => Failure::Ours,
            _ => Failure::Figure,
        })?;
        let pdf = staging.join("papertok-drawing.pdf");
        let written = |name, limit| {
            let read = files::read_output(&staging, name, limit).ok().flatten();
            read.ok_or(Failure::Figure)
        };
        let bytes = written("papertok-drawing.pdf", reader_document::ASSET_LIMIT)?;
        if !one_page(&bytes) {
            return Err(Failure::Figure);
        }
        let reads = match tool {
            Tool::Tex => {
                let record = written("papertok-drawing.fls", READS_LIMIT)?;
                let reads = self.reads(&String::from_utf8_lossy(&record));
                // Written even when empty, in place of the list of an earlier rendering.
                let written = serde_json::to_vec(&reads).map_err(|_| Failure::Ours)?;
                let list = staging.join("reads.json");
                let place = self.reads_file(figure).ok_or(Failure::Ours)?;
                fs::write(&list, written)
                    .and_then(|()| fs::rename(&list, place))
                    .map_err(|_| Failure::Ours)?;
                reads
            }
            // What it reads is its own content, which `figure` names.
            Tool::Ghostscript(_) => Vec::new(),
        };
        // A file it read that is too large to be named by its content cannot be kept.
        let kept = self.kept(figure, &reads).ok_or(Failure::Figure)?;
        fs::rename(&pdf, &kept).map_err(|_| Failure::Ours)?;
        Ok(kept)
    }

    /// The paper's files among those TeX recorded that it read.
    fn reads(&self, record: &str) -> Vec<String> {
        let mut reads: Vec<String> = record
            .lines()
            .filter_map(|line| {
                let path = Path::new(line.strip_prefix("INPUT ")?);
                let path = path.strip_prefix(&self.source).ok()?;
                platform::slashed(path).map(Into::into)
            })
            .collect();
        reads.sort_unstable();
        reads.dedup();
        reads
    }
}

impl reader_latex::Drawings for Renderer {
    fn render(&self, drawing: &Drawing, stop: &dyn Fn() -> bool) -> Option<PathBuf> {
        self.render_with(&document(drawing), &Tool::Tex, stop)
    }

    fn convert(&self, file: &Path, stop: &dyn Fn() -> bool) -> Option<PathBuf> {
        let bytes = files::read_bytes(file, reader_document::ASSET_LIMIT).ok()?;
        let figure = format!("PostScript {}", digest(&bytes));
        self.render_with(&figure, &Tool::Ghostscript(file), stop)
    }
}

enum Tool<'a> {
    /// Sets the figure's text.
    Tex,
    /// Converts this file. The figure's text names its content.
    Ghostscript(&'a Path),
}

impl Renderer {
    fn render_with(&self, figure: &str, tool: &Tool, stop: &dyn Fn() -> bool) -> Option<PathBuf> {
        self.answer(figure, stop, |started, stop| {
            self.run(figure, tool, started, stop)
        })
    }

    /// The kept PDF of a figure, or the one `run` leaves within the time left.
    fn answer(
        &self,
        figure: &str,
        stop: &dyn Fn() -> bool,
        run: impl FnOnce(Instant, &dyn Fn() -> bool) -> std::result::Result<PathBuf, Failure>,
    ) -> Option<PathBuf> {
        self.asked.set(true);
        if let Some(saved) = self.saved(figure) {
            return Some(saved);
        }
        let installation = self.installed.as_deref()?;
        // An error is remembered for this source, as the finished document would be: other
        // files, or the rest of its text, can end it.
        let here = self.mark(figure, installation, Some(&self.revision));
        // The whole limit is too much to spend again on a figure that did not change.
        let anywhere = self.mark(figure, installation, None);
        if [&here, &anywhere]
            .into_iter()
            .any(|mark| mark.is_file() && touch(mark).is_some())
        {
            return None;
        }
        let left = self.time.saturating_sub(self.spent.get());
        if left.is_zero() {
            self.unfinished.set(true);
            return None;
        }
        let limit = left.min(self.limit);
        let started = Instant::now();
        let rendered = run(started, &|| started.elapsed() > limit || stop());
        self.spent.set(self.spent.get() + started.elapsed());
        let mark = match rendered {
            Ok(rendered) => return Some(rendered),
            Err(Failure::Figure) => Some(here),
            Err(Failure::Stopped) if limit == self.limit && !stop() => Some(anywhere),
            // Cut short by the drawings before it or by the caller, or no fault of its own.
            Err(Failure::Stopped | Failure::Ours) => None,
        };
        if !mark.is_some_and(|mark| fs::write(mark, "").is_ok()) {
            self.unfinished.set(true);
        }
        None
    }
}

/// The drawing as a document of its own. `standalone` makes the page as large as the drawing;
/// a TeX without it can do the same with `preview`.
fn document(drawing: &Drawing) -> String {
    // The page's size stays out of compressed objects, for `one_page` to read. `prooftree`
    // sets a display, which a page made to the drawing's size cannot hold.
    format!(
        r"\pdfobjcompresslevel=0
\IfFileExists{{standalone.cls}}{{\documentclass{{standalone}}\newenvironment{{papertokdrawing}}{{}}{{}}}}{{\documentclass{{article}}\usepackage[active,pdftex,tightpage]{{preview}}\newenvironment{{papertokdrawing}}{{\begin{{preview}}}}{{\end{{preview}}}}}}
{}\ifdefined\DisplayProof\renewenvironment{{prooftree}}{{}}{{\DisplayProof}}\fi
\begin{{document}}
\begin{{papertokdrawing}}%
{}%
\end{{papertokdrawing}}
\end{{document}}
",
        drawing.preamble, drawing.body
    )
}

/// Whether a PDF that pdfTeX or Ghostscript wrote is whole and has one page, with something on
/// it: TeX gives an empty drawing a page without height, or one point wide.
fn one_page(pdf: &[u8]) -> bool {
    const BOX: &[u8] = b"/MediaBox [";
    let end = &pdf[pdf.len().saturating_sub(16)..];
    let whole = pdf.starts_with(b"%PDF-") && end.windows(5).any(|part| part == b"%%EOF");
    let mut pages = pdf
        .windows(BOX.len())
        .enumerate()
        .filter(|(_, part)| *part == BOX)
        .map(|(at, _)| &pdf[at + BOX.len()..]);
    let (Some(page), None) = (pages.next(), pages.next()) else {
        return false;
    };
    let sides = page
        .split(|byte| *byte == b']')
        .next()
        .and_then(|sides| std::str::from_utf8(sides).ok())
        .unwrap_or_default();
    let sides: Vec<f64> = sides
        .split_ascii_whitespace()
        .filter_map(|side| side.parse().ok())
        .collect();
    whole
        && matches!(sides[..], [left, bottom, right, top] if right - left > 1.0 && top - bottom > 1.0)
}

/// Marks a file as used now.
fn touch(path: &Path) -> Option<()> {
    let file = fs::OpenOptions::new().write(true).open(path).ok()?;
    file.set_modified(SystemTime::now()).ok()
}

/// Removes the drawings of `account` used longest ago until the rest fit, and what an
/// interrupted rendering left. The PDFs `Renderer` answered with are needed until their
/// document is saved: call this after.
pub(super) fn evict(account: &Path) -> Result<()> {
    evict_to(&account.join(FOLDER), MAX_FILES, MAX_BYTES)
}

fn evict_to(cache: &Path, files: usize, bytes: u64) -> Result<()> {
    if !cache.is_dir() {
        return Ok(());
    }
    source::sweep_staging(cache, Duration::from_secs(60 * 60))?;
    let mut found = Vec::new();
    for entry in fs::read_dir(cache).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let file = entry.metadata().map_err(|error| error.to_string())?;
        if file.is_file() {
            let used = file.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            found.push((used, file.len(), entry.path()));
        }
    }
    found.sort_unstable_by(|a, b| b.cmp(a));
    let mut total = 0;
    // One that cannot be removed does not keep the others.
    let mut removed = Ok(());
    for (index, (_, size, path)) in found.into_iter().enumerate() {
        total += size;
        if index >= files || total > bytes {
            removed = removed.and(fs::remove_file(path).map_err(|error| error.to_string()));
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use reader_latex::Drawings;

    struct Paper {
        account: source::Staging,
        source: source::Staging,
    }

    impl Paper {
        fn new() -> Self {
            let folder = || source::Staging::new(&std::env::temp_dir()).unwrap();
            Self {
                account: folder(),
                source: folder(),
            }
        }
        fn renderer(&self, installed: bool) -> Renderer {
            self.renderer_of("revision", installed.then_some("TeX"))
        }
        fn renderer_of(&self, revision: &str, installed: Option<&str>) -> Renderer {
            let (account, source) = (self.account.path(), self.source.path());
            Renderer::new(account, source, revision, installed).unwrap()
        }
        fn cache(&self) -> PathBuf {
            self.account.path().join(FOLDER)
        }
        /// The names in the cache, without the folders a rendering works in.
        fn kept(&self) -> Vec<String> {
            let entries = fs::read_dir(self.cache()).into_iter().flatten();
            entries
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect()
        }
    }

    fn drawing(package: &str, body: &str) -> Drawing {
        Drawing {
            preamble: format!("\\usepackage{{{package}}}\n"),
            body: body.into(),
        }
    }
    fn line() -> Drawing {
        drawing(
            "tikz",
            "\\begin{tikzpicture}\\draw (0,0) -- (2,1);\\end{tikzpicture}",
        )
    }

    #[test]
    fn drawings_render_once_and_are_then_read_without_tex() {
        let paper = Paper::new();
        let snippets = [
            line(),
            drawing(
                "pgfplots",
                "\\begin{tikzpicture}\\begin{axis}[xlabel=$x$]\\addplot {x^2};\\end{axis}\\end{tikzpicture}",
            ),
            drawing(
                "circuitikz",
                "\\begin{circuitikz}\\draw (0,0) to[R=$R$] (2,0);\\end{circuitikz}",
            ),
            drawing(
                "bussproofs",
                "\\begin{prooftree}\\AxiomC{$A$}\\UnaryInfC{$B$}\\end{prooftree}",
            ),
        ];
        for snippet in &snippets {
            assert_eq!(paper.renderer(false).render(snippet, &|| false), None);
            let rendered = paper.renderer(true).render(snippet, &|| false);
            let rendered = rendered.unwrap_or_else(|| panic!("{}", snippet.body));
            assert!(one_page(&fs::read(&rendered).unwrap()), "{}", snippet.body);
            let again = paper.renderer(false).render(snippet, &|| false);
            assert_eq!(again, Some(rendered));
        }
        // Each with the list of files it reads.
        assert_eq!(paper.kept().len(), 2 * snippets.len());
    }

    #[test]
    fn a_postscript_figure_becomes_a_pdf_once() {
        let paper = Paper::new();
        let file = paper.source.path().join("plot.eps");
        let square = "newpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill showpage\n";
        let head = "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\n";
        fs::write(&file, format!("{head}{square}")).unwrap();
        let convert = |installed| paper.renderer(installed).convert(&file, &|| false);
        assert_eq!(convert(false), None);
        let converted = convert(true).unwrap();
        assert!(one_page(&fs::read(&converted).unwrap()));
        assert_eq!(convert(false), Some(converted));
        let private = paper.account.path().join("private.txt");
        fs::write(&private, "Private").unwrap();
        let read = format!("({}) (r) file pop {square}", private.display());
        for broken in [format!("{head}{read}"), format!("{head}nonsense")] {
            fs::write(&file, &broken).unwrap();
            assert_eq!(convert(true), None, "{broken}");
        }
    }

    #[test]
    fn what_is_not_one_drawn_page_is_not_kept() {
        let paper = Paper::new();
        for body in [
            "\\begin{tikzpicture}\\undefinedcommand\\end{tikzpicture}",
            "\\begin{tikzpicture}\\end{tikzpicture}",
            "\\shipout\\hbox{A}\\shipout\\hbox{B}",
            "\\input{missing}",
        ] {
            let renderer = paper.renderer(true);
            let rendered = renderer.render(&drawing("tikz", body), &|| false);
            assert_eq!(rendered, None, "{body}");
            assert!(matches!(renderer.outcome(), Outcome::Settled));
        }
        let kept = paper.kept();
        assert_eq!(kept.len(), 4);
        assert!(
            kept.iter().all(|name| name.ends_with(".failed")),
            "{kept:?}"
        );
    }

    /// Answers for `figure` with a tool that ends as `run` says, and counts its runs.
    fn stand_in(
        paper: &Paper,
        renderer: &Renderer,
        figure: &str,
        runs: &Cell<usize>,
        run: impl Fn(&dyn Fn() -> bool) -> std::result::Result<(), Failure>,
    ) -> Option<PathBuf> {
        renderer.answer(figure, &|| false, |_, stop| {
            runs.set(runs.get() + 1);
            files::private_dir(&paper.cache()).unwrap();
            run(stop)?;
            let place = renderer.kept(figure, &[]).unwrap();
            fs::write(&place, "%PDF-1.5 /MediaBox [0 0 9 9] %%EOF").unwrap();
            Ok(place)
        })
    }
    /// A tool that ends only when it is stopped.
    fn endless(stop: &dyn Fn() -> bool) -> std::result::Result<(), Failure> {
        while !stop() {
            std::thread::sleep(Duration::from_millis(1));
        }
        Err(Failure::Stopped)
    }

    #[test]
    fn a_figure_that_fails_is_tried_once_for_each_source_and_installation() {
        let paper = Paper::new();
        let runs = Cell::new(0);
        let ask = |revision, tex| {
            let renderer = paper.renderer_of(revision, Some(tex));
            for _ in 0..3 {
                let answer = stand_in(&paper, &renderer, "broken", &runs, |_| Err(Failure::Figure));
                assert_eq!(answer, None);
            }
            assert!(matches!(renderer.outcome(), Outcome::Settled));
            runs.get()
        };
        assert_eq!(ask("first", "TeX"), 1);
        assert_eq!(ask("first", "TeX"), 1);
        assert_eq!(ask("second", "TeX"), 2);
        assert_eq!(ask("first", "newer TeX"), 3);
    }

    #[test]
    fn a_figure_that_takes_the_whole_limit_waits_for_another_installation() {
        let paper = Paper::new();
        let runs = Cell::new(0);
        let ask = |revision, tex| {
            let mut renderer = paper.renderer_of(revision, Some(tex));
            renderer.limit = Duration::from_millis(5);
            assert_eq!(stand_in(&paper, &renderer, "endless", &runs, endless), None);
            assert!(matches!(renderer.outcome(), Outcome::Settled));
            runs.get()
        };
        assert_eq!(ask("first", "TeX"), 1);
        assert_eq!(ask("second", "TeX"), 1);
        assert_eq!(ask("second", "newer TeX"), 2);
    }

    #[test]
    fn a_failure_of_the_computer_does_not_settle_the_document() {
        let paper = Paper::new();
        let runs = Cell::new(0);
        let renderer = paper.renderer(true);
        let answer = stand_in(&paper, &renderer, "figure", &runs, |_| Err(Failure::Ours));
        assert_eq!(answer, None);
        assert!(matches!(renderer.outcome(), Outcome::Unfinished));
        let renderer = paper.renderer(true);
        assert!(stand_in(&paper, &renderer, "figure", &runs, |_| Ok(())).is_some());
        assert!(matches!(renderer.outcome(), Outcome::Settled));
        assert_eq!(runs.get(), 2);
    }

    #[test]
    fn every_conversion_settles_more_figures_until_none_is_left() {
        let paper = Paper::new();
        let runs = Cell::new(0);
        // Eight that never end or fail at once, before one that renders. One that never ends
        // uses up the time of a whole conversion.
        for settled in 0.. {
            assert!(paper.kept().len() >= settled, "{settled}");
            let mut renderer = paper.renderer(true);
            renderer.limit = Duration::from_millis(20);
            renderer.time = renderer.limit;
            for figure in 0..8 {
                let answer = stand_in(&paper, &renderer, &format!("{figure}"), &runs, |stop| {
                    if figure % 2 == 0 {
                        endless(stop)
                    } else {
                        Err(Failure::Figure)
                    }
                });
                assert_eq!(answer, None);
            }
            let last = stand_in(&paper, &renderer, "last", &runs, |_| Ok(()));
            if matches!(renderer.outcome(), Outcome::Settled) {
                assert!(last.is_some());
                break;
            }
        }
        assert_eq!(paper.kept().len(), 9);
        // Each once whole, and at most once before with the time another one left.
        assert!((9..=18).contains(&runs.get()), "{}", runs.get());
    }

    #[test]
    fn a_drawing_follows_the_files_it_reads() {
        let paper = Paper::new();
        let data = paper.source.path().join("data/points.dat");
        fs::create_dir(data.parent().unwrap()).unwrap();
        fs::write(&data, "0 1\n1 3\n2 2\n").unwrap();
        fs::write(paper.source.path().join("other.dat"), "0 0\n").unwrap();
        let plot = drawing(
            "pgfplots",
            "\\begin{tikzpicture}\\begin{axis}\\addplot table {data/points.dat};\\end{axis}\\end{tikzpicture}",
        );
        let render = |installed| paper.renderer(installed).render(&plot, &|| false);
        let first = render(true).unwrap();
        fs::write(paper.source.path().join("other.dat"), "5 5\n").unwrap();
        assert_eq!(render(false), Some(first.clone()));
        fs::write(&data, "0 9\n1 3\n2 2\n").unwrap();
        assert_eq!(render(false), None);
        let second = render(true).unwrap();
        assert_ne!(second, first);
        fs::write(&data, "0 1\n1 3\n2 2\n").unwrap();
        assert_eq!(render(false), Some(first));
        fs::remove_file(&data).unwrap();
        assert_eq!(render(true), None);
    }

    #[test]
    fn a_drawing_that_no_longer_reads_a_file_is_kept_without_it() {
        let paper = Paper::new();
        let label = paper.source.path().join("label.tex");
        fs::write(&label, "Label").unwrap();
        let optional = drawing(
            "tikz",
            "\\tikz\\node{\\IfFileExists{label.tex}{\\input{label.tex}}{None}};",
        );
        let render = |installed| paper.renderer(installed).render(&optional, &|| false);
        let with = render(true).unwrap();
        assert_eq!(render(false), Some(with.clone()));
        fs::remove_file(&label).unwrap();
        assert_eq!(render(false), None);
        let without = render(true).unwrap();
        assert_ne!(without, with);
        assert_eq!(render(false), Some(without));
    }

    #[test]
    fn a_drawing_cannot_write_to_the_paper_nor_read_outside_it() {
        let paper = Paper::new();
        let outside = source::Staging::new(&std::env::temp_dir()).unwrap();
        let private = outside.path().join("private.tex");
        fs::write(&private, "Private").unwrap();
        fs::write(paper.source.path().join("kept.tex"), "Kept").unwrap();
        let source = platform::canonicalize(paper.source.path()).unwrap();
        for body in [
            format!("\\input{{{}}}", private.display()),
            format!(
                "\\newwrite\\out\\immediate\\openout\\out={}/kept.tex\\immediate\\write\\out{{x}}A",
                source.display()
            ),
        ] {
            let rendered = paper
                .renderer(true)
                .render(&drawing("tikz", &body), &|| false);
            assert_eq!(rendered, None, "{body}");
        }
        let shell = "\\immediate\\write18{touch shell-ran}\\newwrite\\out\\immediate\\openout\\out=kept.tex\\immediate\\write\\out{x}\\immediate\\closeout\\out A";
        let rendered = paper
            .renderer(true)
            .render(&drawing("tikz", shell), &|| false);
        assert!(rendered.is_some());
        let kept = fs::read_to_string(paper.source.path().join("kept.tex")).unwrap();
        assert_eq!(kept, "Kept");
        assert_eq!(fs::read_dir(&source).unwrap().count(), 1);

        // A file of the paper's with the name a drawing is set from does not take its place.
        fs::write(source.join("papertok-drawing.tex"), "\\undefinedcommand").unwrap();
        let rendered = paper.renderer(true).render(&line(), &|| false);
        assert!(rendered.is_some());
        fs::write(source.join("papertok-drawing.eps"), "nonsense").unwrap();
        let square = "newpath 0 0 moveto 20 0 lineto 20 20 lineto closepath fill showpage";
        let plot = format!("%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\n{square}\n");
        fs::write(source.join("plot.eps"), plot).unwrap();
        let converted = paper
            .renderer(true)
            .convert(&source.join("plot.eps"), &|| false);
        assert!(converted.is_some());
    }

    #[test]
    fn a_damaged_drawing_is_rendered_again() {
        let paper = Paper::new();
        let rendered = paper.renderer(true).render(&line(), &|| false).unwrap();
        let whole = fs::read(&rendered).unwrap();
        for damaged in [&whole[..whole.len() / 2], b"not a PDF"] {
            fs::write(&rendered, damaged).unwrap();
            assert_eq!(paper.renderer(false).render(&line(), &|| false), None);
            let again = paper.renderer(true).render(&line(), &|| false);
            assert_eq!(again, Some(rendered.clone()));
        }
    }

    #[test]
    fn a_cancel_and_a_spent_budget_end_the_tool() {
        let paper = Paper::new();
        let endless = drawing("tikz", "\\loop\\iftrue\\repeat");
        let started = Instant::now();
        let stop = || started.elapsed() > Duration::from_millis(300);
        assert_eq!(paper.renderer(true).render(&endless, &stop), None);
        assert!(started.elapsed() < DRAWING_TIME / 2);

        let mut renderer = paper.renderer(true);
        assert!(renderer.render(&line(), &|| false).is_some());
        renderer.time = renderer.spent.get() + Duration::from_millis(300);
        let started = Instant::now();
        assert_eq!(renderer.render(&endless, &|| false), None);
        assert!(started.elapsed() < DRAWING_TIME / 2);
        assert!(matches!(renderer.outcome(), Outcome::Unfinished));
        // Nothing is left for a drawing that would render, and what is kept needs no time.
        let other = drawing("tikz", "\\tikz\\draw (0,0) -- (3,3);");
        assert_eq!(renderer.render(&other, &|| false), None);
        assert!(renderer.render(&line(), &|| false).is_some());

        // Nothing new is rendered, and a drawing is still left to try.
        let mut renderer = paper.renderer(true);
        renderer.time = Duration::ZERO;
        assert!(renderer.render(&line(), &|| false).is_some());
        assert_eq!(renderer.render(&endless, &|| false), None);
        assert!(matches!(renderer.outcome(), Outcome::Unfinished));
    }

    #[test]
    fn the_drawings_used_longest_ago_leave_first() {
        let paper = Paper::new();
        assert_eq!(evict(paper.account.path()), Ok(()));
        let cache = paper.cache();
        fs::create_dir(&cache).unwrap();
        for (seconds, name) in ["a.pdf", "b.pdf", "c.pdf"].into_iter().enumerate() {
            let file = fs::File::create(cache.join(name)).unwrap();
            file.set_len(100).unwrap();
            let used = SystemTime::UNIX_EPOCH + Duration::from_secs(seconds as u64);
            file.set_modified(used).unwrap();
        }
        touch(&cache.join("a.pdf")).unwrap();
        evict_to(&cache, 2, 1000).unwrap();
        let mut kept = paper.kept();
        kept.sort_unstable();
        assert_eq!(kept, ["a.pdf", "c.pdf"]);
        evict_to(&cache, 2, 150).unwrap();
        assert_eq!(paper.kept(), ["a.pdf"]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_drawing_that_cannot_be_removed_does_not_keep_the_others() {
        let paper = Paper::new();
        let cache = paper.cache();
        fs::create_dir(&cache).unwrap();
        // From the most to the least recently used; the second one cannot be removed.
        for (age, name) in ["a.pdf", "b.pdf", "c.pdf"].into_iter().enumerate() {
            let used = SystemTime::UNIX_EPOCH + Duration::from_secs(10 - age as u64);
            let file = fs::File::create(cache.join(name)).unwrap();
            file.set_modified(used).unwrap();
        }
        let flag = |flag: &str| {
            let mut change = std::process::Command::new("/usr/bin/chflags");
            let changed = change.arg(flag).arg(cache.join("b.pdf")).status();
            assert!(changed.unwrap().success());
        };
        flag("uchg");
        let evicted = evict_to(&cache, 1, 1000);
        flag("nouchg");
        assert!(evicted.is_err());
        let mut kept = paper.kept();
        kept.sort_unstable();
        assert_eq!(kept, ["a.pdf", "b.pdf"]);
    }
}
