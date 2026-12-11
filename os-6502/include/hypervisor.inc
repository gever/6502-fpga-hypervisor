; Shared hardware and hypervisor ABI definitions for W65C02S assembly (ca65).
; Keep in sync with hypervisor.h and sim-wasm/index.html.

; --- Memory Map ---
ZP_BASE         = $0000
STACK_BASE      = $0100
USER_ORG        = $0200
USER_SIZE       = $DE00         ; $0200-$DFFF (56 KB per SDRAM bank)
KERNEL_ORG      = $E000
KERNEL_SIZE     = $2000         ; $E000-$FFFF (8 KB)
HOST_UART       = $EFFE         ; Virtual UART MMIO hook (PRIV=1 only)

; --- MMU & Shadow Registers ($DF00-$DF17, PRIV=1 only) ---
SYS_CTRL        = $DF00         ; [0]=PRIV, [1]=MMU_EN, [6]=FAULT_FLAG, [7]=IRQ_ACK
NEXT_TID        = $DF01         ; [3:0]=Next TID (commits on SYNC)
USER_BANK       = $DF02         ; [7:0]=SDRAM bank for $0200-$DFFF
TIMER_LOAD      = $DF03         ; Preemptive quantum reload
CALLER_TID      = $DF04         ; [3:0]=TID that trapped
TRAP_CAUSE      = $DF05         ; 0=Timer, 1=Syscall, 2=Mem Fault
TRAP_DATA       = $DF06         ; Syscall opcode or fault addr low
FAULT_ADDR_H    = $DF07         ; Fault addr high

SHADOW_TID      = $DF10         ; [3:0]=Selected register bank
SHADOW_A        = $DF11
SHADOW_X        = $DF12
SHADOW_Y        = $DF13
SHADOW_S        = $DF14
SHADOW_P        = $DF15
SHADOW_PCL      = $DF16
SHADOW_PCH      = $DF17

; --- SYS_CTRL bit masks ---
CTRL_PRIV       = $01
CTRL_MMU_EN     = $02
CTRL_FAULT_CLR  = $40
CTRL_IRQ_ACK    = $80

; --- TRAP_CAUSE values ---
TRAP_TIMER      = $00
TRAP_SYSCALL    = $01
TRAP_FAULT      = $02

; --- Syscall Trap Opcodes (W65C02S $x3 1-byte NOP column, trapped when PRIV=0) ---
OP_SYS_YIELD    = $03
OP_SYS_PUTC     = $13
OP_SYS_EXIT     = $23

.macro SYS_YIELD
        .byte OP_SYS_YIELD
.endmacro

.macro SYS_PUTC
        .byte OP_SYS_PUTC
.endmacro

.macro SYS_EXIT
        .byte OP_SYS_EXIT
.endmacro
