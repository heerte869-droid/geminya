import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore, DEFAULT_CONFIG, DEFAULT_HELPER_PATH } from '../lib/config-store.js';
import { NativeClient } from '../lib/native-client.js';

test('ConfigStore defaults permissionMode to standard and persists all 3 tiers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'geminya-perm-'));
  try {
    assert.equal(DEFAULT_CONFIG.permissionMode, 'standard');
    const store = new ConfigStore(dir);
    await store.load();
    assert.equal(store.current.permissionMode, 'standard');

    await store.update({ permissionMode: 'elevated' });
    assert.equal(store.current.permissionMode, 'elevated');

    const reloaded = new ConfigStore(dir);
    await reloaded.load();
    assert.equal(reloaded.current.permissionMode, 'elevated');

    await reloaded.update({ permissionMode: 'full' });
    assert.equal(reloaded.current.permissionMode, 'full');

    // Invalid value is ignored and preserves previous valid value
    await reloaded.update({ permissionMode: 'root' });
    assert.equal(reloaded.current.permissionMode, 'full');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test(
  'live native starlight-helper enforces standard, elevated, and full permission tiers',
  { skip: process.platform !== 'darwin' },
  async () => {
    const client = new NativeClient({ helperPath: DEFAULT_HELPER_PATH });
    try {
      await client.start();

      // 1. Default session starts in standard mode
      const started = await client.request('session.start', {
        privateSkyLight: false,
        permissionMode: 'standard',
      });
      assert.equal(started.permissionMode, 'standard');

      // Standard mode rejects Terminal & Codex
      await assert.rejects(
        () => client.request('windows.list', { bundleId: 'com.apple.Terminal', deniedOrigins: [] }),
        { code: 'forbidden_target' }
      );
      await assert.rejects(
        () => client.request('windows.list', { bundleId: 'com.openai.codex', deniedOrigins: [] }),
        { code: 'forbidden_target' }
      );

      // policy.configure refuses untrusted (non-userInitiated) calls
      await assert.rejects(
        () => client.request('policy.configure', { permissionMode: 'full' }),
        { code: 'user_required' }
      );

      // 2. Switch live to elevated mode via trusted userInitiated command
      const elev = await client.request('policy.configure', {
        userInitiated: true,
        permissionMode: 'elevated',
      });
      assert.equal(elev.permissionMode, 'elevated');
      const stElev = await client.request('status', {});
      assert.equal(stElev.permissionMode, 'elevated');

      // Elevated mode allows finding Terminal & System Settings, and does NOT throw forbidden_target for Codex
      const termFound = await client.request('apps.find', { query: 'Terminal' });
      assert.ok(
        termFound.apps.some((a) => a.bundleId === 'com.apple.Terminal'),
        'Expected com.apple.Terminal to be discoverable in elevated mode'
      );
      try {
        await client.request('windows.list', { bundleId: 'com.openai.codex', deniedOrigins: [] });
      } catch (err) {
        assert.notEqual(
          err.code,
          'forbidden_target',
          `com.openai.codex should not hit forbidden_target in elevated mode (got ${err.code})`
        );
      }

      // Elevated mode STILL blocks 1Password / Keychain / Antigravity
      await assert.rejects(
        () => client.request('windows.list', { bundleId: 'com.1password.1password', deniedOrigins: [] }),
        { code: 'forbidden_target' }
      );
      await assert.rejects(
        () => client.request('windows.list', { bundleId: 'com.google.antigravity', deniedOrigins: [] }),
        { code: 'forbidden_target' }
      );

      // 3. Switch live to full mode via trusted userInitiated command
      const full = await client.request('policy.configure', {
        userInitiated: true,
        permissionMode: 'full',
      });
      assert.equal(full.permissionMode, 'full');

      // Full mode does NOT throw forbidden_target even on keychain / antigravity
      for (const b of ['com.apple.keychainaccess', 'com.google.antigravity']) {
        try {
          await client.request('windows.list', { bundleId: b, deniedOrigins: [] });
        } catch (err) {
          assert.notEqual(
            err.code,
            'forbidden_target',
            `${b} should not hit forbidden_target in full mode (got ${err.code})`
          );
        }
      }
    } finally {
      await client.dispose();
    }
  }
);
