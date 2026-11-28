'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-end-home-'));
process.env.HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-end-ws-'));
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });

const { createFakeVscode } = require('./fake-vscode');
const { endSession } = require('../terminate');
const { readRunningSessions } = require('../sessions');

const children = [];
test.after(() => children.forEach((c) => c.kill('SIGKILL')));

const STUBBORN = "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)";
const POLITE = "process.stdout.write('ready');setInterval(()=>{},1000)";

function startClaude(code, dir, sessionId, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(child);
    child.stdout.once('data', () => {
      const sessions = path.join(dir, 'sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId, cwd: workspace, status: 'idle', ...extra }));
      resolve(child);
    });
  });
}

const gone = (child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve(child.signalCode || child.exitCode) : child.once('exit', (code, sig) => resolve(sig || code))));
const fast = { exitMs: 150, termMs: 600, killMs: 2000, stepMs: 20 };
const claudeHome = path.join(home, '.claude');

test('close: a claude that ignores /exit and SIGTERM is killed, and the result says it ended by SIGKILL', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const child = await startClaude(STUBBORN, claudeHome, id);
  const result = await endSession(id, fast);
  assert.strictEqual(result.ended, true);
  assert.strictEqual(result.how, 'sigkill');
  assert.strictEqual(await gone(child), 'SIGKILL');
});

test('close: a claude that only needs SIGTERM is not killed harder than necessary', async () => {
  const id = '22222222-2222-2222-2222-222222222222';
  const child = await startClaude(POLITE, claudeHome, id);
  const result = await endSession(id, fast);
  assert.deepStrictEqual({ ended: result.ended, how: result.how }, { ended: true, how: 'sigterm' });
  assert.strictEqual(await gone(child), 'SIGTERM');
});

test('close: a claude that exits by itself after /exit gets no signal', async () => {
  const id = '33333333-3333-3333-3333-333333333333';
  const child = await startClaude("process.stdout.write('ready');setTimeout(()=>process.exit(0),100)", claudeHome, id);
  const signals = [];
  const result = await endSession(id, { ...fast, exitMs: 3000, kill: (pid, sig) => signals.push(sig) });
  assert.strictEqual(result.how, 'exited');
  assert.deepStrictEqual(signals, []);
  assert.strictEqual(await gone(child), 0);
});

test('close: a process that survives SIGKILL is reported as still running, never as ended', async () => {
  const id = '44444444-4444-4444-4444-444444444444';
  const child = await startClaude(POLITE, claudeHome, id);
  const result = await endSession(id, { ...fast, killMs: 200, kill: () => {} });
  assert.strictEqual(result.ended, false);
  assert.strictEqual(result.how, 'still-running');
  assert.deepStrictEqual(result.pids, [child.pid]);
  child.kill('SIGKILL');
});

test('restart: ending the old process never signals a new process that resumed the same session id', async () => {
  const id = '55555555-5555-5555-5555-555555555555';
  const old = await startClaude(POLITE, claudeHome, id);
  const fresh = await startClaude(POLITE, claudeHome, id);
  const result = await endSession(id, { ...fast, pids: [old.pid] });
  assert.strictEqual(result.ended, true);
  assert.strictEqual(await gone(old), 'SIGTERM');
  assert.strictEqual(fresh.exitCode, null);
  assert.strictEqual(fresh.signalCode, null);
});

test('close: the extension host, its parent, init and process groups are never signalled, whatever the registry claims', async () => {
  const id = '99999999-9999-9999-9999-999999999999';
  const bogus = new Map([process.pid, process.ppid, 1, 0, -1].map((pid) => [pid, { sessionId: id }]));
  const signals = [];
  const result = await endSession(id, { ...fast, readRunning: async () => bogus, kill: (pid, sig) => signals.push([pid, sig]) });
  assert.deepStrictEqual(signals, []);
  assert.strictEqual(result.how, 'not-running');
});

test('discovery: sessions in every ~/.claude-* dir and in CLAUDE_CONFIG_DIR are listed, a stale file with a reused pid is not', async () => {
  const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const idC = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const idStale = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const abo = path.join(home, '.claude-abo9');
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-end-cfg-'));
  const a = await startClaude(POLITE, claudeHome, idA, { name: 'alpha' });
  const b = await startClaude(POLITE, abo, idB, { status: 'busy' });
  const c = await startClaude(POLITE, elsewhere, idC, { status: 'waiting' });
  const reused = await startClaude(POLITE, claudeHome, idStale, { procStart: 'Mon Jan  1 00:00:00 2001' });
  process.env.CLAUDE_CONFIG_DIR = elsewhere;
  try {
    const running = [...(await readRunningSessions()).values()];
    const byId = Object.fromEntries(running.map((r) => [r.sessionId, r]));
    assert.deepStrictEqual(Object.keys(byId).filter((k) => [idA, idB, idC, idStale].includes(k)).sort(), [idA, idB, idC]);
    assert.strictEqual(byId[idA].name, 'alpha');
    assert.strictEqual(byId[idB].status, 'busy');
    assert.strictEqual(byId[idC].status, 'waiting');
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
  }
  const real = execFileSync('ps', ['-o', 'lstart=', '-p', String(a.pid)], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).toString().trim();
  const file = path.join(claudeHome, 'sessions', `${a.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid: a.pid, sessionId: idA, cwd: workspace, status: 'idle', procStart: real }));
  const saved = { TZ: process.env.TZ, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  Object.assign(process.env, { TZ: 'Pacific/Kiritimati', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' });
  try {
    assert.ok([...(await readRunningSessions()).values()].some((r) => r.sessionId === idA), 'a procStart written by Claude (UTC, C locale) is accepted in any local time zone and locale');
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  [a, b, c, reused].forEach((x) => x.kill('SIGKILL'));
});

async function hubSetup() {
  const fake = createFakeVscode({ workspacePath: workspace, globalStoragePath: fs.mkdtempSync(path.join(os.tmpdir(), 'claude-end-gs-')) });
  fake.config['remote.tmuxSocket'] = `test-no-service-${process.pid}`;
  fake.config['hub.enabled'] = false;
  fake.config['hub.submitDelayMs'] = 0;
  fake.config['endSession.exitWaitMs'] = 150;
  fake.config['endSession.termWaitMs'] = 600;
  return { fake, api: fake.activate() };
}

test('hub state lists every running session of the machine with name and status, also those without a tab in this window', async () => {
  const idTab = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const idOther = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const tabbed = await startClaude(POLITE, claudeHome, idTab, { status: 'busy' });
  const other = await startClaude(POLITE, path.join(home, '.claude-abo8'), idOther, { status: 'waiting', name: 'other-window' });
  const { fake, api } = await hubSetup();
  try {
    await api.activeView.ready;
    const term = fake.vscode.window.createTerminal({ name: 'mine' });
    api.tracker.meta.set(term, { name: 'mine', nameSource: 'user', sessionId: idTab, status: 'busy' });
    const state = await api.hubState();
    const byId = Object.fromEntries(state.runningSessions.map((r) => [r.sessionId, r]));
    assert.deepStrictEqual({ name: byId[idTab].name, status: byId[idTab].status, inThisWindow: byId[idTab].inThisWindow }, { name: 'mine', status: 'busy', inThisWindow: true });
    assert.deepStrictEqual({ name: byId[idOther].name, status: byId[idOther].status, inThisWindow: byId[idOther].inThisWindow }, { name: 'other-window', status: 'waiting', inThisWindow: false });
    assert.ok(!state.liveTabs.some((t) => t.sessionId === idOther), 'liveTabs stays per window');
  } finally {
    api.deactivate();
    tabbed.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('closeSession types /exit, ends a claude that ignores it, closes the tab and leaves the transcript', async () => {
  const id = '66666666-6666-6666-6666-666666666666';
  const jsonl = path.join(claudeHome, 'projects', 'p', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(jsonl), { recursive: true });
  fs.writeFileSync(jsonl, '{"type":"user","message":{"content":"hi"}}\n');
  const child = await startClaude(STUBBORN, claudeHome, id);
  const { fake, api } = await hubSetup();
  try {
    await api.activeView.ready;
    const term = fake.vscode.window.createTerminal({ name: 'closing' });
    api.tracker.meta.set(term, { name: 'closing', nameSource: 'user', sessionId: id, status: 'idle' });
    const out = await api.hubExecute({ id: 'c1', type: 'closeSession', sessionId: id });
    assert.deepStrictEqual(out, { sessionId: id, ended: true, how: 'sigkill' });
    assert.ok(term.sent.some((t) => t.includes('/exit')), '/exit was typed first');
    assert.strictEqual(term.disposed, true);
    assert.strictEqual(await gone(child), 'SIGKILL');
    assert.ok(fs.existsSync(jsonl), 'the transcript is kept');
    await assert.rejects(api.hubExecute({ id: 'c2', type: 'closeSession' }), /sessionId missing/);
  } finally {
    api.deactivate();
  }
});

test('closing a tab by hand ends the claude that outlived it, never the same session running in another window', async () => {
  const id = '77777777-7777-7777-7777-777777777777';
  const child = await startClaude(POLITE, claudeHome, id);
  const elsewhere = await startClaude(POLITE, path.join(home, '.claude-abo7'), id);
  const { fake, api } = await hubSetup();
  try {
    await api.activeView.ready;
    const term = fake.vscode.window.createTerminal({ name: 'orphaning', pid: child.pid });
    await api.tracker.poll();
    assert.strictEqual(api.tracker.meta.get(term).sessionId, id, 'the poll found the tab\'s own claude');
    term.dispose();
    assert.strictEqual(await gone(child), 'SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    assert.deepStrictEqual({ exit: elsewhere.exitCode, signal: elsewhere.signalCode }, { exit: null, signal: null }, 'the other window keeps its claude');
  } finally {
    api.deactivate();
    elsewhere.kill('SIGKILL');
  }
});

test('closing a tab whose claude was never seen signals nothing', async () => {
  const id = '88888888-8888-8888-8888-888888888888';
  const other = await startClaude(POLITE, claudeHome, id);
  const { fake, api } = await hubSetup();
  try {
    await api.activeView.ready;
    const term = fake.vscode.window.createTerminal({ name: 'unseen' });
    api.tracker.meta.set(term, { name: 'unseen', nameSource: 'user', sessionId: id, status: 'exited' });
    term.dispose();
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepStrictEqual({ exit: other.exitCode, signal: other.signalCode }, { exit: null, signal: null });
  } finally {
    api.deactivate();
    other.kill('SIGKILL');
  }
});
