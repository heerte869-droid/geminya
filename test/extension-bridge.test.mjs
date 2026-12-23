import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ExtensionBridge } from '../lib/extension-bridge.js';
import { EXTENSION_ID, NATIVE_HOST_BROWSER, NATIVE_HOST_TASKS } from '../lib/extension-id.js';
import { registerBrowserHost } from '../scripts/setup-browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function encodeNativeMsg(obj) {
  const data = Buffer.from(JSON.stringify(obj));
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32LE(data.length);
  return Buffer.concat([hdr, data]);
}

function createNativeReader(stream) {
  let buf = Buffer.alloc(0);
  const queue = [];
  const waiters = [];
  stream.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      buf = buf.subarray(4 + len);
      if (waiters.length) waiters.shift()(msg);
      else queue.push(msg);
    }
  });
  return () =>
    queue.length
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => waiters.push(resolve));
}

test('ExtensionBridge + browser-host.mjs authenticate, frame Native Messaging, and round-trip requests', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ext-'));
  const bridge = new ExtensionBridge();
  let pageHost;
  let taskHost;
  try {
    await bridge.start(dataDir);
    assert.equal(bridge.connectionState, 'not_connected');

    const record = JSON.parse(await fs.readFile(bridge.linkRecordPath, 'utf8'));
    const recStat = await fs.stat(bridge.linkRecordPath);
    assert.equal(recStat.mode & 0o077, 0, 'Link record must be 0600');

    // Wrong auth key must be rejected immediately
    const rogue = net.createConnection(record.socket);
    await new Promise((resolve) => rogue.once('connect', resolve));
    rogue.write(JSON.stringify({ type: 'hello', key: '0'.repeat(64), channel: 'page' }) + '\n');
    await new Promise((resolve) => rogue.once('close', resolve));
    assert.equal(bridge.connected, false);

    // Spawn real task launcher host
    taskHost = spawn(
      process.execPath,
      [
        path.join(ROOT, 'scripts', 'browser-host.mjs'),
        bridge.linkRecordPath,
        '--tasks',
        `chrome-extension://${EXTENSION_ID}/`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const readTask = createNativeReader(taskHost.stdout);
    const taskPaired = await readTask();
    assert.equal(taskPaired.type, 'paired');
    assert.equal(bridge.autoReady, true);
    assert.equal(bridge.connectionState, 'ready');

    // Spawn real page host
    pageHost = spawn(
      process.execPath,
      [
        path.join(ROOT, 'scripts', 'browser-host.mjs'),
        bridge.linkRecordPath,
        `chrome-extension://${EXTENSION_ID}/`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const readPage = createNativeReader(pageHost.stdout);
    const pagePaired = await readPage();
    assert.equal(pagePaired.type, 'paired');
    assert.equal(bridge.connected, true);
    assert.equal(bridge.connectionState, 'shared');

    // Round-trip request
    const reqPromise = bridge.request('meta', { appearance: { mode: 'companion', size: 48 } });
    const reqMsg = await readPage();
    assert.equal(reqMsg.type, 'request');
    assert.equal(reqMsg.op, 'meta');
    pageHost.stdin.write(
      encodeNativeMsg({
        type: 'reply',
        id: reqMsg.id,
        result: { tabId: '42', url: 'https://example.com/', active: true, title: 'Example' },
      })
    );
    const res = await reqPromise;
    assert.equal(res.tabId, '42');
    assert.equal(res.title, 'Example');

    // Busy refusal preserves notDispatched
    const busyPromise = bridge.request('click', { ref: '1' });
    const busyReq = await readPage();
    pageHost.stdin.write(
      encodeNativeMsg({
        type: 'reply',
        id: busyReq.id,
        code: 'extension_busy',
        error: 'Busy',
        notDispatched: true,
      })
    );
    await assert.rejects(busyPromise, (err) => {
      assert.equal(err.code, 'extension_busy');
      assert.equal(err.details?.notDispatched, true);
      return true;
    });

    // Simulate MCP server restart: dispose old bridge, spin up a brand-new bridge in the same dataDir,
    // immediately invoke listAllTabs() BEFORE browser-host.mjs has reconnected, and verify it
    // self-heals via fs.watch + waitForLauncher within <1.5s without throwing launcher_unavailable!
    await bridge.dispose();
    const bridge2 = new ExtensionBridge();
    try {
      await bridge2.start(dataDir);
      const t0 = Date.now();
      const tabsPromise = bridge2.listAllTabs();
      // Drain waiting/paired messages from the surviving taskHost until the listAllTabs request arrives
      let nextMsg = await readTask();
      while (nextMsg.type !== 'request') {
        nextMsg = await readTask();
      }
      assert.equal(nextMsg.op, 'listAllTabs');
      taskHost.stdin.write(
        encodeNativeMsg({
          type: 'reply',
          id: nextMsg.id,
          result: { tabs: [{ tabId: '99', title: 'Recovered Tab', url: 'https://example.com/' }] },
        })
      );
      const recovered = await tabsPromise;
      const elapsed = Date.now() - t0;
      assert.equal(recovered.tabs[0].tabId, '99');
      assert.ok(elapsed < 2000, `Expected fast self-healing reconnect, took ${elapsed}ms`);
    } finally {
      await bridge2.dispose();
    }
  } finally {
    pageHost?.kill('SIGTERM');
    taskHost?.kill('SIGTERM');
    await bridge.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('registerBrowserHost writes valid NativeMessagingHosts manifests and launchers', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-chrome-'));
  const chromeDir = path.join(tmp, 'Chrome');
  const dataDir = path.join(tmp, 'data');
  await fs.mkdir(chromeDir, { recursive: true });
  try {
    const out = await registerBrowserHost({ userDataDir: chromeDir, dataDir });
    const browserManifest = JSON.parse(await fs.readFile(out.browserManifest, 'utf8'));
    const taskManifest = JSON.parse(await fs.readFile(out.taskManifest, 'utf8'));
    assert.equal(browserManifest.name, NATIVE_HOST_BROWSER);
    assert.equal(taskManifest.name, NATIVE_HOST_TASKS);
    assert.deepEqual(browserManifest.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
    assert.deepEqual(taskManifest.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
    const launcherStat = await fs.stat(browserManifest.path);
    assert.equal(launcherStat.mode & 0o777, 0o700);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
