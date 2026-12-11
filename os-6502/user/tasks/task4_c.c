/*
 * Task 4: C Prime-Finder User Task (compiled with cc65 for W65C02S).
 * Exercises C stack, BSS/DATA/RODATA, arrays, division/modulo, and hypervisor
 * syscalls (sys_puts, sys_putc, sys_yield).
 */
#include "hypervisor.h"

static uint16_t round_count;            /* BSS (zeroed by crt0) */
static uint8_t  banner_done = 0;        /* DATA */

static uint8_t is_prime(uint16_t n)
{
    uint16_t d;
    if (n < 2) return 0;
    for (d = 2; d * d <= n; ++d) {
        if ((n % d) == 0) return 0;
    }
    return 1;
}

int main(void)
{
    uint16_t n;

    if (!banner_done) {
        banner_done = 1;
        sys_puts("[C:OK] ");
    }

    for (;;) {
        ++round_count;
        for (n = 2; n <= 29; ++n) {
            if (is_prime(n)) {
                sys_puts("C=");
                sys_put_u16(n);
                sys_putc(' ');
                sys_yield();
            }
        }
    }
    return 0;
}
