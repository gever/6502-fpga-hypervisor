; User-space syscall wrappers for C tasks (cc65 __fastcall__ ABI).
; Only this module (plus crt0's _exit) may emit the $x3 trap opcodes.

        .setcpu "65C02"
        .include "hypervisor.inc"

        .export _sys_yield
        .export _sys_putc
        .export _sys_exit

        .segment "CODE"

_sys_yield:
        SYS_YIELD
        rts

; A = character to output
_sys_putc:
        SYS_PUTC
        rts

; A = exit code (preserved in SHADOW_A on trap)
_sys_exit:
        SYS_EXIT
@hang:
        bra     @hang
