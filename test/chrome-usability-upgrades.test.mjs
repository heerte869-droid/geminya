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

test('chromeAction upload automatically streams >512 KiB .pptx and .mp4 files in <=900 KiB chunks and aborts cleanly on failure', async () => {
  const tree = [{ ref: '44', role: 'button', title: 'Upload Materials', rect: { x: 100, y: 200, w: 180, h: 40 } }];
  const { coord, bridge, tmpDir } = await makeCoordinator(tree);
  try {
    const pptxSize = 2 * 1024 * 1024 + 300 * 1024; // 2.3 MiB -> 5 chunks
    const mp4Size = 1 * 1024 * 1024 + 400 * 1024; // 1.4 MiB -> 3 chunks
    const pptxBuf = Buffer.alloc(pptxSize, 0x50);
    pptxBuf.write('PK\x03\x04PPTX_HEAD', 0, 'latin1');
    pptxBuf.write('PPTX_TAIL_OK', pptxSize - 12, 'latin1');
    const mp4Buf = Buffer.alloc(mp4Size, 0x4d);
    mp4Buf.write('\x00\x00\x00\x18ftypmp42', 0, 'latin1');
    mp4Buf.write('MP4_TAIL_OK!', mp4Size - 12, 'latin1');

    const pptxPath = path.join(tmpDir, 'PD-S0355+张景茜+BP.pptx');
    const mp4Path = path.join(tmpDir, 'PD-S0355+张景茜.mp4');
    await fs.writeFile(pptxPath, pptxBuf);
    await fs.writeFile(mp4Path, mp4Buf);

    await coord.chromeObserve({ includeText: false });
    await coord.chromeAction({
      action: 'upload',
      ref: '44',
      filePaths: [pptxPath, mp4Path],
    });

    const beginCall = bridge.sent.find((x) => x.op === 'uploadStageBegin');
    const chunkCalls = bridge.sent.filter((x) => x.op === 'uploadStageChunk');
    const commitCall = bridge.sent.find((x) => x.op === 'upload');

    assert.ok(beginCall, 'uploadStageBegin must be sent for >512 KiB uploads');
    assert.equal(beginCall.payload.files.length, 2);
    assert.equal(
      beginCall.payload.files[0].fileMime,
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    assert.equal(beginCall.payload.files[0].chunkCount, 5);
    assert.equal(beginCall.payload.files[1].fileMime, 'video/mp4');
    assert.equal(beginCall.payload.files[1].chunkCount, 3);
    assert.equal(chunkCalls.length, 8);

    // Every single Native Messaging frame must stay strictly below MAX_HOST_TO_EXT_FRAME (900 KiB)
    for (const c of chunkCalls) {
      const frameBytes = Buffer.byteLength(JSON.stringify(c), 'utf8');
      assert.ok(frameBytes <= 900 * 1024, `chunk frame ${frameBytes} exceeded 900 KiB limit`);
    }

    // Reconstruct both files from transmitted chunks and verify exact byte-for-byte integrity
    const rePptx = Buffer.concat(
      chunkCalls.filter((c) => c.payload.fileIndex === 0).map((c) => Buffer.from(c.payload.chunkBase64, 'base64')),
    );
    const reMp4 = Buffer.concat(
      chunkCalls.filter((c) => c.payload.fileIndex === 1).map((c) => Buffer.from(c.payload.chunkBase64, 'base64')),
    );
    assert.equal(Buffer.compare(rePptx, pptxBuf), 0, 'streamed .pptx bytes must match source exactly');
    assert.equal(Buffer.compare(reMp4, mp4Buf), 0, 'streamed .mp4 bytes must match source exactly');

    assert.ok(commitCall, 'final upload commit must be sent');
    assert.equal(commitCall.payload.uploadId, beginCall.payload.uploadId);
    assert.equal(commitCall.payload.fileBase64, undefined, 'streamed upload commit must not inline fileBase64');
    assert.equal(commitCall.payload.files, undefined, 'streamed upload commit must not inline files');

    // Mid-stream failure must trigger uploadStageAbort cleanup
    const origRequest = bridge.request.bind(bridge);
    bridge.sent.length = 0;
    bridge.request = async (op, payload) => {
      if (op === 'uploadStageChunk' && payload.chunkIndex === 2) {
        throw new Error('simulated_chunk_failure');
      }
      return origRequest(op, payload);
    };
    await assert.rejects(
      () => coord.chromeAction({ action: 'upload', ref: '44', filePath: pptxPath }),
      /simulated_chunk_failure/,
    );
    const abortCall = bridge.sent.find((x) => x.op === 'uploadStageAbort');
    assert.ok(abortCall, 'uploadStageAbort must fire when mid-stream chunk fails');

    // Unreloaded old extension must surface friendly extension_reload_required error
    bridge.request = async (op, payload) => {
      if (op === 'uploadStageBegin') {
        throw new Error('不支持的操作: uploadStageBegin');
      }
      return origRequest(op, payload);
    };
    await assert.rejects(
      () => coord.chromeAction({ action: 'upload', ref: '44', filePath: pptxPath }),
      (err) => err?.code === 'extension_reload_required',
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Real Chrome headless: 13 MiB .pptx + 40.5 MiB .mp4 chunked streaming upload & multi-input accept disambiguation', async (t) => {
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

  // Mirrors real-world submission form where both *6 slides and *7 video trigger buttons
  // share one ancestor form with both hidden <input type="file"> mounted together (React/portal style)
  const html = `
    <!doctype html>
    <html>
      <body>
        <form id="submission-form">
          <div class="field-group" style="padding:16px;margin-bottom:24px;">
            <label>*6 商业计划书 (*格式: pdf、ppt、pptx)</label>
            <div class="uploader-box">
              <button id="btn-ppt" type="button" style="width:160px;height:40px;">选择BP文件</button>
            </div>
          </div>
          <div class="field-group" style="padding:16px;">
            <label>*7 路演视频 (*格式: mov、mp4、wmv)</label>
            <div class="uploader-box">
              <button id="btn-mp4" type="button" style="width:160px;height:40px;">选择视频文件</button>
            </div>
          </div>
          <div id="shared-hidden-inputs" style="display:none">
            <input id="input-mp4" type="file" accept=".mov,.mp4,.wmv" />
            <input id="input-ppt" type="file" accept=".pdf,.ppt,.pptx" />
          </div>
        </form>
        <script>
          window.__uploaded = { ppt: null, mp4: null };
          document.getElementById('input-ppt').addEventListener('change', (e) => {
            const f = e.target.files?.[0];
            window.__uploaded.ppt = f ? { name: f.name, size: f.size, type: f.type } : null;
          });
          document.getElementById('input-mp4').addEventListener('change', (e) => {
            const f = e.target.files?.[0];
            window.__uploaded.mp4 = f ? { name: f.name, size: f.size, type: f.type } : null;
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

    const btnPpt = obs.tree.find((n) => n.title === '选择BP文件');
    const btnMp4 = obs.tree.find((n) => n.title === '选择视频文件');
    assert.ok(btnPpt, 'PPT upload trigger button should be observed');
    assert.ok(btnMp4, 'MP4 upload trigger button should be observed');

    const CHUNK_SIZE = 512 * 1024;
    const PPT_CHUNKS = 26; // 13.0 MiB
    const MP4_CHUNKS = 81; // 40.5 MiB

    // Prepare realistic 512 KiB chunks with unique head/tail markers
    const pptHead = Buffer.alloc(CHUNK_SIZE, 0x21);
    pptHead.write('PPTX_START_13M', 0, 'latin1');
    const pptMid = Buffer.alloc(CHUNK_SIZE, 0x22);
    const pptTail = Buffer.alloc(CHUNK_SIZE, 0x23);
    pptTail.write('PPTX_END_13M!!', CHUNK_SIZE - 14, 'latin1');

    const mp4Head = Buffer.alloc(CHUNK_SIZE, 0x31);
    mp4Head.write('MP4_START_40M!', 0, 'latin1');
    const mp4Mid = Buffer.alloc(CHUNK_SIZE, 0x32);
    const mp4Tail = Buffer.alloc(CHUNK_SIZE, 0x33);
    mp4Tail.write('MP4_END_40M!!!', CHUNK_SIZE - 14, 'latin1');

    const t0 = Date.now();
    // Helper mirroring worker.js uploadStageBegin + uploadStageChunk inside page world
    const stageFile = async (uploadId, fileName, fileMime, chunkCount, headB64, midB64, tailB64) => {
      await page.evaluate(
        ({ id, fName, fMime, count, chunkSize }) => {
          const store = (globalThis.__agyStarlightUploadStaging = globalThis.__agyStarlightUploadStaging || new Map());
          store.set(id, {
            createdAt: Date.now(),
            files: [{ fileName: fName, fileMime: fMime, size: count * chunkSize, chunkCount: count, chunks: new Array(count), received: 0 }],
          });
        },
        { id: uploadId, fName: fileName, fMime: fileMime, count: chunkCount, chunkSize: CHUNK_SIZE },
      );
      for (let i = 0; i < chunkCount; i += 1) {
        const b64 = i === 0 ? headB64 : i === chunkCount - 1 ? tailB64 : midB64;
        await page.evaluate(
          ({ id, cIdx, data }) => {
            const file = globalThis.__agyStarlightUploadStaging.get(id).files[0];
            const bin = atob(data);
            const bytes = new Uint8Array(bin.length);
            for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
            if (!file.chunks[cIdx]) file.received += 1;
            file.chunks[cIdx] = bytes;
          },
          { id: uploadId, cIdx: i, data: b64 },
        );
      }
    };

    await stageFile(
      'up-ppt-13m',
      'PD-S0355+张景茜+BP.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      PPT_CHUNKS,
      pptHead.toString('base64'),
      pptMid.toString('base64'),
      pptTail.toString('base64'),
    );

    const pptCommit = await page.evaluate(
      async ({ fnSrc, snapshotId, ref }) => {
        const operate = new Function(`${fnSrc}; return operate;`)();
        return operate({
          op: 'upload',
          ref,
          uploadId: 'up-ppt-13m',
          snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 30000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c-ppt',
        });
      },
      { fnSrc: executableSrc, snapshotId: obs.snapshotId, ref: btnPpt.ref },
    );

    await stageFile(
      'up-mp4-40m',
      'PD-S0355+张景茜.mp4',
      'video/mp4',
      MP4_CHUNKS,
      mp4Head.toString('base64'),
      mp4Mid.toString('base64'),
      mp4Tail.toString('base64'),
    );

    const obs2 = await page.evaluate(async (fnSrc) => {
      const operate = new Function(`${fnSrc}; return operate;`)();
      return operate({
        op: 'observe',
        origin: location.origin,
        url: location.href,
        deadline: Date.now() + 10000,
      });
    }, executableSrc);
    const btnMp4Fresh = obs2.tree.find((n) => n.title === '选择视频文件');
    assert.ok(btnMp4Fresh, 'MP4 upload trigger button should be observed on second snapshot');

    const mp4Commit = await page.evaluate(
      async ({ fnSrc, snapshotId, ref }) => {
        const operate = new Function(`${fnSrc}; return operate;`)();
        return operate({
          op: 'upload',
          ref,
          uploadId: 'up-mp4-40m',
          snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 30000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c-mp4',
        });
      },
      { fnSrc: executableSrc, snapshotId: obs2.snapshotId, ref: btnMp4Fresh.ref },
    );
    const elapsedMs = Date.now() - t0;

    assert.equal(pptCommit.uploaded, true, `pptCommit failed: ${JSON.stringify(pptCommit)}`);
    assert.equal(pptCommit.streamed, true);
    assert.equal(pptCommit.size, PPT_CHUNKS * CHUNK_SIZE);

    assert.equal(mp4Commit.uploaded, true, `mp4Commit failed: ${JSON.stringify(mp4Commit)}`);
    assert.equal(mp4Commit.streamed, true);
    assert.equal(mp4Commit.size, MP4_CHUNKS * CHUNK_SIZE);

    const verify = await page.evaluate(async () => {
      const fPpt = document.getElementById('input-ppt').files[0];
      const fMp4 = document.getElementById('input-mp4').files[0];
      const readEdge = async (file, start, end) => new TextDecoder().decode(await file.slice(start, end).arrayBuffer());
      return {
        uploaded: window.__uploaded,
        stagingSize: globalThis.__agyStarlightUploadStaging?.size ?? -1,
        pptHead: await readEdge(fPpt, 0, 14),
        pptTail: await readEdge(fPpt, fPpt.size - 14, fPpt.size),
        mp4Head: await readEdge(fMp4, 0, 14),
        mp4Tail: await readEdge(fMp4, fMp4.size - 14, fMp4.size),
      };
    });

    assert.deepEqual(verify.uploaded.ppt, {
      name: 'PD-S0355+张景茜+BP.pptx',
      size: 13 * 1024 * 1024,
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    assert.deepEqual(verify.uploaded.mp4, {
      name: 'PD-S0355+张景茜.mp4',
      size: 40.5 * 1024 * 1024,
      type: 'video/mp4',
    });
    assert.equal(verify.pptHead, 'PPTX_START_13M');
    assert.equal(verify.pptTail, 'PPTX_END_13M!!');
    assert.equal(verify.mp4Head, 'MP4_START_40M!');
    assert.equal(verify.mp4Tail, 'MP4_END_40M!!!');
    assert.equal(verify.stagingSize, 0, 'staging map must be empty after commit (zero memory leak)');
    t.diagnostic(`Real Chrome 13.0 MiB .pptx + 40.5 MiB .mp4 streamed & committed in ${elapsedMs}ms`);
  } finally {
    await browser.close();
    server.close();
  }
});

test('Real Chrome headless: collectDeepText extracts nested Shadow DOM comments even when light DOM exceeds 200 chars', async (t) => {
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
        <div id="light-header">
          ${'视频简介与右侧推荐列表文字填充内容 '.repeat(25)}
        </div>
        <div id="bili-comments-host"></div>
        <script>
          const host = document.getElementById('bili-comments-host');
          const r1 = host.attachShadow({ mode: 'open' });
          const thread = document.createElement('div');
          r1.appendChild(thread);
          const r2 = thread.attachShadow({ mode: 'open' });
          r2.innerHTML = '<div class="comment">太感谢UP主了！M5MAX 64gb 双路 prefill 5400 decode 380！</div>';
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

    assert.match(obs.text, /\[Shadow DOM\]/, 'Must include Shadow DOM section when open shadow roots hold text');
    assert.match(obs.text, /M5MAX 64gb 双路 prefill 5400 decode 380/, 'Must extract nested Shadow DOM comment text even when light DOM > 200 chars');
  } finally {
    await browser.close();
    server.close();
  }
});

test('Real Chrome headless: cross-origin live-support chat iframe observe, fill, and send work purely in background', async (t) => {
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

  // Two separate HTTP servers on distinct ports => real browser cross-origin iframe boundary
  const chatServer = http.createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`
      <!doctype html>
      <html>
        <body style="margin:0;padding:12px;font-family:sans-serif;">
          <div id="greeting">Hi! 24/7 Live Support is online. How can we help?</div>
          <textarea id="chat-input" aria-label="Message support" style="width:260px;height:60px;"></textarea>
          <button id="chat-send" type="button">Send Message</button>
          <div id="sent-log"></div>
          <script>
            window.__sent = [];
            document.getElementById('chat-send').addEventListener('click', () => {
              const v = document.getElementById('chat-input').value;
              window.__sent.push(v);
              document.getElementById('sent-log').textContent = 'SENT:' + v;
            });
          </script>
        </body>
      </html>
    `);
  });
  await new Promise((resolve) => chatServer.listen(0, '127.0.0.1', resolve));
  const chatPort = chatServer.address().port;

  const mainServer = http.createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`
      <!doctype html>
      <html>
        <body>
          <h1>Proxy Dashboard</h1>
          <iframe id="support-frame" src="http://127.0.0.1:${chatPort}/widget" width="360" height="240"></iframe>
        </body>
      </html>
    `);
  });
  await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
  const mainPort = mainServer.address().port;

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.goto(`http://127.0.0.1:${mainPort}/`, { waitUntil: 'networkidle' });

    const subFrame = page.frames().find((f) => f.url().includes(`:${chatPort}/widget`));
    assert.ok(subFrame, 'Cross-origin support chat iframe must be mounted');

    // Verify top-level cannot access cross-origin iframe directly (proving true SOP boundary)
    const sopBlocked = await page.evaluate(() => {
      try {
        void document.getElementById('support-frame').contentDocument.body;
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(sopBlocked, true, 'Main document must be blocked by SOP from touching cross-origin iframe');

    // Run page.js observe inside the cross-origin iframe with allowSubframe: true
    const subObs = await subFrame.evaluate(async ({ fnSrc, topUrl, topOrigin }) => {
      const operate = new Function(`${fnSrc}; return operate;`)();
      return operate({
        op: 'observe',
        allowSubframe: true,
        url: topUrl,
        origin: topOrigin,
        deadline: Date.now() + 10000,
      });
    }, { fnSrc: executableSrc, topUrl: `http://127.0.0.1:${mainPort}/`, topOrigin: `http://127.0.0.1:${mainPort}` });

    assert.equal(subObs.isSubframe, true);
    assert.equal(subObs.frameOrigin, `http://127.0.0.1:${chatPort}`);
    assert.match(subObs.text, /24\/7 Live Support is online/);
    const inputNode = subObs.tree.find((n) => n.title === 'Message support');
    const sendNode = subObs.tree.find((n) => n.title === 'Send Message');
    assert.ok(inputNode && sendNode, 'Cross-origin iframe controls must be observed');

    // Fill message & click Send inside the cross-origin iframe purely in DOM (zero mouse)
    const msg = 'Hi, please replace proxy #2789551 with a native US residential IP.';
    const fillRes = await subFrame.evaluate(
      async ({ fnSrc, subObs, ref, text }) => {
        const operate = new Function(`${fnSrc}; return operate;`)();
        return operate({
          op: 'fill',
          ref,
          text,
          isSubframe: true,
          allowSubframe: true,
          frameOrigin: subObs.frameOrigin,
          frameUrl: subObs.frameUrl,
          snapshotId: subObs.snapshotId,
          url: subObs.frameUrl,
          origin: subObs.frameOrigin,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'sub-fill',
        });
      },
      { fnSrc: executableSrc, subObs, ref: inputNode.ref, text: msg },
    );
    assert.equal(fillRes.fieldVerified, true);

    const subObs2 = await subFrame.evaluate(async ({ fnSrc, topUrl, topOrigin }) => {
      const operate = new Function(`${fnSrc}; return operate;`)();
      return operate({ op: 'observe', allowSubframe: true, url: topUrl, origin: topOrigin, deadline: Date.now() + 10000 });
    }, { fnSrc: executableSrc, topUrl: `http://127.0.0.1:${mainPort}/`, topOrigin: `http://127.0.0.1:${mainPort}` });
    const sendNode2 = subObs2.tree.find((n) => n.title === 'Send Message');

    const clickRes = await subFrame.evaluate(
      async ({ fnSrc, subObs2, ref }) => {
        const operate = new Function(`${fnSrc}; return operate;`)();
        return operate({
          op: 'click',
          ref,
          isSubframe: true,
          allowSubframe: true,
          frameOrigin: subObs2.frameOrigin,
          frameUrl: subObs2.frameUrl,
          snapshotId: subObs2.snapshotId,
          url: subObs2.frameUrl,
          origin: subObs2.frameOrigin,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'sub-click',
        });
      },
      { fnSrc: executableSrc, subObs2, ref: sendNode2.ref },
    );
    assert.equal(clickRes.dispatched, true);

    const sent = await subFrame.evaluate(() => window.__sent);
    assert.deepEqual(sent, [msg], 'Message must be sent inside cross-origin live-support iframe');
  } finally {
    await browser.close();
    mainServer.close();
    chatServer.close();
  }
});
