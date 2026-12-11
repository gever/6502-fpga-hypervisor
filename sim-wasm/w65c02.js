/*
 * W65C02S instruction-set core (Rockwell/WDC 65C02 with WAI/STP).
 *
 * Emulation target for the 6502 FPGA Hypervisor simulator.
 *
 *   - All 256 opcodes are defined (no illegal opcodes / no JAM).
 *   - CMOS additions: BRA, PHX/PHY/PLX/PLY, STZ, TRB/TSB, INC A/DEC A, BIT #imm,
 *     BIT zp,X / abs,X, (zp) addressing, JMP (abs,X).
 *   - Rockwell/WDC bit ops: RMB0-7, SMB0-7, BBR0-7, BBS0-7.
 *   - WDC additions: WAI ($CB), STP ($DB).
 *   - Undefined opcodes execute as the documented W65C02S NOPs:
 *       1-byte/1-cycle: $x3, $xB (except $CB WAI / $DB STP)
 *       2-byte: $02 $22 $42 $62 $82 $C2 $E2 (2 cyc), $44 (3), $54 $D4 $F4 (4)
 *       3-byte: $5C (8 cyc), $DC $FC (4 cyc)
 *   - 65C02 fixes: JMP ($xxFF) does not wrap, BRK/IRQ/NMI clear D, ADC/SBC in
 *     decimal mode give valid N/Z flags and take one extra cycle.
 *
 * Simplifications: the model is instruction-accurate with W65C02S cycle counts
 * (page-cross and branch penalties included) but it does not emit the bus
 * "dummy" read/write cycles of each instruction. Memory-mapped I/O must not
 * rely on dummy accesses.
 *
 * Usage:
 *   const regs = { A: 0, X: 0, Y: 0, S: 0xFF, P: 0x24, PC: 0x0400 };
 *   const bus  = { read(addr) {...}, write(addr, val) {...} };
 *   const cycles = W65C02S.step(regs, bus, hooks?);
 *
 * hooks.trapOpcode(opcode, regs, opcodeAddr) -> true   (optional)
 *   Called right after the opcode fetch. If it returns true the instruction is
 *   consumed (not executed) and step() returns hooks.trapCycles || 1. The
 *   hypervisor uses this to implement the $x3 syscall trap opcodes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.W65C02S = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FC = 0x01, FZ = 0x02, FI = 0x04, FD = 0x08, FB = 0x10, FU = 0x20, FV = 0x40, FN = 0x80;

  // Opcode table: "MNEMONIC mode cycles[+]"; '+' = add 1 cycle on page crossing.
  const TABLE = [
    // $00
    'BRK imp 7', 'ORA izx 6', 'NOP imm 2', 'NOP imp 1', 'TSB zp 5', 'ORA zp 3', 'ASL zp 5', 'RMB0 zp 5',
    'PHP imp 3', 'ORA imm 2', 'ASL acc 2', 'NOP imp 1', 'TSB abs 6', 'ORA abs 4', 'ASL abs 6', 'BBR0 zpr 5',
    // $10
    'BPL rel 2', 'ORA izy 5+', 'ORA izp 5', 'NOP imp 1', 'TRB zp 5', 'ORA zpx 4', 'ASL zpx 6', 'RMB1 zp 5',
    'CLC imp 2', 'ORA aby 4+', 'INC acc 2', 'NOP imp 1', 'TRB abs 6', 'ORA abx 4+', 'ASL abx 6+', 'BBR1 zpr 5',
    // $20
    'JSR abs 6', 'AND izx 6', 'NOP imm 2', 'NOP imp 1', 'BIT zp 3', 'AND zp 3', 'ROL zp 5', 'RMB2 zp 5',
    'PLP imp 4', 'AND imm 2', 'ROL acc 2', 'NOP imp 1', 'BIT abs 4', 'AND abs 4', 'ROL abs 6', 'BBR2 zpr 5',
    // $30
    'BMI rel 2', 'AND izy 5+', 'AND izp 5', 'NOP imp 1', 'BIT zpx 4', 'AND zpx 4', 'ROL zpx 6', 'RMB3 zp 5',
    'SEC imp 2', 'AND aby 4+', 'DEC acc 2', 'NOP imp 1', 'BIT abx 4+', 'AND abx 4+', 'ROL abx 6+', 'BBR3 zpr 5',
    // $40
    'RTI imp 6', 'EOR izx 6', 'NOP imm 2', 'NOP imp 1', 'NOP zp 3', 'EOR zp 3', 'LSR zp 5', 'RMB4 zp 5',
    'PHA imp 3', 'EOR imm 2', 'LSR acc 2', 'NOP imp 1', 'JMP abs 3', 'EOR abs 4', 'LSR abs 6', 'BBR4 zpr 5',
    // $50
    'BVC rel 2', 'EOR izy 5+', 'EOR izp 5', 'NOP imp 1', 'NOP zpx 4', 'EOR zpx 4', 'LSR zpx 6', 'RMB5 zp 5',
    'CLI imp 2', 'EOR aby 4+', 'PHY imp 3', 'NOP imp 1', 'NOP abs 8', 'EOR abx 4+', 'LSR abx 6+', 'BBR5 zpr 5',
    // $60
    'RTS imp 6', 'ADC izx 6', 'NOP imm 2', 'NOP imp 1', 'STZ zp 3', 'ADC zp 3', 'ROR zp 5', 'RMB6 zp 5',
    'PLA imp 4', 'ADC imm 2', 'ROR acc 2', 'NOP imp 1', 'JMP ind 6', 'ADC abs 4', 'ROR abs 6', 'BBR6 zpr 5',
    // $70
    'BVS rel 2', 'ADC izy 5+', 'ADC izp 5', 'NOP imp 1', 'STZ zpx 4', 'ADC zpx 4', 'ROR zpx 6', 'RMB7 zp 5',
    'SEI imp 2', 'ADC aby 4+', 'PLY imp 4', 'NOP imp 1', 'JMP iax 6', 'ADC abx 4+', 'ROR abx 6+', 'BBR7 zpr 5',
    // $80
    'BRA rel 3', 'STA izx 6', 'NOP imm 2', 'NOP imp 1', 'STY zp 3', 'STA zp 3', 'STX zp 3', 'SMB0 zp 5',
    'DEY imp 2', 'BIT imm 2', 'TXA imp 2', 'NOP imp 1', 'STY abs 4', 'STA abs 4', 'STX abs 4', 'BBS0 zpr 5',
    // $90
    'BCC rel 2', 'STA izy 6', 'STA izp 5', 'NOP imp 1', 'STY zpx 4', 'STA zpx 4', 'STX zpy 4', 'SMB1 zp 5',
    'TYA imp 2', 'STA aby 5', 'TXS imp 2', 'NOP imp 1', 'STZ abs 4', 'STA abx 5', 'STZ abx 5', 'BBS1 zpr 5',
    // $A0
    'LDY imm 2', 'LDA izx 6', 'LDX imm 2', 'NOP imp 1', 'LDY zp 3', 'LDA zp 3', 'LDX zp 3', 'SMB2 zp 5',
    'TAY imp 2', 'LDA imm 2', 'TAX imp 2', 'NOP imp 1', 'LDY abs 4', 'LDA abs 4', 'LDX abs 4', 'BBS2 zpr 5',
    // $B0
    'BCS rel 2', 'LDA izy 5+', 'LDA izp 5', 'NOP imp 1', 'LDY zpx 4', 'LDA zpx 4', 'LDX zpy 4', 'SMB3 zp 5',
    'CLV imp 2', 'LDA aby 4+', 'TSX imp 2', 'NOP imp 1', 'LDY abx 4+', 'LDA abx 4+', 'LDX aby 4+', 'BBS3 zpr 5',
    // $C0
    'CPY imm 2', 'CMP izx 6', 'NOP imm 2', 'NOP imp 1', 'CPY zp 3', 'CMP zp 3', 'DEC zp 5', 'SMB4 zp 5',
    'INY imp 2', 'CMP imm 2', 'DEX imp 2', 'WAI imp 3', 'CPY abs 4', 'CMP abs 4', 'DEC abs 6', 'BBS4 zpr 5',
    // $D0
    'BNE rel 2', 'CMP izy 5+', 'CMP izp 5', 'NOP imp 1', 'NOP zpx 4', 'CMP zpx 4', 'DEC zpx 6', 'SMB5 zp 5',
    'CLD imp 2', 'CMP aby 4+', 'PHX imp 3', 'STP imp 3', 'NOP abs 4', 'CMP abx 4+', 'DEC abx 7', 'BBS5 zpr 5',
    // $E0
    'CPX imm 2', 'SBC izx 6', 'NOP imm 2', 'NOP imp 1', 'CPX zp 3', 'SBC zp 3', 'INC zp 5', 'SMB6 zp 5',
    'INX imp 2', 'SBC imm 2', 'NOP imp 2', 'NOP imp 1', 'CPX abs 4', 'SBC abs 4', 'INC abs 6', 'BBS6 zpr 5',
    // $F0
    'BEQ rel 2', 'SBC izy 5+', 'SBC izp 5', 'NOP imp 1', 'NOP zpx 4', 'SBC zpx 4', 'INC zpx 6', 'SMB7 zp 5',
    'SED imp 2', 'SBC aby 4+', 'PLX imp 4', 'NOP imp 1', 'NOP abs 4', 'SBC abx 4+', 'INC abx 7', 'BBS7 zpr 5'
  ];
  if (TABLE.length !== 256) throw new Error('W65C02S opcode table must have 256 entries');

  const OPS = TABLE.map((s) => {
    const [name, mode, cyc] = s.split(' ');
    return { name, mode, cycles: parseInt(cyc, 10), cross: cyc.endsWith('+') };
  });

  // Opcode metadata exposed for tools (disassemblers, opcode guards, tests).
  const OPCODE_SIZE = { imp: 1, acc: 1, imm: 2, zp: 2, zpx: 2, zpy: 2, izx: 2, izy: 2, izp: 2,
                        rel: 2, abs: 3, abx: 3, aby: 3, ind: 3, iax: 3, zpr: 3 };

  function setNZ(r, v) {
    r.P = (r.P & ~(FN | FZ)) | (v & 0x80) | ((v & 0xFF) === 0 ? FZ : 0);
  }

  function pushByte(r, bus, v) {
    bus.write(0x0100 + r.S, v & 0xFF);
    r.S = (r.S - 1) & 0xFF;
  }

  function pullByte(r, bus) {
    r.S = (r.S + 1) & 0xFF;
    return bus.read(0x0100 + r.S) & 0xFF;
  }

  function adc(r, m) {
    const a = r.A, c = r.P & FC;
    if (r.P & FD) {
      let al = (a & 0x0F) + (m & 0x0F) + c;
      if (al >= 0x0A) al = ((al + 0x06) & 0x0F) + 0x10;
      // Overflow is derived from the signed sum of the high nibbles.
      const sHi = (((a & 0xF0) ^ 0x80) - 0x80) + (((m & 0xF0) ^ 0x80) - 0x80) + al;
      let sum = (a & 0xF0) + (m & 0xF0) + al;
      let p = r.P & ~(FC | FV);
      if (sHi < -128 || sHi > 127) p |= FV;
      if (sum >= 0xA0) sum += 0x60;
      if (sum >= 0x100) p |= FC;
      r.P = p;
      r.A = sum & 0xFF;
      setNZ(r, r.A);
      return 1; // extra decimal-mode cycle
    }
    const sum = a + m + c;
    r.P = (r.P & ~(FC | FV)) | (sum > 0xFF ? FC : 0) | ((~(a ^ m) & (a ^ sum) & 0x80) ? FV : 0);
    r.A = sum & 0xFF;
    setNZ(r, r.A);
    return 0;
  }

  function sbc(r, m) {
    const a = r.A, c = r.P & FC;
    if (r.P & FD) {
      const bin = a - m - (1 - c);
      let al = (a & 0x0F) - (m & 0x0F) + c - 1;
      if (al < 0) al = ((al - 0x06) & 0x0F) - 0x10;
      let res = (a & 0xF0) - (m & 0xF0) + al;
      if (res < 0) res -= 0x60;
      r.P = (r.P & ~(FC | FV)) | (bin >= 0 ? FC : 0) | (((a ^ m) & (a ^ bin) & 0x80) ? FV : 0);
      r.A = res & 0xFF;
      setNZ(r, r.A);
      return 1;
    }
    return adc(r, m ^ 0xFF);
  }

  function compare(r, reg, m) {
    const d = reg - m;
    r.P = (r.P & ~FC) | (reg >= m ? FC : 0);
    setNZ(r, d);
  }

  // Shared by BRK / IRQ / NMI. `pushPC` is the return address pushed.
  function interrupt(r, bus, vector, pushPC, bFlag) {
    pushByte(r, bus, pushPC >> 8);
    pushByte(r, bus, pushPC & 0xFF);
    pushByte(r, bus, (r.P & ~FB) | FU | (bFlag ? FB : 0));
    r.P = (r.P | FI) & ~FD;
    r.PC = bus.read(vector) | (bus.read(vector + 1) << 8);
  }

  function step(r, bus, hooks) {
    if (r.stopped || r.waiting) return 1; // STP until reset; WAI until irq()/nmi()

    const rd = (a) => bus.read(a & 0xFFFF) & 0xFF;
    const wr = (a, v) => bus.write(a & 0xFFFF, v & 0xFF);
    const fetch = () => { const b = rd(r.PC); r.PC = (r.PC + 1) & 0xFFFF; return b; };
    const fetchWord = () => { const lo = fetch(); return lo | (fetch() << 8); };
    const word = (a, wrapZp) => {
      const hiAddr = wrapZp ? (a + 1) & 0xFF : (a + 1) & 0xFFFF;
      return rd(a) | (rd(hiAddr) << 8);
    };

    const opAddr = r.PC;
    const opcode = fetch();

    if (hooks && hooks.trapOpcode && hooks.trapOpcode(opcode, r, opAddr)) {
      return hooks.trapCycles || 1;
    }

    const op = OPS[opcode];
    let cycles = op.cycles;
    let ea = 0, crossed = false;

    switch (op.mode) {
      case 'imm': ea = r.PC; r.PC = (r.PC + 1) & 0xFFFF; break;
      case 'zp': ea = fetch(); break;
      case 'zpx': ea = (fetch() + r.X) & 0xFF; break;
      case 'zpy': ea = (fetch() + r.Y) & 0xFF; break;
      case 'abs': ea = fetchWord(); break;
      case 'abx': { const b = fetchWord(); ea = (b + r.X) & 0xFFFF; crossed = (b & 0xFF00) !== (ea & 0xFF00); break; }
      case 'aby': { const b = fetchWord(); ea = (b + r.Y) & 0xFFFF; crossed = (b & 0xFF00) !== (ea & 0xFF00); break; }
      case 'izx': ea = word((fetch() + r.X) & 0xFF, true); break;
      case 'izy': { const b = word(fetch(), true); ea = (b + r.Y) & 0xFFFF; crossed = (b & 0xFF00) !== (ea & 0xFF00); break; }
      case 'izp': ea = word(fetch(), true); break;
      case 'ind': ea = word(fetchWord(), false); break;          // 65C02: no page-wrap bug
      case 'iax': ea = word((fetchWord() + r.X) & 0xFFFF, false); break;
      default: break; // imp, acc, rel, zpr handled by the instruction
    }
    if (op.cross && crossed) cycles++;

    const name = op.name;
    const branch = (cond) => {
      const off = fetch();
      if (cond) {
        const target = (r.PC + (off < 128 ? off : off - 256)) & 0xFFFF;
        cycles += 1 + ((target & 0xFF00) !== (r.PC & 0xFF00) ? 1 : 0);
        r.PC = target;
      }
    };
    // Read-modify-write helper
    const rmw = (fn) => {
      if (op.mode === 'acc') { r.A = fn(r.A); }
      else { wr(ea, fn(rd(ea))); }
    };

    switch (name) {
      // --- Loads / stores ---
      case 'LDA': r.A = rd(ea); setNZ(r, r.A); break;
      case 'LDX': r.X = rd(ea); setNZ(r, r.X); break;
      case 'LDY': r.Y = rd(ea); setNZ(r, r.Y); break;
      case 'STA': wr(ea, r.A); break;
      case 'STX': wr(ea, r.X); break;
      case 'STY': wr(ea, r.Y); break;
      case 'STZ': wr(ea, 0); break;

      // --- Transfers / stack ---
      case 'TAX': r.X = r.A; setNZ(r, r.X); break;
      case 'TXA': r.A = r.X; setNZ(r, r.A); break;
      case 'TAY': r.Y = r.A; setNZ(r, r.Y); break;
      case 'TYA': r.A = r.Y; setNZ(r, r.A); break;
      case 'TSX': r.X = r.S; setNZ(r, r.X); break;
      case 'TXS': r.S = r.X; break;
      case 'PHA': pushByte(r, bus, r.A); break;
      case 'PHX': pushByte(r, bus, r.X); break;
      case 'PHY': pushByte(r, bus, r.Y); break;
      case 'PHP': pushByte(r, bus, r.P | FB | FU); break;
      case 'PLA': r.A = pullByte(r, bus); setNZ(r, r.A); break;
      case 'PLX': r.X = pullByte(r, bus); setNZ(r, r.X); break;
      case 'PLY': r.Y = pullByte(r, bus); setNZ(r, r.Y); break;
      case 'PLP': r.P = (pullByte(r, bus) | FU) & ~FB; break;

      // --- Logic / arithmetic ---
      case 'AND': r.A &= rd(ea); setNZ(r, r.A); break;
      case 'ORA': r.A |= rd(ea); setNZ(r, r.A); break;
      case 'EOR': r.A ^= rd(ea); setNZ(r, r.A); break;
      case 'ADC': cycles += adc(r, rd(ea)); break;
      case 'SBC': cycles += sbc(r, rd(ea)); break;
      case 'CMP': compare(r, r.A, rd(ea)); break;
      case 'CPX': compare(r, r.X, rd(ea)); break;
      case 'CPY': compare(r, r.Y, rd(ea)); break;
      case 'BIT': {
        const m = rd(ea);
        if (op.mode === 'imm') {
          r.P = (r.P & ~FZ) | ((r.A & m) === 0 ? FZ : 0);
        } else {
          r.P = (r.P & ~(FN | FV | FZ)) | (m & (FN | FV)) | ((r.A & m) === 0 ? FZ : 0);
        }
        break;
      }
      case 'TSB': { const m = rd(ea); r.P = (r.P & ~FZ) | ((r.A & m) === 0 ? FZ : 0); wr(ea, m | r.A); break; }
      case 'TRB': { const m = rd(ea); r.P = (r.P & ~FZ) | ((r.A & m) === 0 ? FZ : 0); wr(ea, m & ~r.A); break; }

      // --- Shifts / inc / dec ---
      case 'ASL': rmw((v) => { r.P = (r.P & ~FC) | (v >> 7); v = (v << 1) & 0xFF; setNZ(r, v); return v; }); break;
      case 'LSR': rmw((v) => { r.P = (r.P & ~FC) | (v & 1); v >>= 1; setNZ(r, v); return v; }); break;
      case 'ROL': rmw((v) => { const c = r.P & FC; r.P = (r.P & ~FC) | (v >> 7); v = ((v << 1) | c) & 0xFF; setNZ(r, v); return v; }); break;
      case 'ROR': rmw((v) => { const c = r.P & FC; r.P = (r.P & ~FC) | (v & 1); v = (v >> 1) | (c << 7); setNZ(r, v); return v; }); break;
      case 'INC': rmw((v) => { v = (v + 1) & 0xFF; setNZ(r, v); return v; }); break;
      case 'DEC': rmw((v) => { v = (v - 1) & 0xFF; setNZ(r, v); return v; }); break;
      case 'INX': r.X = (r.X + 1) & 0xFF; setNZ(r, r.X); break;
      case 'DEX': r.X = (r.X - 1) & 0xFF; setNZ(r, r.X); break;
      case 'INY': r.Y = (r.Y + 1) & 0xFF; setNZ(r, r.Y); break;
      case 'DEY': r.Y = (r.Y - 1) & 0xFF; setNZ(r, r.Y); break;

      // --- Flags ---
      case 'CLC': r.P &= ~FC; break;
      case 'SEC': r.P |= FC; break;
      case 'CLI': r.P &= ~FI; break;
      case 'SEI': r.P |= FI; break;
      case 'CLD': r.P &= ~FD; break;
      case 'SED': r.P |= FD; break;
      case 'CLV': r.P &= ~FV; break;

      // --- Branches ---
      case 'BPL': branch(!(r.P & FN)); break;
      case 'BMI': branch(r.P & FN); break;
      case 'BVC': branch(!(r.P & FV)); break;
      case 'BVS': branch(r.P & FV); break;
      case 'BCC': branch(!(r.P & FC)); break;
      case 'BCS': branch(r.P & FC); break;
      case 'BNE': branch(!(r.P & FZ)); break;
      case 'BEQ': branch(r.P & FZ); break;
      case 'BRA': branch(true); break;

      // --- Jumps / subroutines / interrupts ---
      case 'JMP': r.PC = ea; break;
      case 'JSR': {
        const ret = (r.PC - 1) & 0xFFFF; // PC already advanced past the 2 operand bytes
        pushByte(r, bus, ret >> 8);
        pushByte(r, bus, ret & 0xFF);
        r.PC = ea;
        break;
      }
      case 'RTS': { const lo = pullByte(r, bus); const hi = pullByte(r, bus); r.PC = (((hi << 8) | lo) + 1) & 0xFFFF; break; }
      case 'RTI': {
        r.P = (pullByte(r, bus) | FU) & ~FB;
        const lo = pullByte(r, bus); const hi = pullByte(r, bus);
        r.PC = (hi << 8) | lo;
        break;
      }
      case 'BRK': {
        fetch(); // signature byte: BRK pushes PC+2
        interrupt(r, bus, 0xFFFE, r.PC, true);
        break;
      }

      // --- WDC ---
      case 'WAI': r.waiting = true; break;
      case 'STP': r.stopped = true; break;

      case 'NOP': break; // all NOP variants (undefined ones too); operands already consumed

      default:
        if (name.startsWith('RMB')) { const b = name.charCodeAt(3) - 48; wr(ea, rd(ea) & ~(1 << b)); }
        else if (name.startsWith('SMB')) { const b = name.charCodeAt(3) - 48; wr(ea, rd(ea) | (1 << b)); }
        else if (name.startsWith('BBR') || name.startsWith('BBS')) {
          const b = name.charCodeAt(3) - 48;
          const bit = (rd(fetch()) >> b) & 1; // zero-page operand first, then relative offset
          branch(name.startsWith('BBS') ? bit === 1 : bit === 0);
        } else {
          throw new Error('W65C02S: unhandled mnemonic ' + name);
        }
        break;
    }

    return cycles;
  }

  // Reset sequence: load PC from $FFFC, set I, clear D, release WAI/STP.
  function reset(r, bus) {
    r.stopped = false;
    r.waiting = false;
    r.S = 0xFD;
    r.P = (r.P | FI | FU) & ~(FD | FB);
    r.PC = bus.read(0xFFFC) | (bus.read(0xFFFD) << 8);
    return 7;
  }

  // Maskable interrupt request. Returns cycles consumed (0 if masked).
  function irq(r, bus) {
    if (r.stopped) return 0;
    r.waiting = false; // a masked IRQ still wakes WAI; execution continues after the WAI
    if (r.P & FI) return 0;
    interrupt(r, bus, 0xFFFE, r.PC, false);
    return 7;
  }

  // Non-maskable interrupt.
  function nmi(r, bus) {
    if (r.stopped) return 0;
    r.waiting = false;
    interrupt(r, bus, 0xFFFA, r.PC, false);
    return 7;
  }

  return { step, reset, irq, nmi, OPS, OPCODE_SIZE, FLAGS: { C: FC, Z: FZ, I: FI, D: FD, B: FB, U: FU, V: FV, N: FN } };
});
