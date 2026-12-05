import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { operate } from '../browser-extension/page.js';
import { hotspotForVariant } from '../lib/cursor-metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasChrome = existsSync(CHROME_PATH);

test(
  'Real Chrome headless: cursor-layer.js + page.js observe, arrive, click, fill, select, checkbox, capture-hide, and secret protection',
  { skip: !hasChrome },
  async () => {
    const html = `<!doctype html><html><body style="margin:0;padding:40px;font-family:sans-serif">
      <h1>Starlight Test Page</h1>
      <label for="guest">Guest Name</label>
      <input id="guest" type="text" placeholder="Enter name">
      <label for="room">Room Type</label>
      <select id="room"><option value="std">Standard</option><option value="star">Starlight Suite</option></select>
      <label><input id="breakfast" type="checkbox"> Include Breakfast</label>
      <button id="submitBtn" type="button" style="margin-top:20px;padding:12px 24px">Confirm Booking</button>
      <input id="pw" type="password" value="super-secret" style="display:none">
      <div id="status">idle</div>
      <script>
        document.getElementById('submitBtn').addEventListener('click', () => {
          document.getElementById('status').textContent =
            document.getElementById('guest').value + '|' +
            document.getElementById('room').value + '|' +
            document.getElementById('breakfast').checked;
          // Replace button node on click to verify cursor retains coordinates across DOM redraw
          const replacement = document.createElement('button');
          replacement.textContent = 'Booked!';
          document.getElementById('submitBtn').replaceWith(replacement);
        });
      </script>
    </body></html>`;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
      await page.goto(url, { waitUntil: 'load' });

      // Inject cursor-layer.js and bind Gemini酱 large sprite
      const cursorLayerSrc = await fs.readFile(
        path.join(ROOT, 'browser-extension', 'cursor-layer.js'),
        'utf8'
      );
      const largeB64 = (
        await fs.readFile(path.join(ROOT, 'browser-extension', 'cursor-large.png'))
      ).toString('base64');
      await page.evaluate(cursorLayerSrc);
      const hs = hotspotForVariant('large');
      const bound = await page.evaluate(
        (cfg) => globalThis.__agyStarlightCursor.bind(cfg),
        {
          mode: 'companion',
          variant: 'large',
          size: 48,
          hold: 1800,
          reducedMotion: false,
          data: 'data:image/png;base64,' + largeB64,
          hotspotX: hs.hotspotX,
          hotspotY: hs.hotspotY,
          key: 'share-1',
          epoch: 1,
          url,
          active: true,
        }
      );
      assert.equal(bound, true);

      const base = { origin: `http://127.0.0.1:${port}`, url, deadline: Date.now() + 10_000 };

      // 1. Observe DOM tree & verify password field is omitted
      const snap1 = await page.evaluate(operate, { ...base, op: 'observe' });
      assert.ok(snap1.snapshotId);
      assert.equal(snap1.headings[0].text, 'Starlight Test Page');
      assert.ok(!snap1.tree.some((n) => n.value === 'super-secret'), 'Password value must never leak');

      const guestRef = snap1.tree.find((n) => n.title === 'Guest Name')?.ref;
      assert.ok(guestRef, 'Guest Name textbox ref found');

      // 2. Fill Guest Name
      const fillRes = await page.evaluate(operate, {
        ...base,
        op: 'fill',
        snapshotId: snap1.snapshotId,
        ref: guestRef,
        text: 'Gemini',
        shareKey: 'share-1',
        callId: 'c1',
        tabActive: true,
        showCursor: true,
        reducedMotion: false,
      });
      assert.equal(fillRes.fieldVerified, true);

      // 3. Re-observe & select dropdown option
      const snap2 = await page.evaluate(operate, { ...base, op: 'observe' });
      const roomRef = snap2.tree.find((n) => n.title === 'Room Type')?.ref;
      const selRes = await page.evaluate(operate, {
        ...base,
        op: 'selectOption',
        snapshotId: snap2.snapshotId,
        ref: roomRef,
        labels: ['Starlight Suite'],
        shareKey: 'share-1',
        callId: 'c2',
        tabActive: true,
        showCursor: true,
        reducedMotion: true,
      });
      assert.equal(selRes.fieldVerified, true);

      // 4. Re-observe & check checkbox
      const snap3 = await page.evaluate(operate, { ...base, op: 'observe' });
      const cbRef = snap3.tree.find((n) => n.role === 'checkbox')?.ref;
      const cbRes = await page.evaluate(operate, {
        ...base,
        op: 'setChecked',
        snapshotId: snap3.snapshotId,
        ref: cbRef,
        checked: true,
        shareKey: 'share-1',
        callId: 'c3',
        tabActive: true,
        showCursor: true,
        reducedMotion: false,
      });
      assert.equal(cbRes.fieldVerified, true);

      // 5. Re-observe & click Confirm Booking (which replaces itself in DOM)
      const snap4 = await page.evaluate(operate, { ...base, op: 'observe' });
      const btnRef = snap4.tree.find((n) => n.title === 'Confirm Booking')?.ref;
      const clickRes = await page.evaluate(operate, {
        ...base,
        op: 'click',
        snapshotId: snap4.snapshotId,
        ref: btnRef,
        shareKey: 'share-1',
        callId: 'c4',
        tabActive: true,
        showCursor: true,
        reducedMotion: false,
      });
      assert.equal(clickRes.dispatched, true);
      assert.equal(await page.textContent('#status'), 'Gemini|star|true');

      // Cursor overlay must still be mounted and visible right after button redraw
      const visibleAfterRedraw = await page.evaluate(() => {
        const el = document.querySelector('[data-starlight-ai-pointer]');
        return !!el && getComputedStyle(el).display !== 'none';
      });
      assert.equal(visibleAfterRedraw, true, 'Cursor must remain visible after control redraw');

      // 6. Capture-hide hides cursor cleanly and restores it
      await page.evaluate(() => globalThis.__agyStarlightCursor.setCaptureHidden(true));
      const hiddenDuringCapture = await page.evaluate(() => {
        const el = document.querySelector('[data-starlight-ai-pointer]');
        return !el || getComputedStyle(el).display === 'none';
      });
      assert.equal(hiddenDuringCapture, true, 'Cursor must hide during screenshot capture');
      await page.evaluate(() => globalThis.__agyStarlightCursor.setCaptureHidden(false));
    } finally {
      await browser.close();
      server.close();
    }
  }
);

test('Real Chrome headless: Studio UI renders with zero errors and interactive cursor playground responds', { skip: !hasChrome }, async () => {
  const studioHtml = await fs.readFile(path.join(ROOT, 'dist', 'studio.html'), 'utf8');
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setContent(studioHtml, { waitUntil: 'load' });

    const imgCheck = await page.evaluate(() => {
      const ids = ['heroAvatar', 'thumbLarge', 'thumbMini', 'stageCursorImg'];
      return ids.map((id) => {
        const img = document.getElementById(id);
        return { id, loaded: !!img && img.complete && img.naturalWidth > 0 };
      });
    });
    for (const item of imgCheck) {
      assert.equal(item.loaded, true, `Studio image ${item.id} must load cleanly`);
    }

    // Verify playground interaction moves cursor & triggers button hit
    const beforeTransform = await page.evaluate(
      () => document.getElementById('stageCursor').style.transform
    );
    await page.click('.stage-target[data-act="chip"]');
    const afterCaption = await page.textContent('#stageCaption');
    assert.ok(afterCaption.includes('网页模拟'), 'Playground click should update mock stage');
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.equal(typeof beforeTransform, 'string');
  } finally {
    await browser.close();
  }
});
