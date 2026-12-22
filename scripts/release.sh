#!/bin/bash
# Makes a Berlina release: the code tarball, install.sh with the version and the signing key written in,
# SHA256SUMS and its Ed25519 signature. Upload the four files to the GitHub release v<VERSION>.
#   bash scripts/release.sh VERSION APP_IMAGE SIGNING_KEY.pem OUT_DIR
#     APP_IMAGE        the app image installs pull, pinned by digest: ghcr.io/<owner>/berlina-app@sha256:…
#                      (the images workflow prints it); a local name such as berlina-app:0.1.0 for tests
#     CADDY_IMAGE      (optional, from the environment) Berlina's Caddy image, pinned the same way
#                      (ghcr.io/<owner>/berlina-caddy@sha256:…); without it, installs build caddy/ themselves
#     SIGNING_KEY.pem  Berlina's release key (Ed25519, private). Keep it offline; make one once with:
#                      openssl genpkey -algorithm ed25519 -out berlina-release.pem
# Needs OpenSSL 3 or newer (Homebrew's on a Mac) and git. Only committed files go in (a release is made from a
# commit), never keys (*.pem, *.key, ssl/), settings, secrets, PRIVATE.md or generated files.
#   --dirty  (tests only) also takes changed and new files that git doesn't ignore
set -euo pipefail
cd "$(dirname "$0")/.."
DIRTY=0; if [ "${1:-}" = --dirty ]; then DIRTY=1; shift; fi
[ $# = 4 ] || { sed -n '2,12p' "$0"; exit 1; }
if [ $DIRTY = 0 ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "There are uncommitted changes: commit them first (or --dirty for a test release)." >&2; exit 1
fi
VERSION=$1 IMAGE=$2 KEY=$3 OUT=$4
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.]+)?$ ]] || { echo "VERSION must look like 1.2.3" >&2; exit 1; }
OPENSSL=$(command -v /opt/homebrew/bin/openssl || command -v openssl)
"$OPENSSL" version | grep -qE '^OpenSSL [3-9]' || { echo "needs OpenSSL 3 or newer (found: $("$OPENSSL" version))" >&2; exit 1; }

mkdir -p "$OUT"
STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
NAME="berlina-$VERSION"

# What goes in: the committed files (with --dirty, the working tree's), minus what a server never needs.
if [ $DIRTY = 1 ]; then git ls-files --cached --others --exclude-standard -z; else git ls-files --cached -z; fi \
  | tr '\0' '\n' \
  | grep -vE '^(tickets/|\.github/|ssl/|PRIVATE\.md$|README\.md\.before|.*\.before-)' \
  | grep -vE '\.(pem|key|p12)$' \
  | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done >"$STAGE/files"
mkdir -p "$STAGE/$NAME"
tar -cf - -T "$STAGE/files" | tar -xf - -C "$STAGE/$NAME"
PUB=$("$OPENSSL" pkey -in "$KEY" -pubout)
# The public key travels in release.env too: `berlina update` checks the next release with the key it already has.
printf 'BERLINA_VERSION=%s\nBERLINA_APP_IMAGE=%s\nBERLINA_RELEASE_PUBKEY=%s\n' "$VERSION" "$IMAGE" "$(printf '%s\n' "$PUB" | base64 | tr -d '\n')" >"$STAGE/$NAME/release.env"
if [ -n "${CADDY_IMAGE:-}" ]; then printf 'BERLINA_CADDY_IMAGE=%s\n' "$CADDY_IMAGE" >>"$STAGE/$NAME/release.env"; fi
chmod +x "$STAGE/$NAME/bin/berlina"
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$OUT/$NAME.tar.gz" -C "$STAGE/$NAME" . 2>/dev/null \
  || COPYFILE_DISABLE=1 tar -czf "$OUT/$NAME.tar.gz" -C "$STAGE/$NAME" .

# install.sh with this version and the public half of the key.
script=$(<install.sh)
script=${script//__VERSION__/$VERSION}
script=${script/__PUBKEY__/$PUB}
printf '%s\n' "$script" >"$OUT/install.sh"

(cd "$OUT" && shasum -a 256 "$NAME.tar.gz" install.sh >SHA256SUMS)
"$OPENSSL" pkeyutl -sign -inkey "$KEY" -rawin -in "$OUT/SHA256SUMS" -out "$OUT/SHA256SUMS.sig"
"$OPENSSL" pkeyutl -verify -pubin -inkey <(printf '%s\n' "$PUB") -rawin -in "$OUT/SHA256SUMS" -sigfile "$OUT/SHA256SUMS.sig" >/dev/null
echo "Release $VERSION in $OUT:"
ls -l "$OUT" | sed 1d
echo "Files in the tarball: $(wc -l <"$STAGE/files" | tr -d ' ')"
