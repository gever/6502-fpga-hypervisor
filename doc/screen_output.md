# HDMI Screen Output Design Analysis (Tang Nano 20K)

This document analyzes architectural options for generating **640×480 (1-bit, 16-color, or 256-color)** video over the **Sipeed Tang Nano 20K** HDMI port, along with how user tasks in the 16-bank 6502 hypervisor should render graphics without sacrificing hardware isolation or performance.

---

## 1. Hardware Constraints on Tang Nano 20K (`GW2AR-LV18QN88C8/I7`)

### Framebuffer Memory Footprint vs. On-Chip BSRAM
* **640×480 total pixels:** `307,200` pixels
  * **Monochrome (1 bpp):** `38,400 bytes` (~37.5 KB)
  * **16 colors (4 bpp):** `153,600 bytes` (~150 KB)
  * **256 colors (8 bpp):** `307,200 bytes` (~300 KB)
* **Internal BSRAM:** ~92 KB of standard 8-bit data (`46 × 18 Kbit` blocks at 2 KB per block, or ~103.5 KB counting 9-bit parity), part of which is already needed for the hypervisor's Kernel ROM (`$E000–$FFFF`) and per-TID Zero Page/Stack RAM (`16 × 512 B = 8 KB`).
* **Implication:** A 4 bpp or 8 bpp 640×480 bitmap **cannot fit in internal BSRAM**; it must either live in the **64 Mbit (8 MB) embedded SDRAM** or use a tile/pixel-doubled representation. By contrast, a **1-bit 640×480 framebuffer (38.4 KB)** *does* fit in internal BSRAM (see Section 4).

### HDMI / TMDS Clocking
* Standard 640×480 @ 60 Hz uses a **~25.175–25.2 MHz pixel clock** and a **~125.875–126 MHz (5×) serial TMDS clock**.
* Using the Tang Nano 20K's 27 MHz onboard oscillator, a Gowin `rPLL` can generate the 5× serial clock and pixel clock to feed `OSER10` DDR serializers on the TMDS RGB and clock pairs (DVI-compatible RGB over HDMI requires no audio or infoframe packets).

### 6502 Addressing Limit
* The 6502 CPU has a **64 KB address space**, with `$0200–$DFFF` (56 KB) available for user RAM/ROM.
* A 150 KB or 300 KB framebuffer is 2.7× to 4.8× larger than the entire 6502 address space, so the CPU cannot view a full 640×480 bitmap linearly at once without bank-switching/windowing or a command interface.

---

## 2. Approaches for 640×480 Video Generation

### Option A: SDRAM-Backed Bitmap Framebuffer + BSRAM Scanline Buffer
* **Architecture:** Store one or more 640×480 framebuffers (150 KB at 4 bpp or 300 KB at 8 bpp) in the 8 MB embedded SDRAM. During HBlank and ahead of the active scanline, an SDRAM DMA controller bursts the next line into a small **1–2 KB dual-port BSRAM line buffer**, which streams pixel indices at 25.2 MHz through a **256-entry RGB palette LUT** to the TMDS encoder.
* **Bandwidth:** Average scanout at 640×480 @ 60 Hz (8 bpp) is ~18.4 MB/s (~25.2 MB/s during active pixels), well within the embedded SDRAM's bandwidth. Video DMA receives highest priority in the SDRAM arbiter, stalling the 6502 via `RDY` only on conflicting cycles.
* **Pros:** True per-pixel 640×480 graphics; abundant room in 8 MB SDRAM for double buffering and per-task offscreen surfaces.
* **Cons:** Requires an SDRAM priority arbiter and a banking/command mechanism for the 6502 to write pixels.

### Option B: Tile + Sprite + Palette Engine in BSRAM
* **Architecture:** Store a tilemap (e.g., `80×60` or `40×30`), tile character/pattern RAM, hardware sprites, and a 16/256-color palette entirely inside internal BSRAM (~32–64 KB total), and render 640×480 pixels on the fly in Verilog.
* **Pros:**
  * Zero SDRAM contention and zero `RDY` stalls from video scanout.
  * Single-cycle deterministic CPU access.
  * Very high effective throughput for a 6502: writing 1 tile ID updates an entire 8×8 (64-pixel) block.
* **Cons:** Not an arbitrary per-pixel 640×480 bitmap (unless pixel-doubling a **320×240 @ 4 bpp = 38.4 KB** bitmap in BSRAM 2× to 640×480 HDMI).

### Option C: SDRAM Bitmap + FPGA Hardware 2D Blitter (Recommended for High-Performance Bitmaps)
* **Architecture:** Combine Option A's SDRAM framebuffer and line buffer with a **Verilog 2D blitter / fill / line state machine** exposed to the kernel over MMIO.
* **Why it matters:** Even at 27–54 MHz, a 6502 CPU copying 300 KB byte-by-byte takes several cycles per byte (millions of cycles for a full-screen clear or scroll). An FPGA blitter operating directly on SDRAM clears, fills, and copies rectangles orders of magnitude faster while freeing the 6502 to run application logic.

---

## 3. Direct Screen Memory vs. Kernel `SYSCALL` Primitives

With performance and multi-task isolation (`TID 1..15`) both required, neither classic pure-direct writes nor fine-grained per-pixel syscalls is optimal on its own.

### Limitations of Pure Approaches

| Approach | Strengths | Weaknesses in This Architecture |
| :--- | :--- | :--- |
| **Shared Direct Screen Memory** (classic 6502 style) | Zero syscall overhead per pixel write (`STA`). | **Breaks task isolation** (tasks overwrite each other and race on 4 bpp read-modify-write bytes). **Still hits the 64 KB wall**—150–300 KB requires bank registers, which cannot be exposed directly to untrusted tasks. **CPU-bound** on large fills/scrolls. |
| **Fine-Grained `SYSCALL` Primitives** (e.g., `SYS_PLOT(x, y, c)`) | Preserves strict isolation and lets kernel clip/composite per `TID`. | Even with 1-cycle register-windowed traps into `TID 0`, kernel dispatch takes ~20–40+ cycles per call—making per-pixel or per-character traps a severe bottleneck. |

---

### Recommended Hybrid Architectures (High Performance + Full Isolation)

#### 1. Per-Task Command List in User RAM + Single `SYS_GFX_SUBMIT` + FPGA Blitter *(Fastest for 640×480 Bitmap)*
1. Each user task writes a batch of drawing commands (`FILL_RECT`, `BLIT`, `LINE`, `DRAW_TEXT`) into its own isolated `$0200–$DFFF` memory at full 6502 speed with **zero traps**.
2. Once per frame (or batch), the task executes a single `SYSCALL` (`SYS_GFX_SUBMIT`), passing the command buffer pointer and length in its preserved `A/X/Y` registers.
3. The kernel (`TID 0`) validates and clips coordinates to the task's window/surface and dispatches the list to the **FPGA hardware blitter** over SDRAM.

* **Result:** Only one syscall per frame, strict per-task isolation, no 64 KB address-space crowding, and SDRAM-speed hardware fills/blits.

#### 2. MMU-Mapped Per-Task Private Surface / Tile Aperture + `SYS_FLIP` *(Best for Direct `STA` Rendering)*
1. Reserve a fixed aperture in the 6502 address map (for example, `$C000–$DFFF` = 8 KB, or a per-TID BSRAM tile buffer) backed by a kernel-managed MMU video-offset register per `TID`.
2. When `active_tid` is running, the MMU maps that window exclusively to **that task's private offscreen SDRAM surface or tile buffer**. The task performs direct `STA` writes at full bus speed without ever being able to touch another task's video memory.
3. When a frame is ready, the task issues a single `SYS_FLIP` syscall so the kernel (or hardware compositor/DMA) presents or composites its surface into the active HDMI framebuffer during VBlank.

* **Result:** Preserves the classic 6502 direct-memory programming model and full write speed while enforcing hardware isolation through the MMU.

---

## 4. How Much Simpler Is a 1-Bit 640×480 Display?

Switching to **1-bit (2-color) 640×480** shrinks the framebuffer to **`38,400 bytes` (~37.5 KB)**, which changes the hardware/software trade-offs significantly.

### Where It Gets Dramatically Simpler (FPGA Hardware & Memory)
* **Fits entirely inside internal BSRAM:** One 38.4 KB framebuffer consumes **19 of the 46 BSRAM blocks** (leaving 19 blocks / ~38 KB free after reserving 8 KB for Kernel ROM and 8 KB for per-TID ZP/Stack).
* **Removes SDRAM video DMA for the framebuffer itself:** Storing the framebuffer in dual-port BSRAM allows the HDMI pixel generator to read Port B continuously at 25.2 MHz while the 6502 reads/writes Port A independently—no scanline prefetch FIFO and no `RDY` stalls caused by video scanout.
  * **Caveat (project-specific):** In this design all user code/data (`$0200–$DFFF`) already lives in SDRAM with `RDY` wait-states (Phase 5 in `initial_plan.md`), so an SDRAM arbiter is required regardless. The 1-bit BSRAM approach therefore saves a video DMA *master*, not the arbiter itself—a smaller win than it first appears. Video bandwidth is also tiny (~5 MB/s at 1 bpp + attributes; ~25 MB/s even at 8 bpp).
* **No palette LUT:** Each 1-bit pixel simply selects between two 24-bit RGB constants (foreground/background), which can be exposed as two simple MMIO color registers.
* **Fits inside the 6502's 64 KB address space:** 37.5 KB can fit directly inside `$0200–$DFFF` (leaving ~18.5 KB) or behind a small page window, and full-screen software clears/scrolls are **8× faster** than 8 bpp (`38.4 KB` vs. `307.2 KB`).

### Where It Does Not Get Simpler (HDMI & 6502 Software)
* **HDMI PHY & timing are identical:** Displays still require full 24-bit RGB TMDS frames at ~25.2 MHz pixel clock and ~126 MHz 5× serializer clock (`rPLL` + `OSER10` + HSync/VSync). Dropping from 8 bpp to 1 bpp saves zero TMDS serialization logic.
* **Single-pixel plotting is trickier on a 6502:** With 8 pixels packed per byte, plotting an arbitrary `(x, y)` pixel requires a bit-masked **read-modify-write** (`LDA` + `ORA`/`AND` + `STA` with an `x & 7` mask table), whereas 8 bpp is a single `STA`. *(However, 8×8 text glyphs and horizontal fills are faster at 1 bpp because 1 byte write updates 8 pixels at once.)*
* **Multi-task isolation still needs kernel/MMU control:**
  * Sharing a single 1-bit framebuffer directly across user tasks makes preemption races worse: a task preempted between `LDA` and `STA` corrupts neighboring bits in the same byte (8 horizontal pixels).
  * Two 38.4 KB buffers + Kernel ROM + ZP/Stack would consume all `46/46` BSRAM blocks, so per-task offscreen buffers or double-buffering still belong in SDRAM or behind the **batched command list + `SYS_GFX_SUBMIT`** pattern (drawing into clipped task regions of the single BSRAM framebuffer).

---

## 5. Project-Specific Approach: Scan Out Directly from Task Banks

The hypervisor already provides a **private SDRAM bank per TID** and a **PRIV-gated register file** that only the kernel can write. That suggests a design that needs no framebuffer aperture and no pixel syscalls: **the video engine reads each task's screen straight out of that task's own bank.**

### Hardware Windows Sourced from Task Banks (Zero-Copy Compositor)
* **Window table:** One slot per TID, each holding `{bank, base, stride, x, y, w, h, mode, z}`. Only the kernel can program it (via `$DFxx` MMIO registers, PRIV=1 only).
* **Tasks draw with plain `STA`** into their own normal RAM at full 6502 speed. Isolation is free: a task can only touch its own bank, so it cannot overwrite another task's window.
* **Scanout:** During HBlank, the video engine fetches each active window's line from that task's bank into a 2×~640-pixel BSRAM line buffer (ping-pong), painting windows back to front by `z`. Palette lookup then feeds the TMDS encoder.
* **Zero-copy window management:** Moving, resizing, raising, or switching windows is a register/table write—no pixel copies. Switching the foreground task is a single `VIDEO_BANK` write (like Linux virtual consoles).
* **Incremental path:** Phase 1 can be a *single* window with three registers (`VIDEO_BANK`, `VIDEO_BASE`, `MODE`). The multi-window table can come later.

### Modes That Fit Inside One ~56 KB Bank

| Mode | Layout | Size | Notes |
| :--- | :--- | :--- | :--- |
| **640×480, 1 bpp + cell attributes** (ZX Spectrum style) | 38.4 KB bitmap + 80×60 attributes (8×8 cells; 4-bit fg + 4-bit bg from a 16-color palette) | 43.2 KB | One `STA` updates 8 pixels; color at 1 bpp bandwidth. 8×16 cells need only 2.4 KB of attributes (40.8 KB total). |
| **320×240, 4 bpp, pixel-doubled to 640×480** | 2 pixels per byte | 38.4 KB | 16 colors; each line fetched once per two scanlines. |
| **Text, 80×30 or 80×60** | Character + attribute bytes, font ROM in BSRAM | 2.4–4.8 KB | The existing `SYS_PUTC` could target a per-task console window with no change to task code. |

Full 640×480 at 4 or 8 bpp (150–300 KB) does **not** fit in a bank; Option C (SDRAM framebuffer + blitter) remains the path for full-screen apps.

### Bandwidth Check
* 640×480 1 bpp + attributes: ~160 B/line × 480 × 60 ≈ **4.6 MB/s**
* 320×240 4 bpp: ~160 B per 2 lines × 240 × 60 ≈ **2.3 MB/s**
* 640×480 8 bpp (for comparison): **~25 MB/s**

All are small relative to embedded SDRAM bandwidth, so video DMA should be a low-priority-impact master in the arbiter.

### Supporting Ideas
* **VBLANK as a trap cause (`TRAP_CAUSE = 3`):** With 1-cycle context switches, vsync is a nearly free kernel event. It enables `SYS_WAIT_VSYNC`, a base-pointer `SYS_FLIP` latched at vblank, and per-frame palette or window updates.
* **Single PLL clock tree:** Derive the 6502 (25.2 MHz or 12.6 MHz) and the SDRAM controller (e.g. 63 MHz) from the same 126 MHz TMDS serial clock to avoid clock-domain crossings on the line buffer and window registers.
* **Bank stride:** The simulator uses a `0xDE00` bank stride, while the plan's Phase 5 uses `{user_bank, addr[15:0]}` (64 KB stride). A 64 KB stride simplifies scanout address generation and should be settled before RTL work.

### Caveats
* A 640×480 1 bpp surface (38.4 KB) cannot be double-buffered inside one 56 KB bank. Use vsync-synchronized drawing (`SYS_WAIT_VSYNC`) or a lower-resolution mode (e.g. 320×240 1 bpp) where two buffers fit.
* Scanout reads and CPU accesses compete for SDRAM; the arbiter must give video a bounded latency guarantee so the line buffer never underruns.

---

## 6. "Cooperative Mode": A Single Shared Screen Buffer

In cooperative mode, **all tasks read and write one global screen buffer** and may overwrite each other. This trades hardware isolation of *pixels* for flexibility (overlays, shared HUD/cursor, one console many tasks write to, no per-task buffers). Tasks are assumed to be careful and to coordinate through `SYS_` calls.

The key property: **only the screen is shared.** Code, Zero Page, stack, and data remain in each task's private bank, so a misbehaving task can scribble on the screen but cannot corrupt another task's state. The failure domain is limited to pixels.

### Storage
* Place the shared buffer in **dual-port BSRAM** (CPU on port A, video scanout on port B). This is the one case where BSRAM clearly beats SDRAM: single-cycle, deterministic CPU access with no `RDY` stalls, which matters when every task hits the same buffer.
* Rough BSRAM budget for 640×480 1 bpp + 8×8 attributes (43.2 KB): Kernel ROM 4 blocks + ZP/Stack 4 + framebuffer 22 + font 1 ≈ **31 of 46 blocks**.

### How Tasks Reach the Shared Buffer

| Method | How it works | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **A. Linear aperture** | A fixed range inside `$0200–$DFFF` maps to the global buffer instead of the task's bank. | Fastest; plain `STA abs,X`. | 43.2 KB aperture leaves only ~13 KB per task for code/data at full resolution. Fine for text and 320×240 modes (5–10 KB). |
| **B. Banked aperture** | Small window (8–16 KB) plus a task-writable page-select register. | Small address-space footprint. | Page switching costs cycles. |
| **C. Auto-increment port** (VERA/VDP style) | `ADDR`, `STEP`, `DATA` registers; `STA DATA` writes and advances the pointer. | No address-space cost; ~4 cycles per byte with no index management. | Setting up reads/addresses costs extra instructions. |

The 16 hardware register windows make **method C** a natural fit: the port pointer, step, mode, and mask can be **banked per TID** just like `A`/`X`/`Y`. A preemption between "set address" and "stream data" is then harmless, and nothing must be saved or restored.

### The Main Hazard: Read-Modify-Write Races
Plotting one pixel at 1 bpp is `LDA` / `ORA` / `STA`. If the task is preempted between `LDA` and `STA` and another task changes the same byte, the first task's `STA` overwrites up to 8 neighboring pixels. Mitigations, in increasing effort:

1. **Atomic write modes in hardware (recommended).** A per-TID `MODE` register selects replace, OR, AND, XOR, or masked write `(old & ~mask) | (val & mask)`. A single `STA` becomes an atomic read-modify-write (preemption occurs only at instruction boundaries), so no lock is needed for pixel plotting. A per-TID `MASK` also handles 4 bpp nibbles.
2. **Test-and-set lock register.** A read returns `0` and atomically sets the flag to `1`. Tasks can build a userspace spinlock with `SYS_YIELD` in the loop, with no trap in the uncontended case.
3. **Kernel lock via `SYS_GFX_LOCK` / `SYS_GFX_UNLOCK`.** Simplest, but each call costs a trap (~20–40+ cycles in the kernel handler).

### `SYS_` Calls for Coordination (Advisory, Not Enforced)
* `SYS_GFX_CLAIM(x, y, w, h)`: the kernel checks a claim table for overlap. If a task exits or faults, the kernel can clear its claimed rectangle.
* `SYS_WAIT_VSYNC`: avoids tearing. Full-resolution 1 bpp cannot be double-buffered inside one 56 KB bank (see Caveats above).
* **Read-only shared state page:** an optional page written only by the kernel and readable by all tasks (user writes fault via the existing MMU protection) that publishes claims, focus, and mode so tasks can read coordination state without a syscall.
* Because claims are advisory, they can later be **promoted to hardware clip rectangles**, turning cooperative mode into enforced mode with the same API.

### Integration with the Existing Design
* **Privilege gating:** `$DF00–$DF1F` is PRIV-gated (`initial_plan.md`). Shared-buffer registers must be user-accessible, so place them at **`$DF20+`** and update the fault decoder accordingly.
* **Simulator:** `$DF18–$DFFF` currently falls through to SDRAM bank memory in `sim-wasm/index.html`, so the bus decode needs updating to model user-accessible video registers.
* **Relation to Section 5:** cooperative mode is the degenerate case of the window table: every slot has a `SHARED` source flag (instead of `PRIVATE(bank)`) pointing at the same buffer with a full-screen rectangle. Enforced windows are the same table with distinct clip rectangles.

### Recommendation for Cooperative Mode
Use **method C** (per-TID auto-increment port) with per-TID write modes/masks, add the **test-and-set lock register**, and keep a small **kernel claim table** for advisory coordination. Use **method A** for text and 320×240 modes where a 5–10 KB aperture is acceptable.

---

## 7. Giving Up Pixels: A Kernel-Hosted VT100 Terminal with a Writable Font

Instead of exposing pixels, user tasks emit characters and escape sequences through `SYS_PUTC` (and a batched `SYS_PUTS`); the kernel (`TID 0`) runs a VT100-style parser and updates a hardware **character-cell engine**. A writable font table lets tasks approximate graphics.

This is the tile-engine idea from Option B with a VT100 front end. The hardware (text engine) and the API (VT100 stream) are orthogonal.

### Hardware: Character-Cell Engine (BSRAM Only)
* **Layout:** 80×30 cells of 8×16 pixels at 640×480 (standard VGA-style). Cell RAM holds a glyph index plus an attribute byte (fg/bg from a 16-color palette, blink/reverse).
* **Memory:** ~2.4 KB glyphs + 2.4 KB attributes + ~4 KB font RAM (256 × 16 B) ≈ **9 KB, about 5 BSRAM blocks**, versus ~22 blocks for a 1 bpp bitmap.
* **No SDRAM involvement:** Video can be brought up in Phases 3–4, before the SDRAM arbiter (Phase 5) exists, and never contends with the CPU for SDRAM.
* **Scrolling:** A start-line register makes scrolling zero-copy.
* **Writable font:** Font RAM is dual-port BSRAM (kernel writes, scanout reads). Cell and font RAM are kernel-only (PRIV-gated), reached through a kernel-only auto-increment port or a window in the kernel's address space.

### Advantages
* **Isolation by construction:** Tasks never touch screen memory. The kernel owns cursor, attributes, and clipping, so tasks can be confined to panes. No user-accessible video registers, no read-modify-write races, and no cooperative-mode hazards.
* **Reuses what exists:** `SYS_PUTC` is already implemented. The same stream can be mirrored to the UART, so task output can be debugged in a host terminal (xterm) before HDMI works, and the simulator can model it in JS immediately.
* **Small kernel footprint:** A useful VT100 subset (cursor movement, erase, SGR color, wrap, tabs) is roughly 1–2 KB of 6502 code.

### Performance: The Per-Character Syscall Is the Bottleneck
Estimated from `KERNEL_ASM` in `sim-wasm/index.html`: `SYS_PUTC` dispatch is about **75 cycles** before any terminal work, and **~120–175 cycles per character** with a parser.

| CPU clock | Throughput | Time to emit one 2,400-char screen |
| :--- | :--- | :--- |
| 25 MHz | ~150–200K chars/s | ~12–16 ms |
| 12.6 MHz | ~75–100K chars/s | ~24–32 ms |

This is fine for a console or TUI, but roughly 30–50× slower than a direct `STA` into cell RAM, so it is a poor fit for animation. Mitigations, in order of value:

1. **Batched `SYS_PUTS`:** pointer in `X`/`Y`, length in `A`, using a free opcode such as `$32`. The kernel sets `USER_BANK` to the caller's bank to read the string. This amortizes the trap and dispatch.
2. **Fast-path dispatch:** check `SYS_PUTC`/`SYS_PUTS` before reading `TRAP_CAUSE` and other opcodes.
3. **Hardware terminal FSM (optional):** cursor, wrap, scroll, and CSI decode in Verilog (a few hundred LUTs) so the kernel only does `STA $TERM_DATA` per character.
4. **Direct-cell escape hatch** for speed-critical tasks (see the ladder below).

### How Much Graphics a Writable Font Provides
* **Fixed glyph sets (no writable font needed):**
  * Braille patterns give 2×4 dots per cell → **160×120 monochrome "pixels"** on 80×30.
  * Quadrant/sextant glyphs and 1/8-height block glyphs cover bars, gauges, and coarse plots.
* **Soft (redefinable) glyphs:** icons, sprites, custom borders, sparklines, gauges. Standard VT100 has no soft fonts (DECDLD arrived with the VT220), so define a private DCS sequence; batched `SYS_PUTS` keeps the cost manageable.
* **Limit:** With an 8-bit glyph index, only **256 distinct cells** can exist on screen at once, so arbitrary bitmaps are not possible. Widening the glyph index to ~9–12 bits (512–4096 glyphs, 8–64 KB font RAM) helps, but with every cell unique it degenerates into a bitmap with extra indirection.
* **Glyph slots are a shared resource:** The kernel must allocate them across tasks (for example `SYS_FONT_ALLOC`) or swap fonts per pane/foreground task.

### Ladder: Layering Capability Without Throwing Anything Away
1. **L0 – Kernel VT100 via `SYS_PUTS`:** per-task panes and per-task cursor/attribute state in the kernel.
2. **L1 – Writable font + preloaded braille/block glyphs:** 9–12-bit glyph index.
3. **L2 – Direct cell-RAM access** for performance tasks, via a task-bank text window (Section 5) or the shared per-TID port (Section 6).
4. **L3 – Bitmap modes** (Sections 4–6) only if a real need emerges.

All four levels share the same text-engine hardware, so nothing built early is discarded.

---

## Summary Recommendation
* **Suggested starting point:** Build the **BSRAM character-cell engine (Section 7) first**: HDMI TMDS backend + 80×30 text + writable font, driven by kernel-hosted VT100 via `SYS_PUTS`. It needs no SDRAM, is fully isolated, and its hardware is reused by every higher level of the ladder.
* **Cooperative alternative:** for shared-screen use cases, a single BSRAM framebuffer reached through a per-TID auto-increment port with atomic write modes (Section 6) gives full-speed direct writes while keeping code and data private.
* **Primary approach:** "A window is a view of a task's bank." Implement 1 bpp+attribute, 320×240×4 bpp, and text modes, starting with a single foreground window and adding the VBLANK trap and multi-window table later. This keeps classic 6502 direct-write speed, needs no pixel syscalls, and leverages the existing per-TID bank isolation.
* For **true 640×480 @ 256 colors with maximum throughput** (full-screen apps), use an **SDRAM-backed framebuffer + BSRAM scanline buffer + FPGA 2D blitter**, fed by **per-task command lists submitted via a coarse `SYS_GFX_SUBMIT` syscall**.
* For **fastest isolated Verilog bring-up**, a **1-bit 640×480 framebuffer in dual-port BSRAM** keeps the same HDMI TMDS backend, but note that it does not remove the need for an SDRAM arbiter in this project.
* A **BSRAM tile/sprite engine (or per-TID offscreen surface)** with an **MMU-isolated per-task aperture + `SYS_FLIP`** remains an alternative for tile-heavy workloads.
