use std::{env, path::PathBuf};

fn main() {
    // Only the macOS sign-in session uses the Apple app's Firebase key; elsewhere the
    // Electron main process signs in.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        apple_api_key();
    }
    napi_build::setup();
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Hands the public Apple Firebase API key to `src/provider.rs`, from the registered app's
/// plist or, without one, from the key itself.
fn apple_api_key() {
    for variable in [
        "PAPERTOK_FIREBASE_PLIST",
        "PAPERTOK_APPLE_API_KEY",
        "PAPERTOK_ALLOW_NO_FIREBASE_PLIST",
    ] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    let key = if let Some(path) = env::var_os("PAPERTOK_FIREBASE_PLIST") {
        key_from_plist(PathBuf::from(path))
    } else if let Ok(key) = env::var("PAPERTOK_APPLE_API_KEY") {
        assert!(
            valid_key(&key),
            "invalid public Apple Firebase API key in PAPERTOK_APPLE_API_KEY"
        );
        key
    } else if env::var("PROFILE").as_deref() == Ok("release")
        && env::var("PAPERTOK_ALLOW_NO_FIREBASE_PLIST").as_deref() != Ok("1")
    {
        panic!("Set PAPERTOK_FIREBASE_PLIST to the registered PaperTok Apple app's public Firebase plist before packaging.");
    } else {
        return;
    };
    println!("cargo:rustc-env=PAPERTOK_APPLE_API_KEY={key}");
}

fn key_from_plist(path: PathBuf) -> String {
    let config = plist::Value::from_file(&path).expect("could not open the Apple Firebase plist");
    let fields = config
        .as_dictionary()
        .expect("invalid Apple Firebase plist");
    for (field, expected) in [
        ("BUNDLE_ID", "app.papertok.desktop"),
        ("GOOGLE_APP_ID", "1:310243065214:ios:ebd9da5ab8cd4a9554c72f"),
        ("PROJECT_ID", "papertok-168df"),
    ] {
        assert_eq!(
            fields.get(field).and_then(plist::Value::as_string),
            Some(expected),
            "Firebase app mismatch in {field}"
        );
    }
    println!("cargo:rerun-if-changed={}", path.display());
    fields
        .get("API_KEY")
        .and_then(plist::Value::as_string)
        .filter(|key| valid_key(key))
        .expect("missing or invalid public Apple Firebase API key")
        .to_owned()
}
