# Project Specification: Multi-Process 6502 Hypervisor (Tang Nano 20K + WASM Prototype)

## 1. Architecture Overview
A preemptive, hardware-isolated multi-process **Rockwell/WDC W65C02S** system targeting the **Sipeed Tang Nano 20K** (`GW2AR-LV18QN88C8/I7`), validated first via a cycle-accurate **JavaScript/WebAssembly simulator** before Verilog synthesis.

* **Hardware Register Windowing:** 16 independent 6502 register sets (`A`, `X`, `Y`, `S`, `P`, `PC`) indexed by an active Task ID (`TID`, `0–15`). Bank `0` is permanently reserved for the Hypervisor/Kernel; Banks `1–15` belong to user processes.
* **Zero-Cycle Context Switching:** Preemption and syscalls freeze the active `PC` at an instruction boundary (`SYNC == 1`) and flip `ACTIVE_TID` to `0`, eliminating stack-push register saves (`PHA`/`TXA`/`TSX`).
* **Memory Isolation (MMU):**
  * `$0000–$01FF` (Zero Page + Stack): Mapped to a dedicated 512-byte slot per `TID` inside internal Block RAM (`16 × 512B = 8KB`).
  * `$0200–$DFFF` (User Code/Data): Mapped to an isolated 56KB bank in external 64Mbit SDRAM via `USER_BANK`.
  * `$DF00–$DF1F` (MMU & Shadow Registers): Accessible only when `PRIV == 1`. User-mode access triggers a protection fault trap to `TID 0`.
  * `$E000–$FFFF` (Hypervisor ROM/RAM): Read/Write in `PRIV == 1`; execution- or read-protected in `PRIV == 0`.
* **Syscall & Trap Mechanism:** In user mode (`PRIV == 0`), reserved W65C02S NOP opcodes in the `$x3` column (`$03` = `SYS_YIELD`, `$13` = `SYS_IO_REQ`, `$23` = `SYS_EXIT`; syscall number = `opcode >> 4`; the 65C02 has no illegal opcodes, so defined NOPs are repurposed) and memory violations trap directly into `TID 0` (`PRIV = 1`), leaving the user's `A`, `X`, `Y` registers intact in their hardware bank as syscall arguments. `WAI` (`$CB`) and `STP` (`$DB`) are privileged: executing them in user mode raises a protection fault instead of stopping the CPU.

---

## 2. MMU & Hypervisor Register Map (`$DF00–$DF17`)
*Gated by `PRIV == 1` (Hypervisor Mode). User-mode reads return `$FF`; user-mode writes trigger a hardware fault trap.*

| Address | Register | R/W | Bit Layout & Function |
| :--- | :--- | :--- | :--- |
| **`$DF00`** | `SYS_CTRL` | R/W | `[0]` `PRIV` (`1`=Hypervisor, `0`=User)<br>`[1]` `MMU_EN` (`1`=Enable ZP/Stack & Bank isolation)<br>`[6]` `FAULT_FLAG` (Set on user violation; write `1` to clear)<br>`[7]` `IRQ_ACK` (Write `1` to clear preemptive timer) |
| **`$DF01`** | `NEXT_TID` | R/W | `[3:0]` Target Task ID (`0–15`). Writing arms a switch to `NEXT_TID` (and sets `PRIV = (NEXT_TID == 0)`) at the end of the current instruction (`SYNC`). |
| **`$DF02`** | `USER_BANK` | R/W | `[7:0]` Selects physical 56KB SDRAM bank mapped to `$0200–$DFFF`. |
| **`$DF03`** | `TIMER_LOAD` | W | Sets preemptive countdown reload value (in multiples of 256 clock cycles). |
| **`$DF04`** | `CALLER_TID` | R | `[3:0]` Captures the `TID` that triggered the last timer preemption, syscall, or fault. |
| **`$DF05`** | `TRAP_CAUSE` | R | `0x00`=Timer Preempt, `0x01`=Syscall Opcode (`$x3`), `0x02`=Memory Protection Fault. |
| **`$DF06`** | `TRAP_DATA` | R | Captures the trapped syscall opcode byte (`$03`/`$13`/`$23`, for syscalls) or fault address low byte. |
| **`$DF07`** | `FAULT_ADDR_H` | R | Captures fault address high byte (for memory protection faults). |
| **`$DF10`** | `SHADOW_TID` | R/W | `[3:0]` Selects which task's register bank (`0–15`) is exposed at `$DF11–$DF17`. |
| **`$DF11`** | `SHADOW_A` | R/W | Direct access to `reg_A[SHADOW_TID]` |
| **`$DF12`** | `SHADOW_X` | R/W | Direct access to `reg_X[SHADOW_TID]` |
| **`$DF13`** | `SHADOW_Y` | R/W | Direct access to `reg_Y[SHADOW_TID]` |
| **`$DF14`** | `SHADOW_S` | R/W | Direct access to `reg_S[SHADOW_TID]` |
| **`$DF15`** | `SHADOW_P` | R/W | Direct access to `reg_P[SHADOW_TID]` |
| **`$DF16`** | `SHADOW_PCL` | R/W | Direct access to `reg_PC[SHADOW_TID][7:0]` |
| **`$DF17`** | `SHADOW_PCH` | R/W | Direct access to `reg_PC[SHADOW_TID][15:8]` |

---

## 3. Phased Implementation Plan

### Phase 1: JS/WASM Virtual FPGA Prototype (Browser / Node)
**Goal:** Validate the MMU, register windowing, syscall traps, and 6502 hypervisor kernel before touching Verilog.
* **Deliverables:**
  1. Single-file HTML/JS testbench wrapping a step-accurate 65C02 core (CMOS opcodes, Rockwell `RMB/SMB/BBR/BBS`) (e.g., `fake6502` compiled to WASM or a JS core with per-instruction hooks).
  2. `RegBankArray[16]` state manager swapping `A, X, Y, S, P, PC` on timer expiration, trap-opcode (`$x3`) fetch, or `STA $DF01`.
  3. Bus interceptor implementing `$0000–$01FF` per-TID banking, `$0200–$DFFF` SDRAM banking, `$DF00–$DF17` shadow access, and `PRIV` enforcement.
  4. Visual debugger UI showing live register states for `TID 0..3`, active memory banks, and cycle countdowns.
* **Exit Criteria:** Two isolated user tasks run concurrently (e.g., independent Zero Page counters + simulated UART/I2C syscall output), preempted smoothly by the kernel without corrupting each other's Zero Page or Stack.

### Phase 2: 65C02 Kernel & Toolchain Setup (ca65 / cc65; see [doc/dev_tools.md](doc/dev_tools.md))
**Goal:** Build a clean, deterministic hypervisor binary (`$E000–$FFFF`) and sample user binaries (`$0200`).
* **Deliverables:**
  1. `ca65` linker configs for Kernel ROM (`$E000–$FFFF`) and relocatable/fixed-origin User Tasks (`$0200–$DFFF`).
  2. Kernel Boot & Task Loader: Initializes `SHADOW_TID` (`1..N`) with `PC=$0200`, `S=$FF`, `P=$20`, and loads task binaries into isolated SDRAM banks.
  3. Round-Robin Scheduler & Syscall Dispatcher in `TID 0`: Reads `TRAP_CAUSE` (`$DF05`) and `CALLER_TID` (`$DF04`), services syscalls via `SHADOW_A/X/Y`, arbitrates shared virtual I/O (display/I2C queue), and resumes next task via `STA $DF01`.
* **Exit Criteria:** Kernel handles timer preemption, voluntary `SYS_YIELD` (`$03`), serialized console/I2C syscalls (`$13`), and terminates a rogue task attempting to write `$E000` without crashing sibling tasks.

### Phase 3: Tang Nano 20K Toolchain & Single-Core Bring-Up
**Goal:** Verify Gowin EDA workflow and run a stock 6502 core on the `GW2AR-LV18QN88C8/I7`.
* **Deliverables:**
  1. Gowin project with `.cst` pin constraints for the 27 MHz onboard oscillator, UART TX/RX, onboard LEDs, and SDRAM pins.
  2. Integration of Arlet Ottens' `verilog-6502` core connected to an 8KB Gowin BSRAM (`$E000–$FFFF` ROM + `$0000–$01FF` RAM).
  3. Verification via `openFPGALoader` running a UART "Hello World" test.
* **Exit Criteria:** Bitstream synthesizes cleanly and outputs characters over USB-UART.

### Phase 4: Verilog Register-Windowed 6502 Core
**Goal:** Modify the Verilog 6502 core to support 16 hardware register banks and instruction-boundary (`SYNC`) context switching.
* **Deliverables:**
  1. Replace scalar `A, X, Y, S, P, PC` registers in `cpu.v` with `reg [7:0] reg_A [0:15]` (etc.) indexed by `active_tid`.
  2. Implement `SYNC`-aligned trap state machine: on `timer_irq`, `unused_opcode`, or `mmu_fault`, hold `PC` at the next instruction boundary, latch `CALLER_TID` and `TRAP_CAUSE`, set `PRIV <= 1`, and switch `active_tid <= 4'd0`.
  3. Implement `NEXT_TID` (`$DF01`) delayed switch so `STA $DF01` completes in `TID 0` before `active_tid` transitions to the target user task.
  4. Verilator / Icarus Verilog testbench verifying 1-cycle context switches and shadow register read/writes (`$DF10–$DF17`).
* **Exit Criteria:** Verilog simulation matches the Phase 1 JS/WASM prototype cycle-for-cycle.

### Phase 5: Hardware MMU & SDRAM Arbiter Integration
**Goal:** Connect the windowed 6502 core to the Tang Nano 20K's 64Mbit embedded SDRAM with hardware-enforced bank isolation.
* **Deliverables:**
  1. `mmu.v` translating `$0000–$01FF` $\rightarrow$ `{active_tid, addr[8:0]}` in BSRAM, and `$0200–$DFFF` $\rightarrow$ `{user_bank, addr[15:0]}` in SDRAM.
  2. SDRAM controller interface with CPU `RDY` (wait-state) stall generation during SDRAM refresh or row-miss cycles.
  3. Hardware write-protect and bus-fault detector asserting `mmu_fault` on illegal user-mode accesses.
* **Exit Criteria:** Multi-process kernel and user binaries from Phase 2 run natively on the Tang Nano 20K hardware at target clock speed (27–54 MHz) with hardware-enforced memory isolation.

---

## 4. Suggested Initial Repository Layout
```text
6502-fpga-hypervisor/
├── sim-wasm/               # Phase 1: JS/WASM virtual FPGA & UI debugger
│   ├── index.html          # Single-file interactive visualizer & bus monitor
│   ├── mmu_bus.js          # MMU register map, bank translation, & trap logic
│   └── core_wrapper.js     # 16-bank register window wrapper around 6502 core
├── os-6502/                # Phase 2: 6502 Assembly Kernel & User Tasks
│   ├── Makefile            # ca65 / ld65 build scripts
│   ├── kernel.s            # TID 0 scheduler, syscall handler, & fault recovery
│   ├── task_a.s            # Sample user process 1
│   └── task_b.s            # Sample user process 2
└── fpga-tang20k/           # Phases 3–5: Verilog RTL & Gowin Project
    ├── rtl/
    │   ├── top.v           # Clocking, UART, SDRAM controller, & glue logic
    │   ├── cpu_banked.v    # Modified 16-bank 6502 core
    │   └── mmu.v           # Address translator, shadow regs, & fault unit
    ├── tb/                 # Verilator / Icarus Verilog testbenches
    └── constraints/
        └── tang_nano_20k.cst
