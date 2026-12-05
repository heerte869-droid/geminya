import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DEFAULT_HELPER_PATH } from '../lib/config-store.js';
import { NativeClient } from '../lib/native-client.js';

const isMac = process.platform === 'darwin';

test('macOS native helper --self-test passes all assertions', { skip: !isMac }, () => {
  const res = spawnSync(DEFAULT_HELPER_PATH, ['--self-test'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout.trim());
  assert.ok(parsed.result.passed >= 340, `Expected >= 340 passed assertions, got ${parsed.result.passed}`);
  assert.equal(parsed.result.guiActions, 0);
  assert.equal(parsed.result.permissionPrompts, 0);
});

test('NativeClient connects to real Starlight Cursor helper and configures overlay cleanly', { skip: !isMac }, async () => {
  const client = new NativeClient({ helperPath: DEFAULT_HELPER_PATH, startupMs: 10_000 });
  try {
    const status = await client.request('status', {});
    assert.equal(status.protocol, 1);
    assert.equal(status.version, '1.0.0');
    assert.equal(status.product, 'starlight-cursor');
    assert.equal(typeof status.permissions.accessibility, 'boolean');
    assert.equal(typeof status.permissions.screenCapture, 'boolean');

    const configured = await client.request('overlay.configure', {
      mode: 'companion',
      variant: 'large',
      size: 52,
      holdMs: 1600,
      reducedMotion: false,
    });
    assert.equal(configured.mode, 'companion');
    assert.equal(configured.variant, 'large');
    assert.equal(configured.size, 52);
    assert.equal(configured.reducedMotion, false);

    const switched = await client.request('overlay.artwork', { variant: 'mini' });
    assert.equal(switched.variant, 'mini');

    const instant = await client.request('overlay.motion', { reducedMotion: true });
    assert.equal(instant.reducedMotion, true);

    const paused = await client.request('pause', {});
    assert.equal(paused.paused, true);
  } finally {
    await client.dispose();
  }
});

test('NativeClient rejects missing executable cleanly', async () => {
  const client = new NativeClient({ helperPath: '/nonexistent/starlight-helper' });
  await assert.rejects(() => client.request('status', {}), { code: 'helper_missing' });
});
