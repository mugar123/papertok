use super::*;
use std::io::{Read, Write};

const PDF_LIMIT: u64 = 64 * 1024 * 1024;
const NATIVE_LIMIT: u64 = 32 * 1024 * 1024;
const PREVIEW: &str = "compiled.json";
pub(crate) const READER_NATIVE_ROOT: &str = "papertok-reader-text";
const BUILD_MISSING: &str =
    "This compiled PDF is no longer saved. Build the source again or open its latest PDF.";

/// Original remembers which copy an accepted offer would replace, including no copy yet.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NativeBase {
    Original(Option<String>),
    Saved(String),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderBuild {
    pub build_id: String,
    pub built_at: String,
    pub source_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotations_revision: Option<String>,
    pub current_source_revision: String,
    pub stale: bool,
    pub root_file: String,
    pub source: String,
    pub text_available: bool,
    /// Whether this build has a compiled PDF file saved alongside its Reader text.
    pub has_pdf: bool,
    /// The build's template could not convert: it has a valid PDF and a recorded conversion error
    /// that was the template's refusal, and is shown as a PDF only. A build whose text is missing
    /// for any other reason, or an old record without that cause, is not one.
    pub pdf_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publication: Option<reader_change::Publication>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderPdf {
    #[serde(flatten)]
    metadata: ReaderBuild,
    pdf_base64: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReaderDocument {
    #[serde(flatten)]
    metadata: ReaderBuild,
    #[serde(flatten)]
    text: ReaderText,
}
/// A build's Reader text: its own conversion, or the published paper's document with the
/// agent's accepted changes, which the frontend replays.
#[derive(Serialize)]
#[serde(untagged)]
enum ReaderText {
    #[serde(rename_all = "camelCase")]
    Structured {
        full_text: serde_json::Value,
        /// Where the page loads the figures from. Empty until `ReaderDocument::serve`.
        asset_base: String,
        #[serde(skip)]
        assets: Vec<reader_document::StructuredAsset>,
        /// The build's own figure files.
        #[serde(skip)]
        folder: PathBuf,
    },
    Legacy(reader_document::LegacyDocument),
    Passages {
        passages: reader_passages::Passages,
    },
    Native {
        native: serde_json::Value,
    },
}
impl ReaderDocument {
    /// The document as the page receives it, with its figures where the page can load them.
    pub(super) fn serve(mut self, data_dir: &Path) -> Result<Self> {
        if let ReaderText::Structured {
            asset_base,
            assets,
            folder,
            ..
        } = &mut self.text
        {
            *asset_base = reader_assets::serve(data_dir, &self.metadata.build_id, assets, folder)?;
        }
        Ok(self)
    }
}
/// The Reader text a new build is saved with.
pub(super) enum Text {
    Converted(
        std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>,
    ),
    Passages(reader_passages::Passages),
    Version(reader_conversions::Conversion, PathBuf),
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredBuild {
    build_id: String,
    built_at: String,
    source_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    annotations_revision: Option<String>,
    root_file: String,
    source: String,
    #[serde(default)]
    pdf_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    document_sha256: Option<String>,
    /// The hash of `<buildId>.passages.json`, for a build whose text is a passages record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passages_sha256: Option<String>,
    /// The hash of `<buildId>.native.json`, for a Reader-native build stored over structured FullText.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    native_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reader_error: Option<String>,
    /// `reader_error` is the template's refusal to convert, not a missing tool, a limit, a
    /// cancel or text that could not be saved. Absent from records written before it existed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reader_error_template: bool,
}
impl StoredBuild {
    /// Whether the build has Reader text that does not need its PDF, so it can be saved without
    /// one and receive it later. Passages and a build shown as a PDF only always have theirs.
    fn stands_without_pdf(&self) -> bool {
        self.native_sha256.is_some() || self.document_sha256.is_some()
    }
    fn awaits_pdf(&self) -> bool {
        self.stands_without_pdf() && self.pdf_sha256.is_empty()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SavedSelection {
    latest: Option<StoredBuild>,
    selected: Option<StoredBuild>,
}
impl SavedSelection {
    pub(super) fn attach_pdf(&mut self, id: &str, revision: &str, pdf_hash: &str) -> Result<bool> {
        let mut changed = false;
        for stored in [&mut self.latest, &mut self.selected].into_iter().flatten() {
            if stored.build_id == id {
                if !stored.stands_without_pdf() || stored.source_revision != revision {
                    return Err("The saved Reader build records disagree.".into());
                }
                if stored.pdf_sha256.is_empty() {
                    stored.pdf_sha256 = pdf_hash.into();
                    changed = true;
                }
            }
        }
        Ok(changed)
    }
    pub(super) fn selected_build_id(&self) -> Option<String> {
        self.selected.as_ref().map(|record| record.build_id.clone())
    }
    pub(super) fn latest_build_id(&self) -> Option<&str> {
        self.latest.as_ref().map(|record| record.build_id.as_str())
    }
    /// TeX runs outside the operations lock. A new edit or Undo supersedes its preview.
    pub(super) fn check_build_target(&self, root: &Path) -> Result<()> {
        let latest = record(root, "latest.json")?;
        if self.latest_build_id() != latest.as_ref().map(|build| build.build_id.as_str()) {
            return Err("My version changed during compilation. Build the source again.".into());
        }
        Ok(())
    }
    pub(super) fn selected_build_id_ref(&self) -> Option<&str> {
        self.selected
            .as_ref()
            .map(|record| record.build_id.as_str())
    }
    pub(super) fn matches_build_ids(&self, other: &Self) -> bool {
        self.latest_build_id() == other.latest_build_id()
            && self.selected_build_id_ref() == other.selected_build_id_ref()
    }
    /// Whether the version a new one was made from is still the one it would replace.
    pub(super) fn matches_base(&self, expected: &NativeBase) -> bool {
        match expected {
            NativeBase::Original(latest) => self.latest_build_id() == latest.as_deref(),
            // The user can switch to Original before accepting the offer.
            NativeBase::Saved(id) => self
                .selected
                .as_ref()
                .or(self.latest.as_ref())
                .is_some_and(|record| &record.build_id == id),
        }
    }
    pub(super) fn build_ids(&self) -> Vec<String> {
        [&self.latest, &self.selected]
            .into_iter()
            .flatten()
            .map(|record| record.build_id.clone())
            .collect()
    }
}
pub(super) fn saved_selection(root: &Path) -> Result<SavedSelection> {
    Ok(SavedSelection {
        latest: record(root, "latest.json")?,
        selected: record(root, "selected.json")?,
    })
}
pub(super) fn current_source_id(root: &Path) -> Result<Option<String>> {
    let saved = saved_selection(root)?;
    Ok(saved
        .selected
        .filter(|build| build.source == "reader")
        .or_else(|| saved.latest.filter(|build| build.source == "reader"))
        .map(|build| build.build_id))
}
pub(super) fn restore_selection(root: &Path, saved: &SavedSelection) -> Result<()> {
    remove_record(root, PREVIEW)?;
    for (name, stored) in [
        ("latest.json", &saved.latest),
        ("selected.json", &saved.selected),
    ] {
        if let Some(stored) = stored {
            if !valid_id(&stored.build_id) {
                return Err("The previous Reader version is damaged.".into());
            }
            if name == "selected.json" {
                selectable(root, stored)?;
            } else {
                stored_native(root, stored)?;
                if stored.awaits_pdf() {
                    reader_text(root, stored)?;
                } else {
                    pdf_bytes(root, stored)?;
                }
            }
            publish(root, name, stored)?;
        } else {
            remove_record(root, name)?;
        }
    }
    prune(root)
}
pub(super) fn selected(root: &Path) -> Result<Option<ReaderBuild>> {
    record(root, "selected.json")?
        .map(|stored| describe(root, stored))
        .transpose()
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredDocument {
    build_id: String,
    source_revision: String,
    document: reader_document::Document,
}
/// A build's accepted changes, naming the base they apply to by its hash. Builds that share
/// a base share its `<sha256>.base.json`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredPassages {
    build_id: String,
    source_revision: String,
    base_sha256: String,
    changes: Vec<reader_passages::Change>,
}
/// A Reader-native build's complete structured FullText document.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredNative {
    build_id: String,
    source_revision: String,
    document: serde_json::Value,
}
pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub(super) fn source_revision(root: &Path, document: &str) -> Result<String> {
    Ok(source_digest(document, source_hashes(root)?))
}

pub(super) fn source_hashes(root: &Path) -> Result<Vec<(String, [u8; 32])>> {
    files::validate_tree(root)?;
    let mut sources = Vec::new();
    let mut total = 0u64;
    for entry in walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
        })
    {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_file() {
            continue;
        }
        let name = platform::slashed(entry.path().strip_prefix(root).map_err(|e| e.to_string())?)
            .ok_or("A source filename is not valid UTF-8.")?;
        let mut contents = Sha256::new();
        let mut file = fs::File::open(files::safe_file(root, &name)?).map_err(|e| e.to_string())?;
        let mut buffer = [0; 32 * 1024];
        loop {
            let count = file.read(&mut buffer).map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > PROJECT_LIMIT {
                return Err("The source project exceeds 128 MB.".into());
            }
            contents.update(&buffer[..count]);
        }
        sources.push((name.into_owned(), contents.finalize().into()));
    }
    Ok(sources)
}

pub(super) fn source_digest(document: &str, mut sources: Vec<(String, [u8; 32])>) -> String {
    // Existing builds used a depth-first walk sorted by filename in each directory.
    // Compare components so that figures/plot precedes its sibling figures.tex.
    sources.sort_unstable_by(|a, b| Path::new(&a.0).cmp(Path::new(&b.0)));
    let mut hash = Sha256::new();
    hash.update((document.len() as u64).to_le_bytes());
    hash.update(document.as_bytes());
    for (name, contents) in sources {
        if name.split('/').any(|part| part.starts_with('.')) {
            continue;
        }
        hash.update((name.len() as u64).to_le_bytes());
        hash.update(name.as_bytes());
        hash.update(contents);
    }
    format!("{:x}", hash.finalize())
}
pub(super) fn directory(root: &Path) -> PathBuf {
    root.join(".research/papertok-reader")
}
/// The figure files of the build `id`, beside its document.
fn assets_folder(root: &Path, id: &str) -> PathBuf {
    directory(root).join(format!("{id}.assets"))
}
fn record(root: &Path, name: &str) -> Result<Option<StoredBuild>> {
    let path = directory(root).join(name);
    if !path.exists() {
        return Ok(None);
    }
    let stored: StoredBuild = serde_json::from_slice(&files::read_bytes(&path, 16 * 1024)?)
        .map_err(|_| "The saved PDF record is damaged. Build the source again.")?;
    validated_record(stored).map(Some)
}
fn validate_native_document(document: &serde_json::Value) -> Result<()> {
    let Some(object) = document.as_object() else {
        return Err("The Reader-native document must be a JSON object.".into());
    };
    let Some(body) = object.get("body").and_then(serde_json::Value::as_array) else {
        return Err("The Reader-native document must include body blocks.".into());
    };
    if body.is_empty() {
        return Err("The Reader-native document has no body blocks.".into());
    }
    fn block_has_pdf_only(block: &serde_json::Value) -> bool {
        if block.get("t").and_then(serde_json::Value::as_str) == Some("pdf-only") {
            return true;
        }
        if let Some(groups) = block
            .get("itemBlocks")
            .and_then(serde_json::Value::as_array)
        {
            for group in groups {
                if let Some(children) = group.as_array() {
                    if children.iter().any(block_has_pdf_only) {
                        return true;
                    }
                }
            }
        }
        false
    }
    let has_pdf_only = |blocks: &[serde_json::Value]| blocks.iter().any(block_has_pdf_only);
    if has_pdf_only(body) {
        return Err("A Reader-native version cannot contain pdf-only placeholder blocks.".into());
    }
    if let Some(abstract_blocks) = object.get("abstract") {
        let Some(items) = abstract_blocks.as_array() else {
            return Err("The Reader-native document abstract must be an array.".into());
        };
        if has_pdf_only(items) {
            return Err(
                "A Reader-native version cannot contain pdf-only placeholder blocks.".into(),
            );
        }
    }
    Ok(())
}
fn validated_record(stored: StoredBuild) -> Result<StoredBuild> {
    let kinds = usize::from(stored.document_sha256.is_some())
        + usize::from(stored.passages_sha256.is_some())
        + usize::from(stored.native_sha256.is_some());
    let pdf_ok = stored.awaits_pdf() || valid_id(&stored.pdf_sha256);
    if !valid_id(&stored.build_id)
        || !valid_id(&stored.source_revision)
        || !pdf_ok
        || stored
            .document_sha256
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        || stored
            .passages_sha256
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        || stored
            .native_sha256
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        || kinds > 1
        || stored
            .reader_error
            .as_ref()
            .is_some_and(|error| error.len() > 4096)
    {
        return Err("The saved PDF record is invalid. Build the source again.".into());
    }
    Ok(stored)
}
fn current_record(root: &Path, id: &str) -> Result<Option<StoredBuild>> {
    for name in ["latest.json", "selected.json", PREVIEW] {
        if let Some(stored) = record(root, name)? {
            if stored.build_id == id {
                return Ok(Some(stored));
            }
        }
    }
    Ok(None)
}
fn load(root: &Path, requested: Option<&str>) -> Result<StoredBuild> {
    files::validate_tree(root)?;
    if let Some(id) = requested {
        return current_record(root, id)?.ok_or_else(|| BUILD_MISSING.into());
    }
    record(root, "latest.json")?
        .ok_or_else(|| "Build this source successfully before opening it in the reader.".into())
}
pub(super) fn require_current_build(
    root: &Path,
    requested: Option<&str>,
    expected: &str,
) -> Result<()> {
    let id = requested.ok_or("Choose the compiled version to update the Reader.")?;
    let stored = load(root, Some(id))?;
    if stored.source_revision != expected
        || !source_state(root)?.is_some_and(|current| {
            current.root_file == stored.root_file && current.revision == expected
        })
    {
        return Err("The source changed. Update the Reader again.".into());
    }
    Ok(())
}
fn pdf_bytes(root: &Path, stored: &StoredBuild) -> Result<Vec<u8>> {
    let bytes = files::read_bytes(
        &directory(root).join(format!("{}.pdf", stored.build_id)),
        PDF_LIMIT,
    )?;
    if !bytes.starts_with(b"%PDF-") || digest(&bytes) != stored.pdf_sha256 {
        return Err("The saved PDF is incomplete or changed. Build the source again.".into());
    }
    Ok(bytes)
}
fn describe(root: &Path, stored: StoredBuild) -> Result<ReaderBuild> {
    let unreadable = stored_passages(root, &stored).err();
    described(root, stored, unreadable)
}
/// `unreadable` is why a composed build's record cannot be read: the build is then described
/// as a PDF-only one.
fn described(root: &Path, stored: StoredBuild, unreadable: Option<String>) -> Result<ReaderBuild> {
    if stored.native_sha256.is_some() {
        let current_source_revision = stored.source_revision.clone();
        let publication =
            reader_change::publication(root, &stored.build_id, &current_source_revision)?;
        let has_pdf = !stored.pdf_sha256.is_empty();
        return Ok(ReaderBuild {
            build_id: stored.build_id,
            built_at: stored.built_at,
            stale: false,
            source_revision: stored.source_revision,
            annotations_revision: stored.annotations_revision,
            current_source_revision,
            root_file: stored.root_file,
            source: stored.source,
            text_available: true,
            has_pdf,
            pdf_only: false,
            reader_error: None,
            publication,
        });
    }
    let current_source_revision = if stored.source == "reader" {
        source_revision(
            &reader_source::path(root, &stored.build_id),
            &stored.root_file,
        )?
    } else {
        source_revision(root, &stored.root_file)?
    };
    let publication = reader_change::publication(root, &stored.build_id, &current_source_revision)?;
    let pdf_only = pdf_only(&stored) || unreadable.is_some();
    let has_pdf = !stored.pdf_sha256.is_empty();
    Ok(ReaderBuild {
        build_id: stored.build_id,
        built_at: stored.built_at,
        stale: current_source_revision != stored.source_revision,
        source_revision: stored.source_revision,
        annotations_revision: stored.annotations_revision,
        current_source_revision,
        root_file: stored.root_file,
        source: stored.source,
        text_available: unreadable.is_none()
            && (stored.document_sha256.is_some() || stored.passages_sha256.is_some()),
        has_pdf,
        pdf_only,
        reader_error: unreadable.or(stored.reader_error).or_else(|| {
            (stored.document_sha256.is_none() && stored.passages_sha256.is_none())
                .then(|| "Rebuild this source to create native reader text.".into())
        }),
        publication,
    })
}
/// A build whose template refused conversion still has a valid PDF to show.
fn pdf_only(stored: &StoredBuild) -> bool {
    stored.document_sha256.is_none()
        && stored.passages_sha256.is_none()
        && stored.native_sha256.is_none()
        && stored.reader_error.is_some()
        && stored.reader_error_template
}
/// The Reader can show a build when its Reader text is intact, with or without a compiled PDF,
/// or when its PDF is intact and its template refused conversion.
fn selectable(root: &Path, stored: &StoredBuild) -> Result<()> {
    if !stored.awaits_pdf() {
        pdf_bytes(root, stored)?;
    }
    reader_text(root, stored)?;
    Ok(())
}
/// None for a PDF-only build, including a composed build whose record cannot be read. Converted
/// or Reader-native text that is missing or damaged is an error, never a PDF only.
fn reader_text(root: &Path, stored: &StoredBuild) -> Result<Option<ReaderText>> {
    if let Some(native) = stored_native(root, stored)? {
        return Ok(Some(ReaderText::Native { native }));
    }
    match stored_passages(root, stored) {
        Ok(Some(passages)) => return Ok(Some(ReaderText::Passages { passages })),
        Err(_) => return Ok(None),
        Ok(None) => (),
    }
    if pdf_only(stored) {
        return Ok(None);
    }
    Ok(Some(match stored_document(root, stored)? {
        reader_document::Document::Structured(document) => ReaderText::Structured {
            full_text: document.full_text,
            asset_base: String::new(),
            assets: document.assets,
            folder: assets_folder(root, &stored.build_id),
        },
        reader_document::Document::Legacy(document) => ReaderText::Legacy(document),
    }))
}
fn stored_native(root: &Path, stored: &StoredBuild) -> Result<Option<serde_json::Value>> {
    let Some(expected) = stored.native_sha256.as_deref() else {
        return Ok(None);
    };
    let bytes = files::read_bytes(
        &directory(root).join(format!("{}.native.json", stored.build_id)),
        NATIVE_LIMIT,
    )?;
    if digest(&bytes) != expected {
        return Err("The saved Reader-native document is incomplete or changed.".into());
    }
    let saved: StoredNative = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved Reader-native document is damaged.")?;
    if saved.build_id != stored.build_id || saved.source_revision != stored.source_revision {
        return Err("The saved Reader-native document belongs to another build.".into());
    }
    validate_native_document(&saved.document)?;
    Ok(Some(saved.document))
}
fn stored_passages(root: &Path, stored: &StoredBuild) -> Result<Option<reader_passages::Passages>> {
    let Some(expected) = stored.passages_sha256.as_deref() else {
        return Ok(None);
    };
    let changed = "The saved Reader passages are incomplete or changed. Build the source again.";
    let bytes = files::read_bytes(
        &directory(root).join(format!("{}.passages.json", stored.build_id)),
        reader_passages::FILE_LIMIT,
    )?;
    if digest(&bytes) != expected {
        return Err(changed.into());
    }
    let saved: StoredPassages = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved Reader passages are damaged. Build the source again.")?;
    if saved.build_id != stored.build_id || saved.source_revision != stored.source_revision {
        return Err(
            "The saved Reader passages belong to another build. Build the source again.".into(),
        );
    }
    if !valid_id(&saved.base_sha256) {
        return Err(changed.into());
    }
    let bytes = files::read_bytes(
        &directory(root).join(format!("{}.base.json", saved.base_sha256)),
        reader_passages::FILE_LIMIT,
    )?;
    if digest(&bytes) != saved.base_sha256 {
        return Err(changed.into());
    }
    let passages = reader_passages::Passages {
        base: serde_json::from_slice(&bytes)
            .map_err(|_| "The saved Reader passages are damaged. Build the source again.")?,
        changes: saved.changes,
    };
    reader_passages::validate(&passages)?;
    Ok(Some(passages))
}
/// The accepted passages of a build the Reader keeps, or None when its text is not a record.
/// The inner error is a record or base that cannot be read or does not validate; the outer
/// one, a build that cannot be looked up.
pub(super) fn passages(
    root: &Path,
    build_id: &str,
) -> Result<Result<Option<reader_passages::Passages>>> {
    files::validate_tree(root)?;
    let stored = current_record(root, build_id)?.ok_or(BUILD_MISSING)?;
    Ok(stored_passages(root, &stored))
}
fn stored_document(root: &Path, stored: &StoredBuild) -> Result<reader_document::Document> {
    let expected = stored.document_sha256.as_deref().ok_or_else(|| {
        stored
            .reader_error
            .clone()
            .unwrap_or_else(|| "Rebuild this source to create native reader text.".into())
    })?;
    let bytes = files::read_bytes(
        &directory(root).join(format!("{}.document.json", stored.build_id)),
        reader_document::DOCUMENT_LIMIT,
    )?;
    if digest(&bytes) != expected {
        return Err(
            "The saved reader document is incomplete or changed. Build the source again.".into(),
        );
    }
    let saved: StoredDocument = serde_json::from_slice(&bytes)
        .map_err(|_| "The saved reader document is damaged. Build the source again.")?;
    if saved.build_id != stored.build_id || saved.source_revision != stored.source_revision {
        return Err(
            "The saved reader document belongs to another build. Build the source again.".into(),
        );
    }
    match &saved.document {
        reader_document::Document::Structured(document) => {
            document.validate()?;
            document.check_files(&assets_folder(root, &stored.build_id))?;
        }
        reader_document::Document::Legacy(document) => reader_document::validate_legacy(document)?,
    }
    Ok(saved.document)
}
pub(super) fn document(root: &Path, requested: Option<&str>) -> Result<Option<ReaderDocument>> {
    if !root.exists() && requested.is_none() {
        return Ok(None);
    }
    files::validate_tree(root)?;
    let stored = if let Some(id) = requested {
        if let Some(current) = current_record(root, id)? {
            current
        } else {
            // A replay can start from My version in Editor while Paper still shows Original.
            let before = reader_change::previous_selection(root)?
                .and_then(|saved| saved.selected.or(saved.latest))
                .filter(|stored| stored.build_id == id)
                .ok_or(BUILD_MISSING)?;
            validated_record(before)?
        }
    } else {
        let Some(stored) = record(root, "selected.json")? else {
            return Ok(None);
        };
        stored
    };
    let Some(text) = reader_text(root, &stored)? else {
        return Ok(None);
    };
    Ok(Some(ReaderDocument {
        // Text was read, so a record it has is readable.
        metadata: described(root, stored, None)?,
        text,
    }))
}
pub(super) fn pdf(root: &Path, requested: Option<&str>) -> Result<Option<ReaderPdf>> {
    if !root.exists() && requested.is_none() {
        return Ok(None);
    }
    files::validate_tree(root)?;
    let stored = if requested.is_some() {
        load(root, requested)?
    } else {
        let Some(stored) = record(root, "selected.json")? else {
            return Ok(None);
        };
        stored
    };
    if stored.awaits_pdf() {
        return Ok(None);
    }
    let bytes = pdf_bytes(root, &stored)?;
    Ok(Some(ReaderPdf {
        metadata: describe(root, stored)?,
        pdf_base64: STANDARD.encode(bytes),
    }))
}
/// The PDF the Reader shows of a paper's version, or the last one built of its source.
pub(super) fn shown_pdf(root: &Path) -> Result<Option<Vec<u8>>> {
    for name in ["selected.json", PREVIEW, "latest.json"] {
        if let Some(stored) = record(root, name)?.filter(|stored| !stored.pdf_sha256.is_empty()) {
            return pdf_bytes(root, &stored).map(Some);
        }
    }
    Ok(None)
}
/// An unchanged Reader project must show the exact PDF attached to its text.
/// The native print job may still be preparing a formula TeX cannot render.
pub(super) fn saved_source_build(root: &Path, id: &str) -> Result<Option<Build>> {
    let Some(pdf) = pdf(root, Some(id))? else {
        return Ok(None);
    };
    if pdf.metadata.build_id != id || pdf.metadata.stale || pdf.metadata.source != "reader" {
        return Err("My version changed. Reopen the paper to build the current source.".into());
    }
    let mut result = Build {
        success: true,
        engine: None,
        pdf_base64: Some(pdf.pdf_base64),
        log: String::new(),
        build_id: None,
        built_at: None,
        source_revision: None,
        reader_error: None,
    };
    record_saved_build(&mut result, pdf.metadata);
    Ok(Some(result))
}
pub(super) fn latest(root: &Path) -> Result<Option<ReaderBuild>> {
    if !root.exists() {
        return Ok(None);
    }
    files::validate_tree(root)?;
    record(root, "latest.json")?
        .map(|stored| describe(root, stored))
        .transpose()
}
pub(super) fn latest_compiled(root: &Path) -> Result<Option<ReaderBuild>> {
    if !directory(root).join(PREVIEW).exists() {
        return latest(root);
    }
    files::validate_tree(root)?;
    record(root, PREVIEW)?
        .map(|stored| describe(root, stored))
        .transpose()
}
/// A preview belongs to the project that compiled it. The original paper and the
/// editable Reader copy have different sources, even when they share a paper key.
pub(super) fn editor_preview(root: &Path, source_id: Option<&str>) -> Result<Option<ReaderBuild>> {
    let latest = latest_compiled(root)?;
    let Some(id) = source_id else {
        return Ok(latest.filter(|build| build.source != "reader"));
    };
    if current_source_id(root)?.as_deref() != Some(id) {
        return Ok(None);
    }
    let dir = reader_source::path(root, id);
    if let Some(mut preview) = latest.filter(|build| {
        build.source == "reader" && build.build_id != id && build.root_file == reader_source::MAIN
    }) {
        preview.current_source_revision = source_revision(&dir, reader_source::MAIN)?;
        preview.stale |= preview.current_source_revision != preview.source_revision;
        if !preview.stale || !reader_source::clean(&dir)? {
            return Ok(Some(preview));
        }
    }
    let Some(stored) = current_record(root, id)? else {
        return Ok(None);
    };
    let mut saved = describe(root, stored)?;
    // A native publication hashes its Reader text, not the generated LaTeX.
    if saved.root_file == READER_NATIVE_ROOT && dir.exists() {
        saved.stale = !reader_source::clean(&dir)?;
    }
    Ok(Some(saved))
}
pub(super) fn require_latest(root: &Path, requested: Option<&str>) -> Result<()> {
    let id = requested.ok_or("Choose a build before updating Reader.")?;
    if latest(root)?.is_none_or(|build| build.build_id != id || build.stale)
        || record(root, "selected.json")?
            .is_some_and(|selected| selected.native_sha256.is_some() && selected.build_id != id)
    {
        return Err("The paper changed while Reader was updating. Try again.".into());
    }
    Ok(())
}
fn remove_record(root: &Path, name: &str) -> Result<()> {
    match fs::remove_file(directory(root).join(name)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
fn publish(root: &Path, name: &str, stored: &StoredBuild) -> Result<()> {
    publish_bytes(
        root,
        name,
        &serde_json::to_vec(stored).map_err(|e| e.to_string())?,
    )
}
fn publish_bytes(root: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let temporary = directory(root).join(format!("{}.tmp", digest(&random)));
    let saved = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .and_then(|_| fs::rename(&temporary, directory(root).join(name)))
            .map_err(|e| e.to_string())
    })();
    if saved.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    saved
}
/// The base a kept build's passages record names, if it has one. An error when the record
/// exists but cannot be read, so its base cannot be known.
fn base_reference(root: &Path, id: &str) -> Result<Option<String>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reference {
        base_sha256: String,
    }
    let path = directory(root).join(format!("{id}.passages.json"));
    if !path.exists() {
        return Ok(None);
    }
    let reference: Reference =
        serde_json::from_slice(&files::read_bytes(&path, reader_passages::FILE_LIMIT)?)
            .map_err(|e| e.to_string())?;
    if !valid_id(&reference.base_sha256) {
        return Err("The saved Reader passages are damaged.".into());
    }
    Ok(Some(reference.base_sha256))
}
fn prune(root: &Path) -> Result<()> {
    let mut builds = [
        record(root, "latest.json")?,
        record(root, "selected.json")?,
        record(root, PREVIEW)?,
    ]
    .into_iter()
    .flatten()
    .map(|stored| stored.build_id)
    .collect::<Vec<_>>();
    for id in reader_change::retained_builds(root)? {
        if !valid_id(&id) {
            return Err("The retained Reader version is damaged.".into());
        }
        builds.push(id);
    }
    if !directory(root).exists() {
        return Ok(());
    }
    let mut keep = Vec::new();
    // A kept record whose base cannot be read keeps every base rather than lose its own.
    let mut keep_every_base = false;
    for id in builds {
        match base_reference(root, &id) {
            Ok(Some(base)) => keep.push(format!("{base}.base.json")),
            Ok(None) => (),
            Err(_) => keep_every_base = true,
        }
        keep.push(format!("{id}.pdf"));
        keep.push(format!("{id}.document.json"));
        keep.push(format!("{id}.assets"));
        keep.push(format!("{id}.passages.json"));
        keep.push(format!("{id}.native.json"));
        keep.push(format!("{id}.source"));
    }
    for entry in fs::read_dir(directory(root)).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !keep.contains(&name)
            && (name.strip_suffix(".source").is_some_and(valid_id)
                || name.strip_suffix(".assets").is_some_and(valid_id))
            && entry.file_type().map_err(|e| e.to_string())?.is_dir()
        {
            fs::remove_dir_all(entry.path()).map_err(|e| e.to_string())?;
        }
        if !keep.contains(&name)
            && (name.strip_suffix(".pdf").is_some_and(valid_id)
                || name.strip_suffix(".document.json").is_some_and(valid_id)
                || name.strip_suffix(".passages.json").is_some_and(valid_id)
                || name.strip_suffix(".native.json").is_some_and(valid_id)
                || (!keep_every_base && name.strip_suffix(".base.json").is_some_and(valid_id))
                || name.strip_suffix(".tmp").is_some_and(valid_id))
        {
            fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
pub(super) fn select(root: &Path, requested: Option<&str>) -> Result<ReaderBuild> {
    let stored = load(root, requested)?;
    selectable(root, &stored)?;
    let promote = stored.native_sha256.is_none()
        && record(root, PREVIEW)?.is_some_and(|preview| preview.build_id == stored.build_id);
    if promote {
        if stored.source == "reader" {
            let id = current_source_id(root)?.ok_or(BUILD_MISSING)?;
            let dir = reader_source::folder(root, &id)?;
            if source_revision(&dir, reader_source::MAIN)? != stored.source_revision
                || source_revision(
                    &reader_source::path(root, &stored.build_id),
                    reader_source::MAIN,
                )? != stored.source_revision
            {
                return Err(
                    "The source changed after this preview was built. Build it again.".into(),
                );
            }
            reader_source::retain(root, &stored.build_id, &dir, &stored.source_revision)?;
        } else {
            if source_revision(root, &stored.root_file)? != stored.source_revision {
                return Err(
                    "The source changed after this preview was built. Build it again.".into(),
                );
            }
            reader_source::ensure_clean(root)?;
        }
        reader_change::before_preview_selection(root)?;
    }
    publish(root, "selected.json", &stored)?;
    if promote {
        let folder = directory(root);
        fs::rename(folder.join(PREVIEW), folder.join("latest.json")).map_err(|e| e.to_string())?;
    }
    prune(root)?;
    describe(root, stored)
}
/// Older clients could save a new compilation while the editable text was still selected.
/// Preserve that text before Original clears the selection or another compilation replaces it.
fn keep_native_version(root: &Path) -> Result<bool> {
    let latest = record(root, "latest.json")?;
    if latest
        .as_ref()
        .is_some_and(|build| build.source == "reader")
    {
        return Ok(true);
    }
    let Some(native) = record(root, "selected.json")?.filter(|build| build.source == "reader")
    else {
        return Ok(false);
    };
    if let Some(compiled) = latest {
        publish(root, PREVIEW, &compiled)?;
    }
    publish(root, "latest.json", &native)?;
    Ok(true)
}
pub(super) fn original(root: &Path) -> Result<()> {
    if !root.exists() {
        return Ok(());
    }
    files::validate_tree(root)?;
    keep_native_version(root)?;
    remove_record(root, "selected.json")?;
    prune(root)
}
/// The PDF of a successful build.
pub(super) fn built_pdf(build: &Build) -> Result<Vec<u8>> {
    if !build.success {
        return Err("Only a successful compilation can replace the reader PDF.".into());
    }
    let encoded = build
        .pdf_base64
        .as_deref()
        .ok_or("The successful build has no PDF.")?;
    if encoded.len() as u64 > PDF_LIMIT.div_ceil(3) * 4 {
        return Err("The compiled PDF exceeds the 64 MB reader limit.".into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "The compiled PDF could not be decoded.")?;
    if bytes.len() as u64 > PDF_LIMIT || !bytes.starts_with(b"%PDF-") {
        return Err(
            "The compilation did not produce a valid PDF within the 64 MB reader limit.".into(),
        );
    }
    Ok(bytes)
}
fn new_build_id() -> Result<String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    Ok(digest(&random))
}
/// Writes the document of a new build and its figures. Returns the document's hash.
fn save_document(
    root: &Path,
    build_id: &str,
    revision: &str,
    conversion: reader_conversions::Conversion,
) -> Result<String> {
    conversion.document.validate()?;
    let unsaved = |error| format!("Reader text could not be saved. Rebuild the source: {error}");
    let saved = save_assets(root, build_id, &conversion)
        .map_err(unsaved)
        .and_then(|()| {
            let saved = StoredDocument {
                build_id: build_id.into(),
                source_revision: revision.into(),
                document: reader_document::Document::Structured(conversion.document),
            };
            let bytes = serde_json::to_vec(&saved).map_err(|e| e.to_string())?;
            if bytes.len() as u64 > reader_document::DOCUMENT_LIMIT {
                return Err("The reader document exceeds 64 MB.".into());
            }
            publish_bytes(root, &format!("{build_id}.document.json"), &bytes).map_err(unsaved)?;
            Ok(digest(&bytes))
        });
    if saved.is_err() {
        let _ = fs::remove_dir_all(assets_folder(root, build_id));
    }
    saved
}
/// Saves a build of the paper's source. `build` is `None` for one saved with its Reader text
/// alone, whose PDF `attach_pdf` adds later.
pub(super) fn persist<'a>(
    root: &Path,
    document: &str,
    revision: &str,
    source: &str,
    annotations_revision: Option<&str>,
    build: impl Into<Option<&'a Build>>,
    text: Text,
) -> Result<ReaderBuild> {
    if annotations_revision.is_some_and(|revision| !valid_id(revision)) {
        return Err("The saved annotations revision is invalid.".into());
    }
    if let Text::Passages(passages) = &text {
        reader_passages::validate(passages)?;
    }
    let pdf = build.into().map(built_pdf).transpose()?;
    let directory = directory(root);
    files::private_dir(&directory)?;
    let build_id = new_build_id()?;
    let (document_sha256, passages_sha256, reader_error, reader_error_template) = match text {
        Text::Passages(passages) => {
            let hash = save_passages(root, &build_id, revision, passages)?;
            (None, Some(hash), None, false)
        }
        Text::Version(conversion, dir) => {
            let hash = save_document(root, &build_id, revision, conversion)?;
            reader_source::retain(root, &build_id, &dir, revision)?;
            (Some(hash), None, None, false)
        }
        Text::Converted(result) => {
            let (hash, error, template) = converted(root, &build_id, revision, result);
            (hash, None, error, template)
        }
    };
    if (source == "reader" || pdf.is_none()) && document_sha256.is_none() {
        return Err(
            reader_error.unwrap_or_else(|| "The new LaTeX could not be read as text.".into())
        );
    }
    let stored = StoredBuild {
        build_id,
        built_at: crate::agent::now_iso(),
        source_revision: revision.into(),
        annotations_revision: annotations_revision.map(str::to_string),
        root_file: document.into(),
        source: source.into(),
        pdf_sha256: pdf.as_deref().map(digest).unwrap_or_default(),
        document_sha256,
        passages_sha256,
        native_sha256: None,
        reader_error,
        reader_error_template,
    };
    if let Some(bytes) = &pdf {
        write_pdf(root, &stored.build_id, bytes)?;
    }
    let target = if keep_native_version(root)? {
        PREVIEW
    } else {
        "latest.json"
    };
    if let Err(error) = publish(root, target, &stored) {
        for name in ["pdf", "document.json", "passages.json"] {
            let _ = fs::remove_file(directory.join(format!("{}.{name}", stored.build_id)));
        }
        let _ = fs::remove_dir_all(assets_folder(root, &stored.build_id));
        return Err(error);
    }
    prune(root)?;
    describe(root, stored)
}
/// Saves what a conversion gave: the document's hash or, without one, the reason, and whether
/// that is the template's refusal. Only a failed conversion tells that it cannot supply text.
fn converted(
    root: &Path,
    build_id: &str,
    revision: &str,
    result: std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>,
) -> (Option<String>, Option<String>, bool) {
    let template = result.as_ref().is_err_and(|failure| failure.template);
    match result
        .map_err(|failure| failure.message)
        .and_then(|conversion| save_document(root, build_id, revision, conversion))
    {
        Ok(hash) => (Some(hash), None, false),
        Err(error) => (None, Some(error.chars().take(1000).collect()), template),
    }
}
fn write_pdf(root: &Path, build_id: &str, bytes: &[u8]) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(directory(root).join(format!("{build_id}.pdf")))
        .map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())
}
/// Saves a My version of its own LaTeX in place of the latest one: `tree`, whose revision is
/// `revision`, becomes its source project. `build` has the PDF of a version whose template
/// has no Reader text; one with text needs none. Call it on a private candidate: a failure
/// leaves the files it had written.
///
/// Pruning waits for `select`, after `reader_change::published_native` records the previous
/// version, so an unselected earlier build is never deleted before its Undo checkpoint exists.
pub(super) fn persist_version(
    root: &Path,
    revision: &str,
    tree: &Path,
    build: Option<&Build>,
    text: std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>,
) -> Result<ReaderBuild> {
    let pdf = build.map(built_pdf).transpose()?;
    files::private_dir(&directory(root))?;
    let build_id = new_build_id()?;
    let readable = text.is_ok();
    let (document_sha256, reader_error, reader_error_template) =
        converted(root, &build_id, revision, text);
    // Text that converted but could not be saved is a failure, not a PDF-only version.
    if document_sha256.is_none() && (readable || pdf.is_none()) {
        return Err(
            reader_error.unwrap_or_else(|| "The new LaTeX could not be read as text.".into())
        );
    }
    reader_source::adopt(root, &build_id, tree, revision)?;
    if let Some(bytes) = &pdf {
        write_pdf(root, &build_id, bytes)?;
    }
    let stored = StoredBuild {
        build_id,
        built_at: crate::agent::now_iso(),
        source_revision: revision.into(),
        annotations_revision: None,
        root_file: reader_source::MAIN.into(),
        source: "reader".into(),
        pdf_sha256: pdf.as_deref().map(digest).unwrap_or_default(),
        document_sha256,
        passages_sha256: None,
        native_sha256: None,
        reader_error,
        reader_error_template,
    };
    remove_record(root, PREVIEW)?;
    publish(root, "latest.json", &stored)?;
    describe(root, stored)
}
/// Whether `id` names a currently retained build with Reader text and no compiled PDF yet.
pub(super) fn awaiting_pdf(root: &Path, id: &str) -> Result<bool> {
    if !root.exists() {
        return Ok(false);
    }
    files::validate_tree(root)?;
    Ok(current_record(root, id)?.is_some_and(|stored| stored.awaits_pdf()))
}
/// The LaTeX a saved build was made from, to compile its PDF.
pub(super) struct BuildSource {
    pub has_pdf: bool,
    /// Its own project, `reader_source::path`; otherwise the paper's.
    pub version: bool,
    pub root_file: String,
    pub revision: String,
}
pub(super) fn build_source(root: &Path, id: &str) -> Result<BuildSource> {
    let stored = load(root, Some(id))?;
    let version = stored.source == "reader";
    Ok(BuildSource {
        has_pdf: !stored.awaits_pdf(),
        version,
        root_file: if version {
            reader_source::MAIN.into()
        } else {
            stored.root_file
        },
        revision: stored.source_revision,
    })
}
/// Attaches a PDF to a build saved with its Reader text alone, without altering that text.
pub(super) fn attach_pdf(root: &Path, id: &str, bytes: &[u8]) -> Result<Option<ReaderBuild>> {
    if bytes.len() as u64 > PDF_LIMIT || !bytes.starts_with(b"%PDF-") {
        return Err("The compiled PDF is not valid or exceeds 64 MB.".into());
    }
    if !root.exists() {
        return Ok(None);
    }
    files::validate_tree(root)?;
    let Some(stored) = current_record(root, id)? else {
        return Ok(None);
    };
    if !stored.awaits_pdf() {
        return Ok(None);
    }
    let pdf_hash = digest(bytes);
    publish_bytes(root, &format!("{id}.pdf"), bytes)?;
    for name in ["latest.json", "selected.json", PREVIEW] {
        if let Some(mut record) = record(root, name)?.filter(|record| record.build_id == id) {
            if record.source_revision != stored.source_revision {
                return Err("The saved Reader build records disagree.".into());
            }
            record.pdf_sha256 = pdf_hash.clone();
            publish(root, name, &record)?;
        }
    }
    reader_change::attach_pdf(root, id, &stored.source_revision, &pdf_hash)?;
    let updated = current_record(root, id)?.ok_or(BUILD_MISSING)?;
    describe(root, updated).map(Some)
}
/// Writes the figure files a build's document lists, before the document that names them.
fn save_assets(root: &Path, id: &str, conversion: &reader_conversions::Conversion) -> Result<()> {
    if conversion.document.assets.is_empty() {
        return Ok(());
    }
    let folder = assets_folder(root, id);
    files::private_dir(&folder)?;
    for asset in &conversion.document.assets {
        reader_assets::share(
            &conversion.assets.join(&asset.name),
            &folder.join(&asset.name),
        )?;
    }
    conversion.document.check_files(&folder)
}

/// Writes the base before the record that names it, and the base only once per content.
/// Returns the record's hash.
fn save_passages(
    root: &Path,
    build_id: &str,
    revision: &str,
    passages: reader_passages::Passages,
) -> Result<String> {
    let base = serde_json::to_vec(&passages.base).map_err(|e| e.to_string())?;
    let base_sha256 = digest(&base);
    let record = serde_json::to_vec(&StoredPassages {
        build_id: build_id.into(),
        source_revision: revision.into(),
        base_sha256: base_sha256.clone(),
        changes: passages.changes,
    })
    .map_err(|e| e.to_string())?;
    let base_name = format!("{base_sha256}.base.json");
    let saved = files::read_bytes(
        &directory(root).join(&base_name),
        reader_passages::FILE_LIMIT,
    )
    .is_ok_and(|bytes| digest(&bytes) == base_sha256);
    if !saved {
        publish_bytes(root, &base_name, &base)?;
    }
    publish_bytes(root, &format!("{build_id}.passages.json"), &record)?;
    Ok(digest(&record))
}

/// Builds in the formats of earlier versions, as the files those versions left.
#[cfg(test)]
pub(super) mod earlier {
    use super::*;

    const PDF: &[u8] = b"%PDF-1.7\nSaved before";

    /// Saves `files`, named by what follows the build's id, and the record that names them.
    fn save(root: &Path, id: &str, files: &[(&str, &[u8])], record: serde_json::Value) {
        let directory = directory(root);
        files::private_dir(&directory).unwrap();
        for (suffix, bytes) in files {
            fs::write(directory.join(format!("{id}.{suffix}")), bytes).unwrap();
        }
        remove_record(root, PREVIEW).unwrap();
        fs::write(directory.join("latest.json"), record.to_string()).unwrap();
    }

    /// A build whose text is a complete Reader document, without a PDF.
    pub fn native(root: &Path, revision: &str, document: serde_json::Value) -> ReaderBuild {
        let id = new_build_id().unwrap();
        let text = serde_json::json!({
            "buildId": id, "sourceRevision": revision, "document": document,
        })
        .to_string();
        let record = serde_json::json!({
            "buildId": id,
            "builtAt": crate::agent::now_iso(),
            "sourceRevision": revision,
            "rootFile": "papertok-reader-text",
            "source": "reader",
            "pdfSha256": "",
            "nativeSha256": digest(text.as_bytes()),
        });
        save(root, &id, &[("native.json", text.as_bytes())], record);
        latest(root).unwrap().unwrap()
    }

    /// The record of a build of `main.tex` with a PDF; `hash` names its text.
    fn built(id: &str, revision: &str, hash: &str, text: &str) -> serde_json::Value {
        serde_json::json!({
            "buildId": id,
            "builtAt": "2026-11-01T10:00:00.000Z",
            "sourceRevision": revision,
            "rootFile": "main.tex",
            "source": "import",
            "pdfSha256": digest(PDF),
            hash: digest(text.as_bytes()),
        })
    }

    /// A build whose text is the page a TeX conversion wrote, with its figures inside.
    pub fn html(root: &Path, revision: &str, html: &str) -> ReaderBuild {
        let id = new_build_id().unwrap();
        let figure = STANDARD.encode(b"%PDF-1.7\na figure");
        let text = serde_json::json!({
            "buildId": id,
            "sourceRevision": revision,
            "document": {"html": html, "assets": [
                {"path": "plot.pdf", "mimeType": "application/pdf", "base64": figure},
            ]},
        })
        .to_string();
        let files = [("pdf", PDF), ("document.json", text.as_bytes())];
        let record = built(&id, revision, "documentSha256", &text);
        save(root, &id, &files, record);
        latest(root).unwrap().unwrap()
    }

    /// A build whose text is the published paper with accepted changes.
    pub fn passages(root: &Path, revision: &str, passages: serde_json::Value) -> ReaderBuild {
        let id = new_build_id().unwrap();
        let base = passages["base"].to_string();
        let base_hash = digest(base.as_bytes());
        let text = serde_json::json!({
            "buildId": id,
            "sourceRevision": revision,
            "baseSha256": base_hash,
            "changes": passages["changes"],
        })
        .to_string();
        let files = [("pdf", PDF), ("passages.json", text.as_bytes())];
        let record = built(&id, revision, "passagesSha256", &text);
        save(root, &id, &files, record);
        fs::write(directory(root).join(format!("{base_hash}.base.json")), base).unwrap();
        latest(root).unwrap().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    type Converted =
        std::result::Result<reader_conversions::Conversion, reader_document::ConversionFailure>;
    fn rich_text() -> Converted {
        Ok(reader_conversions::Conversion::paragraph("Saved text."))
    }
    /// The refusal of a source without a readable body.
    fn refused(message: &str) -> Converted {
        Err(reader_document::ConversionFailure {
            message: message.into(),
            template: true,
        })
    }
    /// A real conversion that fails for a reason other than the template: it is cancelled.
    fn not_converted(root: &Path) -> reader_document::ConversionFailure {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let revision = source_revision(root, "main.tex").unwrap();
        let failure =
            reader_conversions::convert(account.path(), root, "main.tex", &revision, &|| true)
                .err()
                .unwrap();
        assert!(!failure.template, "{}", failure.message);
        failure
    }
    const FIGURE: &[u8] = b"%PDF-1.7\na figure";
    /// Saves a build whose text has `figure`, which `folder` keeps as a conversion would.
    fn build_with_figure(root: &Path, folder: &Path, figure: &[u8]) -> ReaderBuild {
        let revision = source_revision(root, "main.tex").unwrap();
        let conversion =
            reader_conversions::Conversion::paragraph("Saved text.").with_figure(folder, figure);
        persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nwith a figure"),
            Text::Converted(Ok(conversion)),
        )
        .unwrap()
    }

    #[test]
    fn a_structured_build_keeps_its_figures_as_files_and_serves_them() {
        let project = project();
        let root = project.path();
        let data = source::Staging::new(&std::env::temp_dir()).unwrap();
        let saved = build_with_figure(root, data.path(), FIGURE);
        assert!(saved.text_available, "{:?}", saved.reader_error);
        let id = &saved.build_id;
        let name = format!("{}.pdf", digest(FIGURE));
        let stored = assets_folder(root, id).join(&name);
        assert_eq!(fs::read(&stored).unwrap(), FIGURE);
        // The build no longer depends on the conversion it came from.
        fs::remove_file(data.path().join(&name)).unwrap();

        let document = document(root, Some(id)).unwrap().unwrap();
        let answer = serde_json::to_value(document.serve(data.path()).unwrap()).unwrap();
        assert_eq!(answer["buildId"], id.as_str());
        assert_eq!(
            answer["fullText"]["body"][0]["children"][0]["text"],
            "Saved text."
        );
        for absent in ["assets", "html", "folder", "passages", "native"] {
            assert!(answer.get(absent).is_none(), "{absent}");
        }
        let base = answer["assetBase"].as_str().unwrap();
        assert!(base.ends_with(&format!("/{id}/")), "{base}");
        let served = data.path().join(base.trim_matches('/')).join(&name);
        assert_eq!(fs::read(served).unwrap(), FIGURE);
    }

    #[test]
    fn a_missing_or_resized_figure_refuses_the_build() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        for contents in [None, Some(&FIGURE[..12])] {
            let project = project();
            let root = project.path();
            let saved = build_with_figure(root, folder.path(), FIGURE);
            let id = Some(saved.build_id.as_str());
            assert!(document(root, id).unwrap().is_some());
            let figure =
                assets_folder(root, &saved.build_id).join(format!("{}.pdf", digest(FIGURE)));
            fs::remove_file(&figure).unwrap();
            if let Some(contents) = contents {
                fs::write(&figure, contents).unwrap();
            }
            assert!(document(root, id)
                .err()
                .unwrap()
                .contains("missing or damaged"));
            assert!(select(root, id).is_err());
        }
    }

    #[test]
    fn figures_stay_exactly_as_long_as_the_document_that_lists_them() {
        let project = project();
        let root = project.path();
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let documents = || saved_files(root, ".document.json").len();
        let figures = || saved_files(root, ".assets");
        let first = build_with_figure(root, folder.path(), b"%PDF-1.7\nfirst");
        select(root, Some(&first.build_id)).unwrap();
        let second = build_with_figure(root, folder.path(), b"%PDF-1.7\nsecond");
        assert_eq!(figures().len(), 2);
        let third = build_with_figure(root, folder.path(), b"%PDF-1.7\nthird");
        assert!(!figures().contains(&format!("{}.assets", second.build_id)));
        assert!(figures().contains(&format!("{}.assets", first.build_id)));
        assert_eq!((figures().len(), documents()), (2, 2));
        select(root, Some(&third.build_id)).unwrap();
        assert_eq!(figures(), [format!("{}.assets", third.build_id)]);
        assert_eq!(documents(), 1);
    }

    #[test]
    fn a_figure_that_cannot_be_saved_leaves_no_files() {
        let project = project();
        let root = project.path();
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let conversion = reader_conversions::Conversion::paragraph("Saved text.")
            .with_figure(folder.path(), FIGURE);
        fs::remove_file(folder.path().join(&conversion.document.assets[0].name)).unwrap();
        let saved = persist(
            root,
            "main.tex",
            &source_revision(root, "main.tex").unwrap(),
            "import",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(Ok(conversion)),
        )
        .unwrap();
        assert!(!saved.text_available && !saved.pdf_only);
        assert!(saved
            .reader_error
            .unwrap()
            .contains("Reader text could not be saved"));
        assert!(saved_files(root, ".assets").is_empty());
        assert!(saved_files(root, ".document.json").is_empty());
    }

    #[test]
    fn a_build_saved_before_structured_text_is_still_read_selected_and_restored() {
        let project = project();
        let root = project.path();
        let revision = source_revision(root, "main.tex").unwrap();
        let html = "<html><body><p>Earlier text.</p></body></html>";
        let legacy = earlier::html(root, &revision, html).build_id;
        select(root, Some(&legacy)).unwrap();
        let saved = saved_selection(root).unwrap();
        let read = || {
            let data = source::Staging::new(&std::env::temp_dir()).unwrap();
            let document = document(root, None).unwrap().unwrap();
            serde_json::to_value(document.serve(data.path()).unwrap()).unwrap()
        };
        let answer = read();
        assert_eq!(answer["html"], html);
        assert_eq!(answer["assets"][0]["path"], "plot.pdf");
        for absent in ["fullText", "assetBase"] {
            assert!(answer.get(absent).is_none(), "{absent}");
        }
        // A newer build leaves it where it is while it is selected.
        persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nnewer"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert_eq!(saved_files(root, ".document.json").len(), 2);
        assert_eq!(read(), answer);
        original(root).unwrap();
        assert!(document(root, Some(&legacy)).is_err());
        // Undo restores the selection from the files it retained.
        let legacy = earlier::html(root, &revision, html).build_id;
        select(root, Some(&legacy)).unwrap();
        let retained = saved_selection(root).unwrap();
        assert!(restore_selection(root, &saved).is_err());
        restore_selection(root, &retained).unwrap();
        assert_eq!(read()["html"], html);
    }

    fn metadata(root: &Path, requested: Option<&str>) -> Result<ReaderBuild> {
        let stored = load(root, requested)?;
        pdf_bytes(root, &stored)?;
        describe(root, stored)
    }
    fn project() -> source::Staging {
        let project = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(project.path().join("main.tex"), "Original source.").unwrap();
        project
    }
    fn build(bytes: &[u8]) -> Build {
        Build {
            success: true,
            engine: None,
            pdf_base64: Some(STANDARD.encode(bytes)),
            log: String::new(),
            build_id: None,
            built_at: None,
            source_revision: None,
            reader_error: None,
        }
    }
    #[test]
    fn stored_pdf_identifies_exact_source_and_detects_later_edits() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let saved = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nverified bytes"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert!(!saved.stale);
        let artifact = pdf(project.path(), Some(&saved.build_id)).unwrap().unwrap();
        assert_eq!(
            STANDARD.decode(artifact.pdf_base64).unwrap(),
            b"%PDF-1.7\nverified bytes"
        );
        fs::write(project.path().join("main.tex"), "Translated source.").unwrap();
        let older = metadata(project.path(), Some(&saved.build_id)).unwrap();
        assert!(older.stale);
        assert_eq!(older.source_revision, revision);
        assert_ne!(older.current_source_revision, revision);
        assert!(metadata(project.path(), Some(&"0".repeat(64))).is_err());
    }
    #[test]
    fn failed_build_preserves_success_and_success_replaces_single_artifact() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let first = persist(
            project.path(),
            "main.tex",
            &revision,
            "reconstruction",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        let mut failure = build(b"not a PDF");
        failure.success = false;
        assert!(persist(
            project.path(),
            "main.tex",
            &revision,
            "reconstruction",
            None,
            &failure,
            Text::Converted(rich_text()),
        )
        .is_err());
        assert!(metadata(project.path(), Some(&first.build_id)).is_ok());
        let second = persist(
            project.path(),
            "main.tex",
            &revision,
            "reconstruction",
            None,
            &build(b"%PDF-1.7\nsecond"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert_ne!(first.build_id, second.build_id);
        assert!(metadata(project.path(), Some(&first.build_id)).is_err());
        assert_eq!(fs::read_dir(directory(project.path())).unwrap().count(), 3);
        assert_eq!(
            metadata(project.path(), None).unwrap().source,
            "reconstruction"
        );
    }
    #[test]
    fn selected_reader_pdf_survives_new_build_and_original_clears_only_selection() {
        let project = project();
        assert!(pdf(project.path(), None).unwrap().is_none());
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let first = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert!(pdf(project.path(), None).unwrap().is_none());
        select(project.path(), Some(&first.build_id)).unwrap();
        let second = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nsecond"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert_eq!(
            selected(project.path()).unwrap().unwrap().build_id,
            first.build_id
        );
        assert_eq!(
            pdf(project.path(), None)
                .unwrap()
                .unwrap()
                .metadata
                .build_id,
            first.build_id
        );
        assert_eq!(fs::read_dir(directory(project.path())).unwrap().count(), 6);
        assert!(pdf(project.path(), Some(&second.build_id))
            .unwrap()
            .is_some());
        original(project.path()).unwrap();
        assert!(selected(project.path()).unwrap().is_none());
        assert!(pdf(project.path(), None).unwrap().is_none());
        assert_eq!(
            latest(project.path()).unwrap().unwrap().build_id,
            second.build_id
        );
        assert!(pdf(project.path(), None).unwrap().is_none());
        assert!(pdf(project.path(), Some(&second.build_id))
            .unwrap()
            .is_some());
        assert!(pdf(project.path(), Some(&first.build_id)).is_err());
        assert_eq!(fs::read_dir(directory(project.path())).unwrap().count(), 3);
        assert_eq!(
            fs::read_to_string(project.path().join("main.tex")).unwrap(),
            "Original source."
        );
    }
    #[test]
    fn tampered_pdf_is_not_delivered_as_a_successful_build() {
        let project = project();
        assert!(metadata(project.path(), None).is_err());
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let saved = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\noriginal"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        fs::write(
            directory(project.path()).join(format!("{}.pdf", saved.build_id)),
            b"%PDF-1.7\nchanged",
        )
        .unwrap();
        assert!(pdf(project.path(), Some(&saved.build_id)).is_err());
    }
    #[test]
    fn source_fingerprint_covers_figures_and_root_but_excludes_private_notes() {
        let project = project();
        let first = source_revision(project.path(), "main.tex").unwrap();
        files::private_dir(&project.path().join(".research")).unwrap();
        fs::write(project.path().join(".research/notes.json"), "local note").unwrap();
        assert_eq!(source_revision(project.path(), "main.tex").unwrap(), first);
        fs::write(project.path().join("figure.png"), b"new figure").unwrap();
        assert_ne!(source_revision(project.path(), "main.tex").unwrap(), first);
        assert_ne!(
            source_revision(project.path(), "other.tex").unwrap(),
            source_revision(project.path(), "main.tex").unwrap()
        );
    }
    #[test]
    fn conversion_failure_preserves_selected_text_and_latest_pdf() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let first = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        select(project.path(), Some(&first.build_id)).unwrap();
        fs::write(project.path().join("main.tex"), "Updated source.").unwrap();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let failure = not_converted(project.path());
        let message = failure.message.clone();
        let second = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nsecond"),
            Text::Converted(Err(failure)),
        )
        .unwrap();
        // Text missing for a reason other than the template is unreadable, not a PDF only.
        assert!(!second.text_available);
        assert!(!second.pdf_only);
        assert_eq!(second.reader_error.as_deref(), Some(message.as_str()));
        let json = serde_json::to_value(&second).unwrap();
        assert_eq!(json["pdfOnly"], false);
        assert_eq!(json["readerError"], message.as_str());
        assert!(pdf(project.path(), Some(&second.build_id))
            .unwrap()
            .is_some());
        assert_eq!(
            select(project.path(), Some(&second.build_id))
                .err()
                .unwrap(),
            message
        );
        assert_eq!(
            document(project.path(), Some(&second.build_id))
                .err()
                .unwrap(),
            message
        );
        let selected = document(project.path(), None).unwrap().unwrap();
        assert_eq!(selected.metadata.build_id, first.build_id);
        assert!(selected.metadata.stale);
        let text = serde_json::to_value(selected).unwrap();
        assert!(text["fullText"].to_string().contains("Saved text."));
    }
    #[test]
    fn rejects_tampered_and_mismatched_documents_and_legacy_selection() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let saved = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        let path = directory(project.path()).join(format!("{}.document.json", saved.build_id));
        let mut bytes = fs::read(&path).unwrap();
        bytes.push(b' ');
        fs::write(&path, &bytes).unwrap();
        assert!(document(project.path(), Some(&saved.build_id)).is_err());
        let mut stored = load(project.path(), None).unwrap();
        let mismatch = StoredDocument {
            build_id: "0".repeat(64),
            source_revision: revision,
            document: reader_document::Document::Structured(rich_text().ok().unwrap().document),
        };
        let bytes = serde_json::to_vec(&mismatch).unwrap();
        fs::write(&path, &bytes).unwrap();
        stored.document_sha256 = Some(digest(&bytes));
        publish(project.path(), "latest.json", &stored).unwrap();
        assert!(select(project.path(), None)
            .err()
            .unwrap()
            .contains("another build"));
        stored.document_sha256 = None;
        publish(project.path(), "latest.json", &stored).unwrap();
        assert!(select(project.path(), None)
            .err()
            .unwrap()
            .contains("Rebuild"));
        assert!(pdf(project.path(), Some(&saved.build_id))
            .unwrap()
            .is_some());
        assert!(document(project.path(), None).unwrap().is_none());
    }

    #[test]
    fn malformed_conversion_keeps_the_pdf_but_cannot_replace_selected_reader_text() {
        for full_text in [
            serde_json::json!({}),
            serde_json::json!({"body": []}),
            serde_json::json!({"body": "Text."}),
        ] {
            let project = project();
            let revision = source_revision(project.path(), "main.tex").unwrap();
            let first = persist(
                project.path(),
                "main.tex",
                &revision,
                "import",
                None,
                &build(b"%PDF-1.7\nfirst"),
                Text::Converted(rich_text()),
            )
            .unwrap();
            select(project.path(), Some(&first.build_id)).unwrap();
            let mut broken = rich_text().ok().unwrap();
            broken.document.full_text = full_text;
            let second = persist(
                project.path(),
                "main.tex",
                &revision,
                "import",
                None,
                &build(b"%PDF-1.7\nsecond"),
                Text::Converted(Ok(broken)),
            )
            .unwrap();
            assert!(second
                .reader_error
                .as_deref()
                .unwrap()
                .contains("no body content"));
            assert!(pdf(project.path(), Some(&second.build_id))
                .unwrap()
                .is_some());
            assert_eq!(
                document(project.path(), None)
                    .unwrap()
                    .unwrap()
                    .metadata
                    .build_id,
                first.build_id
            );
            // Text the conversion returned but that cannot be saved is not the template's refusal.
            assert!(!second.pdf_only);
            assert!(select(project.path(), Some(&second.build_id))
                .err()
                .unwrap()
                .contains("no body content"));
            assert_eq!(
                selected(project.path()).unwrap().unwrap().build_id,
                first.build_id
            );
        }
    }

    #[test]
    fn legacy_malformed_reader_artifact_is_rejected_even_with_a_matching_hash() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let malformed = "<html><body><p><a></p></a></body></html>";
        let saved = earlier::html(project.path(), &revision, malformed);
        assert!(select(project.path(), None)
            .err()
            .unwrap()
            .contains("invalid markup"));
        assert!(!directory(project.path()).join("selected.json").exists());
        assert!(pdf(project.path(), Some(&saved.build_id))
            .unwrap()
            .is_some());
    }

    fn pdf_only_build(root: &Path) -> ReaderBuild {
        let revision = source_revision(root, "main.tex").unwrap();
        persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\npdf only"),
            Text::Converted(refused("This template cannot be converted to Reader text.")),
        )
        .unwrap()
    }

    #[test]
    fn a_build_without_reader_text_can_be_selected_and_reports_it() {
        let project = project();
        let saved = pdf_only_build(project.path());
        assert!(!saved.text_available);
        assert!(saved.pdf_only);
        let shown = select(project.path(), Some(&saved.build_id)).unwrap();
        assert_eq!(shown.build_id, saved.build_id);
        assert!(!shown.text_available);
        assert!(shown.pdf_only);
        assert_eq!(
            shown.reader_error.as_deref(),
            Some("This template cannot be converted to Reader text.")
        );
        let json = serde_json::to_value(&shown).unwrap();
        assert_eq!(json["textAvailable"], false);
        assert_eq!(json["pdfOnly"], true);
        assert_eq!(
            json["readerError"],
            "This template cannot be converted to Reader text."
        );
        assert_eq!(
            selected(project.path()).unwrap().unwrap().build_id,
            saved.build_id
        );
        assert!(document(project.path(), None).unwrap().is_none());
        assert!(document(project.path(), Some(&saved.build_id))
            .unwrap()
            .is_none());
        let artifact = pdf(project.path(), None).unwrap().unwrap();
        assert_eq!(artifact.metadata.build_id, saved.build_id);
        assert_eq!(
            STANDARD.decode(artifact.pdf_base64).unwrap(),
            b"%PDF-1.7\npdf only"
        );

        let revision = source_revision(project.path(), "main.tex").unwrap();
        let with_text = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nwith text"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert!(with_text.text_available);
        assert!(!with_text.pdf_only);
        let json = serde_json::to_value(&with_text).unwrap();
        assert_eq!(json["textAvailable"], true);
        assert_eq!(json["pdfOnly"], false);
    }

    #[test]
    fn a_build_with_neither_text_nor_error_is_still_refused() {
        let project = project();
        let revision = source_revision(project.path(), "main.tex").unwrap();
        persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nfirst"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        let mut stored = load(project.path(), None).unwrap();
        stored.document_sha256 = None;
        assert!(stored.reader_error.is_none());
        publish(project.path(), "latest.json", &stored).unwrap();
        // It describes itself without text, with the rebuild hint as its error, but not as a PDF only.
        let described = latest(project.path()).unwrap().unwrap();
        assert!(!described.text_available);
        assert!(!described.pdf_only);
        assert_eq!(serde_json::to_value(&described).unwrap()["pdfOnly"], false);
        assert_eq!(
            select(project.path(), None).err().unwrap(),
            "Rebuild this source to create native reader text."
        );
        assert!(!directory(project.path()).join("selected.json").exists());
        assert!(document(project.path(), Some(&stored.build_id)).is_err());
        let saved = SavedSelection {
            latest: Some(stored.clone()),
            selected: Some(stored),
        };
        assert!(restore_selection(project.path(), &saved).is_err());
        assert!(!directory(project.path()).join("selected.json").exists());
    }

    #[test]
    fn restoring_a_selection_without_text_works() {
        let project = project();
        let built = pdf_only_build(project.path());
        select(project.path(), Some(&built.build_id)).unwrap();
        let saved = saved_selection(project.path()).unwrap();
        original(project.path()).unwrap();
        assert!(selected(project.path()).unwrap().is_none());
        restore_selection(project.path(), &saved).unwrap();
        let restored = selected(project.path()).unwrap().unwrap();
        assert_eq!(restored.build_id, built.build_id);
        assert!(!restored.text_available);
        assert!(document(project.path(), None).unwrap().is_none());

        original(project.path()).unwrap();
        fs::write(
            directory(project.path()).join(format!("{}.pdf", built.build_id)),
            b"%PDF-1.7\nchanged",
        )
        .unwrap();
        assert!(restore_selection(project.path(), &saved).is_err());
        assert!(selected(project.path()).unwrap().is_none());
    }

    #[test]
    fn an_old_record_with_an_error_and_no_cause_is_not_pdf_only() {
        let project = project();
        let saved = pdf_only_build(project.path());
        // A record written before the cause was kept: the error without it.
        let path = directory(project.path()).join("latest.json");
        let mut record: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let fields = record.as_object_mut().unwrap();
        assert!(fields.remove("readerErrorTemplate").is_some());
        assert!(fields.contains_key("readerError"));
        assert!(!fields.contains_key("documentSha256"));
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();

        let described = latest(project.path()).unwrap().unwrap();
        assert_eq!(described.build_id, saved.build_id);
        assert!(!described.text_available);
        assert!(!described.pdf_only);
        assert_eq!(
            described.reader_error.as_deref(),
            Some("This template cannot be converted to Reader text.")
        );
        assert_eq!(
            select(project.path(), Some(&saved.build_id)).err().unwrap(),
            "This template cannot be converted to Reader text."
        );
        assert!(selected(project.path()).unwrap().is_none());
        assert!(document(project.path(), Some(&saved.build_id)).is_err());
    }

    /// An edit passages record as the frontend sends it.
    fn record(document: &str) -> serde_json::Value {
        serde_json::json!({
            "base": {
                "format": "latexml",
                "source": "arxiv",
                "url": "https://arxiv.org/html/2401.00001",
                "license": "CC BY 4.0",
                "document": document,
            },
            "changes": [{
                "id": "0123456789abcdef",
                "operations": [{
                    "from": 0, "to": 0, "head": 0, "tail": 3,
                    "latex": "Translated passage \\cite{Horsman_2012} and \\cref{sec:background}.",
                    "citations": { "Horsman_2012": { "target": "bib.bib1", "text": "[1]" } },
                    "labels": { "cref:sec:background": { "target": "S2", "text": "Section 2" } },
                    "was": { "letters": 12, "start": "Introduction", "end": "Introduction" },
                    "shown": { "letters": 18, "start": "Translated passage", "end": "Translated passage" },
                }],
            }],
        })
    }
    /// An explanation passages record as the frontend sends it.
    fn explanation_record(document: &str) -> serde_json::Value {
        serde_json::json!({
            "base": {
                "format": "latexml",
                "source": "arxiv",
                "url": "https://arxiv.org/html/2401.00001",
                "license": "CC BY 4.0",
                "document": document,
            },
            "changes": [{
                "id": "0123456789abcdef",
                "markdown": "## Explanation\n\nClarifying note.",
                "heading": { "title": "Explanation", "level": 2, "author": "Agent" },
                "operations": [{
                    "from": 1, "to": 0, "head": 0, "tail": 0,
                    "citations": {},
                    "labels": {},
                    "was": { "letters": 12, "start": "Introduction", "end": "Introduction" },
                    "shown": { "letters": 16, "start": "Clarifying note.", "end": "Clarifying note." },
                }],
            }],
        })
    }
    fn macro_name(index: usize, len: usize) -> String {
        let prefix = format!(
            "{}{}{}",
            (b'a' + ((index / (26 * 26)) % 26) as u8) as char,
            (b'a' + ((index / 26) % 26) as u8) as char,
            (b'a' + (index % 26) as u8) as char,
        );
        format!("{prefix}{}", "z".repeat(len.saturating_sub(3)))
    }
    fn composed(root: &Path, record: &serde_json::Value) -> Result<ReaderBuild> {
        let revision = source_revision(root, "main.tex").unwrap();
        persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\ncomposed"),
            Text::Passages(serde_json::from_value(record.clone()).unwrap()),
        )
    }
    fn saved_files(root: &Path, suffix: &str) -> Vec<String> {
        let mut names = fs::read_dir(directory(root))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(suffix))
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[test]
    fn a_build_with_passages_has_reader_text_and_is_not_pdf_only() {
        let project = project();
        let saved = composed(project.path(), &record("<html>Published text.</html>")).unwrap();
        assert!(saved.text_available);
        assert!(!saved.pdf_only);
        assert!(saved.reader_error.is_none());
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["textAvailable"], true);
        assert_eq!(json["pdfOnly"], false);
        assert!(json.get("readerError").is_none());
        let described = latest(project.path()).unwrap().unwrap();
        assert!(described.text_available);
        assert!(!described.pdf_only);
    }

    #[test]
    fn a_build_with_passages_can_be_selected_and_read_back_whole() {
        let project = project();
        let sent = record("<html>Published text.</html>");
        let saved = composed(project.path(), &sent).unwrap();
        let shown = select(project.path(), Some(&saved.build_id)).unwrap();
        assert_eq!(shown.build_id, saved.build_id);
        assert!(shown.text_available);

        let read = serde_json::to_value(document(project.path(), None).unwrap().unwrap()).unwrap();
        assert_eq!(read["buildId"], saved.build_id.as_str());
        assert_eq!(read["passages"], sent);
        assert!(read.get("fullText").is_none());
        assert!(read.get("assetBase").is_none());
        let by_id = serde_json::to_value(
            document(project.path(), Some(&saved.build_id))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(by_id["passages"], sent);
        let record = passages(project.path(), &saved.build_id)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_value(record).unwrap(), sent);

        // A converted build has no passages.
        let revision = source_revision(project.path(), "main.tex").unwrap();
        let converted = persist(
            project.path(),
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nconverted"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert!(passages(project.path(), &converted.build_id)
            .unwrap()
            .unwrap()
            .is_none());
        let read = serde_json::to_value(
            document(project.path(), Some(&converted.build_id))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert!(read["fullText"].to_string().contains("Saved text."));
        assert!(read.get("passages").is_none());
        assert!(passages(project.path(), &"0".repeat(64)).is_err());
    }

    #[test]
    fn two_builds_with_the_same_base_store_it_once() {
        let project = project();
        let sent = record("<html>Published text.</html>");
        let first = composed(project.path(), &sent).unwrap();
        select(project.path(), Some(&first.build_id)).unwrap();
        let second = composed(project.path(), &sent).unwrap();
        assert_eq!(saved_files(project.path(), ".base.json").len(), 1);
        assert_eq!(saved_files(project.path(), ".passages.json").len(), 2);
        for id in [&first.build_id, &second.build_id] {
            let read =
                serde_json::to_value(document(project.path(), Some(id)).unwrap().unwrap()).unwrap();
            assert_eq!(read["passages"], sent);
        }
    }

    #[test]
    fn pruning_keeps_the_passages_and_base_of_retained_builds_and_removes_the_rest() {
        let project = project();
        let kept = record("<html>Kept text.</html>");
        let dropped = record("<html>Dropped text.</html>");
        let newest = record("<html>Newest text.</html>");
        let selected_build = composed(project.path(), &kept).unwrap();
        select(project.path(), Some(&selected_build.build_id)).unwrap();
        let replaced = composed(project.path(), &dropped).unwrap();
        assert_eq!(saved_files(project.path(), ".base.json").len(), 2);
        let latest_build = composed(project.path(), &newest).unwrap();

        assert_eq!(saved_files(project.path(), ".passages.json"), {
            let mut names = vec![
                format!("{}.passages.json", selected_build.build_id),
                format!("{}.passages.json", latest_build.build_id),
            ];
            names.sort();
            names
        });
        assert!(!saved_files(project.path(), ".passages.json")
            .contains(&format!("{}.passages.json", replaced.build_id)));
        assert_eq!(saved_files(project.path(), ".base.json").len(), 2);
        for (id, sent) in [
            (&selected_build.build_id, &kept),
            (&latest_build.build_id, &newest),
        ] {
            let read =
                serde_json::to_value(document(project.path(), Some(id)).unwrap().unwrap()).unwrap();
            assert_eq!(&read["passages"], sent);
        }

        original(project.path()).unwrap();
        assert_eq!(
            saved_files(project.path(), ".passages.json"),
            vec![format!("{}.passages.json", latest_build.build_id)]
        );
        assert_eq!(saved_files(project.path(), ".base.json").len(), 1);
        let read = serde_json::to_value(
            document(project.path(), Some(&latest_build.build_id))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(read["passages"], newest);
    }

    #[test]
    fn restoring_a_selection_with_passages_works() {
        let project = project();
        let sent = record("<html>Published text.</html>");
        let built = composed(project.path(), &sent).unwrap();
        select(project.path(), Some(&built.build_id)).unwrap();
        let saved = saved_selection(project.path()).unwrap();
        original(project.path()).unwrap();
        assert!(selected(project.path()).unwrap().is_none());
        restore_selection(project.path(), &saved).unwrap();
        let restored = selected(project.path()).unwrap().unwrap();
        assert_eq!(restored.build_id, built.build_id);
        assert!(restored.text_available);
        let read = serde_json::to_value(document(project.path(), None).unwrap().unwrap()).unwrap();
        assert_eq!(read["passages"], sent);

        // A record that can no longer be read restores the build as its PDF.
        original(project.path()).unwrap();
        let path = directory(project.path()).join(format!("{}.passages.json", built.build_id));
        let mut bytes = fs::read(&path).unwrap();
        bytes.push(b' ');
        fs::write(&path, bytes).unwrap();
        restore_selection(project.path(), &saved).unwrap();
        let restored = selected(project.path()).unwrap().unwrap();
        assert_eq!(restored.build_id, built.build_id);
        assert!(restored.pdf_only);
        assert!(!restored.text_available);
        assert!(document(project.path(), None).unwrap().is_none());
    }

    #[test]
    fn a_composed_build_kept_for_undo_keeps_its_passages_and_base() {
        let project = project();
        let root = project.path();
        fs::write(
            root.join("main.tex"),
            "\\documentclass{article}\\begin{document}Original.\\end{document}",
        )
        .unwrap();
        project::open(root).unwrap();
        let first_record = record("<html>First text.</html>");
        let first = composed(root, &first_record).unwrap();
        select(root, Some(&first.build_id)).unwrap();
        let saved = saved_selection(root).unwrap();
        reader_change::begin(root, reader_change::Kind::Source).unwrap();
        assert!(reader_change::has_pending(root).unwrap());
        fs::write(
            root.join("main.tex"),
            "\\documentclass{article}\\begin{document}Changed.\\end{document}",
        )
        .unwrap();
        let second = composed(root, &record("<html>Second text.</html>")).unwrap();
        select(root, Some(&second.build_id)).unwrap();
        let revision = source_revision(root, "main.tex").unwrap();
        let third = persist(
            root,
            "main.tex",
            &revision,
            "import",
            None,
            &build(b"%PDF-1.7\nthird"),
            Text::Converted(rich_text()),
        )
        .unwrap();
        assert_eq!(latest(root).unwrap().unwrap().build_id, third.build_id);
        assert_eq!(selected(root).unwrap().unwrap().build_id, second.build_id);

        // The first build is neither latest nor selected; the pending change keeps it.
        let base = base_reference(root, &first.build_id).unwrap().unwrap();
        assert!(saved_files(root, ".passages.json")
            .contains(&format!("{}.passages.json", first.build_id)));
        assert!(saved_files(root, ".base.json").contains(&format!("{base}.base.json")));
        restore_selection(root, &saved).unwrap();
        let restored = selected(root).unwrap().unwrap();
        assert_eq!(restored.build_id, first.build_id);
        assert!(restored.text_available);
        let read = serde_json::to_value(document(root, None).unwrap().unwrap()).unwrap();
        assert_eq!(read["passages"], first_record);
    }

    #[test]
    fn formula_source_is_bounded_separately_and_only_valid_on_replacements() {
        use serde_json::json;
        let validate = |value| reader_passages::validate(&serde_json::from_value(value).unwrap());
        let mut sent = record("Original.");
        let project = project();
        sent["changes"][0]["operations"][0]["formulaSource"] = json!("Before $x$.");
        let build = composed(project.path(), &sent).unwrap();
        let text = document(project.path(), Some(&build.build_id))
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_value(text).unwrap()["passages"], sent);
        for source in ["", "Before\0after"] {
            let mut bad = sent.clone();
            bad["changes"][0]["operations"][0]["formulaSource"] = source.into();
            assert!(validate(bad).is_err());
        }
        let mut insertion = explanation_record("Original.");
        insertion["changes"][0]["operations"][0]["formulaSource"] = json!("Before $x$.");
        assert!(validate(insertion).is_err());
        let mut marker = sent.clone();
        let op = &mut marker["changes"][0]["operations"][0];
        op.as_object_mut().unwrap().remove("latex");
        op["pdfOnly"] = json!({"passages": 1});
        op["tail"] = json!(0);
        op["citations"] = json!({});
        op["labels"] = json!({});
        op["shown"] = json!({"letters":0,"start":"","end":""});
        assert!(validate(marker).is_err());
        let mut op = sent["changes"][0]["operations"][0].clone();
        op["formulaSource"] = json!("é".repeat(100_000));
        sent["changes"][0]["operations"] = vec![op; 2].into();
        validate(sent.clone()).unwrap();
        sent["changes"][0]["operations"][1]["formulaSource"] = json!("é".repeat(100_000) + "x");
        assert!(validate(sent).is_err());
    }

    #[test]
    fn an_explanation_cannot_change_the_title() {
        let mut sent = explanation_record("Published text");
        let reading = serde_json::json!({"letters":0,"start":"","end":""});
        sent["changes"][0]["title"] =
            serde_json::json!({"latex":"Title","was":reading,"shown":reading});
        assert!(reader_passages::validate(&serde_json::from_value(sent).unwrap()).is_err());
    }

    #[test]
    fn pdf_markers_cover_whole_blocks_and_old_edits_still_validate() {
        use serde_json::json;
        let validate = |value| reader_passages::validate(&serde_json::from_value(value).unwrap());
        let mut record = record("Published text");
        validate(record.clone()).unwrap();
        let op = &mut record["changes"][0]["operations"][0];
        op.as_object_mut().unwrap().remove("latex");
        op["pdfOnly"] = json!({"passages": 2});
        op["tail"] = json!(0);
        op["citations"] = json!({});
        op["labels"] = json!({});
        op["shown"] = json!({"letters": 0, "start": "", "end": ""});
        validate(record.clone()).unwrap();
        for (field, value) in [
            ("latex", json!("Text")),
            ("footnotes", json!([])),
            ("headings", json!([])),
            ("equations", json!([])),
            ("pdfOnly", json!({"passages": 0})),
            ("pdfOnly", json!({"passages": 4097})),
            ("citations", json!({"a": {"target": "abc", "text": "a"}})),
            ("labels", json!({"a": {"target": "abc", "text": "a"}})),
            ("head", json!(1)),
            ("tail", json!(1)),
            ("to", json!(-1)),
            ("shown", json!({"letters": 1, "start": "a", "end": "a"})),
        ] {
            let mut invalid = record.clone();
            invalid["changes"][0]["operations"][0][field] = value;
            assert!(validate(invalid).is_err(), "{field}");
        }
        let marker = record["changes"][0]["operations"][0].clone();
        record["changes"][0]["operations"] = vec![marker; 4096].into();
        validate(record).unwrap();
    }

    #[test]
    fn a_passages_record_over_any_limit_is_refused_before_anything_is_written() {
        type Edit = Box<dyn Fn(&mut serde_json::Value)>;
        fn at(pointer: &'static str, value: serde_json::Value) -> Edit {
            Box::new(move |record| *record.pointer_mut(pointer).unwrap() = value.clone())
        }
        fn text(bytes: usize) -> serde_json::Value {
            "a".repeat(bytes).into()
        }
        let operation = "/changes/0/operations/0";
        let cases: Vec<(&str, bool, Edit)> = vec![
            (
                "base document over 8 MiB",
                false,
                at("/base/document", text(8 * 1024 * 1024 + 1)),
            ),
            (
                "markdown over 400,000 bytes",
                true,
                at("/changes/0/markdown", text(400_001)),
            ),
            (
                "more than 64 changes",
                false,
                Box::new(|record| {
                    let change = record["changes"][0].clone();
                    record["changes"] = vec![change; 65].into();
                }),
            ),
            (
                "more than 4096 operations",
                false,
                Box::new(move |record| {
                    let one = record.pointer(operation).unwrap().clone();
                    record["changes"][0]["operations"] = vec![one; 4097].into();
                }),
            ),
            (
                "more than 4,096 citations",
                false,
                Box::new(move |record| {
                    let citations = (0..4097)
                        .map(|i| {
                            (
                                format!("key{i}"),
                                serde_json::json!({"target": "t", "text": "x"}),
                            )
                        })
                        .collect::<serde_json::Map<_, _>>();
                    record.pointer_mut(operation).unwrap()["citations"] = citations.into();
                }),
            ),
            (
                "more than 4,096 labels",
                false,
                Box::new(move |record| {
                    let labels = (0..4097)
                        .map(|i| {
                            (
                                format!("cref:label{i}"),
                                serde_json::json!({"target": "S1", "text": "Section 1"}),
                            )
                        })
                        .collect::<serde_json::Map<_, _>>();
                    record.pointer_mut(operation).unwrap()["labels"] = labels.into();
                }),
            ),
            (
                "a citation key over 512 bytes",
                false,
                Box::new(move |record| {
                    record.pointer_mut(operation).unwrap()["citations"] =
                        serde_json::json!({ "k".repeat(513): {"target": "t", "text": "x"} });
                }),
            ),
            (
                "a citation target over 512 bytes",
                false,
                at(
                    "/changes/0/operations/0/citations/Horsman_2012/target",
                    text(513),
                ),
            ),
            (
                "a citation text over 512 bytes",
                false,
                at(
                    "/changes/0/operations/0/citations/Horsman_2012/text",
                    text(513),
                ),
            ),
            (
                "a label key over 512 bytes",
                false,
                Box::new(move |record| {
                    record.pointer_mut(operation).unwrap()["labels"] = serde_json::json!({ "l".repeat(513): {"target": "S2", "text": "Section 2"} });
                }),
            ),
            (
                "a label target over 512 bytes",
                false,
                at(
                    "/changes/0/operations/0/labels/cref:sec:background/target",
                    text(513),
                ),
            ),
            (
                "a label text over 512 bytes",
                false,
                at(
                    "/changes/0/operations/0/labels/cref:sec:background/text",
                    text(513),
                ),
            ),
            (
                "a heading title over 512 bytes",
                true,
                at("/changes/0/heading/title", text(513)),
            ),
            (
                "a heading author over 512 bytes",
                true,
                at("/changes/0/heading/author", text(513)),
            ),
            (
                "a heading level of 6",
                true,
                at("/changes/0/heading/level", 6.into()),
            ),
            (
                "a heading level of 7",
                true,
                at("/changes/0/heading/level", 7.into()),
            ),
            (
                "a was start over 24 characters",
                false,
                at("/changes/0/operations/0/was/start", "é".repeat(25).into()),
            ),
            (
                "a was end over 24 characters",
                false,
                at("/changes/0/operations/0/was/end", "a".repeat(25).into()),
            ),
            (
                "a shown start over 24 characters",
                false,
                at("/changes/0/operations/0/shown/start", "é".repeat(25).into()),
            ),
            (
                "a shown end over 24 characters",
                false,
                at("/changes/0/operations/0/shown/end", "a".repeat(25).into()),
            ),
            (
                "a source over 512 bytes",
                false,
                at("/base/source", text(513)),
            ),
            (
                "a url over 512 bytes",
                false,
                at("/base/url", format!("https://{}", "a".repeat(505)).into()),
            ),
            (
                "a full text id over 512 bytes",
                false,
                Box::new(|record| record["base"]["fullTextId"] = text(513)),
            ),
            (
                "a license over 512 bytes",
                false,
                at("/base/license", text(513)),
            ),
            (
                "a short change id",
                false,
                at("/changes/0/id", "0123456789abcde".into()),
            ),
            (
                "an uppercase change id",
                false,
                at("/changes/0/id", "0123456789ABCDEF".into()),
            ),
            (
                "a change id that is not hex",
                false,
                at("/changes/0/id", "0123456789abcdeg".into()),
            ),
            (
                "an unknown format",
                false,
                at("/base/format", "html".into()),
            ),
            (
                "a plain http url",
                false,
                at("/base/url", "http://arxiv.org/html/2401.00001".into()),
            ),
            (
                "changes over 32 MiB in all",
                false,
                Box::new(|record| {
                    let mut change = record["changes"][0].clone();
                    // A control character is saved as six bytes: 600,000 per change.
                    change["operations"][0]["latex"] = "\u{1}".repeat(100_000).into();
                    record["changes"] = vec![change; 64].into();
                }),
            ),
        ];
        let project = project();
        for (case, explanation, edit) in cases {
            let mut over = if explanation {
                explanation_record("<html>Published text.</html>")
            } else {
                record("<html>Published text.</html>")
            };
            edit(&mut over);
            assert!(
                composed(project.path(), &over).is_err(),
                "{case} was accepted"
            );
            assert!(!directory(project.path()).exists(), "{case} wrote a file");
        }

        // Every limit is inclusive.
        let mut at_limits = record(&"d".repeat(8 * 1024 * 1024));
        at_limits["base"]["source"] = text(512);
        at_limits["base"]["fullTextId"] = text(512);
        at_limits["base"]["license"] = text(512);
        at_limits["base"]["url"] = format!("https://{}", "a".repeat(504)).into();
        let small_op = serde_json::json!({
            "from": 0, "to": 0, "head": 0, "tail": 0,
            "latex": "x",
            "citations": {},
            "labels": {},
            "was": { "letters": 1, "start": "a", "end": "a" },
            "shown": { "letters": 1, "start": "x", "end": "x" },
        });
        let operation_at_limits = serde_json::json!({
            "from": 4, "to": 4, "head": 0, "tail": 0,
            "latex": "l".repeat(400_000 - 511),
            "citations": (0..4096)
                .map(|i| (format!("{i:0>512}"), serde_json::json!({"target": "t".repeat(512), "text": "x".repeat(512)})))
                .collect::<serde_json::Map<_, _>>(),
            "labels": (0..4096)
                .map(|i| (format!("{i:0>512}"), serde_json::json!({"target": "S".repeat(512), "text": "T".repeat(512)})))
                .collect::<serde_json::Map<_, _>>(),
            "footnotes": (0..256)
                .map(|i| serde_json::json!({"id": format!("{i:0>512}"), "label": "f".repeat(512)}))
                .collect::<Vec<_>>(),
            "headings": (0..256)
                .map(|i| serde_json::json!({"id": format!("{i:0>512}"), "label": "h".repeat(512), "level": if i == 0 { 1 } else { 6 }}))
                .collect::<Vec<_>>(),
            "equations": (0..256)
                .map(|i| serde_json::json!({"id": format!("{i:0>512}"), "label": "e".repeat(512)}))
                .collect::<Vec<_>>(),
            "was": { "letters": u32::MAX, "start": "s".repeat(24), "end": "e".repeat(24) },
            "shown": { "letters": u32::MAX, "start": "s".repeat(24), "end": "e".repeat(24) },
        });
        let mut operations = vec![small_op; 511];
        operations.push(operation_at_limits);
        let edit_at_limits = serde_json::json!({
            "id": "fedcba9876543210",
            "macros": (0..1024)
                .map(|i| (macro_name(i, 64), serde_json::json!({"args": 9, "body": "b".repeat(400)})))
                .collect::<serde_json::Map<_, _>>(),
            "operations": operations,
        });
        let explanation_at_limits = serde_json::json!({
            "id": "0123456789abcde0",
            "markdown": "m".repeat(400_000),
            "heading": { "title": "t".repeat(512), "level": 5, "author": "a".repeat(512) },
            "operations": [{
                "from": 4, "to": 3, "head": 0, "tail": 0,
                "citations": {},
                "labels": {},
                "was": { "letters": u32::MAX, "start": "s".repeat(24), "end": "e".repeat(24) },
                "shown": { "letters": u32::MAX, "start": "s".repeat(24), "end": "e".repeat(24) },
            }],
        });
        let mut changes = vec![at_limits["changes"][0].clone(); 62];
        changes.push(explanation_at_limits);
        changes.push(edit_at_limits);
        at_limits["changes"] = changes.into();
        reader_passages::validate(&serde_json::from_value(at_limits).unwrap()).unwrap();
    }

    #[test]
    fn a_heading_level_runs_from_0_to_5() {
        for (level, accepted) in [(0, true), (5, true), (6, false)] {
            let mut sent = explanation_record("<html>Published text.</html>");
            sent["changes"][0]["heading"]["level"] = level.into();
            let passages = serde_json::from_value(sent).unwrap();
            assert_eq!(
                reader_passages::validate(&passages).is_ok(),
                accepted,
                "heading level {level}"
            );
        }
    }

    #[test]
    fn an_operation_keeps_what_its_place_read_as() {
        let project = project();
        let mut sent = record("<html>Published text.</html>");
        sent["changes"][0]["operations"][0]["was"] =
            serde_json::json!({ "letters": 4321, "start": "é".repeat(24), "end": "𝑥".repeat(24) });
        sent["changes"][0]["operations"][0]["shown"] =
            serde_json::json!({ "letters": 1234, "start": "𝑥".repeat(24), "end": "é".repeat(24) });
        let saved = composed(project.path(), &sent).unwrap();
        select(project.path(), Some(&saved.build_id)).unwrap();
        let read = serde_json::to_value(document(project.path(), None).unwrap().unwrap()).unwrap();
        assert_eq!(read["passages"], sent);
        let record = passages(project.path(), &saved.build_id)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_value(record).unwrap(), sent);
    }

    #[test]
    fn an_operation_without_a_valid_was_or_shown_shape_is_refused() {
        let without = |field: &str| {
            let mut sent = record("<html>Published text.</html>");
            sent["changes"][0]["operations"][0]
                .as_object_mut()
                .unwrap()
                .remove(field);
            sent
        };
        let shown_unknown = {
            let mut sent = record("<html>Published text.</html>");
            sent["changes"][0]["operations"][0]["shown"]["middle"] = "x".into();
            sent
        };
        let shown_null = {
            let mut sent = record("<html>Published text.</html>");
            sent["changes"][0]["operations"][0]["shown"] = serde_json::Value::Null;
            sent
        };
        let unknown = {
            let mut sent = record("<html>Published text.</html>");
            sent["changes"][0]["operations"][0]["was"]["middle"] = "x".into();
            sent
        };
        let incomplete = {
            let mut sent = record("<html>Published text.</html>");
            sent["changes"][0]["operations"][0]["was"]
                .as_object_mut()
                .unwrap()
                .remove("letters");
            sent
        };
        for (case, sent) in [
            ("no was", without("was")),
            ("an unknown field", unknown),
            ("no letters", incomplete),
            ("no shown", without("shown")),
            ("an unknown field in shown", shown_unknown),
            ("a null shown", shown_null),
        ] {
            assert!(
                serde_json::from_value::<reader_passages::Passages>(sent).is_err(),
                "{case} was accepted"
            );
        }
    }

    #[test]
    fn a_stored_record_that_cannot_be_read_leaves_the_build_pdf_only() {
        type Damage = Box<dyn Fn(&Path, &str)>;
        let record_path =
            |root: &Path, id: &str| directory(root).join(format!("{id}.passages.json"));
        let bases = |root: &Path| {
            saved_files(root, ".base.json")
                .into_iter()
                .map(|name| directory(root).join(name))
                .collect::<Vec<_>>()
        };
        let damages: Vec<(&str, Damage)> = vec![
            (
                "a changed record",
                Box::new(move |root, id| {
                    let path = record_path(root, id);
                    let mut bytes = fs::read(&path).unwrap();
                    bytes.push(b' ');
                    fs::write(&path, bytes).unwrap();
                }),
            ),
            (
                "a deleted record",
                Box::new(move |root, id| fs::remove_file(record_path(root, id)).unwrap()),
            ),
            (
                "a damaged base",
                Box::new(move |root, _| fs::write(&bases(root)[0], b"{}").unwrap()),
            ),
            (
                "a deleted base",
                Box::new(move |root, _| fs::remove_file(&bases(root)[0]).unwrap()),
            ),
            (
                // Its hashes hold, but its operations have no `shown`.
                "a record written before operations recorded what they show",
                Box::new(move |root, id| {
                    let path = record_path(root, id);
                    let mut saved: serde_json::Value =
                        serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                    saved["changes"][0]["operations"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("shown");
                    let bytes = serde_json::to_vec(&saved).unwrap();
                    fs::write(&path, &bytes).unwrap();
                    for name in ["latest.json", "selected.json"] {
                        let path = directory(root).join(name);
                        let mut stored: serde_json::Value =
                            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                        stored["passagesSha256"] = digest(&bytes).into();
                        fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();
                    }
                }),
            ),
        ];
        for (case, damage) in damages {
            let project = project();
            let root = project.path();
            let built = composed(root, &record("<html>Published text.</html>")).unwrap();
            select(root, Some(&built.build_id)).unwrap();
            damage(root, &built.build_id);

            // Described everywhere as a build with a PDF and no Reader text.
            for described in [
                latest(root).unwrap().unwrap(),
                selected(root).unwrap().unwrap(),
                select(root, Some(&built.build_id)).unwrap(),
            ] {
                assert_eq!(described.build_id, built.build_id, "{case}");
                let json = serde_json::to_value(&described).unwrap();
                assert_eq!(json["textAvailable"], false, "{case}");
                assert_eq!(json["pdfOnly"], true, "{case}");
                assert_eq!(json["stale"], false, "{case}");
                assert!(json["readerError"].is_string(), "{case}");
            }
            // Its text is answered as a PDF-only build's: none.
            assert!(document(root, None).unwrap().is_none(), "{case}");
            assert!(
                document(root, Some(&built.build_id)).unwrap().is_none(),
                "{case}"
            );
            assert!(
                pdf(root, Some(&built.build_id)).unwrap().is_some(),
                "{case}"
            );
            assert!(passages(root, &built.build_id).unwrap().is_err(), "{case}");
        }

        // A record that reads again is text again.
        let project = project();
        let root = project.path();
        let sent = record("<html>Published text.</html>");
        let built = composed(root, &sent).unwrap();
        select(root, Some(&built.build_id)).unwrap();
        let path = record_path(root, &built.build_id);
        let intact = fs::read(&path).unwrap();
        fs::write(&path, b"{").unwrap();
        assert!(selected(root).unwrap().unwrap().pdf_only);
        fs::write(&path, &intact).unwrap();
        let described = selected(root).unwrap().unwrap();
        assert!(described.text_available && !described.pdf_only);
        assert_eq!(
            serde_json::to_value(document(root, None).unwrap().unwrap()).unwrap()["passages"],
            sent
        );
    }

    #[test]
    fn a_passages_record_in_the_earlier_markdown_format_is_pdf_only() {
        let project = project();
        let root = project.path();
        let revision = source_revision(root, "main.tex").unwrap();
        let dir = directory(root);
        files::private_dir(&dir).unwrap();

        let build_id = "a".repeat(64);
        let pdf_data = b"%PDF-1.7\nearlier format";
        fs::write(dir.join(format!("{build_id}.pdf")), pdf_data).unwrap();

        let base_bytes = serde_json::to_vec(&serde_json::json!({
            "format": "latexml",
            "source": "arxiv",
            "url": "https://arxiv.org/html/2401.00001",
            "document": "<html>Published text.</html>",
        }))
        .unwrap();
        let base_sha256 = digest(&base_bytes);
        fs::write(dir.join(format!("{base_sha256}.base.json")), &base_bytes).unwrap();

        let earlier = serde_json::json!({
            "buildId": build_id,
            "sourceRevision": revision,
            "baseSha256": base_sha256,
            "changes": [{
                "id": "0123456789abcdef",
                "markdown": "Earlier translated passage.",
                "operations": [{
                    "from": 0, "to": 0, "head": 0, "tail": 0, "cut": [0, 0],
                    "citations": {},
                    "labels": { "s1": "S1" },
                    "was": { "letters": 0, "start": "", "end": "" },
                    "shown": { "letters": 0, "start": "", "end": "" },
                }],
            }],
        });
        let passages_bytes = serde_json::to_vec(&earlier).unwrap();
        fs::write(
            dir.join(format!("{build_id}.passages.json")),
            &passages_bytes,
        )
        .unwrap();

        let stored = StoredBuild {
            build_id: build_id.clone(),
            built_at: crate::agent::now_iso(),
            source_revision: revision,
            annotations_revision: None,
            root_file: "main.tex".into(),
            source: "import".into(),
            pdf_sha256: digest(pdf_data),
            document_sha256: None,
            passages_sha256: Some(digest(&passages_bytes)),
            native_sha256: None,
            reader_error: None,
            reader_error_template: false,
        };
        publish(root, "latest.json", &stored).unwrap();
        publish(root, "selected.json", &stored).unwrap();

        let shown = selected(root).unwrap().unwrap();
        assert_eq!(shown.build_id, build_id);
        assert!(!shown.text_available);
        assert!(shown.pdf_only);
        assert!(shown.reader_error.is_some());
        assert!(document(root, None).unwrap().is_none());
        assert!(document(root, Some(&build_id)).unwrap().is_none());
        assert!(pdf(root, None).unwrap().is_some());
        assert!(passages(root, &build_id).unwrap().is_err());
    }

    #[test]
    fn a_passages_record_with_latex_macros_footnotes_and_label_texts_round_trips() {
        let project = project();
        let root = project.path();
        let sent = serde_json::json!({
            "base": {
                "format": "latexml",
                "source": "arxiv",
                "url": "https://arxiv.org/html/2401.00001",
                "fullTextId": "ft-1",
                "license": "CC BY 4.0",
                "document": "<html>Published text.</html>",
            },
            "changes": [{
                "id": "0123456789abcdef",
                "macros": {
                    "R": { "args": 0, "body": "\\mathbb{R}" },
                    "norm": { "args": 1, "body": "\\|#1\\|" },
                },
                "operations": [{
                    "from": 1, "to": 2, "head": 0, "tail": 3,
                    "latex": "See \\cref{sec:intro} and \\cite{Horsman_2012} over $\\R$.\\footnote{Note.}",
                    "citations": {
                        "Horsman_2012": { "target": "bib.bib1", "text": "[1]" },
                    },
                    "labels": {
                        "cref:sec:intro": { "target": "S1", "text": "Section 1" },
                    },
                    "footnotes": [
                        { "id": "fn1", "label": "1" },
                    ],
                    "headings": [
                        { "id": "S1", "label": "1", "level": 2 },
                        { "level": 3 },
                    ],
                    "equations": [
                        { "id": "eq1", "label": "(1)" },
                        { "label": "(2)" },
                    ],
                    "was": { "letters": 12, "start": "Introduction", "end": "Introduction" },
                    "shown": { "letters": 18, "start": "See Section 1", "end": "over R." },
                }],
            }],
        });
        let saved = composed(root, &sent).unwrap();
        select(root, Some(&saved.build_id)).unwrap();
        let read = serde_json::to_value(document(root, None).unwrap().unwrap()).unwrap();
        assert_eq!(read["passages"], sent);
        let by_id =
            serde_json::to_value(document(root, Some(&saved.build_id)).unwrap().unwrap()).unwrap();
        assert_eq!(by_id["passages"], sent);
        let stored = passages(root, &saved.build_id).unwrap().unwrap().unwrap();
        assert_eq!(serde_json::to_value(stored).unwrap(), sent);
    }

    #[test]
    fn a_passages_record_over_any_new_limit_or_mixed_edit_and_heading_is_refused() {
        let refused = |case: &str, value: serde_json::Value| {
            let parsed: reader_passages::Passages = serde_json::from_value(value)
                .unwrap_or_else(|error| panic!("{case} failed to deserialize: {error}"));
            assert!(
                reader_passages::validate(&parsed).is_err(),
                "{case} was accepted"
            );
        };

        // Empty operations (edit and explanation).
        let mut empty_edit_ops = record("<html>Published text.</html>");
        empty_edit_ops["changes"][0]["operations"] = serde_json::json!([]);
        refused("edit with empty operations", empty_edit_ops);

        let mut empty_expl_ops = explanation_record("<html>Published text.</html>");
        empty_expl_ops["changes"][0]["operations"] = serde_json::json!([]);
        refused("explanation with empty operations", empty_expl_ops);

        // Macros limits: > 1024 entries, empty name, name > 64 bytes, non-ASCII-alphabetic names, args > 9, body > 400.
        let mut too_many_macros = record("<html>Published text.</html>");
        too_many_macros["changes"][0]["macros"] = (0..1025)
            .map(|i| {
                (
                    macro_name(i, 6),
                    serde_json::json!({ "args": 0, "body": "x" }),
                )
            })
            .collect::<serde_json::Map<_, _>>()
            .into();
        refused("more than 1,024 macros", too_many_macros);

        for (case, bad_name) in [
            ("empty macro name", String::new()),
            ("macro name over 64 bytes", "a".repeat(65)),
            ("macro name with digit", "foo1".into()),
            ("macro name with underscore", "foo_bar".into()),
            ("macro name with non-ASCII letter", "café".into()),
        ] {
            let mut bad = record("<html>Published text.</html>");
            bad["changes"][0]["macros"] =
                serde_json::json!({ bad_name: { "args": 0, "body": "x" } });
            refused(case, bad);
        }

        let mut too_many_args = record("<html>Published text.</html>");
        too_many_args["changes"][0]["macros"] =
            serde_json::json!({ "foo": { "args": 10, "body": "x" } });
        refused("macro args over 9", too_many_args);

        let mut long_macro_body = record("<html>Published text.</html>");
        long_macro_body["changes"][0]["macros"] =
            serde_json::json!({ "foo": { "args": 0, "body": "b".repeat(401) } });
        refused("macro body over 400 bytes", long_macro_body);

        // Edit rules: latex sum > 400_000, markdown: Some(...), latex: None, latex: Some(""), to < from.
        let mut sum_latex_over = record("<html>Published text.</html>");
        let mut op_a = sum_latex_over["changes"][0]["operations"][0].clone();
        op_a["latex"] = "a".repeat(200_001).into();
        let mut op_b = op_a.clone();
        op_b["from"] = 1.into();
        op_b["to"] = 1.into();
        sum_latex_over["changes"][0]["operations"] = serde_json::json!([op_a, op_b]);
        refused("sum of op.latex over 400,000 bytes", sum_latex_over);

        let mut single_latex_over = record("<html>Published text.</html>");
        single_latex_over["changes"][0]["operations"][0]["latex"] = "a".repeat(400_001).into();
        refused("single op.latex over 400,000 bytes", single_latex_over);

        let mut edit_with_markdown = record("<html>Published text.</html>");
        edit_with_markdown["changes"][0]["markdown"] = "Unexpected Markdown.".into();
        refused("edit with markdown", edit_with_markdown);

        let mut edit_without_latex = record("<html>Published text.</html>");
        edit_without_latex["changes"][0]["operations"][0]
            .as_object_mut()
            .unwrap()
            .remove("latex");
        refused("edit operation without latex", edit_without_latex);

        let mut edit_empty_latex = record("<html>Published text.</html>");
        edit_empty_latex["changes"][0]["operations"][0]["latex"] = "".into();
        refused("edit operation with empty latex", edit_empty_latex);

        let mut edit_to_before_from = record("<html>Published text.</html>");
        edit_to_before_from["changes"][0]["operations"][0]["from"] = 2.into();
        edit_to_before_from["changes"][0]["operations"][0]["to"] = 1.into();
        refused("edit operation with to < from", edit_to_before_from);

        // Explanation rules: markdown None / empty / > 400_000, ops != 1, latex Some, to != from - 1,
        // head != 0, tail != 0, non-empty citations / labels, footnotes / headings / equations Some.
        let mut expl_no_markdown = explanation_record("<html>Published text.</html>");
        expl_no_markdown["changes"][0]
            .as_object_mut()
            .unwrap()
            .remove("markdown");
        refused("explanation without markdown", expl_no_markdown);

        let mut expl_empty_markdown = explanation_record("<html>Published text.</html>");
        expl_empty_markdown["changes"][0]["markdown"] = "".into();
        refused("explanation with empty markdown", expl_empty_markdown);

        let mut expl_two_ops = explanation_record("<html>Published text.</html>");
        let first_op = expl_two_ops["changes"][0]["operations"][0].clone();
        expl_two_ops["changes"][0]["operations"] = serde_json::json!([first_op.clone(), first_op]);
        refused("explanation with two operations", expl_two_ops);

        let mut expl_with_latex = explanation_record("<html>Published text.</html>");
        expl_with_latex["changes"][0]["operations"][0]["latex"] = "Unexpected LaTeX.".into();
        refused("explanation with latex", expl_with_latex);

        let mut expl_bad_to = explanation_record("<html>Published text.</html>");
        expl_bad_to["changes"][0]["operations"][0]["to"] = 1.into();
        refused("explanation with to != from - 1", expl_bad_to);

        let mut expl_nonzero_head = explanation_record("<html>Published text.</html>");
        expl_nonzero_head["changes"][0]["operations"][0]["head"] = 1.into();
        refused("explanation with nonzero head", expl_nonzero_head);

        let mut expl_nonzero_tail = explanation_record("<html>Published text.</html>");
        expl_nonzero_tail["changes"][0]["operations"][0]["tail"] = 1.into();
        refused("explanation with nonzero tail", expl_nonzero_tail);

        let mut expl_with_citations = explanation_record("<html>Published text.</html>");
        expl_with_citations["changes"][0]["operations"][0]["citations"] =
            serde_json::json!({ "k": { "target": "t", "text": "[1]" } });
        refused("explanation with citations", expl_with_citations);

        let mut expl_with_labels = explanation_record("<html>Published text.</html>");
        expl_with_labels["changes"][0]["operations"][0]["labels"] =
            serde_json::json!({ "ref:s1": { "target": "S1", "text": "1" } });
        refused("explanation with labels", expl_with_labels);

        for field in ["footnotes", "headings", "equations"] {
            let mut expl_with_meta = explanation_record("<html>Published text.</html>");
            expl_with_meta["changes"][0]["operations"][0][field] = serde_json::json!([]);
            refused(&format!("explanation with {field}"), expl_with_meta);
        }

        // Metadata Vec limits (> 256), HeadingMeta.level (0 or 7), and 512-byte string bounds.
        let mut too_many_footnotes = record("<html>Published text.</html>");
        too_many_footnotes["changes"][0]["operations"][0]["footnotes"] = (0..257)
            .map(|i| serde_json::json!({ "id": format!("fn{i}"), "label": "1" }))
            .collect::<Vec<_>>()
            .into();
        refused("more than 256 footnotes", too_many_footnotes);

        let mut long_footnote_id = record("<html>Published text.</html>");
        long_footnote_id["changes"][0]["operations"][0]["footnotes"] =
            serde_json::json!([{ "id": "f".repeat(513), "label": "1" }]);
        refused("footnote id over 512 bytes", long_footnote_id);

        let mut long_footnote_label = record("<html>Published text.</html>");
        long_footnote_label["changes"][0]["operations"][0]["footnotes"] =
            serde_json::json!([{ "id": "fn1", "label": "f".repeat(513) }]);
        refused("footnote label over 512 bytes", long_footnote_label);

        let mut too_many_headings = record("<html>Published text.</html>");
        too_many_headings["changes"][0]["operations"][0]["headings"] = (0..257)
            .map(|_| serde_json::json!({ "level": 2 }))
            .collect::<Vec<_>>()
            .into();
        refused("more than 256 headings", too_many_headings);

        for bad_level in [0u8, 7u8] {
            let mut bad_heading = record("<html>Published text.</html>");
            bad_heading["changes"][0]["operations"][0]["headings"] =
                serde_json::json!([{ "level": bad_level }]);
            refused(&format!("HeadingMeta.level == {bad_level}"), bad_heading);
        }

        let mut long_heading_id = record("<html>Published text.</html>");
        long_heading_id["changes"][0]["operations"][0]["headings"] =
            serde_json::json!([{ "id": "h".repeat(513), "level": 2 }]);
        refused("HeadingMeta id over 512 bytes", long_heading_id);

        let mut long_heading_label = record("<html>Published text.</html>");
        long_heading_label["changes"][0]["operations"][0]["headings"] =
            serde_json::json!([{ "label": "h".repeat(513), "level": 2 }]);
        refused("HeadingMeta label over 512 bytes", long_heading_label);

        let mut too_many_equations = record("<html>Published text.</html>");
        too_many_equations["changes"][0]["operations"][0]["equations"] = (0..257)
            .map(|i| serde_json::json!({ "label": format!("({i})") }))
            .collect::<Vec<_>>()
            .into();
        refused("more than 256 equations", too_many_equations);

        let mut long_equation_id = record("<html>Published text.</html>");
        long_equation_id["changes"][0]["operations"][0]["equations"] =
            serde_json::json!([{ "id": "e".repeat(513), "label": "(1)" }]);
        refused("EquationMeta id over 512 bytes", long_equation_id);

        let mut long_equation_label = record("<html>Published text.</html>");
        long_equation_label["changes"][0]["operations"][0]["equations"] =
            serde_json::json!([{ "label": "e".repeat(513) }]);
        refused("EquationMeta label over 512 bytes", long_equation_label);
    }

    #[test]
    fn compiling_keeps_native_text_until_the_reader_selects_the_preview() {
        for original_first in [true, false] {
            let project = project();
            let root = project.path();
            let revision = source_revision(root, "main.tex").unwrap();
            let native = serde_json::json!({
                "body": [{"t":"p","children":[{"t":"text","text":"My changes."}]}]
            });
            let saved = earlier::native(root, &"1".repeat(64), native.clone());
            select(root, Some(&saved.build_id)).unwrap();
            let before = saved_selection(root).unwrap();
            if original_first {
                original(root).unwrap();
            }
            let compile = || {
                persist(
                    root,
                    "main.tex",
                    &revision,
                    "import",
                    None,
                    &build(b"%PDF-1.7\ncompiled source"),
                    Text::Converted(rich_text()),
                )
                .unwrap()
            };
            let first = compile();
            if !original_first {
                original(root).unwrap();
            }
            before.check_build_target(root).unwrap();
            assert!(selected(root).unwrap().is_none());
            assert_eq!(latest(root).unwrap().unwrap().build_id, saved.build_id);
            assert_eq!(
                latest_compiled(root).unwrap().unwrap().build_id,
                first.build_id
            );
            let second = compile();
            assert!(pdf(root, Some(&first.build_id)).is_err());
            assert_eq!(
                latest_compiled(root).unwrap().unwrap().build_id,
                second.build_id
            );
            assert_eq!(latest(root).unwrap().unwrap().build_id, saved.build_id);
            let text = document(root, Some(&saved.build_id)).unwrap().unwrap();
            assert_eq!(serde_json::to_value(text).unwrap()["native"], native);
            select(root, Some(&saved.build_id)).unwrap();
            assert!(pdf(root, Some(&second.build_id)).unwrap().is_some());
            assert!(require_latest(root, Some(&second.build_id)).is_err());
            fs::write(root.join("main.tex"), "Newer source.").unwrap();
            assert!(select(root, Some(&second.build_id)).is_err());
            assert_eq!(latest(root).unwrap().unwrap().build_id, saved.build_id);
            assert_eq!(selected(root).unwrap().unwrap().build_id, saved.build_id);
            assert!(document(root, Some(&saved.build_id)).unwrap().is_some());
            fs::write(root.join("main.tex"), "Original source.").unwrap();
            select(root, Some(&second.build_id)).unwrap();
            require_latest(root, Some(&second.build_id)).unwrap();
            assert_eq!(selected(root).unwrap().unwrap().build_id, second.build_id);
            original(root).unwrap();
            assert_eq!(latest(root).unwrap().unwrap().build_id, second.build_id);
            fs::write(root.join("main.tex"), "Newer source.").unwrap();
            assert!(require_latest(root, Some(&second.build_id)).is_err());
        }
    }

    #[test]
    fn original_preserves_native_text_selected_before_the_preview_was_stored_separately() {
        let project = project();
        let root = project.path();
        let saved = earlier::native(
            root,
            &"1".repeat(64),
            serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Edit."}]}]}),
        );
        select(root, Some(&saved.build_id)).unwrap();
        let compiled = persist(
            root,
            "main.tex",
            &source_revision(root, "main.tex").unwrap(),
            "import",
            None,
            &build(b"%PDF-1.7\ncompiled source"),
            Text::Converted(refused("Unsupported template.")),
        )
        .unwrap();
        // Earlier clients stored the compilation in latest.json and the edit in selected.json.
        fs::rename(
            directory(root).join(PREVIEW),
            directory(root).join("latest.json"),
        )
        .unwrap();
        assert!(require_latest(root, Some(&compiled.build_id)).is_err());
        original(root).unwrap();
        assert_eq!(latest(root).unwrap().unwrap().build_id, saved.build_id);
        assert!(document(root, Some(&saved.build_id)).unwrap().is_some());
        assert_eq!(
            latest_compiled(root).unwrap().unwrap().build_id,
            compiled.build_id
        );
        assert!(pdf(root, Some(&compiled.build_id)).unwrap().is_some());
    }

    #[test]
    fn a_native_build_opens_without_a_pdf_attaches_one_and_refuses_pdf_only_blocks() {
        let project = project();
        let root = project.path();
        let rev = "1".repeat(64);
        let native_doc = serde_json::json!({
            "source": "editor",
            "sourceUrl": "papertok-editor://pending",
            "abstract": [{"t": "p", "children": [{"t": "text", "text": "Resumen."}]}],
            "body": [{"t": "p", "children": [{"t": "text", "text": "Texto completo."}]}],
            "references": [],
            "notes": [],
            "conversionErrors": 0
        });

        // Placeholders for text only the PDF has, in the body, the abstract or a list.
        let hidden = serde_json::json!({"t": "pdf-only", "passages": 1});
        for document in [
            serde_json::json!({"abstract": [], "body": [hidden]}),
            serde_json::json!({"abstract": [hidden], "body": [{"t": "p", "children": []}]}),
            serde_json::json!({
                "body": [{"t": "list", "ordered": false, "items": [], "itemBlocks": [[hidden]]}]
            }),
        ] {
            let saved = earlier::native(root, &rev, document);
            assert!(select(root, Some(&saved.build_id)).is_err());
        }

        let saved = earlier::native(root, &rev, native_doc.clone());
        assert_eq!(saved.source, "reader");
        assert_eq!(saved.root_file, READER_NATIVE_ROOT);
        assert!(saved.text_available);
        assert!(!saved.pdf_only);
        assert!(!saved.has_pdf);
        assert!(!saved.stale);
        assert!(awaiting_pdf(root, &saved.build_id).unwrap());

        let selected_meta = select(root, Some(&saved.build_id)).unwrap();
        assert_eq!(selected_meta.build_id, saved.build_id);
        assert!(!selected_meta.has_pdf);
        assert!(pdf(root, Some(&saved.build_id)).unwrap().is_none());

        let doc = serde_json::to_value(document(root, None).unwrap().unwrap()).unwrap();
        assert_eq!(doc["buildId"], saved.build_id);
        assert_eq!(doc["hasPdf"], false);
        assert_eq!(doc["native"], native_doc);
        assert!(
            saved_files(root, ".native.json").contains(&format!("{}.native.json", saved.build_id))
        );

        // Background hybrid LaTeX sync attaches a compiled PDF without replacing Reader-native text.
        let pdf_data = b"%PDF-1.7\nattached hybrid pdf\n";
        let updated = attach_pdf(root, &saved.build_id, pdf_data)
            .unwrap()
            .unwrap();
        assert!(updated.has_pdf);
        assert!(!updated.pdf_only);
        assert!(updated.text_available);
        assert!(!awaiting_pdf(root, &saved.build_id).unwrap());
        let fetched_pdf = pdf(root, Some(&saved.build_id)).unwrap().unwrap();
        assert_eq!(fetched_pdf.metadata.build_id, saved.build_id);
        assert!(fetched_pdf.metadata.has_pdf);
        assert_eq!(
            serde_json::to_value(document(root, None).unwrap().unwrap()).unwrap()["native"],
            native_doc
        );
    }
}
