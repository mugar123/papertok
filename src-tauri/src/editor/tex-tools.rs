//! Finds the TeX programs and starts them on source that nobody reviewed.
use super::*;
use std::process::Command;

/// What to install, in the messages that ask for it.
#[cfg(target_os = "macos")]
macro_rules! tex_distribution {
    () => {
        "MacTeX"
    };
}
#[cfg(not(target_os = "macos"))]
macro_rules! tex_distribution {
    () => {
        "TeX Live"
    };
}
pub(super) use tex_distribution;

#[cfg(target_os = "macos")]
const TEXBIN: &str = "/Library/TeX/texbin";

/// The program called `name`, or where it would be when it is not installed. A program
/// elsewhere on the `PATH` counts only under a folder that `SANDBOX` lets it be read from.
#[cfg(target_os = "macos")]
pub(super) fn locate(name: &str) -> PathBuf {
    let readable = |program: &PathBuf| {
        fs::canonicalize(program)
            .is_ok_and(|program| program.starts_with("/Library/TeX") || program.starts_with("/usr"))
    };
    let searched = std::env::var_os("PATH").unwrap_or_default();
    [TEXBIN, "/usr/local/bin"]
        .map(|folder| Path::new(folder).join(name))
        .into_iter()
        .find(|program| program.is_file())
        .or_else(|| {
            std::env::split_paths(&searched)
                .filter(|folder| folder.is_absolute())
                .map(|folder| folder.join(name))
                .find(|program| program.is_file() && readable(program))
        })
        .unwrap_or_else(|| Path::new(TEXBIN).join(name))
}

/// The program called `name`, from the distributions lattice-core knows and the `PATH`. When
/// it is not installed, a bare name that is no file.
#[cfg(not(target_os = "macos"))]
pub(super) fn locate(name: &str) -> PathBuf {
    // Ghostscript for Windows names its console program after the machine, MiKTeX brings
    // its own copy, and TeX Live a wrapper for its own.
    let names: &[&str] = if cfg!(windows) && name == "gs" {
        &["gswin64c", "gswin32c", "mgs", "rungs"]
    } else {
        &[name]
    };
    names
        .iter()
        .map(|name| lattice_core::commands::resolve(name))
        .find(|program| program.is_absolute() && program.is_file())
        .unwrap_or_else(|| name.into())
}

/// The profile compares real paths. TeX4ht uses raw filesystem writes for DVI specials, so
/// TeX's openout_any alone does not confine it.
#[cfg(target_os = "macos")]
const SANDBOX: &str = r#"(version 1)
(deny default)
(allow process* sysctl-read mach-lookup)
(allow file-read-metadata)
(allow file-read* (literal "/") (subpath "/System") (subpath "/Library/TeX") (subpath "/usr") (subpath "/bin") (subpath "/private/etc") (subpath "/dev") (subpath (param "STAGING")))
(allow file-write* (subpath (param "STAGING")) (literal "/dev/null"))
"#;

/// `program` under the `SANDBOX` profile, which confines writes to `staging`, so `staging`
/// must be canonical. Its environment holds only a search path; the caller adds the
/// arguments, working directory, variables and stdio.
#[cfg(target_os = "macos")]
pub(super) fn command(staging: &Path, program: &Path) -> Command {
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command
        .args([
            "-D",
            &format!("STAGING={}", staging.display()),
            "-p",
            SANDBOX,
        ])
        .arg(program)
        .env_clear()
        .env("PATH", format!("{TEXBIN}:/usr/bin:/bin"));
    command
}

/// `program` with an environment that holds only a search path and what Windows programs
/// need to start. Nothing but the program itself confines its writes: TeX does with
/// openout_any, dvips with -R2 and Ghostscript with -dSAFER. TeX4ht does not, so what it
/// reads goes through `check_specials` first.
#[cfg(not(target_os = "macos"))]
pub(super) fn command(_staging: &Path, program: &Path) -> Command {
    let mut folders: Vec<PathBuf> = program.parent().map(Into::into).into_iter().collect();
    if cfg!(windows) {
        if let Some(system) = std::env::var_os("SystemRoot").map(PathBuf::from) {
            folders.extend([system.join("System32"), system]);
        }
    } else {
        folders.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    }
    let mut command = Command::new(program);
    command.env_clear();
    platform::restore_system_environment(&mut command);
    platform::without_console(&mut command);
    if let Ok(path) = std::env::join_paths(folders) {
        command.env("PATH", path);
    }
    command
}

/// Sends a TeX program's temporary files to `folder`.
pub(super) fn temporary_files(command: &mut Command, folder: &Path) {
    command.env("TMPDIR", folder);
    if cfg!(windows) {
        command.env("TEMP", folder).env("TMP", folder);
    }
}

/// A path as TeX reads it in its variables and arguments, which on Windows also takes `/`.
pub(super) fn tex_path(path: &Path) -> Result<String> {
    platform::slashed(path)
        .map(Into::into)
        .ok_or_else(|| "The source folder's path cannot be read by TeX.".into())
}

/// A search path for TeX that tries `folder` before the installed files.
pub(super) fn tex_search(folder: &Path) -> Result<String> {
    let separator = if cfg!(windows) { ';' } else { ':' };
    Ok(format!("{}{separator}", tex_path(folder)?))
}

const UNSAFE_SPECIAL: &str = "The source asks TeX4ht for a file outside this conversion or for another program, so it was not converted to reader text.";

/// Refuses a DVI file whose specials make TeX4ht open a file outside its working folder, run
/// a program, or read a name longer than the 255 bytes it reserves. TeX4ht obeys all three
/// and a paper's source can write any special.
pub(super) fn check_specials(dvi: &[u8]) -> Result<()> {
    let damaged = "The converted document could not be checked before its last step.";
    let mut at = 0;
    while let Some(&operation) = dvi.get(at) {
        let number = |from: usize, bytes: usize| -> Option<usize> {
            let digits = dvi.get(from..from + bytes)?;
            Some(
                digits
                    .iter()
                    .fold(0, |total, digit| total << 8 | usize::from(*digit)),
            )
        };
        let next = at + 1;
        // The operations of a DVI file and the bytes of their operands.
        let operands = match operation {
            0..=127 | 138 | 140..=142 | 147 | 152 | 161 | 166 | 171..=234 => 0,
            128..=131 => usize::from(operation - 127),
            132 | 137 => 8,
            133..=136 => usize::from(operation - 132),
            139 => 44,
            143..=146 => usize::from(operation - 142),
            148..=151 => usize::from(operation - 147),
            153..=156 => usize::from(operation - 152),
            157..=160 => usize::from(operation - 156),
            162..=165 => usize::from(operation - 161),
            167..=170 => usize::from(operation - 166),
            235..=238 => usize::from(operation - 234),
            239..=242 => {
                let bytes = usize::from(operation - 238);
                let length = number(next, bytes).ok_or(damaged)?;
                let from = next + bytes;
                let special = from
                    .checked_add(length)
                    .and_then(|to| dvi.get(from..to))
                    .ok_or(damaged)?;
                if !allowed(special) {
                    return Err(UNSAFE_SPECIAL.into());
                }
                bytes + length
            }
            243..=246 => {
                let bytes = usize::from(operation - 242) + 12;
                let area = number(next + bytes, 1).ok_or(damaged)?;
                let name = number(next + bytes + 1, 1).ok_or(damaged)?;
                bytes + 2 + area + name
            }
            247 => 14 + number(next + 13, 1).ok_or(damaged)?,
            // Only the page index follows the postamble.
            248 => return Ok(()),
            249..=255 => return Err(damaged.into()),
        };
        at = next + operands;
    }
    Err(damaged.into())
}

fn allowed(special: &[u8]) -> bool {
    let Some((head, rest)) = special.split_at_checked(4) else {
        return true;
    };
    if !head.eq_ignore_ascii_case(b"t4ht") {
        return true;
    }
    // A name in the working folder; an empty one goes back to the previous file.
    let local = |name: &[u8]| {
        name.len() < 256
            && !name.starts_with(b".")
            && name
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(byte))
    };
    match rest {
        [b'>', name @ ..] | [b'*', b'<' | b'>', name @ ..] => local(name),
        [b'*', b'!', ..] => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dvi(special: &[u8]) -> Vec<u8> {
        let mut bytes = vec![247, 2];
        bytes.extend([0; 12]);
        bytes.extend([3, b'T', b'e', b'X']);
        bytes.push(139);
        bytes.extend([0; 44]);
        // A font definition and a letter, whose operands must not read as operations.
        bytes.extend([243, 239, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4]);
        bytes.extend(b"cmr1");
        bytes.extend([171, b'A']);
        if let Ok(length) = u8::try_from(special.len()) {
            bytes.extend([239, length]);
        } else {
            bytes.push(242);
            bytes.extend(u32::try_from(special.len()).unwrap().to_be_bytes());
        }
        bytes.extend(special);
        bytes.extend([140, 248, 0, 0]);
        bytes
    }

    #[test]
    fn tex4ht_only_opens_files_of_the_conversion() {
        for special in [
            "t4ht>papertok-1f2e.html",
            "t4ht>",
            "t4ht<papertok-1f2e.html",
            "t4ht*>papertok-1f2e.html",
            "t4ht=<a href=\"https://example.org/x\">",
            "t4ht",
            "ps: /anything",
        ] {
            assert_eq!(
                check_specials(&dvi(special.as_bytes())),
                Ok(()),
                "{special}"
            );
        }
        for special in [
            "t4ht>/home/ada/.bashrc",
            "T4HT>../escaped.html",
            "t4ht>.hidden",
            r"t4ht>C:\Users\Ada\startup.bat",
            "t4ht>C:startup.bat",
            "t4ht*</etc/passwd",
            "t4ht*!touch ran",
            &format!("t4ht*<{}", "a".repeat(256)),
        ] {
            assert_eq!(
                check_specials(&dvi(special.as_bytes())),
                Err(UNSAFE_SPECIAL.into()),
                "{special}"
            );
        }
    }

    #[test]
    fn a_document_that_ends_early_is_not_trusted() {
        let whole = dvi(b"t4ht>papertok.html");
        let end = whole.len() - 3;
        for cut in [0, 20, end - 5, end] {
            assert!(check_specials(&whole[..cut]).is_err(), "{cut}");
        }
    }
}
