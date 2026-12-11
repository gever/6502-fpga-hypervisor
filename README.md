# 6502 FPGA Hypervisor & Register-Windowed MMU Simulator

This repository holds the prototype and design for a preemptive, hardware-isolated multi-process 6502 system targeting the **Sipeed Tang Nano 20K** (see [initial_plan.md](initial_plan.md) for the full 5-phase roadmap).

Phase 1 is implemented as a browser-based virtual FPGA simulator in [`sim-wasm/index.html`](sim-wasm/index.html). It models a 16-bank register-windowed **W65C02S** CPU (Rockwell/WDC 65C02: all 256 opcodes, `RMB/SMB/BBR/BBS`, `WAI`/`STP`), an isolating MMU (`$DF00–$DF17`), zero-cycle context switching, a 65C02 hypervisor kernel, and sample assembly and C user tasks built with `cc65`/`ca65`/`ld65` ([`os-6502/`](os-6502/Makefile)) and loaded from the HTTP server.

> **CPU target:** the emulated CPU is the **Rockwell/WDC W65C02S**. The instruction core lives in [`sim-wasm/w65c02.js`](sim-wasm/w65c02.js) and passes Klaus Dormann's 6502 functional and 65C02 extended-opcode tests (`cd sim-wasm && npm run fetch-tests && npm test`). Syscalls use the W65C02S's 1-byte NOP column `$x3` (`$03`/`$13`/`$23`) because the 65C02 has no illegal opcodes to repurpose. See [doc/dev_tools.md](doc/dev_tools.md) §1.1.

---

## Quick Start

1. Install `cc65` (if not already installed; builds locally into `toolchain/cc65` without root) and compile the kernel and user tasks:
   ```sh
   ./tools/install_cc65.sh
   make build
   ```
2. Start a local static HTTP server (browsers restrict `fetch()` on `file://` URLs):
   ```sh
   make serve
   ```
3. Open <http://localhost:8000/sim-wasm/> in a browser.
4. Use the toolbar controls:
   - **Preset selector** — Switch between the Assembly demo (`Counter + Fib + Rogue`), the C + Assembly demo (`cc65 Primes + Counter + Rogue`), or all 4 tasks (`TID 1..4`).
   - **Step Inst** — Execute a single W65C02S instruction (or timer preemption boundary) and refresh all views.
   - **Run / Pause** — Continuously step the CPU (`6` instructions every `60 ms`).
   - **Reset** — Re-fetch the selected preset's machine-code binaries from the server and reboot at the `$FFFC` reset vector (`$E000`) in Bank `0`.

To run the headless CPU and HTTP-loaded simulator test suite:
```sh
cd sim-wasm && npm run fetch-tests && cd ..
make test
```

### Dashboard Panels

- **Hardware Register Banks (left):** Live `PC`, `SP`, `P`, `A`, `X`, `Y` and status (`RUNNING`, `PAUSED`, `KILLED`) for `TID 0` through `TID 3`.
- **Hypervisor Arbitrated Console (top center):** Character stream written by the kernel to the virtual UART MMIO hook (`$EFFE`) in response to user `SYS_PUTC` (`$13`) syscalls.
- **Hardware Trap & Context-Switch Event Log (bottom center):** Chronological log of `TIMER_PREEMPT`, `SYSCALL_OPCODE`, and `MEM_PROT_FAULT` traps into `TID 0`.
- **FPGA MMU Registers (top right):** Live values of `$DF00–$DF10`, including the active TID, SDRAM bank, and timer countdown.
- **Isolated Zero Pages (bottom right):** First 8 bytes (`$00–$07`) of each task's private Zero Page (`TID 0..3`), showing that tasks can share identical Zero Page addresses without colliding.

---

## How the Simulator Works

### 1. Register-Windowed CPU (`fpga.banks`)

Instead of a single set of W65C02S registers, the virtual hardware maintains **16 independent register banks** (`fpga.banks[0..15]`), each containing its own `A`, `X`, `Y`, `S`, `P`, and `PC`:

- **Bank `0` (`TID 0`)** is permanently reserved for the Hypervisor/Kernel.
- **Banks `1–15` (`TID 1–15`)** belong to isolated user processes.

`stepCPU()` always operates on `fpga.banks[fpga.activeTid]`. Switching tasks does not push or pull registers on a stack—it simply changes `fpga.activeTid`, making context switches instantaneous and preserving user registers (`A`, `X`, `Y`) in place as syscall arguments.

---

### 2. Memory Map & Bus Isolation (`busRead` / `busWrite`)

Every memory access passes through the virtual MMU bus interceptor:

| Address Range | Backing Storage | Isolation & Protection Rules |
| :--- | :--- | :--- |
| **`$0000–$01FF`** | `zpStackRam` (`16 × 512 B` BSRAM) | Indexed by `activeTid` when `MMU_EN = 1` (or `0` when disabled), giving every task a private Zero Page and hardware stack. |
| **`$0200–$DFFF`** | `sdram` (`16 × 56 KB` banks) | Indexed by `USER_BANK` (`$DF02`) when `MMU_EN = 1` (or bank `0` when disabled). |
| **`$DF00–$DF17`** | MMU & Shadow Registers | Accessible **only when `PRIV = 1`**. User-mode reads or writes trigger a `MEM_PROT_FAULT` trap (`cause = 2`); user-mode reads return `$FF`. |
| **`$E000–$FFFF`** | `kernelRom` (`8 KB`) | Readable by kernel/bus; **write-protected when `PRIV = 0`**. A user-mode write triggers `MEM_PROT_FAULT`. |
| **`$EFFE`** | Virtual UART MMIO hook | Privileged writes (`PRIV = 1`) append the written byte as an ASCII character to the console UI. |

---

### 3. MMU & Shadow Registers (`$DF00–$DF17`)

| Address | Name | Access | Behavior in Simulator |
| :--- | :--- | :--- | :--- |
| **`$DF00`** | `SYS_CTRL` | R/W | `[0]` `PRIV` (`1`=Kernel, `0`=User), `[1]` `MMU_EN`, `[6]` `FAULT_FLAG` (write `1` to clear), `[7]` `IRQ_ACK` (write `1` to clear). |
| **`$DF01`** | `NEXT_TID` / `ACTIVE_TID` | R/W | Read returns `activeTid`. Write latches `nextTidPending` (`0–15`), which commits at the end of the current instruction (`SYNC` boundary) and sets `PRIV = (target === 0)`. |
| **`$DF02`** | `USER_BANK` | R/W | Selects the 56 KB SDRAM bank (`0–15`) mapped into `$0200–$DFFF`. |
| **`$DF03`** | `TIMER_LOAD` | R/W | Sets `timerReload` (instruction count per quantum; `0` clamps to `1`) and immediately reloads `timerCount`. |
| **`$DF04`** | `CALLER_TID` | R | Task ID that triggered the most recent trap. |
| **`$DF05`** | `TRAP_CAUSE` | R | `0x00` = Timer Preempt, `0x01` = Syscall Opcode, `0x02` = Memory Protection Fault. |
| **`$DF06`** | `TRAP_DATA` | R | Trapped syscall opcode byte (`$03`/`$13`/`$23`) or fault address low byte. |
| **`$DF07`** | `FAULT_ADDR_H` | R | Fault address high byte (for memory protection faults). |
| **`$DF10`** | `SHADOW_TID` | R/W | Selects which register bank (`0–15`) is exposed through `$DF11–$DF17`. |
| **`$DF11–$DF17`** | `SHADOW_A/X/Y/S/P/PCL/PCH` | R/W | Direct kernel read/write access to the selected task's registers. |

---

### 4. Instruction Cycle, Traps & Zero-Cycle Context Switching

Each call to `stepCPU()` follows three stages:

1. **Preemptive Timer Check (instruction boundary):**
   If a user task is running (`activeTid !== 0`) and `mmuEnabled` is set, `timerCount` is decremented *before* fetching the next instruction. When `timerCount <= 0`, `triggerTrap(0, 0, 0)` fires immediately—leaving the user task's `PC` cleanly at the next instruction boundary.
2. **Fetch & Execute:**
   The core fetches and executes one instruction against `fpga.banks[fpga.activeTid]`. W65C02S instructions execute via `W65C02S.step()` (`w65c02.js`). In **user mode** (`PRIV = 0`), an opcode hook turns three 1-byte NOPs from the `$x3` column into hardware syscalls (in hypervisor mode they are plain NOPs):
   - `$03` (`SYS_YIELD`) — Voluntary yield to the next runnable task.
   - `$13` (`SYS_PUTC`) — Output the character in the caller's `A` register via the kernel console.
   - `$23` (`SYS_EXIT`) — Terminate the calling task.

   Executing any `$x3` opcode in user mode calls `triggerTrap(1, opcode, 0)` (`$33`–`$F3` are reserved for future syscalls and currently trap with `TRAP_DATA` = opcode). `WAI` (`$CB`) and `STP` (`$DB`) are privileged: in user mode they raise a protection fault (`triggerTrap(2, ...)` with the opcode's own address) rather than stopping the CPU. Attempting a protected memory access calls `triggerTrap(2, addrLo, addrHi)`.
3. **`SYNC`-Aligned Context Switch Commit:**
   When the kernel writes a user TID to `$DF01` (`STX $DF01` or `STA $DF01`), the switch is deferred until the end of that instruction (`fpga.nextTidPending`). That lets the store complete in `TID 0` while advancing Bank `0`'s `PC` to the immediately following instruction (`JMP TRAP_ENTRY`), then flips `activeTid` to the user task and drops `privMode` to `false`.

#### Why `JMP TRAP_ENTRY` Works Without a Stack Frame

When the kernel dispatches or resumes a user task:

```asm
STX $DF01        ; Arms switch to user TID at end of this instruction
JMP TRAP_ENTRY   ; Never executes until the NEXT trap returns to TID 0!
```

Because `TID 0`'s `PC` stays frozen at `JMP TRAP_ENTRY` while the user task runs, the next timer preemption, syscall, or protection fault flips `activeTid` back to `0` and immediately resumes the kernel at `JMP TRAP_ENTRY`.

#### Preserving Time Slices Across Fast Syscalls

- `triggerTrap()` reloads `timerCount = timerReload` **only** on `TIMER_PREEMPT` (`cause === 0`), not on syscalls or faults.
- Committing `$DF01` (`NEXT_TID`) does **not** reset `timerCount`.
- Consequently:
  - **`RESUME_CALLER`** (after `SYS_PUTC`) returns to the calling task with its remaining quantum intact, preventing I/O-heavy tasks from starving other tasks by resetting the timer.
  - **`DISPATCH_CUR`** (after a yield, preemption, or fault) explicitly writes `$22` (`34` instructions) to `$DF03` (`TIMER_LOAD`) so each newly scheduled task gets a fresh quantum.

---

### 5. Firmware Build & Server Loader (`os-6502/` → `sim-wasm/bin/`)

Instead of an in-browser assembler, firmware is compiled offline with the `cc65` toolchain (`--cpu 65C02`) and fetched by the simulator over HTTP:

- **Kernel (`os-6502/kernel/kernel.s`):** Assembled with `ca65` and linked with `ld65` (`os-6502/cfg/kernel.cfg`) into `kernel.bin` (`$E000–$FFFF`, 8 KB including `$FFFA–$FFFF` hardware vectors).
- **Assembly tasks (`task1_counter.s`, `task2_fib.s`, `task3_rogue.s`):** Linked at `$0200` with `os-6502/cfg/user.cfg`.
- **C tasks (`task4_c.c`):** Compiled with `cc65 -t none --cpu 65C02 -O --standard c99`, linked with `os-6502/user/crt0.s`, `os-6502/user/syscalls.s`, `os-6502/user/libhyper.c`, and `sim65c02.lib`.
- **Guardrail (`tools/check_opcodes.py`):** Scans executable segments from each `.map` file to ensure no stray `$x3` trap opcodes or user-mode `WAI`/`STP` instructions exist and that memory/Zero-Page budgets are respected.
- **Manifest (`sim-wasm/bin/manifest.json`):** Generated by `tools/gen_manifest.py`; `sim-wasm/index.html` fetches the manifest and `.bin` images via `fetch(..., { cache: 'no-store' })` and boots from the `$FFFC` reset vector.

---

### 6. Demo Firmware Loaded on Reset

`loadPreset()` fetches the selected preset's binaries from the server and `resetSystem()` writes them into `kernelRom` and the isolated SDRAM banks (`$0200`):

| Task | Load Location | Behavior |
| :--- | :--- | :--- |
| **TID 0 — Hypervisor Kernel** (`kernel.bin`) | `kernelRom` (`$E000`) | Probes SDRAM banks `1–15` at `$0200` to discover loaded tasks, initializes their register banks (`PC=$0200, S=$FF, P=$20`), enables the MMU, and runs a round-robin scheduler with syscall dispatch and fault termination (`STP` if all tasks exit). |
| **TID 1 — Counter Task** (`task1_counter.bin`) | SDRAM Bank `1` (`$0200`) | Increments its private Zero Page `$00` (1–9), prints `T1:<digit> ` via `SYS_PUTC`, and yields voluntarily with `SYS_YIELD`. |
| **TID 2 — Fibonacci Task** (`task2_fib.bin`) | SDRAM Bank `2` (`$0200`) | Computes Fibonacci numbers mod 8 (`2, 3, 5, 0, 5, 5, 2, 7, 1, 0, 1, 1, ...`) in its private Zero Page `$00–$02` and prints `T2=<n> `. Never yields—relies entirely on hardware `TIMER_PREEMPT`. |
| **TID 3 — Rogue Task** (`task3_rogue.bin`) | SDRAM Bank `3` (`$0200`) | Prints `!ROGUE `, then executes an illegal `STA $E000` into Kernel ROM. The MMU raises `MEM_PROT_FAULT`, the kernel marks `TASK_ALIVE[3] = 0`, and other tasks continue running unaffected. |
| **C Task (`task4_c.bin`, C presets)** | SDRAM Bank `1` or `4` (`$0200`) | Compiled from C (`task4_c.c`) using `cc65` + `crt0.s` + `syscalls.s`. Prints `[C:OK] C=2 C=3 ...` (primes up to 29) using `sys_puts()` / `sys_put_u16()` / `sys_yield()`. |

---

## Simulator Simplifications vs. Target FPGA Hardware

Because `sim-wasm/index.html` is a Phase 1 architectural validation prototype, a few details are simplified relative to the Tang Nano 20K hardware design in [initial_plan.md](initial_plan.md):

- **Instruction-stepped core:** `stepCPU()` executes one complete instruction per step (accumulating W65C02S cycle counts) and decrements the preemptive timer once per user instruction rather than in multiples of 256 clock cycles.
- **No bus dummy cycles:** `W65C02S.step()` models all 256 opcodes and page-cross/branch cycle counts, but omits internal bus dummy reads/writes.
- **Idealized memory timing:** SDRAM reads/writes complete immediately without modeling refresh or row-miss `RDY` wait states.
