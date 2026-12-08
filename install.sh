#!/bin/sh
# Berlina's installer: downloads a release, checks its signature, puts it in /opt/berlina and runs
# `berlina install`. Run it again to repair; it never deletes your settings or data.
#
#   curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh
#   curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh -s -- --answers answers.env   (no questions)
#
# Read it first if you like:
#   curl -fsSLO https://berlina.mody.cloud/install.sh && less install.sh && sudo sh install.sh
#
# What it checks: SHA256SUMS is signed with Berlina's release key (the public key is below, so a changed
# download fails), and the release tarball matches SHA256SUMS. Only then is anything installed.
# Settings:
#   BERLINA_VERSION      the release to install (default: the one this script was published with)
#   BERLINA_RELEASE_URL  where the release files are (default: its GitHub release; file:// works for tests)
set -eu

VERSION="${BERLINA_VERSION:-__VERSION__}"
RELEASE_URL="${BERLINA_RELEASE_URL:-https://github.com/phycticio/berlina/releases/download/v$VERSION}"
TARGET=/opt/berlina

# Berlina's release signing key (Ed25519). scripts/release.sh writes it in when the release is made.
PUBKEY='__PUBKEY__'

say() { printf '%s\n' "$*"; }
die() { printf 'Berlina: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run it as root: curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh"
case "$PUBKEY" in *BEGIN*) ;; *) die "this install.sh has no release key (it was not made by scripts/release.sh)" ;; esac
case "$VERSION" in __*) die "this install.sh has no version (it was not made by scripts/release.sh)" ;; esac
[ "$(uname -s)" = Linux ] || die "Berlina installs on Linux (Ubuntu 24.04)"
case "$(uname -m)" in x86_64 | aarch64) ;; *) die "unsupported architecture: $(uname -m)" ;; esac
for tool in curl tar openssl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is missing (apt-get install $tool)"
done

WORK=$(mktemp -d /tmp/berlina-install.XXXXXX)
trap 'rm -rf "$WORK"' EXIT INT TERM
TARBALL="berlina-$VERSION.tar.gz"

say "Berlina $VERSION: downloading from $RELEASE_URL"
for f in SHA256SUMS SHA256SUMS.sig "$TARBALL"; do
  curl -fsSL --proto '=https,file' --retry 3 -o "$WORK/$f" "$RELEASE_URL/$f" || die "could not download $f"
done

printf '%s\n' "$PUBKEY" >"$WORK/release.pub"
openssl pkeyutl -verify -pubin -inkey "$WORK/release.pub" -rawin -in "$WORK/SHA256SUMS" -sigfile "$WORK/SHA256SUMS.sig" >/dev/null 2>&1 \
  || die "the release signature does not match Berlina's key: nothing was installed"
(cd "$WORK" && grep " $TARBALL\$" SHA256SUMS | sha256sum -c --status) || die "$TARBALL does not match SHA256SUMS: nothing was installed"
say "Signature and checksum verified"

mkdir -p "$WORK/new"
tar -xzf "$WORK/$TARBALL" -C "$WORK/new" --no-same-owner
[ -x "$WORK/new/bin/berlina" ] || die "the release has no bin/berlina"

# Swap the code in one step; settings (/etc/berlina) and data (/var/lib/berlina, Docker volumes) stay.
# The release that was here stays in $TARGET.prev, so `berlina update` can go back to it.
rm -rf "$TARGET.new"
mv "$WORK/new" "$TARGET.new"
chown -R root:root "$TARGET.new"
if [ -d "$TARGET" ]; then rm -rf "$TARGET.prev"; mv "$TARGET" "$TARGET.prev"; fi
mv "$TARGET.new" "$TARGET"
ln -sf "$TARGET/bin/berlina" /usr/local/bin/berlina
say "Installed in $TARGET"

exec "$TARGET/bin/berlina" install "$@"
