import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';

import { StarlightCoordinator } from '../lib/coordinator.js';

const PAGE_JS = path.resolve(import.meta.dirname, '../browser-extension/page.js');

function makeMockBridge(initialTree) {
  const sent = [];
  let seq = 0;
  return {
    sent,
    connected: true,
    autoReady: true,
    currentTabId: '42',
    clearIndicators() {},
    async request(op, payload) {
      sent.push({ op, payload });
      if (op === 'meta') {
        return { tabId: '42', url: 'https://example.com/app', active: false, title: 'App' };
      }
      if (op === 'observe') {
        seq += 1;
        return {
          snapshotId: `snap-${seq}`,
          url: 'https://example.com/app',
          title: 'App',
          viewport: { width: 1200, height: 700, scrollX: 0, scrollY: 0 },
          tree: initialTree,
          text: 'LONG_PAGE_TEXT_EXCERPT_HERE',
        };
      }
      seq += 1;
      return {
        result: { ok: true, ref: payload.ref, files: payload.files?.length || 0 },
        snapshot: {
          snapshotId: `snap-${seq}`,
          url: 'https://example.com/app',
          title: 'App',
          viewport: { width: 1200, height: 700, scrollX: 0, scrollY: 0 },
          tree: initialTree,
          text: 'LONG_PAGE_TEXT_EXCERPT_HERE',
        },
      };
    },
  };
}

async function makeCoordinator(tree) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'starlight-chrome-upg-'));
  const bridge = makeMockBridge(tree);
  const coord = new StarlightCoordinator({
    dataDir: tmpDir,
    workspace: tmpDir,
    extensionBridge: bridge,
    deniedOrigins: ['http://127.0.0.1:59999'],
  });
  await coord.configStore.load();
  return { coord, bridge, tmpDir };
}

test('chromeObserve supports roles, contains, inViewportOnly, includeText=false, and maxElements', async () => {
  const tree = [
    { ref: '1', role: 'link', title: 'Offscreen Nav', href: 'https://example.com/nav', rect: { x: 10, y: -120, w: 80, h: 20 } },
    { ref: '2', role: 'textbox', title: 'Upload README.md', rect: { x: 100, y: 200, w: 400, h: 40 } },
    { ref: '3', role: 'button', title: 'Copy to bucket', rect: { x: 600, y: 120, w: 120, h: 32 } },
    { ref: '4', role: 'button', title: 'Commit changes to main', rect: { x: 100, y: 500, w: 180, h: 34 } },
    { ref: '5', role: 'button', title: 'Cancel', rect: { x: 300, y: 900, w: 80, h: 34 } },
  ];
  const { coord, tmpDir } = await makeCoordinator(tree);
  try {
    const res = await coord.chromeObserve({
      roles: ['button'],
      inViewportOnly: true,
      includeText: false,
      contains: 'commit',
    });
    assert.equal(res.snapshot.text, undefined);
    assert.equal(res.snapshot.filteredFrom, 5);
    assert.equal(res.snapshot.tree.length, 1);
    assert.equal(res.snapshot.tree[0].ref, '4');
    assert.equal(res.snapshot.tree[0].title, 'Commit changes to main');

    // Full unfiltered tree stays cached so semantic target resolution can still match non-returned controls
    const act = await coord.chromeAction({
      action: 'fill',
      target: { role: 'textbox', contains: 'readme' },
      text: 'Add presets',
      includeText: false,
      maxElements: 2,
    });
    assert.equal(act.result.ref, '2');
    assert.equal(act.snapshot.text, undefined);
    assert.equal(act.snapshot.tree.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('chromeAction batch attaches refHint for drift protection and validates semantic targets', async () => {
  const tree = [
    { ref: '51', role: 'textbox', title: 'Upload README.md', rect: { x: 100, y: 200, w: 400, h: 40 } },
    { ref: '55', role: 'button', title: 'Commit changes to main', rect: { x: 100, y: 500, w: 180, h: 34 } },
  ];
  const { coord, bridge, tmpDir } = await makeCoordinator(tree);
  try {
    await coord.chromeObserve({ includeText: false });
    await coord.chromeAction({
      action: 'batch',
      steps: [
        { action: 'fill', ref: '51', text: 'Update README' },
        { action: 'click', ref: '55' },
        { action: 'click', target: { role: 'button', title: 'Commit changes to main' } },
      ],
    });
    const batchCall = bridge.sent.find((x) => x.op === 'batch');
    assert.ok(batchCall);
    assert.deepEqual(batchCall.payload.steps[1].refHint, {
      role: 'button',
      title: 'Commit changes to main',
      href: '',
    });
    assert.deepEqual(batchCall.payload.steps[2].target, {
      role: 'button',
      title: 'Commit changes to main',
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('chromeAction upload supports multi-file filePaths within 680 KiB budget', async () => {
  const tree = [{ ref: '44', role: 'textbox', title: 'Drag files here', rect: { x: 100, y: 200, w: 400, h: 80 } }];
  const { coord, bridge, tmpDir } = await makeCoordinator(tree);
  try {
    const f1 = path.join(tmpDir, 'a.png');
    const f2 = path.join(tmpDir, 'b.md');
    await fs.writeFile(f1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    await fs.writeFile(f2, '# Hello\nWorld\n', 'utf8');

    await coord.chromeObserve({ includeText: false });
    const res = await coord.chromeAction({
      action: 'upload',
      ref: '44',
      filePaths: [f1, f2],
    });
    assert.equal(res.result.files, 2);
    const upCall = bridge.sent.find((x) => x.op === 'upload');
    assert.equal(upCall.payload.files.length, 2);
    assert.equal(upCall.payload.files[0].fileName, 'a.png');
    assert.equal(upCall.payload.files[0].fileMime, 'image/png');
    assert.equal(upCall.payload.files[1].fileName, 'b.md');
    assert.equal(upCall.payload.files[1].fileMime, 'text/markdown');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Real Chrome headless: Shadow DOM multi-line contenteditable fill, Meta+Enter chord, Shadow DOM multi-file upload, and 120s TTL', async (t) => {
  const src = await fs.readFile(PAGE_JS, 'utf8');
  const executableSrc = src.replace(/^export\s+async\s+function\s+operate/m, 'async function operate');

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
  } catch {
    t.skip('Google Chrome executable unavailable');
    return;
  }

  const html = `
    <!doctype html>
    <html>
      <body>
        <div id="host-wrap">
          <input id="outer-file" type="file" multiple style="display:none" />
          <div id="shadow-host"></div>
        </div>
        <script>
          const host = document.getElementById('shadow-host');
          const root = host.attachShadow({ mode: 'open' });
          root.innerHTML = \`
            <div id="ed" contenteditable="true" role="textbox" aria-label="Shadow Comment Box"
                 style="width:420px;min-height:90px;border:1px solid #888;padding:8px;"></div>
            <button id="up-btn" type="button" style="margin-top:8px;">Attach Screenshots</button>
          \`;
          const ed = root.getElementById('ed');
          window.__events = { inputs: 0, chords: [], files: [] };
          ed.addEventListener('input', () => { window.__events.inputs += 1; });
          ed.addEventListener('keydown', (e) => {
            window.__events.chords.push({
              key: e.key,
              code: e.code,
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              shiftKey: e.shiftKey,
            });
          });
          document.getElementById('outer-file').addEventListener('change', (e) => {
            window.__events.files = Array.from(e.target.files || []).map((f) => f.name);
          });
        </script>
      </body>
    </html>
  `;

  const server = http.createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });

    const obs = await page.evaluate(async (fnSrc) => {
      const operate = new Function(`${fnSrc}; return operate;`)();
      return operate({
        op: 'observe',
        origin: location.origin,
        url: location.href,
        deadline: Date.now() + 10000,
      });
    }, executableSrc);

    const edNode = obs.tree.find((n) => n.title === 'Shadow Comment Box');
    const upNode = obs.tree.find((n) => n.title === 'Attach Screenshots');
    assert.ok(edNode, 'Shadow DOM contenteditable should be observed');
    assert.ok(upNode, 'Shadow DOM upload trigger button should be observed');

    const multilineText =
      '再补一份实测速度数据：\n1. 海边便利店写代码峰值 255.4 tok/s\n2. 鹈鹕 SVG 端到端 136.0 tok/s\n3. 完整末尾校验标记 TAIL_OK_99';

    const outcome = await page.evaluate(
      async ({ fnSrc, snapshotId, edRef, upRef, multilineText }) => {
        const operate = new Function(`${fnSrc}; return operate;`)();
        // Age snapshot by 95 seconds — must still be valid under 120s TTL
        globalThis.__agyStarlightTabState.observedAt -= 95000;

        const fillRes = await operate({
          op: 'fill',
          ref: edRef,
          text: multilineText,
          snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c-fill',
        });

        const obs2 = await operate({
          op: 'observe',
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
        });
        const pressRes = await operate({
          op: 'press',
          key: 'Meta+Enter',
          snapshotId: obs2.snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c-press',
        });

        const obs3 = await operate({
          op: 'observe',
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
        });
        const freshUpRef = obs3.tree.find((n) => n.title === 'Attach Screenshots')?.ref || upRef;
        const uploadRes = await operate({
          op: 'upload',
          ref: freshUpRef,
          files: [
            { fileName: 'seaside.png', fileMime: 'image/png', fileBase64: btoa('PNG1') },
            { fileName: 'pelican.png', fileMime: 'image/png', fileBase64: btoa('PNG2') },
          ],
          snapshotId: obs3.snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c-upload',
        });

        const ed = document.getElementById('shadow-host').shadowRoot.getElementById('ed');
        return {
          fillRes,
          pressRes,
          uploadRes,
          editorText: ed.innerText,
          events: window.__events,
        };
      },
      { fnSrc: executableSrc, snapshotId: obs.snapshotId, edRef: edNode.ref, upRef: upNode.ref, multilineText },
    );

    assert.equal(outcome.fillRes.fieldVerified, true, 'Shadow DOM multi-line fill must verify head + tail');
    assert.match(outcome.editorText, /再补一份实测速度数据/);
    assert.match(outcome.editorText, /255\.4 tok\/s/);
    assert.match(outcome.editorText, /TAIL_OK_99/);
    assert.ok(outcome.events.inputs >= 1, 'input event must fire on Shadow DOM contenteditable');

    assert.ok(
      outcome.events.chords.some((c) => c.key === 'Enter' && c.metaKey === true && c.ctrlKey === false),
      'Meta+Enter chord must dispatch key=Enter with metaKey=true',
    );

    assert.equal(outcome.uploadRes.uploaded, true);
    assert.equal(outcome.uploadRes.fileCount, 2);
    assert.deepEqual(outcome.uploadRes.fileNames, ['seaside.png', 'pelican.png']);
    assert.deepEqual(outcome.events.files, ['seaside.png', 'pelican.png']);
  } finally {
    await browser.close();
    server.close();
  }
});
