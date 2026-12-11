; Hypervisor Kernel (TID 0) for the W65C02S Register-Windowed MMU.
; Loaded at $E000-$FFFF (8 KB).

        .setcpu "65C02"
        .include "hypervisor.inc"

        .export COLD_BOOT, TRAP_ENTRY

; Kernel Zero Page ($0000-$00FF in TID 0):
;   $00       = CUR_TASK (1..15)
;   $01..$0F  = TASK_ALIVE[1..15] (1 = runnable, 0 = empty/dead)
CUR_TASK        = $00
TASK_ALIVE      = $00
MAX_TASKS       = 15
QUANTUM         = $22           ; 34 user instructions per time slice

        .segment "CODE"

COLD_BOOT:
        cld
        ldx     #$FF
        txs
        lda     #QUANTUM
        sta     TIMER_LOAD

        ; Enable MMU isolation (PRIV=1, MMU_EN=1) so $0200 probes SDRAM banks
        ; while ZP/Stack remain isolated in TID 0.
        lda     #(CTRL_PRIV | CTRL_MMU_EN)
        sta     SYS_CTRL

        ; Probe SDRAM banks 1..MAX_TASKS: any bank with a non-zero opcode at
        ; $0200 is marked alive and gets its hardware register bank initialized.
        ldx     #$01
@probe_loop:
        stx     USER_BANK
        lda     USER_ORG
        beq     @empty_bank

        lda     #$01
        sta     TASK_ALIVE,x
        stx     SHADOW_TID
        lda     #$FF
        sta     SHADOW_S
        lda     #$20
        sta     SHADOW_P
        stz     SHADOW_PCL
        lda     #>USER_ORG
        sta     SHADOW_PCH
        bra     @next_bank

@empty_bank:
        stz     TASK_ALIVE,x

@next_bank:
        inx
        cpx     #(MAX_TASKS + 1)
        bne     @probe_loop

        stz     CUR_TASK
        bra     SCHED_NEXT

; --- Trap / Syscall / Preemption Entry Point ---
; Hardware freezes TID 0's PC right here when switching to a user task.
TRAP_ENTRY:
        lda     TRAP_CAUSE
        beq     SCHED_NEXT              ; TRAP_TIMER (0)
        cmp     #TRAP_SYSCALL           ; 1
        beq     HANDLE_SYSCALL

        ; TRAP_FAULT (2): kill offending task and clear FAULT_FLAG
        ldx     CALLER_TID
        stz     TASK_ALIVE,x
        lda     #(CTRL_FAULT_CLR | CTRL_IRQ_ACK | CTRL_MMU_EN | CTRL_PRIV)
        sta     SYS_CTRL
        bra     SCHED_NEXT

HANDLE_SYSCALL:
        lda     TRAP_DATA               ; Trapped $x3 opcode
        cmp     #OP_SYS_YIELD           ; $03
        beq     SCHED_NEXT
        cmp     #OP_SYS_EXIT            ; $23
        beq     KILL_CALLER
        cmp     #OP_SYS_PUTC            ; $13
        bne     RESUME_CALLER

        lda     CALLER_TID
        sta     SHADOW_TID
        lda     SHADOW_A
        jsr     HOST_UART_OUT
        bra     RESUME_CALLER

KILL_CALLER:
        ldx     CALLER_TID
        stz     TASK_ALIVE,x

; --- Round-Robin Scheduler ---
SCHED_NEXT:
        ldy     #MAX_TASKS              ; Guard against all tasks being dead
        ldx     CUR_TASK
@scan:
        inx
        cpx     #(MAX_TASKS + 1)
        bne     @check_alive
        ldx     #$01
@check_alive:
        lda     TASK_ALIVE,x
        bne     FOUND_TASK
        dey
        bne     @scan
        stp                             ; No runnable tasks remain

FOUND_TASK:
        stx     CUR_TASK

DISPATCH_CUR:
        lda     #(CTRL_IRQ_ACK | CTRL_MMU_EN | CTRL_PRIV)
        sta     SYS_CTRL
        lda     #QUANTUM
        sta     TIMER_LOAD
        ldx     CUR_TASK
        stx     USER_BANK
        stx     NEXT_TID                ; Arms switch on SYNC (drops PRIV=0)
        jmp     TRAP_ENTRY              ; Executed on next trap into TID 0

RESUME_CALLER:
        lda     CALLER_TID
        sta     USER_BANK
        sta     NEXT_TID
        jmp     TRAP_ENTRY

HOST_UART_OUT:
        sta     HOST_UART
        rts

        .segment "VECTORS"
        .word   TRAP_ENTRY              ; $FFFA NMI
        .word   COLD_BOOT               ; $FFFC RESET
        .word   TRAP_ENTRY              ; $FFFE IRQ/BRK
