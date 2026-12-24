//! Writing a project file's whole text, for a tool that writes rather than
//! edits: the Agent's MCP host (`crates/lattice-gpui/src/mcp/tools.rs`).
//!
//! Every other write in the app is an edit (an editor's transaction, a
//! reference's mutation, a tree entry's rename), because an edit has to merge
//! with what changed under it. A tool that says "write this file" means the
//! whole file, so this is one plain write, scoped by the same path guard as
//! every other file operation.

use std::fs;
use std::path::{Path, PathBuf};

use super::paths::{creation_path, extension, validate_user_entry};
use crate::util::err;

/// The largest text this writes, as reading measures it (`tree.rs`'s
/// `MAX_CLASSIFIED_TEXT_BYTES`).
const MAX_WRITE_BYTES: u64 = 8 * 1024 * 1024;

/// Where [`write_text`] would write: resolved inside the project (no
/// traversal, no absolute path, no symbolic link on the way), creating the
/// folders it is missing, and never a bibliography or a reserved folder
/// (`.research`, and anything else the user-facing file operations refuse).
pub fn writable_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    if extension(Path::new(relative)).as_deref() == Some("bib") {
        return Err(
            "A bibliography is changed with cite and upgrade_bibliography, not by writing the file."
                .to_string(),
        );
    }
    validate_user_entry(relative)?;
    creation_path(root, relative)
}

/// Write `text` as the whole content of the project file `relative`, from
/// scratch or over what is there.
///
/// The bibliography is not a file anything writes whole: a `.bib` entry is
/// added, upgraded or removed through the mutations that parse and verify it
/// (`crate::papers`), so this refuses a bibliography outright rather than let
/// a tool overwrite one it does not understand.
pub fn write_text(root: &Path, relative: &str, text: &str) -> Result<(), String> {
    if text.len() as u64 > MAX_WRITE_BYTES {
        return Err(format!(
            "This text is too large to write ({:} bytes; the limit is {MAX_WRITE_BYTES} bytes).",
            text.len()
        ));
    }
    let path = writable_path(root, relative)?;
    fs::write(&path, text).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::test_support::Fixture;

    // The MCP host's write tool (lattice#1454): a text file is written from
    // scratch or over what is there, inside the project, and never a
    // bibliography, whose entries only the citation tools may change.
    #[test]
    fn a_text_file_writes_inside_the_project_and_never_a_bibliography() {
        let fixture = Fixture::empty("write-text");
        let root = &fixture.root;
        fs::write(root.join("main.tex"), "old").unwrap();
        write_text(root, "main.tex", "new").unwrap();
        assert_eq!(fs::read_to_string(root.join("main.tex")).unwrap(), "new");
        // A missing folder is made, as the tree's own create does.
        write_text(root, "chapters/one.tex", "first").unwrap();
        assert_eq!(fs::read_to_string(root.join("chapters/one.tex")).unwrap(), "first");
        for refused in [
            "../outside.tex",
            "/tmp/outside.tex",
            "references.bib",
            "notes.BIB",
            ".research/cache/answers.tex",
        ] {
            assert!(write_text(root, refused, "x").is_err(), "{refused} was written");
        }
        assert!(!root.parent().unwrap().join("outside.tex").exists());
        assert!(!root.join(".research/cache/answers.tex").exists());
        // A symbolic link on the way is not a way out of the project.
        #[cfg(unix)]
        {
            let outside = root.parent().unwrap().join("linked");
            fs::create_dir_all(&outside).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
            assert!(write_text(root, "escape/here.tex", "x").is_err());
            assert!(!outside.join("here.tex").exists());
        }
        assert!(writable_path(root, "chapters/two.tex").is_ok());
        assert!(writable_path(root, "../two.tex").is_err());
    }
}
