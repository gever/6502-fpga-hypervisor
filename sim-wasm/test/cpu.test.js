#!/usr/bin/env node
'use strict';
/*
 * Tests for the W65C02S core (../w65c02.js).
 *
 *   sh test/fetch_dormann.sh   # once: downloads Klaus Dormann's test binaries
 *   node test/cpu.test.js
 *
 * Runs:
 *   1. Klaus Dormann 6502 functional test (documented NMOS opcodes)
 *   2. Klaus Dormann 65C02 extended opcodes test (built with Rockwell/WDC opcodes
 *      and WAI/STP enabled; includes the undefined-opcode NOPs and 65C02 decimal flags)
 *   3. Small directed tests (BRK/RTI, interrupts, WAI/STP, trap hook, JMP indirect)
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const CPU = require('../w65c02.js');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('ok   - ' + name); }
  catch (e) { failures++; console.log('FAIL - ' + name + '\n       ' + e.message); }
}

function makeBus(mem) {
  return { read: (a) => mem[a & 0xFFFF], write: (a, v) => { mem[a & 0xFFFF] = v & 0xFF; } };
}

function runDormann(file, start, successPc, maxInstr) {
  const mem = new Uint8Array(fs.readFileSync(path.join(__dirname, 'bin', file)));
  assert.strictEqual(mem.length, 65536);
  const r = { A: 0, X: 0, Y: 0, S: 0xFF, P: 0x24, PC: start };
  const bus = makeBus(mem);
  let cycles = 0, last = -1;
  for (let i = 0; i < maxInstr; i++) {
    last = r.PC;
    cycles += CPU.step(r, bus);
    if (r.PC === last) { // trap loop (jmp * / bxx *)
      assert.strictEqual(r.PC, successPc,
        `trapped at $${r.PC.toString(16)} (expected success at $${successPc.toString(16)}) ` +
        `A=${r.A.toString(16)} X=${r.X.toString(16)} Y=${r.Y.toString(16)} P=${r.P.toString(16)} S=${r.S.toString(16)}`);
      return { instructions: i, cycles };
    }
  }
  throw new Error('test did not finish');
}

const haveDormann = fs.existsSync(path.join(__dirname, 'bin', '6502_functional_test.bin'));
if (haveDormann) {
  check('Dormann 6502 functional test', () => {
    const t = runDormann('6502_functional_test.bin', 0x0400, 0x3469, 200e6);
    console.log(`       ${t.instructions} instructions, ${t.cycles} cycles`);
  });
  check('Dormann 65C02 extended opcodes test (Rockwell/WDC)', () => {
    const t = runDormann('65C02_extended_opcodes_test.bin', 0x0400, 0x24F1, 200e6);
    console.log(`       ${t.instructions} instructions, ${t.cycles} cycles`);
  });
} else {
  console.log('SKIP - Dormann tests (run: sh test/fetch_dormann.sh)');
}

function load(bytes, at = 0x0200) {
  const mem = new Uint8Array(65536);
  mem.set(bytes, at);
  mem[0xFFFC] = at & 0xFF; mem[0xFFFD] = at >> 8;
  mem[0xFFFE] = 0x00; mem[0xFFFF] = 0x30; // IRQ/BRK -> $3000
  mem[0xFFFA] = 0x00; mem[0xFFFB] = 0x31; // NMI -> $3100
  const r = { A: 0, X: 0, Y: 0, S: 0xFF, P: 0x24, PC: at };
  return { mem, r, bus: makeBus(mem) };
}

check('opcode table: every opcode defined, sizes sane', () => {
  assert.strictEqual(CPU.OPS.length, 256);
  for (const op of CPU.OPS) assert.ok(op.name && op.cycles >= 1);
  assert.strictEqual(CPU.OPS[0xCB].name, 'WAI');
  assert.strictEqual(CPU.OPS[0xDB].name, 'STP');
  for (const hi of [0x0, 0x1, 0x2, 0x3, 0x4, 0x5, 0x6, 0x7, 0x8, 0x9, 0xA, 0xB, 0xC, 0xD, 0xE, 0xF]) {
    assert.strictEqual(CPU.OPS[(hi << 4) | 3].name, 'NOP'); // $x3 column = NOP (our syscall traps)
  }
});

check('$x3 opcodes are 1-byte, 1-cycle NOPs without the trap hook', () => {
  const { r, bus } = load([0x03, 0x13, 0x23, 0xEA]);
  assert.strictEqual(CPU.step(r, bus), 1);
  assert.strictEqual(CPU.step(r, bus), 1);
  assert.strictEqual(CPU.step(r, bus), 1);
  assert.strictEqual(r.PC, 0x0203);
});

check('trapOpcode hook consumes the opcode and reports it', () => {
  const { r, bus } = load([0xA9, 0x41, 0x13, 0xEA]);
  const seen = [];
  const hooks = { trapOpcode: (op, regs, addr) => { if ((op & 0x0F) === 3) { seen.push([op, addr]); return true; } return false; } };
  CPU.step(r, bus, hooks);
  CPU.step(r, bus, hooks);
  assert.deepStrictEqual(seen, [[0x13, 0x0202]]);
  assert.strictEqual(r.PC, 0x0203); // PC points after the trapped opcode
  assert.strictEqual(r.A, 0x41);
});

check('JMP ($xxFF) does not wrap the page (65C02 fix)', () => {
  const { mem, r, bus } = load([0x6C, 0xFF, 0x10]);
  mem[0x10FF] = 0x34; mem[0x1100] = 0x12; mem[0x1000] = 0xEE;
  CPU.step(r, bus);
  assert.strictEqual(r.PC, 0x1234);
});

check('BRK pushes PC+2 with B set, sets I, clears D; RTI returns', () => {
  const { mem, r, bus } = load([0xF8, 0x00, 0xFF, 0xEA]); // SED; BRK; <signature>; NOP
  mem[0x3000] = 0x40; // RTI at IRQ vector
  CPU.step(r, bus); CPU.step(r, bus);
  assert.strictEqual(r.PC, 0x3000);
  assert.ok(r.P & CPU.FLAGS.I);
  assert.ok(!(r.P & CPU.FLAGS.D));
  assert.strictEqual(mem[0x01FF], 0x02); assert.strictEqual(mem[0x01FE], 0x03); // return $0203
  assert.ok(mem[0x01FD] & CPU.FLAGS.B);
  CPU.step(r, bus);
  assert.strictEqual(r.PC, 0x0203);
  assert.ok(r.P & CPU.FLAGS.D); // D restored by RTI
});

check('IRQ/NMI, WAI and STP', () => {
  const { mem, r, bus } = load([0x58, 0xCB, 0xEA, 0xDB]); // CLI; WAI; NOP; STP
  CPU.step(r, bus); CPU.step(r, bus);
  assert.ok(r.waiting);
  assert.strictEqual(CPU.step(r, bus), 1); assert.strictEqual(r.PC, 0x0202); // still waiting
  assert.strictEqual(CPU.irq(r, bus), 7);
  assert.ok(!r.waiting); assert.strictEqual(r.PC, 0x3000);
  assert.strictEqual(mem[0x01FF], 0x02); assert.strictEqual(mem[0x01FE], 0x02);
  assert.ok(!(mem[0x01FD] & CPU.FLAGS.B));
  assert.strictEqual(CPU.nmi(r, bus), 7); assert.strictEqual(r.PC, 0x3100);
  r.PC = 0x0203; CPU.step(r, bus);
  assert.ok(r.stopped);
  assert.strictEqual(CPU.irq(r, bus), 0);
  CPU.reset(r, bus);
  assert.ok(!r.stopped); assert.strictEqual(r.PC, 0x0200);
});

check('decimal mode ADC/SBC (65C02 N/Z flags, extra cycle)', () => {
  // SED; SEC? use: SED; CLC; LDA #$58; ADC #$46 -> $04 carry set
  let { r, bus } = load([0xF8, 0x18, 0xA9, 0x58, 0x69, 0x46]);
  for (let i = 0; i < 3; i++) CPU.step(r, bus);
  assert.strictEqual(CPU.step(r, bus), 3);
  assert.strictEqual(r.A, 0x04); assert.ok(r.P & CPU.FLAGS.C);
  // SED; SEC; LDA #$46; SBC #$12 -> $34, carry set
  ({ r, bus } = load([0xF8, 0x38, 0xA9, 0x46, 0xE9, 0x12]));
  for (let i = 0; i < 4; i++) CPU.step(r, bus);
  assert.strictEqual(r.A, 0x34); assert.ok(r.P & CPU.FLAGS.C);
  // 99 + 01 = 00 with Z set (65C02 sets Z from the BCD result)
  ({ r, bus } = load([0xF8, 0x18, 0xA9, 0x99, 0x69, 0x01]));
  for (let i = 0; i < 4; i++) CPU.step(r, bus);
  assert.strictEqual(r.A, 0x00); assert.ok(r.P & CPU.FLAGS.Z); assert.ok(r.P & CPU.FLAGS.C);
});

check('Rockwell bit instructions and BBR/BBS', () => {
  // LDA #0; STA $10; SMB3 $10; BBS3 $10,+2; LDA #1 (skipped); LDA #2
  const { mem, r, bus } = load([0xA9, 0x00, 0x85, 0x10, 0xB7, 0x10, 0xBF, 0x10, 0x02, 0xA9, 0x01, 0xA9, 0x02]);
  // $B7 = SMB3, $BF = BBS3; offset 2 skips the 2-byte LDA #1
  for (let i = 0; i < 5; i++) CPU.step(r, bus);
  assert.strictEqual(mem[0x10], 0x08);
  assert.strictEqual(r.A, 0x02);
});

check('CMOS addressing and instructions (STZ, BRA, (zp), PHX/PLY, TSB)', () => {
  const { mem, r, bus } = load([
    0xA2, 0x7F, 0xDA, 0x7A,             // LDX #$7F; PHX; PLY
    0x64, 0x20,                         // STZ $20
    0xA9, 0x0F, 0x04, 0x30,             // LDA #$0F; TSB $30
    0x80, 0x01, 0xEA,                   // BRA +1 (skip NOP)
    0xB2, 0x40                          // LDA ($40)
  ]);
  mem[0x20] = 0xFF; mem[0x40] = 0x00; mem[0x41] = 0x05; mem[0x0500] = 0x99;
  for (let i = 0; i < 8; i++) CPU.step(r, bus);
  assert.strictEqual(r.Y, 0x7F); assert.strictEqual(mem[0x20], 0); assert.strictEqual(mem[0x30], 0x0F);
  assert.strictEqual(r.A, 0x99);
});

console.log(failures ? `\n${failures} test(s) failed` : '\nall tests passed');
process.exit(failures ? 1 : 0);
