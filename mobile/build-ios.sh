#!/bin/bash
# Build an UNSIGNED AIDJ .ipa on a Mac (Xcode, CocoaPods, Node). Sideloadly,
# AltStore or similar re-sign it with your Apple ID when you install it.
#
#   CAP_SERVER_URL=https://music.example.com mobile/build-ios.sh
#
# Settings (environment):
#   CAP_SERVER_URL  required: the AIDJ server the app loads (your deployment)
#   AIDJ_DEMO_URL   optional: the public demo's address. The sign-in sheet then has "Try the demo"
#   BUILD_DIR       checkout that has the Capacitor CLI (default ~/src/aidj): a
#                   branch without main's tar override, e.g. spike/capacitor-native-audio
#                   (see mobile/README.md for why)
#   NATIVE_DIR      checkout to take the Swift from (default: this script's repo,
#                   normally main)
#   BUILD_NAME      what Settings > Developer > Diagnostics calls this build, e.g. rev46
#                   (default: the commit it was made from)
#   OUT             output folder (default ~/aidj-build); earlier .ipa files are
#                   moved to $OUT/previous, not deleted
set -euo pipefail
export PATH="$HOME/bin:/opt/local/bin:/opt/local/sbin:/opt/homebrew/bin:/usr/local/bin:$PATH" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 CI=1
: "${CAP_SERVER_URL:?set CAP_SERVER_URL to your AIDJ server, e.g. https://music.example.com}"
export CAP_SERVER_URL
BUILD_DIR=${BUILD_DIR:-$HOME/src/aidj}
NATIVE_DIR=${NATIVE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
OUT=${OUT:-$HOME/aidj-build}
step(){ echo; echo "### $(date +%T) $*"; }

cd "$BUILD_DIR"
echo "build: $BUILD_DIR ($(git branch --show-current 2>/dev/null || echo '?'))"
echo "swift: $NATIVE_DIR ($(git -C "$NATIVE_DIR" rev-parse --short HEAD 2>/dev/null || echo '?'))"
echo "server: $CAP_SERVER_URL"

# Installed for this very lock file already: nothing to do. It has taken up to 12 minutes.
if cmp -s package-lock.json node_modules/.installed-lock.json; then
  step "npm ci: nothing new, skipped"
else
  step "npm ci (scripts skipped: only the Capacitor CLI is needed here)"
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  cp package-lock.json node_modules/.installed-lock.json
fi

step "cap add ios (fresh project every build)"
rm -rf ios
npx cap add ios

step "copy the native sources into the App target"
# The Capacitor bridge (mobile/ios-plugin) and the Capacitor-free core
# (mobile/ios/AIDJKit/Sources), flat into the target: one module, no imports.
SRC_DIRS=()
for d in "$NATIVE_DIR/mobile/ios-plugin" "$NATIVE_DIR/mobile/ios/AIDJKit/Sources"; do [ -d "$d" ] && SRC_DIRS+=("$d"); done
[ ${#SRC_DIRS[@]} -gt 0 ] || { echo "no mobile/ios-plugin under $NATIVE_DIR"; exit 1; }
NATIVE_SRC=$(find "${SRC_DIRS[@]}" -type f \( -name '*.swift' -o -name '*.m' \) | sort)
[ -n "$NATIVE_SRC" ] || { echo "no native sources under $NATIVE_DIR/mobile"; exit 1; }
cp $NATIVE_SRC ios/App/App/
export NATIVE_FILES=$(for f in $NATIVE_SRC; do basename "$f"; done | tr '\n' ' ')
echo "native sources: $NATIVE_FILES"

# Capacitor 6 only auto-registers npm plugins (packageClassList); an in-app
# plugin must be registered by hand from a CAPBridgeViewController subclass.
cat > ios/App/App/MainViewController.swift <<'SW'
import UIKit
import Capacitor

class MainViewController: CAPBridgeViewController {
    override func instanceDescriptor() -> InstanceDescriptor { ServerChoice.apply(to: super.instanceDescriptor()) }

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(NativeAudioPlugin())
    }

    // The native app shell (NativeShell.swift) makes this web view one of its tabs.
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        DispatchQueue.main.async { NativeShell.install(web: self) }
    }
}
SW
sed -i '' 's/customClass="CAPBridgeViewController" customModule="Capacitor"/customClass="MainViewController" customModule="App" customModuleProvider="target"/' ios/App/App/Base.lproj/Main.storyboard
grep -q 'customClass="MainViewController"' ios/App/App/Base.lproj/Main.storyboard || { echo "storyboard patch failed"; exit 1; }
RUBY=$(head -1 "$(command -v pod)" | sed 's/^#!//; s/ .*//')
"$RUBY" - <<'RB'
require 'xcodeproj'
p = Xcodeproj::Project.open('ios/App/App.xcodeproj')
t = p.targets.find { |x| x.name == 'App' }
g = p.main_group.find_subpath('App', false) or abort 'App group not found'
(ENV.fetch('NATIVE_FILES').split + ['MainViewController.swift']).each do |f|
  next if g.files.any? { |r| r.path == f }
  ref = g.new_reference(f)
  t.source_build_phase.add_file_reference(ref)
  puts "added #{f} to target App"
end
p.save
RB

step "Info.plist: UIBackgroundModes = [audio]"
PL=ios/App/App/Info.plist
/usr/libexec/PlistBuddy -c "Print :UIBackgroundModes" "$PL" >/dev/null 2>&1 || /usr/libexec/PlistBuddy -c "Add :UIBackgroundModes array" "$PL"
/usr/libexec/PlistBuddy -c "Print :UIBackgroundModes" "$PL" | grep -qw audio || /usr/libexec/PlistBuddy -c "Add :UIBackgroundModes: string audio" "$PL"
/usr/libexec/PlistBuddy -c "Print :UIBackgroundModes" "$PL"

step "Info.plist: which build this is"
# Every build is "1.0 (1)" to iOS. Shown in Diagnostics and written to the log.
COMMIT=$(git -C "$NATIVE_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)
[ -z "$(git -C "$NATIVE_DIR" status --porcelain 2>/dev/null)" ] || COMMIT="$COMMIT+" # with changes not committed yet
plutil -replace AIDJBuild -string "${BUILD_NAME:-$COMMIT} · $(date '+%b %-d %H:%M')" "$PL"
plutil -replace AIDJCommit -string "$COMMIT" "$PL"
plutil -extract AIDJBuild raw "$PL"
[ -z "${AIDJ_DEMO_URL:-}" ] || { plutil -replace AIDJDemoServer -string "$AIDJ_DEMO_URL" "$PL"; echo "demo: $AIDJ_DEMO_URL"; }

step "cap sync ios"
npx cap sync ios

step "offline page (server.errorPath)"
# Shown when the server can't load: opens the native offline screen. Patched in
# here so it works whatever checkout builds (BUILD_DIR's config may predate it).
cp "$NATIVE_DIR/mobile/www/offline.html" ios/App/App/public/offline.html
node -e '
const f = "ios/App/App/capacitor.config.json";
const c = JSON.parse(require("fs").readFileSync(f, "utf8"));
c.server = { ...(c.server || {}), errorPath: "offline.html" };
require("fs").writeFileSync(f, JSON.stringify(c, null, 2));
console.log("errorPath:", c.server.errorPath, "url:", c.server.url);
'

step "xcodebuild archive (unsigned, Release, iphoneos)"
mkdir -p "$OUT/previous"
find "$OUT" -maxdepth 1 -name '*.ipa' -exec mv {} "$OUT/previous/" \;
rm -rf "$OUT/AIDJ.xcarchive" "$OUT/Payload" "$OUT/xcodebuild.log"
xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -archivePath "$OUT/AIDJ.xcarchive" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  archive > "$OUT/xcodebuild.log" 2>&1 || { grep -E "error:|\*\* ARCHIVE FAILED" "$OUT/xcodebuild.log" | head -30; exit 1; }
grep -E "\*\* ARCHIVE SUCCEEDED" "$OUT/xcodebuild.log"
grep -E "warning:" "$OUT/xcodebuild.log" | grep "ios/App/App/" | sort -u || true

step "package .ipa"
cd "$OUT"; mkdir -p Payload
cp -R AIDJ.xcarchive/Products/Applications/App.app Payload/
zip -qry AIDJ-unsigned.ipa Payload; rm -rf Payload
ls -lh "$OUT/AIDJ-unsigned.ipa"
/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" -c "Print :MinimumOSVersion" -c "Print :UIBackgroundModes" "$OUT/AIDJ.xcarchive/Products/Applications/App.app/Info.plist"
echo BUILD-OK
