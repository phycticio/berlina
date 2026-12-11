#!/bin/sh
# Berlina's installer: downloads a release, checks its signature, puts it in /opt/berlina (Linux) or ~/berlina
# (Mac) and runs `berlina install`. Run it again to repair; it never deletes your settings or data.
#
#   curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh   (Ubuntu 24.04)
#   curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sh        (a Mac: no sudo)
#   curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh -s -- --answers answers.env
#
# On a Mac it needs Homebrew (https://brew.sh; offered when missing) and adds Homebrew's bash and OpenSSL 3:
# macOS's own OpenSSL can't check the release signature.
#
# Read it first if you like:
#   curl -fsSLO https://github.com/phycticio/berlina/releases/latest/download/install.sh && less install.sh && sudo sh install.sh
#
# What it checks: SHA256SUMS is signed with Berlina's release key (the public key is below, so a changed
# download fails), and the release tarball matches SHA256SUMS. Only then is anything installed.
# Settings:
#   BERLINA_VERSION      the release to install (default: the one this script was published with)
#   BERLINA_RELEASE_URL  where the release files are (default: its GitHub release; file:// works for tests)
#   BERLINA_DIR          Mac only: where the code goes (default ~/berlina)
set -eu

VERSION="${BERLINA_VERSION:-__VERSION__}"
RELEASE_URL="${BERLINA_RELEASE_URL:-https://github.com/phycticio/berlina/releases/download/v$VERSION}"

# Berlina's release signing key (Ed25519). scripts/release.sh writes it in when the release is made.
PUBKEY='__PUBKEY__'

say() { printf '%s\n' "$*"; }
die() { printf 'Berlina: %s\n' "$*" >&2; exit 1; }

case "$PUBKEY" in *BEGIN*) ;; *) die "this install.sh has no release key (it was not made by scripts/release.sh)" ;; esac
case "$VERSION" in __*) die "this install.sh has no version (it was not made by scripts/release.sh)" ;; esac
case "$(uname -s)" in
  Linux)
    [ "$(id -u)" = 0 ] || die "run it as root: curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh"
    case "$(uname -m)" in x86_64 | aarch64) ;; *) die "unsupported architecture: $(uname -m)" ;; esac
    for tool in curl tar openssl sha256sum; do
      command -v "$tool" >/dev/null 2>&1 || die "$tool is missing (apt-get install $tool)"
    done
    TARGET=/opt/berlina LINK=/usr/local/bin/berlina OPENSSL=openssl
    sums_ok() { sha256sum -c --status; }
    ;;
  Darwin)
    [ "$(id -u)" != 0 ] || die "on a Mac, run it without sudo: curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sh"
    [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || die "Berlina needs macOS 14 or newer (this is $(sw_vers -productVersion))"
    case "$(uname -m)" in x86_64 | arm64) ;; *) die "unsupported architecture: $(uname -m)" ;; esac
    brew_path() { for p in /opt/homebrew/bin /usr/local/bin; do [ -x "$p/brew" ] && PATH="$p:$PATH"; done; export PATH; }
    brew_path
    if ! command -v brew >/dev/null 2>&1; then
      if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
        say "Berlina needs Homebrew (https://brew.sh). Installing it now: it asks for this Mac's password."
        /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/tty || die "Homebrew did not install"
        brew_path
      fi
      command -v brew >/dev/null 2>&1 || die "install Homebrew first (https://brew.sh), then run this again"
    fi
    for f in bash openssl@3; do
      brew list --formula "$f" >/dev/null 2>&1 || HOMEBREW_NO_AUTO_UPDATE=1 brew install --quiet "$f" >/dev/null || die "brew install $f failed"
    done
    TARGET=${BERLINA_DIR:-$HOME/berlina} LINK="$(brew --prefix)/bin/berlina" OPENSSL="$(brew --prefix openssl@3)/bin/openssl"
    sums_ok() { shasum -a 256 -c -s; }
    ;;
  *) die "Berlina installs on Ubuntu 24.04 or macOS 14 and newer" ;;
esac

WORK=$(mktemp -d /tmp/berlina-install.XXXXXX)
trap 'rm -rf "$WORK"' EXIT INT TERM
TARBALL="berlina-$VERSION.tar.gz"

say "Berlina $VERSION: downloading from $RELEASE_URL"
for f in SHA256SUMS SHA256SUMS.sig "$TARBALL"; do
  curl -fsSL --proto '=https,file' --retry 3 -o "$WORK/$f" "$RELEASE_URL/$f" || die "could not download $f"
done

printf '%s\n' "$PUBKEY" >"$WORK/release.pub"
"$OPENSSL" pkeyutl -verify -pubin -inkey "$WORK/release.pub" -rawin -in "$WORK/SHA256SUMS" -sigfile "$WORK/SHA256SUMS.sig" >/dev/null 2>&1 \
  || die "the release signature does not match Berlina's key: nothing was installed"
(cd "$WORK" && grep " $TARBALL\$" SHA256SUMS | sums_ok) || die "$TARBALL does not match SHA256SUMS: nothing was installed"
say "Signature and checksum verified"

mkdir -p "$WORK/new"
tar -xzf "$WORK/$TARBALL" -C "$WORK/new" --no-same-owner
[ -x "$WORK/new/bin/berlina" ] || die "the release has no bin/berlina"

# Swap the code in one step; settings (/etc/berlina or ~/berlina-control) and data (Docker volumes) stay.
# The release that was here stays in $TARGET.prev, so `berlina update` can go back to it.
rm -rf "$TARGET.new"
mv "$WORK/new" "$TARGET.new"
[ "$(id -u)" != 0 ] || chown -R root:root "$TARGET.new"
if [ -d "$TARGET" ]; then rm -rf "$TARGET.prev"; mv "$TARGET" "$TARGET.prev"; fi
mv "$TARGET.new" "$TARGET"
ln -sf "$TARGET/bin/berlina" "$LINK"
say "Installed in $TARGET"

exec "$TARGET/bin/berlina" install "$@"
