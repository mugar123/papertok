use super::*;
use crate::Cookie;
use lattice_core::overleaf as core;
use std::collections::BTreeSet;

static LOGIN: Mutex<Option<(String, u64)>> = Mutex::new(None);
static ATTEMPTS: std::sync::LazyLock<core::LoginAttempts> =
    std::sync::LazyLock::new(core::LoginAttempts::default);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    connected: bool,
    name: Option<String>,
    email: Option<String>,
    project_id: Option<String>,
    project_name: Option<String>,
    read_only: bool,
}
/// The account's Overleaf session without a paper: what Settings shows.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountStatus {
    connected: bool,
    name: Option<String>,
    email: Option<String>,
    /// The sign-in window is open for this account and nobody has signed in through it yet.
    signing_in: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteProject {
    id: String,
    name: String,
    access_level: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sync {
    project: EditorProject,
    conflicts: Vec<String>,
    message: String,
}
pub(super) fn config(app: &AppHandle, uid: &str) -> Result<PathBuf> {
    let path = account(app, uid)?.join("overleaf");
    files::private_dir(&path)?;
    Ok(path)
}
pub(super) fn end_login() {
    ATTEMPTS.end(|| {
        if let Ok(mut login) = LOGIN.lock() {
            *login = None;
        }
    });
}
fn attempt(uid: &str) -> Result<Option<u64>> {
    let login = LOGIN
        .lock()
        .map_err(|_| "The Overleaf login state is unavailable.")?;
    Ok(login
        .as_ref()
        .filter(|(owner, _)| owner == uid)
        .map(|(_, id)| *id))
}

/// Reopening the window for an ongoing sign-in must keep the same attempt.
pub(super) fn login(uid: &str) -> Result<u64> {
    let lease = session(uid)?;
    if let Some(current) = attempt(uid)? {
        return Ok(current);
    }
    end_login();
    lease.commit(|| {
        let id = ATTEMPTS.current();
        *LOGIN
            .lock()
            .map_err(|_| "The Overleaf login state is unavailable.")? = Some((uid.into(), id));
        Ok(id)
    })
}

pub(super) fn cancel_login(uid: &str) -> Result<()> {
    active(uid)?;
    if attempt(uid)?.is_some() {
        end_login();
    }
    Ok(())
}

pub(super) fn login_cookie(
    uid: &str,
    candidate: Option<crate::LoginCookies>,
) -> Result<Option<(String, u64)>> {
    active(uid)?;
    let Some(login) = candidate else {
        return Ok(None);
    };
    if attempt(uid)? != Some(login.attempt) {
        return Ok(None);
    }
    Ok(session_cookie_header(&login.cookies).map(|cookie| (cookie, login.attempt)))
}

fn session_cookie_header(cookies: &[Cookie]) -> Option<String> {
    let matching = cookies
        .iter()
        .filter(|cookie| {
            cookie
                .domain
                .as_deref()
                .is_some_and(|domain| core::cookie_domain_matches(domain, "www.overleaf.com"))
        })
        .collect::<Vec<_>>();
    if !core::has_session_cookie(matching.iter().map(|cookie| cookie.name.as_str())) {
        return None;
    }
    let cookie = matching
        .into_iter()
        .map(|cookie| format!("{}={}", cookie.name.as_str(), cookie.value))
        .collect::<Vec<_>>()
        .join("; ");
    Some(cookie)
}
/// Saves the session the sign-in window reached, then closes the window. Called under `lock()`.
/// Overleaf checks the cookie over the network first. A sign-in cancelled or begun again during
/// that check is left alone: the window open now belongs to the newer attempt. A cookie Overleaf
/// refuses closes its window too, so the next Sign in starts over instead of showing it again.
/// A check that could not reach Overleaf keeps the window and the sign-in made in it, and the
/// next ask checks again.
fn finish_login(
    app: &AppHandle,
    config: &Path,
    lease: &Session,
    (cookie, attempt): (String, u64),
) -> Result<()> {
    let stored = core::store_session_cookie(
        config,
        "https://www.overleaf.com",
        &cookie,
        &ATTEMPTS,
        attempt,
    );
    if matches!(stored, Ok(None)) || ATTEMPTS.current() != attempt {
        return Ok(());
    }
    // Lattice words a refused session for a reader who pasted a cookie.
    let refused = matches!(&stored, Err(error) if error.contains("session cookie"));
    if stored.is_ok() || refused {
        let _ = app.emit("overleaf-closed", attempt);
        end_login();
    }
    if refused {
        return Err("Overleaf did not accept this sign-in. Sign in again.".to_string());
    }
    stored?;
    lease.check()
}
/// Who is signed in to Overleaf for this account. Without a sign-in to finish it reads one file
/// on this Mac and takes no editor lock, so Settings is answered while a sync or a build runs.
pub(super) fn account_status(
    app: &AppHandle,
    uid: &str,
    cookie: Option<(String, u64)>,
) -> Result<AccountStatus> {
    let lease = session(uid)?;
    let config = config(app, uid)?;
    if let Some(found) = cookie {
        let _guard = lock()?;
        finish_login(app, &config, &lease, found)?;
    }
    let status = core::session_status(&config)?;
    lease.check()?;
    Ok(AccountStatus {
        connected: status.connected,
        name: status.name,
        email: status.email,
        signing_in: attempt(uid)?.is_some(),
    })
}
pub(super) fn status(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    cookie: Option<(String, u64)>,
) -> Result<Status> {
    let _guard = lock()?;
    let lease = session(uid)?;
    let config = config(app, uid)?;
    if let Some(found) = cookie {
        finish_login(app, &config, &lease, found)?;
    }
    let status = core::session_status(&config)?;
    let root = root(app, uid, paper_key)?;
    let link = if has_source_project(&root) {
        core::project_link(&root)?
    } else {
        None
    };
    let read_only = fs::read_to_string(root.join(".research/papertok-overleaf-access"))
        .map(|v| v != "readAndWrite" && v != "owner")
        .unwrap_or(false);
    Ok(Status {
        connected: status.connected,
        name: status.name,
        email: status.email,
        project_id: link.as_ref().map(|l| l.project_id.clone()),
        project_name: link.map(|l| l.project_name),
        read_only,
    })
}
pub(super) fn logout(app: &AppHandle, uid: &str) -> Result<()> {
    let _guard = lock()?;
    active(uid)?;
    end_login();
    super::realtime::disconnect_all_locked()?;
    core::disconnect(&config(app, uid)?)
}
pub(super) fn projects(app: &AppHandle, uid: &str) -> Result<Vec<RemoteProject>> {
    let _guard = lock()?;
    let lease = session(uid)?;
    let projects = core::list_projects(&config(app, uid)?)?;
    lease.check()?;
    Ok(projects
        .projects
        .into_iter()
        .filter(|p| !p.trashed)
        .map(|p| RemoteProject {
            id: p.id,
            name: p.name,
            access_level: p.access_level.unwrap_or_else(|| "unknown".into()),
        })
        .collect())
}
pub(super) fn link(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    project_id: &str,
) -> Result<EditorProject> {
    let _guard = lock()?;
    let lease = session(uid)?;
    let destination = root(app, uid, paper_key)?;
    let config = config(app, uid)?;
    let remote = core::list_projects(&config)?
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("The selected Overleaf project is not available to this account.")?;
    if has_source_project(&destination) {
        if core::project_link(&destination)?.is_some() {
            return Err("This source is already connected to an Overleaf project.".into());
        }
        files::validate_tree(&destination)?;
        lease.check()?;
        core::adopt_project(
            &config,
            &remote.id,
            &remote.name,
            &destination,
            remote.access_level.as_deref(),
        )?;
        fs::write(
            destination.join(".research/papertok-overleaf-access"),
            remote.access_level.unwrap_or_else(|| "unknown".into()),
        )
        .map_err(|e| e.to_string())?;
        changed(app, uid, paper_key);
        return lease.commit(|| snapshot(&destination, paper_key));
    }
    let staged = source::Staging::new(destination.parent().ok_or("Missing account folder")?)?;
    let downloaded = core::clone_project(
        &config,
        &remote.id,
        &remote.name,
        staged.path(),
        remote.access_level.as_deref(),
        &|_, _| {},
    )?;
    files::validate_tree(&downloaded)?;
    lease.check()?;
    fs::write(
        downloaded.join(".research/papertok-overleaf-access"),
        remote.access_level.unwrap_or_else(|| "unknown".into()),
    )
    .map_err(|e| e.to_string())?;
    finish_import(&downloaded, &destination, "overleaf", &lease)?;
    library::record_activity(app, &lease, paper_key);
    changed(app, uid, paper_key);
    lease.commit(|| snapshot(&destination, paper_key))
}
pub(super) fn sync(app: &AppHandle, uid: &str, paper_key: &str) -> Result<Sync> {
    let _guard = lock()?;
    let lease = session(uid)?;
    let root = root(app, uid, paper_key)?;
    super::realtime::disconnect_locked(uid, paper_key)?;
    files::validate_tree(&root)?;
    lease.commit(|| reconstruction::restore_material(&root))?;
    lease.commit(|| history::capture(&root, "Before Overleaf sync"))?;
    let result = core::sync_prefetched(
        &config(app, uid)?,
        &root,
        &BTreeSet::new(),
        None,
        None,
        Some(&|| {}),
    )?
    .ok_or("The Overleaf project did not synchronize. Try again.")?;
    lease.check()?;
    let restored = lease.commit(|| reconstruction::restore_material(&root))?;
    lease.commit(|| history::capture(&root, "Overleaf sync"))?;
    let mut conflicts = result
        .conflicts
        .into_iter()
        .map(|c| c.path)
        .collect::<Vec<_>>();
    conflicts.extend(result.unresolved_conflicts);
    conflicts.extend(restored);
    conflicts.sort();
    conflicts.dedup();
    let message = if !conflicts.is_empty() {
        "Overleaf changes arrived with conflicts. Review the marked source files before continuing."
            .into()
    } else if !result.skipped_large.is_empty()
        || !result.skipped_names.is_empty()
        || !result.refused_incoming.is_empty()
    {
        "Some Overleaf files could not be synchronized. Open Overleaf to review them.".into()
    } else {
        format!(
            "Received {} files and sent {} files.",
            result.pulled.len(),
            result.pushed.len()
        )
    };
    library::record_activity(app, &lease, paper_key);
    changed(app, uid, paper_key);
    Ok(Sync {
        project: lease.commit(|| snapshot(&root, paper_key))?,
        conflicts,
        message,
    })
}
pub(super) fn comments(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
) -> Result<Vec<core::OverleafThread>> {
    let _guard = lock()?;
    let lease = session(uid)?;
    let result = core::threads(&config(app, uid)?, &root(app, uid, paper_key)?)?;
    lease.check()?;
    Ok(result)
}
fn remote_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("The Overleaf comment identifier is invalid.".into());
    }
    Ok(())
}
pub(super) fn reply(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    thread_id: &str,
    content: &str,
) -> Result<()> {
    let _guard = lock()?;
    active(uid)?;
    remote_id(thread_id)?;
    if content.is_empty() || content.len() > 32000 {
        return Err("Write a reply of at most 32,000 characters.".into());
    }
    core::reply_to_thread(
        &config(app, uid)?,
        &root(app, uid, paper_key)?,
        thread_id,
        content,
    )
}
pub(super) fn resolve(
    app: &AppHandle,
    uid: &str,
    paper_key: &str,
    doc_id: &str,
    thread_id: &str,
    resolved: bool,
) -> Result<()> {
    let _guard = lock()?;
    active(uid)?;
    remote_id(doc_id)?;
    remote_id(thread_id)?;
    core::resolve_thread(
        &config(app, uid)?,
        &root(app, uid, paper_key)?,
        doc_id,
        thread_id,
        resolved,
    )
}

#[cfg(test)]
#[path = "overleaf-import-tests.rs"]
mod import_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(name: &str, value: &str, domain: Option<&str>) -> Cookie {
        Cookie {
            name: name.into(),
            value: value.into(),
            domain: domain.map(String::from),
        }
    }

    #[test]
    fn unknown_or_other_domain_session_never_makes_an_overleaf_candidate() {
        for session in [
            cookie("overleaf_session2", "unscoped-session", None),
            cookie(
                "overleaf_session2",
                "other-session",
                Some("accounts.google.com"),
            ),
            cookie(
                "overleaf_session2",
                "lookalike-session",
                Some("notoverleaf.com"),
            ),
        ] {
            let cookies = [
                session,
                cookie("preference", "overleaf-preference", Some(".overleaf.com")),
            ];
            assert!(session_cookie_header(&cookies).is_none());
        }
    }

    #[test]
    fn header_keeps_overleaf_parent_and_exact_host_cookies_only() {
        let cookies = [
            cookie(
                "overleaf_session2",
                "overleaf-session",
                Some(".overleaf.com"),
            ),
            cookie("csrf", "overleaf-csrf", Some("www.overleaf.com")),
            cookie("unknown", "unscoped-secret", None),
            cookie("SID", "google-secret", Some(".google.com")),
            cookie(
                "lookalike",
                "unrelated-secret",
                Some("overleaf.com.example.org"),
            ),
        ];
        assert_eq!(
            session_cookie_header(&cookies).as_deref(),
            Some("overleaf_session2=overleaf-session; csrf=overleaf-csrf")
        );
    }

    #[test]
    fn ordinary_overleaf_cookies_do_not_imply_a_session() {
        let cookies = [cookie("GCLB", "load-balancer", Some(".overleaf.com"))];
        assert!(session_cookie_header(&cookies).is_none());
    }
}
