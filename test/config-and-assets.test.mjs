import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../lib/config-store.js';
import { EXTENSION_ID, EXTENSION_PUBLIC_KEY } from '../lib/extension-id.js';
import { getCursorMetrics, hotspotForVariant } from '../lib/cursor-metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parsePngHeader(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Valid PNG signature');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25], // 6 = RGBA
  };
}

test('all cursor and icon PNG assets are valid RGBA transparent PNGs with expected dimensions', async () => {
  const expected = [
    ['assets/cursor-starlight-large.png', 1024, 1024],
    ['assets/cursor-starlight-mini.png', 512, 512],
    ['assets/logo.png', 512, 512],
    ['native/cursor-starlight-large.png', 1024, 1024],
    ['native/cursor-starlight-mini.png', 512, 512],
    ['browser-extension/cursor-large.png', 384, 384],
    ['browser-extension/cursor-mini.png', 256, 256],
    ['browser-extension/icons/agy-128.png', 128, 128],
    ['browser-extension/icons/agy-48.png', 48, 48],
    ['browser-extension/icons/agy-32.png', 32, 32],
    ['browser-extension/icons/agy-16.png', 16, 16],
  ];
  for (const [rel, w, h] of expected) {
    const buf = await fs.readFile(path.join(ROOT, rel));
    const hdr = parsePngHeader(buf);
    assert.equal(hdr.width, w, `${rel} width`);
    assert.equal(hdr.height, h, `${rel} height`);
    assert.equal(hdr.colorType, 6, `${rel} must be RGBA (colorType 6)`);
  }
});

test('calibrated hotspots are valid top-left pointer coordinates', () => {
  const m = getCursorMetrics();
  for (const key of ['large', 'mini']) {
    const hs = hotspotForVariant(key);
    assert.equal(hs.hotspotX, m[key].hotspotX);
    assert.ok(hs.hotspotX > 0.02 && hs.hotspotX < 0.2, `${key} hotspotX in range`);
    assert.ok(hs.hotspotY > 0.02 && hs.hotspotY < 0.2, `${key} hotspotY in range`);
  }
});

test('Chrome extension manifest public key derives exact EXTENSION_ID', async () => {
  const manifest = JSON.parse(
    await fs.readFile(path.join(ROOT, 'browser-extension', 'manifest.json'), 'utf8')
  );
  assert.equal(manifest.key, EXTENSION_PUBLIC_KEY);
  const der = Buffer.from(manifest.key, 'base64');
  const hash = createHash('sha256').update(der).digest();
  const alphabet = 'abcdefghijklmnop';
  let derived = '';
  for (let i = 0; i < 16; i++) {
    derived += alphabet[(hash[i] >> 4) & 0xf] + alphabet[hash[i] & 0xf];
  }
  assert.equal(derived, EXTENSION_ID);
});

test('Studio UI bundle is self-contained, CSP-clean, and under size cap', async () => {
  const html = await fs.readFile(path.join(ROOT, 'dist', 'studio.html'), 'utf8');
  assert.ok(Buffer.byteLength(html) > 100_000 && Buffer.byteLength(html) < 5 * 1024 * 1024);
  assert.ok(html.includes('__STARLIGHT_ASSETS__'));
  assert.ok(html.includes('__STARLIGHT_HOTSPOTS__'));
  assert.ok(!/<script[^>]+src=/i.test(html), 'No external script tags allowed under CSP');
  assert.ok(!/<link[^>]+rel="stylesheet"/i.test(html), 'No external stylesheets allowed under CSP');

  const zipStat = await fs.stat(
    path.join(ROOT, 'dist', 'Antigravity-Starlight-Chrome-Extension.zip')
  );
  assert.ok(zipStat.size > 50_000);
});

test('ConfigStore persists atomically, clamps ranges, and validates CDP endpoint', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cfg-'));
  try {
    const store = new ConfigStore(dir);
    await store.load();
    await store.update({
      cursorSize: 999,
      cursorHoldMs: 50,
      overlayMode: 'clean',
      cursorVariant: 'mini',
      reducedMotion: true,
      browserEndpoint: 'http://127.0.0.1:9222',
    });
    assert.equal(store.current.cursorSize, 128);
    assert.equal(store.current.cursorHoldMs, 300);
    assert.equal(store.current.overlayMode, 'clean');
    assert.equal(store.current.cursorVariant, 'mini');
    assert.equal(store.current.reducedMotion, true);

    await assert.rejects(() => store.update({ browserEndpoint: 'http://evil.com:9222' }), {
      code: 'endpoint_denied',
    });

    const reloaded = new ConfigStore(dir);
    await reloaded.load();
    assert.equal(reloaded.current.cursorSize, 128);
    assert.equal(reloaded.current.browserEndpoint, 'http://127.0.0.1:9222');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
