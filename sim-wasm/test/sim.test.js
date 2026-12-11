#!/usr/bin/env node
'use strict';
/*
 * Headless HTTP-server integration test for sim-wasm/index.html:
 * serves sim-wasm/ over local HTTP, runs the page's inline script against a
 * stubbed DOM, fetches the cc65/ca65-built machine code binaries from the
 * server, and verifies both the Assembly preset and the cc65 C-task preset.
 *
 *   make -C os-6502
 *   node sim-wasm/test/sim.test.js
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');

function startStaticServer(baseDir) {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.bin': 'application/octet-stream' };
  const server = http.createServer((req, res) => {
    const reqPath = req.url.split('?')[0].replace(/^\/+/, '');
    const filePath = path.resolve(baseDir, reqPath || 'index.html');
    if (!filePath.startsWith(path.resolve(baseDir))) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  assert.ok(fs.existsSync(path.join(root, 'bin', 'manifest.json')),
    'sim-wasm/bin/manifest.json missing — run `make -C os-6502` first');

  const server = await startStaticServer(root);
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  try {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.ok(/<script src="w65c02\.js"><\/script>/.test(html), 'index.html must load w65c02.js');
    assert.ok(!/function assemble\(/.test(html), 'index.html must not contain the old inline mini-assembler');

    const elements = {};
    const el = (id) => elements[id] || (elements[id] = { id, value: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, onclick: null, onchange: null });
    const context = vm.createContext({
      document: { getElementById: el },
      setInterval: () => 0,
      clearInterval: () => {},
      fetch: (url, opts) => globalThis.fetch(new URL(url, baseUrl).toString(), opts),
      console
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'w65c02.js'), 'utf8').replace(/^\(function/m, 'globalThis.__w = (function'), context);
    vm.runInContext('var W65C02S = (typeof W65C02S !== "undefined") ? W65C02S : globalThis.__w;', context);
    vm.runInContext(inline, context);

    const run = (code) => vm.runInContext(code, context);
    await run('readyPromise');

    let failures = 0;
    function check(name, cond, detail) {
      if (cond) console.log('ok   - ' + name);
      else { failures++; console.log('FAIL - ' + name + (detail ? '\n       ' + detail : '')); }
    }

    // --- 1. Classic Assembly Preset (fetched from server) ---
    for (let i = 0; i < 6000; i++) run('stepCPU()');
    let con = el('consoleOut').textContent;
    let log = el('trapLog').textContent;

    check('classic: loaded kernel.bin & tasks from server',
      /Loaded kernel\.bin/.test(log) && /Loaded TID 1: task1_counter\.bin/.test(log));
    check('classic: not halted', run('fpga.halted') === false, log.slice(-400));
    check('classic: task 1 output via SYS_PUTC ($13)', /T1:1 [\s\S]*T1:2 [\s\S]*T1:3 /.test(con), JSON.stringify(con.slice(0, 200)));
    check('classic: task 2 output via preemption', /T2=2 [\s\S]*T2=3 [\s\S]*T2=5/.test(con), JSON.stringify(con.slice(0, 200)));
    check('classic: rogue task printed then faulted', /!ROGUE/.test(con) && /MEM_PROT_FAULT/.test(log));
    check('classic: syscall traps logged', /SYSCALL_OPCODE \(Data: \$13\)/.test(log) && /SYSCALL_OPCODE \(Data: \$03\)/.test(log));
    check('classic: timer preemption logged', /TIMER_PREEMPT/.test(log));
    check('classic: rogue task (TID 3) killed in kernel ZP', run('fpga.zpStackRam[3]') === 0);
    check('classic: tasks 1 and 2 still alive', run('fpga.zpStackRam[1]') === 1 && run('fpga.zpStackRam[2]') === 1);
    check('classic: per-task private zero page ($00 differs)', run('fpga.zpStackRam[512]') !== run('fpga.zpStackRam[1024]'));

    // --- 2. cc65 C-Task Preset (fetched from server) ---
    await run('loadPreset("c_demo")');
    for (let i = 0; i < 80000; i++) run('stepCPU()');
    con = el('consoleOut').textContent;
    log = el('trapLog').textContent;
    // Strip interleaved assembly task / rogue output to inspect the C task's stream cleanly
    const cStream = con.replace(/T1:\d ?/g, '').replace(/!ROGUE ?/g, '');

    check('c_demo: loaded task4_c.bin from server', /Loaded TID 1: task4_c\.bin/.test(log));
    check('c_demo: not halted', run('fpga.halted') === false, log.slice(-400));
    check('c_demo: cc65 C task initialized DATA/BSS and printed primes',
      cStream.includes('[C:OK] C=2 C=3 C=5 C=7 C=11 '),
      JSON.stringify(cStream.slice(0, 200)));
    check('c_demo: assembly counter task ran alongside C task', /T1:1/.test(con));
    check('c_demo: rogue task killed while C + asm tasks survive',
      run('fpga.zpStackRam[1]') === 1 && run('fpga.zpStackRam[2]') === 1 && run('fpga.zpStackRam[3]') === 0);

    // --- 3. SYS_EXIT ($23) kills calling task cleanly ---
    await run('loadPreset("classic")');
    run('fpga.sdram[1 * 0xDE00] = 0x23;'); // Replace TID 1 start opcode with SYS_EXIT
    run('resetSystem(); fpga.sdram[1 * 0xDE00] = 0x23;');
    for (let i = 0; i < 300; i++) run('stepCPU()');
    check('SYS_EXIT ($23) kills caller cleanly',
      run('fpga.zpStackRam[1]') === 0 && /SYSCALL_OPCODE \(Data: \$23\)/.test(el('trapLog').textContent));

    // --- 4. User-mode privileged WAI/STP must fault instead of stopping the CPU ---
    for (const [op, name] of [[0xCB, 'WAI'], [0xDB, 'STP']]) {
      run(`resetSystem(); fpga.sdram[1 * 0xDE00] = 0x${op.toString(16)}; fpga.activeTid = 1; fpga.privMode = false; fpga.mmuEnabled = true; fpga.userBank = 1; fpga.banks[1].PC = 0x0200; fpga.timerCount = 1000; stepCPU();`);
      check(`user-mode ${name} raises MEM_PROT_FAULT at its own address`,
        run('fpga.trapCause') === 2 && run('fpga.trapData') === 0x00 && run('fpga.faultAddrH') === 0x02 &&
        run('fpga.activeTid') === 0 && run('fpga.banks[1].stopped') !== true && run('fpga.banks[1].waiting') !== true);
    }

    console.log(failures ? `\n${failures} test(s) failed` : '\nall tests passed');
    process.exitCode = failures ? 1 : 0;
  } finally {
    server.close();
  }
})();
