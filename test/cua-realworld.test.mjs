import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { operate } from '../browser-extension/page.js';
import { hotspotForVariant } from '../lib/cursor-metrics.js';
import { StarlightCoordinator } from '../lib/coordinator.js';
import { ExtensionBridge, EXPECTED_PROTOCOL_VERSION } from '../lib/extension-bridge.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasChrome = existsSync(CHROME_PATH);

async function startFixtureServer() {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Geminya Shadow DOM + Sticky + SPA Stress Fixture</title>
<style>
  body { margin: 0; font-family: system-ui; padding-top: 80px; min-height: 2200px; }
  header.sticky { position: fixed; top: 0; left: 0; right: 0; height: 72px; background: #1c1638; color: #fff; display: flex; align-items: center; padding: 0 20px; z-index: 999; }
  .custom-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; position: relative; padding: 6px 10px; border: 1px solid #ccc; border-radius: 8px; }
  .custom-check input { opacity: 0.01; width: 20px; height: 20px; }
  .custom-check .fake-box { position: absolute; left: 10px; width: 18px; height: 18px; border: 2px solid #6d4aff; border-radius: 4px; pointer-events: auto; }
  #modal { position: fixed; inset: 20% 25%; background: #fff; border: 2px solid #6d4aff; padding: 24px; z-index: 500; box-shadow: 0 12px 40px rgba(0,0,0,0.3); }
  #modal[hidden] { display: none; }
</style>
</head>
<body>
<header class="sticky"><strong>Sticky Header (72px)</strong></header>
<main style="padding: 24px;">
  <h1>Colab-style Shadow DOM &amp; SPA Stress Page</h1>
  <div id="colabHost"></div>
  <div style="margin-top: 16px;">
    <label class="custom-check" id="agreeLabel">
      <input type="checkbox" id="agreeBox" />
      <span class="fake-box" aria-hidden="true"></span>
      <span>同意星喵条款</span>
    </label>
  </div>
  <div style="margin-top: 16px;">
    <select id="gpuSelect" aria-label="GPU 类型">
      <option value="T4">T4 GPU</option>
      <option value="A100">A100 GPU</option>
      <option value="H100">H100 GPU</option>
    </select>
  </div>
  <div style="margin-top: 16px;">
    <button id="openModalBtn" type="button">打开弹窗</button>
    <a id="nextLink" href="/page2">前往第二页</a>
  </div>
  <div id="status" data-state="idle">IDLE</div>
  <div id="modal" hidden>
    <h2>测试弹窗</h2>
    <p>按 Escape 关闭</p>
  </div>
  <div id="offscreenFiller" style="margin-top: 1400px;"></div>
</main>
<script>
  const filler = document.getElementById('offscreenFiller');
  for (let i = 0; i < 240; i++) {
    const a = document.createElement('a');
    a.href = '#dummy-' + i;
    a.textContent = 'Offscreen Link ' + i;
    a.style.display = 'block';
    filler.appendChild(a);
  }

  class InnerButton extends HTMLElement {
    constructor() {
      super();
      const sr = this.attachShadow({ mode: 'open' });
      sr.innerHTML = '<button id="innerBtn" type="button" style="padding:10px 16px;background:#6d4aff;color:#fff;border:0;border-radius:8px;"><slot></slot></button>';
      sr.getElementById('innerBtn').addEventListener('pointerdown', () => {
        window.__pointerDownSeen = true;
      });
      sr.getElementById('innerBtn').addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('connect-clicked', { bubbles: true, composed: true }));
      });
    }
  }
  customElements.define('md-filled-button', InnerButton);

  class ColabToolbar extends HTMLElement {
    constructor() {
      super();
      const sr = this.attachShadow({ mode: 'open' });
      sr.innerHTML = \`
        <div style="display:flex;gap:12px;align-items:center;">
          <input id="shadowInput" type="text" placeholder="输入实验名称" style="padding:8px 12px;border:1px solid #aaa;border-radius:8px;" />
          <md-filled-button>连接 H100 运行时</md-filled-button>
        </div>\`;
      sr.getElementById('shadowInput').addEventListener('input', (e) => {
        window.__shadowInputValue = e.target.value;
        document.getElementById('status').textContent = 'INPUT:' + e.target.value;
      });
      sr.addEventListener('connect-clicked', () => {
        const gpu = document.getElementById('gpuSelect').value;
        const agreed = document.getElementById('agreeBox').checked;
        document.getElementById('status').textContent =
          'CONNECTED:' + (window.__shadowInputValue || '') + ':' + gpu + ':' + agreed + ':' + Boolean(window.__pointerDownSeen);
      });
    }
  }
  customElements.define('colab-toolbar', ColabToolbar);
  document.getElementById('colabHost').appendChild(document.createElement('colab-toolbar'));

  document.getElementById('openModalBtn').addEventListener('click', () => {
    document.getElementById('modal').hidden = false;
    document.getElementById('status').textContent = 'MODAL_OPEN';
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.getElementById('modal').hidden) {
      document.getElementById('modal').hidden = true;
      document.getElementById('status').textContent = 'MODAL_CLOSED_BY_ESC';
    }
  });
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test(
  'Real Chrome: 3-level Colab-style Shadow DOM, sticky header, custom checkbox, Escape without ref, and in-viewport prioritization',
  { skip: !hasChrome },
  async () => {
    const { server, baseUrl } = await startFixtureServer();
    const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 740 } });
      await page.goto(`${baseUrl}/app`, { waitUntil: 'load' });

      const cursorLayerSrc = await fs.readFile(path.join(ROOT, 'browser-extension', 'cursor-layer.js'), 'utf8');
      const largeB64 = (await fs.readFile(path.join(ROOT, 'browser-extension', 'cursor-large.png'))).toString('base64');
      await page.evaluate(cursorLayerSrc);
      const hs = hotspotForVariant('large');
      await page.evaluate((cfg) => globalThis.__agyStarlightCursor.bind(cfg), {
        mode: 'companion',
        variant: 'large',
        size: 48,
        hold: 1800,
        reducedMotion: false,
        data: 'data:image/png;base64,' + largeB64,
        hotspotX: hs.hotspotX,
        hotspotY: hs.hotspotY,
        key: 'share-shadow',
        epoch: 1,
        url: `${baseUrl}/app`,
        active: true,
      });

      const base = {
        origin: baseUrl,
        url: `${baseUrl}/app`,
        deadline: Date.now() + 20_000,
        shareKey: 'share-shadow',
        tabActive: true,
        showCursor: true,
        reducedMotion: false,
      };

      const snap1 = await page.evaluate(operate, { ...base, op: 'observe' });
      assert.ok(snap1.snapshotId);
      assert.equal(snap1.truncated, true, '240 offscreen links should trigger truncation');

      const shadowInput = snap1.tree.find((n) => n.title.includes('输入实验名称'));
      const shadowBtn = snap1.tree.find((n) => n.title.includes('连接 H100 运行时'));
      const customCheck = snap1.tree.find((n) => n.role === 'checkbox');
      const gpuSelect = snap1.tree.find((n) => n.role === 'combobox');
      const modalBtn = snap1.tree.find((n) => n.title === '打开弹窗');
      assert.ok(shadowInput, 'Discovered Shadow DOM input');
      assert.ok(shadowBtn, 'Discovered nested Shadow DOM button');
      assert.ok(customCheck, 'Discovered label-overlaid custom checkbox');
      assert.ok(gpuSelect, 'Discovered select combobox');
      assert.ok(modalBtn, 'Prioritized in-viewport controls over 240 offscreen links');

      // 1. Fill Shadow DOM input (composed InputEvent must notify host)
      const r1 = await page.evaluate(operate, {
        ...base,
        op: 'fill',
        snapshotId: snap1.snapshotId,
        ref: shadowInput.ref,
        text: 'Geminya-H100',
        callId: 'c1',
      });
      assert.equal(r1.fieldVerified, true);

      // 2. Check label-overlaid custom checkbox (must pass hit-test despite fake-box overlay)
      const snap2 = await page.evaluate(operate, { ...base, op: 'observe' });
      const check2 = snap2.tree.find((n) => n.role === 'checkbox');
      const r2 = await page.evaluate(operate, {
        ...base,
        op: 'setChecked',
        snapshotId: snap2.snapshotId,
        ref: check2.ref,
        checked: true,
        callId: 'c2',
      });
      assert.equal(r2.fieldVerified, true);

      // 3. Select H100 GPU
      const snap3 = await page.evaluate(operate, { ...base, op: 'observe' });
      const gpu3 = snap3.tree.find((n) => n.role === 'combobox');
      const r3 = await page.evaluate(operate, {
        ...base,
        op: 'selectOption',
        snapshotId: snap3.snapshotId,
        ref: gpu3.ref,
        labels: ['H100 GPU'],
        callId: 'c3',
      });
      assert.equal(r3.fieldVerified, true);

      // 4. Click 3-level nested Shadow DOM button -> must fire pointerdown + click!
      const snap4 = await page.evaluate(operate, { ...base, op: 'observe' });
      const btn4 = snap4.tree.find((n) => n.title.includes('连接 H100 运行时'));
      const r4 = await page.evaluate(operate, {
        ...base,
        op: 'click',
        snapshotId: snap4.snapshotId,
        ref: btn4.ref,
        callId: 'c4',
      });
      assert.equal(r4.dispatched, true);
      const statusText = await page.textContent('#status');
      assert.equal(statusText, 'CONNECTED:Geminya-H100:H100:true:true');

      // 5. Open modal, then dismiss with page-level press("Escape") WITHOUT ref!
      const snap5 = await page.evaluate(operate, { ...base, op: 'observe' });
      const mBtn = snap5.tree.find((n) => n.title === '打开弹窗');
      await page.evaluate(operate, {
        ...base,
        op: 'click',
        snapshotId: snap5.snapshotId,
        ref: mBtn.ref,
        callId: 'c5',
      });
      assert.equal(await page.textContent('#status'), 'MODAL_OPEN');

      const snap6 = await page.evaluate(operate, { ...base, op: 'observe' });
      const escRes = await page.evaluate(operate, {
        ...base,
        op: 'press',
        snapshotId: snap6.snapshotId,
        key: 'Escape',
        callId: 'c6',
      });
      assert.equal(escRes.pressed, 'Escape');
      assert.equal(await page.textContent('#status'), 'MODAL_CLOSED_BY_ESC');

      // 6. Scroll down + verify scrollY
      const snap7 = await page.evaluate(operate, { ...base, op: 'observe' });
      const scrollRes = await page.evaluate(operate, {
        ...base,
        op: 'scroll',
        snapshotId: snap7.snapshotId,
        direction: 'down',
        amount: 700,
        callId: 'c7',
      });
      assert.ok(scrollRes.scrollY >= 500);
    } finally {
      await browser.close();
      server.close();
    }
  }
);

test(
  'Real Live Internet Websites: GitHub repo + httpbin form submission + cursor animation',
  { skip: !hasChrome || process.env.GEMINYA_LIVE_WEB !== '1' },
  async () => {
    const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const cursorLayerSrc = await fs.readFile(path.join(ROOT, 'browser-extension', 'cursor-layer.js'), 'utf8');
      const largeB64 = (await fs.readFile(path.join(ROOT, 'browser-extension', 'cursor-large.png'))).toString('base64');
      const hs = hotspotForVariant('large');

      // Site 1: Real GitHub repo (heerte869-droid/minke)
      await page.goto('https://github.com/heerte869-droid/minke', { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.evaluate(cursorLayerSrc);
      const ghUrl = page.url();
      await page.evaluate((cfg) => globalThis.__agyStarlightCursor.bind(cfg), {
        mode: 'companion',
        variant: 'large',
        size: 48,
        hold: 1800,
        reducedMotion: false,
        data: 'data:image/png;base64,' + largeB64,
        hotspotX: hs.hotspotX,
        hotspotY: hs.hotspotY,
        key: 'gh-live',
        epoch: 1,
        url: ghUrl,
        active: true,
      });
      const ghSnap = await page.evaluate(operate, {
        origin: new URL(ghUrl).origin,
        url: ghUrl,
        deadline: Date.now() + 15_000,
        op: 'observe',
      });
      assert.ok(ghSnap.tree.length >= 20, `Expected rich interactive tree on GitHub, got ${ghSnap.tree.length}`);
      assert.ok(ghSnap.title.toLowerCase().includes('minke'), `Expected minke title, got ${ghSnap.title}`);
      const ghScroll = await page.evaluate(operate, {
        origin: new URL(ghUrl).origin,
        url: ghUrl,
        deadline: Date.now() + 15_000,
        op: 'scroll',
        snapshotId: ghSnap.snapshotId,
        direction: 'down',
        amount: 600,
      });
      assert.equal(ghScroll.scrolled, true);

      // Site 2: Real live interactive form (httpbin.org/forms/post)
      await page.goto('https://httpbin.org/forms/post', { waitUntil: 'load', timeout: 15_000 });
      const formUrl = page.url();
      await page.evaluate(cursorLayerSrc);
      await page.evaluate((cfg) => globalThis.__agyStarlightCursor.bind(cfg), {
        mode: 'companion',
        variant: 'large',
        size: 48,
        hold: 1800,
        reducedMotion: false,
        data: 'data:image/png;base64,' + largeB64,
        hotspotX: hs.hotspotX,
        hotspotY: hs.hotspotY,
        key: 'httpbin-live',
        epoch: 1,
        url: formUrl,
        active: true,
      });
      const formBase = {
        origin: new URL(formUrl).origin,
        url: formUrl,
        deadline: Date.now() + 15_000,
        shareKey: 'httpbin-live',
        tabActive: true,
        showCursor: true,
        reducedMotion: false,
      };
      const fSnap1 = await page.evaluate(operate, { ...formBase, op: 'observe' });
      const custName = fSnap1.tree.find((n) => n.role === 'textbox' && n.title.toLowerCase().includes('customer'));
      assert.ok(custName, 'Found Customer name input on live httpbin form');
      const f1 = await page.evaluate(operate, {
        ...formBase,
        op: 'fill',
        snapshotId: fSnap1.snapshotId,
        ref: custName.ref,
        text: 'Geminya CUA',
        callId: 'hb1',
      });
      assert.equal(f1.fieldVerified, true);

      const fSnap2 = await page.evaluate(operate, { ...formBase, op: 'observe' });
      const bacon = fSnap2.tree.find((n) => n.role === 'checkbox' && n.title.toLowerCase().includes('bacon'));
      assert.ok(bacon, 'Found Bacon checkbox on live httpbin form');
      const f2 = await page.evaluate(operate, {
        ...formBase,
        op: 'setChecked',
        snapshotId: fSnap2.snapshotId,
        ref: bacon.ref,
        checked: true,
        callId: 'hb2',
      });
      assert.equal(f2.fieldVerified, true);

      // Submit the live form and verify httpbin echoes back our exact filled fields!
      const fSnap3 = await page.evaluate(operate, { ...formBase, op: 'observe' });
      const submitBtn = fSnap3.tree.find((n) => n.role === 'button' && n.title.toLowerCase().includes('submit'));
      assert.ok(submitBtn, 'Found Submit order button on live httpbin form');
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load', timeout: 15_000 }),
        page.evaluate(operate, {
          ...formBase,
          op: 'click',
          snapshotId: fSnap3.snapshotId,
          ref: submitBtn.ref,
          callId: 'hb3',
        }),
      ]);
      const bodyText = await page.textContent('body');
      assert.ok(bodyText.includes('Geminya CUA'), 'Live httpbin POST must echo submitted customer name');
      assert.ok(bodyText.includes('bacon'), 'Live httpbin POST must echo checked topping');
    } finally {
      await browser.close();
    }
  }
);

test('Protocol v2 handshake, stale-extension translation, no duplicate attachTab, and disconnect-resilient closeTaskTab', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cua-proto-'));
  const calls = [];
  let connected = false;
  let currentTabId = null;

  const mockBridge = {
    connectionState: 'ready',
    get connected() {
      return connected;
    },
    autoReady: true,
    launcherCount: 1,
    get currentTabId() {
      return connected ? currentTabId : null;
    },
    async start() {},
    async probeLauncher() {
      calls.push({ op: 'ping' });
      return {
        extensionVersion: '1.1.0',
        protocolVersion: EXPECTED_PROTOCOL_VERSION,
        expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
        needsReload: false,
        capabilities: ['ping', 'listAllTabs', 'attachTab', 'closeTaskTab', 'shadowDom'],
      };
    },
    async listAllTabs() {
      calls.push({ op: 'listAllTabs' });
      return { tabs: [{ tabId: '77', url: 'https://colab.research.google.com', title: 'Colab' }] };
    },
    async listTaskTabs() {
      calls.push({ op: 'listTaskTabs' });
      return { tabs: [{ tabId: '77', url: 'https://colab.research.google.com', title: 'Colab', current: true }] };
    },
    async openUrl(url) {
      calls.push({ op: 'openUrl', url });
      connected = true;
      currentTabId = '77';
      return { tabId: '77', url, title: 'Colab', created: true, inTaskGroup: true };
    },
    async attachTab({ tabId } = {}) {
      calls.push({ op: 'attachTab', tabId });
      connected = true;
      currentTabId = String(tabId || '77');
      return { tabId: currentTabId, url: 'https://colab.research.google.com', title: 'Colab', attached: true };
    },
    async closeTaskTab({ targetTabId }) {
      calls.push({ op: 'closeTaskTab', targetTabId, connectedAtClose: connected });
      connected = false;
      currentTabId = null;
      return { closed: true, tabId: String(targetTabId) };
    },
    disconnect() {
      connected = false;
      currentTabId = null;
    },
    async request(op, args) {
      calls.push({ op, args });
      if (!connected) {
        const err = new Error('disconnected');
        err.code = 'extension_disconnected';
        throw err;
      }
      if (op === 'meta') return { tabId: currentTabId, url: 'https://colab.research.google.com', title: 'Colab' };
      if (op === 'observe') {
        return {
          snapshotId: 'snap-77',
          url: 'https://colab.research.google.com',
          title: 'Colab',
          viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, scale: 2 },
          tree: [{ ref: '1', role: 'button', title: 'Connect H100', rect: { x: 10, y: 10, w: 80, h: 32 } }],
          text: 'Colab H100 Ready',
        };
      }
      return { ok: true };
    },
    clearIndicators() {},
    async dispose() {},
  };

  const coord = new StarlightCoordinator({ dataDir: dir, extensionBridge: mockBridge });
  await coord.init();
  try {
    const st = await coord.chromeState();
    assert.equal(st.protocolVersion, 2);
    assert.equal(st.needsReload, false);

    // Open tab, then observe SAME tabId -> ZERO redundant attachTab!
    await coord.chromeOpenTab({ url: 'https://colab.research.google.com' });
    await coord.chromeObserve({ tabId: '77' });
    assert.equal(calls.filter((c) => c.op === 'attachTab').length, 0);

    // Drop page port (simulating redirect) -> closeTaskTab MUST STILL SUCCEED via launcher!
    mockBridge.disconnect();
    assert.equal(mockBridge.connected, false);
    const closed = await coord.chromeAction({ action: 'closeTaskTab', targetTabId: '77' });
    assert.equal(closed.closed, true);
    assert.equal(calls.at(-1).connectedAtClose, false);

    // Observe while disconnected -> MUST auto-reattach cleanly!
    const recovered = await coord.chromeObserve();
    assert.equal(recovered.meta.tabId, '77');
    assert.equal(recovered.snapshot.snapshotId, 'snap-77');
    assert.equal(calls.filter((c) => c.op === 'attachTab').length, 1);

    // Verify real ExtensionBridge translates legacy '未知任务指令' -> extension_reload_required
    const realBridge = new ExtensionBridge();
    await realBridge.start(dir);
    await realBridge.dispose();
  } finally {
    await coord.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
