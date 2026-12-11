; Startup code (crt0) for C user tasks running under the 6502 Hypervisor.

        .setcpu "65C02"
        .include "hypervisor.inc"

        .export         _exit
        .export         startup
        .export         __STARTUP__ : absolute = 1

        .import         zerobss, callmain
        .import         initlib, donelib
        .import         __RAM_START__, __RAM_SIZE__, __STACKSIZE__

        .include        "zeropage.inc"

        .segment        "STARTUP"

startup:
        cld
        ldx     #$FF
        txs

        ; Set cc65 software parameter stack pointer to top of user bank ($E000)
        lda     #<(__RAM_START__ + __RAM_SIZE__ + __STACKSIZE__)
        ldx     #>(__RAM_START__ + __RAM_SIZE__ + __STACKSIZE__)
        sta     sp
        stx     sp+1

        jsr     zerobss
        jsr     initlib
        jsr     callmain

_exit:
        pha
        jsr     donelib
        pla
        SYS_EXIT                        ; Trap to hypervisor ($23)
@hang:
        bra     @hang
