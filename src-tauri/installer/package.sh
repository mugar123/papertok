#!/bin/bash
set -euo pipefail
artwork=$(cd "$(dirname "$0")" && pwd)

notarize() {
    local archive=$1
    local ticket_target=$2
    local response
    response=$(xcrun notarytool submit "$archive" --keychain-profile "$PAPERTOK_NOTARY_PROFILE" --wait --output-format json)
    printf '%s\n' "$response"
    python3 -c 'import json, sys; sys.exit(json.load(sys.stdin)["status"] != "Accepted")' <<< "$response"
    xcrun stapler staple "$ticket_target"
    xcrun stapler validate "$ticket_target"
}

if [[ ${1:-} == --notarize && $# == 3 ]]; then
    : "${PAPERTOK_SIGN_IDENTITY:?Set PAPERTOK_SIGN_IDENTITY to your Developer ID Application identity.}"
    : "${PAPERTOK_NOTARY_PROFILE:?Set PAPERTOK_NOTARY_PROFILE to your notarytool Keychain profile.}"
    input=$2
    output_dir=$(cd "$(dirname "$3")" && pwd)
    output="$output_dir/$(basename "$3")"
    [[ "$output" == *.dmg && ! -e "$output" ]] || { echo 'Choose a new output .dmg file.' >&2; exit 1; }
    [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$input/Contents/Info.plist") == app.papertok.desktop ]]
    codesign --verify --deep --strict "$input"
elif [[ $# == 0 ]]; then
    cd "$artwork/../.."
else
    echo 'Usage: package.sh [--notarize "PaperTok Preview.app" output.dmg]' >&2
    exit 1
fi
command -v dmgbuild >/dev/null || { echo 'Install dmgbuild before packaging PaperTok.' >&2; exit 1; }

if [[ $# == 0 ]]; then
    npm run mac:app
    arch=${PAPERTOK_MAC_ARCH:-$(node -p 'process.arch')}
    bundle_dir="$PWD/src-tauri/target/electron"
    app="$bundle_dir/PaperTok Preview-darwin-$arch/PaperTok Preview.app"
    version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
    output="$bundle_dir/PaperTok-Preview-$version-$arch.dmg"
fi

stage=$(mktemp -d "$(dirname "$output")/.build.XXXXXX")
trap 'rm -rf "$stage"' EXIT

if [[ $# != 0 ]]; then
    app="$stage/PaperTok Preview.app"
    ditto "$input" "$app"
    node "$artwork/../../scripts/build-mac.ts" --sign "$app"
    developer_id='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
    codesign --verify --deep --strict -R="identifier \"app.papertok.desktop\" and $developer_id" "$app"
    ditto -c -k --keepParent "$app" "$stage/submission.zip"
    notarize "$stage/submission.zip" "$app"
    spctl --assess --type execute "$app"
fi

dmgbuild -s "$artwork/layout.py" -D "app=$app" -D "artwork=$artwork" PaperTok "$stage/PaperTok.dmg"
if [[ $# != 0 ]]; then
    codesign --timestamp --sign "$PAPERTOK_SIGN_IDENTITY" "$stage/PaperTok.dmg"
    codesign --verify --strict -R="$developer_id" "$stage/PaperTok.dmg"
    notarize "$stage/PaperTok.dmg" "$stage/PaperTok.dmg"
    spctl --assess --type open --context context:primary-signature "$stage/PaperTok.dmg"
fi
hdiutil verify "$stage/PaperTok.dmg"
if [[ $# == 0 ]]; then
    mv "$stage/PaperTok.dmg" "$output"
else
    link "$stage/PaperTok.dmg" "$output"
fi
echo "$output"
