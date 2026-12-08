import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PolicyError,
  PolicyStore,
  actionDigest,
  assertLocalEndpoint,
  assertNotControlPlane,
  assertSafeTarget,
  assertWorkspacePath,
  normalizeCoordinates,
  validateAction,
} from '../lib/security.js';

test('assertSafeTarget enforces standard, elevated, and full permission tiers', () => {
  // Tier 1: standard (default) blocks terminals, settings, AI apps, credentials, and host control-plane
  for (const denied of [
    'com.apple.Terminal',
    'com.googlecode.iterm2',
    'dev.warp.Warp-Stable',
    'com.1password.1password',
    'com.apple.keychainaccess',
    'com.apple.systempreferences',
    'com.google.antigravity',
    'local.antigravity.starlight-cursor.helper',
    'com.deepseek.dsh',
    'com.openai.chat',
    'com.openai.codex',
    'com.apple.security.agent',
  ]) {
    assert.throws(() => assertSafeTarget(denied), { code: 'target_denied' }, `Expected ${denied} to be denied in standard`);
    assert.throws(() => assertSafeTarget(denied, 'standard'), { code: 'target_denied' });
  }
  for (const allowed of ['com.apple.calculator', 'com.apple.TextEdit', 'com.google.Chrome']) {
    assert.equal(assertSafeTarget(allowed), allowed);
  }

  // Tier 2: elevated allows AI apps, terminals, and System Settings, while still blocking credentials & host
  for (const elevatedAllowed of [
    'com.apple.Terminal',
    'com.googlecode.iterm2',
    'dev.warp.Warp-Stable',
    'com.apple.systempreferences',
    'com.apple.SystemSettings',
    'com.openai.codex',
    'com.openai.chat',
    'com.deepseek.dsh',
    'com.anthropic.claudefordesktop',
  ]) {
    assert.equal(assertSafeTarget(elevatedAllowed, 'elevated'), elevatedAllowed);
  }
  for (const stillDenied of [
    'com.1password.1password',
    'com.apple.keychainaccess',
    'com.apple.security.agent',
    'com.google.antigravity',
    'local.antigravity.starlight-cursor.helper',
  ]) {
    assert.throws(
      () => assertSafeTarget(stillDenied, 'elevated'),
      { code: 'target_denied' },
      `Expected ${stillDenied} to remain denied in elevated`
    );
  }

  // Tier 3: full allows all valid macOS app bundleIds
  for (const fullAllowed of [
    'com.apple.Terminal',
    'com.openai.codex',
    'com.1password.1password',
    'com.apple.keychainaccess',
    'com.google.antigravity',
  ]) {
    assert.equal(assertSafeTarget(fullAllowed, 'full'), fullAllowed);
  }

  assert.throws(() => assertSafeTarget('com.apple.TextEdit', 'invalid'), {
    code: 'invalid_permission_mode',
  });
});

test('validateAction enforces schema, authority exclusion, and bounds', () => {
  const valid = validateAction({ action: 'click', elementRef: 'ref-1', snapshotId: 'snap-1' });
  assert.equal(valid.action, 'click');

  assert.throws(() => validateAction({ action: 'click', elementRef: 'r1', userInitiated: true }), {
    code: 'invalid_action',
  });
  assert.throws(() => validateAction({ action: 'click', elementRef: 'r1', x: 500, y: 500, relative: true }), {
    code: 'invalid_action',
  });
  assert.throws(() => validateAction({ action: 'click', x: 1000, y: 500, relative: true }), {
    code: 'invalid_action',
  });
  assert.throws(() => validateAction({ action: 'navigate', url: 'javascript:alert(1)' }), {
    code: 'url_denied',
  });
  assert.throws(() => validateAction({ action: 'navigate', url: 'https://user:pass@example.com' }), {
    code: 'url_denied',
  });
  assert.throws(() => validateAction({ action: 'axAction', axAction: 'evalJS' }), {
    code: 'invalid_action',
  });
  assert.equal(validateAction({ action: 'axAction', axAction: 'AXPress' }).axAction, 'AXPress');
  assert.equal(actionDigest({ b: 2, a: 1 }), actionDigest({ a: 1, b: 2 }));
});

test('assertLocalEndpoint only accepts loopback CDP URLs', () => {
  assert.equal(assertLocalEndpoint('http://127.0.0.1:9222').host, '127.0.0.1:9222');
  assert.equal(assertLocalEndpoint('http://[::1]:9222/json/version').port, '9222');
  assert.throws(() => assertLocalEndpoint('http://localhost:9222'), { code: 'endpoint_denied' });
  assert.throws(() => assertLocalEndpoint('http://192.168.1.5:9222'), { code: 'endpoint_denied' });
  assert.throws(() => assertLocalEndpoint('http://127.0.0.1:9222/secret'), { code: 'endpoint_denied' });
  assert.throws(
    () =>
      assertLocalEndpoint('ws://127.0.0.1:9223/devtools/browser/abc', {
        websocket: true,
        sameAuthority: 'http://127.0.0.1:9222',
      }),
    { code: 'endpoint_denied' }
  );
});

test('assertNotControlPlane blocks Antigravity control plane across aliases', () => {
  const denied = ['http://localhost:5387'];
  assert.throws(() => assertNotControlPlane('http://127.0.0.1:5387/healthz', denied), {
    code: 'control_plane_denied',
  });
  assert.throws(() => assertNotControlPlane('http://evil.example:5387/', denied), {
    code: 'control_plane_denied',
  });
  assert.equal(assertNotControlPlane('https://example.com/app', denied).origin, 'https://example.com');
});

test('assertWorkspacePath confines uploads and blocks symlink escapes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ws-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-out-'));
  try {
    const okFile = path.join(root, 'hello.txt');
    const extFile = path.join(outside, 'secret.txt');
    const linkFile = path.join(root, 'escape.txt');
    await fs.writeFile(okFile, 'hello');
    await fs.writeFile(extFile, 'secret');
    await fs.symlink(extFile, linkFile);

    assert.equal(await assertWorkspacePath(root, 'hello.txt'), await fs.realpath(okFile));
    await assert.rejects(() => assertWorkspacePath(root, '../secret.txt'), { code: 'path_denied' });
    await assert.rejects(() => assertWorkspacePath(root, 'escape.txt'), { code: 'path_denied' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('PolicyStore enforces grants, user-only resume, and single-use tokens', () => {
  let now = 1000;
  const store = new PolicyStore({ now: () => now, ttlMs: 5000 });
  const id = { sessionId: 's1', agentId: 'a1', bundleId: 'com.apple.calculator' };

  assert.throws(() => store.require({ ...id, access: 'read' }), { code: 'access_required' });
  store.grant({ ...id, access: 'control' });
  assert.equal(store.require({ ...id, access: 'read' }).read, true);

  const token = store.issueConfirmation({ ...id, snapshotId: 'snap1', action: 'click' });
  assert.equal(store.consumeConfirmation(token, { ...id, snapshotId: 'snap1', action: 'click' }), true);
  assert.throws(
    () => store.consumeConfirmation(token, { ...id, snapshotId: 'snap1', action: 'click' }),
    { code: 'confirmation_required' }
  );

  store.pause();
  assert.throws(() => store.resume({}), { code: 'user_required' });
  store.resume({ userInitiated: true });
  assert.equal(store.paused, false);
});

test('normalizeCoordinates maps 0..999 accurately', () => {
  const out = normalizeCoordinates(
    { action: 'click', x: 500, y: 250, relative: true },
    { width: 800, height: 600 }
  );
  assert.equal(out.relative, false);
  assert.equal(out.x, 400);
  assert.equal(out.y, 150);
  assert.throws(() => normalizeCoordinates({ action: 'click', x: 100, y: 100, relative: true }, null), PolicyError);
});
