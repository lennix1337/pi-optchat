#!/usr/bin/env bash
# Builds `ship`, proves it in throwaway repositories and only then puts it in use, with its other names: local-verify, revisor-day and change-manifest.
# install.sh puts it in ~/.local; install.sh --build only builds and proves (ship/bin/ship).
# The program it replaces stays beside it, ending in .anterior. On Windows run it in Git Bash.
set -euo pipefail
cd "$(dirname "$0")"
version=0.0.28 exe=
case "$(uname -s)-$(uname -m)" in
  Linux-aarch64) name=linux-arm64 sum=657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce ;;
  Linux-x86_64) name=linux-x86_64 sum=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b ;;
  Darwin-arm64) name=macos-arm64 sum=67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1 ;;
  MINGW*-x86_64) exe=.exe sum=096ab95093b94792736121437f43f5eed7a240d14030196c126db79dd1f6aa0b ;;
  *) echo "no Blood compiler for $(uname -sm)" >&2; exit 1 ;;
esac

# The rules for secrets and personal data are the assistant's: one copy, compiled into both programs.
rm -rf bin/src; mkdir -p bin/src
cp ./*.blood package.lock bin/src/
for shared in text json rules scrub; do sed 's/^namespace assistant$/namespace ship/' "../assistant/blood/$shared.blood" > "bin/src/shared_$shared.blood"; done

if [ -n "$exe" ]; then
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$PWD/build.ps1")" \
    -SourceDir "$(cygpath -w "$PWD/bin/src")" \
    -Entry ship.main \
    -Out "$(cygpath -w "$PWD/bin/ship.exe")" \
    -Version "$version" \
    -Sum "$sum" \
    -CacheDir "$(cygpath -w "$HOME/.cache/blood")"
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
