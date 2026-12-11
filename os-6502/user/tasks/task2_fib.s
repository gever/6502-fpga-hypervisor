; Task 2: Fibonacci Task (Assembly)
; Computes Fibonacci numbers mod 8 in private Zero Page $00..$02 without
; yielding—relies purely on hardware timer preemption.

        .setcpu "65C02"
        .include "hypervisor.inc"

FIB_A   = $00
FIB_B   = $01
FIB_C   = $02

        .segment "CODE"

start:
        lda     #$01
        sta     FIB_A
        sta     FIB_B
@loop:
        lda     FIB_A
        clc
        adc     FIB_B
        and     #$07
        sta     FIB_C
        lda     FIB_B
        sta     FIB_A
        lda     FIB_C
        sta     FIB_B

        lda     #'T'
        SYS_PUTC
        lda     #'2'
        SYS_PUTC
        lda     #'='
        SYS_PUTC
        lda     FIB_C
        clc
        adc     #'0'
        SYS_PUTC
        lda     #' '
        SYS_PUTC
        bra     @loop
