; Task 3: Rogue Process (Assembly)
; Prints "!ROGUE ", then attempts an illegal write into Kernel ROM ($E000).
; Hardware MMU raises MEM_PROT_FAULT and the hypervisor terminates this task.

        .setcpu "65C02"
        .include "hypervisor.inc"

        .segment "CODE"

start:
        ldx     #$00
@print:
        lda     msg,x
        beq     @attack
        SYS_PUTC
        inx
        bra     @print
@attack:
        lda     #$66
        sta     KERNEL_ORG              ; Illegal write to $E000 -> MEM_PROT_FAULT
        jmp     USER_ORG

        .segment "RODATA"
msg:
        .byte   "!ROGUE ", 0
