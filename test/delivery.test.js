const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { submitText, startDeliveryWatch } = require('../delivery');

test('submitText writes the paste, waits, then a lone CR as a separate write', async () => {
  const events = [];
  const term = { sendText: (t, nl) => events.push(['send', t, nl]) };
  await submitText(term, 'a\nb', { submitDelayMs: 150, wait: async (ms) => events.push(['wait', ms]) });
  assert.deepStrictEqual(events, [['send', '\x1b[200~a\nb\x1b[201~', false], ['wait', 150], ['send', '\r', false]]);
});

function tmpFile(content = '') {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-')), 's.jsonl');
  fs.writeFileSync(f, content);
  return f;
}

test('delivery watch sees a user entry, a queue-operation and a queued_command appended after the start', async () => {
  const text = 'please "quote" this and keep going for a while longer';
  for (const entry of [
    { type: 'user', message: { role: 'user', content: text } },
    { type: 'queue-operation', operation: 'enqueue', content: text },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: text } },
  ]) {
    const f = tmpFile(JSON.stringify({ type: 'user', message: { content: text } }) + '\n');
    const watch = startDeliveryWatch([f], text, { timeoutMs: 2000, intervalMs: 20 });
    setTimeout(() => fs.appendFileSync(f, JSON.stringify(entry) + '\n'), 60);
    assert.strictEqual(await watch, true, entry.type);
  }
});

test('delivery watch ignores old lines, other entry types and unrelated text, and times out false', async () => {
  const text = 'hello world';
  const f = tmpFile(JSON.stringify({ type: 'user', message: { content: text } }) + '\n');
  const watch = startDeliveryWatch([f], text, { timeoutMs: 300, intervalMs: 20 });
  fs.appendFileSync(f, JSON.stringify({ type: 'assistant', message: { content: text } }) + '\n' + JSON.stringify({ type: 'user', message: { content: 'other' } }) + '\n');
  assert.strictEqual(await watch, false);
});

test('delivery watch waits for a complete line', async () => {
  const f = tmpFile();
  const line = JSON.stringify({ type: 'user', message: { content: 'partial line text' } });
  const watch = startDeliveryWatch([f], 'partial line text', { timeoutMs: 2000, intervalMs: 20 });
  fs.appendFileSync(f, line.slice(0, 15));
  setTimeout(() => fs.appendFileSync(f, line.slice(15) + '\n'), 100);
  assert.strictEqual(await watch, true);
});

const { submitToPane } = require('../delivery');

function fakeTmux({ inMode = '0' } = {}) {
  const calls = [];
  const run = async (args, input) => {
    calls.push(input === undefined ? args : [...args, `<${input}>`]);
    return args[0] === 'display' ? `${inMode}\n` : '';
  };
  return { calls, run };
}

test('submitToPane pastes into the pane as a bracketed paste, then presses Enter', async () => {
  const tmux = fakeTmux();
  await submitToPane(tmux.run, 'cc-router', 'a\nb', { bufferId: 'hub-1', wait: async () => {} });
  assert.deepStrictEqual(tmux.calls, [
    ['display', '-p', '-t', '=cc-router:', '#{pane_in_mode}'],
    ['load-buffer', '-b', 'hub-1', '-', '<a\nb>'],
    ['paste-buffer', '-p', '-d', '-b', 'hub-1', '-t', '=cc-router:'],
    ['send-keys', '-t', '=cc-router:', 'Enter'],
  ]);
});

test('submitToPane leaves copy mode first, which would swallow the Enter', async () => {
  const tmux = fakeTmux({ inMode: '1' });
  await submitToPane(tmux.run, 'cc-router', 'hello', { bufferId: 'hub-2', wait: async () => {} });
  assert.deepStrictEqual(tmux.calls[1], ['send-keys', '-t', '=cc-router:', '-X', 'cancel']);
  assert.deepStrictEqual(tmux.calls.at(-1), ['send-keys', '-t', '=cc-router:', 'Enter']);
});

test('submitToPane refuses a pane name outside the service pattern', async () => {
  const tmux = fakeTmux();
  await assert.rejects(submitToPane(tmux.run, 'x; rm', 'hi', { wait: async () => {} }), /pane name/);
  assert.deepStrictEqual(tmux.calls, []);
});

const tmuxBin = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((f) => fs.existsSync(f));

test('submitToPane reaches a real pane that sits in copy mode', { skip: !tmuxBin }, async () => {
  const { execFileSync, execFile } = require('child_process');
  const socket = `hub-delivery-test-${process.pid}`;
  const tmux = (...args) => execFileSync(tmuxBin, ['-u', '-L', socket, ...args], { encoding: 'utf8' });
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pane-')), 'got.txt');
  try {
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'cc-probe', '-x', '100', '-y', '30', 'sh', '-c', `stty -echo; head -n 1 > ${out}; sleep 5`);
    await sleep(300);
    tmux('copy-mode', '-t', '=cc-probe:');
    const run = (args, input) =>
      new Promise((resolve, reject) => {
        const child = execFile(tmuxBin, ['-u', '-L', socket, ...args], (err, stdout) => (err ? reject(err) : resolve(stdout)));
        if (input !== undefined) child.stdin.end(input);
      });
    await submitToPane(run, 'cc-probe', 'message for the idle session');
    for (let i = 0; i < 50 && !(fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes('\n')); i++) await sleep(50);
    assert.match(fs.readFileSync(out, 'utf8'), /message for the idle session/);
  } finally {
    try {
      tmux('kill-server');
    } catch {}
  }
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
