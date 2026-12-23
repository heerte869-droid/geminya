import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lines, writeLine, MAX_HOST_TO_EXT_FRAME } from './extension-wire.js';
import { LINK_RECORD_FILENAME, SOCKET_PREFIX } from './extension-id.js';
import { PolicyError } from './security.js';

export const EXPECTED_PROTOCOL_VERSION = 2;

const error = (code, message, details) => new PolicyError(code, message, details);

function translateLegacyError(err) {
  if (err?.message && err.message.includes('未知任务指令')) {
    return error(
      'extension_reload_required',
      'Chrome 中运行的 Geminya 扩展版本过旧，请打开 chrome://extensions 点击 Geminya 扩展卡片上的刷新按钮（↻）重新加载后再试。',
      { expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION }
    );
  }
  return err;
}

export class ExtensionBridge {
  #server;
  #socket;
  #pending = new Map();
  #publishPath;
  #directory;
  #key;
  #closed = false;
  #peers = new Set();
  #launchers = new Set();
  #launcherWaiters = new Set();
  #onboarding = 'not_connected';
  #saveState = Promise.resolve();
  #currentTabId = null;
  #launcherInfo = new WeakMap();

  serial = 0;
  browserParent = 0;

  get connectionState() {
    if (this.connected) return 'shared';
    if (this.#launchers.size > 1) return 'multiple';
    if (this.autoReady) return 'ready';
    return this.#onboarding;
  }

  get launcherCount() {
    return this.#launchers.size;
  }

  get currentTabId() {
    return this.connected ? this.#currentTabId : null;
  }

  setCurrentTabId(tabId) {
    this.#currentTabId = tabId != null ? String(tabId) : null;
  }

  #remember(state) {
    if (this.#onboarding === state || !this.dataDir) return this.#saveState;
    this.#onboarding = state;
    const dest = path.join(this.dataDir, '.starlight-extension-onboarding');
    const write = async () => {
      const tmp = `${dest}.${randomUUID()}`;
      try {
        await fs.writeFile(tmp, state, { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, dest);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    };
    this.#saveState = this.#saveState.catch(() => {}).then(write);
    return this.#saveState;
  }

  markPrepared() {
    return this.#remember(this.connected || this.#launchers.size ? 'offline' : 'waiting');
  }

  #rememberPeer() {
    void this.#remember('offline').catch(() => {});
  }

  get dataDir() {
    return this.#publishPath ? path.dirname(this.#publishPath) : undefined;
  }

  get linkRecordPath() {
    return this.#publishPath;
  }

  get connected() {
    return !!this.#socket && !this.#socket.destroyed;
  }

  get autoReady() {
    return this.#launchers.size === 1;
  }

  #requireLauncher() {
    if (!this.autoReady) {
      throw error(
        'launcher_unavailable',
        this.#launchers.size > 1
          ? 'Multiple Chrome profiles are online; share the target tab in the profile you want to use.'
          : 'Chrome task launcher is not connected. Open Chrome and ensure the Geminya extension is loaded.'
      );
    }
    const [launcher] = this.#launchers;
    return launcher;
  }

  async probeLauncher(signal) {
    if (!this.autoReady) return null;
    const launcher = this.#requireLauncher();
    const cached = this.#launcherInfo.get(launcher);
    if (cached) return cached;
    try {
      const info = await this.#requestTo(launcher, 'ping', {}, signal, 3000);
      const normalized = {
        extensionVersion: String(info?.extensionVersion || '1.0.0'),
        protocolVersion: Number(info?.protocolVersion) || 1,
        expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
        needsReload: (Number(info?.protocolVersion) || 1) < EXPECTED_PROTOCOL_VERSION,
        capabilities: Array.isArray(info?.capabilities) ? info.capabilities : [],
        targetTabId: info?.targetTabId ? String(info.targetTabId) : null,
      };
      this.#launcherInfo.set(launcher, normalized);
      return normalized;
    } catch (err) {
      if (err?.message && err.message.includes('未知任务指令')) {
        const legacy = {
          extensionVersion: '1.0.0',
          protocolVersion: 1,
          expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
          needsReload: true,
          capabilities: ['openTask', 'openExtensionsManager'],
          targetTabId: null,
        };
        this.#launcherInfo.set(launcher, legacy);
        return legacy;
      }
      return null;
    }
  }

  #notifyLauncherWaiters() {
    for (const wake of [...this.#launcherWaiters]) {
      this.#launcherWaiters.delete(wake);
      wake();
    }
  }

  async waitForLauncher(signal, timeoutMs = 3500) {
    if (this.autoReady) return true;
    if (this.#closed || !this.#server || this.#launchers.size > 1) return false;
    if (signal?.aborted) return false;
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#launcherWaiters.delete(onWake);
        signal?.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      const onWake = () => finish(this.autoReady);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(this.autoReady), Math.max(0, timeoutMs));
      timer.unref?.();
      this.#launcherWaiters.add(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async #requestLauncher(op, args = {}, signal, timeout = 9000) {
    if (!this.autoReady && this.#launchers.size === 0 && this.#server && !this.#closed) {
      // Gracefully wait for Chrome's browser-host.mjs to reconnect after an MCP server restart
      // instead of immediately failing with launcher_unavailable during the reconnect window.
      await this.waitForLauncher(signal, this.#onboarding === 'offline' ? 3500 : 1200);
    }
    const launcher = this.#requireLauncher();
    try {
      return await this.#requestTo(launcher, op, args, signal, timeout);
    } catch (err) {
      throw translateLegacyError(err);
    }
  }

  async start(dataDir) {
    if (this.#server || this.#closed) return;
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const dir = await fs.realpath(dataDir);
    if ((await fs.stat(dir)).uid !== process.getuid()) {
      throw new Error('Data directory owner mismatch');
    }
    const saved = path.join(dir, '.starlight-extension-onboarding');
    const st = await fs.lstat(saved).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (st?.isFile() && st.size <= 16) {
      const value = await fs.readFile(saved, 'utf8');
      if (['waiting', 'offline'].includes(value)) this.#onboarding = value;
    }

    this.#directory = await fs.mkdtemp(SOCKET_PREFIX);
    const socketPath = path.join(this.#directory, 'bridge.sock');
    this.#key = randomBytes(32).toString('hex');
    this.#server = net.createServer((peer) => this.#accept(peer));
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(socketPath, resolve);
    });
    await fs.chmod(socketPath, 0o600);
    this.#server.unref();

    this.#publishPath = path.join(dir, LINK_RECORD_FILENAME);
    const tmp = `${this.#publishPath}.${randomUUID()}`;
    await fs.writeFile(tmp, JSON.stringify({ socket: socketPath, key: this.#key }), {
      flag: 'wx',
      mode: 0o600,
    });
    await fs.rename(tmp, this.#publishPath);
  }

  #accept(peer) {
    if (this.#closed || this.#peers.size >= 8) {
      peer.destroy();
      return;
    }
    this.#peers.add(peer);
    let authenticated = false;
    const timer = setTimeout(() => peer.destroy(), 3000);
    timer.unref();

    peer.on('error', () => {});
    peer.on(
      'data',
      lines(
        (msg) => {
          if (!authenticated) {
            if (
              msg?.type !== 'hello' ||
              typeof msg.key !== 'string' ||
              !/^[a-f0-9]{64}$/.test(msg.key) ||
              !timingSafeEqual(Buffer.from(msg.key), Buffer.from(this.#key))
            ) {
              return peer.destroy();
            }
            clearTimeout(timer);
            authenticated = true;
            this.#rememberPeer();
            if (msg.channel === 'tasks') {
              this.#launchers.add(peer);
              writeLine(peer, { type: 'paired' }, MAX_HOST_TO_EXT_FRAME);
              this.#notifyLauncherWaiters();
              return;
            }
            this.disconnect();
            this.#socket = peer;
            this.browserParent = Number.isSafeInteger(msg.browserParent) ? msg.browserParent : 0;
            this.serial++;
            writeLine(peer, { type: 'paired' }, MAX_HOST_TO_EXT_FRAME);
            return;
          }
          if (msg?.type !== 'reply') return;
          const p = this.#pending.get(msg.id);
          if (p?.peer !== peer) return;
          const notDispatched = msg.notDispatched === true;
          const code =
            notDispatched && msg.code === 'extension_busy'
              ? 'extension_busy'
              : 'extension_refused';
          p.finish(
            msg.error
              ? new PolicyError(code, String(msg.error).slice(0, 300), { notDispatched })
              : null,
            msg.result
          );
        },
        () => peer.destroy()
      )
    );

    peer.on('close', () => {
      clearTimeout(timer);
      this.#peers.delete(peer);
      this.#launchers.delete(peer);
      this.#launcherInfo.delete(peer);
      for (const p of this.#pending.values()) {
        if (p.peer === peer) p.finish(error('extension_disconnected', 'Chrome extension disconnected'));
      }
      if (peer === this.#socket) this.disconnect();
    });
  }

  async request(op, args = {}, signal, timeout = 9000) {
    if (!this.connected) {
      throw error(
        'extension_disconnected',
        'No shared Chrome tab connected. Click the Geminya extension icon in Chrome and share a tab, or use chrome_open_tab.'
      );
    }
    const res = await this.#requestTo(this.#socket, op, args, signal, timeout);
    if (op === 'meta' && res?.tabId) {
      this.#currentTabId = String(res.tabId);
    }
    return res;
  }

  async openExtensionsManager(signal, { active = false } = {}) {
    const result = await this.#requestLauncher('openExtensionsManager', { active }, signal, 8000);
    if (!/^\d+$/.test(result?.tabId ?? '') || result?.created !== true) {
      throw error('open_unconfirmed', 'Could not confirm chrome://extensions tab creation.');
    }
    return {
      created: true,
      tabId: result.tabId,
      openedInBackground: result.openedInBackground === true,
      url: 'chrome://extensions/',
    };
  }

  async reloadExtension(signal) {
    const res = await this.#requestLauncher('reloadExtension', {}, signal, 5000);
    for (const peer of this.#launchers) this.#launcherInfo.delete(peer);
    return res;
  }

  async listAllTabs(signal) {
    return this.#requestLauncher('listAllTabs', {}, signal, 8000);
  }

  async listTaskTabs(signal, appearance) {
    if (this.autoReady) {
      try {
        return await this.#requestLauncher('listTaskTabs', {}, signal, 8000);
      } catch (err) {
        if (err?.code !== 'extension_reload_required' || !this.connected) throw err;
      }
    }
    return this.request('listTaskTabs', { appearance }, signal, 8000);
  }

  async selectTaskTab({ targetTabId, focus = false, signal, appearance } = {}) {
    if (this.autoReady) {
      try {
        const res = await this.#requestLauncher(
          'selectTaskTab',
          { targetTabId: String(targetTabId), focus },
          signal,
          10_000
        );
        if (res?.tabId) this.#currentTabId = String(res.tabId);
        return res;
      } catch (err) {
        if (err?.code !== 'extension_reload_required' || !this.connected) throw err;
      }
    }
    const res = await this.request('selectTaskTab', { targetTabId, focus, appearance }, signal, 10_000);
    if (res?.tabId) this.#currentTabId = String(res.tabId);
    return res;
  }

  async closeTaskTab({ targetTabId, signal, appearance } = {}) {
    if (this.autoReady) {
      try {
        const res = await this.#requestLauncher(
          'closeTaskTab',
          targetTabId != null ? { targetTabId: String(targetTabId) } : {},
          signal,
          8000
        );
        if (res?.tabId && String(res.tabId) === this.#currentTabId) {
          this.#currentTabId = null;
        }
        return res;
      } catch (err) {
        if (err?.code !== 'extension_reload_required' || !this.connected) throw err;
      }
    }
    const res = await this.request('closeTaskTab', { targetTabId, appearance }, signal, 8000);
    if (res?.tabId && String(res.tabId) === this.#currentTabId) {
      this.#currentTabId = null;
    }
    return res;
  }

  async historyAction(op, { tabId, signal, appearance } = {}) {
    if (this.autoReady) {
      try {
        return await this.#requestLauncher(
          op,
          tabId != null ? { tabId: String(tabId) } : {},
          signal,
          10_000
        );
      } catch (err) {
        if (err?.code !== 'extension_reload_required' || !this.connected) throw err;
      }
    }
    return this.request(op, { appearance }, signal, 10_000);
  }

  async attachTab({ tabId, signal, appearance } = {}) {
    // Fast path: already connected to the requested tabId!
    if (this.connected && tabId && String(tabId) === this.#currentTabId) {
      const meta = await this.request('meta', { appearance }, signal, 8000);
      this.#currentTabId = String(meta.tabId);
      return {
        tabId: meta.tabId,
        url: meta.url,
        title: meta.title,
        attached: true,
        reused: true,
        requiresObservation: true,
      };
    }
    const result = await this.#requestLauncher(
      'attachTab',
      tabId ? { tabId: String(tabId) } : {},
      signal,
      10_000
    );
    if (!/^\d+$/.test(result?.tabId ?? '')) {
      throw error('attach_unconfirmed', 'Could not confirm attached Chrome tab.');
    }
    // Wait briefly for page socket handshake if it's still finishing
    const waitUntil = Date.now() + 2000;
    while (!this.connected && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 35));
    }
    if (!this.connected) {
      throw error('attach_unconfirmed', 'Attached Chrome tab page channel did not pair in time.');
    }
    const meta = await this.request('meta', { appearance }, signal, 8000);
    this.#currentTabId = String(meta.tabId);
    return {
      tabId: meta.tabId,
      url: meta.url,
      title: meta.title,
      attached: true,
      reused: result.reused === true,
      requiresObservation: true,
    };
  }

  async openUrl(url, { signal, appearance, taskTitle, active = false } = {}) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw error('invalid_url', 'Expected a valid http(s) URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw error('url_denied', 'Only credential-free HTTP(S) URLs are supported.');
    }
    const result = await this.#requestLauncher(
      'openTask',
      { url: parsed.href, active: active === true, taskTitle: taskTitle || 'Geminya' },
      signal,
      15_000
    );
    if (!/^\d+$/.test(result?.tabId ?? '')) {
      throw error('task_unconfirmed', 'New Chrome task tab could not be confirmed.');
    }
    const waitUntil = Date.now() + 2000;
    while (!this.connected && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 35));
    }
    if (!this.connected) {
      throw error('task_unconfirmed', 'New Chrome task tab page channel did not pair in time.');
    }
    let meta;
    try {
      meta = await this.request('meta', { appearance }, signal, 8000);
    } catch {
      await new Promise((r) => setTimeout(r, 200));
      meta = await this.request('meta', { appearance }, signal, 8000);
    }
    this.#currentTabId = String(meta.tabId);
    return {
      tabId: meta.tabId,
      windowId: result.windowId ?? null,
      url: meta.url,
      title: meta.title,
      created: true,
      isolatedWindow: result.isolatedWindow === true,
      inTaskGroup: meta.inTaskGroup === true,
      sourceTabPreserved: result.sourceTabPreserved === true,
      requiresObservation: true,
    };
  }

  async #requestTo(peer, op, args, signal, timeout = 9000) {
    if (signal?.aborted) throw error('cancelled', 'Operation cancelled');
    const id = randomUUID();
    const deadline = Date.now() + timeout;
    return new Promise((resolve, reject) => {
      const finish = (err, value) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        err ? reject(err) : resolve(value);
      };
      const interrupt = () => {
        if (!peer.destroyed && op !== 'meta' && op !== 'verifyPlayback' && op !== 'ping') {
          writeLine(peer, { type: 'cancel', id }, MAX_HOST_TO_EXT_FRAME);
        }
      };
      const cancel = () => {
        interrupt();
        finish(error('cancelled', 'Cancelled. Do not replay an input.'));
      };
      const timer = setTimeout(() => {
        interrupt();
        finish(error('extension_timeout', 'No reply received from Chrome extension; observe state first.'));
      }, timeout);
      this.#pending.set(id, { finish, peer });
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        writeLine(peer, { type: 'request', id, deadline, op, args }, MAX_HOST_TO_EXT_FRAME);
      } catch (e) {
        finish(e);
      }
    });
  }

  clearIndicators() {
    for (const peer of this.#launchers) {
      if (!peer.destroyed) writeLine(peer, { type: 'clear' }, MAX_HOST_TO_EXT_FRAME);
    }
    if (this.connected) writeLine(this.#socket, { type: 'clear' }, MAX_HOST_TO_EXT_FRAME);
  }

  disconnect(restart = false) {
    const peer = this.#socket;
    this.#socket = undefined;
    this.#currentTabId = null;
    this.browserParent = 0;
    if (peer && !peer.destroyed) {
      if (restart) peer.destroy();
      else peer.end(JSON.stringify({ type: 'released' }) + '\n');
    }
    for (const p of this.#pending.values()) {
      if (p.peer === peer) p.finish(error('extension_disconnected', 'Extension disconnected'));
    }
  }

  async dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#notifyLauncherWaiters();
    await this.#saveState.catch(() => {});
    this.disconnect(true);
    for (const peer of this.#peers) peer.destroy();
    this.#server?.close();
    if (this.#publishPath) {
      try {
        const current = JSON.parse(await fs.readFile(this.#publishPath, 'utf8'));
        if (current.key === this.#key) await fs.unlink(this.#publishPath);
      } catch {
        // ignore
      }
    }
    if (this.#directory) {
      await fs.rm(this.#directory, { recursive: true, force: true });
    }
  }
}
