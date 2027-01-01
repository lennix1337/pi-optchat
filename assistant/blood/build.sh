#!/usr/bin/env bash
# Builds the assistant's service into bin/assistant, unless the one there already comes from these sources.
# With --test, runs `blood test` using the cached toolchain and system library links instead of building.
# The compiler stays in the user's cache. The program it replaces stays beside it as bin/assistant.previous.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
mode=build
if [ "$#" -gt 1 ]; then
  echo "usage: build.sh [--test]" >&2
  exit 2
fi
case "${1:-}" in
  "") ;;
  --test) mode=test ;;
  *) echo "usage: build.sh [--test]" >&2; exit 2 ;;
esac
version=0.0.30
case "$(uname -s)-$(uname -m)" in
  Linux-aarch64) name=linux-arm64 sum=db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387 ;;
  Linux-x86_64) name=linux-x86_64 sum=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab ;;
  *) echo "the service is built and runs only on Linux (arm64, x86_64)" >&2; exit 1 ;;
esac
mkdir -p bin
exec 9>bin/.lock
flock 9
if [ "$mode" = build ]; then
  sources="$(cat ./*.blood package.lock build.sh | sha256sum | cut -d' ' -f1)"
  [ -x bin/assistant ] && [ "$(cat bin/assistant.sources 2>/dev/null)" = "$sources" ] && exit 0
fi
toolchain="$HOME/.cache/blood/toolchain-$version"
if [ ! -x "$toolchain/blood" ]; then
  mkdir -p "$HOME/.cache/blood"
  fresh="$(mktemp -d "$HOME/.cache/blood/fresh-XXXXXX")"
  trap 'rm -rf "$fresh"' EXIT
  curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$name.tar.gz" -o "$fresh/blood.tar.gz"
  echo "$sum  $fresh/blood.tar.gz" | sha256sum -c --quiet
  mkdir "$fresh/toolchain"
  tar xzf "$fresh/blood.tar.gz" -C "$fresh/toolchain"
  mv "$fresh/toolchain" "$toolchain"
fi
# The linker looks for names without a version, which only the development packages install.
links="$(mktemp -d)"
trap 'rm -rf "$links" ${fresh:+"$fresh"}' EXIT
for library in ssl crypto sqlite3; do
  found="$(ldconfig -p | awk -v name="lib$library.so" 'index($1, name) == 1 && !seen++ { print $NF }')"
  [ -n "$found" ] || { echo "missing system library lib$library" >&2; exit 1; }
  ln -sfn "$found" "$links/lib$library.so"
done
compiler="${BLOOD_CC:-}"
for candidate in clang-18 clang clang-17 clang-16; do [ -n "$compiler" ] || compiler="$(command -v "$candidate" || true)"; done
[ -n "$compiler" ] || { echo "missing clang" >&2; exit 1; }
if [ "$mode" = test ]; then
  BLOOD_CC="$compiler" LIBRARY_PATH="$links" nice "$toolchain/blood" test
else
  BLOOD_CC="$compiler" LIBRARY_PATH="$links" nice "$toolchain/blood" build assistant.main -o bin/assistant.new
  bin/assistant.new --help >/dev/null
  [ ! -x bin/assistant ] || mv bin/assistant bin/assistant.previous
  mv bin/assistant.new bin/assistant
  echo "$sources" > bin/assistant.sources
fi
