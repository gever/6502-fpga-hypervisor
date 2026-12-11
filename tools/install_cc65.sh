#!/bin/sh
# Build and install cc65 (ca65, ld65, cl65, da65, ar65, cc65) from source into
# <repo>/toolchain/cc65 without root privileges. Requires: git, make, gcc.
#
#   tools/install_cc65.sh [git-ref]      # default: V2.19
#
# Afterwards `make -C os-6502` finds the tools automatically (see os-6502/Makefile),
# or add toolchain/cc65/bin to PATH.
set -e
REF="${1:-V2.19}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="$ROOT/toolchain/cc65"
SRC="$ROOT/toolchain/src/cc65"
if [ -x "$PREFIX/bin/ca65" ]; then echo "cc65 already installed: $("$PREFIX/bin/ca65" --version 2>&1)"; exit 0; fi
mkdir -p "$ROOT/toolchain/src"
[ -d "$SRC/.git" ] || git clone --quiet https://github.com/cc65/cc65.git "$SRC"
cd "$SRC"
git fetch --quiet --tags
git checkout --quiet "$REF"
make -j"$(nproc)" PREFIX="$PREFIX" >/dev/null
make install PREFIX="$PREFIX" >/dev/null
"$PREFIX/bin/ca65" --version
