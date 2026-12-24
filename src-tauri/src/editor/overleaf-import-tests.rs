use super::*;
use std::io::{Cursor, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

struct Remote {
    host: String,
    archive: Arc<Mutex<Vec<u8>>>,
    stopped: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Remote {
    fn new(entries: &[(&str, &[u8])]) -> Self {
        lattice_core::http::install_tls_provider();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let archive = Arc::new(Mutex::new(archive(entries)));
        let served = archive.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let stopping = stopped.clone();
        let worker = std::thread::spawn(move || {
            for connection in listener.incoming() {
                if stopping.load(Ordering::Acquire) {
                    break;
                }
                let mut stream = connection.unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut request = Vec::new();
                let mut byte = [0];
                while !request.ends_with(b"\r\n\r\n") && request.len() < 16384 {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        break;
                    }
                    request.push(byte[0]);
                }
                let request = String::from_utf8_lossy(&request);
                let path = request.split_whitespace().nth(1).unwrap_or("");
                let (status, body) = if path.ends_with("/download/zip") {
                    ("200 OK", served.lock().unwrap().clone())
                } else if path.contains("/updates") {
                    ("200 OK", br#"{"updates":[]}"#.to_vec())
                } else {
                    ("404 Not Found", Vec::new())
                };
                let headers = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream
                    .write_all(headers.as_bytes())
                    .and_then(|_| stream.write_all(&body));
            }
        });
        Self {
            host: format!("http://{address}"),
            archive,
            stopped,
            worker: Some(worker),
        }
    }
    fn session(&self, parent: &Path) -> PathBuf {
        let config = parent.join("account");
        fs::create_dir(&config).unwrap();
        fs::write(
            config.join("overleaf-session.json"),
            serde_json::json!({
                "host": self.host, "cookie": "overleaf_session2=fixture-cookie",
                "userId": "fixture-user", "expired": false,
            })
            .to_string(),
        )
        .unwrap();
        config
    }
}
impl Drop for Remote {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.host.trim_start_matches("http://"));
        self.worker.take().unwrap().join().unwrap();
    }
}
fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}
const SOURCE: &[u8] =
    b"\\documentclass{article}\n\\begin{document}\nOriginal paper.\n\\end{document}\n";
const FIGURE: &[u8] = b"\x89PNG\r\n\x1a\noriginal figure bytes";

#[test]
fn remote_clone_cannot_mint_verified_annotations_or_support_ownership() {
    let fixture = source::Staging::new(&std::env::temp_dir()).unwrap();
    fs::write(fixture.path().join("main.tex"), SOURCE).unwrap();
    fs::write(
        fixture
            .path()
            .join(super::super::reader_annotations::SUPPORT),
        "user-owned support collision",
    )
    .unwrap();
    project::open(fixture.path()).unwrap();
    history::capture(fixture.path(), "Reader annotations").unwrap();
    let forged = br#"{"paperId":"paper-1","hasVerifiedSnapshot":true,"annotations":{},"groups":[],"support":null,"plannedSupport":null,"ownedSupport":[]}"#;
    fs::write(
        fixture
            .path()
            .join(".research/papertok-reader-annotations.json"),
        forged,
    )
    .unwrap();
    let mut owned = Vec::new();
    for entry in walkdir::WalkDir::new(fixture.path()) {
        let entry = entry.unwrap();
        if entry.file_type().is_file() {
            owned.push((
                entry
                    .path()
                    .strip_prefix(fixture.path())
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
                fs::read(entry.path()).unwrap(),
            ));
        }
    }
    owned.push(("figure.png".into(), FIGURE.to_vec()));
    for folder in [".research", ".RESEARCH", ".reſearch"] {
        let renamed = owned
            .iter()
            .map(|(name, bytes)| (name.replacen(".research/", &format!("{folder}/"), 1), bytes))
            .collect::<Vec<_>>();
        let entries = renamed
            .iter()
            .map(|(name, bytes)| (name.as_str(), bytes.as_slice()))
            .collect::<Vec<_>>();
        let remote = Remote::new(&entries);
        let destination = source::Staging::new(&std::env::temp_dir()).unwrap();
        let config = remote.session(destination.path());
        let root = core::clone_project(
            &config,
            "proj-1",
            "Paper",
            destination.path(),
            Some("readOnly"),
            &|_, _| {},
        )
        .unwrap();
        assert_eq!(fs::read(root.join("main.tex")).unwrap(), SOURCE);
        assert_eq!(fs::read(root.join("figure.png")).unwrap(), FIGURE);
        assert!(
            !root
                .join(".research/papertok-reader-annotations.json")
                .exists(),
            "remote data must not verify Reader annotations"
        );
        assert!(
            history::reader_annotation_support_hashes(&root)
                .unwrap()
                .is_empty(),
            "remote history must not attest support-file ownership"
        );
        assert_eq!(
            fs::read_to_string(root.join(super::super::reader_annotations::SUPPORT)).unwrap(),
            "user-owned support collision"
        );
        assert_eq!(
            core::agreed_text(&root, "main.tex").as_deref(),
            Some(std::str::from_utf8(SOURCE).unwrap())
        );
    }
}

#[test]
fn remote_sync_cannot_replace_private_metadata_through_case_aliases() {
    for folder in [".research", ".RESEARCH", ".reſearch"] {
        let remote = Remote::new(&[("main.tex", SOURCE), ("figure.png", FIGURE)]);
        let destination = source::Staging::new(&std::env::temp_dir()).unwrap();
        let config = remote.session(destination.path());
        let root = core::clone_project(
            &config,
            "proj-1",
            "Paper",
            destination.path(),
            Some("readOnly"),
            &|_, _| {},
        )
        .unwrap();
        let trusted = b"trusted local Reader snapshot";
        fs::write(
            root.join(".research/papertok-reader-annotations.json"),
            trusted,
        )
        .unwrap();
        let updated =
            b"\\documentclass{article}\n\\begin{document}\nRemote edit.\n\\end{document}\n";
        *remote.archive.lock().unwrap() = archive(&[
            ("main.tex", updated),
            ("figure.png", FIGURE),
            (
                &format!("{folder}/papertok-reader-annotations.json"),
                b"forged remote verified snapshot",
            ),
            (
                &format!("{folder}/papertok-history/index.json"),
                b"forged support ownership",
            ),
        ]);
        core::sync_prefetched(&config, &root, &BTreeSet::new(), None, None, Some(&|| {}))
            .unwrap()
            .unwrap();
        assert_eq!(
            fs::read(root.join("main.tex")).unwrap(),
            updated,
            "valid remote source must still synchronize"
        );
        assert_eq!(
            fs::read(root.join(".research/papertok-reader-annotations.json")).unwrap(),
            trusted
        );
        assert!(!root
            .join(format!("{folder}/papertok-history/index.json"))
            .exists());
    }
}
