'use strict';
const { readRunningSessions, isAlive, sleep } = require('./sessions');

const DEFAULTS = { exitMs: 15000, termMs: 10000, killMs: 5000, stepMs: 200 };

async function waitDead(pids, ms, stepMs) {
  const until = Date.now() + ms;
  for (;;) {
    if (!pids.some((p) => isAlive(p))) return true;
    if (Date.now() >= until) return false;
    await sleep(stepMs);
  }
}

async function endSession(sessionId, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const read = o.readRunning || readRunningSessions;
  const kill = o.kill || ((pid, sig) => process.kill(pid, sig));
  const only = o.pids ? new Set(o.pids) : null;
  const signalable = (pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
  const pidsOf = async () => [...(await read()).entries()].filter(([pid, s]) => s.sessionId === sessionId && signalable(pid) && (!only || only.has(pid))).map(([pid]) => pid);
  const initial = await pidsOf();
  if (!initial.length) return { ended: true, how: 'not-running', pids: [] };
  if (await waitDead(initial, o.exitMs, o.stepMs)) return { ended: true, how: 'exited', pids: initial };
  for (const [signal, ms, how] of [['SIGTERM', o.termMs, 'sigterm'], ['SIGKILL', o.killMs, 'sigkill']]) {
    const live = await pidsOf();
    if (!live.length) return { ended: true, how: 'exited', pids: initial };
    for (const pid of live) {
      try {
        kill(pid, signal);
      } catch {}
    }
    if (await waitDead(live, ms, o.stepMs)) return { ended: true, how, pids: initial };
  }
  return { ended: false, how: 'still-running', pids: await pidsOf() };
}

module.exports = { endSession, DEFAULTS };
