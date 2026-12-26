import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { StarlightCoordinator } from '../lib/coordinator.js';
import { DEFAULT_CONFIG, DEFAULT_HELPER_PATH } from '../lib/config-store.js';
import { NativeClient } from '../lib/native-client.js';

function makeMockNative({ onAction } = {}) {
  const emitter = new EventEmitter();
  const calls = [];
  let seq = 0;

  const sampleTree = [
    { ref: 'ax-win', role: 'AXWindow', title: 'Codex', frame: { x: 0, y: 0, width: 1000, height: 700 }, enabled: true },
    {
      ref: 'ax-session',
      role: 'AXPopUpButton',
      title: 'Session Alpha',
      frame: { x: 20, y: 12, width: 180, height: 28 },
      enabled: true,
      actions: ['AXPress'],
    },
    {
      ref: 'ax-input',
      role: 'AXTextArea',
      title: 'Message input',
      value: 'hello world\nsecond line',
      valueSettable: true,
      frame: { x: 40, y: 600, width: 820, height: 64 },
      enabled: true,
    },
    {
      ref: 'ax-btn-queue',
      role: 'AXButton',
      title: '排队',
      frame: { x: 880, y: 612, width: 64, height: 32 },
      enabled: true,
      actions: ['AXPress'],
    },
    {
      ref: 'ax-btn-steer',
      role: 'AXButton',
      title: '引导',
      frame: { x: 800, y: 612, width: 64, height: 32 },
      enabled: true,
      actions: ['AXPress'],
    },
  ];

  const postSubmitTree = [
    sampleTree[0],
    sampleTree[1],
    { ...sampleTree[2], value: '' },
    sampleTree[4],
  ];

  return Object.assign(emitter, {
    calls,
    connected: true,
    async start() {
      this.connected = true;
    },
    pauseNow() {},
    async dispose() {},
    async request(method, params = {}) {
      calls.push({ method, params });
      if (method === 'session.start') {
        return { paused: false, escapeStopAvailable: true, privateInput: { available: true, enabled: params.privateSkyLight === true } };
      }
      if (method === 'overlay.configure') {
        return { configured: true };
      }
      if (method === 'observe') {
        seq += 1;
        const tree = params.maxNodes === 400 ? postSubmitTree : sampleTree;
        return {
          snapshotId: `snap-${seq}`,
          observedAt: Date.now(),
          bundleId: params.bundleId,
          windowId: 101,
          frontmost: false,
          paused: params.allowPaused === true && this.forcePaused === true,
          frame: { x: 0, y: 0, width: 1000, height: 700 },
          tree,
        };
      }
      if (method === 'action') {
        if (onAction) return onAction(params);
        seq += 1;
        return {
          dispatch: { verified: true, route: 'ax-press' },
          snapshot: {
            snapshotId: `snap-${seq}`,
            observedAt: Date.now(),
            bundleId: params.bundleId,
            windowId: 101,
            frontmost: false,
            frame: { x: 0, y: 0, width: 1000, height: 700 },
            tree: postSubmitTree,
          },
        };
      }
      return {};
    },
  });
}

async function makeCoord(nativeClient) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'starlight-native-cua-'));
  const coord = new StarlightCoordinator({
    dataDir: tmpDir,
    workspace: tmpDir,
    nativeClient,
    deniedOrigins: ['http://127.0.0.1:59999'],
  });
  await coord.configStore.load();
  return { coord, tmpDir };
}

test('DEFAULT_CONFIG enables privateSkyLight by default for validated macOS hosts', () => {
  assert.equal(DEFAULT_CONFIG.privateSkyLight, true);
});

test('nativeObserve compact=true returns flat tuples and works read-only while paused, while nativeAction stays blocked', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only native coordinator test');
    return;
  }
  const native = makeMockNative();
  const { coord, tmpDir } = await makeCoord(native);
  try {
    // 1. Compact observe while active
    const obs = await coord.nativeObserve({
      bundleId: 'com.apple.TextEdit',
      interactiveOnly: true,
      compact: true,
    });
    assert.equal(obs.format, 'compact-tuple');
    assert.deepEqual(obs.columns, ['ref', 'role', 'label', 'frame', 'value']);
    assert.equal(obs.tree, undefined);
    assert.ok(Array.isArray(obs.elements) && obs.elements.length >= 4);
    const inputTuple = obs.elements.find((row) => row[1] === 'AXTextArea');
    assert.ok(inputTuple, 'AXTextArea tuple must be present');
    assert.equal(inputTuple[2], 'Message input');
    assert.equal(inputTuple[4], 'hello world second line');

    // 2. Pause: read-only nativeObserve MUST still succeed with paused=true, while nativeAction MUST reject
    await coord.configStore.update({ paused: true });
    native.forcePaused = true;
    const pausedObs = await coord.nativeObserve({
      bundleId: 'com.apple.TextEdit',
      compact: true,
    });
    assert.equal(pausedObs.paused, true);
    assert.equal(pausedObs.format, 'compact-tuple');
    const lastObserveCall = [...native.calls].reverse().find((c) => c.method === 'observe');
    assert.equal(lastObserveCall.params.allowPaused, true);

    await assert.rejects(
      () =>
        coord.nativeAction({
          bundleId: 'com.apple.TextEdit',
          snapshotId: obs.snapshotId,
          action: 'click',
          target: { role: 'AXButton', title: '排队' },
        }),
      { code: 'paused' }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('nativeAction assertTarget aborts before mutating state on session mismatch and proceeds on exact match', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only native coordinator test');
    return;
  }
  const native = makeMockNative();
  const { coord, tmpDir } = await makeCoord(native);
  try {
    const obs = await coord.nativeObserve({
      bundleId: 'com.apple.TextEdit',
      interactiveOnly: true,
      compact: true,
    });

    // Mismatched session title -> assertion_failed before any native action call
    await assert.rejects(
      () =>
        coord.nativeAction({
          bundleId: 'com.apple.TextEdit',
          snapshotId: obs.snapshotId,
          assertTarget: { role: 'AXPopUpButton', title: 'Session Wrong' },
          action: 'batch',
          steps: [
            { action: 'setValue', target: { role: 'AXTextArea' }, value: 'should not send' },
            { action: 'click', target: { role: 'AXButton', title: '排队' } },
          ],
        }),
      (err) => {
        assert.equal(err.code, 'assertion_failed');
        assert.equal(err.details?.notDispatched, true);
        assert.equal(err.details?.actualControls?.[0]?.title, 'Session Alpha');
        return true;
      }
    );
    assert.equal(
      native.calls.filter((c) => c.method === 'action').length,
      0,
      'Zero native action calls should fire when assertTarget fails'
    );

    // Matching session title -> succeeds cleanly and returns compact post-action snapshot
    const ok = await coord.nativeAction({
      bundleId: 'com.apple.TextEdit',
      snapshotId: obs.snapshotId,
      assertTarget: { role: 'AXPopUpButton', title: 'Session Alpha' },
      action: 'click',
      target: { role: 'AXButton', title: '排队' },
      compact: true,
    });
    assert.equal(ok.dispatch.verified, true);
    assert.equal(ok.snapshot.format, 'compact-tuple');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('interrupted nativeAction attaches read-only postState probe to error details', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only native coordinator test');
    return;
  }
  const native = makeMockNative({
    onAction() {
      const err = new Error('Action interrupted mid-flight');
      err.code = 'action_uncertain';
      throw err;
    },
  });
  const { coord, tmpDir } = await makeCoord(native);
  try {
    const obs = await coord.nativeObserve({ bundleId: 'com.apple.TextEdit', compact: true });
    await assert.rejects(
      () =>
        coord.nativeAction({
          bundleId: 'com.apple.TextEdit',
          snapshotId: obs.snapshotId,
          action: 'click',
          target: { role: 'AXButton', title: '排队' },
        }),
      (err) => {
        assert.equal(err.code, 'action_uncertain');
        assert.ok(err.details?.postState, 'postState probe must be attached on action_uncertain');
        assert.equal(err.details.postState.windowTitle, 'Codex');
        assert.equal(err.details.postState.textInputs[0].isEmpty, true);
        assert.deepEqual(err.details.postState.buttons, ['引导']);
        return true;
      }
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('live starlight-helper windows.list exposes manualAccessibilityRetried & offSpaceWindows without strip ghosts', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only live helper test');
    return;
  }
  const client = new NativeClient({ helperPath: DEFAULT_HELPER_PATH });
  try {
    await client.start();
    const st = await client.request('status', {});
    if (!st?.permissions?.accessibility) {
      t.skip('Accessibility permission not granted in this environment');
      return;
    }
    await client.request('session.start', { privateSkyLight: true, permissionMode: 'standard' });
    const res = await client.request('windows.list', {
      bundleId: 'com.apple.finder',
      deniedOrigins: ['http://127.0.0.1:59999'],
    });
    assert.ok(Array.isArray(res.windows));
    assert.ok(res.discovery && typeof res.discovery === 'object');
    assert.equal(typeof res.discovery.manualAccessibilityRetried, 'boolean');
    assert.ok(Array.isArray(res.discovery.offSpaceWindows));
    for (const w of res.discovery.offSpaceWindows) {
      assert.ok(w.frame.height >= 200 && w.frame.width >= 200, 'strip windows (<60px) must never appear in offSpaceWindows');
    }
  } finally {
    await client.dispose();
  }
});

test('cold-boot status() does not falsely report native.paused=true when config.paused=false and syncs persisted permissionMode & privateSkyLight', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only native status test');
    return;
  }
  const emitter = new EventEmitter();
  let helperPerm = 'standard';
  let helperSkyLight = false;
  const calls = [];
  const coldMockNative = Object.assign(emitter, {
    connected: true,
    async start() {
      this.connected = true;
    },
    pauseNow() {},
    async dispose() {},
    async request(method, params = {}) {
      calls.push({ method, params });
      if (method === 'status') {
        // Simulates a freshly spawned starlight-helper before session.start has ever run:
        // _paused is true (no active session yet) while userStopped is false.
        return {
          permissions: { accessibility: true, inputMonitoring: true, screenCapture: true },
          paused: true,
          userStopped: false,
          permissionMode: helperPerm,
          privateInput: { available: true, empiricallyValidated: true, enabled: helperSkyLight },
        };
      }
      if (method === 'policy.configure') {
        helperPerm = params.permissionMode;
        return { permissionMode: helperPerm };
      }
      if (method === 'input.configure') {
        helperSkyLight = params.privateSkyLight === true;
        return { available: true, empiricallyValidated: true, enabled: helperSkyLight };
      }
      return {};
    },
  });

  const { coord, tmpDir } = await makeCoord(coldMockNative);
  try {
    await coord.configStore.update({
      enabled: true,
      paused: false,
      permissionMode: 'elevated',
      privateSkyLight: true,
    });

    const st = await coord.status({ probeNative: true });
    assert.equal(st.paused, false);
    assert.equal(st.native.paused, false, 'cold-boot idle helper must not report native.paused=true');
    assert.equal(st.native.sessionActive, false, 'sessionActive should accurately reflect lazy warm-up');
    assert.equal(st.native.ready, true);
    assert.equal(st.native.userStopped, false);
    assert.equal(st.native.permissionMode, 'elevated');
    assert.equal(st.native.privateInput.enabled, true);
    assert.ok(calls.some((c) => c.method === 'policy.configure' && c.params.permissionMode === 'elevated'));
    assert.ok(calls.some((c) => c.method === 'input.configure' && c.params.privateSkyLight === true));

    // External config.json pause (e.g. another session clicked Emergency Stop) is reflected immediately
    const cfgPath = path.join(tmpDir, 'config.json');
    const diskCfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    diskCfg.paused = true;
    await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2) + '\n');

    const pausedSt = await coord.status({ probeNative: true });
    assert.equal(pausedSt.paused, true);
    assert.equal(pausedSt.native.paused, true);
    assert.equal(pausedSt.native.ready, false);
  } finally {
    await coord.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('live cold-boot StarlightCoordinator status() syncs real starlight-helper to persisted config without false native.paused', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only live helper test');
    return;
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'starlight-coldboot-live-'));
  const coord = new StarlightCoordinator({
    dataDir: tmpDir,
    workspace: tmpDir,
    helperPath: DEFAULT_HELPER_PATH,
    deniedOrigins: ['http://127.0.0.1:59999'],
  });
  try {
    await coord.configStore.load();
    await coord.configStore.update({
      enabled: true,
      paused: false,
      permissionMode: 'elevated',
      privateSkyLight: true,
    });
    const st = await coord.status({ probeNative: true });
    assert.equal(st.paused, false);
    assert.equal(st.native.paused, false);
    assert.equal(st.native.userStopped, false);
    assert.equal(st.native.permissionMode, 'elevated');
    if (st.native.privateInput?.available) {
      assert.equal(st.native.privateInput.enabled, true);
    }
  } finally {
    await coord.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
