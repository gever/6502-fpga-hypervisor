#!/bin/sh
# Download Klaus Dormann's 6502/65C02 functional tests (GPL-3.0) into test/bin/.
# The binaries are not committed to this repository (different license).
set -e
cd "$(dirname "$0")"
mkdir -p bin
R=https://raw.githubusercontent.com/Klaus2m5/6502_65C02_functional_tests/master
for f in 6502_functional_test.bin 65C02_extended_opcodes_test.bin; do
  [ -f "bin/$f" ] || curl -sfL -o "bin/$f" "$R/bin_files/$f"
done
ls -l bin
