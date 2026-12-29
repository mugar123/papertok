//! What the operating systems spell differently: links, permissions, atomic moves, paths
//! handed to other programs, and the desktop's own file manager and bin.

use std::{
    borrow::Cow,
    fs::{self, DirBuilder, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    process::Command,
};

/// How a message names the reader's machine.
#[cfg(target_os = "macos")]
macro_rules! this_computer {
    () => {
        "this Mac"
    };
}
#[cfg(not(target_os = "macos"))]
macro_rules! this_computer {
    () => {
        "this computer"
    };
}
pub(crate) use this_computer;

/// A folder only the reader's account can open. On Windows it inherits that from the
/// reader's profile, which holds everything PaperTok creates.
pub(crate) fn private_folder() -> DirBuilder {
    #[cfg_attr(not(unix), allow(unused_mut, reason = "only Unix sets a mode"))]
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
}

/// Restricts an existing folder as `private_folder` creates one.
pub(crate) fn make_private(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(folder, fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    fs::metadata(folder).map(|_| ())
}

/// Options that create a new file only the reader's account can read.
pub(crate) fn new_private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// Opens an already resolved path to read it. A link put in its place since is not followed,
/// and a named pipe put there does not hold the open; a regular file ignores both.
pub(crate) fn open_resolved(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        // The link itself opens, and its metadata is not a file's.
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

/// `open_resolved` for a path whose folders another program can change too: macOS refuses a
/// link at any step of it. `path` must be canonical when the program starts.
pub(crate) fn open_unlinked(path: &Path) -> io::Result<File> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
            .open(path)
    }
    #[cfg(not(target_os = "macos"))]
    open_resolved(path)
}

/// `path` without links. Windows' own answer starts with `\\?\`, which `cmd.exe` refuses as a
/// working folder and TeX and the agents do not read; a drive path means the same without it.
pub(crate) fn canonicalize(path: impl AsRef<Path>) -> io::Result<PathBuf> {
    let resolved = fs::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(plain) = resolved.to_str().and_then(without_verbatim) {
        return Ok(plain.into());
    }
    Ok(resolved)
}

#[cfg(any(windows, test))]
fn without_verbatim(path: &str) -> Option<&str> {
    path.strip_prefix(r"\\?\")
        .filter(|rest| matches!(rest.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic()))
}

/// A path with `/` between its parts: how projects, LaTeX and the webview name files.
/// `None` when it is not Unicode.
pub(crate) fn slashed(path: &Path) -> Option<Cow<'_, str>> {
    let text = path.to_str()?;
    // Windows allows no backslash in a name, and the other systems do.
    Some(if cfg!(windows) && text.contains('\\') {
        text.replace('\\', "/").into()
    } else {
        text.into()
    })
}

/// Moves `from` to `to` unless `to` exists, in one step.
#[cfg(target_os = "macos")]
pub(crate) fn rename_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    rename_with(from, to, libc::RENAME_EXCL)
}

/// Exchanges two folders of one volume in one step; a failure leaves both where they were.
#[cfg(target_os = "macos")]
pub(crate) fn exchange(one: &Path, other: &Path) -> io::Result<()> {
    rename_with(one, other, libc::RENAME_SWAP)
}

#[cfg(target_os = "macos")]
fn rename_with(from: &Path, to: &Path, flags: libc::c_uint) -> io::Result<()> {
    let (from, to) = (c_path(from)?, c_path(to)?);
    // SAFETY: both pointers are NUL-terminated paths that outlive the call.
    match unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), flags) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

#[cfg(unix)]
fn c_path(path: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    Ok(std::ffi::CString::new(path.as_os_str().as_bytes())?)
}

/// Moves `from` to `to` unless `to` exists. One step, except on a Linux file system without
/// `RENAME_NOREPLACE`, where something created at `to` in that instant can be replaced.
#[cfg(target_os = "linux")]
pub(crate) fn rename_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    match rename_with(from, to, libc::RENAME_NOREPLACE) {
        Err(error) if unsupported(&error) => {
            if fs::symlink_metadata(to).is_ok() {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            fs::rename(from, to)
        }
        moved => moved,
    }
}

/// Exchanges two folders of one volume. One step, except on a Linux file system without
/// `RENAME_EXCHANGE`; a failure leaves both where they were.
#[cfg(target_os = "linux")]
pub(crate) fn exchange(one: &Path, other: &Path) -> io::Result<()> {
    match rename_with(one, other, libc::RENAME_EXCHANGE) {
        Err(error) if unsupported(&error) => exchange_in_steps(one, other),
        exchanged => exchanged,
    }
}

#[cfg(target_os = "linux")]
fn rename_with(from: &Path, to: &Path, flags: libc::c_uint) -> io::Result<()> {
    let (from, to) = (c_path(from)?, c_path(to)?);
    // Through `syscall`: glibc has the wrapper only since 2.28.
    // SAFETY: both pointers are NUL-terminated paths that outlive the call.
    let moved = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            flags,
        )
    };
    match moved {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// The kernel has no `renameat2`, or this file system refuses its flags.
#[cfg(target_os = "linux")]
fn unsupported(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)
    )
}

/// Moves `from` to `to` unless `to` exists, in one step.
#[cfg(windows)]
pub(crate) fn rename_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let (from, to) = (wide(from), wide(to));
    // SAFETY: both pointers are NUL-terminated paths that outlive the call.
    match unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } {
        0 => Err(io::Error::last_os_error()),
        _ => Ok(()),
    }
}

#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain([0]).collect()
}

/// Creates a Windows NTFS directory junction without spawning `cmd.exe`, so `%VAR%`,
/// `&`, spaces, Unicode and long paths are passed literally with no shell expansion.
#[cfg(windows)]
pub(crate) fn create_junction(link: &Path, target: &Path) -> io::Result<()> {
    use std::{
        ffi::c_void,
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        ptr,
    };
    use windows_sys::Win32::{
        Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT},
        System::{Ioctl::FSCTL_SET_REPARSE_POINT, IO::DeviceIoControl},
    };

    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

    let canonical = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let raw = canonical.as_os_str().encode_wide().collect::<Vec<u16>>();
    // Strip leading `\\?\` if present; NT mount-point substitute name uses `\??\`.
    let stripped: &[u16] = if raw.len() >= 4
        && raw[0] == b'\\' as u16
        && raw[1] == b'\\' as u16
        && raw[2] == b'?' as u16
        && raw[3] == b'\\' as u16
    {
        &raw[4..]
    } else {
        &raw
    };
    let mut substitute: Vec<u16> = [b'\\' as u16, b'?' as u16, b'?' as u16, b'\\' as u16].into();
    substitute.extend_from_slice(stripped);
    let print_name = stripped;

    let sub_bytes = substitute.len() * 2;
    let print_bytes = print_name.len() * 2;
    // MountPointReparseBuffer header (8 bytes) + substitute (with NUL) + print (with NUL).
    let path_buf_bytes = sub_bytes + 2 + print_bytes + 2;
    let reparse_data_len = 8 + path_buf_bytes;
    if reparse_data_len > u16::MAX as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Junction target path is too long.",
        ));
    }
    let mut buffer = Vec::<u8>::with_capacity(8 + reparse_data_len);
    buffer.extend_from_slice(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buffer.extend_from_slice(&(reparse_data_len as u16).to_le_bytes());
    buffer.extend_from_slice(&0u16.to_le_bytes());
    buffer.extend_from_slice(&0u16.to_le_bytes()); // SubstituteNameOffset
    buffer.extend_from_slice(&(sub_bytes as u16).to_le_bytes()); // SubstituteNameLength
    buffer.extend_from_slice(&((sub_bytes + 2) as u16).to_le_bytes()); // PrintNameOffset
    buffer.extend_from_slice(&(print_bytes as u16).to_le_bytes()); // PrintNameLength
    for unit in &substitute {
        buffer.extend_from_slice(&unit.to_le_bytes());
    }
    buffer.extend_from_slice(&0u16.to_le_bytes());
    for unit in print_name {
        buffer.extend_from_slice(&unit.to_le_bytes());
    }
    buffer.extend_from_slice(&0u16.to_le_bytes());

    fs::create_dir(link)?;
    // Open via std so paths longer than MAX_PATH automatically receive the `\\?\` prefix.
    let file = match OpenOptions::new()
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(link)
    {
        Ok(file) => file,
        Err(error) => {
            let _ = fs::remove_dir(link);
            return Err(error);
        }
    };
    let mut returned = 0u32;
    // SAFETY: `buffer` is valid for `buffer.len()` bytes and `file` holds an open directory handle.
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle(),
            FSCTL_SET_REPARSE_POINT,
            buffer.as_ptr() as *const c_void,
            buffer.len() as u32,
            ptr::null_mut(),
            0,
            &mut returned,
            ptr::null_mut(),
        )
    };
    let error = (ok == 0).then(io::Error::last_os_error);
    drop(file);
    if let Some(error) = error {
        let _ = fs::remove_dir(link);
        return Err(error);
    }
    Ok(())
}

/// Exchanges two folders of one volume. Windows has no single step for it.
#[cfg(windows)]
pub(crate) fn exchange(one: &Path, other: &Path) -> io::Result<()> {
    exchange_in_steps(one, other)
}

/// Exchanges two folders by setting `other` aside, and puts back what it moved when a step
/// fails. If the computer stops between two steps, `other` is still whole beside its place.
#[cfg(any(not(target_os = "macos"), test))]
fn exchange_in_steps(one: &Path, other: &Path) -> io::Result<()> {
    let name = other.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let mut aside = std::ffi::OsString::from(".exchange-");
    aside.push(name);
    let aside = other.with_file_name(aside);
    if fs::symlink_metadata(&aside).is_ok_and(|entry| entry.is_dir()) {
        match fs::symlink_metadata(other) {
            // The previous exchange stopped before installing its candidate.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                rename_exclusive(&aside, other)?;
            }
            // Both folders remain. The old one may hold the only copy of an edit,
            // so keep it beside the live version and free the recovery name.
            Ok(entry) if entry.is_dir() => {
                for number in 1.. {
                    let previous = aside.with_added_extension(number.to_string());
                    if let Err(error) = fs::symlink_metadata(&previous) {
                        if error.kind() != io::ErrorKind::NotFound {
                            return Err(error);
                        }
                        rename_exclusive(&aside, &previous)?;
                        break;
                    }
                }
            }
            Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
            Err(error) => return Err(error),
        }
    }
    rename_exclusive(other, &aside)?;
    if let Err(error) = rename_exclusive(one, other) {
        fs::rename(&aside, other)?;
        return Err(error);
    }
    if let Err(error) = rename_exclusive(&aside, one) {
        fs::rename(other, one)?;
        fs::rename(&aside, other)?;
        return Err(error);
    }
    Ok(())
}

/// Links `link` to `target`. Windows asks for the kind of target and for a privilege most
/// accounts lack, so there only tests make links.
#[cfg(any(unix, test))]
pub(crate) fn symlink(target: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        if target.as_ref().is_dir() {
            symlink_dir(target, link)
        } else {
            symlink_file(target, link)
        }
    }
}

/// The variables Windows programs need to start and to find their settings, for a child whose
/// environment was cleared. Other systems' programs need none of theirs.
pub(crate) fn restore_system_environment(command: &mut Command) {
    #[cfg(windows)]
    for name in [
        "SystemRoot",
        "SystemDrive",
        "ComSpec",
        "PATHEXT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Keeps Windows from opening a console window for a command-line program.
pub(crate) fn without_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Shows `folder` in the desktop's file manager.
#[cfg(target_os = "linux")]
pub(crate) fn open_folder(folder: &Path) -> io::Result<()> {
    // `xdg-open` can run until the file manager closes, so it is reaped, not waited for.
    let mut child = lattice_core::commands::command("xdg-open")
        .arg(folder)
        .spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Shows `folder` in the desktop's file manager.
#[cfg(windows)]
pub(crate) fn open_folder(folder: &Path) -> io::Result<()> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let folder = wide(folder);
    // SAFETY: the path is NUL-terminated and outlives the call; the rest is optional.
    let opened = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            std::ptr::null(),
            folder.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW answers a value above 32 for success, and only this comparison is defined.
    if opened as isize > 32 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Moves an item to the bin, from where the reader can put it back.
#[cfg(target_os = "linux")]
pub(crate) fn move_to_trash(path: &Path) -> io::Result<()> {
    let status = lattice_core::commands::command("gio")
        .args(["trash", "--"])
        .arg(path)
        .status()?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| io::Error::other("The item could not be moved to the bin."))
}

/// Moves an item to the Recycle Bin, from where the reader can put it back.
#[cfg(windows)]
pub(crate) fn move_to_trash(path: &Path) -> io::Result<()> {
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
        FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };
    // The API takes a list of paths that ends with an empty one.
    let mut paths = wide(path);
    paths.push(0);
    // SAFETY: every field of the structure may be zero.
    let mut operation: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    operation.wFunc = FO_DELETE;
    operation.pFrom = paths.as_ptr();
    // An item the bin cannot hold is asked about, never deleted for good in silence.
    operation.fFlags =
        (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING)
            as u16;
    // SAFETY: `paths` ends with two NULs and outlives the call.
    let failed = unsafe { SHFileOperationW(&mut operation) } != 0;
    if failed || operation.fAnyOperationsAborted != 0 {
        return Err(io::Error::other(
            "The item could not be moved to the Recycle Bin.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::testing::Scratch;

    #[test]
    fn only_a_drive_path_loses_its_verbatim_prefix() {
        assert_eq!(
            without_verbatim(r"\\?\C:\Users\Ada\paper"),
            Some(r"C:\Users\Ada\paper")
        );
        for kept in [
            r"\\?\UNC\server\share",
            r"C:\Users\Ada",
            r"\\?\Volume{0b1c}\a",
        ] {
            assert_eq!(without_verbatim(kept), None, "{kept}");
        }
    }

    #[test]
    fn a_relative_path_is_spelled_with_slashes() {
        let path: PathBuf = ["sections", "intro.tex"].iter().collect();
        assert_eq!(slashed(&path).unwrap(), "sections/intro.tex");
    }

    #[test]
    fn an_exclusive_move_never_replaces_what_is_there() {
        let scratch = Scratch::new();
        let at = |name: &str| scratch.path().join(name);
        fs::write(at("from"), "new").unwrap();
        fs::write(at("taken"), "old").unwrap();
        let refused = rename_exclusive(&at("from"), &at("taken")).unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(at("taken")).unwrap(), "old");
        rename_exclusive(&at("from"), &at("free")).unwrap();
        assert_eq!(fs::read_to_string(at("free")).unwrap(), "new");
        assert!(!at("from").exists());
    }

    #[test]
    fn folders_change_places_and_a_failure_changes_nothing() {
        for exchange in [exchange, exchange_in_steps] {
            let scratch = Scratch::new();
            let (one, other) = (scratch.path().join("one"), scratch.path().join("other"));
            for (folder, text) in [(&one, "candidate"), (&other, "live")] {
                fs::create_dir(folder).unwrap();
                fs::write(folder.join("main.tex"), text).unwrap();
            }
            let text = |folder: &Path| fs::read_to_string(folder.join("main.tex")).unwrap();
            exchange(&one, &other).unwrap();
            assert_eq!(
                (text(&one), text(&other)),
                ("live".into(), "candidate".into())
            );
            assert!(exchange(&scratch.path().join("missing"), &other).is_err());
            assert_eq!(text(&other), "candidate");
            assert_eq!(fs::read_dir(scratch.path()).unwrap().count(), 2);
        }
    }

    #[test]
    fn another_exchange_keeps_both_versions_after_an_interruption() {
        let scratch = Scratch::new();
        let at = |name: &str| scratch.path().join(name);
        let (candidate, live, aside) = (
            at("candidate"),
            at("paper.source"),
            at(".exchange-paper.source"),
        );
        let put = |folder: &Path, text: &str| {
            fs::create_dir(folder).unwrap();
            fs::write(folder.join("main.tex"), text).unwrap();
        };
        let read = |folder: &Path| fs::read_to_string(folder.join("main.tex")).unwrap();
        put(&aside, "original");
        put(&candidate, "first");
        // The app stopped before installing the new version.
        exchange_in_steps(&candidate, &live).unwrap();
        assert_eq!(read(&candidate), "original");
        assert_eq!(read(&live), "first");

        // Two later exchanges each stopped just after installing the new version.
        for (installed, next) in [("second", "third"), ("fourth", "fifth")] {
            fs::rename(&live, &aside).unwrap();
            put(&live, installed);
            fs::write(candidate.join("main.tex"), next).unwrap();
            exchange_in_steps(&candidate, &live).unwrap();
            assert_eq!(read(&candidate), installed);
            assert_eq!(read(&live), next);
            assert!(!aside.exists());
        }
        assert_eq!(read(&at(".exchange-paper.source.1")), "first");
        assert_eq!(read(&at(".exchange-paper.source.2")), "third");
    }

    #[test]
    fn a_link_in_the_files_place_does_not_open_as_a_file() {
        let scratch = Scratch::new();
        let (file, link) = (scratch.path().join("file"), scratch.path().join("link"));
        fs::write(&file, "text").unwrap();
        symlink(&file, &link).unwrap();
        assert!(open_resolved(&file).unwrap().metadata().unwrap().is_file());
        assert!(!open_resolved(&link)
            .and_then(|link| link.metadata())
            .is_ok_and(|metadata| metadata.is_file()));
    }
}
