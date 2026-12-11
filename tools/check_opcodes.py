#!/usr/bin/env python3
"""
Verify compiled 65C02 binaries against hypervisor rules and memory limits.

Uses the ld65 .map file so only executable code segments (STARTUP, LOWCODE,
ONCE, CODE) are decoded as instructions, ignoring RODATA/DATA/VECTORS.

Rules enforced:
  - Kernel (--role kernel): exact 8192-byte ROM image, no $x3 trap opcodes.
  - User C tasks (--role user): fits $0200..($E000 - stack), ZP within $0080..$00FF,
    no WAI ($CB) or STP ($DB), no unassigned $33..$F3, and $03/$13/$23 appear only
    inside syscalls.o or crt0.o.
  - User asm tasks (--role user --asm-task): fits user bank, no WAI/STP, no
    unassigned $33..$F3.
"""
import argparse
import re
import sys

# Instruction byte lengths for all 256 W65C02S opcodes (row 0x00..0xF0, col 0x00..0x0F).
# Matches sim-wasm/w65c02.js TABLE.
LENGTHS = [
    # 0  1  2  3  4  5  6  7  8  9  A  B  C  D  E  F
    2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # 00 (BRK treated as 2-byte)
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # 10
    3, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # 20
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # 30
    1, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # 40
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # 50
    1, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # 60
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # 70
    2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # 80
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # 90
    2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # A0
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # B0
    2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # C0
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # D0
    2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 3, 3, 3, 3,  # E0
    2, 2, 2, 1, 2, 2, 2, 2, 1, 3, 1, 1, 3, 3, 3, 3,  # F0
]

EXEC_SEGMENTS = {"STARTUP", "LOWCODE", "ONCE", "CODE"}
ASSIGNED_SYSCALLS = {0x03, 0x13, 0x23}


def parse_map(map_path):
    """Return (segments dict, module segment offsets dict) from an ld65 .map file."""
    segments = {}
    module_segs = {}
    section = None
    cur_mod = None
    with open(map_path, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if s == "Modules list:":
                section = "modules"
                continue
            if s == "Segment list:":
                section = "segments"
                continue
            if s.startswith("Exports list"):
                section = None
                continue

            if section == "segments":
                m = re.match(
                    r"^([A-Z0-9_]+)\s+([0-9A-Fa-f]{6})\s+([0-9A-Fa-f]{6})\s+([0-9A-Fa-f]{6})",
                    s,
                )
                if m:
                    name, start, end, size = m.groups()
                    segments[name] = (
                        int(start, 16),
                        int(end, 16),
                        int(size, 16),
                    )
            elif section == "modules":
                if s.endswith(":") and not s.startswith("---"):
                    cur_mod = s[:-1]
                    module_segs[cur_mod] = {}
                elif cur_mod:
                    m = re.match(
                        r"^([A-Z0-9_]+)\s+Offs=([0-9A-Fa-f]+)\s+Size=([0-9A-Fa-f]+)",
                        s,
                    )
                    if m:
                        seg, offs, size = m.groups()
                        module_segs[cur_mod][seg] = (int(offs, 16), int(size, 16))
    return segments, module_segs


def allowed_syscall_ranges(segments, module_segs):
    """Compute address ranges belonging to crt0.o / syscalls.o."""
    ranges = []
    for mod, seg_map in module_segs.items():
        base = mod.split("/")[-1]
        if base not in ("syscalls.o", "crt0.o"):
            continue
        for seg, (offs, size) in seg_map.items():
            if seg in segments and size > 0:
                seg_start = segments[seg][0]
                ranges.append((seg_start + offs, seg_start + offs + size))
    return ranges


def in_ranges(addr, ranges):
    return any(lo <= addr < hi for lo, hi in ranges)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--role", required=True, choices=["kernel", "user"])
    ap.add_argument("--bin", required=True)
    ap.add_argument("--map", required=True)
    ap.add_argument("--lbl", required=False)
    ap.add_argument("--asm-task", action="store_true")
    args = ap.parse_args()

    with open(args.bin, "rb") as f:
        data = f.read()

    segments, module_segs = parse_map(args.map)
    errors = []

    if args.role == "kernel":
        origin = 0xE000
        if len(data) != 0x2000:
            errors.append(f"kernel size {len(data)} != 8192 bytes")
        if "CODE" in segments and segments["CODE"][1] >= 0xFFFA:
            errors.append("kernel CODE overlaps VECTORS ($FFFA)")
    else:
        origin = 0x0200
        max_ram = 0xDE00 - 0x0400  # reserve 1 KB C stack
        bss_size = segments["BSS"][2] if "BSS" in segments else 0
        if len(data) + bss_size > max_ram:
            errors.append(
                f"user binary+BSS ({len(data) + bss_size} B) exceeds {max_ram} B budget"
            )
        if "ZEROPAGE" in segments:
            zp_start, zp_end, zp_size = segments["ZEROPAGE"]
            if zp_start < 0x0080 or zp_end > 0x00FF:
                errors.append(
                    f"user ZEROPAGE ${zp_start:04X}-${zp_end:04X} outside $0080-$00FF"
                )

    syscall_ranges = allowed_syscall_ranges(segments, module_segs)

    for seg in ("STARTUP", "LOWCODE", "ONCE", "CODE"):
        if seg not in segments:
            continue
        start, _end, size = segments[seg]
        if size == 0:
            continue
        pc = start
        limit = start + size
        while pc < limit:
            idx = pc - origin
            if idx < 0 or idx >= len(data):
                errors.append(f"segment {seg} addr ${pc:04X} out of binary bounds")
                break
            op = data[idx]
            length = LENGTHS[op]

            if (op & 0x0F) == 0x03:
                if args.role == "kernel":
                    errors.append(f"kernel emitted trap opcode ${op:02X} at ${pc:04X}")
                elif op not in ASSIGNED_SYSCALLS:
                    errors.append(
                        f"unassigned syscall opcode ${op:02X} at ${pc:04X}"
                    )
                elif not args.asm_task and not in_ranges(pc, syscall_ranges):
                    errors.append(
                        f"syscall opcode ${op:02X} at ${pc:04X} outside syscalls.o/crt0.o"
                    )
            if args.role == "user" and op in (0xCB, 0xDB):
                name = "WAI" if op == 0xCB else "STP"
                errors.append(f"privileged {name} (${op:02X}) in user code at ${pc:04X}")

            pc += length

    if errors:
        for e in errors:
            print(f"ERROR [{args.bin}]: {e}", file=sys.stderr)
        return 1

    print(f"OK    [{args.bin}] ({len(data)} bytes, role={args.role})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
