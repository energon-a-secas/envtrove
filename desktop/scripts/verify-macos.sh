#!/bin/bash
# Check both distributable copies before the draft can go public.
set -euo pipefail
: "${1:?Pass the universal DMG}" "${2:?Pass the updater tarball}" "${3:?Pass the Apple team ID}"
work=$(mktemp -d)
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then
    hdiutil detach "$work/disk" -quiet || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT
verify_app() {
  local app="$1" binary details
  codesign --verify --deep --strict --verbose=2 "$app"
  local executable
  executable=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$app/Contents/Info.plist")
  for binary in "$app/Contents/MacOS/$executable" "$app/Contents/MacOS/envtrove-bridge"; do
    details=$(codesign -dv --verbose=4 "$binary" 2>&1)
    grep -Fx "TeamIdentifier=$3" <<< "$details"
    grep -F 'Authority=Developer ID Application:' <<< "$details"
    grep -E 'flags=.*runtime' <<< "$details"
    archs=$(lipo -archs "$binary")
    [[ " $archs " == *" arm64 "* && " $archs " == *" x86_64 "* ]]
  done
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=4 "$app"
  echo "Verified $2"
}
mkdir "$work/update"
tar -xzf "$2" -C "$work/update"
verify_app "$work/update/Envtrove.app" "updater archive" "$3"
hdiutil attach -readonly -nobrowse -mountpoint "$work/disk" "$1" -quiet
mounted=true
verify_app "$work/disk/Envtrove.app" "disk image contents" "$3"
