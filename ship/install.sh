#!/usr/bin/env bash
# Builds `ship`, proves it in throwaway repositories and only then puts it in use, with its other names: local-verify, revisor-day and change-manifest.
# install.sh puts it in ~/.local; install.sh --build only builds and proves (ship/bin/ship).
# The program it replaces stays beside it, ending in .anterior. On Windows run it in Git Bash.
set -euo pipefail
cd "$(dirname "$0")"
version=0.0.30 exe=
case "$(uname -s)-$(uname -m)" in
  Linux-aarch64) name=linux-arm64 sum=db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387 ;;
  Linux-x86_64) name=linux-x86_64 sum=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab ;;
  Darwin-arm64) name=macos-arm64 sum=302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed ;;
  MINGW*-x86_64) exe=.exe sum=cd2afe5aeeb4a63d72cf7800b27bb349a99b069ddbae7592852778dbf9fddbec ;;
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
