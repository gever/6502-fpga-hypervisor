# HDMI Screen Output Design Analysis (Tang Nano 20K)

This document analyzes architectural options for generating **640×480 (16- or 256-color)** video over the **Sipeed Tang Nano 20K** HDMI port, along with how user tasks in the 16-bank 6502 hypervisor should render graphics without sacrificing hardware isolation or performance.

---

## 1. Hardware Constraints on Tang Nano 20K (`GW2AR-LV18QN88C8/I7`)

### Framebuffer Memory Footprint vs. On-Chip BSRAM
* **640×480 total pixels:** `307,200` pixels
  * **16 colors (4 bpp):** `153,600 bytes` (~150 KB)
  * **256 colors (8 bpp):** `307,200 bytes` (~300 KB)
* **Internal BSRAM:** ~103.5 KB total (`46 × 18 Kbit` blocks), part of which is already needed for the hypervisor's Kernel ROM (`$E000–$FFFF`) and per-TID Zero Page/Stack RAM (`16 × 512 B = 8 KB`).
* **Implication:** A raw 640×480 bitmap **cannot fit in internal BSRAM**; it must either live in the **64 Mbit (8 MB) embedded SDRAM** or use a tile/pixel-doubled representation.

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

## Summary Recommendation
* For **true 640×480 @ 256 colors with maximum throughput**, use an **SDRAM-backed framebuffer + BSRAM scanline buffer + FPGA 2D blitter**, fed by **per-task command lists submitted via a coarse `SYS_GFX_SUBMIT` syscall**.
* For **classic direct-write 6502 ergonomics** (especially in tile/text modes or small per-task windows), pair a **BSRAM tile/sprite engine (or per-TID offscreen surface)** with an **MMU-isolated per-task aperture + `SYS_FLIP`**.
