# Developer Tools Plan: 6502 Toolchain

Status: **proposal / draft** for review. Companion to [`initial_plan.md`](../initial_plan.md) (Phase 2 "Kernel & Toolchain Setup").

**Target CPU decision: 65C02 (Rockwell/WDC variant, e.g. W65C02S / R65C02).** The syscall trap opcodes move from the NMOS illegal opcodes (`$02/$12/$22`) to the 65C02's 1-byte NOPs (`$03/$13/$23`). See [§1.1](#11-target-cpu-65c02-and-the-trap-opcode-map).

> [!NOTE]
> Facts about third-party tools below were gathered from project READMEs and web searches in Dec 2026. Version numbers, licenses and maintenance status should be re-verified before we depend on them (see [§9 Evaluation spike](#9-evaluation-spike-before-committing)). `cc65` (`V2.19`, reporting `ca65 V2.18`) is installed locally into `toolchain/cc65` via [`tools/install_cc65.sh`](../tools/install_cc65.sh); `llvm-mos`, `64tass`, `acme`, and `vasm` are not installed.

---

## 1. Goals and constraints

We need to build two kinds of binaries for the hypervisor system:

| Artifact | Location | Notes |
| :--- | :--- | :--- |
| Hypervisor kernel (TID 0) | ROM/RAM at `$E000–$FFFF` (8 KB) | Hand-written assembly mostly; vectors at `$FFFA–$FFFF`. |
| User tasks (TID 1–15) | `$0200–$DFFF` in an isolated 56 KB bank | Assembly and, ideally, C. All tasks link at the **same fixed origin** (`$0200`). |

Constraints that come from our hardware design and should drive tool choice:

1. **65C02 (Rockwell/WDC) instruction set for kernel and user code.** The 65C02 defines every opcode, so there are no illegal opcodes to hijack. Syscalls instead use a reserved set of 65C02 NOP opcodes (`$x3`), which compilers and assemblers never emit. The toolchain must be locked to the 65C02 variant (including `RMB/SMB/BBR/BBS`), the trap opcodes must be emitted **only** by our syscall macros/stubs, and no NMOS-only features (illegal opcodes, the `JMP ($xxFF)` wrap bug, undefined decimal flags) may be relied on.
2. **Per-task private zero page and a 256-byte hardware stack.** Compiler runtime ZP usage must fit in the budget we choose, and C code must not recurse deeply on the hardware stack. A compiler's *software* stack (if any) lives in the task's 56 KB RAM.
3. **Fixed memory map, no OS loader.** We need a flexible linker/config mechanism (memory regions, segments, defined symbols such as `__STACK_START__`) rather than a platform-assumed layout (C64, NES, ...). Syscalls are custom opcodes, so we must supply our own C runtime/startup glue (`crt0`) and syscall stubs (`SYS_PUTC` etc.).
4. **Runs on Linux, scriptable and CI-friendly** (Makefile/CMake, no GUI, no Windows-only tools).
5. **Open source with a license that allows us to publish this repo** (permissive preferred).
6. **Source-level debugging aids**: map files, symbol/label export and listing files so the browser simulator ([`sim-wasm/index.html`](../sim-wasm/index.html)) and later the FPGA debug console can show symbol names.

Current state: `os-6502/` builds the W65C02S kernel (`kernel.s`) and sample assembly/C user tasks (`task1_counter.s`, `task2_fib.s`, `task3_rogue.s`, `task4_c.c`) with `cc65`/`ca65`/`ld65`, and `sim-wasm/index.html` fetches those `.bin` files from the HTTP server (the old in-browser mini-assembler has been removed). See [§8](#8-roadmap).

### 1.1 Target CPU: 65C02 and the trap opcode map

> **Emulation target: Rockwell/WDC W65C02S.** The simulator CPU core ([`sim-wasm/w65c02.js`](../sim-wasm/w65c02.js)) implements the W65C02S instruction set: all 256 opcodes defined, CMOS additions, Rockwell/WDC `RMB/SMB/BBR/BBS`, `WAI`/`STP`, and the documented NOP forms of the otherwise-undefined opcodes. The FPGA core must match this definition, and the toolchain targets it (`ca65 --cpu 65C02`, llvm-mos `mosw65c02`/`mosr65c02` variants). Instruction-accurate with W65C02S cycle counts; bus dummy cycles are not modelled.

**Why 65C02:** `STZ`, `BRA`, `PHX/PHY/PLX/PLY`, `INC A`/`DEC A`, `(zp)` indirect without `Y`, `TSB/TRB`, `BIT #imm`, `JMP (abs,X)`, plus `RMB/SMB/BBR/BBS` on Rockwell/WDC parts; the `JMP ($xxFF)` bug is fixed, `BRK` clears `D`, and decimal-mode flags are valid. This gives smaller, faster code (especially from llvm-mos) and matches the real parts and the Hopper SBC.

**Variant:** Rockwell/WDC 65C02 (W65C02S). The original GTE/Synertek-style 65C02 lacks `RMB/SMB/BBR/BBS` and `WAI/STP`, so the toolchain must not assume them unless we choose the W65C02S. Compilers must emit no `WAI`/`STP` (`$CB`/`$DB`); only kernel assembly may use them.

**Problem:** the old trap opcodes collide with real 65C02 instructions (`$12` = `ORA (zp)`, `$02`/`$22` = 2-byte NOPs). New assignment, using the 1-byte, 1-cycle NOPs in the `$x3` column (NOPs on both Rockwell and WDC parts, never emitted by compilers):

| Opcode | Mnemonic (ca65 macro) | Meaning | Old (NMOS) |
| :--- | :--- | :--- | :--- |
| `$03` | `SYS_YIELD` | Voluntarily yield | `$02` |
| `$13` | `SYS_PUTC` / `SYS_IO_REQ` | Console / I2C request via caller's `A/X/Y` | `$12` |
| `$23` | `SYS_EXIT` | Terminate calling task | `$22` |
| `$33`–`$F3` | *reserved* | Future syscalls | – |
| `$0B`…`$FB` (except `$CB`/`$DB`) | plain NOPs | **Not** trapped; left as NOPs | – |

Hardware rule (implemented in `sim-wasm`): when `PRIV = 0` (user mode), an opcode fetch matching `xxxx_0011` (`$x3`) traps with `TRAP_CAUSE = 0x01` and `TRAP_DATA = opcode`; the syscall number is `opcode >> 4`, so the existing numbering `0/1/2` is preserved. No operand byte is fetched. In hypervisor mode (`PRIV = 1`) the same opcodes execute as ordinary NOPs. `WAI` (`$CB`) and `STP` (`$DB`) are privileged: in user mode they raise `MEM_PROT_FAULT` (fault address = the opcode's own address) so a task can never stop the CPU.

**Consequences:**
- Wild execution through data or uninitialised RAM no longer faults on illegal opcodes (they are NOPs or valid instructions). Protection relies on the MMU (fault on writes to `$E000+` and accesses to `$DF00+`) and optionally a watchdog.
- The NMOS-style CPU in the simulator, and the FPGA core, must become a 65C02 (new opcodes, cycle counts, decimal-mode flags, `BRK`/`JMP` fixes).
- Tool configuration: assembler `--cpu 65C02`, compilers set to a 65C02 variant, and the opcode guard enforces the table above.

---

## 2. Candidate tools

### 2.1 Assemblers / linkers

| Tool | Type | License | Strengths | Weaknesses |
| :--- | :--- | :--- | :--- | :--- |
| **ca65 + ld65** (cc65 suite) | Macro assembler + real linker | zlib | De facto standard; relocatable object files, segments, flexible linker configs (`MEMORY`/`SEGMENTS`), map/label/debug-info output, `--cpu 65C02` / `65SC02` / `6502` modes (we use `65C02`; verify the installed version supports `RMB/SMB/BBR/BBS` and `WAI/STP`), `.import`/`.export`, structs, scopes, powerful macros, `da65` disassembler, `ar65` archiver. Packaged on most distros. | Learning curve for linker `.cfg`; ca65 syntax is its own dialect. Releases are infrequent (latest tagged v2.19; development continues on `master`). |
| **64tass** | Absolute-address assembler (no linker) | GPL-2.0+ | Very popular, strong macro/expression language, 65C02/65816 support, many output formats, good listings and label export. | No relocatable objects or linker: everything is one translation unit (or `.include`s). Not a good fit for linking C output. |
| **ACME** | Absolute-address assembler | GPL-2.0 | Simple, fast, long history in the C64 scene. | No linker, fewer macro/scoping features, mostly C64-oriented. |
| **vasm (6502) + vlink** | Portable assembler + linker | Custom (free for non-commercial use; commercial use requires the authors' consent) | Multiple syntax modules (including "oldstyle"), small and fast, vlink produces raw binaries. | **License is not OSI open source** and has restrictive clauses; less community tooling for 6502; documentation is thinner. |
| **Kick Assembler** | Java assembler with scripting | Free, closed source | Powerful scripting/macros. | Requires a JVM, C64-centric, not open source. |
| **DASM / xa65** | Classic assemblers | GPL | Simple, stable. | Dated feature sets; no (DASM) or limited (xa) linker story. |
| **Hopper `assemble`/`asmgen`** | Hopper-specific 6502/65C02 assembler (Hopper-syntax, brace-delimited methods) | MIT | Integrated with Hopper IDE/debugger. | Own syntax, depends on the Hopper runtime (see [§2.3](#23-tigger-c-hopper)); not a general-purpose assembler. |

**Linker takeaway:** only **ld65** (and `ld.lld` inside llvm-mos, plus vlink) are real linkers. The absolute assemblers (64tass, ACME) are fine for the kernel but cannot link C objects.

### 2.2 C compilers

| Tool | Language | License | Strengths | Weaknesses |
| :--- | :--- | :--- | :--- | :--- |
| **cc65** (`cc65`, `cl65`) | ANSI C (C89 + some C99), no `double`/`long long` | zlib | Most widely used 6502 C compiler; outputs ca65 assembly (easy to read and debug); same linker as above; large community, many examples/libraries; ZP and software-stack model is documented; small standard library you can replace. | Code quality is modest (software parameter stack, `jsr`-heavy helpers, limited optimizer); not full standard C; ~26 bytes ZP runtime footprint; slow-ish generated code. With `--cpu 65C02` it uses only a few CMOS instructions (e.g. `STZ`, `BRA`, `INC A`), so the gain is small. |
| **llvm-mos** (`mos-*-clang`, `llvm-mos-sdk`) | Modern C11/C17/C++ (freestanding), `float`/`long long` supported | Apache-2.0 with LLVM exceptions | LLVM optimizer produces markedly better 6502 code than cc65; modern language features and diagnostics; static analysis/sanitizers from clang; ships a **simulator platform** (`mos-sim`) useful for unit tests; actively developed; configurable linker scripts and per-platform directories. | Large (hundreds of MB) toolchain (65C02 targets, including Rockwell/WDC variants, exist as `-mcpu` options; verify exact names); prebuilt binaries only (we shouldn't build LLVM ourselves); assembler is clang's integrated assembler (not ca65 syntax), so mixing with ca65 objects needs care; uses a lot of "imaginary register" ZP space by default (configurable); we must write a custom platform (`crt0`, linker script). |
| **SDCC** (`mos6502` / `m6502` port) | C99–C23 | GPL (compiler), runtime libs under GPL w/ linking exception | Well-known multi-target compiler; port used by GBDK-2020 for NES. | 6502 backend is comparatively young; some features are missing (e.g. struct/union by-value parameters and returns); fewer 6502 libraries and a thinner community than cc65/llvm-mos. |
| **Oscar64** | C and a large C++ subset | GPL-3.0 | Produces fast, compact code with a very aggressive optimizer; runs on Linux. | Commodore-focused (C64/VIC20/Plus4 targets, built-in startup code); GPL-3.0; single-maintainer project; fewer generic-platform examples. |
| **Calypsi** | C99 | Proprietary, free for non-commercial use | Good code generation. | Closed source – conflicts with our open-source goal. |
| **KickC** | C subset | MIT | Optimizing, C64-oriented. | Java-based, restricted language, effectively dormant. |
| **Tigger C** (Hopper) | C-like, not C | MIT | See next section. | See next section. |

### 2.3 Tigger C (Hopper)

Source: <https://github.com/sillycowvalley/Hopper> (MIT license, author Michael Cartwright, "sillycowvalley"). Relevant directories in the repo:

- [`Source/Languages/TiggerC`](https://github.com/sillycowvalley/Hopper/tree/main/Source/Languages/TiggerC): the **Tigger C** compiler (`TCC.hs`, `TCGen.hs`, `TCOps.asm`, ...), written in **Hopper**, plus a `Library.md`, samples (`sieve.tc`, `mandelbrot.tc`, `shell.tc`) and a test suite.
- [`Source/Projects/6502SBC/Applets/C`](https://github.com/sillycowvalley/Hopper/tree/main/Source/Projects/6502SBC/Applets/C): a newer, separate **native C compiler** written in 6502 assembly that runs *on* the Hopper 6502 SBC (spec v2.3: `void/char/int/long/char*`, pointers, file I/O, `malloc`). Mentioned for completeness; it is a self-hosted, on-device tool and not a cross-compiler.

What Tigger C is (from the repo's `ReadMe.md`):

- A **minimal C-flavoured language**, *not* ISO C. It targets the Hopper 6502 SBC (6502/65C02 with a VIA, an ACIA and a serial I2C EEPROM) and prioritizes code density and type safety.
- Differences from C: functions are declared with `func ... -> type`; no `void`; types are `byte`, `word`, `int`, `char`, `bool`; **pointers only originate from `malloc()`** (`byte[]`); local arrays have declared dimensions; stricter casts; `switch` never falls through; no header files (`#include` inlines `.tc` files); all variables zero-initialised; `if`/`while`/`for` require `bool`.
- Has **inline assembly** (`asm("...")`) and "naked" functions (`__name`), raw 64 KB memory access via a `mem[]` pseudo-array, a small preprocessor (`#define`, `#if`, `#pragma`), and flags such as `-o` (optimise), `-z` (globals in zero page).
- Code generation is a **stack-machine style** emitter (`PUSHL/POPL/PUSHG/CALL...`, see `TCGen.hs`) on top of Hopper's zero-page conventions (`ZP.TOP`, `ZP.NEXT`) and `TCOps.asm` helpers.
- The compiler is built and run in the **Hopper environment** (`tcc.hexe`, `tc.cmd`; the Hopper runtime lives under `/Bin`, and the README says the IDE runs on Windows and Linux x64/ARM, with the 6502 emulator `e6502` Windows-only). Output is uploaded to the SBC with Hopper's own tools (HopperMon / debugger).

Assessment for **our** project:

| Aspect | Notes |
| :--- | :--- |
| Fit with the Hopper SBC | Excellent (designed for it). |
| Fit with our hypervisor | **Poor without porting work.** It assumes Hopper's runtime/BIOS (serial, I2C EEPROM filesystem, `malloc`, `delay`), Hopper's zero-page layout and its binary/upload format. We would need to rewrite `system.tc`, `TCSys.asm`, the memory allocator and startup, and replace the Hopper loader. |
| Standard C compatibility | None: cannot reuse existing C code or libraries; no standard linker (`.o` files); no way to link with ca65 objects (it is a whole-program compiler with its own assembler). |
| Code quality | Stack-machine codegen with runtime helpers; the author says it favours simplicity and density rather than speed. Not benchmarked by us. |
| Toolchain dependency | Requires the Hopper runtime and its toolchain on the developer's machine (a non-standard, single-author environment; Hopper's README lists several desktop pieces as Windows-first). |
| Instruction set | Hopper targets 65C02 parts (the `SMB0`/`RMB0` Rockwell/WDC instructions appear in samples), which now **matches** our CPU decision. Generated code must still be audited so nothing emits `$x3` (our trap column) and nothing relies on Hopper-specific hardware. |
| Maturity / bus factor | Interesting and active ecosystem (repo last pushed May 2026; the Tigger C source's last commit I saw dates from mid-2024), MIT licensed, but one primary author and ~57 GitHub stars. |
| Value to us | Useful as a **reference design** (compact, type-safe, tiny runtime) and possibly as an *optional* later experiment (e.g. a "scripting"-class task language). Not recommended as the primary compiler. |

---

## 3. Comparison summary

Scores: ● strong, ◐ acceptable, ○ weak / blocker.

| Criterion | cc65 + ca65/ld65 | llvm-mos | SDCC (mos6502) | Oscar64 | Tigger C | 64tass / ACME |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: |
| Real C (standard-ish) | ◐ | ● | ● | ● | ○ | n/a |
| Generated code size/speed | ◐ | ● | ◐ | ● | ◐ | n/a |
| Real linker, custom memory map | ● | ● | ◐ | ○ | ○ | ○ |
| 65C02 (Rockwell/WDC) code generation | ◐ (few CMOS ops used) | ● | ◐ (65C02 backend exists) | ? (verify) | ● | ● |
| Platform-neutral (bring-your-own `crt0`) | ● | ● | ◐ | ○ | ○ | ● |
| Open-source license compatible with permissive repo | ● (zlib) | ● (Apache-2.0+LLVM ex.) | ◐ (GPL) | ◐ (GPL-3.0) | ● (MIT) | ◐ (GPL, tools only) |
| Linux/CI friendly | ● | ● | ● | ● | ◐ | ● |
| Map / symbol / debug output | ● | ● | ◐ | ◐ | ◐ (Hopper-specific) | ● |
| Community & docs | ● | ◐→● | ◐ | ◐ | ○ | ● |
| Mixes with hand-written kernel assembly | ● | ◐ | ◐ | ○ | ○ | ○ |
| Install effort | low (`apt install cc65`) | low (prebuilt tarball, large) | low | low | high (Hopper env) | low |

---

## 4. Recommendation

1. **Kernel and low-level code: `ca65` + `ld65`** (already named in Phase 2 of `initial_plan.md`).
   - Pin `--cpu 65C02`; add a CI check (see [§7](#7-guardrails-and-testing)) that rejects trap opcodes (`$x3`) outside the syscall stubs and `WAI/STP` in user binaries.
2. **User-task C: start with `cc65`; evaluate `llvm-mos` in parallel** and switch the default if the spike shows clear wins.
   - cc65 is the lowest-risk path: same assembler/linker as the kernel, readable `.s` output, tiny runtime we can fully replace with our own `crt0` + syscall stubs.
   - llvm-mos is the "quality" option (better code density/speed and modern C, and it exploits 65C02 instructions much more than cc65 does), and may be preferable once tasks grow beyond toy programs. Its integration cost is a custom platform (linker script, `crt0`, libc shims) and an object-file interface that is **not** ca65-compatible, so kernel (ca65) and user tasks (llvm-mos) would be linked separately, which already matches our architecture since they are separate binaries.
3. **Do not adopt Tigger C as the main compiler.** Track it as an interesting reference and optionally prototype a tiny port later (see [§8](#8-roadmap)).
4. **Simulator/emulator integration:** keep the browser simulator as the primary runtime; add a headless CPU core for automated tests.

SDCC, Oscar64, Calypsi and KickC are not recommended for the first iteration (immaturity of the 6502 backend, platform lock-in, licensing, or dormant status respectively).

---

## 5. Repository layout

```
6502-fpga-hypervisor/
├── Makefile                    # top-level convenience targets: build, test, serve, clean
├── doc/dev_tools.md            # this document
├── os-6502/
│   ├── kernel/kernel.s         # ca65 source for TID 0 (hypervisor)
│   ├── include/                # hypervisor.inc / hypervisor.h (MMU regs, syscalls $03/$13/$23)
│   ├── user/
│   │   ├── crt0.s              # task startup: set S, set sp, zerobss, initlib, callmain, SYS_EXIT
│   │   ├── syscalls.s          # SYS_YIELD ($03), SYS_PUTC ($13), SYS_EXIT ($23) wrappers
│   │   ├── libhyper.c          # sys_puts, sys_put_hex8, sys_put_u16
│   │   └── tasks/              # task1_counter.s, task2_fib.s, task3_rogue.s, task4_c.c
│   ├── cfg/
│   │   ├── kernel.cfg          # ld65: ROM $E000-$FFFF, VECTORS at $FFFA
│   │   └── user.cfg            # ld65: fixed $0200-$DFFF layout, ZP $80-$FF, 1 KB C stack
│   ├── Makefile                # builds all .bin/.map/.lbl/.lst and stages sim-wasm/bin/
│   └── build/                  # generated .bin, .map, .lbl, .lst (gitignored)
├── tools/
│   ├── install_cc65.sh         # builds cc65 V2.19 from source into toolchain/cc65 (gitignored)
│   ├── check_opcodes.py        # scans executable segments via .map for stray $x3 and user WAI/STP
│   └── gen_manifest.py         # generates sim-wasm/bin/manifest.json for the simulator
└── sim-wasm/                   # loads bin/manifest.json and bin/*.bin from the HTTP server
```

Shared definitions (MMU registers, syscall numbers, trap causes) should live in a single header generated or mirrored for both `ca65` (`.inc`) and C (`.h`) so the kernel, tasks and simulator cannot drift.

---

## 6. Toolchain details

### 6.1 Assembler / linker (ca65 + ld65)
- Kernel `kernel.cfg`: one `MEMORY` area `ROM: start=$E000, size=$2000, file=...`, `VECTORS` segment placed at `$FFFA`.
- User `user.cfg`: `MEMORY` `RAM: start=$0200, size=$DE00`; segments `STARTUP`, `CODE`, `RODATA`, `DATA`, `BSS`; ZP carved out of `$0000–$00FF` (reserve a fixed range for cc65 runtime: `sp`, `sreg`, `ptr1-4`, `tmp1-4`, `regbank`); C software stack at the top of RAM (`$DFFF` downward).
- Always generate: `-m build/x.map`, `-Ln build/x.lbl` (VICE-style label file), `-Wl --dbgfile`, and listings `-l`.
- Syscall opcodes are emitted via macros (`SYS_YIELD` → `.byte $03`, `SYS_PUTC` → `$13`, `SYS_EXIT` → `$23`) so a checker can whitelist only those macro expansions.

### 6.2 C compilers
- **cc65 path:** `cl65 -t none --cpu 65C02 -O -C cfg/user.cfg ...` with our own `crt0`, no libc beyond what we write (`syscalls`, `puts`, small `printf`). Use `--standard c99`. The stock cc65 runtime library is built for the 6502 and is valid 65C02 code, but run the opcode guard over anything we link.
- **llvm-mos path:** `mos-clang -mcpu=mosr65c02 -Os -nostartfiles -T user.ld ...` (or `mosw65c02`; verify CPU names against the installed release) using a custom platform directory (like `mos-sim`'s), with imaginary-register ZP count set via linker symbol (`__rc0..`) to match the budget.
- Compiler-specific `crt0` must: set `S`=`$FF` (kernel sets it, but initialise defensively), zero BSS, copy DATA if not preloaded, call `main`, then `SYS_EXIT`.

### 6.3 Utilities
- **Disassembly/inspection:** `da65` (cc65), `llvm-objdump --triple=mos`, plus a small script to dump the exact bytes the sim loaded.
- **Format conversion:** `objcopy`/ld65 raw binary output; a small Python script produces JSON/JS for the browser simulator (`{org, bytes, symbols}`).
- **Host-side build:** GNU make, optional CMake for llvm-mos; Python 3 for tooling.

### 6.4 Installation (Linux)
- cc65: `apt install cc65` (or build `master` from <https://github.com/cc65/cc65> for newer fixes).
- llvm-mos: prebuilt tarball from <https://github.com/llvm-mos/llvm-mos-sdk/releases>; pin the release in `tools/versions.txt`.
- Pin versions in CI (container image or download-with-checksum script) so builds are reproducible.

---

## 7. Guardrails and testing

| Check | Tool | Purpose |
| :--- | :--- | :--- |
| Opcode scan | `tools/check_opcodes.py` (uses a disassembly listing or `da65 --cpu 65C02`) | `$x3` trap opcodes appear only inside the syscall stubs (`$03/$13/$23`); no `$33–$F3` until assigned; no `WAI/STP` (`$CB/$DB`) in user binaries. The 65C02 has no illegal opcodes, so the scan is a disassembly from known entry points and must tolerate data in code (use the `.lbl`/map to find code ranges). |
| Memory-map check | ld65 map parsing | User image fits `$0200–$DFFF`; kernel fits 8 KB; ZP usage ≤ budget. |
| CPU functional test | Klaus Dormann's 6502 **and 65C02 extended-opcode** tests, including Rockwell bit ops and WAI/STP (`sim-wasm/test/cpu.test.js`; binaries fetched by `npm run fetch-tests`, trap hook disabled for the run) | Validate the simulator CPU independent of the toolchain. **Passing today.** Still to add: Bruce Clark's exhaustive decimal-mode test (65C02 mode) and Dormann's interrupt test. |
| Simulator integration test | `sim-wasm/test/sim.test.js` serves `sim-wasm/` over local HTTP and runs `index.html`'s script headless against a stubbed DOM | Fetches `manifest.json` + `.bin` files from server and checks both Assembly and cc65 C presets: syscall traps (`$03/$13/$23`), preemption, rogue-write fault, private ZP isolation, privileged WAI/STP fault. **Passing today.** |
| Kernel/task integration tests | Headless Node/Python harness running the simulator core: boot, preemption, syscalls, protection fault | Phase 2 exit criteria in `initial_plan.md`. |
| Golden-binary test | CI builds all sample tasks, compares sizes/hashes, publishes `.map` | Catch toolchain drift and bloat. |
| Later: RTL cross-check | Run the same `.bin` on the Verilog core in simulation (Verilator/iverilog) | Lock-step compare with JS simulator. |

---

## 8. Roadmap

| Step | Deliverable | Exit criteria |
| :--- | :--- | :--- |
| T0 ✅ | Install cc65 + ca65/ld65, create `os-6502/` skeleton and Makefile | **Done.** `tools/install_cc65.sh` + `os-6502/Makefile` build `kernel.bin`, tasks, `.map`, `.lbl`, `.lst`. |
| T0b ✅ | Migrate `sim-wasm` CPU to the W65C02S: full opcode set (CMOS + Rockwell/WDC), `BRK`/`JMP`/decimal fixes; syscalls moved from `$02/$12/$22` to `$03/$13/$23`; README updated | **Done.** `npm test` in `sim-wasm/`: Dormann 6502 functional + 65C02 extended tests pass, directed tests pass, headless demo test passes. |
| T1 ✅ | Port the simulator's kernel and 3 sample tasks from the JS mini-assembler to ca65 sources; sim loads `bin/*.bin` from HTTP server | **Done.** Internal mini-assembler removed; `sim.test.js` verifies HTTP loading and all demo events. |
| T2 ✅ | `crt0` + syscall stubs + shared headers; first C task with cc65 | **Done.** `task4_c.c` prints primes via `SYS_PUTC` under timer preemption (`c_demo` preset passes). |
| T3 (partial) | Opcode guard, map checks, CI | `tools/check_opcodes.py` runs on every `make` build; GitHub Actions CI workflow still to be added. |
| T4 | llvm-mos spike (see below) | Written comparison table filled with measured numbers. |
| T5 | Debug aids: symbol loading in sim UI, listing view, breakpoints by label | Source-level view of kernel and tasks in the simulator. |
| T6 (optional) | Tigger C experiment: compile `sieve.tc`/`blink.tc` using the Hopper toolchain, inspect output, estimate port effort | Go/no-go note appended to this file. |

---

## 9. Evaluation spike (before committing)

Build the same small benchmark set with each candidate and record the results in a table in this file:

1. `sieve`, 16-bit `fibonacci`, `memcpy`/`memset` loop, a 32-bit multiply, a `printf`-style hex/decimal printer, and a tiny state machine using `switch`.
2. Metrics: code size, RODATA/BSS/ZP usage, cycles in the simulator (instruction counter), build time, compiler warnings.
3. Verify the opcode guard passes (65C02, no stray `$x3`), the binary links at `$0200`, and tasks can be loaded into any bank.
4. Qualitative: ease of writing `crt0`/linker script, debuggability of the output, install friction on a clean machine, license review.

Decision rule: pick llvm-mos as the default C compiler only if it is ≥ 20 % smaller or faster on the benchmark set *and* its integration (custom platform + opcode guard) can be completed in a reasonable time; otherwise stay on cc65 and keep llvm-mos as an optional backend.

---

## 10. Open questions

1. Which FPGA 65C02 core do we use in Phase 3 (a real CMOS core vs. an NMOS core with a CMOS patch), and does it implement the Rockwell bit ops? *(Resolved: target is 65C02; trap opcodes are `$x3`.)*
2. How much zero page should each task reserve for the compiler runtime (cc65 ≈ 26 B; llvm-mos default is larger)?
3. Should tasks be position-independent or always linked at `$0200`? (Currently: always `$0200`, since each task has its own bank.)
4. Do we want a minimal C library of our own (e.g. `puts`, `printf`, `malloc` backed by the task bank), or use the compilers' stock libraries?
5. Is a Windows-hosted workflow required? (Tigger C/Hopper is Windows-first; everything else here is cross-platform.)

---

## 11. References

- cc65: <https://cc65.github.io/> and <https://github.com/cc65/cc65> (ca65, ld65, cl65, da65 docs)
- llvm-mos: <https://llvm-mos.org/> and <https://github.com/llvm-mos/llvm-mos-sdk>
- SDCC: <https://sdcc.sourceforge.net/>
- Oscar64: <https://github.com/drmortalwombat/oscar64>
- 64tass: <https://tass64.sourceforge.net/> · ACME: <https://sourceforge.net/projects/acme-crossass/> · vasm/vlink: <http://sun.hasenbraten.de/vasm/>
- Hopper & Tigger C: <https://github.com/sillycowvalley/Hopper> (`Source/Languages/TiggerC/ReadMe.md`, `Library.md`)
- Klaus Dormann's 6502 functional tests: <https://github.com/Klaus2m5/6502_65C02_functional_tests>
