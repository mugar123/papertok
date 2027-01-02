use super::*;
use reqwest::{blocking::Client, Url};
use std::{
    collections::{BTreeSet, HashMap},
    io::{self, Read},
    net::{IpAddr, ToSocketAddrs},
    time::Instant,
};

const MARKDOWN_LIMIT: usize = 1024 * 1024;
const PDF_PAGE_TEXT_LIMIT: usize = 512 * 1024;
const FIGURE_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const TOTAL_FIGURE_LIMIT: usize = 64 * 1024 * 1024;
const NOTICE: &str = "This is a reconstruction from the full text loaded in PaperTok, not the authors' original LaTeX. Review the text, equations, references and figures against the paper before using it.";
const PDF_NOTICE: &str = "This is a reconstruction from the paper's PDF, not the authors' original LaTeX. Review every equation, number, table, reference and figure against the original PDF before relying on it.";
const PROTECTED: [&str; 3] = [
    "reconstruction.json",
    "source-material.md",
    "figure-manifest.json",
];
const PDF_PAGES_MANIFEST: &str = "pdf-pages.json";
const PDF_PREP_PREFIX: &str = ".pdf-recon-";
const SCANNED_CHAR_THRESHOLD: usize = 80;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Input {
    title: String,
    markdown: String,
    scope: String,
    source_url: String,
    license: Option<String>,
    figures: Vec<FigureInput>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FigureInput {
    id: String,
    url: Option<String>,
    caption: Option<String>,
    unavailable_reason: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Figure {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PdfPreparedSummary {
    pub(crate) total_pages: u32,
    pub(crate) page_start: u32,
    pub(crate) page_end: u32,
    pub(crate) scanned_likely: bool,
}
#[derive(Serialize)]
pub(crate) struct Prepared {
    project: EditorProject,
    figures: Vec<Figure>,
    notice: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pdf: Option<PdfPreparedSummary>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PdfBeginInput {
    title: String,
    total_pages: u32,
    page_start: u32,
    page_end: u32,
    source_url: Option<String>,
    license: Option<String>,
    pdf_sha256: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PdfPrepSession {
    pub(crate) session_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PdfPageInput {
    page_number: u32,
    text: String,
    png_base64: String,
    width: Option<u32>,
    height: Option<u32>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PdfPageEntry {
    pub(super) page: u32,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) sha256: String,
    pub(super) char_count: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PdfPagesInfo {
    pub(super) total_pages: u32,
    pub(super) page_start: u32,
    pub(super) page_end: u32,
    pub(super) scanned_likely: bool,
    pub(super) pdf_sha256: String,
    pub(super) pages: Vec<PdfPageEntry>,
}
#[derive(Clone, Debug)]
pub(crate) struct PdfPageRead {
    pub(crate) page: u32,
    pub(crate) page_start: u32,
    pub(crate) page_end: u32,
    pub(crate) total_pages: u32,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) scanned_likely: bool,
    pub(crate) text: String,
    pub(crate) preview_png_base64: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PdfPrepRecord {
    paper_key: String,
    title: String,
    total_pages: u32,
    page_start: u32,
    page_end: u32,
    source_url: Option<String>,
    license: Option<String>,
    pdf_sha256: String,
}

enum Source {
    Arxiv(String),
    EuropePmc(String),
}
fn https_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| "The source image URL is invalid.")?;
    if value.len() > 4096
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port_or_known_default() != Some(443)
        || url.fragment().is_some()
        || ["%2f", "%5c", "%2e"]
            .iter()
            .any(|escape| url.path().to_ascii_lowercase().contains(escape))
    {
        return Err("The source image must use a public HTTPS paper URL.".into());
    }
    Ok(url)
}
fn arxiv_host(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("arxiv.org" | "ar5iv.org" | "ar5iv.labs.arxiv.org")
    )
}
impl Source {
    fn parse(value: &str) -> Result<Self> {
        let url = https_url(value)?;
        if url.query().is_some() {
            return Err("The full-text source URL is invalid.".into());
        }
        if arxiv_host(&url) {
            if let Some(id) = url.path().trim_end_matches('/').strip_prefix("/html/") {
                if source::valid_arxiv_id(id) {
                    return Ok(Self::Arxiv(id.into()));
                }
            }
        }
        if url.host_str() == Some("europepmc.org") {
            let parts = url.path().split('/').collect::<Vec<_>>();
            if let ["", "article", kind @ ("PMC" | "PPR"), id] = parts.as_slice() {
                if id.strip_prefix(kind).is_some_and(|number| {
                    !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
                }) {
                    return Ok(Self::EuropePmc((*id).into()));
                }
            }
        }
        Err("Reconstruction requires the full paper from the arXiv or Europe PMC reader.".into())
    }
    /// The paper an image address belongs to, for a figure that arrives without its paper's
    /// address: the hosts and paths stay the ones `image` accepts.
    fn of_image(value: &str) -> Result<Self> {
        let url = https_url(value)?;
        if arxiv_host(&url) {
            let mut parts = url.path().strip_prefix("/html/").unwrap_or("").split('/');
            let first = parts.next().unwrap_or("");
            let old_style = format!("{first}/{}", parts.next().unwrap_or(""));
            for id in [first, &old_style] {
                if source::valid_arxiv_id(id) {
                    return Ok(Self::Arxiv(id.into()));
                }
            }
        }
        match url.host_str() {
            Some("cdn.ncbi.nlm.nih.gov") => Ok(Self::EuropePmc("PMC".into())),
            Some("europepmc.org") => url
                .query_pairs()
                .find(|(name, _)| name == "pprId")
                .map(|(_, id)| Self::EuropePmc(id.into_owned()))
                .ok_or_else(|| "The image URL does not name its paper.".into()),
            _ => Err("The image URL does not belong to a supported paper source.".into()),
        }
    }
    fn image(&self, value: &str) -> Result<Url> {
        let url = https_url(value)?;
        let allowed = match self {
            Self::Arxiv(id) if arxiv_host(&url) && url.query().is_none() => {
                let path = url.path().strip_prefix("/html/").unwrap_or("");
                let candidate = if id.contains('/') {
                    path.splitn(3, '/').take(2).collect::<Vec<_>>().join("/")
                } else {
                    path.split('/').next().unwrap_or("").to_string()
                };
                let same = candidate == *id
                    || (!id
                        .rsplit_once('v')
                        .is_some_and(|(_, version)| version.bytes().all(|b| b.is_ascii_digit()))
                        && candidate
                            .strip_prefix(id)
                            .and_then(|v| v.strip_prefix('v'))
                            .is_some_and(|v| {
                                !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit())
                            }));
                same && source::valid_arxiv_id(&candidate)
                    && path
                        .strip_prefix(&format!("{candidate}/"))
                        .is_some_and(|file| !file.is_empty())
            }
            Self::EuropePmc(_) if url.host_str() == Some("cdn.ncbi.nlm.nih.gov") => {
                url.query().is_none()
                    && url.path().strip_prefix("/pmc/blobs/").is_some_and(|path| {
                        !path.is_empty() && path.split('/').all(|part| !part.is_empty())
                    })
            }
            Self::EuropePmc(id)
                if id.starts_with("PPR")
                    && url.host_str() == Some("europepmc.org")
                    && url.path() == "/api/fulltextRepo" =>
            {
                let query = url.query_pairs().collect::<Vec<_>>();
                query.len() == 4
                    && query
                        .iter()
                        .filter(|(k, v)| k == "pprId" && v == id)
                        .count()
                        == 1
                    && query
                        .iter()
                        .filter(|(k, v)| k == "type" && v == "FILE")
                        .count()
                        == 1
                    && query
                        .iter()
                        .filter(|(k, v)| {
                            k == "mimeType"
                                && matches!(v.as_ref(), "image/png" | "image/jpeg" | "image/gif")
                        })
                        .count()
                        == 1
                    && query
                        .iter()
                        .filter(|(k, v)| {
                            k == "fileName"
                                && !v.is_empty()
                                && v.len() <= 512
                                && !v.contains(['/', '\\', '\0'])
                                && !v.starts_with('.')
                        })
                        .count()
                        == 1
            }
            _ => false,
        };
        if allowed {
            Ok(url)
        } else {
            Err("The image URL does not belong to this paper's supported source.".into())
        }
    }
}
fn validate(input: &Input) -> Result<Source> {
    if input.scope != "full"
        || input.markdown.trim().is_empty()
        || input.markdown.len() > MARKDOWN_LIMIT
        || input.markdown.contains('\0')
    {
        return Err("Reconstruction requires the complete paper text, up to 1 MB. An abstract or shortened text is not enough.".into());
    }
    if input.title.trim().is_empty()
        || input.title.len() > 4096
        || input.title.contains('\0')
        || input
            .license
            .as_ref()
            .is_some_and(|license| license.len() > 4096 || license.contains('\0'))
        || input.figures.len() > 100
    {
        return Err("The reconstruction title, license or figure count exceeds its limit.".into());
    }
    let mut ids = BTreeSet::new();
    for figure in &input.figures {
        if figure.id.is_empty()
            || figure.id.len() > 128
            || !ids.insert(&figure.id)
            || !figure
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || figure
                .caption
                .as_ref()
                .is_some_and(|v| v.len() > 32_000 || v.contains('\0'))
            || figure
                .unavailable_reason
                .as_ref()
                .is_some_and(|v| v.len() > 4096 || v.contains('\0'))
            || figure
                .url
                .as_ref()
                .is_some_and(|v| v.len() > 4096 || v.contains('\0'))
        {
            return Err(
                "A reconstruction figure has a duplicate identifier or invalid metadata.".into(),
            );
        }
    }
    Source::parse(&input.source_url)
}

fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, _, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && a != 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && (b == 18 || b == 19))
                && !(a == 192 && b == 0)
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            (segments[0] & 0xe000) == 0x2000
                && !(segments[0] == 0x2001 && (segments[1] == 0 || segments[1] == 0xdb8))
                && segments[0] != 0x2002
        }
    }
}
/// Why an image could not be downloaded.
#[derive(Debug, PartialEq)]
pub(super) enum FigureError {
    /// The image's server answered that it cannot give it now.
    Retry(String),
    /// The network gave no complete answer, which says nothing about the image.
    Unanswered(String),
    /// The image itself is refused or is not there.
    Refused(String),
    /// What asked for the image ended, which says nothing about the image.
    Stopped(String),
}
impl From<String> for FigureError {
    fn from(message: String) -> Self {
        Self::Refused(message)
    }
}
impl From<&str> for FigureError {
    fn from(message: &str) -> Self {
        Self::Refused(message.into())
    }
}
impl From<FigureError> for String {
    fn from(error: FigureError) -> Self {
        match error {
            FigureError::Retry(message)
            | FigureError::Unanswered(message)
            | FigureError::Refused(message)
            | FigureError::Stopped(message) => message,
        }
    }
}
type Fetched<T> = std::result::Result<T, FigureError>;
/// A figure's extension and bytes, for LaTeX to include.
pub(super) type LatexFigure = Fetched<(&'static str, Vec<u8>)>;

fn unanswered(message: &str) -> FigureError {
    FigureError::Unanswered(message.into())
}
fn refused_status(status: reqwest::StatusCode) -> FigureError {
    let message = format!("The image server returned HTTP {}.", status.as_u16());
    // Request Timeout, Too Early and Too Many Requests are about the moment, not the image.
    if status.is_server_error() || matches!(status.as_u16(), 408 | 425 | 429) {
        FigureError::Retry(message)
    } else {
        FigureError::Refused(message)
    }
}
struct Fetcher {
    clients: HashMap<String, Client>,
    deadline: Instant,
    received: usize,
}
impl Fetcher {
    fn new() -> Self {
        Self {
            clients: HashMap::new(),
            deadline: Instant::now() + Duration::from_secs(30),
            received: 0,
        }
    }
    fn remaining(&self) -> Fetched<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| unanswered("The 30-second image download limit was reached."))
    }
    fn client(&mut self, url: &Url) -> Fetched<Client> {
        let remaining = self.remaining()?;
        let host = url
            .host_str()
            .ok_or("The image host is missing.")?
            .to_owned();
        if let Some(client) = self.clients.get(&host) {
            return Ok(client.clone());
        }
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        let resolve_host = host.clone();
        std::thread::spawn(move || {
            let _ = send.send(
                (resolve_host.as_str(), 443)
                    .to_socket_addrs()
                    .map(|addresses| addresses.collect::<Vec<_>>()),
            );
        });
        let addresses = receive
            .recv_timeout(remaining.min(Duration::from_secs(5)))
            .map_err(|_| unanswered("The image host could not be resolved before the deadline."))?
            .map_err(|_| unanswered("The image host could not be resolved."))?;
        if addresses.is_empty()
            || addresses
                .iter()
                .any(|address| !public_address(address.ip()))
        {
            // Only the papers' own hosts are resolved, so this network answers for them.
            return Err(unanswered(
                "The image host did not resolve to a public address.",
            ));
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(&host, &addresses)
            .connect_timeout(Duration::from_secs(5))
            .user_agent("PaperTok/0.1 (paper reconstruction images)")
            .build()
            .map_err(|_| "The image downloader could not start.")?;
        self.clients.insert(host, client.clone());
        Ok(client)
    }
    fn fetch(
        &mut self,
        source: &Source,
        value: &str,
        check: &dyn Fn() -> Result<()>,
    ) -> Fetched<Vec<u8>> {
        let check = || check().map_err(FigureError::Stopped);
        if self.received >= TOTAL_FIGURE_LIMIT {
            return Err("The 64 MB total image download limit was reached.".into());
        }
        let mut url = source.image(value)?;
        for redirect in 0..=3 {
            check()?;
            let mut response = self
                .client(&url)?
                .get(url.clone())
                .timeout(self.remaining()?)
                .send()
                .map_err(|_| {
                    unanswered("The image could not be downloaded before the deadline.")
                })?;
            check()?;
            if response.status().is_redirection() {
                if redirect == 3 {
                    return Err("The image exceeded the redirect limit.".into());
                }
                let target = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or("The image redirect has no destination.")?;
                url = source.image(
                    url.join(target)
                        .map_err(|_| "The image redirect is invalid.")?
                        .as_str(),
                )?;
                continue;
            }
            if !response.status().is_success() {
                return Err(refused_status(response.status()));
            }
            let capacity = FIGURE_LIMIT.min(TOTAL_FIGURE_LIMIT.saturating_sub(self.received));
            if capacity == 0
                || response
                    .content_length()
                    .is_some_and(|length| length > capacity as u64)
            {
                return Err(
                    "The image exceeds the 8 MB file or 64 MB total download limit.".into(),
                );
            }
            let mut bytes = Vec::new();
            let mut buffer = [0; 16 * 1024];
            loop {
                check()?;
                self.remaining()?;
                let count = response
                    .read(&mut buffer)
                    .map_err(|_| unanswered("The image download was interrupted."))?;
                if count == 0 {
                    break;
                }
                self.received = self.received.saturating_add(count);
                if bytes.len() + count > capacity {
                    return Err(
                        "The image exceeds the 8 MB file or 64 MB total download limit.".into(),
                    );
                }
                bytes.extend_from_slice(&buffer[..count]);
            }
            return Ok(bytes);
        }
        Err("The image could not be downloaded.".into())
    }
}

fn image_format(bytes: &[u8]) -> Result<(&'static str, bool)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(("png", true));
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Ok(("jpg", true));
    }
    if bytes.starts_with(b"%PDF-") {
        return Ok(("pdf", true));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok(("gif", false));
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Ok(("webp", false));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        let text = text.trim_start_matches('\u{feff}').trim_start();
        if text.starts_with("<svg")
            || (text.starts_with("<?xml") && text.contains("<svg") && !text.contains("<html"))
        {
            return Ok(("svg", false));
        }
    }
    Err("The downloaded file is not a supported image or PDF. It was not saved as a figure.".into())
}
// A cross-origin image can be displayed but WebKit cannot export its pixels.
// Keep these bytes in an image decoder, including SVGs that contain font paths.
pub(super) fn reader_image(source: &str, url: &str) -> Result<String> {
    let source = Source::parse(source)?;
    let bytes = Fetcher::new().fetch(&source, url, &|| Ok(()))?;
    reader_image_data(&bytes)
}

fn reader_image_data(bytes: &[u8]) -> Result<String> {
    let mime = match image_format(bytes)?.0 {
        "jpg" => "jpeg",
        "svg" => "svg+xml",
        kind @ ("png" | "webp" | "gif") => kind,
        _ => return Err("The figure is not a supported image.".into()),
    };
    Ok(format!(
        "data:image/{mime};base64,{}",
        STANDARD.encode(bytes)
    ))
}

/// Downloads the figures of one document, all within `Fetcher`'s limits. Each answers its bytes
/// and extension; an image LaTeX cannot include is refused.
pub(super) fn latex_figures<'a>(
    check: &'a dyn Fn() -> Result<()>,
) -> impl FnMut(&str) -> LatexFigure + 'a {
    let mut fetcher = Fetcher::new();
    move |url| {
        let bytes = fetcher.fetch(&Source::of_image(url)?, url, check)?;
        Ok(latex_figure(bytes)?)
    }
}

fn latex_figure(bytes: Vec<u8>) -> Result<(&'static str, Vec<u8>)> {
    match image_format(&bytes)? {
        (extension, true) => Ok((extension, bytes)),
        (extension, false) => Err(format!("LaTeX cannot include a {extension} image.")),
    }
}

// ar5iv sometimes omits the version. An unversioned record identifies the
// PDF only when the official abstract page lists a single submission.
fn single_submission(html: &str, id: &str) -> bool {
    let Some((head, body)) = html.split_once("</head>") else {
        return false;
    };
    let expected = format!(r#"<meta property="og:url" content="https://arxiv.org/abs/{id}v1" />"#);
    let Some((history, _)) = body
        .split_once(r#"<div class="submission-history">"#)
        .and_then(|(_, rest)| rest.split_once("</div>"))
    else {
        return false;
    };
    head.matches(r#"property="og:url""#).count() == 1
        && head.contains(&expected)
        && history.contains("<strong>[v1]</strong>")
        && history.matches("[v").count() == 1
}

pub(super) fn reader_single_submission(source: &str) -> Result<bool> {
    let Source::Arxiv(id) = Source::parse(source)? else {
        return Err("Only arXiv has submission versions.".into());
    };
    if id
        .rsplit_once('v')
        .is_some_and(|(_, v)| v.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err("This source already has a version.".into());
    }
    let url = https_url(&format!("https://arxiv.org/abs/{id}"))?;
    let response = Fetcher::new()
        .client(&url)?
        .get(url)
        .timeout(Duration::from_secs(6))
        .send()
        .map_err(|_| "The arXiv submission history is unavailable.")?;
    if !response.status().is_success() {
        return Err("The arXiv submission history is unavailable.".into());
    }
    let mut html = String::new();
    response
        .take(512 * 1024)
        .read_to_string(&mut html)
        .map_err(|_| "The arXiv submission history could not be read.")?;
    Ok(single_submission(&html, &id))
}

fn save_figures(
    staged: &Path,
    input: &[FigureInput],
    mut fetch: impl FnMut(&str) -> Result<Vec<u8>>,
) -> Result<Vec<Figure>> {
    fs::create_dir(staged.join("figures")).map_err(|e| e.to_string())?;
    let mut figures = Vec::new();
    let mut saved_bytes = 0usize;
    for (index, item) in input.iter().enumerate() {
        let mut figure = Figure {
            id: item.id.clone(),
            source_url: item.url.clone(),
            path: None,
            status: "unavailable".into(),
            reason: None,
            caption: item.caption.clone(),
            sha256: None,
        };
        match item.url.as_deref().map(&mut fetch) {
            None => {
                figure.reason =
                    Some(item.unavailable_reason.clone().unwrap_or_else(|| {
                        "The full-text source did not provide this image.".into()
                    }))
            }
            Some(Err(error)) => figure.reason = Some(error),
            Some(Ok(bytes)) => match image_format(&bytes) {
                Err(error) => figure.reason = Some(error),
                Ok(_)
                    if bytes.len() > FIGURE_LIMIT
                        || saved_bytes + bytes.len() > TOTAL_FIGURE_LIMIT =>
                {
                    figure.reason = Some(
                        "The image exceeds the 8 MB file or 64 MB total download limit.".into(),
                    );
                }
                Ok((extension, supported)) => {
                    let path = format!("figures/figure-{:03}.{extension}", index + 1);
                    fs::write(staged.join(&path), &bytes).map_err(|e| e.to_string())?;
                    saved_bytes += bytes.len();
                    figure.path = Some(path);
                    figure.sha256 = Some(digest(&bytes));
                    figure.status = if supported { "saved" } else { "unsupported" }.into();
                    if !supported {
                        figure.reason = Some(format!("The original {extension} was saved unchanged. Convert a copy to PNG, JPEG or PDF before including it with pdfLaTeX."));
                    }
                }
            },
        }
        figures.push(figure);
    }
    Ok(figures)
}
fn tex_title(title: &str) -> String {
    escape_tex(title, char::is_control)
}
fn write_material(staged: &Path, input: &Input, figures: &[Figure]) -> Result<()> {
    let manifest = serde_json::to_vec_pretty(figures).map_err(|e| e.to_string())?;
    let provenance = serde_json::to_vec_pretty(&serde_json::json!({
        "schemaVersion": 1,
        "source": "reconstruction",
        "title": input.title,
        "sourceUrl": input.source_url,
        "license": input.license,
        "createdAt": crate::agent::now_iso(),
        "notice": NOTICE,
        "sourceMaterialSha256": digest(input.markdown.as_bytes()),
        "figureManifestSha256": digest(&manifest),
    }))
    .map_err(|e| e.to_string())?;
    let private = staged.join(".research/papertok-reconstruction");
    files::private_dir(&private)?;
    for (name, bytes) in [
        ("reconstruction.json", provenance.as_slice()),
        ("source-material.md", input.markdown.as_bytes()),
        ("figure-manifest.json", manifest.as_slice()),
    ] {
        fs::write(staged.join(name), bytes).map_err(|e| e.to_string())?;
        fs::write(private.join(name), bytes).map_err(|e| e.to_string())?;
    }
    original_figures(staged, &private, figures)?;
    let scaffold = format!("% Reconstruction scaffold. Read reconstruction.json before editing.\n\\documentclass{{article}}\n\\usepackage[T1]{{fontenc}}\n\\usepackage[utf8]{{inputenc}}\n\\usepackage{{graphicx}}\n\\title{{{}}}\n\\author{{}}\n\\date{{}}\n\\begin{{document}}\n\\maketitle\n\\noindent This is an unfinished reconstruction from the paper text loaded in PaperTok.\n% Replace this scaffold with the paper in source-material.md.\n% Match figures using figure-manifest.json; preserve missing-content notices.\n\\end{{document}}\n", tex_title(&input.title));
    fs::write(staged.join("main.tex"), scaffold).map_err(|e| e.to_string())
}
fn absent(destination: &Path) -> Result<()> {
    if has_source_project(destination) {
        return Err(
            "This paper already has an editor project. Its source was not replaced.".into(),
        );
    }
    Ok(())
}
pub(super) fn is_reconstruction(root: &Path) -> bool {
    root.join(".research/papertok-reconstruction").exists()
}
/// Whether `path` is original material in a reconstructed project.
pub(super) fn is_material(path: &str) -> bool {
    PROTECTED.contains(&path) || path.starts_with("figures/")
}
pub(super) fn require_editable(root: &Path, path: &str) -> Result<()> {
    if is_reconstruction(root) && is_material(path) {
        return Err(
            "This file preserves the reconstruction's original source. Edit main.tex instead."
                .into(),
        );
    }
    Ok(())
}
fn figure_filename(path: &str) -> Result<&str> {
    let name = path
        .strip_prefix("figures/")
        .ok_or("The original figure path is invalid.")?;
    let (number, extension) = name
        .strip_prefix("figure-")
        .and_then(|value| value.rsplit_once('.'))
        .ok_or("The original figure path is invalid.")?;
    if number.len() != 3
        || !number.bytes().all(|byte| byte.is_ascii_digit())
        || !matches!(extension, "png" | "jpg" | "pdf" | "gif" | "webp" | "svg")
    {
        return Err("The original figure path is invalid.".into());
    }
    Ok(name)
}

fn original_figures(
    root: &Path,
    private: &Path,
    figures: &[Figure],
) -> Result<Vec<(String, Vec<u8>)>> {
    if figures.len() > 100 {
        return Err("The original figure manifest exceeds its limit.".into());
    }
    files::private_dir(&private.join("figures"))?;
    let mut originals = Vec::new();
    let mut seen = BTreeSet::new();
    let mut total = 0;
    for figure in figures {
        let Some(path) = figure.path.as_deref() else {
            if figure.status != "unavailable" || figure.sha256.is_some() {
                return Err("The original figure manifest is damaged.".into());
            }
            continue;
        };
        figure_filename(path)?;
        if !matches!(figure.status.as_str(), "saved" | "unsupported") || !seen.insert(path) {
            return Err("The original figure manifest is damaged.".into());
        }
        let saved = private.join(path);
        let exists = fs::symlink_metadata(&saved).is_ok();
        let source_root = if exists { private } else { root };
        let source = files::safe_file(source_root, path).map_err(|error| {
            format!("The original figure {path} is unavailable. Restore it from a source backup. {error}")
        })?;
        let bytes = files::read_bytes(&source, FIGURE_LIMIT as u64)?;
        if figure.sha256.as_deref() != Some(digest(&bytes).as_str()) {
            return Err(format!("The original figure {path} does not match its saved hash. Its current source was kept."));
        }
        total += bytes.len();
        if total > TOTAL_FIGURE_LIMIT {
            return Err("The original figures exceed their 64 MB limit.".into());
        }
        if !exists {
            // Older projects can adopt their visible figure only while it
            // still matches the immutable source manifest.
            preserve_copy(private, &saved, &bytes).map_err(|error| error.to_string())?;
        }
        originals.push((path.into(), bytes));
    }
    Ok(originals)
}

// Publish the finished file in one step without replacing a concurrent edit.
// On volumes without hard links, keep the exclusive write used by older builds.
fn preserve_copy(private: &Path, target: &Path, bytes: &[u8]) -> io::Result<()> {
    let staged = source::Staging::new(private).map_err(io::Error::other)?;
    let ready = staged.path().join("copy");
    files::write_synced(&ready, bytes)?;
    match fs::hard_link(ready, target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Err(error),
        Err(_) => {
            drop(staged);
            files::write_synced(target, bytes)
        }
    }
}

fn preserve_conflict(root: &Path, private: &Path, name: &str, bytes: &[u8]) -> Result<String> {
    let basename = name.rsplit_once('/').map_or(name, |(_, leaf)| leaf);
    let prefix = format!("reconstruction-conflict-{}", &digest(bytes)[..16]);
    for number in 1..=FILE_LIMIT {
        let conflict = if number == 1 {
            format!("{prefix}-{basename}")
        } else {
            format!("{prefix}-{number}-{basename}")
        };
        let file = match files::file_if_present(root, &conflict)? {
            Some(file) => file,
            None => match preserve_copy(private, &root.join(&conflict), bytes) {
                Ok(()) => return Ok(conflict),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    files::safe_file(root, &conflict)?
                }
                Err(error) => return Err(error.to_string()),
            },
        };
        // A previous attempt can have finished copying before restoring the original.
        if file.metadata().map_err(|e| e.to_string())?.len() == bytes.len() as u64
            && files::read_bytes(&file, TEXT_LIMIT as u64)? == bytes
        {
            return Ok(conflict);
        }
    }
    Err("No free filename for the reconstruction conflict copy.".into())
}

// Restore source evidence after sync, keeping each changed remote file beside it.
pub(super) fn restore_material(root: &Path) -> Result<Vec<String>> {
    let directory = root.join(".research/papertok-reconstruction");
    if !directory.exists() {
        return Ok(Vec::new());
    }
    files::private_dir(&root.join(".research"))?;
    files::private_dir(&directory)?;
    let mut material = Vec::new();
    for name in PROTECTED {
        material.push((
            name.to_string(),
            files::read_bytes(&files::safe_file(&directory, name)?, TEXT_LIMIT as u64)?,
        ));
    }
    let provenance: serde_json::Value = serde_json::from_slice(&material[0].1)
        .map_err(|_| "The original reconstruction record is damaged.")?;
    if provenance["sourceMaterialSha256"].as_str() != Some(digest(&material[1].1).as_str())
        || provenance["figureManifestSha256"].as_str() != Some(digest(&material[2].1).as_str())
    {
        return Err("The original reconstruction evidence does not match its saved hashes.".into());
    }
    if let Some(expected_pdf_pages) = provenance["pdfPagesSha256"].as_str() {
        let pages_manifest = files::read_bytes(
            &files::safe_file(&directory, PDF_PAGES_MANIFEST)?,
            TEXT_LIMIT as u64,
        )?;
        if digest(&pages_manifest) != expected_pdf_pages {
            return Err(
                "The original PDF reconstruction page index does not match its saved hash.".into(),
            );
        }
    }
    let figures: Vec<Figure> = serde_json::from_slice(&material[2].1)
        .map_err(|_| "The original figure manifest is damaged.")?;
    material.extend(original_figures(root, &directory, &figures)?);
    let mut conflicts = Vec::new();
    for (name, original) in material {
        let target = root.join(&name);
        if name.starts_with("figures/") {
            files::private_dir(&root.join("figures"))?;
        }
        let read_current = || {
            files::file_if_present(root, &name)?
                .map(|file| files::read_bytes(&file, TEXT_LIMIT as u64))
                .transpose()
        };
        let current = read_current()?;
        if current.as_deref() == Some(original.as_slice()) {
            continue;
        }
        if let Some(bytes) = &current {
            conflicts.push(preserve_conflict(root, &directory, &name, bytes)?);
        } else {
            conflicts.push(name.clone());
        }
        // Keep unfinished restorations in .research, outside ZIP exports and Overleaf sync.
        let staged = source::Staging::new(&directory)?;
        let ready = staged.path().join("restore");
        files::write_synced(&ready, &original).map_err(|error| error.to_string())?;
        if read_current()? != current {
            return Err(format!(
                "The file {name} changed again during recovery. Try again."
            ));
        }
        fs::rename(ready, &target).map_err(|error| error.to_string())?;
    }
    Ok(conflicts)
}
pub(super) fn prepare(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    input: Input,
    lease: Session,
) -> Result<Prepared> {
    let source = validate(&input)?;
    let _guard = lock()?;
    lease.check()?;
    let destination = root(app, uid, paper_key)?;
    absent(&destination)?;
    let staged = source::Staging::new(destination.parent().ok_or("Missing account folder")?)?;
    let mut fetcher = Fetcher::new();
    let figures = save_figures(staged.path(), &input.figures, |url| {
        Ok(fetcher.fetch(&source, url, &|| lease.check())?)
    })?;
    lease.check()?;
    write_material(staged.path(), &input, &figures)?;
    lease.check()?;
    absent(&destination)?;
    finish_import(staged.path(), &destination, "reconstruction", &lease)?;
    let project = lease.commit(|| snapshot(&destination, paper_key))?;
    lease.check()?;
    library::record_activity(app, &lease, paper_key);
    changed(app, uid, paper_key);
    Ok(Prepared {
        project,
        figures,
        notice: NOTICE,
        pdf: None,
    })
}

fn valid_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_pdf_begin(input: &PdfBeginInput) -> Result<Option<String>> {
    if input.title.trim().is_empty() || input.title.len() > 4096 || input.title.contains('\0') {
        return Err("The PDF reconstruction title is missing or exceeds its limit.".into());
    }
    if input.total_pages == 0
        || input.page_start == 0
        || input.page_start > input.page_end
        || input.page_end > input.total_pages
    {
        return Err("The PDF page range is invalid.".into());
    }
    if input
        .license
        .as_ref()
        .is_some_and(|license| license.len() > 4096 || license.contains('\0'))
    {
        return Err("The PDF reconstruction license exceeds its limit.".into());
    }
    if !input.pdf_sha256.bytes().all(|b| b.is_ascii_hexdigit()) || input.pdf_sha256.len() != 64 {
        return Err("The PDF SHA-256 fingerprint must be 64 hexadecimal characters.".into());
    }
    let source_url = match input
        .source_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(value) => {
            if value.len() > 4096 || value.chars().any(char::is_control) {
                return Err("The PDF source URL is invalid.".into());
            }
            let parsed = Url::parse(value).map_err(|_| "The PDF source URL is invalid.")?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err("The PDF source URL must use HTTP or HTTPS.".into());
            }
            Some(value.to_owned())
        }
    };
    Ok(source_url)
}

fn pdf_prep_dir(account: &Path, session_id: &str) -> Result<PathBuf> {
    if !valid_hex64(session_id) {
        return Err("The PDF preparation session identifier is invalid.".into());
    }
    let dir = account.join(format!("{PDF_PREP_PREFIX}{session_id}"));
    if fs::symlink_metadata(&dir)
        .map_err(|_| "The PDF preparation session was cancelled or expired.")?
        .file_type()
        .is_symlink()
        || !dir.is_dir()
    {
        return Err("The PDF preparation session folder is invalid.".into());
    }
    Ok(dir)
}

fn page_stem(page: u32) -> String {
    format!("page-{page:04}")
}

fn read_prep_record(dir: &Path, paper_key: &str) -> Result<PdfPrepRecord> {
    let bytes = files::read_bytes(&files::safe_file(dir, "session.json")?, 64 * 1024)?;
    let record: PdfPrepRecord =
        serde_json::from_slice(&bytes).map_err(|_| "The PDF preparation session is damaged.")?;
    if record.paper_key != paper_key {
        return Err("This PDF preparation session belongs to a different paper.".into());
    }
    Ok(record)
}

fn begin_pdf_at(
    account_dir: &Path,
    destination: &Path,
    paper_key: &str,
    input: PdfBeginInput,
    lease: &Session,
) -> Result<PdfPrepSession> {
    let source_url = validate_pdf_begin(&input)?;
    let _guard = lock()?;
    lease.check()?;
    absent(destination)?;
    files::private_dir(account_dir)?;
    let _ = source::sweep_staging(account_dir, Duration::from_secs(6 * 3600));
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let session_id = digest(&random);
    let dir = account_dir.join(format!("{PDF_PREP_PREFIX}{session_id}"));
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    files::private_dir(&dir)?;
    files::private_dir(&dir.join("pages"))?;
    let record = PdfPrepRecord {
        paper_key: paper_key.to_owned(),
        title: input.title,
        total_pages: input.total_pages,
        page_start: input.page_start,
        page_end: input.page_end,
        source_url,
        license: input.license,
        pdf_sha256: input.pdf_sha256.to_ascii_lowercase(),
    };
    let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    history::atomic_write(&dir.join("session.json"), &bytes)?;
    Ok(PdfPrepSession { session_id })
}

pub(super) fn begin_pdf(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    input: PdfBeginInput,
    lease: Session,
) -> Result<PdfPrepSession> {
    let destination = root(app, uid, paper_key)?;
    let account_dir = destination.parent().ok_or("Missing account folder")?;
    begin_pdf_at(account_dir, &destination, paper_key, input, &lease)
}

fn add_pdf_page_at(
    account_dir: &Path,
    paper_key: &str,
    session_id: &str,
    page: PdfPageInput,
    lease: &Session,
) -> Result<()> {
    if page.text.len() > PDF_PAGE_TEXT_LIMIT || page.text.contains('\0') {
        return Err("The extracted text for this PDF page exceeds its limit.".into());
    }
    let png_bytes = STANDARD
        .decode(page.png_base64.trim())
        .map_err(|_| "The rendered PDF page is not valid base64.")?;
    if png_bytes.len() > pdf_raster::MAX_PAGE_PNG_BYTES {
        return Err("The rendered PDF page exceeds the 16 MB limit.".into());
    }
    // Validate and decode outside OPERATIONS so CPU work never blocks other editor calls.
    let decoded = pdf_raster::decode_png(&png_bytes)?;
    if page.width.is_some_and(|w| w != decoded.width)
        || page.height.is_some_and(|h| h != decoded.height)
    {
        return Err("The rendered PDF page dimensions do not match its PNG header.".into());
    }
    let sha = digest(&png_bytes);
    let char_count = page.text.chars().filter(|ch| !ch.is_whitespace()).count();

    let _guard = lock()?;
    lease.check()?;
    let dir = pdf_prep_dir(account_dir, session_id)?;
    let record = read_prep_record(&dir, paper_key)?;
    if page.page_number < record.page_start || page.page_number > record.page_end {
        return Err(format!(
            "Page {} is outside the prepared range {}–{}.",
            page.page_number, record.page_start, record.page_end
        ));
    }
    let pages_dir = dir.join("pages");
    let stem = page_stem(page.page_number);
    history::atomic_write(&pages_dir.join(format!("{stem}.png")), &png_bytes)?;
    history::atomic_write(&pages_dir.join(format!("{stem}.txt")), page.text.as_bytes())?;
    let entry = PdfPageEntry {
        page: page.page_number,
        width: decoded.width,
        height: decoded.height,
        sha256: sha,
        char_count,
    };
    let meta = serde_json::to_vec(&entry).map_err(|e| e.to_string())?;
    history::atomic_write(&pages_dir.join(format!("{stem}.meta.json")), &meta)?;
    Ok(())
}

pub(super) fn add_pdf_page(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    session_id: &str,
    page: PdfPageInput,
    lease: Session,
) -> Result<()> {
    let account_dir = account(app, uid)?;
    add_pdf_page_at(&account_dir, paper_key, session_id, page, &lease)
}

fn cancel_pdf_at(account_dir: &Path, session_id: &str, lease: &Session) -> Result<()> {
    let _guard = lock()?;
    lease.check()?;
    if !valid_hex64(session_id) {
        return Err("The PDF preparation session identifier is invalid.".into());
    }
    let dir = account_dir.join(format!("{PDF_PREP_PREFIX}{session_id}"));
    if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_dir()) {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(())
}

pub(super) fn cancel_pdf(
    app: &AppHandle,
    uid: &str,
    session_id: &str,
    lease: Session,
) -> Result<()> {
    let account_dir = account(app, uid)?;
    cancel_pdf_at(&account_dir, session_id, &lease)
}

fn build_pdf_source_material(
    record: &PdfPrepRecord,
    pages: &[(PdfPageEntry, String)],
    scanned_likely: bool,
) -> String {
    let mut out = String::new();
    out.push_str("# PDF reconstruction source material\n\n");
    out.push_str(&format!("- Title: {}\n", record.title));
    out.push_str(&format!(
        "- Pages prepared: {}–{} of {}\n",
        record.page_start, record.page_end, record.total_pages
    ));
    out.push_str(&format!(
        "- Source URL: {}\n",
        record
            .source_url
            .as_deref()
            .unwrap_or("Local or direct PDF")
    ));
    out.push_str(&format!(
        "- License: {}\n",
        record.license.as_deref().unwrap_or("License not supplied")
    ));
    out.push_str(&format!("- PDF SHA-256: {}\n", record.pdf_sha256));
    out.push_str(&format!(
        "- Text layer: {}\n",
        if scanned_likely {
            "sparse or scanned (read pages visually with editor_read_pdf_page)"
        } else {
            "extracted text available alongside rendered page images"
        }
    ));
    out.push_str("\nUse `editor_read_pdf_page` to inspect each page's complete extracted text and rendered image, and `editor_crop_pdf_figure` to crop figures into `figures/<id>.png`.\n\n");
    out.push_str("## Page index\n\n");
    for (entry, text) in pages {
        let preview: String = text
            .split_whitespace()
            .take(18)
            .collect::<Vec<_>>()
            .join(" ");
        let preview = if preview.is_empty() {
            "(no selectable text)".to_owned()
        } else {
            preview.chars().take(160).collect()
        };
        let line = format!(
            "- Page {} ({}x{} px, {} chars): {}\n",
            entry.page, entry.width, entry.height, entry.char_count, preview
        );
        if out.len() + line.len() > MARKDOWN_LIMIT - 256 {
            out.push_str("- _(Remaining pages omitted from index; use `editor_read_pdf_page`.)_\n");
            break;
        }
        out.push_str(&line);
    }
    out
}

fn finish_pdf_at(
    account_dir: &Path,
    destination: &Path,
    paper_key: &str,
    session_id: &str,
    lease: &Session,
) -> Result<Prepared> {
    let _guard = lock()?;
    lease.check()?;
    absent(destination)?;
    let prep_dir = pdf_prep_dir(account_dir, session_id)?;
    let record = read_prep_record(&prep_dir, paper_key)?;
    let pages_dir = prep_dir.join("pages");

    let mut page_entries = Vec::new();
    let mut page_texts = Vec::new();
    let mut total_chars = 0usize;
    for page in record.page_start..=record.page_end {
        let stem = page_stem(page);
        let meta_path = files::safe_file(&pages_dir, &format!("{stem}.meta.json"))
            .map_err(|_| format!("Page {page} was not uploaded before finishing."))?;
        let png_path = files::safe_file(&pages_dir, &format!("{stem}.png"))
            .map_err(|_| format!("Page {page} image is missing."))?;
        let txt_path = files::safe_file(&pages_dir, &format!("{stem}.txt"))
            .map_err(|_| format!("Page {page} text is missing."))?;
        let entry: PdfPageEntry =
            serde_json::from_slice(&files::read_bytes(&meta_path, 16 * 1024)?)
                .map_err(|_| format!("Page {page} metadata is damaged."))?;
        if entry.page != page || !png_path.is_file() {
            return Err(format!("Page {page} metadata does not match."));
        }
        let text_bytes = files::read_bytes(&txt_path, PDF_PAGE_TEXT_LIMIT as u64)?;
        let text = String::from_utf8(text_bytes)
            .map_err(|_| format!("Page {page} extracted text is not valid UTF-8."))?;
        total_chars = total_chars.saturating_add(entry.char_count);
        page_entries.push(entry.clone());
        page_texts.push((entry, text));
    }

    let prepared_count = page_entries.len().max(1);
    let scanned_likely = (total_chars / prepared_count) < SCANNED_CHAR_THRESHOLD;
    let info = PdfPagesInfo {
        total_pages: record.total_pages,
        page_start: record.page_start,
        page_end: record.page_end,
        scanned_likely,
        pdf_sha256: record.pdf_sha256.clone(),
        pages: page_entries,
    };

    let markdown = build_pdf_source_material(&record, &page_texts, scanned_likely);
    let manifest_bytes = b"[]".to_vec();
    let pdf_pages_bytes = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
    let provenance = serde_json::to_vec_pretty(&serde_json::json!({
        "schemaVersion": 2,
        "source": "reconstruction",
        "kind": "pdf",
        "title": record.title,
        "sourceUrl": record.source_url,
        "license": record.license,
        "pdfSha256": record.pdf_sha256,
        "totalPages": record.total_pages,
        "pageStart": record.page_start,
        "pageEnd": record.page_end,
        "scannedLikely": scanned_likely,
        "createdAt": crate::agent::now_iso(),
        "notice": PDF_NOTICE,
        "sourceMaterialSha256": digest(markdown.as_bytes()),
        "figureManifestSha256": digest(&manifest_bytes),
        "pdfPagesSha256": digest(&pdf_pages_bytes),
    }))
    .map_err(|e| e.to_string())?;

    let staged = source::Staging::new(account_dir)?;
    let private = staged.path().join(".research/papertok-reconstruction");
    files::private_dir(&private)?;
    for (name, bytes) in [
        ("reconstruction.json", provenance.as_slice()),
        ("source-material.md", markdown.as_bytes()),
        ("figure-manifest.json", manifest_bytes.as_slice()),
    ] {
        fs::write(staged.path().join(name), bytes).map_err(|e| e.to_string())?;
        fs::write(private.join(name), bytes).map_err(|e| e.to_string())?;
    }
    fs::write(private.join(PDF_PAGES_MANIFEST), &pdf_pages_bytes).map_err(|e| e.to_string())?;
    fs::create_dir_all(staged.path().join("figures")).map_err(|e| e.to_string())?;
    for entry in &info.pages {
        let _ = fs::remove_file(pages_dir.join(format!("{}.meta.json", page_stem(entry.page))));
    }
    // Move prepared page rasters into private .research/ (zero duplicate copy on disk,
    // kept out of Overleaf sync, ZIP exports, and validate_tree's 128 MB project cap).
    fs::rename(&pages_dir, private.join("pages")).map_err(|e| e.to_string())?;

    let scaffold = format!(
        "% PDF reconstruction scaffold. Read reconstruction.json and inspect pages with editor_read_pdf_page.\n\
         \\documentclass{{article}}\n\
         \\usepackage[T1]{{fontenc}}\n\
         \\usepackage[utf8]{{inputenc}}\n\
         \\usepackage{{amsmath,amssymb,graphicx}}\n\
         \\title{{{}}}\n\
         \\author{{}}\n\
         \\date{{}}\n\
         \\begin{{document}}\n\
         \\maketitle\n\
         \\noindent This is an unfinished reconstruction from the paper's PDF in PaperTok.\n\
         % Reconstruct the paper faithfully from the PDF pages using editor_read_pdf_page and editor_crop_pdf_figure.\n\
         \\end{{document}}\n",
        tex_title(&record.title)
    );
    fs::write(staged.path().join("main.tex"), scaffold).map_err(|e| e.to_string())?;

    lease.check()?;
    absent(destination)?;
    finish_import(staged.path(), destination, "reconstruction", lease)?;
    let _ = fs::remove_dir_all(&prep_dir);
    let project = lease.commit(|| snapshot(destination, paper_key))?;
    lease.check()?;
    Ok(Prepared {
        project,
        figures: Vec::new(),
        notice: PDF_NOTICE,
        pdf: Some(PdfPreparedSummary {
            total_pages: record.total_pages,
            page_start: record.page_start,
            page_end: record.page_end,
            scanned_likely,
        }),
    })
}

pub(super) fn finish_pdf(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    session_id: &str,
    lease: Session,
) -> Result<Prepared> {
    let destination = root(app, uid, paper_key)?;
    let account_dir = destination.parent().ok_or("Missing account folder")?;
    let prepared = finish_pdf_at(account_dir, &destination, paper_key, session_id, &lease)?;
    library::record_activity(app, &lease, paper_key);
    changed(app, uid, paper_key);
    Ok(prepared)
}

/// Whether `root` holds a PDF-backed reconstruction project.
pub(super) fn is_pdf_reconstruction(root: &Path) -> bool {
    let manifest = root
        .join(".research/papertok-reconstruction")
        .join(PDF_PAGES_MANIFEST);
    fs::symlink_metadata(&manifest).is_ok_and(|meta| meta.file_type().is_file())
}

/// Metadata for a PDF reconstruction project, or `None` if this project is not PDF-backed.
pub(super) fn pdf_pages_info(root: &Path) -> Result<Option<PdfPagesInfo>> {
    if !is_pdf_reconstruction(root) {
        return Ok(None);
    }
    let private = root.join(".research/papertok-reconstruction");
    let path = files::safe_file(&private, PDF_PAGES_MANIFEST)?;
    let bytes = files::read_bytes(&path, TEXT_LIMIT as u64)?;
    let info: PdfPagesInfo = serde_json::from_slice(&bytes)
        .map_err(|_| "The PDF reconstruction page index is damaged.")?;
    Ok(Some(info))
}

fn pdf_page_entry(info: &PdfPagesInfo, page: u32) -> Result<&PdfPageEntry> {
    if page < info.page_start || page > info.page_end {
        return Err(format!(
            "Page {page} is outside the prepared PDF pages ({}–{}).",
            info.page_start, info.page_end
        ));
    }
    info.pages
        .iter()
        .find(|entry| entry.page == page)
        .ok_or_else(|| format!("Page {page} is not available in this PDF reconstruction."))
}

/// Reads one prepared PDF page's extracted text and a token-efficient preview PNG
/// (with an optional 0..1000 normalized coordinate grid for accurate figure cropping).
pub(super) fn read_pdf_page(root: &Path, page: u32, with_grid: bool) -> Result<PdfPageRead> {
    let info = pdf_pages_info(root)?.ok_or("This paper is not a PDF reconstruction project.")?;
    let entry = pdf_page_entry(&info, page)?;
    let pages_dir = root.join(".research/papertok-reconstruction/pages");
    let stem = page_stem(page);
    let png_path = files::safe_file(&pages_dir, &format!("{stem}.png"))?;
    let txt_path = files::safe_file(&pages_dir, &format!("{stem}.txt"))?;
    let png_bytes = files::read_bytes(&png_path, pdf_raster::MAX_PAGE_PNG_BYTES as u64)?;
    if digest(&png_bytes) != entry.sha256 {
        return Err(format!("Page {page} image failed its integrity check."));
    }
    let text_bytes = files::read_bytes(&txt_path, PDF_PAGE_TEXT_LIMIT as u64)?;
    let text = String::from_utf8(text_bytes)
        .map_err(|_| format!("Page {page} extracted text is damaged."))?;

    let decoded = pdf_raster::decode_png(&png_bytes)?;
    let scaled = pdf_raster::downscale_width(&decoded, pdf_raster::PREVIEW_MAX_WIDTH);
    let preview = if with_grid {
        pdf_raster::annotate_grid(&scaled)
    } else {
        scaled
    };
    let preview_png = pdf_raster::encode_png(&preview)?;
    Ok(PdfPageRead {
        page,
        page_start: info.page_start,
        page_end: info.page_end,
        total_pages: info.total_pages,
        width: decoded.width,
        height: decoded.height,
        scanned_likely: info.scanned_likely,
        text,
        preview_png_base64: STANDARD.encode(&preview_png),
    })
}

/// Crops a normalized `[x1..x2, y1..y2]` (`0..1000`) rectangle from the full-resolution
/// master PNG of `page`, returning encoded RGB PNG bytes and dimensions.
pub(super) fn crop_pdf_figure_bytes(
    root: &Path,
    page: u32,
    x1: u32,
    y1: u32,
    x2: u32,
    y2: u32,
) -> Result<(Vec<u8>, u32, u32)> {
    let info = pdf_pages_info(root)?.ok_or("This paper is not a PDF reconstruction project.")?;
    let entry = pdf_page_entry(&info, page)?;
    let pages_dir = root.join(".research/papertok-reconstruction/pages");
    let stem = page_stem(page);
    let png_path = files::safe_file(&pages_dir, &format!("{stem}.png"))?;
    let png_bytes = files::read_bytes(&png_path, pdf_raster::MAX_PAGE_PNG_BYTES as u64)?;
    if digest(&png_bytes) != entry.sha256 {
        return Err(format!("Page {page} image failed its integrity check."));
    }
    let decoded = pdf_raster::decode_png(&png_bytes)?;
    let cropped = pdf_raster::crop_normalized(&decoded, x1, y1, x2, y2)?;
    let encoded = pdf_raster::encode_png(&cropped)?;
    if encoded.len() > FIGURE_LIMIT {
        return Err("The cropped figure exceeds the 8 MB limit. Crop a tighter region.".into());
    }
    Ok((encoded, cropped.width, cropped.height))
}

/// Loads per-page extracted text for deterministic coverage auditing.
pub(super) fn load_pdf_page_texts(root: &Path) -> Result<Vec<(u32, String)>> {
    let Some(info) = pdf_pages_info(root)? else {
        return Ok(Vec::new());
    };
    if info.scanned_likely {
        return Ok(Vec::new());
    }
    let pages_dir = root.join(".research/papertok-reconstruction/pages");
    let mut out = Vec::with_capacity(info.pages.len());
    for entry in &info.pages {
        let txt_path = files::safe_file(&pages_dir, &format!("{}.txt", page_stem(entry.page)))?;
        let text_bytes = files::read_bytes(&txt_path, PDF_PAGE_TEXT_LIMIT as u64)?;
        if let Ok(text) = String::from_utf8(text_bytes) {
            out.push((entry.page, text));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> Input {
        Input {
            title: "A paper & its evidence".into(),
            markdown: "# Paper\n\nFull body α, an equation $x=1$ and references.\n".into(),
            scope: "full".into(),
            source_url: "https://arxiv.org/html/2312.00752v2".into(),
            license: None,
            figures: vec![],
        }
    }
    fn figure(id: &str, url: Option<&str>) -> FigureInput {
        FigureInput {
            id: id.into(),
            url: url.map(str::to_string),
            caption: Some("Original caption".into()),
            unavailable_reason: None,
        }
    }
    #[test]
    fn reader_accepts_only_passive_image_formats() {
        assert!(reader_image_data(b"<svg><use href='#glyph'/></svg>")
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
        assert!(reader_image_data(b"%PDF-1.7").is_err());
        assert!(reader_image_data(b"<html>not an image</html>").is_err());
        assert!(reader_image(
            "https://arxiv.org/html/2512.21046",
            "https://arxiv.org/html/2512.21047/fig.svg"
        )
        .is_err());
    }

    #[test]
    fn reader_requires_an_unambiguous_single_submission_for_the_same_paper() {
        let html = r#"<head><meta property="og:url" content="https://arxiv.org/abs/2512.21046v1" /></head>
            <div class="submission-history"><strong>[v1]</strong></div>"#;
        assert!(single_submission(html, "2512.21046"));
        assert!(!single_submission(html, "2512.21047"));
        assert!(!single_submission(
            &html.replace("[v1]", "[v1] [v2]"),
            "2512.21046"
        ));
        assert!(!single_submission(
            &html.replace("21046v1", "21046v2"),
            "2512.21046"
        ));
        assert!(!single_submission(
            &html.replace("</div>", ""),
            "2512.21046"
        ));
    }

    #[test]
    fn images_stay_with_the_source_paper_and_public_hosts() {
        let source = Source::parse("https://arxiv.org/html/2312.00752v2").unwrap();
        assert!(source
            .image("https://ar5iv.labs.arxiv.org/html/2312.00752v2/assets/figure.png")
            .is_ok());
        for url in [
            "https://arxiv.org/html/2312.00752v1/figure.png",
            "https://arxiv.org/html/2401.00001/figure.png",
            "https://arxiv.org/html/2312.00752v2/../../api",
            "https://arxiv.org/html/2312.00752v2/%2f..%2fsecret",
            "https://arxiv.org:8080/html/2312.00752v2/figure.png",
            "https://user@arxiv.org/html/2312.00752v2/figure.png",
            "https://127.0.0.1/image.png",
            "file:///etc/passwd",
            "http://arxiv.org/html/2312.00752v2/figure.png",
        ] {
            assert!(source.image(url).is_err(), "{url}");
        }
        let unversioned = Source::parse("https://ar5iv.org/html/hep-th/9901001").unwrap();
        assert!(unversioned
            .image("https://ar5iv.org/html/hep-th/9901001v3/f.png")
            .is_ok());
    }
    #[test]
    fn a_figure_without_its_paper_still_stays_on_the_paper_hosts() {
        for url in [
            "https://arxiv.org/html/2312.00752v2/x1.png",
            "https://ar5iv.labs.arxiv.org/html/hep-th/9901001v3/f.png",
            "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/123/abc/figure.jpg",
            "https://europepmc.org/api/fulltextRepo?pprId=PPR5678&type=FILE&fileName=fig1.jpg&mimeType=image/jpeg",
        ] {
            let source = Source::of_image(url).unwrap();
            assert!(source.image(url).is_ok(), "{url}");
        }
        for url in [
            "https://example.com/figure.png",
            "https://127.0.0.1/image.png",
            "http://arxiv.org/html/2312.00752v2/x1.png",
            "https://arxiv.org/html/not-a-paper/x1.png",
            "https://arxiv.org/pdf/2312.00752v2",
            "https://cdn.ncbi.nlm.nih.gov/other/figure.jpg",
            "https://europepmc.org/api/fulltextRepo?type=FILE",
            "file:///etc/passwd",
        ] {
            let accepted = Source::of_image(url).and_then(|source| source.image(url));
            assert!(accepted.is_err(), "{url}");
        }
        assert_eq!(latex_figure(b"%PDF-1.7".to_vec()).unwrap().0, "pdf");
        for bytes in [&b"GIF89a"[..], b"<svg></svg>", b"<html></html>"] {
            assert!(latex_figure(bytes.to_vec()).is_err());
        }
    }
    #[test]
    fn only_a_failure_of_the_moment_can_be_tried_again() {
        let image = "https://arxiv.org/html/2312.00752v2/x1.png";
        let source = Source::of_image(image).unwrap();
        let signed_in = || Ok(());
        // Without time left, nothing is resolved nor downloaded.
        let mut late = Fetcher::new();
        late.deadline = Instant::now();
        std::thread::sleep(Duration::from_millis(2));
        let is_retry = |error| matches!(error, FigureError::Retry(_));
        assert!(matches!(
            late.fetch(&source, image, &signed_in),
            Err(FigureError::Unanswered(_))
        ));
        let signed_out = || Err("Signed out".into());
        assert_eq!(
            Fetcher::new().fetch(&source, image, &signed_out),
            Err(FigureError::Stopped("Signed out".into()))
        );
        let elsewhere = "https://example.com/x1.png";
        let refused = Fetcher::new().fetch(&source, elsewhere, &signed_in);
        assert!(!is_retry(refused.unwrap_err()));
        for (status, expected) in [
            (404, false),
            (403, false),
            (410, false),
            (408, true),
            (429, true),
            (500, true),
            (503, true),
        ] {
            let status = reqwest::StatusCode::from_u16(status).unwrap();
            assert_eq!(is_retry(refused_status(status)), expected, "{status}");
        }
    }
    #[test]
    fn europe_pmc_limits_images_to_its_article_provider() {
        let pmc = Source::parse("https://europepmc.org/article/PMC/PMC1234").unwrap();
        assert!(pmc
            .image("https://cdn.ncbi.nlm.nih.gov/pmc/blobs/123/abc/figure.jpg")
            .is_ok());
        assert!(pmc
            .image("https://cdn.ncbi.nlm.nih.gov/other/figure.jpg")
            .is_err());
        let ppr = Source::parse("https://europepmc.org/article/PPR/PPR5678").unwrap();
        assert!(ppr.image("https://europepmc.org/api/fulltextRepo?pprId=PPR5678&type=FILE&fileName=fig1.jpg&mimeType=image/jpeg").is_ok());
        for suffix in [
            "pprId=PPR1234&type=FILE&fileName=fig1.jpg&mimeType=image/jpeg",
            "pprId=PPR5678&type=FILE&fileName=..%2Fsecret&mimeType=image/jpeg",
            "pprId=PPR5678&type=METADATA&fileName=fig1.jpg&mimeType=image/jpeg",
        ] {
            assert!(ppr
                .image(&format!("https://europepmc.org/api/fulltextRepo?{suffix}"))
                .is_err());
        }
    }
    #[test]
    fn rejects_partial_text_duplicate_figures_and_private_addresses() {
        let mut data = input();
        assert!(validate(&data).is_ok());
        data.scope = "abstract".into();
        assert!(validate(&data).is_err());
        data.scope = "full".into();
        data.figures = vec![figure("same", None), figure("same", None)];
        assert!(validate(&data).is_err());
        data.figures.clear();
        data.markdown = "α".repeat(600_000);
        assert!(validate(&data).is_err());
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        assert!(public_address("8.8.8.8".parse().unwrap()));
        assert!(public_address("2606:4700::1111".parse().unwrap()));
    }
    #[test]
    fn preserves_figure_bytes_and_reports_missing_or_unsupported_images() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let png = b"\x89PNG\r\n\x1a\noriginal bytes";
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><path/></svg>";
        let inputs = vec![
            figure("png", Some("png")),
            figure("svg", Some("svg")),
            figure("missing", None),
            figure("down", Some("down")),
            figure("html", Some("html")),
        ];
        let result = save_figures(staged.path(), &inputs, |url| match url {
            "png" => Ok(png.to_vec()),
            "svg" => Ok(svg.to_vec()),
            "html" => Ok(b"<html>Error</html>".to_vec()),
            _ => Err("HTTP 404".into()),
        })
        .unwrap();
        assert_eq!(
            result
                .iter()
                .map(|figure| figure.status.as_str())
                .collect::<Vec<_>>(),
            [
                "saved",
                "unsupported",
                "unavailable",
                "unavailable",
                "unavailable"
            ]
        );
        assert_eq!(
            fs::read(staged.path().join(result[0].path.as_ref().unwrap())).unwrap(),
            png
        );
        assert_eq!(
            fs::read(staged.path().join(result[1].path.as_ref().unwrap())).unwrap(),
            svg
        );
        assert_eq!(result[0].sha256.as_deref(), Some(digest(png).as_str()));
        assert!(result[4].path.is_none());
    }
    #[test]
    fn reconstruction_is_marked_exported_and_does_not_replace_a_project() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let data = input();
        write_material(staged.path(), &data, &[]).unwrap();
        project::open(staged.path()).unwrap();
        assert_eq!(
            fs::read_to_string(staged.path().join("source-material.md")).unwrap(),
            data.markdown
        );
        assert!(absent(staged.path()).is_err());
        let original = files::read(staged.path(), "reconstruction.json").unwrap();
        assert!(files::write(
            staged.path(),
            "reconstruction.json",
            "{}",
            &original.revision
        )
        .is_err());
        let main = files::read(staged.path(), "main.tex").unwrap();
        assert!(files::write(staged.path(), "main.tex", "Edited paper", &main.revision).is_ok());
        let archive_dir = source::Staging::new(&std::env::temp_dir()).unwrap();
        let zip_path = archive_dir.path().join("source.zip");
        project::export_project_zip(staged.path(), &zip_path).unwrap();
        let mut zip = zip::ZipArchive::new(fs::File::open(zip_path).unwrap()).unwrap();
        let names = zip
            .file_names()
            .map(|name| name.unwrap().into_owned())
            .collect::<Vec<_>>();
        assert!(names
            .iter()
            .any(|name| name.ends_with("/reconstruction.json") || name == "reconstruction.json"));
        assert!(!names.iter().any(|name| name.contains(".research")));
        let mut exported = String::new();
        let name = names
            .iter()
            .find(|name| name.ends_with("reconstruction.json"))
            .unwrap();
        zip.by_name(name)
            .unwrap()
            .read_to_string(&mut exported)
            .unwrap();
        let metadata: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(metadata["source"], "reconstruction");
        assert_eq!(
            metadata["sourceMaterialSha256"],
            digest(data.markdown.as_bytes())
        );
    }
    #[test]
    fn remote_provenance_edits_are_preserved_beside_original_record() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let data = input();
        write_material(staged.path(), &data, &[]).unwrap();
        let interrupted = staged
            .path()
            .join(".research/papertok-reconstruction")
            .join(format!("{}.restore", digest(b"source-material.md")));
        fs::write(&interrupted, b"partial restore").unwrap();
        fs::write(
            staged.path().join("source-material.md"),
            "A collaborator's edit",
        )
        .unwrap();
        let conflicts = restore_material(staged.path()).unwrap();
        assert_eq!(fs::read(interrupted).unwrap(), b"partial restore");
        assert_eq!(conflicts.len(), 1);
        assert_eq!(
            fs::read_to_string(staged.path().join(&conflicts[0])).unwrap(),
            "A collaborator's edit"
        );
        assert_eq!(
            fs::read_to_string(staged.path().join("source-material.md")).unwrap(),
            data.markdown
        );
        assert!(restore_material(staged.path()).unwrap().is_empty());
    }

    #[test]
    fn remote_figure_edits_and_deletions_restore_original_bytes_for_build_and_export() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let data = input();
        let original = b"\x89PNG\r\n\x1a\noriginal figure";
        let figures = save_figures(
            staged.path(),
            &[
                figure(
                    "modified",
                    Some("https://arxiv.org/html/2312.00752v2/first.png"),
                ),
                figure(
                    "deleted",
                    Some("https://arxiv.org/html/2312.00752v2/second.png"),
                ),
            ],
            |_| Ok(original.to_vec()),
        )
        .unwrap();
        write_material(staged.path(), &data, &figures).unwrap();
        fs::write(
            staged.path().join("figures/figure-001.png"),
            b"collaborator's replacement",
        )
        .unwrap();
        fs::remove_file(staged.path().join("figures/figure-002.png")).unwrap();
        let conflicts = restore_material(staged.path()).unwrap();
        assert_eq!(
            fs::read(staged.path().join("figures/figure-001.png")).unwrap(),
            original
        );
        assert_eq!(
            fs::read(staged.path().join("figures/figure-002.png")).unwrap(),
            original
        );
        assert_eq!(conflicts.len(), 2);
        assert!(conflicts.contains(&"figures/figure-002.png".to_string()));
        let changed = conflicts
            .iter()
            .find(|path| path.starts_with("reconstruction-conflict-"))
            .unwrap();
        assert_eq!(
            fs::read(staged.path().join(changed)).unwrap(),
            b"collaborator's replacement"
        );
        let build = source::Staging::new(&std::env::temp_dir()).unwrap();
        source::copy_folder(staged.path(), build.path()).unwrap();
        assert_eq!(
            fs::read(build.path().join("figures/figure-001.png")).unwrap(),
            original
        );
        assert_eq!(
            fs::read(build.path().join("figures/figure-002.png")).unwrap(),
            original
        );
        project::open(staged.path()).unwrap();
        let export = source::Staging::new(&std::env::temp_dir()).unwrap();
        let archive = export.path().join("source.zip");
        project::export_project_zip(staged.path(), &archive).unwrap();
        let mut zip = zip::ZipArchive::new(fs::File::open(archive).unwrap()).unwrap();
        let names = zip
            .file_names()
            .map(|name| name.unwrap().into_owned())
            .collect::<Vec<_>>();
        for suffix in ["figures/figure-001.png", "figures/figure-002.png"] {
            let name = names.iter().find(|name| name.ends_with(suffix)).unwrap();
            let mut exported = Vec::new();
            zip.by_name(name)
                .unwrap()
                .read_to_end(&mut exported)
                .unwrap();
            assert_eq!(exported, original);
        }
        assert!(restore_material(staged.path()).unwrap().is_empty());
    }

    #[test]
    fn a_partial_or_edited_conflict_copy_survives_recovery() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        // The account and project folders can put the final path past MAX_PATH.
        let root = &staged.path().join("a".repeat(130)).join("b".repeat(130));
        let data = input();
        write_material(root, &data, &[]).unwrap();
        let source = root.join("source-material.md");
        let changed = b"A collaborator's edit";
        let occupied = root.join(format!(
            "reconstruction-conflict-{}-source-material.md",
            &digest(changed)[..16]
        ));
        fs::write(&occupied, &changed[..4]).unwrap();
        fs::write(&source, changed).unwrap();
        let first = restore_material(root).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(fs::read(&occupied).unwrap(), &changed[..4]);
        assert_eq!(fs::read(root.join(&first[0])).unwrap(), changed);
        assert_eq!(fs::read_to_string(&source).unwrap(), data.markdown);

        fs::write(&source, changed).unwrap();
        assert_eq!(restore_material(root).unwrap(), first);
        fs::write(root.join(&first[0]), "Reviewed separately").unwrap();
        fs::write(&source, changed).unwrap();
        let next = restore_material(root).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(fs::read(&occupied).unwrap(), &changed[..4]);
        assert_eq!(
            fs::read(root.join(&first[0])).unwrap(),
            b"Reviewed separately"
        );
        assert_eq!(fs::read(root.join(&next[0])).unwrap(), changed);
        assert_eq!(fs::read_to_string(&source).unwrap(), data.markdown);
        assert!(restore_material(root).unwrap().is_empty());
    }

    #[test]
    fn a_new_copy_never_overwrites_a_file_that_appeared_during_recovery() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let private = staged.path().join(".research");
        files::private_dir(&private).unwrap();
        let taken = staged.path().join("another-edit.md");
        fs::write(&taken, "keep this edit").unwrap();
        assert!(preserve_copy(&private, &taken, b"earlier edit").is_err());
        assert_eq!(fs::read(&taken).unwrap(), b"keep this edit");
    }

    #[test]
    fn damaged_private_figure_evidence_does_not_replace_current_source() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let figures = save_figures(
            staged.path(),
            &[figure(
                "one",
                Some("https://arxiv.org/html/2312.00752v2/first.png"),
            )],
            |_| Ok(b"\x89PNG\r\n\x1a\noriginal figure".to_vec()),
        )
        .unwrap();
        write_material(staged.path(), &input(), &figures).unwrap();
        fs::write(
            staged
                .path()
                .join(".research/papertok-reconstruction/figures/figure-001.png"),
            "damaged evidence",
        )
        .unwrap();
        fs::write(
            staged.path().join("figures/figure-001.png"),
            "keep remote edit",
        )
        .unwrap();
        assert!(restore_material(staged.path())
            .unwrap_err()
            .contains("saved hash"));
        assert_eq!(
            fs::read_to_string(staged.path().join("figures/figure-001.png")).unwrap(),
            "keep remote edit"
        );
    }

    #[test]
    fn legacy_figures_are_adopted_only_when_their_manifest_hash_matches() {
        let staged = source::Staging::new(&std::env::temp_dir()).unwrap();
        let original = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
        let figures = save_figures(
            staged.path(),
            &[figure(
                "one",
                Some("https://arxiv.org/html/2312.00752v2/first.svg"),
            )],
            |_| Ok(original.to_vec()),
        )
        .unwrap();
        write_material(staged.path(), &input(), &figures).unwrap();
        let evidence = staged
            .path()
            .join(".research/papertok-reconstruction/figures");
        fs::remove_dir_all(&evidence).unwrap();
        assert!(restore_material(staged.path()).unwrap().is_empty());
        fs::remove_dir_all(staged.path().join("figures")).unwrap();
        assert_eq!(
            restore_material(staged.path()).unwrap(),
            ["figures/figure-001.svg"]
        );
        assert_eq!(
            fs::read(staged.path().join("figures/figure-001.svg")).unwrap(),
            original
        );
        fs::remove_dir_all(evidence).unwrap();
        fs::write(
            staged.path().join("figures/figure-001.svg"),
            "keep remote edit",
        )
        .unwrap();
        assert!(restore_material(staged.path())
            .unwrap_err()
            .contains("saved hash"));
        assert_eq!(
            fs::read_to_string(staged.path().join("figures/figure-001.svg")).unwrap(),
            "keep remote edit"
        );
    }
    #[test]
    fn title_escaping_does_not_insert_tex_commands() {
        assert_eq!(
            tex_title("a \\input{secret} 50% & x_y\n"),
            "a \\textbackslash{}input\\{secret\\} 50\\% \\& x\\_y "
        );
    }

    fn test_page_png(width: u32, height: u32, fill: [u8; 3]) -> String {
        let mut pixels = Vec::with_capacity((width * height * 3) as usize);
        for _ in 0..(width * height) {
            pixels.extend_from_slice(&fill);
        }
        let img = pdf_raster::RgbImage {
            width,
            height,
            pixels,
        };
        STANDARD.encode(pdf_raster::encode_png(&img).unwrap())
    }

    #[test]
    fn pdf_reconstruction_prepares_reads_crops_and_protects_provenance() {
        let _accounts = session_tests::ACCOUNTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let account_dir = source::Staging::new(&std::env::temp_dir()).unwrap();
        let uid = "pdf-recon-test-user";
        set_account(Some(uid.into())).unwrap();
        let lease = session(uid).unwrap();
        let paper_key = "pdf-paper-1";
        let project_root = account_dir.path().join(digest(paper_key.as_bytes()));

        let prep = begin_pdf_at(
            account_dir.path(),
            &project_root,
            paper_key,
            PdfBeginInput {
                title: "Quantum PDF Paper".into(),
                total_pages: 5,
                page_start: 2,
                page_end: 3,
                source_url: Some("https://publisher.example.org/papers/quantum.pdf".into()),
                license: Some("CC-BY-4.0".into()),
                pdf_sha256: "a".repeat(64),
            },
            &lease,
        )
        .unwrap();

        let page2_png = test_page_png(400, 300, [240, 240, 240]);
        let page3_png = test_page_png(400, 300, [30, 120, 210]);
        add_pdf_page_at(
            account_dir.path(),
            paper_key,
            &prep.session_id,
            PdfPageInput {
                page_number: 2,
                text: "Section 2 describes the experimental apparatus and calibration constants 0.043 and 2026 in detail with sufficient words to avoid scanned classification.".into(),
                png_base64: page2_png,
                width: Some(400),
                height: Some(300),
            },
            &lease,
        )
        .unwrap();
        // Finishing before page 3 arrives is refused.
        assert!(finish_pdf_at(
            account_dir.path(),
            &project_root,
            paper_key,
            &prep.session_id,
            &lease
        )
        .is_err());

        add_pdf_page_at(
            account_dir.path(),
            paper_key,
            &prep.session_id,
            PdfPageInput {
                page_number: 3,
                text: "Section 3 shows Figure 1 with measured throughput 1024 and temperature 298.15 across every trial in the benchmark suite.".into(),
                png_base64: page3_png,
                width: Some(400),
                height: Some(300),
            },
            &lease,
        )
        .unwrap();

        let prepared = finish_pdf_at(
            account_dir.path(),
            &project_root,
            paper_key,
            &prep.session_id,
            &lease,
        )
        .unwrap();
        assert_eq!(prepared.project.source, "reconstruction");
        assert_eq!(prepared.project.reconstruction_kind.as_deref(), Some("pdf"));
        let summary = prepared.pdf.expect("pdf summary");
        assert_eq!(summary.total_pages, 5);
        assert_eq!((summary.page_start, summary.page_end), (2, 3));
        assert!(!summary.scanned_likely);

        assert!(is_pdf_reconstruction(&project_root));
        // source-material.md carries a compact page index rather than duplicating every page's body.
        let source_material = fs::read_to_string(project_root.join("source-material.md")).unwrap();
        assert!(source_material.contains("## Page index"));
        assert!(!source_material.contains("## Extracted page text"));
        // Page rasters stay inside private .research/ and never appear in the project file list.
        assert!(!prepared
            .project
            .files
            .iter()
            .any(|f| f.path.contains("page-0002")));

        // Reading page 3 with and without grid succeeds; out-of-range page 1 fails.
        assert!(read_pdf_page(&project_root, 1, true).is_err());
        let read_grid = read_pdf_page(&project_root, 3, true).unwrap();
        let read_plain = read_pdf_page(&project_root, 3, false).unwrap();
        assert_eq!(read_grid.page, 3);
        assert!(read_grid.text.contains("1024"));
        assert_ne!(read_grid.preview_png_base64, read_plain.preview_png_base64);

        // Cropping page 3 returns valid PNG pixels from the master raster.
        let (crop_bytes, cw, ch) =
            crop_pdf_figure_bytes(&project_root, 3, 100, 100, 600, 500).unwrap();
        assert_eq!((cw, ch), (200, 120));
        let decoded_crop = pdf_raster::decode_png(&crop_bytes).unwrap();
        assert_eq!(&decoded_crop.pixels[0..3], &[30, 120, 210]);

        // Writing a cropped figure into the project tree still passes restore_material cleanly.
        fs::write(project_root.join("figures/fig-1.png"), &crop_bytes).unwrap();
        assert!(restore_material(&project_root).unwrap().is_empty());

        // Corrupting pdf-pages.json is detected by restore_material.
        let pages_manifest = project_root.join(".research/papertok-reconstruction/pdf-pages.json");
        fs::write(&pages_manifest, b"{}").unwrap();
        assert!(restore_material(&project_root)
            .unwrap_err()
            .contains("saved hash"));

        set_account(None).unwrap();
    }

    #[test]
    fn pdf_reconstruction_cancel_removes_temp_session_and_detects_scanned_pages() {
        let _accounts = session_tests::ACCOUNTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let account_dir = source::Staging::new(&std::env::temp_dir()).unwrap();
        let uid = "pdf-recon-cancel-user";
        set_account(Some(uid.into())).unwrap();
        let lease = session(uid).unwrap();

        let cancel_root = account_dir.path().join(digest(b"paper-cancel"));
        let cancelled = begin_pdf_at(
            account_dir.path(),
            &cancel_root,
            "paper-cancel",
            PdfBeginInput {
                title: "Cancelled Paper".into(),
                total_pages: 1,
                page_start: 1,
                page_end: 1,
                source_url: None,
                license: None,
                pdf_sha256: "b".repeat(64),
            },
            &lease,
        )
        .unwrap();
        cancel_pdf_at(account_dir.path(), &cancelled.session_id, &lease).unwrap();
        assert!(finish_pdf_at(
            account_dir.path(),
            &cancel_root,
            "paper-cancel",
            &cancelled.session_id,
            &lease
        )
        .is_err());

        // Scanned page (near-empty text) marks scanned_likely = true and load_pdf_page_texts stays empty.
        let scanned_root = account_dir.path().join(digest(b"paper-scanned"));
        let scanned = begin_pdf_at(
            account_dir.path(),
            &scanned_root,
            "paper-scanned",
            PdfBeginInput {
                title: "Scanned Classic".into(),
                total_pages: 1,
                page_start: 1,
                page_end: 1,
                source_url: None,
                license: None,
                pdf_sha256: "c".repeat(64),
            },
            &lease,
        )
        .unwrap();
        add_pdf_page_at(
            account_dir.path(),
            "paper-scanned",
            &scanned.session_id,
            PdfPageInput {
                page_number: 1,
                text: "   ".into(),
                png_base64: test_page_png(120, 120, [255, 255, 255]),
                width: None,
                height: None,
            },
            &lease,
        )
        .unwrap();
        let prepared = finish_pdf_at(
            account_dir.path(),
            &scanned_root,
            "paper-scanned",
            &scanned.session_id,
            &lease,
        )
        .unwrap();
        assert!(prepared.pdf.unwrap().scanned_likely);
        assert!(load_pdf_page_texts(&scanned_root).unwrap().is_empty());
        set_account(None).unwrap();
    }
}
