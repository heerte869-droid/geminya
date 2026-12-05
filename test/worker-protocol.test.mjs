import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ExtensionBridge, EXPECTED_PROTOCOL_VERSION } from '../lib/extension-bridge.js';
import { EXTENSION_ID, LINK_RECORD_FILENAME } from '../lib/extension-id.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOST_SCRIPT = path.join(ROOT, 'scripts', 'browser-host.mjs');

function encodeNative(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
}

function createNativePort(recordPath, isTasks) {
  const args = isTasks
    ? [HOST_SCRIPT, recordPath, '--tasks', `chrome-extension://${EXTENSION_ID}/`]
    : [HOST_SCRIPT, recordPath, `chrome-extension://${EXTENSION_ID}/`];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const msgListeners = new Set();
  const discListeners = new Set();
  let buf = Buffer.alloc(0);

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const n = buf.readUInt32LE(0);
      if (buf.length < 4 + n) break;
      const msg = JSON.parse(buf.subarray(4, 4 + n).toString('utf8'));
      buf = buf.subarray(4 + n);
      for (const fn of msgListeners) fn(msg);
    }
  });
  child.once('exit', () => {
    for (const fn of discListeners) fn();
  });

  return {
    postMessage(msg) {
      if (!child.killed && child.stdin.writable) child.stdin.write(encodeNative(msg));
    },
    disconnect() {
      child.kill('SIGTERM');
    },
    onMessage: { addListener: (fn) => msgListeners.add(fn) },
    onDisconnect: { addListener: (fn) => discListeners.add(fn) },
    _child: child,
  };
}

test('Real browser-extension/worker.js + browser-host.mjs + ExtensionBridge v2 full lifecycle', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-worker-e2e-'));
  const bridge = new ExtensionBridge();
  await bridge.start(dir);
  const recordPath = path.join(dir, LINK_RECORD_FILENAME);

  const spawnedPorts = [];
  const tabs = new Map();
  let nextTabId = 100;
  let nextGroupId = 50;
  const sessionStore = {};
  const localStore = {};
  const updateListeners = new Set();
  const removeListeners = new Set();

  // Seed one pre-existing open user tab
  tabs.set(100, {
    id: 100,
    windowId: 1,
    active: true,
    incognito: false,
    status: 'complete',
    url: 'https://colab.research.google.com/drive/demo',
    title: 'Colab H100 Notebook',
    groupId: -1,
    mutedInfo: { muted: false },
  });

  const fakeChrome = {
    runtime: {
      getManifest: () => ({ version: '1.1.0' }),
      getURL: (p) => `chrome-extension://${EXTENSION_ID}/${p}`,
      reload: () => {},
      connectNative: (host) => {
        const port = createNativePort(recordPath, host.endsWith('_tasks'));
        spawnedPorts.push(port);
        return port;
      },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    contextMenus: {
      removeAll: (cb) => cb?.(),
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    storage: {
      session: {
        get: async (keys) => {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) out[k] = sessionStore[k];
            return out;
          }
          return { [keys]: sessionStore[keys] };
        },
        set: async (obj) => Object.assign(sessionStore, obj),
        remove: async (k) => delete sessionStore[k],
      },
      local: {
        get: async (k) => ({ [k]: localStore[k] }),
        set: async (obj) => Object.assign(localStore, obj),
      },
    },
    windows: {
      get: async (id) => ({ id, focused: true, incognito: false, left: 0, top: 0, width: 1280, height: 800 }),
      getAll: async () => [
        {
          id: 1,
          focused: true,
          incognito: false,
          tabs: [...tabs.values()],
        },
      ],
      update: async () => ({}),
    },
    tabGroups: {
      update: async () => ({}),
    },
    tabs: {
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id ' + id);
        return { ...t };
      },
      query: async ({ active } = {}) =>
        [...tabs.values()].filter((t) => (active ? t.active : true)).map((t) => ({ ...t })),
      create: async ({ url, active = false, windowId = 1 }) => {
        const id = ++nextTabId;
        // Simulate real Chrome redirect: initially about:blank + pendingUrl, then commits redirected URL
        const tab = {
          id,
          windowId,
          active,
          incognito: false,
          status: 'loading',
          url: 'about:blank',
          pendingUrl: url,
          title: '',
          groupId: -1,
          mutedInfo: { muted: false },
        };
        if (active) {
          for (const existing of tabs.values()) existing.active = false;
        }
        tabs.set(id, tab);
        setTimeout(() => {
          const cur = tabs.get(id);
          if (!cur) return;
          cur.url = url.includes('/redir') ? 'https://example.org/final' : url;
          cur.pendingUrl = undefined;
          cur.status = 'complete';
          cur.title = 'Settled Page';
          for (const fn of updateListeners) fn(id, { status: 'complete', url: cur.url }, { ...cur });
        }, 80);
        return { ...tab };
      },
      update: async (id, patch) => {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab');
        if (patch.active) {
          for (const existing of tabs.values()) existing.active = false;
          t.active = true;
        }
        if (patch.url) {
          t.url = patch.url;
          t.status = 'complete';
        }
        return { ...t };
      },
      remove: async (id) => {
        tabs.delete(id);
        for (const fn of removeListeners) fn(id);
      },
      group: async ({ tabIds }) => {
        const gid = nextGroupId++;
        for (const tid of tabIds) {
          const t = tabs.get(tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      reload: async () => {},
      onUpdated: {
        addListener: (fn) => updateListeners.add(fn),
        removeListener: (fn) => updateListeners.delete(fn),
      },
      onActivated: { addListener: () => {} },
      onRemoved: {
        addListener: (fn) => removeListeners.add(fn),
        removeListener: (fn) => removeListeners.delete(fn),
      },
    },
    scripting: {
      executeScript: async () => [{ documentId: 'doc-1', result: { cached: ['large', 'mini'] } }],
    },
  };

  globalThis.chrome = fakeChrome;
  try {
    await import(`../browser-extension/worker.js?test=${Date.now()}`);

    // Wait for real worker.js -> browser-host.mjs --tasks -> ExtensionBridge pairing
    const deadline = Date.now() + 5000;
    while (!bridge.autoReady && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(bridge.autoReady, true, 'worker.js must connect launcher channel via browser-host.mjs');

    // 1. Protocol v2 ping handshake
    const info = await bridge.probeLauncher();
    assert.equal(info.extensionVersion, '1.1.0');
    assert.equal(info.protocolVersion, EXPECTED_PROTOCOL_VERSION);
    assert.equal(info.needsReload, false);
    assert.ok(info.capabilities.includes('closeTaskTab'));

    // 2. listAllTabs discovers pre-existing Colab tab
    const all = await bridge.listAllTabs();
    assert.equal(all.tabs.length, 1);
    assert.equal(all.tabs[0].tabId, '100');

    // 3. openUrl handles about:blank + pendingUrl + cross-origin redirect cleanly!
    const opened = await bridge.openUrl('https://start.example.com/redir');
    assert.equal(opened.created, true);
    assert.equal(opened.url, 'https://example.org/final');
    assert.equal(opened.tabId, '101');

    // 4. attachTab on SAME tabId uses fast-path reuse (no page-port teardown!)
    const serialBefore = bridge.serial;
    const reused = await bridge.attachTab({ tabId: '101' });
    assert.equal(reused.reused, true);
    assert.equal(bridge.serial, serialBefore, 'Fast-path attachTab must not tear down the page port');

    // 5. selectTaskTab ACTUALLY activates the tab in Chrome!
    await bridge.selectTaskTab({ targetTabId: '101', focus: true });
    assert.equal(tabs.get(101).active, true, 'selectTaskTab must activate the selected tab');

    // 6. Drop page port -> listTaskTabs and closeTaskTab MUST STILL SUCCEED via launcher!
    bridge.disconnect(true);
    assert.equal(bridge.connected, false);
    const tracked = await bridge.listTaskTabs();
    assert.ok(tracked.tabs.some((t) => t.tabId === '101'));

    const closed = await bridge.closeTaskTab({ targetTabId: '101' });
    assert.equal(closed.closed, true);
    assert.equal(tabs.has(101), false, 'Tab 101 must be removed from Chrome even while page port was down');

    // 7. Attach back to existing Colab tab 100 cleanly!
    const attachedColab = await bridge.attachTab({ tabId: '100' });
    assert.equal(attachedColab.tabId, '100');
    assert.equal(attachedColab.url, 'https://colab.research.google.com/drive/demo');
  } finally {
    for (const p of spawnedPorts) p.disconnect();
    await bridge.dispose();
    delete globalThis.chrome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
