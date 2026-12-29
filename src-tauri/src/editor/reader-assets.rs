//! The figure files of the builds the page shows. The app serves this folder as static files
//! at `/reader-assets/<token>/<buildId>/<name>`; only the figures a validated document lists
//! are ever put here, and they leave when the account does.
use super::*;
use std::sync::OnceLock;

const FOLDER: &str = "reader-assets";
/// The most builds served at once. Their files are hard links, which keep the bytes of the
/// builds and conversions deleted since.
const MAX_BUILDS: usize = 32;

/// The served folder, once the module has started.
static SERVED: OnceLock<PathBuf> = OnceLock::new();
/// A random name for this run's folder, so an address written into a page beforehand names no
/// figure. It is the same for every account: `clear` is what keeps them apart.
static TOKEN: OnceLock<String> = OnceLock::new();
/// The folders of the builds served, the one read last at the end. Held while they change.
static BUILDS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Creates the served folder, without what an earlier run left in it.
pub(crate) fn start(data_dir: &Path) {
    let folder = SERVED.get_or_init(|| data_dir.join(FOLDER));
    // `serve` creates the folder again, and reports why it cannot.
    if files::private_dir(folder).is_ok() {
        empty(folder);
    }
}

/// Forgets the figures of the account that leaves, so their addresses stop resolving.
pub(super) fn clear() {
    if let Some(folder) = SERVED.get() {
        empty(folder);
    }
}

/// The folder itself stays: the app has it registered since it started.
fn empty(folder: &Path) {
    let mut builds = builds();
    builds.retain(|build| !build.starts_with(folder));
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let _ = if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            fs::remove_dir_all(entry.path())
        } else {
            fs::remove_file(entry.path())
        };
    }
}

/// The list only names folders to delete, so a panic elsewhere leaves nothing to mistrust.
fn builds() -> MutexGuard<'static, Vec<PathBuf>> {
    BUILDS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Puts the figures of a build where the page can load them, and answers with the address of
/// their folder. The page asks for them late, so they stay until the account leaves or
/// `MAX_BUILDS` others have been read since.
pub(super) fn serve(
    data_dir: &Path,
    build_id: &str,
    assets: &[reader_document::StructuredAsset],
    stored: &Path,
) -> Result<String> {
    let token = token()?;
    let folder = data_dir.join(FOLDER);
    let session = folder.join(token);
    let build = session.join(build_id);
    let mut builds = builds();
    if !assets.is_empty() {
        for folder in [&folder, &session, &build] {
            files::private_dir(folder)?;
        }
        builds.retain(|served| *served != build);
        builds.push(build.clone());
        let served = builds.iter().filter(|served| served.starts_with(&session));
        let oldest: Vec<PathBuf> = served.rev().skip(MAX_BUILDS).cloned().collect();
        for old in oldest {
            // One that stays behind leaves with the account.
            let _ = fs::remove_dir_all(&old);
            builds.retain(|served| *served != old);
        }
    }
    for asset in assets {
        let target = build.join(&asset.name);
        match fs::symlink_metadata(&target) {
            Ok(file) if file.is_file() && file.len() == asset.bytes => continue,
            Ok(_) => fs::remove_file(&target).map_err(|error| error.to_string())?,
            Err(_) => {}
        }
        share(&stored.join(&asset.name), &target)?;
    }
    Ok(format!("/{FOLDER}/{token}/{build_id}/"))
}

fn token() -> Result<&'static str> {
    if let Some(token) = TOKEN.get() {
        return Ok(token);
    }
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| error.to_string())?;
    Ok(TOKEN.get_or_init(|| random.iter().map(|byte| format!("{byte:02x}")).collect()))
}

/// Gives a figure file a second place without a second copy of its bytes, where the disk
/// allows it. Figure files are never written in place, so neither can change the other.
pub(super) fn share(from: &Path, to: &Path) -> Result<()> {
    if fs::hard_link(from, to).is_ok() {
        return Ok(());
    }
    fs::copy(from, to)
        .and_then(|_| fs::OpenOptions::new().write(true).open(to)?.sync_all())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\na figure";

    fn hexadecimal(text: &str, length: usize) -> bool {
        text.len() == length && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }

    #[test]
    fn only_the_listed_figures_are_put_where_the_page_loads_them() {
        let data = source::Staging::new(&std::env::temp_dir()).unwrap();
        let stored = source::Staging::new(data.path()).unwrap();
        let conversion =
            reader_conversions::Conversion::paragraph("Text.").with_figure(stored.path(), PNG);
        fs::write(stored.path().join("unlisted.png"), PNG).unwrap();
        let assets = &conversion.document.assets;
        let id = "a".repeat(64);
        let base = serve(data.path(), &id, assets, stored.path()).unwrap();
        let parts: Vec<&str> = base.split('/').collect();
        assert_eq!(parts[..2], ["", "reader-assets"]);
        assert!(hexadecimal(parts[2], 32), "{base}");
        assert_eq!(parts[3..], [id.as_str(), ""]);
        let folder = data.path().join(base.trim_matches('/'));
        let served = || {
            fs::read_dir(&folder)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(served(), [assets[0].name.clone()]);
        let figure = folder.join(&assets[0].name);
        assert_eq!(fs::read(&figure).unwrap(), PNG);

        // Another build does not disturb the first, and what is there is not put again.
        let other = "b".repeat(64);
        assert_ne!(
            serve(data.path(), &other, assets, stored.path()).unwrap(),
            base
        );
        fs::remove_file(stored.path().join(&assets[0].name)).unwrap();
        assert_eq!(
            serve(data.path(), &id, assets, stored.path()).unwrap(),
            base
        );
        assert_eq!(fs::read(&figure).unwrap(), PNG);

        // A copy that was cut short is replaced.
        fs::remove_file(&figure).unwrap();
        fs::write(&figure, &PNG[..9]).unwrap();
        fs::write(stored.path().join(&assets[0].name), PNG).unwrap();
        serve(data.path(), &id, assets, stored.path()).unwrap();
        assert_eq!(fs::read(&figure).unwrap(), PNG);
    }

    #[test]
    fn only_the_builds_read_last_stay_served() {
        let data = source::Staging::new(&std::env::temp_dir()).unwrap();
        let conversion =
            reader_conversions::Conversion::paragraph("Text.").with_figure(data.path(), PNG);
        let assets = &conversion.document.assets;
        let read = |build: usize| {
            let base = serve(data.path(), &format!("{build:064}"), assets, data.path()).unwrap();
            data.path()
                .join(base.trim_matches('/'))
                .join(&assets[0].name)
        };
        let figures: Vec<PathBuf> = (0..32).map(read).collect();
        assert!(figures.iter().all(|figure| figure.exists()));
        // Read again, the first is no longer the one read longest ago.
        read(0);
        assert!(read(32).exists());
        assert!(figures[0].exists() && !figures[1].exists() && figures[2].exists());
        // A build without figures has no folder, and takes the place of none.
        serve(data.path(), &"a".repeat(64), &[], data.path()).unwrap();
        assert!(figures[2].exists());
        assert_eq!(fs::read(read(1)).unwrap(), PNG);
        assert!(!figures[2].exists());
    }

    #[test]
    fn a_start_and_an_account_change_empty_the_served_folder() {
        let _account = session_tests::ACCOUNTS.lock().unwrap();
        let data = source::Staging::new(&std::env::temp_dir()).unwrap();
        let folder = data.path().join(FOLDER);
        fs::create_dir_all(folder.join("an earlier run/build")).unwrap();
        start(data.path());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);

        set_account(Some("reader-assets-first".into())).unwrap();
        let conversion =
            reader_conversions::Conversion::paragraph("Text.").with_figure(data.path(), PNG);
        let assets = &conversion.document.assets;
        let base = serve(data.path(), &"a".repeat(64), assets, data.path()).unwrap();
        let figure = data
            .path()
            .join(base.trim_matches('/'))
            .join(&assets[0].name);
        assert!(figure.exists());
        set_account(Some("reader-assets-first".into())).unwrap();
        assert!(figure.exists(), "the account did not change");
        set_account(Some("reader-assets-second".into())).unwrap();
        assert!(!figure.exists());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        assert!(data.path().join(&assets[0].name).exists());
        set_account(None).unwrap();
    }
}
