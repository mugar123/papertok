use super::*;
use serde_json::{Map, Value};
use std::{collections::BTreeMap, io::Write, time::UNIX_EPOCH};

const MANIFEST: &str = "editor-library.json";
const MANIFEST_LIMIT: u64 = 16 * 1024 * 1024;
const PAPER_LIMIT: usize = 64 * 1024;
const ENTRY_LIMIT: usize = 2000;
const PENDING_LIMIT: usize = 64;
const INDEX_ERROR: &str = "The editor project index could not be read. Your source projects are intact. Restore editor-library.json from a backup, then sign out and back in.";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    paper: Option<Value>,
    updated_at: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    projects: BTreeMap<String, Record>,
}
impl Default for Manifest {
    fn default() -> Self {
        Self {
            schema_version: 1,
            projects: BTreeMap::new(),
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    paper_key: String,
    paper: Value,
    updated_at: String,
}
#[derive(Default)]
struct Cache {
    owner: Option<(String, u64)>,
    manifest: Option<Result<Manifest>>,
    pending: Vec<(String, Value)>,
    dirty: bool,
}
static CACHE: Mutex<Cache> = Mutex::new(Cache {
    owner: None,
    manifest: None,
    pending: Vec::new(),
    dirty: false,
});

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= 300
        && key.trim() == key
        && !key.chars().any(char::is_control)
}
fn text(value: &Value, limit: usize, required: bool) -> bool {
    value.as_str().is_some_and(|text| {
        text.chars().count() <= limit
            && !text.contains('\0')
            && (!required || !text.trim().is_empty())
    })
}
fn strings(value: &Value, count: usize, length: usize) -> bool {
    value.as_array().is_some_and(|items| {
        items.len() <= count && items.iter().all(|item| text(item, length, false))
    })
}
fn object<'a>(value: &'a Value, fields: &[&str]) -> Option<&'a Map<String, Value>> {
    value
        .as_object()
        .filter(|object| object.keys().all(|key| fields.contains(&key.as_str())))
}
fn author(value: &Value) -> bool {
    if value.is_string() {
        return text(value, 1000, true);
    }
    let Some(author) = object(value, &["name", "id", "orcid", "fullName", "affiliation"]) else {
        return false;
    };
    author
        .get("name")
        .is_some_and(|name| text(name, 1000, true))
        && author
            .values()
            .all(|value| value.is_null() || text(value, 2000, false))
}
fn topic(value: &Value) -> bool {
    let Some(topic) = object(
        value,
        &["id", "display_name", "subfield", "field", "domain"],
    ) else {
        return false;
    };
    topic.get("id").is_some_and(|id| text(id, 300, true))
        && topic.iter().all(|(key, value)| {
            if matches!(key.as_str(), "id" | "display_name") {
                return text(value, 300, false);
            }
            object(value, &["id", "display_name"]).is_some_and(|reference| {
                reference.get("id").is_some_and(|id| text(id, 300, true))
                    && reference
                        .get("display_name")
                        .is_some_and(|name| text(name, 300, true))
            })
        })
}
fn conference(value: &Value) -> bool {
    let Some(value) = object(value, &["id", "label", "year", "evidence"]) else {
        return false;
    };
    value.get("id").is_some_and(|id| text(id, 1000, true))
        && value
            .get("label")
            .is_some_and(|label| text(label, 1000, true))
        && value
            .get("evidence")
            .and_then(Value::as_str)
            .is_some_and(|evidence| matches!(evidence, "arxiv-comment" | "openreview"))
        && value
            .get("year")
            .is_none_or(|year| year.as_u64().is_some_and(|year| (1..=9999).contains(&year)))
}
fn open_copy(value: &Value) -> bool {
    let Some(copy) = object(value, &["accessSource", "hostType", "version"]) else {
        return false;
    };
    copy.get("accessSource")
        .is_some_and(|source| source == "unpaywall" || source == "crossref")
        && copy
            .get("hostType")
            .is_none_or(|host| host == "publisher" || host == "repository")
        && copy.get("version").is_none_or(|version| {
            matches!(
                version.as_str(),
                Some("submittedVersion" | "acceptedVersion" | "publishedVersion")
            )
        })
}
fn web_url(value: &Value) -> bool {
    let Some(value) = value.as_str() else {
        return false;
    };
    value.is_empty()
        || (value.len() <= 4096
            && Url::parse(value).is_ok_and(|url| {
                matches!(url.scheme(), "https" | "http")
                    && url.username().is_empty()
                    && url.password().is_none()
            }))
}
use reqwest::Url;
fn validate_paper(value: &Value) -> Result<()> {
    let Some(paper) = value.as_object() else {
        return Err("The editor library needs a serialized paper record.".into());
    };
    if serde_json::to_vec(value).map_err(|e| e.to_string())?.len() > PAPER_LIMIT
        || !paper.get("id").is_some_and(|id| text(id, 2048, true))
        || !paper
            .get("title")
            .is_some_and(|title| text(title, 4096, true))
        || !paper
            .get("authors")
            .and_then(Value::as_array)
            .is_some_and(|authors| authors.len() <= 20 && authors.iter().all(author))
    {
        return Err(
            "The editor paper needs an id, title and up to 20 authors within 64 KB.".into(),
        );
    }
    for (field, value) in paper {
        let valid = match field.as_str() {
            "id" | "title" | "authors" => true,
            "summary" => text(value, 4000, false),
            "primaryCategory" => text(value, 300, false),
            "categories" => strings(value, 20, 300),
            "primaryTopic" => topic(value),
            "classificationVersion" => value.as_u64() == Some(1),
            "institutions" => value.as_array().is_some_and(|items| {
                items.len() <= 100
                    && items.iter().all(|item| {
                        object(item, &["id", "ror", "displayName", "display_name"]).is_some_and(
                            |fields| {
                                fields
                                    .values()
                                    .all(|value| value.is_null() || text(value, 2000, false))
                            },
                        )
                    })
            }),
            "acceptedConference" => conference(value),
            "studyType" => value.as_str().is_some_and(|v| {
                matches!(
                    v,
                    "practice-guideline"
                        | "meta-analysis"
                        | "systematic-review"
                        | "randomized-controlled-trial"
                )
            }),
            "trialRegistration" => value.as_str().is_some_and(|v| {
                v.len() == 11
                    && v.starts_with("NCT")
                    && v[3..].bytes().all(|byte| byte.is_ascii_digit())
            }),
            "trialRegistrationSource" => value == "pubmed-secondary-source",
            "abstractSource" => value
                .as_str()
                .is_some_and(|v| matches!(v, "crossref" | "semanticscholar")),
            "publicationStatus" => value
                .as_str()
                .is_some_and(|v| matches!(v, "preprint" | "published" | "accepted" | "retracted")),
            "language" => value.as_str().is_some_and(|tag| {
                let mut parts = tag.split('-');
                tag.len() <= 64
                    && parts.next().is_some_and(|part| {
                        (2..=8).contains(&part.len())
                            && part.bytes().all(|c| c.is_ascii_alphabetic())
                    })
                    && parts.all(|part| {
                        (1..=8).contains(&part.len())
                            && part.bytes().all(|c| c.is_ascii_alphanumeric())
                    })
            }),
            "workingPaper" | "openAccess" => value.is_boolean(),
            "openCopy" => open_copy(value),
            "peerReviewed" | "citationCountKnown" => value.is_null() || value.is_boolean(),
            "citationCount" | "corpusUpdatedAt" => {
                value.is_null() || value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
            }
            "year" => {
                value.is_null()
                    || value
                        .as_u64()
                        .is_some_and(|year| (1..=9999).contains(&year))
            }
            "pdfUrl" | "landingPageUrl" => web_url(value),
            "published" | "arxivId" | "doi" | "journal" | "venueId" | "sourceName" | "pmid"
            | "openReviewId" | "publicationType" => text(value, 2048, false),
            _ => false,
        };
        if !valid {
            return Err(format!(
                "The editor paper has an invalid or unsupported {field} field."
            ));
        }
    }
    Ok(())
}
fn valid_time(time: &str) -> bool {
    time.len() == 24
        && time.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            10 => byte == b'T',
            13 | 16 => byte == b':',
            19 => byte == b'.',
            23 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
}
fn load(folder: &Path) -> Result<Manifest> {
    let path = folder.join(MANIFEST);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Manifest::default())
        }
        Err(_) => return Err(INDEX_ERROR.into()),
    };
    if !metadata.file_type().is_file() {
        return Err(INDEX_ERROR.into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&files::read_bytes(&path, MANIFEST_LIMIT).map_err(|_| INDEX_ERROR)?)
            .map_err(|_| INDEX_ERROR)?;
    if manifest.schema_version != 1 || manifest.projects.len() > ENTRY_LIMIT {
        return Err(INDEX_ERROR.into());
    }
    for (key, record) in &manifest.projects {
        if !valid_key(key)
            || !valid_time(&record.updated_at)
            || record
                .paper
                .as_ref()
                .is_some_and(|paper| validate_paper(paper).is_err())
        {
            return Err(INDEX_ERROR.into());
        }
    }
    Ok(manifest)
}
fn save(folder: &Path, manifest: &Manifest) -> Result<()> {
    let bytes = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MANIFEST_LIMIT || manifest.projects.len() > ENTRY_LIMIT {
        return Err("The editor project index exceeds 2,000 projects or 16 MB. Existing sources are intact.".into());
    }
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let temporary = folder.join(format!(".editor-library-{}.tmp", digest(&random)));
    let result = (|| {
        let mut file = platform::new_private_file()
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .and_then(|_| fs::rename(&temporary, folder.join(MANIFEST)))
            .map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|error| format!("Your source is saved, but the editor project index could not be updated: {error}. Retry the project list."))
}
impl Cache {
    fn ensure(
        &mut self,
        uid: &str,
        generation: u64,
        read: impl FnOnce() -> Result<Manifest>,
    ) -> Result<()> {
        if self
            .owner
            .as_ref()
            .is_none_or(|(owner, epoch)| owner != uid || *epoch != generation)
        {
            *self = Self {
                owner: Some((uid.into(), generation)),
                ..Self::default()
            };
        }
        if self.manifest.is_none() {
            self.manifest = Some(read());
        }
        self.manifest
            .as_ref()
            .ok_or(INDEX_ERROR)?
            .as_ref()
            .map(|_| ())
            .map_err(Clone::clone)
    }
    fn document(&mut self) -> Result<&mut Manifest> {
        self.manifest
            .as_mut()
            .ok_or(INDEX_ERROR)?
            .as_mut()
            .map_err(|error| error.clone())
    }
    fn flush(&mut self, folder: &Path) -> Result<()> {
        if self.dirty {
            save(folder, self.document()?)?;
            self.dirty = false;
        }
        Ok(())
    }
    fn remember(&mut self, key: &str, paper: Value, existing_time: Option<String>) -> Result<bool> {
        let previous = self.document()?.projects.get(key).cloned();
        if let Some(record) = previous {
            if record.paper.as_ref() == Some(&paper) {
                return Ok(false);
            }
            self.document()?.projects.insert(
                key.into(),
                Record {
                    paper: Some(paper),
                    ..record
                },
            );
            self.dirty = true;
            return Ok(true);
        }
        if let Some(updated_at) = existing_time {
            self.document()?.projects.insert(
                key.into(),
                Record {
                    paper: Some(paper),
                    updated_at,
                },
            );
            self.dirty = true;
            return Ok(true);
        }
        self.pending.retain(|(pending, _)| pending != key);
        if self.pending.len() == PENDING_LIMIT {
            self.pending.remove(0);
        }
        self.pending.push((key.into(), paper));
        Ok(false)
    }
    fn activity(&mut self, key: &str, time: String) -> Result<()> {
        let paper = self
            .pending
            .iter()
            .position(|(pending, _)| pending == key)
            .map(|position| self.pending.remove(position).1);
        let record = self
            .document()?
            .projects
            .entry(key.into())
            .or_insert_with(|| Record {
                paper: None,
                updated_at: time.clone(),
            });
        if let Some(paper) = paper {
            record.paper = Some(paper);
        }
        record.updated_at = time;
        self.dirty = true;
        Ok(())
    }
    fn remove(&mut self, key: &str) -> Result<()> {
        if let Some(record) = self.document()?.projects.remove(key) {
            self.dirty = true;
            // Undo can leave the paper open for a new edit in the same session.
            if let Some(paper) = record.paper {
                self.remember(key, paper, None)?;
            }
        }
        Ok(())
    }
    fn entries(&mut self) -> Result<Vec<Entry>> {
        let mut entries = self
            .document()?
            .projects
            .iter()
            .filter_map(|(paper_key, record)| {
                record.paper.clone().map(|paper| Entry {
                    paper_key: paper_key.clone(),
                    paper,
                    updated_at: record.updated_at.clone(),
                })
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.paper_key.cmp(&right.paper_key))
        });
        Ok(entries)
    }
}
fn cache() -> Result<MutexGuard<'static, Cache>> {
    CACHE
        .lock()
        .map_err(|_| "The editor project list is unavailable. Restart PaperTok.".into())
}
pub(super) fn invalidate() {
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Cache::default();
    }
}
fn announce(app: &AppHandle, uid: &str) {
    let _ = app.emit("editor-library-changed", serde_json::json!({"uid":uid}));
}
pub(super) fn preload(app: AppHandle, lease: Session) {
    tokio::task::spawn_blocking(move || {
        let result = (|| {
            let folder = account(&app, &lease.uid)?;
            lease.commit(|| cache()?.ensure(&lease.uid, lease.generation, || load(&folder)))
        })();
        if result.is_err() {
            announce(&app, &lease.uid);
        }
    });
}
fn project_time(folder: &Path, paper_key: &str) -> Result<Option<String>> {
    let root = folder.join(digest(paper_key.as_bytes()));
    if !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    for path in [&root, &root.join(".research")] {
        if !fs::symlink_metadata(path)
            .map_err(|e| e.to_string())?
            .file_type()
            .is_dir()
        {
            return Err("The editor source folder is invalid.".into());
        }
    }
    if !super::has_source_project(&root) {
        let Some(build) = reader::latest(&root)?.filter(|build| build.source == "reader") else {
            return Ok(None);
        };
        if !valid_time(&build.built_at) {
            return Err("The saved Reader version has an invalid date.".into());
        }
        return Ok(Some(build.built_at));
    }
    let metadata = fs::symlink_metadata(root.join(".research/papertok-source")).map_err(|_| {
        "The editor source record is missing. Import or restore the project before listing it."
    })?;
    if !metadata.file_type().is_file() {
        return Err("The editor source record is invalid.".into());
    }
    let seconds = metadata
        .modified()
        .map_err(|e| e.to_string())?
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs();
    let time = crate::agent::iso_from_unix(
        i64::try_from(seconds).map_err(|_| "The source date is invalid.")?,
    )
    .ok_or("The source date is invalid.")?;
    Ok(Some(format!("{}.000Z", time.trim_end_matches('Z'))))
}
pub(super) fn remember(
    app: &AppHandle,
    lease: &Session,
    paper_key: &str,
    paper: Value,
) -> Result<()> {
    if !valid_key(paper_key) {
        return Err("The editor paper key is invalid.".into());
    }
    validate_paper(&paper)?;
    let _guard = lease.lock()?;
    let folder = account(app, &lease.uid)?;
    let existing = project_time(&folder, paper_key)?;
    lease.commit(|| {
        let mut cache = cache()?;
        cache.ensure(&lease.uid, lease.generation, || load(&folder))?;
        let changed = cache.remember(paper_key, paper, existing)?;
        cache.flush(&folder)?;
        if changed {
            announce(app, &lease.uid);
        }
        Ok(())
    })
}
/// What the library knows of a paper, including one opened but not edited yet.
pub(super) fn paper(app: &AppHandle, lease: &Session, paper_key: &str) -> Result<Option<Value>> {
    let folder = account(app, &lease.uid)?;
    lease.commit(|| {
        let mut cache = cache()?;
        cache.ensure(&lease.uid, lease.generation, || load(&folder))?;
        let saved = cache
            .document()?
            .projects
            .get(paper_key)
            .and_then(|record| record.paper.clone());
        Ok(saved.or_else(|| {
            let pending = cache.pending.iter().find(|(key, _)| key == paper_key);
            pending.map(|(_, paper)| paper.clone())
        }))
    })
}
pub(super) fn projects(app: &AppHandle, lease: &Session) -> Result<Vec<Entry>> {
    let folder = account(app, &lease.uid)?;
    lease.commit(|| {
        let mut cache = cache()?;
        cache.ensure(&lease.uid, lease.generation, || load(&folder))?;
        cache.flush(&folder)?;
        cache.entries()
    })
}
fn activity(app: &AppHandle, lease: &Session, paper_key: &str, remove: bool) -> Result<()> {
    if !valid_key(paper_key) {
        return Err("The editor paper key is invalid.".into());
    }
    let folder = account(app, &lease.uid)?;
    lease.commit(|| {
        let mut cache = cache()?;
        cache.ensure(&lease.uid, lease.generation, || load(&folder))?;
        if remove {
            cache.remove(paper_key)?;
        } else {
            cache.activity(paper_key, crate::agent::now_iso())?;
        }
        let result = cache.flush(&folder);
        announce(app, &lease.uid);
        result
    })
}
// The edit has already succeeded here. Index failures remain visible
// through the project list; they must not turn a saved draft into an "unsaved" one.
pub(super) fn record_activity(app: &AppHandle, lease: &Session, paper_key: &str) {
    if activity(app, lease, paper_key, false).is_err() {
        announce(app, &lease.uid);
    }
}
pub(super) fn remove_empty_project(app: &AppHandle, lease: &Session, paper_key: &str) {
    if activity(app, lease, paper_key, true).is_err() {
        announce(app, &lease.uid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn paper(id: &str) -> Value {
        serde_json::json!({"id":id,"title":"Paper with original evidence","authors":[{"name":"Author"}],"classificationVersion":1,"primaryCategory":"cs.LG","categories":["cs.LG"],"summary":"Original abstract.","published":"2023-12-01","year":2023,"arxivId":"2312.00752","doi":"","journal":"","venueId":"","sourceName":"","pdfUrl":"https://arxiv.org/pdf/2312.00752","landingPageUrl":"https://arxiv.org/abs/2312.00752","peerReviewed":false,"publicationStatus":"preprint","citationCount":0,"citationCountKnown":false})
    }
    fn initialized() -> Cache {
        let mut cache = Cache::default();
        cache
            .ensure("user-a", 1, || Ok(Manifest::default()))
            .unwrap();
        cache
    }
    #[test]
    fn pending_metadata_is_memory_only_until_source_activity() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let mut cache = initialized();
        assert!(!cache.remember("paper", paper("id"), None).unwrap());
        cache.flush(folder.path()).unwrap();
        assert!(cache.entries().unwrap().is_empty());
        assert!(!folder.path().join(MANIFEST).exists());
        cache
            .activity("paper", "2026-12-02T10:00:00.000Z".into())
            .unwrap();
        cache.flush(folder.path()).unwrap();
        assert_eq!(
            load(folder.path()).unwrap().projects["paper"].paper,
            Some(paper("id"))
        );
        assert_eq!(cache.entries().unwrap().len(), 1);
    }
    #[test]
    fn account_and_generation_changes_clear_pending_and_cached_entries() {
        let mut cache = initialized();
        cache.remember("pending", paper("id"), None).unwrap();
        cache
            .activity("saved", "2026-12-02T10:00:00.000Z".into())
            .unwrap();
        cache
            .ensure("user-b", 2, || Ok(Manifest::default()))
            .unwrap();
        assert!(cache.pending.is_empty());
        assert!(cache.entries().unwrap().is_empty());
        cache.remember("pending-b", paper("id"), None).unwrap();
        cache
            .ensure("user-b", 3, || Ok(Manifest::default()))
            .unwrap();
        assert!(cache.pending.is_empty());
    }
    #[test]
    fn cached_listing_does_not_reload_or_touch_project_assets() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let mut manifest = Manifest::default();
        manifest.projects.insert(
            "paper".into(),
            Record {
                paper: Some(paper("id")),
                updated_at: "2026-12-02T10:00:00.000Z".into(),
            },
        );
        save(folder.path(), &manifest).unwrap();
        let source_folder = folder.path().join(digest(b"paper"));
        fs::create_dir(&source_folder).unwrap();
        platform::symlink(
            "/unavailable/private/asset",
            source_folder.join("figure.pdf"),
        )
        .unwrap();
        let reads = std::cell::Cell::new(0);
        let mut cache = Cache::default();
        for _ in 0..20 {
            cache
                .ensure("user-a", 1, || {
                    reads.set(reads.get() + 1);
                    load(folder.path())
                })
                .unwrap();
            assert_eq!(cache.entries().unwrap()[0].paper["peerReviewed"], false);
        }
        assert_eq!(reads.get(), 1);
    }
    #[test]
    fn metadata_refresh_and_read_open_do_not_change_activity_order() {
        let mut cache = initialized();
        cache
            .remember(
                "old",
                paper("old-id"),
                Some("2026-12-01T10:00:00.000Z".into()),
            )
            .unwrap();
        cache
            .remember(
                "new",
                paper("new-id"),
                Some("2026-12-02T10:00:00.000Z".into()),
            )
            .unwrap();
        let mut revised = paper("old-id");
        revised["title"] = "Updated metadata".into();
        cache
            .remember("old", revised, Some("2026-12-03T10:00:00.000Z".into()))
            .unwrap();
        assert_eq!(
            cache
                .entries()
                .unwrap()
                .iter()
                .map(|entry| entry.paper_key.as_str())
                .collect::<Vec<_>>(),
            ["new", "old"]
        );
        cache
            .activity("old", "2026-12-04T10:00:00.000Z".into())
            .unwrap();
        assert_eq!(cache.entries().unwrap()[0].paper_key, "old");
    }
    #[test]
    fn project_access_evidence_is_bounded_and_survives_reload() {
        use serde_json::json;
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let mut data = paper("id");
        data["language"] = "fr-CA".into();
        data["workingPaper"] = true.into();
        data["openAccess"] = false.into();
        data["openCopy"] = json!({
            "accessSource": "unpaywall", "hostType": "repository", "version": "submittedVersion"
        });
        let mut cache = initialized();
        cache
            .remember(
                "paper",
                data.clone(),
                Some("2026-12-02T10:00:00.000Z".into()),
            )
            .unwrap();
        cache.flush(folder.path()).unwrap();
        let manifest = load(folder.path()).unwrap();
        assert_eq!(manifest.projects["paper"].paper.as_ref(), Some(&data));
        for (field, invalid) in [
            ("language", json!("https://example.test/")),
            ("workingPaper", json!("true")),
            ("openAccess", json!(1)),
        ] {
            let mut record = data.clone();
            record[field] = invalid;
            assert!(validate_paper(&record).is_err());
        }
        for invalid in [
            json!({"hostType":"publisher"}),
            json!({"accessSource":"unknown"}),
            json!({"accessSource":"unpaywall","version":"draft"}),
            json!({"accessSource":"unpaywall","hostType":"private"}),
            json!({"accessSource":"unpaywall","url":"https://example.test/"}),
        ] {
            data["openCopy"] = invalid;
            assert!(validate_paper(&data).is_err());
        }
    }
    #[test]
    fn malformed_or_oversized_records_and_corrupt_index_are_explicit_errors() {
        let mut data = paper("id");
        data["sources"] = serde_json::json!({"primary":"fake"});
        assert!(validate_paper(&data).is_err());
        let mut data = paper("id");
        data["pdfUrl"] = "file:///private/secret".into();
        assert!(validate_paper(&data).is_err());
        let mut data = paper("id");
        data["authors"] = serde_json::json!([{"id":"missing-name"}]);
        assert!(validate_paper(&data).is_err());
        let mut data = paper("id");
        data["summary"] = "x".repeat(65_537).into();
        assert!(validate_paper(&data).is_err());
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        fs::write(folder.path().join(MANIFEST), "{broken").unwrap();
        assert!(load(folder.path())
            .err()
            .unwrap()
            .contains("source projects are intact"));
        assert_eq!(
            fs::read_to_string(folder.path().join(MANIFEST)).unwrap(),
            "{broken"
        );
    }
    #[test]
    fn created_before_metadata_is_listed_only_after_registration() {
        let mut cache = initialized();
        cache
            .activity("paper", "2026-12-02T10:00:00.000Z".into())
            .unwrap();
        assert!(cache.entries().unwrap().is_empty());
        cache
            .remember("paper", paper("different-provider-id"), None)
            .unwrap();
        let entries = cache.entries().unwrap();
        assert_eq!(entries[0].updated_at, "2026-12-02T10:00:00.000Z");
        assert_eq!(entries[0].paper["id"], "different-provider-id");
    }
    #[test]
    fn undoing_the_only_edit_hides_the_project_and_keeps_metadata_for_the_next_edit() {
        let folder = source::Staging::new(&std::env::temp_dir()).unwrap();
        let mut cache = initialized();
        cache.remember("paper", paper("id"), None).unwrap();
        cache
            .activity("paper", "2026-12-01T10:00:00.000Z".into())
            .unwrap();
        cache.flush(folder.path()).unwrap();
        assert_eq!(load(folder.path()).unwrap().projects.len(), 1);
        cache.remove("paper").unwrap();
        cache.flush(folder.path()).unwrap();
        assert!(load(folder.path()).unwrap().projects.is_empty());
        cache
            .activity("paper", "2026-12-02T10:00:00.000Z".into())
            .unwrap();
        assert_eq!(cache.entries().unwrap()[0].paper, paper("id"));
    }
    #[test]
    fn a_saved_reader_version_can_join_the_library_after_a_restart_without_latex() {
        let account = source::Staging::new(&std::env::temp_dir()).unwrap();
        let root = account.path().join(digest(b"pmc-paper"));
        fs::create_dir_all(root.join(".research/papertok-reader")).unwrap();
        assert_eq!(project_time(account.path(), "pmc-paper").unwrap(), None);
        let saved = reader::persist_native(
            &root,
            &"a".repeat(64),
            serde_json::json!({"body":[{"t":"p","children":[{"t":"text","text":"Saved."}]}]}),
        )
        .unwrap();
        reader::select(&root, Some(&saved.build_id)).unwrap();
        reader::original(&root).unwrap();
        let mut cache = initialized();
        let existing = project_time(account.path(), "pmc-paper").unwrap();
        cache.remember("pmc-paper", paper("id"), existing).unwrap();
        cache.flush(account.path()).unwrap();
        let record = &load(account.path()).unwrap().projects["pmc-paper"];
        assert_eq!(record.updated_at, saved.built_at);
        assert_eq!(record.paper, Some(paper("id")));
        assert!(!has_source_project(&root));
    }
}
