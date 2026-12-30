#!/bin/sh
# Installs herd, and the adapters that you name.
#
#   curl -fsSL https://raw.githubusercontent.com/Karavil/herd/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Karavil/herd/main/install.sh | sh -s -- claude-code codex opencode
#   ./install.sh [--build] [claude-code] [codex] [opencode]
#
# --build compiles herd with blood in place of a download.
# HERD_INSTALL_DIR is where the binary goes (~/.local/bin).
# HERD_DOWNLOAD_URL is the folder of the release files.
set -eu

version=0.1.3
repository=Karavil/herd
directory=${HERD_INSTALL_DIR:-$HOME/.local/bin}
download_url=${HERD_DOWNLOAD_URL:-https://github.com/$repository/releases/download/v$version}

say() { printf '%s\n' "$*"; }
fail() {
  printf 'herd: %s\n' "$*" >&2
  exit 1
}

build=false
adapters=
for argument in "$@"; do
  case $argument in
    --build) build=true ;;
    claude-code | codex | opencode) adapters="$adapters $argument" ;;
    *) fail "unknown argument $argument. Use --build, claude-code, codex or opencode." ;;
  esac
done

scratch=$(mktemp -d)
staged=
trap 'rm -rf "$scratch" ${staged:+"$staged"}' EXIT
trap 'exit 1' HUP INT TERM

# Empty when the script comes through a pipe.
checkout=
if [ -f "$0" ]; then
  checkout=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  [ -f "$checkout/package.blood" ] || checkout=
fi

# Sets source to the files of this version.
find_source() {
  source=${checkout:-$scratch/source}
  [ -d "$source" ] && return
  command -v git >/dev/null || fail "git is not on PATH, and it is needed to get the source."
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$version" "https://github.com/$repository" "$source" ||
    fail "could not get the source of v$version. Nothing was installed."
}

hash_file() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

download() {
  file=herd-linux-x86_64
  command -v curl >/dev/null || fail "curl is not on PATH. Nothing was installed."
  curl -fsSL "$download_url/$file" -o "$scratch/herd" || fail "could not download $download_url/$file. Nothing was installed."
  curl -fsSL "$download_url/$file.sha256" -o "$scratch/sha256" || fail "could not download $download_url/$file.sha256. Nothing was installed."
  read -r expected _ <"$scratch/sha256" || [ -n "$expected" ] || fail "$file.sha256 is empty. Nothing was installed."
  [ "$(hash_file "$scratch/herd")" = "$expected" ] || fail "the checksum of $file is wrong. Nothing was installed."
}

compile() {
  find_source
  say "Building herd from $source"
  (cd "$source" && blood build --release -o "$scratch/herd") || fail "the build failed. Nothing was installed."
}

install_binary() {
  mkdir -p "$directory"
  # In the same directory, so that the move is atomic.
  staged=$(mktemp "$directory/.herd.XXXXXX")
  cp "$scratch/herd" "$staged"
  chmod 755 "$staged"
  mv -f "$staged" "$directory/herd"
  staged=
  say "Installed $directory/herd"
}

check_path() {
  found=$(command -v herd || true)
  if [ -z "$found" ]; then
    say "Warning: $directory is not on PATH, so agents cannot find herd. Add this to the profile of your shell: export PATH=\"$directory:\$PATH\"" >&2
  elif [ "$("$found" --version 2>/dev/null)" != "herd $version" ]; then
    say "Warning: another program is the herd on PATH: $found. Put $directory before it on PATH. Laravel Herd also has a herd command." >&2
  fi
}

install_plugin() {
  command -v "$1" >/dev/null || fail "$1 is not on PATH, so its adapter was not installed."
  "$1" plugin marketplace add "${checkout:-$repository}"
  "$1" plugin "$2" herd@herd
}

install_opencode() {
  command -v opencode >/dev/null || fail "opencode is not on PATH, so its adapter was not installed."
  find_source
  plugins=${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins
  rm -rf "$plugins/herd"
  mkdir -p "$plugins/herd"
  cp -R "$source/adapters/opencode/." "$plugins/herd/"
  # OpenCode 1 loads files from this folder, and OpenCode 2 also loads folders.
  case $(opencode --version) in
    1.*) say 'export { default } from "./herd/src/index.ts";' >"$plugins/herd.js" ;;
    *) rm -f "$plugins/herd.js" ;;
  esac
}

if ! $build && [ "$(uname -s)-$(uname -m)" = Linux-x86_64 ]; then
  download
elif command -v blood >/dev/null; then
  compile
elif $build; then
  fail "--build needs blood on PATH. Nothing was installed."
else
  fail "there is no ready binary for $(uname -s) $(uname -m). Install the Blood compiler, so that blood is on PATH, and run this again to build herd. Nothing was installed."
fi
install_binary
check_path

for adapter in $adapters; do
  case $adapter in
    claude-code)
      install_plugin claude install
      say "Claude Code: installed. Start a new session to use it."
      ;;
    codex)
      install_plugin codex add
      say "Codex: installed, but not active yet. Run /hooks in Codex and trust the herd hooks. Until then, Codex skips them."
      ;;
    opencode)
      install_opencode
      say "OpenCode: installed. Restart OpenCode to use it."
      ;;
  esac
done
