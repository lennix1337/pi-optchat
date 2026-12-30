#!/usr/bin/env bash
# Builds `ship`, proves it in throwaway repositories and only then puts it in use, with its other names: local-verify, revisor-day and change-manifest.
# install.sh puts it in ~/.local; install.sh --build only builds and proves (ship/bin/ship).
# The program it replaces stays beside it, ending in .anterior. On Windows run it in Git Bash.
set -euo pipefail
cd "$(dirname "$0")"
version=0.0.27 exe=
case "$(uname -s)-$(uname -m)" in
  Linux-aarch64) name=linux-arm64 sum=ad4bcbe4fe12e65ca046b0d20f3ee0da6071c7149c9a466cf1626da9133971a8 ;;
  Linux-x86_64) name=linux-x86_64 sum=cf8ed8424b7a6bf28425c3464ba9f4d4c005bd0a3c424a14df612ece0e28878a ;;
  Darwin-arm64) name=macos-arm64 sum=cc95dee3f8a31e936fe7514a99278d6b0498cbb72079a117b37cb08515e1ce2a ;;
  MINGW*-x86_64) exe=.exe ;;
  *) echo "no Blood compiler for $(uname -sm)" >&2; exit 1 ;;
esac

# The rules for secrets and personal data are the assistant's: one copy, compiled into both programs.
rm -rf bin/src; mkdir -p bin/src
cp ./*.blood package.lock bin/src/
for shared in text json rules scrub; do sed 's/^namespace assistant$/namespace ship/' "../assistant/blood/$shared.blood" > "bin/src/shared_$shared.blood"; done

if [ -n "$exe" ]; then
  recipe="$(cygpath -w "${DOTFILES:-/c/Projetos/dotfiles}/payload/tools/blood/compila.ps1")"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$recipe" "$(cygpath -w bin/src)" ship.main "$(cygpath -w "$PWD/bin/ship.exe")"
else
  toolchain="$HOME/.cache/blood/toolchain-$version"
  if [ ! -x "$toolchain/blood" ]; then
    mkdir -p "$HOME/.cache/blood"
    fresh="$(mktemp -d "$HOME/.cache/blood/fresh-XXXXXX")"
    trap 'rm -rf "$fresh"' EXIT
    curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$name.tar.gz" -o "$fresh/blood.tar.gz"
    [ "$(shasum -a 256 "$fresh/blood.tar.gz" | cut -d' ' -f1)" = "$sum" ] || { echo "the Blood archive is not the expected one" >&2; exit 1; }
    mkdir "$fresh/toolchain"
    tar xzf "$fresh/blood.tar.gz" -C "$fresh/toolchain"
    mv "$fresh/toolchain" "$toolchain"
  fi
  compiler="${BLOOD_CC:-}"
  for candidate in clang-18 clang clang-17 clang-16; do [ -n "$compiler" ] || compiler="$(command -v "$candidate" || true)"; done
  (cd bin/src && BLOOD_CC="$compiler" nice "$toolchain/blood" build ship.main -o ../ship)
fi
PROGRAMA="$PWD/bin/ship$exe" node --no-warnings --experimental-transform-types prova.mjs
[ "${1:-}" != --build ] || exit 0

place="$HOME/.local/lib/ship" commands="$HOME/.local/bin"
mkdir -p "$place" "$commands"
[ ! -f "$place/ship$exe" ] || cp -p "$place/ship$exe" "$place/ship.anterior$exe"
cp "bin/ship$exe" "$place/ship.novo$exe"
if [ -n "$exe" ]; then
  # Windows does not write over a program that runs, but lets it change its name. A link would need rights the user may not have.
  for command in ship local-verify revisor-day change-manifest; do
    rm -f "$commands/$command.old.exe" 2>/dev/null || true
    [ ! -f "$commands/$command.exe" ] || mv -f "$commands/$command.exe" "$commands/$command.old.exe"
    cp "$place/ship.novo.exe" "$commands/$command.exe"
  done
fi
mv -f "$place/ship.novo$exe" "$place/ship$exe"
[ -n "$exe" ] || for command in ship local-verify revisor-day change-manifest; do ln -sfn "$place/ship" "$commands/$command"; done
echo "installed: $commands/ship$exe"
