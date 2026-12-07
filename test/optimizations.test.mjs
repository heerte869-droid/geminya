import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { StarlightCoordinator } from '../lib/coordinator.js';

class MockNativeClient extends EventEmitter {
  connected = true;
  calls = [];
  #snapCounter = 0;

  async start() {
    this.connected = true;
  }

  userStopped = false;

  async request(method, params = {}) {
    this.calls.push({ method, params });
    if (method === 'status') {
      return { paused: this.userStopped, userStopped: this.userStopped, permissions: {} };
    }
    if (method === 'resume') {
      this.userStopped = false;
      return { paused: false };
    }
    if (method === 'session.start') return { paused: false };
    if (method === 'overlay.configure') return params;
    if (method === 'observe') {
      const id = `snap-${++this.#snapCounter}`;
      return this.#makeSnap(id);
    }
    if (method === 'action') {
      const id = `snap-${++this.#snapCounter}`;
      return {
        dispatch: { route: 'accessibility', verified: true, verification: 'ok' },
        snapshot: this.#makeSnap(id),
      };
    }
    return {};
  }

  #makeSnap(snapshotId) {
    return {
      snapshotId,
      bundleId: 'com.apple.calculator',
      windowId: 100,
      frontmost: true,
      frame: { x: 0, y: 0, width: 230, height: 408 },
      tree: [
        { ref: 'uuid-win', role: 'AXWindow', title: 'Calculator', enabled: true, secure: false, actions: ['AXRaise'], frame: { x: 0, y: 0, width: 230, height: 408 } },
        { ref: 'uuid-empty-group', role: 'AXGroup', enabled: true, secure: false, actions: [], frame: { x: 0, y: 0, width: 230, height: 408 } },
        { ref: 'uuid-btn-1', role: 'AXButton', description: '1', enabled: true, secure: false, actions: ['AXPress', 'Name:noisy\nTarget:0x0'], frame: { x: 10, y: 295, width: 48, height: 48 } },
        { ref: 'uuid-btn-2', role: 'AXButton', description: '2', enabled: true, secure: false, actions: ['AXPress'], frame: { x: 64, y: 295, width: 48, height: 48 } },
      ],
    };
  }

  pauseNow() {}
  async dispose() {}
}

class MockBridge {
  connected = true;
  autoReady = true;
  launcherCount = 1;
  connectionState = 'shared';
  calls = [];
  async start() {}
  async listAllTabs() {
    this.calls.push({ op: 'listAllTabs' });
    return { tabs: [{ tabId: '7', url: 'https://example.com/', title: 'Ex', active: true, shared: this.connected }] };
  }
  async attachTab({ tabId } = {}) {
    this.calls.push({ op: 'attachTab', tabId });
    this.connected = true;
    this.connectionState = 'shared';
    return { tabId: tabId || '7', url: 'https://example.com/', title: 'Ex', attached: true };
  }
  async request(op, args) {
    this.calls.push({ op, args });
    if (op === 'meta') return { tabId: '7', url: 'https://example.com/', title: 'Ex', active: true };
    if (op === 'observe') {
      return {
        snapshotId: 'csnap-1',
        url: 'https://example.com/',
        title: 'Ex',
        viewport: { width: 900, height: 600 },
        headings: [],
        videos: [],
        tree: [{ ref: '1', role: 'button', title: 'Go', rect: { x: 10, y: 20, w: 80, h: 30 } }],
        text: 'Go',
      };
    }
    if (op === 'batch') {
      return {
        batch: args.steps.map((s, i) => ({ step: i, action: s.action, ref: s.ref, result: { ok: true } })),
        snapshot: {
          snapshotId: 'csnap-2',
          url: 'https://example.com/',
          title: 'Ex',
          viewport: { width: 900, height: 600 },
          headings: [],
          videos: [],
          tree: [{ ref: '1', role: 'button', title: 'Done', rect: { x: 10, y: 20, w: 80, h: 30 } }],
          text: 'Done',
        },
      };
    }
    return { ok: true };
  }
  clearIndicators() {}
  async dispose() {}
}

test('StarlightCoordinator compacts native snapshots, resolves short ref aliases, skips redundant overlay syncs, and batches button clicks', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-opt-'));
  const native = new MockNativeClient();
  const bridge = new MockBridge();
  const coord = new StarlightCoordinator({
    dataDir,
    nativeClient: native,
    extensionBridge: bridge,
    deniedOrigins: ['http://127.0.0.1:5387'],
  });
  try {
    await coord.init();

    if (process.platform === 'darwin') {
      // 1. Observe returns compacted tree (drops empty AXGroup, strips noisy actions, assigns n1/n2/n3)
      const snap = await coord.nativeObserve({ bundleId: 'com.apple.calculator' });
      assert.equal(snap.tree.length, 3, 'Empty AXGroup should be filtered out');
      const btn1 = snap.tree.find((n) => n.desc === '1');
      assert.ok(btn1.ref.startsWith('n'));
      assert.deepEqual(btn1.actions, ['AXPress']);
      assert.deepEqual(btn1.frame, [10, 295, 48, 48]);

      // 2. nativeAction resolves short alias back to real native UUID
      await coord.nativeAction({
        bundleId: 'com.apple.calculator',
        snapshotId: snap.snapshotId,
        action: 'click',
        elementRef: btn1.ref,
      });
      const actionCall = native.calls.find((c) => c.method === 'action');
      assert.equal(actionCall.params.elementRef, 'uuid-btn-1');

      // 3. Overlay configure was sent ONLY ONCE across multiple native calls
      const overlaySyncs = native.calls.filter((c) => c.method === 'overlay.configure');
      assert.equal(overlaySyncs.length, 1, 'Should not re-send unchanged overlay.configure');

      // 4. Multi-button sequence reuses post-action snapshots (only 1 observe for 3 clicks)
      const beforeObsCount = native.calls.filter((c) => c.method === 'observe').length;
      const seqRes = await coord.nativeClickButton({
        bundleId: 'com.apple.calculator',
        names: ['1', '2', '1'],
      });
      assert.equal(seqRes.clicked.length, 3);
      const afterObsCount = native.calls.filter((c) => c.method === 'observe').length;
      assert.equal(afterObsCount - beforeObsCount, 1, 'Sequence should observe only once upfront');
    }

    // 5. Chrome observe + batch compacts rect and avoids redundant meta round-trips
    const cObs = await coord.chromeObserve();
    assert.deepEqual(cObs.snapshot.tree[0].rect, [10, 20, 80, 30]);
    assert.equal(cObs.snapshot.headings, undefined, 'Empty headings omitted');

    const metaBefore = bridge.calls.filter((c) => c.op === 'meta').length;
    const batchRes = await coord.chromeAction({
      action: 'batch',
      steps: [
        { action: 'fill', ref: '1', text: 'Gemini' },
        { action: 'click', ref: '1' },
      ],
    });
    assert.equal(batchRes.batch.length, 2);
    assert.equal(batchRes.snapshot.snapshotId, 'csnap-2');
    const metaAfter = bridge.calls.filter((c) => c.op === 'meta').length;
    assert.equal(metaAfter, metaBefore, 'Fresh cached tab metadata avoids extra meta round-trip');

    // 6. Auto-attach when disconnected + autoReady (free-calling without manual popup share)
    bridge.connected = false;
    bridge.connectionState = 'ready';
    const stateWithOpenTabs = await coord.chromeState();
    assert.equal(stateWithOpenTabs.openTabs.length, 1);
    const autoObs = await coord.chromeObserve();
    assert.equal(bridge.connected, true);
    assert.equal(autoObs.snapshot.snapshotId, 'csnap-1');

    if (process.platform === 'darwin') {
      // 7. Native batch chains fresh snapshots, enforces step cap, rejects nested batch & authority spoofing
      const batchObs = await coord.nativeObserve({ bundleId: 'com.apple.calculator' });
      const nativeBatchRes = await coord.nativeAction({
        bundleId: 'com.apple.calculator',
        snapshotId: batchObs.snapshotId,
        action: 'batch',
        steps: [
          { action: 'click', elementRef: batchObs.tree.find((n) => n.desc === '1').ref },
          { action: 'press', key: 'Return' },
        ],
      });
      assert.equal(nativeBatchRes.batch.length, 2);
      assert.ok(nativeBatchRes.snapshot?.snapshotId);
      await assert.rejects(
        () =>
          coord.nativeAction({
            bundleId: 'com.apple.calculator',
            snapshotId: nativeBatchRes.snapshot.snapshotId,
            action: 'batch',
            steps: [{ action: 'batch', steps: [{ action: 'wait', amount: 10 }] }],
          }),
        /Invalid batch step/
      );
      await assert.rejects(
        () =>
          coord.nativeAction({
            bundleId: 'com.apple.calculator',
            snapshotId: nativeBatchRes.snapshot.snapshotId,
            action: 'batch',
            steps: Array.from({ length: 21 }, () => ({ action: 'wait', amount: 10 })),
          }),
        /between 1 and 20/
      );
      await assert.rejects(
        () =>
          coord.nativeAction({
            bundleId: 'com.apple.calculator',
            snapshotId: nativeBatchRes.snapshot.snapshotId,
            action: 'batch',
            steps: [{ action: 'press', key: 'Return', foregroundApproved: true }],
          }),
        /authority/
      );
      // Rejects caller self-escalation to foreground when Studio config is not foreground
      await assert.rejects(
        () =>
          coord.nativeAction({
            bundleId: 'com.apple.calculator',
            snapshotId: nativeBatchRes.snapshot.snapshotId,
            action: 'press',
            key: 'Return',
            mode: 'foreground',
          }),
        /Foreground mode must be enabled/
      );
      // Rejects elementRef on batch step >= 1 (prevents alias collision across mutations)
      await assert.rejects(
        () =>
          coord.nativeAction({
            bundleId: 'com.apple.calculator',
            snapshotId: nativeBatchRes.snapshot.snapshotId,
            action: 'batch',
            steps: [
              { action: 'wait', amount: 10 },
              { action: 'click', elementRef: 'n1' },
            ],
          }),
        /cannot reuse elementRef/
      );
      // Native userStopped syncs immediately to Coordinator config + status (no split-brain UI)
      native.userStopped = true;
      native.emit('paused', { paused: true, userStopped: true });
      await new Promise((r) => setTimeout(r, 25));
      const pausedStatus = await coord.status({ probeNative: true });
      assert.equal(pausedStatus.paused, true);
      assert.equal(pausedStatus.config.paused, true);
      assert.equal(pausedStatus.native.userStopped, true);

      const resumed = await coord.uiResume();
      assert.equal(resumed.paused, false);
      assert.equal(resumed.status.paused, false);
      assert.ok(native.calls.some((c) => c.method === 'resume' && c.params?.userInitiated === true));
    }
  } finally {
    await coord.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
