#!/usr/bin/env bash
# Signs a release tag with a Touch ID key held in this Mac's Secure Enclave (macOS 26+).
# The Release workflow publishes only a tag signed by this key.
#
#   scripts/release-tag.sh setup     once per Mac: create the key and print the line for
#                                    the RELEASE_ALLOWED_SIGNERS variable
#   scripts/release-tag.sh vX.Y.Z    sign the tag on origin/main (Touch ID) and push it
set -euo pipefail

dir="${RELEASE_KEY_DIR:-$HOME/.config/kaltura-release}"
key="$dir/id_release" # a handle to the Secure Enclave key, not the private key itself
label=kaltura-release
export SSH_SK_PROVIDER="${SSH_SK_PROVIDER:-/usr/lib/ssh-keychain.dylib}"

die() { echo "error: $*" >&2; exit 1; }
signer_line() { printf 'release namespaces="git" %s\n' "$(cut -d' ' -f1,2 "$key.pub")"; }
# Fingerprint of the Secure Enclave identity with our label, empty when there is none.
identity() { sc_auth list-ctk-identities -t ssh | awk -v l="$label" '$4 == l { print $2; exit }'; }

setup() {
  if [ ! -f "$key" ]; then
    command -v sc_auth >/dev/null || die "sc_auth not found: this needs macOS 26 or later"
    [ -n "$(identity)" ] || sc_auth create-ctk-identity -l "$label" -k p-256-ne -t bio
    local fp tmp pub found=''
    fp="$(identity)"
    [ -n "$fp" ] || die "no Secure Enclave identity named $label"
    tmp="$(mktemp -d)"
    echo "Press Enter if asked for a PIN."
    (cd "$tmp" && ssh-keygen -w "$SSH_SK_PROVIDER" -K -N '')
    for pub in "$tmp"/*.pub; do
      if [ "$(ssh-keygen -lf "$pub" | awk '{ print $2 }')" = "$fp" ]; then found="${pub%.pub}"; fi
    done
    [ -n "$found" ] || die "the exported keys do not include $label ($fp)"
    mkdir -p "$dir" && chmod 700 "$dir"
    mv "$found" "$key" && mv "$found.pub" "$key.pub"
    rm -rf "$tmp"
  fi
  echo "Test signature: touch the sensor."
  local check
  check="$(mktemp -d)"
  echo test > "$check/msg"
  signer_line > "$check/allowed"
  ssh-keygen -Y sign -n git -f "$key" "$check/msg"
  ssh-keygen -Y verify -n git -I release -f "$check/allowed" -s "$check/msg.sig" < "$check/msg" \
    || die "the test signature does not verify: do not use this key"
  rm -rf "$check"
  echo
  echo "Set this as the RELEASE_ALLOWED_SIGNERS variable of the release environment:"
  signer_line
}

sign_and_push() {
  local tag="$1" version allowed
  [ -f "$key" ] || die "no release key: run '$0 setup' first"
  git fetch -q --tags origin main
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then die "tag $tag already exists"; fi
  version="$(git show origin/main:package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
  [ "v$version" = "$tag" ] || die "package.json on origin/main is at $version, not ${tag#v}"
  git cat-file -e "origin/main:.github/release-notes/$tag.md" 2>/dev/null || die "origin/main has no release notes for $tag"
  echo "Signing $tag at: $(git log -1 --format='%h %s' origin/main)"
  git -c gpg.format=ssh -c user.signingkey="$key" tag -s -m "$tag" "$tag" origin/main
  allowed="$(mktemp)"
  signer_line > "$allowed"
  git -c gpg.ssh.allowedSignersFile="$allowed" verify-tag "$tag" || { git tag -d "$tag"; die "the new signature does not verify"; }
  rm -f "$allowed"
  git push origin "refs/tags/$tag"
  echo "Now run the Release workflow on main with version ${tag#v} and dry_run off."
}

case "${1:-}" in
  setup) setup ;;
  v[0-9]*.[0-9]*.[0-9]*) sign_and_push "$1" ;;
  *) die "usage: $0 setup | vX.Y.Z" ;;
esac
