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
  const windows = new Map();
  let nextTabId = 100;
  let nextWindowId = 1;
  let nextGroupId = 50;
  const sessionStore = {};
  const localStore = {};
  const updateListeners = new Set();
  const removeListeners = new Set();
  const windowRemoveListeners = new Set();

  // Seed one pre-existing open user window + user tab (e.g. Twitter/Colab)
  windows.set(1, { id: 1, focused: true, incognito: false, type: 'normal', state: 'normal', left: 0, top: 0, width: 1280, height: 800 });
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

  const makeTab = ({ url, active = false, windowId = 1 }) => {
    const id = ++nextTabId;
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
      for (const existing of tabs.values()) {
        if (existing.windowId === windowId) existing.active = false;
      }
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
  };

  const execCalls = [];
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
      get: async (id) => {
        const w = windows.get(id);
        if (!w) throw new Error('No window with id ' + id);
        return { ...w };
      },
      getAll: async () =>
        [...windows.values()].map((w) => ({
          ...w,
          tabs: [...tabs.values()].filter((t) => t.windowId === w.id),
        })),
      create: async ({ url, focused = true, type = 'normal', width = 1280, height = 860 } = {}) => {
        const id = ++nextWindowId;
        if (focused) {
          for (const w of windows.values()) w.focused = false;
        }
        const win = { id, focused, incognito: false, type, state: 'normal', left: 20, top: 20, width, height };
        windows.set(id, win);
        const tab = makeTab({ url: url || 'about:blank', active: true, windowId: id });
        return { ...win, tabs: [tab] };
      },
      update: async () => ({}),
      onRemoved: {
        addListener: (fn) => windowRemoveListeners.add(fn),
      },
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
      query: async ({ active, windowId } = {}) =>
        [...tabs.values()]
          .filter((t) => (active ? t.active : true) && (windowId != null ? t.windowId === windowId : true))
          .map((t) => ({ ...t })),
      create: async ({ url, active = false, windowId = 1 }) => makeTab({ url, active, windowId }),
      update: async (id, patch) => {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab');
        if (patch.active) {
          for (const existing of tabs.values()) {
            if (existing.windowId === t.windowId) existing.active = false;
          }
          t.active = true;
        }
        if (patch.url) {
          t.url = patch.url;
          t.status = 'complete';
        }
        return { ...t };
      },
      captureVisibleTab: async (windowId) => {
        const act = [...tabs.values()].find((t) => t.windowId === windowId && t.active);
        if (!act) throw new Error('No active tab in window ' + windowId);
        return 'data:image/png;base64,iVBORw0KGgo=';
      },
      remove: async (id) => {
        const t = tabs.get(id);
        tabs.delete(id);
        for (const fn of removeListeners) fn(id);
        if (t && ![...tabs.values()].some((x) => x.windowId === t.windowId)) {
          windows.delete(t.windowId);
          for (const fn of windowRemoveListeners) fn(t.windowId);
        }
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
      executeScript: async (opts) => {
        execCalls.push(opts);
        const arg0 = opts?.args?.[0];
        if (opts?.target?.allFrames && arg0?.op === 'observe') {
          return [
            {
              frameId: 0,
              documentId: 'doc-0',
              result: {
                snapshotId: 'snap-top',
                url: arg0.url,
                title: 'Proxy Dashboard',
                viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
                tree: [{ ref: '1', role: 'button', title: 'Orders', rect: { x: 10, y: 10, w: 80, h: 30 } }],
                text: 'Dashboard orders',
              },
            },
            {
              frameId: 7,
              documentId: 'doc-7',
              result: {
                isSubframe: true,
                frameUrl: 'https://widget.intercom.io/chat',
                frameOrigin: 'https://widget.intercom.io',
                snapshotId: 'snap-f7',
                tree: [
                  { ref: '1', role: 'textbox', title: 'Write a reply', rect: { x: 10, y: 120, w: 240, h: 48 } },
                  { ref: '2', role: 'button', title: 'Send', rect: { x: 260, y: 128, w: 50, h: 32 } },
                ],
                text: '24/7 Support Agent: How can I help?',
              },
            },
            {
              frameId: 9,
              documentId: 'doc-9',
              result: {
                isSubframe: true,
                frameUrl: 'https://js.stripe.com/v3/elements-inner-card.html',
                frameOrigin: 'https://js.stripe.com',
                snapshotId: 'snap-f9',
                tree: [{ ref: '1', role: 'textbox', title: 'Card number', rect: { x: 0, y: 0, w: 200, h: 30 } }],
                text: 'Stripe Card Input',
              },
            },
            {
              frameId: 10,
              documentId: 'doc-10',
              result: {
                isSubframe: true,
                frameUrl: 'https://challenges.cloudflare.com/turnstile/v0',
                frameOrigin: 'https://challenges.cloudflare.com',
                snapshotId: 'snap-f10',
                tree: [{ ref: '1', role: 'checkbox', title: 'Verify you are human', rect: { x: 0, y: 0, w: 20, h: 20 } }],
                text: 'Turnstile challenge',
              },
            },
          ];
        }
        if (opts?.target?.frameIds?.[0] === 7 && arg0?.op === 'fill') {
          return [{ frameId: 7, documentId: 'doc-7', result: { fieldVerified: true, changed: true, routedFrame: 7, localRef: arg0.ref } }];
        }
        return [{ frameId: 0, documentId: 'doc-1', result: { cached: ['large', 'mini'] } }];
      },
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

    // 3. openUrl creates an isolated unfocused background window, NEVER disturbing user's main window/tab!
    const opened = await bridge.openUrl('https://start.example.com/redir');
    assert.equal(opened.created, true);
    assert.equal(opened.url, 'https://example.org/final');
    assert.equal(opened.tabId, '101');
    assert.equal(opened.isolatedWindow, true);
    assert.notEqual(tabs.get(101).windowId, 1, 'Background task tab must live in an isolated window');
    assert.equal(tabs.get(100).active, true, 'User main window active tab must remain untouched');
    assert.equal(windows.get(1).focused, true, 'User main window focus must remain untouched');

    // 3b. Second openUrl reuses the same isolated background window (no window spam),
    // and taking a screenshot of tab 101 inside that isolated window succeeds WITHOUT activate=true
    // and NEVER touches user window 1!
    const opened2 = await bridge.openUrl('https://second.example.com/page');
    assert.equal(opened2.isolatedWindow, true);
    assert.equal(tabs.get(Number(opened2.tabId)).windowId, tabs.get(101).windowId, 'Must reuse single isolated background window');
    await bridge.attachTab({ tabId: '101' });
    const bgShot = await bridge.request('screenshot', { activate: false });
    assert.equal(bgShot.isolatedWindow, true);
    assert.equal(tabs.get(100).active, true, 'User main window active tab must STILL be untouched after isolated screenshot');
    await bridge.closeTaskTab({ targetTabId: opened2.tabId });

    // 3c. Same-window screenshot on a background tab inside user window 1 restores user's active tab 100!
    const userBgTab = makeTab({ url: 'https://same-window.example.com/', active: false, windowId: 1 });
    await new Promise((r) => setTimeout(r, 120));
    await bridge.attachTab({ tabId: String(userBgTab.id) });
    const sameWinShot = await bridge.request('screenshot', { activate: true });
    assert.equal(sameWinShot.isolatedWindow, false);
    assert.equal(sameWinShot.restoredPreviousTab, true);
    assert.equal(tabs.get(100).active, true, 'User active tab 100 must be restored immediately after same-window screenshot');
    await bridge.closeTaskTab({ targetTabId: String(userBgTab.id) });

    // 3d. Cross-origin iframe observe aggregates safe support widget (f7-*) while filtering Stripe/Turnstile!
    await bridge.attachTab({ tabId: '101' });
    const crossObs = await bridge.request('observe', { tabId: '101', url: 'https://example.org/final' });
    assert.equal(crossObs.subframeCount, 1, 'Only the safe chat iframe should be aggregated');
    assert.ok(crossObs.tree.some((n) => n.ref === 'f7-1' && n.frameId === 7 && n.frameHost === 'widget.intercom.io'));
    assert.ok(crossObs.tree.some((n) => n.ref === 'f7-2' && n.title === 'Send'));
    assert.ok(!crossObs.tree.some((n) => n.frameId === 9 || n.frameId === 10), 'Stripe & Turnstile iframes must be blocked');
    assert.match(crossObs.text, /\[iframe:widget\.intercom\.io frameId=7\]/);
    assert.match(crossObs.text, /24\/7 Support Agent/);

    // Routing fill to f7-1 targets frameIds: [7] with localRef "1" and isSubframe: true
    const subFill = await bridge.request('fill', {
      tabId: '101',
      url: 'https://example.org/final',
      snapshotId: crossObs.snapshotId,
      ref: 'f7-1',
      text: 'Hello support!',
    });
    assert.equal(subFill.routedFrame, 7);
    assert.equal(subFill.localRef, '1');
    const lastSubExec = execCalls.findLast((c) => c.target?.frameIds?.[0] === 7);
    assert.ok(lastSubExec, 'worker.js must inject directly into frameIds: [7]');
    assert.equal(lastSubExec.args[0].isSubframe, true);
    assert.equal(lastSubExec.args[0].showCursor, false);

    // 4. attachTab on SAME tabId uses fast-path reuse (no page-port teardown!)
    await bridge.attachTab({ tabId: '101' });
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
