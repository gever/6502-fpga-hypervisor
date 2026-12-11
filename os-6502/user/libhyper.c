/*
 * Minimal user-space runtime helpers built on the hypervisor syscalls.
 */
#include "hypervisor.h"

void __fastcall__ sys_puts(const char *s)
{
    while (*s) {
        sys_putc(*s++);
    }
}

void __fastcall__ sys_put_hex8(uint8_t v)
{
    static const char hex[] = "0123456789ABCDEF";
    sys_putc(hex[v >> 4]);
    sys_putc(hex[v & 0x0F]);
}

void __fastcall__ sys_put_u16(uint16_t v)
{
    char buf[6];
    uint8_t i = 0;

    if (v == 0) {
        sys_putc('0');
        return;
    }
    while (v > 0) {
        buf[i++] = (char)('0' + (v % 10));
        v /= 10;
    }
    while (i > 0) {
        sys_putc(buf[--i]);
    }
}
