#!/usr/bin/env python3
"""Generate sim-wasm/bin/manifest.json describing built kernel & task binaries."""
import json
import os
import sys


def file_size(build_dir, name):
    return os.path.getsize(os.path.join(build_dir, name))


def main():
    if len(sys.argv) != 3:
        print("usage: gen_manifest.py <build_dir> <out_manifest.json>", file=sys.stderr)
        return 2
    build_dir, out_path = sys.argv[1], sys.argv[2]

    tasks = {
        "task1_counter": {
            "file": "task1_counter.bin",
            "name": "Counter Task (asm)",
            "origin": 0x0200,
            "size": file_size(build_dir, "task1_counter.bin"),
        },
        "task2_fib": {
            "file": "task2_fib.bin",
            "name": "Fibonacci Task (asm)",
            "origin": 0x0200,
            "size": file_size(build_dir, "task2_fib.bin"),
        },
        "task3_rogue": {
            "file": "task3_rogue.bin",
            "name": "Rogue Task (asm)",
            "origin": 0x0200,
            "size": file_size(build_dir, "task3_rogue.bin"),
        },
        "task4_c": {
            "file": "task4_c.bin",
            "name": "Prime Finder (cc65 C)",
            "origin": 0x0200,
            "size": file_size(build_dir, "task4_c.bin"),
        },
    }

    manifest = {
        "cpu": "W65C02S",
        "kernel": {
            "file": "kernel.bin",
            "name": "Hypervisor Kernel (ca65)",
            "origin": 0xE000,
            "size": file_size(build_dir, "kernel.bin"),
        },
        "tasks": tasks,
        "presets": [
            {
                "id": "classic",
                "label": "Asm Demo (Counter + Fib + Rogue)",
                "slots": {"1": "task1_counter", "2": "task2_fib", "3": "task3_rogue"},
            },
            {
                "id": "c_demo",
                "label": "C + Asm Demo (cc65 Primes + Counter + Rogue)",
                "slots": {"1": "task4_c", "2": "task1_counter", "3": "task3_rogue"},
            },
            {
                "id": "all4",
                "label": "All 4 Tasks (Counter + Fib + Rogue + cc65 Primes)",
                "slots": {
                    "1": "task1_counter",
                    "2": "task2_fib",
                    "3": "task3_rogue",
                    "4": "task4_c",
                },
            },
        ],
    }

    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
