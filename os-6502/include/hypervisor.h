/*
 * User-space Hypervisor ABI for C tasks (cc65 / W65C02S).
 * Keep in sync with hypervisor.inc.
 */
#ifndef HYPERVISOR_H
#define HYPERVISOR_H

#include <stdint.h>

/* Yield the remainder of the current time slice to the scheduler. */
void __fastcall__ sys_yield(void);

/* Write one character via kernel arbitrated console (SYS_PUTC / $13). */
void __fastcall__ sys_putc(char c);

/* Terminate the current task (SYS_EXIT / $23). Does not return. */
void __fastcall__ sys_exit(uint8_t code);

/* Convenience output helpers (built on sys_putc). */
void __fastcall__ sys_puts(const char *s);
void __fastcall__ sys_put_hex8(uint8_t v);
void __fastcall__ sys_put_u16(uint16_t v);

#endif /* HYPERVISOR_H */
