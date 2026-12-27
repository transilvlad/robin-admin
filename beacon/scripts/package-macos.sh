#!/usr/bin/env bash
# Builds dist/robin-beacon-darwin-universal and its .zip app. Run from beacon/ on macOS with
# BEACON_VERSION set. Signs ad hoc unless a certificate is configured (see doc/beacon.md).
set -euo pipefail

all_or_none() {
  local label=$1 given=0 name
  shift
  for name in "$@"; do
    if [ -n "${!name:-}" ]; then given=$((given + 1)); fi
  done
  if [ "$given" -ne 0 ] && [ "$given" -ne $# ]; then
    echo "$label needs all of: $*" >&2
    exit 1
  fi
}
all_or_none "macOS signing" BEACON_MACOS_CERTIFICATE BEACON_MACOS_CERTIFICATE_PASSWORD
all_or_none "Notarization" BEACON_NOTARY_KEY BEACON_NOTARY_KEY_ID BEACON_NOTARY_ISSUER_ID
if [ -n "${BEACON_NOTARY_KEY:-}" ] && [ -z "${BEACON_MACOS_CERTIFICATE:-}" ]; then
  echo "Notarization needs a macOS signing certificate" >&2
  exit 1
fi

brand=$(go run ./cmd/beacon-branding)
name=$(sed -n 's/^BEACON_NAME=//p' <<<"$brand")
bundle_id=$(sed -n 's/^BEACON_MACOS_BUNDLE_ID=//p' <<<"$brand")
binary=dist/robin-beacon-darwin-universal
app="package/$name.app"
contents="$app/Contents"
iconset=package/beacon.iconset
mkdir -p dist "$contents/MacOS" "$contents/Resources" "$iconset"

secrets=$(mktemp -d)
keychain="$secrets/signing.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$secrets"
}
trap cleanup EXIT

sign=(codesign --force --sign -)
if [ -n "${BEACON_MACOS_CERTIFICATE:-}" ]; then
  printf '%s' "$BEACON_MACOS_CERTIFICATE" | base64 --decode > "$secrets/certificate.p12"
  keychain_password=$(openssl rand -hex 24)
  security create-keychain -p "$keychain_password" "$keychain"
  security set-keychain-settings -lut 21600 "$keychain"
  security unlock-keychain -p "$keychain_password" "$keychain"
  security import "$secrets/certificate.p12" -k "$keychain" -P "$BEACON_MACOS_CERTIFICATE_PASSWORD" \
    -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null
  existing=()
  while IFS= read -r line; do
    existing+=("$(sed 's/^ *"//; s/"$//' <<<"$line")")
  done < <(security list-keychains -d user)
  security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
  identity=$(security find-identity -v -p codesigning "$keychain" | awk '/"Developer ID Application:/ && !id { id = $2 } END { print id }')
  if [ -z "$identity" ]; then
    echo "The certificate holds no valid Developer ID Application identity" >&2
    exit 1
  fi
  sign=(codesign --force --sign "$identity" --options runtime --timestamp)
fi

for arch in amd64 arm64; do
  go run ./cmd/beacon-licenses -goos darwin -goarch "$arch" -output "$contents/Resources/third-party-licenses"
  clang_arch=$arch
  if [ "$arch" = amd64 ]; then clang_arch=x86_64; fi
  CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" CC="clang -arch $clang_arch" go build -trimpath \
    -ldflags "-s -w -X main.version=$BEACON_VERSION -X main.updatePublicKey=${BEACON_UPDATE_PUBLIC_KEY:-}" \
    -o "package/beacon-$arch" .
done
lipo -create package/beacon-amd64 package/beacon-arm64 -output "$binary"
cp "$binary" "$contents/MacOS/RobinBeacon"
"${sign[@]}" --identifier "$bundle_id" "$binary"
cp ../LICENSE "$contents/Resources/LICENSE.txt"

for size in 16 32 128 256 512; do
  double=$((size * 2))
  sips -z "$size" "$size" branding/icon.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
  sips -z "$double" "$double" branding/icon.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$contents/Resources/beacon.icns"

short_version=${BEACON_VERSION#v}
short_version=${short_version%%-*}
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string $bundle_id" \
  -c "Add :CFBundleName string $name" -c "Add :CFBundleDisplayName string $name" \
  -c 'Add :CFBundleExecutable string RobinBeacon' -c 'Add :CFBundlePackageType string APPL' \
  -c 'Add :CFBundleIconFile string beacon' -c 'Add :LSUIElement bool true' \
  -c "Add :CFBundleShortVersionString string $short_version" "$contents/Info.plist"
"${sign[@]}" "$app"
codesign --verify --deep --strict "$app"

if [ -n "${BEACON_NOTARY_KEY:-}" ]; then
  printf '%s' "$BEACON_NOTARY_KEY" | base64 --decode > "$secrets/notary.p8"
  ditto -c -k --keepParent "$app" package/notarize.zip
  xcrun notarytool submit package/notarize.zip --key "$secrets/notary.p8" \
    --key-id "$BEACON_NOTARY_KEY_ID" --issuer "$BEACON_NOTARY_ISSUER_ID" --wait
  # Fails when Apple did not accept the app.
  xcrun stapler staple "$app"
fi
ditto -c -k --sequesterRsrc --keepParent "$app" "$binary.zip"
