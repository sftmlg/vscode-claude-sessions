'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const updater = require('./updater');
const { createHub } = require('./hub');
const { optionKeystroke, revalidate, tailLines } = require('./promptSelect');
const { parseOpenUri, handleOpen } = require('./uri');
const { cellsFromCounts, chooseSlot } = require('./placement');
const { machineId, syncFavorites, startLogin, finishLogin, normalizeServer, readLock, LOCK_TTL_MS, heartbeat, requestSession, closeRequests, loadRecent } = require('./sync');
const {
  readRunningSessions,
  processChildren,
  findSession,
  cwdOfPid,
  withTimeout,
  sleep,
  oneLine,
  sessionSummary,
  metaForSession,
  listRepoSessions,
  tabPresentation,
  timeAgo,
  searchSessions,
  sessionPaths,
  loadCache,
  loadTextCache,
  peekMeta,
  matchSnippet,
  conversationText,
  readStateFile,
  writeStatePatch,
  filesForSession,
} = require('./sessions');
const { submitText, submitToPane, startDeliveryWatch } = require('./delivery');
const { endSession } = require('./terminate');
const { backupsFile, readBackups, takeBackup, splitsOf } = require('./backups');

const AUTO_TITLE = /^[\u2800-\u28ff✳✻✽✶✢✦·*●○◐◓◑◒]\s*/u;
const SHELL_NAMES = new Set(['', 'zsh', '-zsh', 'bash', '-bash', 'sh', 'fish', 'node', 'claude', 'login', 'Claude Code']);
const LEGACY_DIR = '.vscode/claude-sessions';

const settings = () => vscode.workspace.getConfiguration('claudeSessions');
const claudeBase = () => settings().get('claudeCommand') || 'claude';
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const SERVICE_RUNNER = path.join(os.homedir(), '.local', 'bin', 'claude-remote-run');
const REATTACH_MS = 120000;
const FOCUS_WAIT_MS = 1000;
const SHUTDOWN = vscode.TerminalExitReason ? vscode.TerminalExitReason.Shutdown : 1;
const inService = () => settings().get('remote.runInService') !== false && fs.existsSync(SERVICE_RUNNER);
const claudeCommand = () => (inService() ? `${shellQuote(SERVICE_RUNNER)} ${claudeBase()}` : claudeBase());

function isAutoTitle(name) {
  return SHELL_NAMES.has(name) || AUTO_TITLE.test(name);
}

function stripAutoTitle(name) {
  const stripped = name.replace(AUTO_TITLE, '').trim();
  return SHELL_NAMES.has(stripped) ? '' : stripped;
}

function escapeMd(text) {
  return String(text || '').replace(/[\\`*_{}[\]()#+!|<>]/g, '\\$&');
}

function sessionTooltip(title, meta, rows = []) {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${escapeMd(title)}**\n\n`);
  const facts = rows.filter(([, v]) => v);
  if (meta) {
    facts.push(['Last activity', timeAgo(meta.lastActivity)], ['Started', timeAgo(meta.startedAt)]);
    if (meta.aiTitle && meta.aiTitle !== title) facts.push(['Claude title', meta.aiTitle]);
    facts.push(['Session', meta.id]);
  }
  md.appendMarkdown('| | |\n|---|---|\n');
  facts.filter(([, v]) => v).forEach(([k, v]) => md.appendMarkdown(`| **${k}** | ${escapeMd(v)} |\n`));
  if (meta && meta.lastUser) {
    md.appendMarkdown(`\n---\n\n**Last message** · ${timeAgo(meta.lastUser.at)}\n\n${escapeMd(oneLine(meta.lastUser.text, 400))}\n`);
  }
  if (meta && meta.lastAssistant) {
    md.appendMarkdown(`\n---\n\n**Last reply** · ${timeAgo(meta.lastAssistant.at)}\n\n${escapeMd(oneLine(meta.lastAssistant.text, 400))}\n`);
  }
  return md;
}

class Store {
  constructor(wsPath) {
    this.wsPath = wsPath;
  }

  file() {
    return path.resolve(this.wsPath, settings().get('storageFile') || '.vscode/claude-sessions.json');
  }

  readState() {
    try {
      return readStateFile(this.file());
    } catch (err) {
      vscode.window.showWarningMessage(err.message);
      return {};
    }
  }

  writeState(patch) {
    try {
      writeStatePatch(this.file(), patch);
    } catch (err) {
      vscode.window.showWarningMessage(`${err.message}. Nothing was saved.`);
    }
  }

  read() {
    const tabs = this.readState().tabs;
    return Array.isArray(tabs) ? tabs : [];
  }

  write(tabs) {
    this.writeState({ tabs });
  }

  migrateLegacy() {
    const legacy = path.resolve(this.wsPath, LEGACY_DIR);
    let files = [];
    try {
      if (!fs.statSync(legacy).isDirectory()) return;
      files = fs.readdirSync(legacy).filter((f) => f.endsWith('.json')).sort().reverse();
    } catch {
      return;
    }
    if (!fs.existsSync(this.file()) && files.length) {
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(legacy, files[0]), 'utf8'));
        const tabs = [];
        (snap.groups || []).forEach((g, gi) => {
          for (const t of g.terminals || []) {
            if (t.nameSource === 'user' && t.sessionId) tabs.push({ name: t.name, sessionId: t.sessionId, cwd: t.cwd, group: `legacy-${gi}` });
          }
        });
        this.write(tabs);
      } catch {}
    }
    fs.rmSync(legacy, { recursive: true, force: true });
  }
}


class Notifications {
  constructor(store) {
    this.store = store;
    this.onChange = new vscode.EventEmitter();
  }

  list() {
    const items = this.store.readState().notifications;
    return Array.isArray(items) ? items : [];
  }

  favorites() {
    return this.store.readState().favorites || {};
  }

  isFavorite(sessionId) {
    return Boolean(sessionId && this.favorites()[sessionId]);
  }

  save(items) {
    this.store.writeState({ notifications: items });
    this.onChange.fire();
  }

  add(sessionId, name, kind) {
    const items = this.list().filter((n) => n.sessionId !== sessionId);
    items.push({ sessionId, name, kind, at: new Date().toISOString() });
    this.save(items);
  }

  dismiss(sessionId) {
    const items = this.list();
    const kept = items.filter((n) => n.sessionId !== sessionId);
    if (kept.length !== items.length) this.save(kept);
  }

  setFavorite(sessionId, value) {
    const favorites = { ...this.favorites() };
    if (value) favorites[sessionId] = true;
    else delete favorites[sessionId];
    this.store.writeState({ favorites });
    this.onChange.fire();
  }

  onStatus(sessionId, name, previous, current, visible) {
    if (!sessionId || previous === current) return;
    if (current === 'busy') return this.dismiss(sessionId);
    if (visible || !previous || previous === 'exited') return;
    if (current === 'waiting') return this.add(sessionId, name, 'waiting');
    if (current === 'idle' && previous === 'busy') return this.add(sessionId, name, 'finished');
  }
}

class Tracker {
  constructor(store, notifications) {
    this.store = store;
    this.notifications = notifications;
    this.groups = [];
    this.meta = new Map();
    this.titles = new Map();
    this.restoring = false;
    this.scanning = false;
    this.placing = 0;
    this.known = new WeakSet();
    this.terminalFocused = true;
    this.onChange = new vscode.EventEmitter();
    this.onFocusChange = new vscode.EventEmitter();
  }

  liveTerminals() {
    return vscode.window.terminals.filter((t) => !(t.creationOptions && t.creationOptions.hideFromUser));
  }

  syncGroups() {
    const live = this.liveTerminals();
    this.groups = this.groups.map((g) => g.filter((t) => live.includes(t))).filter((g) => g.length);
    const known = new Set(this.groups.flat());
    for (const t of live) if (!known.has(t)) this.groups.push([t]);
  }

  observeName(t, m) {
    const current = t.name || '';
    if (!isAutoTitle(current)) {
      m.name = current;
      m.nameSource = 'user';
    } else if (m.nameSource !== 'user') {
      const auto = stripAutoTitle(current);
      if (auto) m.name = auto;
      else if (!m.name) m.name = current;
    }
  }



  editorFocusedSince(time) {
    return Boolean(this.editorFocusAt && this.editorFocusAt > (time || 0));
  }

  rememberName(sessionId, name) {
    const names = this.store.readState().names || {};
    if (names[sessionId] === name) return;
    this.store.writeState({ names: { ...names, [sessionId]: name } });
  }

  setTerminalFocus(value) {
    if (!value) this.editorFocusAt = Date.now();
    if (this.terminalFocused === value) return;
    this.terminalFocused = value;
    this.onFocusChange.fire();
  }

  forget(sessionId) {
    if (!sessionId) return;
    const tabs = this.store.read();
    const kept = tabs.filter((t) => t.sessionId !== sessionId);
    if (kept.length !== tabs.length) {
      this.store.write(kept);
      this.onChange.fire();
    }
  }

  async hasSessionFile(sessionId) {
    this.knownFiles = this.knownFiles || new Set();
    if (this.knownFiles.has(sessionId)) return true;
    if ((await filesForSession(sessionId)).length === 0) return false;
    this.knownFiles.add(sessionId);
    return true;
  }

  poll() {
    if (this.scanning || this.disposed) return Promise.resolve();
    if (this.pollQueued) return this.pollQueued;
    if (this.pollRun) {
      // One follow-up pass, not a loop: where a pass outlasts the poll interval, a loop never ends and its callers hang.
      this.pollQueued = this.pollRun.then(() => {
        this.pollQueued = null;
        return this.poll();
      });
      return this.pollQueued;
    }
    this.pollRun = this.pollOnce()
      .catch((err) => {
        if (this.log) this.log(`poll failed: ${err && err.stack ? err.stack : err}`);
      })
      .finally(() => {
        this.pollRun = null;
      });
    return this.pollRun;
  }

  async pollOnce() {
    this.syncGroups();
    const [running, children] = await Promise.all([readRunningSessions(), processChildren()]);
    for (const t of this.liveTerminals()) {
      const m = this.meta.get(t) || { name: '', nameSource: 'auto', sessionId: null, cwd: null };
      const pid = await withTimeout(t.processId, 1000).catch(() => undefined);
      const s = pid ? findSession(pid, children, running) : null;
      if (s && !m.sessionId && !(await this.hasSessionFile(s.sessionId))) {
        const claimed = new Set([...this.meta.values()].map((x) => x.sessionId));
        const saved = this.store.read().find((tab) => tab.name === t.name && !claimed.has(tab.sessionId));
        if (saved && (await this.hasSessionFile(saved.sessionId))) Object.assign(m, { name: saved.name, nameSource: 'user', sessionId: saved.sessionId, cwd: saved.cwd });
      }
      const expecting = m.expectedSessionId && Date.now() < (m.expectedUntil || 0);
      const staleRegistry = s && expecting && s.sessionId !== m.expectedSessionId;
      const switching = s && !staleRegistry && m.sessionId && m.sessionId !== s.sessionId;
      const unbacked = switching && !(await this.hasSessionFile(s.sessionId)) && (await this.hasSessionFile(m.sessionId));
      if (s && !staleRegistry && !unbacked) {
        if (m.sessionId && m.sessionId !== s.sessionId) this.forget(m.sessionId);
        m.sessionId = s.sessionId;
        m.cwd = s.cwd;
        m.pid = s.pid;
        m.expectedSessionId = null;
      }
      if (!m.cwd) {
        const si = t.shellIntegration && t.shellIntegration.cwd;
        m.cwd = si ? si.fsPath : pid ? await cwdOfPid(pid) : null;
      }
      this.observeName(t, m);
      if (m.nameSource === 'user' && m.sessionId && m.name) this.rememberName(m.sessionId, m.name);
      const status = s ? s.status || 'idle' : m.sessionId ? 'exited' : null;
      if (status === 'busy' && m.status !== 'busy' && vscode.window.activeTerminal === t && vscode.window.state.focused && !this.editorFocusedSince(m.statusChangedAt)) this.setTerminalFocus(true);
      if (status !== m.status) m.statusChangedAt = Date.now();
      if (status === 'exited' && m.reattached !== m.sessionId && Date.now() - m.statusChangedAt < REATTACH_MS && inService() && [...running.values()].some((r) => r.sessionId === m.sessionId)) {
        m.reattached = m.sessionId;
        t.sendText(`${shellQuote(SERVICE_RUNNER)} --attach-only ${m.sessionId}`);
      }
      const visible = this.terminalFocused && vscode.window.state.focused && vscode.window.activeTerminal === t;
      this.notifications.onStatus(m.sessionId, m.name, m.status, status, visible);
      m.status = status;
      this.meta.set(t, m);
    }
    const signature = JSON.stringify(this.groups.map((g) => g.map((t) => [(this.meta.get(t) || {}).name, (this.meta.get(t) || {}).sessionId, (this.meta.get(t) || {}).status])));
    const live = JSON.stringify([...running.values()].map((r) => r.sessionId).sort());
    if (signature !== this.lastSignature || live !== this.lastLive) {
      this.lastSignature = signature;
      this.onChange.fire({ full: live !== this.lastLive });
    }
    this.lastLive = live;
    this.save();
  }

  namedLiveTabs() {
    const tabs = [];
    for (const g of this.groups) {
      const named = g.map((t) => this.meta.get(t)).filter((m) => m && m.nameSource === 'user' && m.sessionId);
      const group = named.length ? named[0].sessionId : null;
      for (const m of named) tabs.push({ name: m.name, sessionId: m.sessionId, cwd: m.cwd, group });
    }
    return tabs;
  }

  save() {
    const live = this.namedLiveTabs();
    const liveIds = new Set(live.map((t) => t.sessionId));
    const saved = this.store.read();
    const tabs = live.concat(saved.filter((t) => !liveIds.has(t.sessionId)));
    if (JSON.stringify(tabs) === JSON.stringify(saved)) return;
    this.store.write(tabs);
    this.onChange.fire();
  }

  async waitForActive(previous, ms = FOCUS_WAIT_MS) {
    if (vscode.window.activeTerminal !== previous) return;
    await new Promise((resolve) => {
      const sub = vscode.window.onDidChangeActiveTerminal(() => {
        if (vscode.window.activeTerminal === previous) return;
        sub.dispose();
        resolve();
      });
      setTimeout(() => {
        sub.dispose();
        resolve();
      }, ms);
    });
  }

  async command(id) {
    const before = vscode.window.activeTerminal;
    await vscode.commands.executeCommand(id);
    await this.waitForActive(before, this.stepMs);
  }

  seedGroups(sizes) {
    const live = this.liveTerminals();
    if (!sizes || sizes.reduce((a, b) => a + b, 0) !== live.length) return false;
    if (this.groups.some((g) => g.length > 1)) return false;
    let i = 0;
    this.groups = sizes.map((n) => live.slice(i, (i += n)));
    return true;
  }

  async placeNewTerminal(t) {
    if (this.scanning || this.placing || this.disposed || this.known.has(t) || vscode.window.activeTerminal !== t) return;
    this.syncGroups();
    const own = this.groups.find((g) => g.includes(t));
    if (!own || own.length > 1) return;
    this.scanning = true;
    this.stepMs = FOCUS_WAIT_MS;
    try {
      await this.command('workbench.action.terminal.focusPreviousPane');
      const neighbour = vscode.window.activeTerminal;
      if (neighbour && neighbour !== t) {
        await this.command('workbench.action.terminal.focusNextPane');
        if (vscode.window.activeTerminal !== t) t.show(false);
        const group = this.groups.find((g) => g.includes(neighbour));
        if (group && group !== own) {
          this.groups = this.groups.filter((g) => g !== own);
          group.splice(group.indexOf(neighbour) + 1, 0, t);
        }
      }
    } finally {
      this.scanning = false;
    }
    await this.poll();
  }


  async scanLayout(stepMs = FOCUS_WAIT_MS) {
    const live = this.liveTerminals();
    if (!live.length || this.scanning || this.disposed) return;
    this.scanning = true;
    this.stepMs = stepMs;
    const original = vscode.window.activeTerminal;
    const creationIndex = new Map(live.map((t, i) => [t, i]));
    const knownLeaders = new Set(this.groups.filter((g) => g.length > 1).map((g) => g[0]));
    const groups = [];
    const seen = new Set();
    try {
      await this.command('workbench.action.terminal.focusAtIndex1');
      for (let guard = 0; guard <= live.length; guard++) {
        const start = vscode.window.activeTerminal;
        if (!start || seen.has(start)) break;
        let members = [start];
        for (let i = 0; i < live.length; i++) {
          await this.command('workbench.action.terminal.focusNextPane');
          const a = vscode.window.activeTerminal;
          if (!a || a === start || members.includes(a)) break;
          members.push(a);
        }
        if (groups.length) {
          const leaders = members.filter((t) => knownLeaders.has(t));
          const anchor = leaders.length === 1 ? members.indexOf(leaders[0]) : members.reduce((best, t, i) => (creationIndex.get(t) < creationIndex.get(members[best]) ? i : best), 0);
          members = members.slice(anchor).concat(members.slice(0, anchor));
        }
        members.forEach((t) => seen.add(t));
        groups.push(members);
        await this.command('workbench.action.terminal.focusNext');
      }
    } finally {
      for (const t of live) if (!seen.has(t)) groups.push([t]);
      this.groups = groups;
      if (original) original.show(false);
      this.scanning = false;
    }
    await this.poll();
  }

  async restore() {
    const running = new Set([...(await readRunningSessions()).values()].map((s) => s.sessionId));
    const tabs = [];
    for (const t of this.store.read().filter((tab) => !running.has(tab.sessionId))) {
      if (!this.mayResume || (await this.mayResume(t.sessionId))) tabs.push(t);
    }
    if (!tabs.length) {
      vscode.window.showInformationMessage('All saved Claude tabs are already open.');
      return;
    }
    await this.openTabs(tabs);
    vscode.window.showInformationMessage(`Restored ${tabs.length} Claude tabs.`);
  }

  async openTabs(tabs) {
    const byGroup = new Map();
    for (const t of tabs) {
      const key = t.group || t.sessionId;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(t);
    }
    const pending = [];
    let first = null;
    this.restoring = true;
    try {
      for (const group of byGroup.values()) {
        let parent = null;
        const created = [];
        for (const tab of group) {
          const cwd = tab.cwd && fs.existsSync(tab.cwd) ? tab.cwd : this.store.wsPath;
          const options = { name: tab.name, cwd, iconPath: new vscode.ThemeIcon('sparkle') };
          if (parent) options.location = { parentTerminal: parent };
          const t = vscode.window.createTerminal(options);
          this.known.add(t);
          this.meta.set(t, { name: tab.name, nameSource: 'user', sessionId: tab.sessionId, cwd, expectedSessionId: tab.sessionId, expectedUntil: Date.now() + 30000 });
          pending.push([t, `${claudeCommand()} --resume ${tab.sessionId}`]);
          parent = t;
          first = first || t;
          created.push(t);
        }
        this.groups.push(created);
      }
      if (first) first.show(false);
      for (const [t, text] of pending) {
        t.sendText(text);
        await sleep(400);
      }
    } finally {
      this.restoring = false;
    }
    await this.poll();
  }
}

function pickerOrder(sessions, isFavorite, isArchived) {
  const newest = (a, b) => Date.parse(b.meta.lastActivity) - Date.parse(a.meta.lastActivity);
  const live = sessions.filter((s) => !isArchived(s.id));
  return live
    .filter((s) => isFavorite(s.id))
    .sort(newest)
    .concat(live.filter((s) => !isFavorite(s.id)).sort(newest))
    .concat(sessions.filter((s) => isArchived(s.id)).sort(newest));
}

const terminalKeys = new WeakMap();
let nextTerminalKey = 1;
function terminalKey(t) {
  if (!terminalKeys.has(t)) terminalKeys.set(t, nextTerminalKey++);
  return terminalKeys.get(t);
}

function sortSessions(sessions, isFavorite) {
  const favorites = sessions.filter((s) => isFavorite(s.id)).sort((a, b) => a.title.localeCompare(b.title));
  const others = sessions.filter((s) => !isFavorite(s.id)).sort((a, b) => Date.parse(b.meta.lastActivity) - Date.parse(a.meta.lastActivity));
  return favorites.concat(others);
}

class SessionsProvider {
  constructor(mode, store, tracker, notifications) {
    this.mode = mode;
    this.store = store;
    this.tracker = tracker;
    this.notifications = notifications;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.loadingMeta = new Set();
  }

  refresh(fast = false) {
    if (!fast) this.needsFull = true;
    if (this.fireTimer) return;
    this.fireTimer = setTimeout(() => {
      this.fireTimer = null;
      this.emitter.fire();
    }, 50);
  }

  getTreeItem(e) {
    return e;
  }

  resolveTreeItem(item, e) {
    if (e && e.session && !e.tooltip) e.tooltip = sessionTooltip(e.session.title, e.session.meta, e.tooltipRows);
    return e || item;
  }

  label(sessionId, name) {
    return sessionId ? `${this.notifications.isFavorite(sessionId) ? '★' : '☆'} ${name}` : name;
  }

  favSuffix(sessionId) {
    return this.notifications.isFavorite(sessionId) ? '.fav' : '';
  }

  async activeTabItem(t, inSplit) {
    const m = this.tracker.meta.get(t) || {};
    const known = m.sessionId && (this.store.readState().names || {})[m.sessionId];
    const name = (m.nameSource === 'user' && m.name) || known || m.name || t.name;
    const item = new vscode.TreeItem(this.label(m.sessionId, name));
    item.id = `terminal:${terminalKey(t)}`;
    item.contextValue = m.sessionId
      ? `${inSplit ? 'activeTabInSplit' : 'activeTab'}${this.favSuffix(m.sessionId)}`
      : inSplit ? 'activeTerminalInSplit' : 'activeTerminal';
    const focused = this.tracker.terminalFocused && vscode.window.state.focused && vscode.window.activeTerminal === t;
    const look = tabPresentation({ status: m.status, focused });
    const notice = m.sessionId && this.notifications.list().find((n) => n.sessionId === m.sessionId);
    item.label = `${this.label(m.sessionId, name)}${look.nameSuffix}`;
    item.iconPath = notice
      ? new vscode.ThemeIcon(notice.kind === 'waiting' ? 'bell-dot' : 'bell', new vscode.ThemeColor('charts.yellow'))
      : new vscode.ThemeIcon(look.icon);
    let meta = m.sessionId ? peekMeta(m.sessionId) : null;
    if (m.sessionId && !meta && !this.loadingMeta.has(m.sessionId)) {
      this.loadingMeta.add(m.sessionId);
      metaForSession(m.sessionId)
        .then(() => this.refresh(true))
        .finally(() => this.loadingMeta.delete(m.sessionId));
    }
    const noticeText = notice ? `${notice.kind === 'waiting' ? 'waiting for input' : 'finished'} ${timeAgo(notice.at)}` : '';
    item.description = noticeText || sessionSummary(meta);
    item.tooltip = m.sessionId
      ? sessionTooltip(name, meta, [['Status', noticeText || look.hoverLine], ['Folder', m.cwd]])
      : `${name}\n${look.hoverLine}`;
    item.command = { command: 'claudeSessions.focusTab', title: 'Focus tab', arguments: [t] };
    item.data = { terminal: t, tab: { name, sessionId: m.sessionId, cwd: m.cwd } };
    return item;
  }

  activeChildren() {
    this.tracker.syncGroups();
    const groups = this.tracker.groups.filter((g) => g.length);
    return Promise.all(
      groups.map(async (g) => {
        if (g.length === 1) return this.activeTabItem(g[0], false);
        const item = new vscode.TreeItem('split', vscode.TreeItemCollapsibleState.Expanded);
        item.id = `split:${terminalKey(g[0])}`;
        item.contextValue = 'split';
        item.iconPath = new vscode.ThemeIcon('split-horizontal');
        item.data = { terminals: g };
        return item;
      })
    );
  }

  async inactiveSessions() {
    const [metas, running, service] = await Promise.all([
      listRepoSessions(this.store.wsPath, settings().get('historyDays') || 30),
      readRunningSessions(),
      this.serviceSessions ? this.serviceSessions().catch(() => new Map()) : new Map(),
    ]);
    const live = new Set([...running.values()].map((s) => s.sessionId));
    const saved = new Map(this.store.read().map((t) => [t.sessionId, t.name]));
    const names = this.store.readState().names || {};
    const inService = (id) => service.has(id) && !service.get(id).attached;
    return metas
      .filter((m) => !live.has(m.id) || inService(m.id))
      .map((m) => ({
        id: m.id,
        meta: m,
        service: inService(m.id) ? service.get(m.id).tmux : undefined,
        saved: saved.has(m.id),
        title: names[m.id] || saved.get(m.id) || m.customTitle || m.aiTitle || oneLine(m.firstPrompt || (m.lastUser && m.lastUser.text), 60) || m.id,
      }));
  }

  rebuild() {
    if (this.rebuilding) {
      this.rebuildAgain = true;
      return this.rebuilding;
    }
    const started = Date.now();
    const hadCache = Boolean(this.sessionsCache);
    this.rebuilding = this.inactiveSessions()
      .then((sessions) => {
        this.sessionsCache = sessions;
        if (this.tracker.log) this.tracker.log(`inactive list: ${sessions.length} sessions in ${Date.now() - started} ms`);
        if (hadCache) this.emitter.fire();
        return sessions;
      })
      .catch((err) => {
        if (this.tracker.log) this.tracker.log(`inactive list failed: ${err.message}`);
        throw err;
      })
      .finally(() => {
        this.rebuilding = null;
        if (this.rebuildAgain) {
          this.rebuildAgain = false;
          this.rebuild().catch(() => {});
        }
      });
    return this.rebuilding;
  }

  sessionItem(s, archived, state = this.store.readState()) {
    const favorite = Boolean((state.favorites || {})[s.id]);
    const item = new vscode.TreeItem(`${favorite ? '★' : '☆'} ${s.title}`);
    item.id = `${archived ? 'archived' : 'session'}:${s.id}`;
    const kind = s.service ? 'serviceSession' : archived ? 'archivedSession' : s.saved ? 'savedTab' : 'session';
    item.contextValue = `${kind}${favorite ? '.fav' : ''}`;
    item.iconPath = new vscode.ThemeIcon(s.service ? 'terminal-tmux' : archived ? 'archive' : s.saved ? 'bookmark' : 'comment-discussion');
    const lock = ((state.sync || {}).locks || {})[s.id];
    const locked = lock && Date.now() - (lock.heartbeat || 0) < LOCK_TTL_MS ? lock.machine : '';
    item.description = `${locked ? `🔒 ${locked} · ` : ''}${s.service ? `running in ${s.service} · ` : ''}${sessionSummary(s.meta)}`;
    item.tooltipRows = [['Folder', s.meta.cwd], ['Locked by', locked], ['Running', s.service ? `in the service tmux session ${s.service}; ▶ attaches a tab to it` : '']];
    item.session = s;
    item.data = { tab: { name: s.title, sessionId: s.id, cwd: s.meta.cwd } };
    item.command = { command: 'claudeSessions.openSessionFile', title: 'Open session file', arguments: [item] };
    return item;
  }

  async getChildren(e) {
    if (this.mode === 'active') {
      if (this.ready) await this.ready;
      if (!e) return this.activeChildren();
      if (e.data.terminals) return Promise.all(e.data.terminals.map((t) => this.activeTabItem(t, true)));
      return [];
    }
    if (e && e.data.kind === 'archiveFolder') {
      const state = this.store.readState();
      return this.archive.map((s) => this.sessionItem(s, true, state));
    }
    if (e) return [];
    let sessions = this.sessionsCache;
    if (this.needsFull || !sessions) {
      this.needsFull = false;
      if (sessions) this.rebuild().catch(() => {});
      else sessions = await this.rebuild();
    }
    const state = this.store.readState();
    const archived = state.archived || {};
    const favorites = state.favorites || {};
    const isFavorite = (id) => Boolean(favorites[id]);
    if (this.filter) {
      const hits = await searchSessions(sessions, this.filter);
      if (this.onSearched) this.onSearched(hits.length);
      return hits.map((s) => this.sessionItem(s, Boolean(archived[s.id]), state));
    }
    const inactive = sortSessions(sessions.filter((s) => !archived[s.id]), isFavorite);
    this.archive = sortSessions(sessions.filter((s) => archived[s.id]), isFavorite);
    const folder = new vscode.TreeItem(`archive (${this.archive.length})`, vscode.TreeItemCollapsibleState.Collapsed);
    folder.id = 'archive-folder';
    folder.contextValue = 'archiveFolder';
    folder.iconPath = new vscode.ThemeIcon('archive');
    folder.data = { kind: 'archiveFolder' };
    return inactive.map((s) => this.sessionItem(s, false, state)).concat([folder]);
  }
}

const ONLINE_MS = 5 * 60 * 1000;
const clock = (at) => new Date(at).toTimeString().slice(0, 5);

function remoteSessionState(s, snapshot) {
  const uploaded = snapshot.uploaded[s.id];
  const local = snapshot.local.get(s.id);
  const requested = snapshot.outgoing.some((r) => r.sessionId === s.id);
  const here = local !== undefined && (!uploaded || local >= uploaded.mtimeSec);
  return { uploaded, here, requested, stale: local !== undefined && !here };
}

class RemoteProvider {
  constructor(notifications) {
    this.notifications = notifications;
    this.snapshot = null;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }

  refresh() {
    if (this.fireTimer) return;
    this.fireTimer = setTimeout(() => {
      this.fireTimer = null;
      this.emitter.fire();
    }, 50);
  }

  getTreeItem(e) {
    return e;
  }

  machineItem(m, now) {
    const online = now - Date.parse(m.lastSeen) < ONLINE_MS;
    const item = new vscode.TreeItem(m.name, m.self ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
    item.id = `machine:${m.id}`;
    item.contextValue = m.self ? 'remoteMachine.self' : 'remoteMachine';
    item.iconPath = new vscode.ThemeIcon(m.self ? 'device-desktop' : online ? 'vm-active' : 'vm-outline');
    const synced = m.lastSync ? `synced ${timeAgo(m.lastSync)}` : 'never synced';
    item.description = `${synced} · ${m.self ? 'this machine' : online ? 'online' : `seen ${timeAgo(m.lastSeen)}`}`;
    item.tooltip = `${m.name}${m.self ? ' (this machine)' : ''}\nLast seen: ${new Date(m.lastSeen).toLocaleString()}\nLast full sync: ${m.lastSync ? new Date(m.lastSync).toLocaleString() : 'never'}\nId: ${m.id}`;
    item.data = { kind: 'machine', machine: m };
    return item;
  }

  sessionItem(s, m) {
    const snap = this.snapshot;
    const st = remoteSessionState(s, snap);
    const byName = (id) => (snap.machines.find((x) => x.id === id) || {}).name || id;
    const item = new vscode.TreeItem(`${this.isFavorite(s) ? '★' : '☆'} ${s.name}`);
    item.id = `remote:${m.id}:${s.id}`;
    const synced = st.uploaded ? `synced ${timeAgo(new Date(st.uploaded.mtimeSec * 1000).toISOString())}` : st.requested ? 'not synced · requested' : 'not synced';
    item.description = s.lastActivity ? `last ${timeAgo(s.lastActivity)} · ${synced}` : synced;
    item.iconPath = new vscode.ThemeIcon(st.here ? 'check' : st.requested ? 'loading~spin' : st.uploaded ? 'cloud' : 'cloud-upload');
    item.contextValue = m.self ? 'remoteOwn' : st.here ? 'remoteSession.here' : 'remoteSession';
    item.tooltip = [
      s.name,
      `Machine: ${m.name}${s.running ? ' (running there)' : ''}`,
      s.lastActivity ? `Last activity: ${new Date(s.lastActivity).toLocaleString()}` : '',
      st.uploaded ? `Last synced: ${new Date(st.uploaded.mtimeSec * 1000).toLocaleString()}${st.uploaded.by ? ` by ${byName(st.uploaded.by)}` : ''}` : 'Not synced to Nextcloud yet',
      `On this machine: ${st.here ? 'yes, up to date' : st.stale ? 'older copy' : 'no'}`,
      st.requested ? 'Requested; arrives once that machine uploads it' : '',
    ].filter(Boolean).join('\n');
    item.data = { kind: 'remoteSession', remote: { id: s.id, name: s.name, machine: m.id, machineName: m.name, ...st } };
    return item;
  }

  isFavorite(s) {
    return this.notifications.isFavorite(s.id) || Boolean(s.favorite);
  }

  getChildren(e) {
    const snap = this.snapshot;
    if (!snap) return [];
    if (!e) return snap.machines.map((m) => this.machineItem(m, Date.now()));
    if (e.data.kind !== 'machine') return [];
    const m = e.data.machine;
    const listed = new Map((m.sessions || []).map((s) => [s.id, s]));
    for (const [id, u] of Object.entries(snap.uploaded)) {
      if (u.by === m.id && !listed.has(id)) listed.set(id, { id, name: snap.names[id] || id, lastActivity: new Date(u.mtimeSec * 1000).toISOString() });
    }
    const sessions = [...listed.values()].map((s) => ({ ...s, title: s.name || s.id, meta: { lastActivity: s.lastActivity || 0 } }));
    return sortSessions(sessions, (id) => this.isFavorite(listed.get(id))).map((s) => this.sessionItem(s, m));
  }
}

class BackupsProvider {
  constructor(store) {
    this.store = store;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }

  file() {
    return backupsFile(this.store.file());
  }

  refresh() {
    this.emitter.fire();
  }

  getTreeItem(e) {
    return e;
  }

  backupItem(b) {
    const d = new Date(b.at);
    const splits = splitsOf(b.tabs);
    const item = new vscode.TreeItem(`${d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' })} ${clock(b.at)}`, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `backup:${b.at}`;
    item.contextValue = 'backup';
    item.iconPath = new vscode.ThemeIcon('history');
    item.description = [`${b.tabs.length} tabs · ${splits.length} splits`, b.label].filter(Boolean).join(' · ');
    item.tooltip = `${d.toLocaleString()}\n${splits.map((g) => g.map((t) => t.name).join(' | ')).join('\n')}`;
    item.data = { kind: 'backup', backup: b };
    return item;
  }

  tabItem(t, parent) {
    const item = new vscode.TreeItem(t.name);
    item.id = `${parent}:${t.sessionId}`;
    item.iconPath = new vscode.ThemeIcon('terminal');
    item.description = t.sessionId.slice(0, 8);
    item.data = { kind: 'backupTab', tab: t };
    return item;
  }

  getChildren(e) {
    if (!e) return readBackups(this.file()).slice().reverse().map((b) => this.backupItem(b));
    if (e.data.kind === 'backup') {
      return splitsOf(e.data.backup.tabs).map((g, i) => {
        if (g.length === 1) return this.tabItem(g[0], e.id);
        const item = new vscode.TreeItem('split', vscode.TreeItemCollapsibleState.Expanded);
        item.id = `${e.id}:split:${i}`;
        item.iconPath = new vscode.ThemeIcon('split-horizontal');
        item.data = { kind: 'backupSplit', tabs: g };
        return item;
      });
    }
    if (e.data.kind === 'backupSplit') return e.data.tabs.map((t) => this.tabItem(t, e.id));
    return [];
  }
}

const REMOTE_WEB = path.join(__dirname, 'remote', 'web');
const REMOTE_TOKEN_SECRET = 'claudeSessions.remote.token';

function remoteSocketOrigin(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'ws:' || u.protocol === 'wss:' ? `${u.protocol}//${u.host}` : null;
  } catch {
    return null;
  }
}

function remotePageUrl(url) {
  const origin = remoteSocketOrigin(url);
  return origin ? `${origin.replace(/^ws/, 'http')}/` : null;
}

function peerSocketSource(url) {
  try {
    const u = new URL(String(url || ''));
    const labels = u.hostname.split('.');
    if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || labels.length < 3) return null;
    return `${u.protocol}//*.${labels.slice(1).join('.')}:*`;
  } catch {
    return null;
  }
}

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function remotePage(webview, wsUrl) {
  const origin = remoteSocketOrigin(wsUrl);
  const csp = `default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; connect-src ${origin ? [origin, peerSocketSource(wsUrl)].filter(Boolean).join(' ') : "'none'"}`;
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const plain = (text) => `<!DOCTYPE html><html><head><meta charset="utf-8">${cspMeta}</head><body><p>${text}</p></body></html>`;
  if (!origin) return plain('Set <code>claudeSessions.remote.url</code> to the WebSocket address of your remote service (for example <code>ws://your-machine.example:39180/ws</code>), then open this panel again.');
  let html;
  try {
    html = fs.readFileSync(path.join(REMOTE_WEB, 'index.html'), 'utf8');
  } catch {
    return plain('The remote web app is missing from this build.');
  }
  const root = vscode.Uri.file(REMOTE_WEB);
  const asset = (rel) => webview.asWebviewUri(vscode.Uri.joinPath(root, ...rel.replace(/^\.\//, '').split('/'))).toString();
  if (!/vscode-bridge\.js/.test(html)) html = html.replace(/<script\b/i, '<script src="vscode-bridge.js"></script><script');
  return html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/gi, '')
    .replace(/<link rel="manifest"[^>]*>\s*/gi, '')
    .replace(/\b(src|href)="(?!(?:[a-z]+:|\/\/|#))([^"]+)"/g, (m, attr, rel) => `${attr}="${asset(rel)}"`)
    .replace(/<html([^>]*)>/i, (m, attrs) => `<html${attrs} data-ws-url="${escapeAttr(wsUrl)}">`)
    .replace(/<head([^>]*)>/i, (m, attrs) => `<head${attrs}>${cspMeta}`);
}

function activate(context) {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) return;
  const store = new Store(folder.uri.fsPath);
  if (context.globalStorageUri) loadCache(context.globalStorageUri.fsPath);
  store.migrateLegacy();
  const notifications = new Notifications(store);
  const tracker = new Tracker(store, notifications);
  if (store.readState().priorities) store.writeState({ priorities: undefined });
  const activeView = new SessionsProvider('active', store, tracker, notifications);
  const inactiveView = new SessionsProvider('inactive', store, tracker, notifications);
  const remoteView = new RemoteProvider(notifications);
  const activeTree = vscode.window.createTreeView('claudeSessions.active', { treeDataProvider: activeView });
  const inactiveTree = vscode.window.createTreeView('claudeSessions.inactive', { treeDataProvider: inactiveView });
  const remoteTree = vscode.window.createTreeView('claudeSessions.remote', { treeDataProvider: remoteView });
  const backupsView = new BackupsProvider(store);
  vscode.window.createTreeView('claudeSessions.backups', { treeDataProvider: backupsView });
  inactiveView.onSearched = (count) => {
    inactiveTree.message = `Search "${inactiveView.filter}" · ${count} matching sessions`;
  };
  let hub = null;
  const view = {
    refresh: (fast = false, { inactive = !fast } = {}) => {
      activeView.refresh(fast);
      if (inactive) inactiveView.refresh(fast);
      remoteView.refresh();
      if (hub) hub.requestPush();
    },
    inactiveSessions: () => inactiveView.inactiveSessions(),
  };
  const currentVersion = (context.extension && context.extension.packageJSON.version) || '0.0.0';
  let updating = false;
  let installedVersion = null;
  let activationTimer = null;
  const storageDir = context.globalStorageUri && context.globalStorageUri.fsPath;
  const failedVersion = storageDir ? updater.failedRestart(storageDir, currentVersion) : null;
  const autoActivate = () => settings().get('autoActivateUpdate') !== false;
  const askForReload = (version) => {
    inactiveTree.description = `updated to ${version} · reload to use it`;
    vscode.window.showInformationMessage(`Claude Sessions ${version} is installed. Reload the window to use it; terminals and Claude sessions keep running.`, 'Reload').then((choice) => {
      if (choice === 'Reload') vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  };
  const tryActivate = () => {
    clearTimeout(activationTimer);
    activationTimer = null;
    if (tracker.disposed || !installedVersion) return;
    const decision = updater.activationDecision({
      autoActivate: autoActivate(),
      pendingVersion: installedVersion,
      currentVersion,
      failedVersion,
      busy: {
        command: [...hubCommands.values()].some((e) => e.state === 'queued' || e.state === 'opening'),
        restore: Boolean(tracker.restoring || tracker.scanning || tracker.placing),
        sync: busy > 0,
        picker: pickerOpen,
      },
    });
    if (decision.reason.startsWith('busy')) {
      activationTimer = setTimeout(tryActivate, 30000);
      return;
    }
    if (decision.reason === 'restart did not load it') {
      tracker.log(`the restart to ${installedVersion} kept ${currentVersion} running; not restarting again, reload the window to use it`);
      askForReload(installedVersion);
    }
    if (!decision.activate) return;
    tracker.log(`activating ${installedVersion}: restarting the extension host`);
    if (storageDir) updater.recordRestart(storageDir, installedVersion);
    vscode.commands.executeCommand('workbench.action.restartExtensionHost');
  };
  let lastUpdateCheck = null;
  const extensionId = String((context.extension && context.extension.id) || 'sftmlg.vscode-claude-sessions');
  const extensionDirs = () => [context.extensionPath && path.dirname(context.extensionPath), path.join(os.homedir(), '.vscode', 'extensions')].filter(Boolean);
  const checkForUpdates = async (manual) => {
    if (updating) return null;
    updating = true;
    let installed = null;
    const record = (result, error) => {
      lastUpdateCheck = { at: Date.now(), result, error: error || null };
      if (hub) hub.requestPush();
    };
    try {
      const release = await updater.latestRelease();
      if (!release || !updater.isNewer(release.version, currentVersion)) {
        if (manual) vscode.window.showInformationMessage(`Claude Sessions ${currentVersion} is up to date.`);
        record('up-to-date');
        return null;
      }
      if (release.version === installedVersion) {
        if (manual) vscode.window.showInformationMessage(`Claude Sessions ${release.version} is installed; reload to use it.`);
        record('pending');
        return null;
      }
      if (updater.installedOnDisk(extensionId, release.version, extensionDirs())) {
        tracker.log(`update ${release.version} is already installed on disk; skipping the install`);
      } else if (storageDir && !updater.claimInstall(storageDir, release.version)) {
        tracker.log(`another window is installing ${release.version}; checking again later`);
        record('pending');
        return null;
      } else {
        const file = await updater.downloadRelease(release, context.globalStorageUri.fsPath);
        await updater.withTimeout(Promise.resolve(vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file))), updater.INSTALL_TIMEOUT_MS, 'install');
      }
      installedVersion = release.version;
      installed = release.version;
      record('installed');
      inactiveTree.description = `updated to ${release.version} · ${autoActivate() ? 'activating' : 'reload to use it'}`;
      vscode.commands.executeCommand('setContext', 'claudeSessions.updated', true);
      tracker.log(`updated from ${currentVersion} to ${release.version}`);
      if (hub) hub.requestPush();
      if (autoActivate()) {
        activationTimer = setTimeout(tryActivate, 5000);
      } else {
        askForReload(release.version);
      }
    } catch (err) {
      tracker.log(`update check failed: ${err.message}`);
      record('error', err.message);
      if (manual) vscode.window.showWarningMessage(`Update check failed: ${err.message}`);
    } finally {
      updating = false;
    }
    return installed;
  };
  context.subscriptions.push({ dispose: () => clearTimeout(activationTimer) });

  const SYNC_SECRET = 'claudeSessions.nextcloud';
  let syncTimer = null;
  let syncInterval = null;
  let heartbeatInterval = null;
  let beating = false;
  const awaiting = new Map();
  const triggered = new Map();
  const syncSettings = () => ({
    auto: settings().get('sync.auto') !== false,
    folder: settings().get('sync.folder') || 'Claude Sessions',
    intervalMinutes: Math.max(5, Number(settings().get('sync.intervalMinutes')) || 60),
    checkSeconds: Math.max(30, Number(settings().get('sync.checkSeconds')) || 120),
    recentDays: Math.max(0, Number(settings().get('sync.recentDays')) || 0),
  });
  let busy = 0;
  const setSyncing = (value) => {
    busy = Math.max(0, busy + (value ? 1 : -1));
    if (value ? busy === 1 : busy === 0) vscode.commands.executeCommand('setContext', 'claudeSessions.syncing', value);
  };
  const syncNow = async () => {
    setSyncing(true);
    try {
      await runSync(true);
      await runHeartbeat(true);
    } finally {
      setSyncing(false);
    }
  };
  const storedCredentials = async () => {
    const secret = context.secrets ? await context.secrets.get(SYNC_SECRET) : undefined;
    if (secret) return secret;
    const file = settings().get('sync.credentialsFile');
    if (!file) return undefined;
    const resolved = path.resolve(store.wsPath, file.replace(/^~(?=\/|$)/, require('os').homedir()));
    try {
      return fs.readFileSync(resolved, 'utf8');
    } catch (err) {
      tracker.log(`sync credentials file unreadable: ${resolved}: ${err.message}`);
      return undefined;
    }
  };
  const conflictsShown = new Set();
  const lockElsewhere = async (sessionId) => {
    const stored = await storedCredentials();
    if (stored) {
      try {
        const live = await withTimeout(readLock({ creds: JSON.parse(stored), wsPath: store.wsPath, id: sessionId, folder: syncSettings().folder }), 3000);
        if (live !== undefined) return live;
        tracker.log('lock check timed out');
      } catch (err) {
        tracker.log(`lock check failed: ${err.message}`);
      }
    }
    const cached = ((store.readState().sync || {}).locks || {})[sessionId];
    if (cached && Date.now() - (cached.heartbeat || 0) < LOCK_TTL_MS) return cached;
    return stored ? { machine: 'unknown', unverified: true } : null;
  };
  let attachToService = async () => false;
  tracker.mayResume = (sessionId) => mayResume(sessionId);
  const mayResume = async (sessionId) => {
    const live = [...(await readRunningSessions()).values()].find((r) => r.sessionId === sessionId);
    if (live) {
      const open = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === sessionId);
      if (open) open.show(false);
      else if (await attachToService(sessionId)) return false;
      else vscode.window.showInformationMessage(`This session already runs in another process${live.cwd ? ` (${live.cwd})` : ''}; it is not started a second time. Use that process, or open it read-only in Remote sessions.`);
      return false;
    }
    const lock = await lockElsewhere(sessionId);
    if (!lock) return true;
    const choice = await vscode.window.showWarningMessage(
      lock.unverified
        ? 'Nextcloud did not answer, so it is unknown whether another machine works on this session right now.'
        : `This session is locked by ${lock.machine} (last seen ${timeAgo(new Date(lock.heartbeat).toISOString())}).`,
      { modal: true, detail: 'The lock holder keeps precedence: while its lock is alive, what happens here is not uploaded to Nextcloud and the next download does not include it.' },
      'Resume here anyway'
    );
    return choice === 'Resume here anyway';
  };
  let currentSync = null;
  const runSync = async (manual, options = {}) => {
    if (currentSync && !manual) return null;
    while (currentSync) await currentSync;
    currentSync = syncOnce(manual, options).finally(() => {
      currentSync = null;
    });
    return currentSync;
  };
  const syncOnce = async (manual, { quiet = false } = {}) => {
    const stored = await storedCredentials();
    if (!stored) {
      if (manual) vscode.window.showInformationMessage('Connect Nextcloud first (Claude Sessions: Connect Nextcloud).');
      return null;
    }
    if (!manual && !syncSettings().auto) return null;
    setSyncing(true);
    try {
      const running = new Set([...(await readRunningSessions()).values()].map((r) => r.sessionId));
      const result = await syncFavorites({ creds: JSON.parse(stored), wsPath: store.wsPath, stateFile: store.file(), folder: syncSettings().folder, running, recentDays: syncSettings().recentDays });
      const summary = `${result.favorites} favorites · ${result.downloaded.length} down · ${result.uploaded.length} up${result.recent.uploaded.length ? ` · ${result.recent.uploaded.length} recent up` : ''}${result.recent.pruned.length ? ` · ${result.recent.pruned.length} recent removed` : ''}${result.skippedRunning.length ? ` · ${result.skippedRunning.length} running here, kept` : ''}${result.deferredRunning.length ? ` · ${result.deferredRunning.length} running here, upload deferred` : ''}${result.conflicts.length ? ` · ${result.conflicts.length} locked elsewhere` : ''}${result.forked.length ? ` · ${result.forked.length} forked` : ''}${result.diverged.length ? ` · ${result.diverged.length} diverged, running here` : ''}${result.failed.length ? ` · ${result.failed.length} failed` : ''}`;
      const names = store.readState().names || {};
      for (const f of result.failed.concat(result.recent.failed)) tracker.log(`sync: "${names[f.id] || f.id}" not synced: ${f.error}`);
      if (result.failed.length && manual) vscode.window.showWarningMessage(`Nextcloud sync: ${result.failed.map((f) => `"${names[f.id] || f.id}"`).join(', ')} could not be synced; the others were. Details in the output channel Claude Sessions.`);
      for (const f of result.forked) {
        vscode.window.showInformationMessage(`"${f.name}" holds what this machine wrote while "${names[f.id] || f.id}" grew apart on ${f.machine}; both sessions are kept and starred.`);
      }
      for (const c of result.conflicts) {
        if (conflictsShown.has(c.id)) continue;
        conflictsShown.add(c.id);
        vscode.window.showWarningMessage(`"${names[c.id] || c.id}" runs here but is locked by ${c.machine}; this machine does not upload it until that lock ends.`);
      }
      tracker.log(`sync: ${summary}`);
      inactiveTree.description = `synced ${new Date().toTimeString().slice(0, 5)}${result.failed.length ? ` · ${result.failed.length} failed` : ''}`;
      if (manual && !quiet) vscode.window.showInformationMessage(`Nextcloud sync: ${summary}.`);
      for (const id of result.downloaded) {
        if (!awaiting.has(id)) continue;
        const from = awaiting.get(id);
        awaiting.delete(id);
        const name = names[id] || id;
        vscode.window.showInformationMessage(`"${name}" from ${from} is on this machine now.`, 'Resume').then((choice) => {
          if (choice === 'Resume') vscode.commands.executeCommand('claudeSessions.resume', { data: { tab: { name, sessionId: id, cwd: store.wsPath } } });
        });
      }
      view.refresh();
      return result;
    } catch (err) {
      tracker.log(`sync failed: ${err.message}`);
      inactiveTree.description = 'sync failed';
      if (/already running/.test(err.message) && !manual) return;
      if (manual || /401/.test(err.message)) vscode.window.showWarningMessage(`Nextcloud sync failed: ${err.message}${/401/.test(err.message) ? '. Connect again.' : ''}`);
      return null;
    } finally {
      setSyncing(false);
    }
  };
  const publishedSessions = async () => {
    const [metas, runningMap] = await Promise.all([listRepoSessions(store.wsPath, settings().get('historyDays') || 30), readRunningSessions()]);
    const running = new Set([...runningMap.values()].map((r) => r.sessionId));
    const names = store.readState().names || {};
    const sessions = metas
      .slice()
      .sort((a, b) => Date.parse(b.lastActivity) - Date.parse(a.lastActivity))
      .slice(0, 100)
      .map((m) => ({
        id: m.id,
        name: names[m.id] || m.customTitle || m.aiTitle || oneLine(m.firstPrompt || (m.lastUser && m.lastUser.text), 60) || m.id,
        lastActivity: m.lastActivity,
        running: running.has(m.id),
        favorite: notifications.isFavorite(m.id),
      }));
    return { sessions, running };
  };
  const runHeartbeat = async (manual, { act = true } = {}) => {
    if (beating) return null;
    const stored = await storedCredentials();
    if (!stored) {
      remoteView.snapshot = null;
      remoteTree.message = 'Connect Nextcloud to see your other machines and their sessions.';
      remoteView.refresh();
      return null;
    }
    if (!manual && !syncSettings().auto) return null;
    beating = true;
    let beat;
    let arriving = [];
    try {
      const creds = JSON.parse(stored);
      const { sessions, running } = await publishedSessions();
      beat = await heartbeat({ creds, wsPath: store.wsPath, stateFile: store.file(), folder: syncSettings().folder, name: settings().get('machineName') || undefined, sessions, running });
      if (!(await storedCredentials())) return null;
      const ids = new Set([...beat.machines.flatMap((m) => (m.sessions || []).map((s) => s.id)), ...Object.keys(beat.uploaded)]);
      const local = new Map();
      for (const id of ids) {
        const files = await filesForSession(id).catch(() => []);
        if (files.length) local.set(id, Math.floor(Math.max(...files.map((f) => f.mtimeMs)) / 1000));
      }
      remoteView.snapshot = { ...beat, local, names: store.readState().names || {} };
      remoteTree.message = beat.machines.length > 1 ? undefined : 'No other machine has registered yet. Install the plugin there and connect the same Nextcloud.';
      remoteTree.description = `${beat.name} · checked ${clock(Date.now())}`;
      remoteView.refresh();
      if (beat.renewed.length) tracker.log(`heartbeat: renewed ${beat.renewed.length} locks`);
      if (!act) return beat;
      const favorites = store.readState().favorites || {};
      arriving = Object.keys(favorites).filter((id) => {
        const u = beat.uploaded[id];
        return u && !running.has(id) && (local.get(id) || 0) < u.mtimeSec && triggered.get(id) !== u.mtimeSec;
      });
      if (!beat.incoming.length && !arriving.length) return beat;
      tracker.log(`heartbeat: ${beat.incoming.length} requested by other machines, ${arriving.length} newer in Nextcloud; syncing`);
    } catch (err) {
      tracker.log(`heartbeat failed: ${err.message}`);
      remoteTree.description = 'check failed';
      if (manual) vscode.window.showWarningMessage(`Nextcloud check failed: ${err.message}`);
      return null;
    } finally {
      beating = false;
    }
    const result = await runSync(manual, { quiet: true });
    if (!result) return beat;
    const failed = new Set(result.failed.map((f) => f.id));
    for (const id of arriving) if (!failed.has(id)) triggered.set(id, beat.uploaded[id].mtimeSec);
    const after = await runHeartbeat(manual, { act: false });
    if (!after) return beat;
    const asked = beat.incoming.map((r) => r.sessionId);
    const delivered = asked.filter((id) => after.uploaded[id]);
    const missing = asked.filter((id) => !after.uploaded[id] && !remoteView.snapshot.local.has(id));
    for (const id of missing) tracker.log(`heartbeat: request for ${id} dropped, the session is not on this machine`);
    const done = delivered.concat(missing);
    if (done.length) {
      await closeRequests({ creds: JSON.parse(stored), wsPath: store.wsPath, ids: done, folder: syncSettings().folder }).catch((err) => tracker.log(`closing requests failed: ${err.message}`));
      tracker.log(`heartbeat: ${delivered.length} requested sessions delivered`);
    }
    return after;
  };
  const loadRemote = async (item) => {
    const s = item && item.data && item.data.remote;
    if (!s) return;
    const tab = { name: s.name, sessionId: s.id, cwd: store.wsPath };
    if (s.here) return vscode.commands.executeCommand('claudeSessions.resume', { data: { tab } });
    const stored = await storedCredentials();
    if (!stored) return vscode.window.showInformationMessage('Connect Nextcloud first (Claude Sessions: Connect Nextcloud).');
    const state = store.readState();
    if (!(state.names || {})[s.id]) store.writeState({ names: { ...(state.names || {}), [s.id]: s.name } });
    if (s.uploaded && s.uploaded.recent) {
      try {
        await loadRecent({ creds: JSON.parse(stored), wsPath: store.wsPath, stateFile: store.file(), id: s.id, owner: s.machine, name: s.name, folder: syncSettings().folder });
      } catch (err) {
        tracker.log(`loading ${s.id} from ${s.machineName} failed: ${err.message}`);
        return vscode.window.showWarningMessage(`"${s.name}" was not loaded: ${err.message}`);
      }
      notifications.onChange.fire();
      vscode.window.showInformationMessage(`"${s.name}" from ${s.machineName} is on this machine now and starred, so both machines keep it in sync.`, 'Resume').then((choice) => {
        if (choice === 'Resume') vscode.commands.executeCommand('claudeSessions.resume', { data: { tab } });
      });
      await runSync(true, { quiet: true });
      return runHeartbeat(true, { act: false });
    }
    awaiting.set(s.id, s.machineName);
    if (s.uploaded) {
      notifications.setFavorite(s.id, true);
      const result = await runSync(true, { quiet: true });
      if (!result || !result.downloaded.includes(s.id)) {
        awaiting.delete(s.id);
        vscode.window.showWarningMessage(`"${s.name}" was not downloaded${result ? '' : ' because the sync failed'}; details in the output channel Claude Sessions.`);
      }
    } else {
      try {
        await requestSession({ creds: JSON.parse(stored), wsPath: store.wsPath, stateFile: store.file(), id: s.id, from: s.machine, name: s.name, folder: syncSettings().folder });
      } catch (err) {
        awaiting.delete(s.id);
        tracker.log(`request for ${s.id} failed: ${err.message}`);
        return vscode.window.showWarningMessage(`Requesting "${s.name}" failed: ${err.message}`);
      }
      notifications.onChange.fire();
      await runSync(true, { quiet: true });
      vscode.window.showInformationMessage(`Requested "${s.name}" from ${s.machineName}. It arrives here once ${s.machineName} uploads it; that machine checks every ${Math.round(syncSettings().checkSeconds / 60)} minutes while VS Code runs there.`);
    }
    await runHeartbeat(true, { act: false });
  };
  const renameMachine = async (current) => {
    const name = await vscode.window.showInputBox({
      prompt: 'Name of this machine, as your other machines see it in Remote',
      value: settings().get('machineName') || current || '',
      ignoreFocusOut: true,
    });
    if (name === undefined) return false;
    const trimmed = name.trim() || current;
    if (trimmed) await settings().update('machineName', trimmed, vscode.ConfigurationTarget.Global);
    await runHeartbeat(true, { act: false });
    return true;
  };
  const askMachineName = async (current) => {
    if (settings().get('machineName')) return;
    const flag = path.join(context.globalStorageUri ? context.globalStorageUri.fsPath : require('os').tmpdir(), 'machine-name-asked');
    try {
      fs.mkdirSync(path.dirname(flag), { recursive: true });
      if (fs.existsSync(flag) && Date.now() - fs.statSync(flag).mtimeMs < 10 * 60 * 1000) return;
      fs.writeFileSync(flag, String(process.pid));
    } catch (err) {
      tracker.log(`machine name prompt flag: ${err.message}`);
    }
    if (!(await renameMachine(current))) await settings().update('machineName', current, vscode.ConfigurationTarget.Global);
  };
  const scheduleSync = () => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => runSync(false), 5000);
  };
  const connectNextcloud = async () => {
    const server = normalizeServer(
      await vscode.window.showInputBox({ prompt: 'Nextcloud address', value: settings().get('sync.server') || 'https://', ignoreFocusOut: true })
    );
    if (!server || server === 'https:') return;
    try {
      const { login, poll } = await startLogin(server);
      await vscode.env.openExternal(vscode.Uri.parse(login));
      const creds = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Sign in to Nextcloud in the browser, then grant access…', cancellable: true },
        (progress, token) => finishLogin(poll, { cancelled: () => token.isCancellationRequested })
      );
      await context.secrets.store(SYNC_SECRET, JSON.stringify(creds));
      await settings().update('sync.server', creds.server, vscode.ConfigurationTarget.Global);
      vscode.commands.executeCommand('setContext', 'claudeSessions.syncConnected', true);
      tracker.log(`nextcloud connected as ${creds.loginName} on ${creds.server}`);
      await runSync(true);
      const beat = await runHeartbeat(true);
      if (beat) await askMachineName(beat.name);
    } catch (err) {
      vscode.window.showWarningMessage(`Nextcloud connection failed: ${err.message}`);
    }
  };

  const updateBadge = () => {
    const count = notifications.list().length;
    activeTree.badge = count ? { value: count, tooltip: `${count} Claude sessions finished or are waiting for input` } : undefined;
  };

  const renameTerminal = async (t, name) => {
    if (vscode.window.activeTerminal !== t) {
      const shown = new Promise((resolve) => {
        const sub = vscode.window.onDidChangeActiveTerminal((a) => {
          if (a === t) {
            sub.dispose();
            resolve();
          }
        });
        setTimeout(() => {
          sub.dispose();
          resolve();
        }, 1000);
      });
      t.show(false);
      await shown;
    } else {
      t.show(false);
    }
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
  };

  const askName = (value) => vscode.window.showInputBox({ prompt: 'Tab and session name', value: value || '' });

  const resumeInNewTab = (tab) => {
    const cwd = tab.cwd && fs.existsSync(tab.cwd) ? tab.cwd : store.wsPath;
    const t = vscode.window.createTerminal({ name: tab.name, cwd, iconPath: new vscode.ThemeIcon('sparkle') });
    tracker.known.add(t);
    tracker.meta.set(t, { name: tab.name, nameSource: 'user', sessionId: tab.sessionId, cwd, expectedSessionId: tab.sessionId, expectedUntil: Date.now() + 30000 });
    t.show(false);
    t.sendText(`${claudeCommand()} --resume ${tab.sessionId}`);
  };

  const renameSession = async (sessionId, name) => {
    const tabs = store.read();
    if (tabs.some((t) => t.sessionId === sessionId)) store.write(tabs.map((t) => (t.sessionId === sessionId ? { ...t, name } : t)));
    tracker.rememberName(sessionId, name);
    const open = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === sessionId);
    if (open) {
      await renameTerminal(open, name);
      tracker.meta.set(open, { ...tracker.meta.get(open), name, nameSource: 'user' });
    }
    view.refresh();
  };

  const resume = async (tab) => {
    const t = vscode.window.activeTerminal;
    if (settings().get('openIn') === 'newTab' || !t) return resumeInNewTab(tab);
    const [running, children] = await Promise.all([readRunningSessions(), processChildren()]);
    const shellPid = await withTimeout(t.processId, 1000);
    if (!shellPid) return resumeInNewTab(tab);
    const current = findSession(shellPid, children, running);
    const cwd = tab.cwd && fs.existsSync(tab.cwd) ? tab.cwd : store.wsPath;
    if (current && current.sessionId === tab.sessionId) {
      t.show(false);
      return;
    }
    if (current) {
      t.sendText(`/resume ${tab.sessionId}`);
    } else if ((children.get(shellPid) || []).length === 0) {
      t.sendText(`cd ${shellQuote(cwd)} && ${claudeCommand()} --resume ${tab.sessionId}`);
    } else {
      return resumeInNewTab(tab);
    }
    await renameTerminal(t, tab.name);
    tracker.meta.set(t, { name: tab.name, nameSource: 'user', sessionId: tab.sessionId, cwd, expectedSessionId: tab.sessionId, expectedUntil: Date.now() + 30000 });
    tracker.save();
    view.refresh();
  };

  const tabOf = async (item) => {
    if (item && item.data && item.data.tab) return item.data.tab;
    const selected = inactiveTree.selection[0];
    if (selected && selected.data && selected.data.tab) return selected.data.tab;
    tracker.log('a session button arrived without its row; opening the picker');
    const choice = await choose({ allowPlain: false });
    return choice && choice.tab ? choice.tab : null;
  };

  let pickerOpen = false;
  let splitting = Promise.resolve();
  const splitNextTo = (parent) => {
    const run = splitting.then(() => splitOnce(parent));
    splitting = run.catch(() => {});
    return run;
  };

  const splitOnce = async (parent) => {
    tracker.placing++;
    try {
      return await splitInto(parent);
    } finally {
      tracker.placing--;
    }
  };

  const splitInto = async (parent) => {
    if (vscode.window.activeTerminal !== parent) {
      const shown = new Promise((resolve) => {
        const sub = vscode.window.onDidChangeActiveTerminal((a) => {
          if (a === parent) {
            sub.dispose();
            resolve();
          }
        });
        setTimeout(() => {
          sub.dispose();
          resolve();
        }, 1500);
      });
      parent.show(false);
      await shown;
    }
    let t = null;
    if (vscode.window.activeTerminal === parent) {
      const before = new Set(vscode.window.terminals);
      await vscode.commands.executeCommand('workbench.action.terminal.split');
      for (let i = 0; i < 40 && !t; i++) {
        t = vscode.window.terminals.find((x) => !before.has(x)) || null;
        if (!t) await sleep(50);
      }
    }
    if (!t) t = vscode.window.createTerminal({ cwd: store.wsPath, location: { parentTerminal: parent } });
    tracker.known.add(t);
    tracker.groups = tracker.groups.map((g) => g.filter((x) => x !== t)).filter((g) => g.length);
    const group = tracker.groups.find((g) => g.includes(parent));
    if (group) group.splice(group.indexOf(parent) + 1, 0, t);
    else tracker.groups.push([parent, t]);
    return t;
  };

  const choose = async ({ allowPlain }) => {
    pickerOpen = true;
    const qp = vscode.window.createQuickPick();
    let debounce;
    // Subscribed before show(): a picker dismissed while the list still loads would otherwise never resolve.
    const closed = new Promise((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
    });
    try {
      qp.placeholder = 'Search sessions by name or content, or start a new Claude session';
      qp.matchOnDescription = false;
      qp.busy = true;
      qp.show();
      const load = async () => {
        const sessions = await view.inactiveSessions().catch(() => []);
        const archived = store.readState().archived || {};
        const isFavorite = (id) => notifications.isFavorite(id);
        const fixed = [
          { label: '$(sparkle) New Claude session', alwaysShow: true, choice: { kind: 'newSession' } },
          ...(allowPlain ? [{ label: '$(terminal) New plain terminal', alwaysShow: true, choice: { kind: 'terminal' } }] : []),
        ];
        const toItem = (s, query) => ({
          label: `${isFavorite(s.id) ? '★' : '☆'} ${s.title}`,
          description: `${sessionSummary(s.meta)}${archived[s.id] ? ' · archived' : ''}`,
          detail: query ? matchSnippet(s, query) : undefined,
          alwaysShow: true,
          choice: { kind: 'session', tab: { name: s.title, sessionId: s.id, cwd: s.meta.cwd } },
        });
        let run = 0;
        const render = async (query) => {
          const mine = ++run;
          qp.busy = true;
          const list = query.trim() ? await searchSessions(sessions, query) : pickerOrder(sessions, isFavorite, (id) => Boolean(archived[id]));
          if (mine !== run) return;
          qp.items = [...fixed, { label: query.trim() ? `${list.length} matching sessions` : 'Sessions', kind: vscode.QuickPickItemKind.Separator }, ...list.map((x) => toItem(x, query))];
          qp.busy = false;
        };
        qp.onDidChangeValue((value) => {
          clearTimeout(debounce);
          debounce = setTimeout(() => render(value), 150);
        });
        await render('');
      };
      const picked = await Promise.race([closed, load().then(() => closed)]);
      return picked ? picked.choice : null;
    } finally {
      clearTimeout(debounce);
      qp.dispose();
      pickerOpen = false;
    }
  };


  const applyChoice = async (t, choice) => {
    if (!vscode.window.terminals.includes(t)) return;
    t.show(false);
    if (choice.kind === 'terminal') return;
    if (choice.kind === 'newSession') {
      t.sendText(claudeCommand());
      return;
    }
    const tab = choice.tab;
    if (!(await mayResume(tab.sessionId))) return;
    const cwd = tab.cwd && fs.existsSync(tab.cwd) ? tab.cwd : store.wsPath;
    t.sendText(`cd ${shellQuote(cwd)} && ${claudeCommand()} --resume ${tab.sessionId}`);
    scheduleSync();
    tracker.meta.set(t, { name: tab.name, nameSource: 'user', sessionId: tab.sessionId, cwd, expectedSessionId: tab.sessionId, expectedUntil: Date.now() + 30000 });
    await renameTerminal(t, tab.name);
    tracker.save();
    view.refresh();
  };

  const openFreshThenPick = async (parent) => {
    const choice = await choose({ allowPlain: true });
    if (!choice) return;
    let t;
    if (parent && vscode.window.terminals.includes(parent)) {
      t = await splitNextTo(parent);
    } else {
      t = vscode.window.createTerminal({ cwd: store.wsPath });
      tracker.known.add(t);
      tracker.groups.push([t]);
    }
    view.refresh(true);
    await applyChoice(t, choice);
  };

  const terminalOf = (item) => (item && item.data && item.data.terminal) || vscode.window.activeTerminal;

  const pickIntoExisting = async (t) => {
    const [running, children] = await Promise.all([readRunningSessions(), processChildren()]);
    const pid = await withTimeout(t.processId, 1000).catch(() => undefined);
    const current = pid ? findSession(pid, children, running) : null;
    if (current) {
      if (current.status === 'busy') {
        vscode.window.showWarningMessage('This Claude session is working right now; switch it once it is idle.');
        return;
      }
      const choice = await choose({ allowPlain: false });
      if (!choice || !vscode.window.terminals.includes(t)) return;
      t.show(false);
      if (choice.kind === 'newSession') {
        t.sendText('/clear');
        tracker.meta.set(t, { ...(tracker.meta.get(t) || {}), name: '', nameSource: 'auto', sessionId: null });
        view.refresh();
        return;
      }
      if (choice.tab.sessionId === current.sessionId) return;
      const tab = choice.tab;
      if (!(await mayResume(tab.sessionId))) return;
      t.sendText(`/resume ${tab.sessionId}`);
      scheduleSync();
      await renameTerminal(t, tab.name);
      tracker.meta.set(t, { name: tab.name, nameSource: 'user', sessionId: tab.sessionId, cwd: tab.cwd || current.cwd, expectedSessionId: tab.sessionId, expectedUntil: Date.now() + 30000 });
      tracker.rememberName(tab.sessionId, tab.name);
      tracker.save();
      view.refresh();
      return;
    }
    const idle = pid && (children.get(pid) || []).length === 0;
    if (!idle) {
      vscode.window.showWarningMessage('This terminal is busy; pick a session for a new tab instead.');
      return openFreshThenPick(null);
    }
    const choice = await choose({ allowPlain: false });
    if (choice) await applyChoice(t, choice);
  };


  const setArchived = (sessionId, value) => {
    const archived = { ...(store.readState().archived || {}) };
    if (value) archived[sessionId] = true;
    else delete archived[sessionId];
    store.writeState({ archived });
    view.refresh(true, { inactive: true });
  };

  let remotePanel = null;
  const remoteUrl = () => String(settings().get('remote.url') || '').trim();
  const remoteTokenKey = (origin) => {
    const own = remoteSocketOrigin(origin) || remoteSocketOrigin(remoteUrl());
    return own ? `${REMOTE_TOKEN_SECRET}:${own}` : null;
  };
  const renderRemote = () => {
    if (remotePanel) remotePanel.webview.html = remotePage(remotePanel.webview, remoteUrl());
  };
  const remoteTmux = () => ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((f) => fs.existsSync(f)) || 'tmux';
  const remoteSocket = () => String(settings().get('remote.tmuxSocket') || 'ccremote');
  const listServiceSessions = () =>
    new Promise((resolve) => {
      execFile(remoteTmux(), ['-u', '-L', remoteSocket(), 'list-sessions', '-F', '#{session_name}'], { timeout: 3000 }, (err, out) => {
        resolve(err ? [] : String(out).split('\n').filter((n) => /^cc-[a-z0-9-]{1,40}$/.test(n)));
      });
    });
  const attachedTerminal = (name) =>
    vscode.window.terminals.find((t) => {
      const o = t.creationOptions || {};
      return o.shellPath === remoteTmux() && Array.isArray(o.shellArgs) && o.shellArgs[o.shellArgs.length - 1] === `=${name}` && o.shellArgs.includes(remoteSocket());
    });
  const serviceSessions = async () => {
    const panes = await new Promise((resolve) => execFile(remoteTmux(), ['-u', '-L', remoteSocket(), 'list-panes', '-a', '-F', '#{session_name} #{pane_pid}'], { timeout: 3000 }, (err, out) => resolve(err ? '' : String(out))));
    const [running, children] = await Promise.all([readRunningSessions(), processChildren()]);
    const bySession = new Map();
    for (const [name, pid] of panes.split('\n').filter(Boolean).map((l) => l.split(' '))) {
      if (!/^cc-[a-z0-9-]{1,40}$/.test(name)) continue;
      const s = findSession(Number(pid), children, running);
      if (s && s.sessionId) bySession.set(s.sessionId, { tmux: name, attached: Boolean(attachedTerminal(name)) });
    }
    return bySession;
  };
  inactiveView.serviceSessions = serviceSessions;
  const runServiceTmux = (args, input) =>
    new Promise((resolve, reject) => {
      const child = execFile(remoteTmux(), ['-u', '-L', remoteSocket(), ...args], { timeout: 10000 }, (err, out) => (err ? reject(err) : resolve(String(out))));
      if (input !== undefined) child.stdin.end(input);
    });
  const endServiceSession = async (sessionId) => {
    const s = (await serviceSessions()).get(sessionId);
    if (s) execFile(remoteTmux(), ['-u', '-L', remoteSocket(), 'kill-session', '-t', `=${s.tmux}`], () => {});
  };
  const endTimeouts = () => ({ exitMs: settings().get('endSession.exitWaitMs') ?? 15000, termMs: settings().get('endSession.termWaitMs') ?? 10000 });
  const ensureProcessEnded = async (sessionId, pid) => {
    if (!pid) return;
    const result = await endSession(sessionId, { ...endTimeouts(), pids: [pid] });
    if (result.how === 'not-running') return;
    tracker.log(`tab closed: session ${sessionId} ${result.ended ? `ended (${result.how})` : `still running, pids ${result.pids.join(',')}`}`);
    if (result.ended && inService()) endServiceSession(sessionId);
  };
  const attachService = (name, title) => {
    const open = attachedTerminal(name);
    if (open) {
      open.show();
      return open;
    }
    const t = vscode.window.createTerminal({ name: title || name, shellPath: remoteTmux(), shellArgs: ['-u', '-L', remoteSocket(), 'attach', '-t', `=${name}`], iconPath: new vscode.ThemeIcon('remote') });
    t.show();
    view.refresh();
    return t;
  };
  const sessionTitle = async (sessionId) => {
    const named = (store.readState().names || {})[sessionId];
    if (named) return named;
    const meta = await metaForSession(sessionId).catch(() => null);
    return (meta && (meta.customTitle || meta.aiTitle)) || undefined;
  };
  attachToService = async (sessionId) => {
    const s = (await serviceSessions()).get(sessionId);
    if (!s) return false;
    attachService(s.tmux, await sessionTitle(sessionId));
    return true;
  };
  const backupNow = () => {
    try {
      const entry = takeBackup(backupsView.file(), tracker.namedLiveTabs());
      if (entry) {
        tracker.log(`backup: ${entry.tabs.length} tabs`);
        backupsView.refresh();
      }
      return entry;
    } catch (err) {
      tracker.log(`backup failed: ${err.message}`);
      return null;
    }
  };
  const restoreBackup = async (backup) => {
    await activeView.ready;
    const [running, service] = await Promise.all([readRunningSessions(), inService() ? serviceSessions() : new Map()]);
    const live = new Set([...running.values()].map((r) => r.sessionId));
    const openHere = new Set(tracker.liveTerminals().map((t) => (tracker.meta.get(t) || {}).sessionId).filter(Boolean));
    const tabs = [];
    const elsewhere = [];
    let already = 0;
    for (const t of backup.tabs) {
      if (openHere.has(t.sessionId)) already++;
      else if (live.has(t.sessionId)) {
        if (service.has(t.sessionId)) tabs.push(t);
        else elsewhere.push(t.name);
      } else if (await mayResume(t.sessionId)) tabs.push(t);
    }
    if (tabs.length) await tracker.openTabs(tabs);
    const notes = [`Restored ${tabs.length} of ${backup.tabs.length} tabs from the backup of ${new Date(backup.at).toLocaleString()}.`];
    if (already) notes.push(`${already} were already open.`);
    if (elsewhere.length) notes.push(`Running in another process, not started twice: ${elsewhere.join(', ')}.`);
    vscode.window.showInformationMessage(notes.join(' '));
  };
  const attachRemote = async () => {
    const [names, service] = await Promise.all([listServiceSessions(), serviceSessions()]);
    if (!names.length) {
      vscode.window.showInformationMessage('No service sessions run on this machine. From another machine use Open remote sessions.');
      return undefined;
    }
    const titleOf = new Map(await Promise.all([...service].map(async ([id, s]) => [s.tmux, await sessionTitle(id)])));
    const items = names.map((n) => ({ label: titleOf.get(n) || n, description: titleOf.get(n) ? n : undefined, tmux: n }));
    const pick = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { placeHolder: 'Attach to a service session in a terminal tab' });
    if (!pick) return undefined;
    return attachService(pick.tmux, titleOf.get(pick.tmux));
  };
  const openRemoteInBrowser = () => {
    const page = remotePageUrl(remoteUrl());
    if (!page) return openRemote();
    return vscode.env.openExternal(vscode.Uri.parse(page));
  };
  const openRemote = () => {
    if (remotePanel) {
      remotePanel.reveal();
      return remotePanel;
    }
    if (!remoteUrl()) {
      Promise.resolve(vscode.window.showInformationMessage('Set claudeSessions.remote.url to the WebSocket address of your remote service first.', 'Open settings')).then((choice) => {
        if (choice === 'Open settings') vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessions.remote.url');
      });
    }
    remotePanel = vscode.window.createWebviewPanel('claudeSessions.remotePanel', 'Remote sessions', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.file(REMOTE_WEB)] });
    renderRemote();
    remotePanel.webview.onDidReceiveMessage(async (m) => {
      if (!m || typeof m !== 'object' || !m.id || !remotePanel) return;
      const reply = (fields) => remotePanel && remotePanel.webview.postMessage({ t: 'reply', id: m.id, ...fields });
      try {
        const key = remoteTokenKey(m.origin);
        if (m.t === 'getToken') return reply({ value: (key && context.secrets && (await context.secrets.get(key))) || null });
        if (m.t === 'setToken') {
          if (!context.secrets) return reply({ error: 'no secret storage' });
          if (!key) return reply({ error: 'claudeSessions.remote.url is not a valid address' });
          if (typeof m.token === 'string' && m.token) await context.secrets.store(key, m.token);
          else await context.secrets.delete(key);
          return reply({ value: true });
        }
        return reply({ error: `unknown request ${m.t}` });
      } catch (err) {
        return reply({ error: err.message });
      }
    });
    remotePanel.onDidDispose(() => {
      remotePanel = null;
    });
    return remotePanel;
  };

  const minuteTimer = setInterval(() => view.refresh(true, { inactive: true }), 60000);
  updateBadge();

  const log = vscode.window.createOutputChannel('Claude Sessions');
  tracker.log = (line) => log.appendLine(`${new Date().toISOString()} ${line}`);
  const stateDb = context.storageUri ? path.join(path.dirname(context.storageUri.fsPath), 'state.vscdb') : null;
  const sizesOf = (groups) => JSON.stringify(groups.map((g) => g.length));
  const scan = async (reason) => {
    await tracker.scanLayout();
    log.appendLine(`${new Date().toISOString()} layout scan (${reason}): ${sizesOf(tracker.groups)}`);
    view.refresh(true);
  };

  const QUIET_MS = 1500;
  const opened = new Set();
  let placeTimer = null;
  const settleLayout = () => {
    clearTimeout(placeTimer);
    placeTimer = setTimeout(async () => {
      if (!tracker.ready) return;
      if (tracker.restoring || tracker.scanning || tracker.placing || pickerOpen || !vscode.window.state.focused) return settleLayout();
      const pending = [...opened].filter((t) => vscode.window.terminals.includes(t) && !tracker.known.has(t));
      opened.clear();
      if (!pending.length || settings().get('autoCaptureLayout') === false) return;
      if (pending.length === 1) await tracker.placeNewTerminal(pending[0]);
      else await scan(`${pending.length} terminals opened`);
    }, QUIET_MS);
  };
  const placeOpened = (t) => {
    opened.add(t);
    settleLayout();
  };

  let timer = null;
  const startTimer = () => {
    clearInterval(timer);
    timer = setInterval(() => tracker.poll(), Math.max(1, settings().get('pollSeconds') || 5) * 1000);
  };
  startTimer();

  context.subscriptions.push(
    log,
    activeTree,
    inactiveTree,
    activeTree.onDidChangeSelection((e) => {
      const item = e.selection[0];
      if (item && item.data && item.data.terminal) return;
      tracker.setTerminalFocus(false);
    }),
    inactiveTree.onDidChangeSelection(() => tracker.setTerminalFocus(false)),
    vscode.window.onDidChangeTextEditorSelection(() => tracker.setTerminalFocus(false)),
    vscode.window.onDidChangeActiveTextEditor((e) => e && tracker.setTerminalFocus(false)),
    tracker.onFocusChange.event(() => activeView.refresh(true)),
    notifications.onChange.event(() => {
      view.refresh(true);
      updateBadge();
    }),
    vscode.commands.registerCommand('claudeSessions.archive', (item) => setArchived(item.data.tab.sessionId, true)),
    vscode.commands.registerCommand('claudeSessions.unarchive', (item) => setArchived(item.data.tab.sessionId, false)),
    vscode.commands.registerCommand('claudeSessions.favorite', (item) => {
      const id = item.data.tab && item.data.tab.sessionId;
      if (id) notifications.setFavorite(id, true);
      inactiveView.refresh(true);
      scheduleSync();
    }),
    vscode.commands.registerCommand('claudeSessions.unfavorite', (item) => {
      const id = item.data.tab && item.data.tab.sessionId;
      if (id) notifications.setFavorite(id, false);
      inactiveView.refresh(true);
      scheduleSync();
    }),
    vscode.commands.registerCommand('claudeSessions.connectNextcloud', () => connectNextcloud()),
    vscode.commands.registerCommand('claudeSessions.syncNow', () => syncNow()),
    vscode.commands.registerCommand('claudeSessions.syncRunning', () => vscode.window.showInformationMessage('Sync running.')),
    vscode.commands.registerCommand('claudeSessions.loadRemote', (item) => loadRemote(item)),
    vscode.commands.registerCommand('claudeSessions.renameMachine', () => renameMachine(remoteView.snapshot && remoteView.snapshot.name)),
    vscode.commands.registerCommand('claudeSessions.openRemote', () => openRemote()),
    vscode.commands.registerCommand('claudeSessions.attachRemote', () => attachRemote()),
    vscode.commands.registerCommand('claudeSessions.openRemoteInBrowser', () => openRemoteInBrowser()),
    vscode.commands.registerCommand('claudeSessions.disconnectNextcloud', async () => {
      await context.secrets.delete(SYNC_SECRET);
      if (settings().get('sync.credentialsFile')) await settings().update('sync.credentialsFile', undefined, vscode.ConfigurationTarget.Global);
      clearTimeout(syncTimer);
      vscode.commands.executeCommand('setContext', 'claudeSessions.syncConnected', false);
      remoteView.snapshot = null;
      remoteTree.description = undefined;
      remoteTree.message = 'Connect Nextcloud to see your other machines and their sessions.';
      remoteView.refresh();
      vscode.window.showInformationMessage('Nextcloud disconnected. Session files on this machine and in Nextcloud stay as they are.');
    }),
    vscode.commands.registerCommand('claudeSessions.closeTab', (item) => item.data.terminal && item.data.terminal.dispose()),
    vscode.commands.registerCommand('claudeSessions.deleteSession', async (item) => {
      const tab = item.data.tab;
      if (!tab || !tab.sessionId) return;
      const { files, dirs } = await sessionPaths(tab.sessionId);
      if (!files.length) {
        vscode.window.showWarningMessage(`No session files found for ${tab.name}.`);
        return;
      }
      const meta = await metaForSession(tab.sessionId);
      const open = item.data.terminal;
      const answer = await vscode.window.showWarningMessage(
        `Delete the session "${tab.name}" completely?`,
        {
          modal: true,
          detail: [
            meta ? sessionSummary(meta) : '',
            `${files.length} session file(s)${dirs.length ? ` and ${dirs.length} folder(s)` : ''} go to the system Trash.`,
            open ? 'Its tab is closed first.' : '',
          ].filter(Boolean).join('\n'),
        },
        'Delete'
      );
      if (answer !== 'Delete') return;
      if (open) {
        open.dispose();
        for (let i = 0; i < 50; i++) {
          const running = [...(await readRunningSessions()).values()].some((r) => r.sessionId === tab.sessionId);
          if (!running) break;
          await sleep(100);
        }
      }
      if ([...(await readRunningSessions()).values()].some((r) => r.sessionId === tab.sessionId)) {
        vscode.window.showWarningMessage(`${tab.name} is still running in another window; nothing was deleted.`);
        return;
      }
      for (const p of [...files, ...dirs]) {
        await vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true });
      }
      const state = store.readState();
      const drop = (map) => {
        const next = { ...(map || {}) };
        delete next[tab.sessionId];
        return next;
      };
      store.writeState({
        names: drop(state.names),
        favorites: drop(state.favorites),
        archived: drop(state.archived),
        tabs: (state.tabs || []).filter((t) => t.sessionId !== tab.sessionId),
        notifications: (state.notifications || []).filter((n) => n.sessionId !== tab.sessionId),
      });
      tracker.log(`deleted session ${tab.sessionId} (${tab.name}): ${[...files, ...dirs].join(', ')}`);
      view.refresh();
    }),
    vscode.commands.registerCommand('claudeSessions.addToSplit', (item) => openFreshThenPick(item && item.data.terminals ? item.data.terminals[0] : terminalOf(item))),
    vscode.commands.registerCommand('claudeSessions.splitTab', (item) => openFreshThenPick(terminalOf(item))),
    vscode.commands.registerCommand('claudeSessions.openNew', () => openFreshThenPick(null)),
    vscode.commands.registerCommand('claudeSessions.openInTerminal', (item) => terminalOf(item) && pickIntoExisting(terminalOf(item))),
    vscode.commands.registerCommand('claudeSessions.switchSession', (item) => terminalOf(item) && pickIntoExisting(terminalOf(item))),
    vscode.window.onDidChangeWindowState(() => activeView.refresh(true)),
    vscode.window.onDidChangeActiveTerminal((t) => {
      if (tracker.scanning || tracker.placing || !t) return;
      const m = tracker.meta.get(t);
      if (m && m.sessionId && vscode.window.state.focused) notifications.dismiss(m.sessionId);
      const known = m && m.sessionId && (store.readState().names || {})[m.sessionId];
      if (known && (m.nameSource !== 'user' || m.name !== known)) {
        vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: known });
        tracker.meta.set(t, { ...m, name: known, nameSource: 'user' });
      }
      tracker.setTerminalFocus(true);
      view.refresh(true);
    }),
    { dispose: () => clearInterval(minuteTimer) },
    tracker.onChange.event((change) => view.refresh(Boolean(change && change.full === false))),
    vscode.window.onDidOpenTerminal(placeOpened),
    vscode.window.onDidCloseTerminal((t) => {
      const m = tracker.meta.get(t);
      if (tracker.disposed || (t.exitStatus && t.exitStatus.reason === SHUTDOWN)) {
        tracker.meta.delete(t);
        return;
      }
      if (m && m.sessionId) {
        ensureProcessEnded(m.sessionId, m.pid);
        if (m.status && m.status !== 'exited' && inService()) endServiceSession(m.sessionId);
        tracker.forget(m.sessionId);
        notifications.dismiss(m.sessionId);
      }
      tracker.meta.delete(t);
      tracker.poll();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('claudeSessions')) return;
      startTimer();
      if (e.affectsConfiguration('claudeSessions.remote.url')) renderRemote();
    }),
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand('claudeSessions.restore', () => tracker.restore()),
    vscode.commands.registerCommand('claudeSessions.restoreBackup', (item) => item && item.data && item.data.backup && restoreBackup(item.data.backup)),
    vscode.commands.registerCommand('claudeSessions.backupNow', () => {
      if (!backupNow()) vscode.window.showInformationMessage('The open tabs match the latest backup; nothing new was saved.');
    }),
    vscode.commands.registerCommand('claudeSessions.openBackupsFile', () => vscode.window.showTextDocument(vscode.Uri.file(backupsView.file()))),
    vscode.commands.registerCommand('claudeSessions.openSessionFile', async (item) => {
      const id = item && item.data && item.data.tab && item.data.tab.sessionId;
      const meta = id ? await metaForSession(id) : null;
      if (!meta || !meta.file) {
        vscode.window.showWarningMessage('No session file found.');
        return;
      }
      await vscode.window.showTextDocument(vscode.Uri.file(meta.file), { preview: true, preserveFocus: false });
    }),
    vscode.commands.registerCommand('claudeSessions.checkForUpdates', () => checkForUpdates(true)),
    vscode.commands.registerCommand('claudeSessions.reloadWindow', () => vscode.commands.executeCommand('workbench.action.reloadWindow')),
    vscode.commands.registerCommand('claudeSessions.captureLayout', () => scan('manual')),
    vscode.commands.registerCommand('claudeSessions.refresh', () => view.refresh()),
    vscode.commands.registerCommand('claudeSessions.refreshActive', async () => {
      await scan('refresh');
      view.refresh();
    }),
    vscode.commands.registerCommand('claudeSessions.focusTab', (t) => {
      if (!t) return;
      t.show(false);
      setTimeout(() => tracker.setTerminalFocus(true), 50);
    }),
    vscode.commands.registerCommand('claudeSessions.openStateFile', () => vscode.window.showTextDocument(vscode.Uri.file(store.file()))),
    vscode.commands.registerCommand('claudeSessions.resume', async (item) => {
      const tab = await tabOf(item);
      if (!tab || !(await mayResume(tab.sessionId))) return;
      await resume(tab);
      scheduleSync();
    }),
    vscode.commands.registerCommand('claudeSessions.resumeNewTab', async (item) => {
      const tab = await tabOf(item);
      if (!tab || !(await mayResume(tab.sessionId))) return;
      resumeInNewTab(tab);
      scheduleSync();
    }),
    vscode.commands.registerCommand('claudeSessions.copyResume', (item) => {
      const { tab } = item.data;
      vscode.env.clipboard.writeText(`cd ${shellQuote(tab.cwd || store.wsPath)} && ${claudeBase()} --resume ${tab.sessionId}`);
    }),
    vscode.commands.registerCommand('claudeSessions.renameSaved', async (item) => {
      const { tab } = item.data;
      const name = await askName(tab.name);
      if (!name) return;
      await renameSession(tab.sessionId, name);
    }),
    vscode.commands.registerCommand('claudeSessions.searchInactive', async () => {
      const box = vscode.window.createInputBox();
      box.placeholder = 'Search inactive sessions by name or content';
      box.value = inactiveView.filter || '';
      let debounce;
      const apply = (value) => {
        inactiveView.filter = value.trim();
        vscode.commands.executeCommand('setContext', 'claudeSessions.searching', Boolean(inactiveView.filter));
        if (!inactiveView.filter) inactiveTree.message = undefined;
        inactiveView.refresh(true);
      };
      box.onDidChangeValue((value) => {
        clearTimeout(debounce);
        debounce = setTimeout(() => apply(value), 200);
      });
      box.onDidAccept(() => box.hide());
      box.onDidHide(() => box.dispose());
      box.show();
    }),
    vscode.commands.registerCommand('claudeSessions.clearSearch', () => {
      inactiveView.filter = '';
      inactiveTree.message = undefined;
      vscode.commands.executeCommand('setContext', 'claudeSessions.searching', false);
      inactiveView.refresh(true);
    }),
    vscode.commands.registerCommand('claudeSessions.removeSaved', (item) => tracker.forget(item.data.tab.sessionId)),
    vscode.commands.registerCommand('claudeSessions.renameTab', async (arg) => {
      const fromItem = arg && arg.data && arg.data.terminal;
      const t = fromItem || (arg && typeof arg.sendText === 'function' ? arg : vscode.window.activeTerminal);
      if (!t) return;
      const m = tracker.meta.get(t) || { nameSource: 'auto', sessionId: null, cwd: null };
      const name = await askName(m.name || t.name);
      if (!name) return;
      await renameTerminal(t, name);
      const updated = { ...m, name, nameSource: 'user' };
      tracker.meta.set(t, updated);
      if (updated.sessionId) tracker.rememberName(updated.sessionId, name);
      tracker.save();
    })
  );

  const terminalsSettled = async () => {
    const started = Date.now();
    let count = -1;
    let stableSince = Date.now();
    while (Date.now() - started < 10000) {
      const now = tracker.liveTerminals().length;
      if (now !== count) {
        count = now;
        stableSince = Date.now();
      }
      if (Date.now() - stableSince >= (count ? QUIET_MS : 500)) return;
      await sleep(100);
    }
  };
  activeView.ready = (async () => {
    await terminalsSettled();
    const seeded = tracker.seedGroups(await vscodeGroupSizes(stateDb));
    const capture = settings().get('autoCaptureLayout') !== false && tracker.liveTerminals().length > 1 && vscode.window.state.focused;
    if (capture) await tracker.scanLayout();
    await tracker.poll();
    const ids = [...tracker.meta.values()].map((m) => m.sessionId).filter(Boolean);
    await Promise.all(ids.map((id) => metaForSession(id).catch(() => null)));
    tracker.log(`ready: ${tracker.liveTerminals().length} terminals, layout ${capture ? 'captured' : seeded ? 'from VS Code' : 'unknown'} ${sizesOf(tracker.groups)}`);
  })()
    .catch((err) => tracker.log(`startup failed: ${err.stack || err}`))
    .finally(() => {
      opened.clear();
      tracker.ready = true;
    });
  context.subscriptions.push({
    dispose: () => {
      tracker.disposed = true;
      clearTimeout(activeView.fireTimer);
      clearTimeout(inactiveView.fireTimer);
      clearTimeout(remoteView.fireTimer);
      clearInterval(heartbeatInterval);
      clearTimeout(placeTimer);
      clearTimeout(syncTimer);
      clearInterval(syncInterval);
    },
  });
  storedCredentials().then((stored) => {
    vscode.commands.executeCommand('setContext', 'claudeSessions.syncConnected', Boolean(stored));
    if (!stored) return runHeartbeat(false);
    activeView.ready.then(() => {
      syncTimer = setTimeout(async () => {
        try {
          await runSync(false);
          const beat = await runHeartbeat(false);
          if (beat) await askMachineName(beat.name);
        } catch (err) {
          tracker.log(`start sync failed: ${err.message}`);
        }
      }, 3000);
    });
  });
  const hubBackups = () => readBackups(backupsView.file()).slice().reverse().slice(0, 50);
  const hubRemoteSessions = () => {
    const snap = remoteView.snapshot;
    if (!snap) return null;
    const rows = [];
    for (const m of snap.machines) {
      if (m.self) continue;
      const listed = new Map((m.sessions || []).map((s) => [s.id, s]));
      for (const [id, u] of Object.entries(snap.uploaded)) {
        if (u.by === m.id && !listed.has(id)) listed.set(id, { id, name: snap.names[id] || id, lastActivity: new Date(u.mtimeSec * 1000).toISOString() });
      }
      for (const s of listed.values()) {
        const st = remoteSessionState(s, snap);
        rows.push({
          machine: m.id,
          machineName: m.name,
          sessionId: s.id,
          name: s.name || s.id,
          lastActivity: s.lastActivity || null,
          running: Boolean(s.running),
          here: st.here,
          synced: st.uploaded ? new Date(st.uploaded.mtimeSec * 1000).toISOString() : null,
          target: { id: s.id, name: s.name || s.id, machine: m.id, machineName: m.name, ...st },
        });
      }
    }
    return rows;
  };
  const hubRemoteTarget = (cmd) => {
    const row = (hubRemoteSessions() || []).find((r) => r.sessionId === cmd.sessionId && r.machine === cmd.machine);
    if (!row) throw new Error(`${cmd.type}: session not in the Remote view of this machine`);
    return row.target;
  };
  const openInGrid = async () => {
    tracker.syncGroups();
    const columns = tracker.groups.filter((g) => g.length).slice(0, 3);
    const slot = chooseSlot(cellsFromCounts(columns.map((g) => g.length)));
    const column = columns[slot.col];
    if (column) return splitNextTo(column[column.length - 1]);
    const t = vscode.window.createTerminal({ cwd: store.wsPath });
    tracker.known.add(t);
    tracker.groups.push([t]);
    return t;
  };

  const hubCommands = new Map();
  const hubProgress = (cmd, state, result) => {
    const entry = hubCommands.get(cmd.id) || { id: cmd.id, type: cmd.type, sessionId: cmd.sessionId || null };
    entry.state = state;
    entry.at = Date.now();
    if (result && result.sessionId) entry.sessionId = result.sessionId;
    if (result && result.error) entry.error = result.error;
    hubCommands.set(cmd.id, entry);
    for (const [key, e] of hubCommands) if ((e.state === 'ready' || e.state === 'error') && Date.now() - e.at > 60000) hubCommands.delete(key);
  };
  const hubExecute = async (cmd) => {
    const id = cmd.sessionId;
    const need = (ok, what) => {
      if (!ok) throw new Error(`${cmd.type}: ${what} missing or invalid`);
    };
    switch (cmd.type) {
      case 'checkUpdate': {
        checkForUpdates(false).catch((err) => tracker.log(`update check failed: ${err.message}`));
        return { started: true, current: currentVersion };
      }
      case 'favorite':
        need(typeof id === 'string' && id && typeof cmd.on === 'boolean', 'sessionId/on');
        notifications.setFavorite(id, cmd.on);
        scheduleSync();
        return;
      case 'rename':
        need(typeof id === 'string' && id && typeof cmd.name === 'string' && cmd.name.trim(), 'sessionId/name');
        return renameSession(id, cmd.name.trim());
      case 'resume': {
        need(typeof id === 'string' && id, 'sessionId');
        const saved = store.read().find((t) => t.sessionId === id);
        const tab = { name: (store.readState().names || {})[id] || (saved && saved.name) || id, sessionId: id, cwd: (saved && saved.cwd) || store.wsPath };
        if (!(await mayResume(id))) throw new Error('not resumed: the session already runs or is locked on another machine');
        resumeInNewTab(tab);
        scheduleSync();
        return;
      }
      case 'restoreBackup': {
        need(Number.isInteger(cmd.index), 'index');
        const backup = hubBackups()[cmd.index];
        need(backup, 'index');
        return restoreBackup(backup);
      }
      case 'loadRemote':
      case 'requestRemote':
        need(typeof id === 'string' && id && typeof cmd.machine === 'string', 'sessionId/machine');
        return loadRemote({ data: { remote: hubRemoteTarget(cmd) } });
      case 'syncNow':
        if (!(await storedCredentials())) throw new Error('syncNow: Nextcloud is not connected');
        return syncNow();
      case 'archive':
      case 'unarchive':
        need(typeof id === 'string' && id, 'sessionId');
        return setArchived(id, cmd.type === 'archive');
      case 'restoreSavedTabs':
        return tracker.restore();
      case 'sendText': {
        need(typeof id === 'string' && id && typeof cmd.text === 'string' && cmd.text.trim(), 'sessionId/text');
        const term = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === id);
        const pane = inService() ? (await serviceSessions()).get(id) : undefined;
        if (!term && !pane) throw new Error('no tab');
        const text = cmd.text.replace(/\x1b/g, '').replace(/\r\n?/g, '\n');
        const busy = term ? (tracker.meta.get(term) || {}).status === 'busy' : false;
        const files = (await filesForSession(id)).map((f) => f.file);
        const watch = startDeliveryWatch(files, text, { timeoutMs: settings().get('hub.deliveryTimeoutMs') ?? 10000 });
        if (pane) await submitToPane(runServiceTmux, pane.tmux, text);
        else await submitText(term, text, { submitDelayMs: settings().get('hub.submitDelayMs') ?? 150 });
        const delivered = await watch;
        const note = delivered ? (busy ? 'queued while busy' : undefined) : 'not seen in the session file within the timeout';
        return { delivered, ...(note ? { note } : {}) };
      }
      case 'selectOption': {
        need(typeof id === 'string' && id && typeof cmd.promptId === 'string' && typeof cmd.revision === 'string' && typeof cmd.label === 'string', 'sessionId/promptId/revision/label');
        const key = optionKeystroke(cmd.index);
        const term = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === id);
        if (!term) throw new Error('no tab');
        if ((tracker.meta.get(term) || {}).status !== 'waiting') throw new Error('stale: the tab is not waiting for input');
        const newest = (await filesForSession(id)).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
        if (!newest) throw new Error('no session file');
        revalidate(cmd, tailLines(newest.file));
        try {
          term.sendText(key, false);
        } catch (err) {
          throw new Error(`typing failed: ${err.message}`);
        }
        return { typed: true };
      }
      case 'resumeHere': {
        need(typeof id === 'string' && id, 'sessionId');
        const saved = store.read().find((t) => t.sessionId === id);
        if (!(await mayResume(id))) throw new Error('not resumed: the session already runs or is locked on another machine');
        await resume({ name: (store.readState().names || {})[id] || (saved && saved.name) || id, sessionId: id, cwd: (saved && saved.cwd) || store.wsPath });
        scheduleSync();
        return;
      }
      case 'newSession': {
        const prompt = typeof cmd.prompt === 'string' ? cmd.prompt.trim() : '';
        const name = typeof cmd.name === 'string' ? cmd.name.trim() : '';
        const cwd = typeof cmd.cwd === 'string' && cmd.cwd && fs.existsSync(cmd.cwd) ? cmd.cwd : store.wsPath;
        const t = await openInGrid();
        view.refresh(true);
        tracker.meta.set(t, { name: name || t.name, nameSource: name ? 'user' : 'auto', sessionId: null, cwd });
        t.show(false);
        t.sendText(`cd ${shellQuote(cwd)} && ${claudeCommand()}${prompt ? ` ${shellQuote(prompt)}` : ''}`);
        const idOf = () => (tracker.meta.get(t) || {}).sessionId || null;
        if (!prompt) {
          (async () => {
            for (let i = 0; i < 1800 && !idOf() && !tracker.disposed && vscode.window.terminals.includes(t); i++) await sleep(2000);
            const late = idOf();
            if (!late) return;
            const entry = hubCommands.get(cmd.id);
            if (entry) entry.sessionId = late;
            if (name) await renameSession(late, name).catch((err) => tracker.log(`newSession: rename failed: ${err.message}`));
            scheduleSync();
            if (hub) hub.requestPush();
          })();
          return { sessionId: null, note: 'waiting for first message' };
        }
        let sessionId = null;
        for (let i = 0; i < 180 && !sessionId; i++) {
          await sleep(500);
          await tracker.poll();
          sessionId = idOf();
        }
        if (!sessionId) throw new Error('newSession: tab opened, but no session id appeared within 90 s');
        if (name) await renameSession(sessionId, name);
        scheduleSync();
        return { sessionId };
      }
      case 'closeSession':
      case 'restartSession': {
        need(typeof id === 'string' && id, 'sessionId');
        const term = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === id);
        const meta = term && tracker.meta.get(term);
        if (term && meta.status && meta.status !== 'exited') {
          await submitText(term, '/exit', { submitDelayMs: settings().get('hub.submitDelayMs') ?? 150 }).catch((err) => tracker.log(`${cmd.type}: /exit not typed: ${err.message}`));
        }
        const result = await endSession(id, endTimeouts());
        tracker.log(`${cmd.type}: session ${id} ${result.ended ? `ended (${result.how})` : 'still running'}`);
        if (!result.ended) throw new Error(`${cmd.type}: still running after SIGKILL (pid ${result.pids.join(', ')})`);
        if (term) term.dispose();
        if (inService()) endServiceSession(id);
        if (cmd.type === 'closeSession') return { sessionId: id, ended: true, how: result.how };
        const reopened = await hubExecute({ id: cmd.id, type: 'openSession', sessionId: id });
        return { ...reopened, ended: true, how: result.how };
      }
      case 'openSession': {
        need(typeof id === 'string' && id, 'sessionId');
        const open = tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === id);
        if (open) {
          open.show(false);
          return { sessionId: id };
        }
        const saved = store.read().find((t) => t.sessionId === id);
        if (!(await mayResume(id))) throw new Error('not resumed: the session already runs or is locked on another machine');
        const t = await openInGrid();
        const name = (store.readState().names || {})[id] || (saved && saved.name) || id;
        const cwd = (saved && saved.cwd && fs.existsSync(saved.cwd) && saved.cwd) || store.wsPath;
        tracker.meta.set(t, { name, nameSource: 'user', sessionId: id, cwd, expectedSessionId: id, expectedUntil: Date.now() + 30000 });
        t.show(false);
        t.sendText(`cd ${shellQuote(cwd)} && ${claudeCommand()} --resume ${id}`);
        await renameTerminal(t, name);
        tracker.save();
        view.refresh();
        scheduleSync();
        return { sessionId: id };
      }
      default:
        throw new Error(`unknown command type ${cmd.type}`);
    }
  };
  const hubInactive = async () => {
    const state = store.readState();
    const snap = remoteView.snapshot;
    const sessions = inactiveView.sessionsCache || (await inactiveView.inactiveSessions());
    const archived = state.archived || {};
    const isFavorite = (id) => notifications.isFavorite(id);
    const locks = (state.sync || {}).locks || {};
    const row = (s) => {
      const lock = locks[s.id];
      const up = snap && snap.uploaded[s.id];
      return {
        sessionId: s.id,
        name: s.title,
        lastActivity: (s.meta && s.meta.lastActivity) || null,
        favorite: isFavorite(s.id),
        archived: Boolean(archived[s.id]),
        runningElsewhere: s.service || null,
        lock: lock && Date.now() - (lock.heartbeat || 0) < LOCK_TTL_MS ? lock.machine : null,
        synced: up ? new Date(up.mtimeSec * 1000).toISOString() : null,
      };
    };
    return sortSessions(sessions.filter((s) => !archived[s.id]), isFavorite)
      .concat(sortSessions(sessions.filter((s) => archived[s.id]), isFavorite))
      .slice(0, 150)
      .map(row);
  };
  const hubRunningSessions = async () => {
    const names = store.readState().names || {};
    const own = new Map();
    for (const t of tracker.liveTerminals()) {
      const m = tracker.meta.get(t);
      if (m && m.sessionId) own.set(m.sessionId, t.name);
    }
    return [...(await readRunningSessions()).values()].map((r) => ({
      sessionId: r.sessionId,
      name: names[r.sessionId] || own.get(r.sessionId) || r.name || path.basename(r.cwd || '') || r.sessionId,
      status: r.status || 'idle',
      cwd: r.cwd || null,
      pid: r.pid,
      startedAt: r.startedAt,
      configDir: r.configDir,
      inThisWindow: own.has(r.sessionId),
    }));
  };
  const hubState = async () => {
    const state = store.readState();
    const snap = remoteView.snapshot;
    const remote = hubRemoteSessions();
    const connected = Boolean(await storedCredentials());
    const status = new Map();
    const liveTitle = new Map();
    for (const t of tracker.liveTerminals()) {
      const m = tracker.meta.get(t);
      if (m && m.sessionId) {
        status.set(m.sessionId, m.status);
        liveTitle.set(m.sessionId, t.name);
      }
    }
    return {
      sync: {
        connected,
        folder: connected ? syncSettings().folder : null,
        lastSyncAt: (state.sync && state.sync.at) || null,
        running: busy > 0,
        machines: ((snap && snap.machines) || []).map((m) => ({ id: m.id, name: m.name, lastSeen: m.lastSeen, lastSync: m.lastSync || null, online: Date.now() - Date.parse(m.lastSeen) < ONLINE_MS })),
      },
      inactive: await hubInactive(),
      savedTabs: store.read().map((t) => ({ sessionId: t.sessionId, name: t.name })),
      machine: { id: machineId(), name: settings().get('machineName') || (snap && snap.name) || os.hostname().split('.')[0] },
      repo: store.wsPath,
      uriBase: `${vscode.env.uriScheme || 'vscode'}://${String((context.extension && context.extension.id) || 'sftmlg.vscode-claude-sessions').toLowerCase()}/open`,
      version: currentVersion,
      pendingVersion: installedVersion && updater.isNewer(installedVersion, currentVersion) ? installedVersion : null,
      lastUpdateCheck,
      favorites: Object.keys(state.favorites || {}),
      names: state.names || {},
      archived: Object.keys(state.archived || {}),
      openTabs: tracker.namedLiveTabs().map((t) => ({ sessionId: t.sessionId, name: t.name, busy: status.get(t.sessionId) === 'busy', waiting: status.get(t.sessionId) === 'waiting', status: status.get(t.sessionId) || null, title: liveTitle.get(t.sessionId) || t.name })),
      liveTabs: tracker.groups.slice(0, 3).flatMap((g, column) => g.filter((t) => tracker.liveTerminals().includes(t) && (tracker.meta.get(t) || {}).sessionId).map((t, row) => ({ sessionId: tracker.meta.get(t).sessionId, title: t.name, status: tracker.meta.get(t).status || null, column, row, since: tracker.meta.get(t).statusChangedAt || null }))),
      runningSessions: await hubRunningSessions(),
      commands: [...hubCommands.values()].map((e) => ({ ...e })),
      backups: hubBackups().map((b, index) => ({ index, at: b.at, tabs: b.tabs.map((t) => ({ sessionId: t.sessionId, name: t.name, group: t.group })) })),
      remote: remote && remote.map(({ target, ...row }) => row),
    };
  };
  hub = createHub({
    url: () => settings().get('hub.url') || 'http://127.0.0.1:8766',
    enabled: () => settings().get('hub.enabled') !== false,
    repo: store.wsPath,
    buildState: hubState,
    execute: hubExecute,
    onProgress: hubProgress,
    log: (line) => tracker.log(line),
  });
  context.subscriptions.push({ dispose: () => hub.stop() });
  if (vscode.window.registerUriHandler) {
    context.subscriptions.push(
      vscode.window.registerUriHandler({
        handleUri: async (uri) => {
          const sessionId = parseOpenUri(uri);
          if (!sessionId) return;
          await handleOpen({
            sessionId,
            findTab: (sid) => tracker.liveTerminals().find((t) => (tracker.meta.get(t) || {}).sessionId === sid),
            focus: async (t) => {
              t.show(false);
              await Promise.resolve(vscode.commands.executeCommand('workbench.action.terminal.focus')).catch(() => undefined);
            },
            forward: (sid) => hub.forwardOpen(sid),
            resumeHere: (sid) => hubExecute({ type: 'openSession', sessionId: sid }),
            info: (m) => vscode.window.showInformationMessage(m),
          }).catch((err) => vscode.window.showWarningMessage(`Open session: ${err.message}`));
        },
      })
    );
  }
  activeView.ready.then(() => {
    if (!tracker.disposed) hub.start();
  });
  activeView.ready.then(() => {
    if (tracker.disposed) return;
    backupNow();
    const backupTimer = setInterval(backupNow, Math.max(5, Number(settings().get('backup.intervalMinutes')) || 30) * 60 * 1000);
    context.subscriptions.push({ dispose: () => clearInterval(backupTimer) });
  });
  syncInterval = setInterval(() => runSync(false), syncSettings().intervalMinutes * 60 * 1000);
  let lagSeen = Date.now();
  const lagTimer = setInterval(() => {
    const now = Date.now();
    const lag = now - lagSeen - 1000;
    lagSeen = now;
    if (lag > 1000) tracker.log(`stall: extension host blocked for ${lag} ms`);
  }, 1000);
  context.subscriptions.push({ dispose: () => clearInterval(lagTimer) });
  heartbeatInterval = setInterval(() => runHeartbeat(false).catch((err) => tracker.log(`heartbeat failed: ${err.message}`)), syncSettings().checkSeconds * 1000);
  if (settings().get('autoUpdate') !== false && context.globalStorageUri) {
    setTimeout(() => checkForUpdates(false), 30000);
    const updateTimer = setInterval(() => checkForUpdates(false), 10 * 60 * 1000);
    context.subscriptions.push({ dispose: () => clearInterval(updateTimer) });
  }
  setTimeout(async () => {
    const started = Date.now();
    await loadTextCache();
    const sessions = await view.inactiveSessions().catch(() => []);
    for (const s of sessions) {
      if (s.meta.file) await conversationText(s.meta.file).catch(() => '');
      await sleep(10);
    }
    tracker.log(`search cache ready for ${sessions.length} sessions in ${Date.now() - started} ms`);
  }, 5000);
  return { tracker, store, notifications, activeView, inactiveView, remoteView, backupsView, runHeartbeat, hub, hubExecute, hubState };
}

function vscodeGroupSizes(stateDb) {
  if (!stateDb || !fs.existsSync(stateDb)) return Promise.resolve(null);
  return new Promise((resolve) =>
    execFile('sqlite3', ['-readonly', stateDb, "select value from ItemTable where key='terminal.integrated.layoutInfo'"], { timeout: 2000 }, (err, out) => {
      if (err || !out.trim()) return resolve(null);
      try {
        resolve(parseGroupSizes(out));
      } catch {
        resolve(null);
      }
    })
  );
}

function parseGroupSizes(layoutJson) {
  const layout = JSON.parse(layoutJson);
  return (layout.tabs || []).map((t) => (t.terminals || []).length).filter((n) => n > 0);
}

function deactivate() {}

module.exports = { activate, deactivate, Notifications, Store, Tracker, sortSessions, pickerOrder, parseGroupSizes };
