import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StarlightCoordinator } from '../lib/coordinator.js';

function createStreamingMockNative() {
  let snapSeq = 0;
  const requests = [];
  const makeSnap = (extraStaticCount) => {
    const id = `snap-${++snapSeq}`;
    const tree = [
      { ref: `win-${snapSeq}`, role: 'AXWindow', title: 'ChatGPT Work', frame: { x: 0, y: 0, width: 1200, height: 800 } },
    ];
    // Simulate streaming chat adding new static text lines before bottom controls on every step
    for (let i = 0; i < extraStaticCount; i += 1) {
      tree.push({
        ref: `txt-${snapSeq}-${i}`,
        role: 'AXStaticText',
        value: `Streaming thought line ${i}`,
        frame: { x: 20, y: 50 + i * 20, width: 500, height: 18 },
      });
    }
    // Simulate Chromium scroll-clipped 1px ghost buttons and unlabeled AXGroup wrappers
    tree.push(
      {
        ref: `ghost-${snapSeq}`,
        role: 'AXButton',
        title: '跳转到用户消息 1',
        actions: ['AXPress'],
        frame: { x: 307, y: 106, width: 36, height: 1 },
      },
      {
        ref: `grp-${snapSeq}`,
        role: 'AXGroup',
        actions: ['AXPress'],
        frame: { x: 0, y: 0, width: 1200, height: 800 },
      }
    );
    tree.push(
      {
        ref: `ta-${snapSeq}`,
        role: 'AXTextArea',
        description: '使用 ChatGPT Work',
        valueSettable: true,
        actions: ['AXPress'],
        frame: { x: 200, y: 700, width: 700, height: 40 },
      },
      {
        ref: `btn-queue-${snapSeq}`,
        role: 'AXButton',
        title: '排队',
        actions: ['AXPress'],
        frame: { x: 920, y: 700, width: 60, height: 32 },
      },
      {
        ref: `btn-steer-${snapSeq}`,
        role: 'AXButton',
        title: '引导',
        actions: ['AXPress'],
        frame: { x: 990, y: 700, width: 60, height: 32 },
      }
    );
    return {
      snapshotId: id,
      bundleId: 'com.openai.codex',
      windowId: 47836,
      frontmost: false,
      frame: { x: 0, y: 0, width: 1200, height: 800 },
      tree,
    };
  };

  const mock = {
    connected: true,
    requests,
    async start() {},
    async dispose() {},
    pauseNow() {},
    on() {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'session.start' || method === 'overlay.configure' || method === 'policy.configure') {
        return { ok: true };
      }
      if (method === 'observe') {
        return makeSnap(20);
      }
      if (method === 'action') {
        // Every action simulates streaming UI adding 5 more static lines, shifting all nXXX indices!
        return {
          dispatch: { route: 'accessibility', dispatched: true, verified: true },
          snapshot: makeSnap(20 + snapSeq * 5),
        };
      }
      return {};
    },
  };
  return mock;
}

test('nativeObserve interactiveOnly and roles filter output while preserving full semantic target batch resolution', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'geminya-eff-'));
  const native = createStreamingMockNative();
  const bridge = {
    connected: false,
    autoReady: true,
    connectionState: 'ready',
    selectCalls: [],
    on() {},
    clearIndicators() {},
    async start() {},
    async stop() {},
    async dispose() {},
    async selectTaskTab(opts) {
      this.selectCalls.push(opts);
      return { tabId: opts.targetTabId, url: 'https://example.com', title: 'Example' };
    },
  };
  const coord = new StarlightCoordinator({ dataDir: dir, nativeClient: native, extensionBridge: bridge });
  try {
    await coord.uiUpdateSettings({ permissionMode: 'elevated' });

    // 1. interactiveOnly strips all 20 AXStaticText lines, 1px clipped ghosts, and unlabeled AXGroups
    const obsInteractive = await coord.nativeObserve({
      bundleId: 'com.openai.codex',
      interactiveOnly: true,
    });
    assert.equal(obsInteractive.filteredFrom, 26);
    assert.equal(obsInteractive.tree.length, 4); // AXWindow + AXTextArea + 2 visible AXButton
    assert.ok(obsInteractive.tree.every((n) => n.role !== 'AXStaticText' && n.role !== 'AXGroup'));
    assert.ok(obsInteractive.tree.every((n) => n.title !== '跳转到用户消息 1'));

    // 1b. contains substring filter returns surgical minimal set
    const obsContains = await coord.nativeObserve({
      bundleId: 'com.openai.codex',
      contains: '引导',
    });
    assert.equal(obsContains.tree.length, 2); // AXWindow + 引导 button
    assert.equal(obsContains.tree[1].title, '引导');

    // 2. roles allowlist returns only AXWindow + AXTextArea
    const obsRoles = await coord.nativeObserve({
      bundleId: 'com.openai.codex',
      roles: ['AXTextArea'],
    });
    assert.equal(obsRoles.tree.length, 2);
    assert.equal(obsRoles.tree[1].role, 'AXTextArea');

    // 3. Semantic `target` works across all steps of a batch even when streaming shifts nXXX indices!
    const batchRes = await coord.nativeAction({
      bundleId: 'com.openai.codex',
      snapshotId: obsRoles.snapshotId,
      action: 'batch',
      interactiveOnly: true,
      steps: [
        { action: 'setValue', target: { role: 'AXTextArea', contains: 'ChatGPT Work' }, value: 'hello codex' },
        { action: 'click', target: { role: 'AXButton', title: '排队' } },
        { action: 'click', target: { role: 'AXButton', title: '引导' } },
      ],
    });
    assert.equal(batchRes.batch.length, 3);
    const actionReqs = native.requests.filter((r) => r.method === 'action');
    assert.equal(actionReqs[0].params.elementRef, 'ta-3');
    assert.equal(actionReqs[1].params.elementRef, 'btn-queue-4');
    assert.equal(actionReqs[2].params.elementRef, 'btn-steer-5');
    // Post-batch snapshot respects interactiveOnly=true!
    assert.equal(batchRes.snapshot.tree.length, 4);

    // 4. nativeClickButton uses deep Electron traversal (maxDepth >= 56, maxNodes >= 1400)
    const clickRes = await coord.nativeClickButton({
      bundleId: 'com.openai.codex',
      name: '引导',
      interactiveOnly: true,
    });
    assert.equal(clickRes.dispatch.verified, true);
    assert.equal(clickRes.snapshot.tree.length, 4);
    const lastObserve = native.requests.filter((r) => r.method === 'observe').at(-1);
    assert.ok(lastObserve.params.maxDepth >= 56);
    assert.ok(lastObserve.params.maxNodes >= 1400);

    // 5. chrome_action selectTaskTab defaults focus to false (never steals foreground!)
    await coord.chromeAction({ action: 'selectTaskTab', targetTabId: '123' });
    assert.equal(bridge.selectCalls[0].focus, false);
  } finally {
    await coord.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
