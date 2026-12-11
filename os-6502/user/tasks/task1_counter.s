; Task 1: Counter Task (Assembly)
; Increments private Zero Page $00 and prints "T1:<digit> " via SYS_PUTC,
; then yields voluntarily with SYS_YIELD.

        .setcpu "65C02"
        .include "hypervisor.inc"

COUNT   = $00

        .segment "CODE"

start:
        stz     COUNT
@loop:
        inc     COUNT
        lda     COUNT
        cmp     #10
        bcc     @digit_ok
        lda     #$01
        sta     COUNT
@digit_ok:
        lda     #'T'
        SYS_PUTC
        lda     #'1'
        SYS_PUTC
        lda     #':'
        SYS_PUTC
        lda     COUNT
        clc
        adc     #'0'
        SYS_PUTC
        lda     #' '
        SYS_PUTC
        SYS_YIELD
        bra     @loop
