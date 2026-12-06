# 6502 FPGA Hypervisor & Register-Windowed MMU Simulator

This repository holds the prototype and design for a preemptive, hardware-isolated multi-process 6502 system targeting the **Sipeed Tang Nano 20K** (see [initial_plan.md](initial_plan.md) for the full 5-phase roadmap).

Phase 1 is implemented as a self-contained, browser-based virtual FPGA simulator in [`sim-wasm/index.html`](sim-wasm/index.html). It models a 16-bank register-windowed 6502 CPU, an isolating MMU (`$DF00–$DF17`), zero-cycle context switching, a mini-assembler, a 6502 hypervisor kernel, and three sample user tasks.

---

## Quick Start

No build step or local server is required:

1. Open [`sim-wasm/index.html`](sim-wasm/index.html) directly in any modern browser.
2. Use the toolbar controls:
   - **Step Inst** — Execute a single 6502 instruction (or timer preemption boundary) and refresh all views.
   - **Run / Pause** — Continuously step the CPU (`6` instructions every `60 ms`).
   - **Reset** — Clear all memory/registers, re-assemble the kernel and tasks, and reboot at `$E000` in Bank `0`.

### Dashboard Panels

- **Hardware Register Banks (left):** Live `PC`, `SP`, `P`, `A`, `X`, `Y` and status (`RUNNING`, `PAUSED`, `KILLED`) for `TID 0` through `TID 3`.
- **Hypervisor Arbitrated Console (top center):** Character stream written by the kernel to the virtual UART MMIO hook (`$EFFE`) in response to user `SYS_PUTC` (`$12`) syscalls.
- **Hardware Trap & Context-Switch Event Log (bottom center):** Chronological log of `TIMER_PREEMPT`, `SYSCALL_OPCODE`, and `MEM_PROT_FAULT` traps into `TID 0`.
- **FPGA MMU Registers (top right):** Live values of `$DF00–$DF10`, including the active TID, SDRAM bank, and timer countdown.
- **Isolated Zero Pages (bottom right):** First 8 bytes (`$00–$07`) of each task's private Zero Page (`TID 0..3`), showing that tasks can share identical Zero Page addresses without colliding.

---

## How the Simulator Works

### 1. Register-Windowed CPU (`fpga.banks`)

Instead of a single set of 6502 registers, the virtual hardware maintains **16 independent register banks** (`fpga.banks[0..15]`), each containing its own `A`, `X`, `Y`, `S`, `P`, and `PC`:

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
| **`$DF06`** | `TRAP_DATA` | R | Unused syscall opcode byte (`$02`/`$12`/`$22`) or fault address low byte. |
| **`$DF07`** | `FAULT_ADDR_H` | R | Fault address high byte (for memory protection faults). |
| **`$DF10`** | `SHADOW_TID` | R/W | Selects which register bank (`0–15`) is exposed through `$DF11–$DF17`. |
| **`$DF11–$DF17`** | `SHADOW_A/X/Y/S/P/PCL/PCH` | R/W | Direct kernel read/write access to the selected task's registers. |

---

### 4. Instruction Cycle, Traps & Zero-Cycle Context Switching

Each call to `stepCPU()` follows three stages:

1. **Preemptive Timer Check (instruction boundary):**
   If a user task is running (`activeTid !== 0`) and `mmuEnabled` is set, `timerCount` is decremented *before* fetching the next instruction. When `timerCount <= 0`, `triggerTrap(0, 0, 0)` fires immediately—leaving the user task's `PC` cleanly at the next instruction boundary.
2. **Fetch & Execute:**
   The core fetches and executes one instruction against `fpga.banks[fpga.activeTid]`. Three unused 6502 opcodes act as hardware syscalls:
   - `$02` (`SYS_YIELD`) — Voluntary yield to the next runnable task.
   - `$12` (`SYS_PUTC`) — Output the character in the caller's `A` register via the kernel console.
   - `$22` (`SYS_EXIT`) — Terminate the calling task.

   Executing any of these calls `triggerTrap(1, opcode, 0)`. Attempting a protected memory access calls `triggerTrap(2, addrLo, addrHi)`.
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

### 5. Built-In Mini-Assembler (`assemble`)

On boot/reset, `assemble(lines, origin)` compiles the embedded assembly arrays into machine code in two passes:

- **Pass 1:** Strips `;` comments, records standalone identifier labels (`LABEL:`), and computes instruction offsets (`1`, `2`, or `3` bytes).
- **Pass 2:** Resolves labels, hex/decimal/character literals (`#$22`, `#T`, `$DF01`), and emits opcodes—including the three custom syscall mnemonics (`SYS_YIELD`, `SYS_PUTC`, `SYS_EXIT`).

---

### 6. Demo Firmware Loaded on Reset

`resetSystem()` assembles and loads four programs into their isolated physical memory regions:

| Task | Load Location | Behavior |
| :--- | :--- | :--- |
| **TID 0 — Hypervisor Kernel** (`KERNEL_ASM`) | `kernelRom` (`$E000`) | Initializes `TASK_ALIVE` flags in `TID 0` Zero Page (`$01–$03`), initializes Banks `1–3` via shadow registers (`PC=$0200, S=$FF, P=$20`), enables the MMU, and runs a round-robin scheduler with syscall dispatch and fault termination. |
| **TID 1 — Counter Task** (`TASK1_ASM`) | SDRAM Bank `1` (`$0200`) | Increments its private Zero Page `$00`, prints `T1:<digit> ` via `SYS_PUTC`, and yields voluntarily with `SYS_YIELD`. |
| **TID 2 — Fibonacci Task** (`TASK2_ASM`) | SDRAM Bank `2` (`$0200`) | Computes Fibonacci numbers mod 8 (`2, 3, 5, 0, 5, 5, 2, 7, 1, 0, 1, 1, ...`) in its private Zero Page `$00–$02` and prints `T2=<n> `. Never yields—relies entirely on hardware `TIMER_PREEMPT`. |
| **TID 3 — Rogue Task** (`TASK3_ASM`) | SDRAM Bank `3` (`$0200`) | Prints `!ROGUE `, then executes an illegal `STA $E000` into Kernel ROM. The MMU raises `MEM_PROT_FAULT`, the kernel marks `TASK_ALIVE[3] = 0`, and Tasks 1 and 2 continue running unaffected. |

---

## Simulator Simplifications vs. Target FPGA Hardware

Because `sim-wasm/index.html` is a Phase 1 architectural validation prototype, a few details are simplified relative to the Tang Nano 20K hardware design in [initial_plan.md](initial_plan.md):

- **Instruction-stepped core:** `stepCPU()` executes one complete instruction per step (accumulating nominal cycle counts) and decrements the preemptive timer once per user instruction rather than in multiples of 256 clock cycles.
- **Focused opcode set:** The JS 6502 core implements the subset of instructions needed by the kernel and demo tasks (loads/stores, transfers, stack, `INC`/`INX`/`DEX`/`INY`/`DEY`, `ADC` imm/zp, `AND`/`ORA`, compares, branches, `JMP`/`JSR`/`RTS`, `NOP`, and syscall traps).
- **Idealized memory timing:** SDRAM reads/writes complete immediately without modeling refresh or row-miss `RDY` wait states.
