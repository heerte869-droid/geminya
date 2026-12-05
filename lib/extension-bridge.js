import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lines, writeLine, MAX_HOST_TO_EXT_FRAME } from './extension-wire.js';
import { LINK_RECORD_FILENAME, SOCKET_PREFIX } from './extension-id.js';
import { PolicyError } from './security.js';

const error = (code, message) => new PolicyError(code, message);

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
  #onboarding = 'not_connected';
  #saveState = Promise.resolve();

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
        'No shared Chrome tab connected. Click the Starlight Cursor extension icon in Chrome and share a tab, or use chrome_open_tab.'
      );
    }
    return this.#requestTo(this.#socket, op, args, signal, timeout);
  }

  async openExtensionsManager(signal) {
    if (!this.autoReady) {
      throw error(
        'launcher_unavailable',
        'Requires one connected Chrome profile with the Starlight Cursor extension loaded.'
      );
    }
    const [launcher] = this.#launchers;
    const result = await this.#requestTo(launcher, 'openExtensionsManager', {}, signal, 8000);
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

  async listAllTabs(signal) {
    if (!this.autoReady) {
      throw error(
        'launcher_unavailable',
        'Chrome task launcher is not connected. Open Chrome with the Starlight Cursor extension enabled.'
      );
    }
    const [launcher] = this.#launchers;
    return this.#requestTo(launcher, 'listAllTabs', {}, signal, 8000);
  }

  async attachTab({ tabId, signal, appearance } = {}) {
    if (!this.autoReady) {
      throw error(
        'launcher_unavailable',
        'Chrome task launcher is not connected. Open Chrome with the Starlight Cursor extension enabled.'
      );
    }
    const [launcher] = this.#launchers;
    const result = await this.#requestTo(
      launcher,
      'attachTab',
      tabId ? { tabId: String(tabId) } : {},
      signal,
      10_000
    );
    if (!this.connected || !/^\d+$/.test(result?.tabId ?? '')) {
      throw error('attach_unconfirmed', 'Could not confirm attached Chrome tab.');
    }
    const meta = await this.request('meta', { appearance }, signal, 8000);
    return {
      tabId: meta.tabId,
      url: meta.url,
      title: meta.title,
      attached: true,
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
    if (!this.autoReady) {
      throw error(
        'launcher_unavailable',
        this.#launchers.size > 1
          ? 'Multiple Chrome profiles are online; share the target tab in the profile you want to use.'
          : 'Chrome task launcher is not connected. Open Chrome and ensure the Starlight Cursor extension is loaded.'
      );
    }
    const [launcher] = this.#launchers;
    const result = await this.#requestTo(
      launcher,
      'openTask',
      { url: parsed.href, active: active === true, taskTitle: taskTitle || '星光指针' },
      signal,
      14000
    );
    if (!this.connected || !/^\d+$/.test(result?.tabId ?? '')) {
      throw error('task_unconfirmed', 'New Chrome task tab could not be confirmed.');
    }
    const meta = await this.request('meta', { appearance }, signal, 8000);
    return {
      tabId: meta.tabId,
      url: meta.url,
      title: meta.title,
      created: true,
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
        if (!peer.destroyed && op !== 'meta' && op !== 'verifyPlayback') {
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
