#!/usr/bin/env bash
# dev only: assembles the sources and checks them
set -e
cd "$(dirname "$0")"; mkdir -p bin/src; rm -f bin/src/*.blood
cp ./*.blood bin/src/; cp package.lock bin/src/ 2>/dev/null || true
for f in text json rules scrub; do sed 's/^namespace assistant$/namespace ship/' ../assistant/blood/$f.blood > bin/src/shared_$f.blood; done
cd bin/src; export BLOOD_CC=clang-18
nice ~/.cache/blood/toolchain-0.0.27/blood "$@"
