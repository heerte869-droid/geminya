import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  ConfigStore,
  DEFAULT_HELPER_PATH,
  PLUGIN_ROOT,
} from './config-store.js';
import { NativeClient } from './native-client.js';
import { ExtensionBridge } from './extension-bridge.js';
import { BrowserAdapter } from './browser.js';
import { EXTENSION_ID } from './extension-id.js';
import {
  PolicyError,
  assertSafeTarget,
  assertNotControlPlane,
  defaultDeniedOrigins,
  normalizeCoordinates,
  validateAction,
} from './security.js';
import { registerAvailableBrowsers } from '../scripts/setup-browser.mjs';

const DEFAULT_POINTER_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-starlight-cursor'
);

export class StarlightCoordinator {
  #configStore;
  #native;
  #bridge;
  #cdp;
  #workspace;
  #helperPath;
  #deniedOrigins;
  #sessionReady = false;
  #syncedOverlayKey = null;
  #nativeSnapshots = new Map();
  #chromeSnapshot = null;
  #queue = Promise.resolve();
  #disposed = false;

  constructor({
    dataDir,
    workspace = process.cwd(),
    helperPath = DEFAULT_HELPER_PATH,
    nativeClient,
    extensionBridge,
    browserAdapter,
    deniedOrigins = defaultDeniedOrigins(),
  } = {}) {
    this.#configStore = new ConfigStore(dataDir);
    this.#workspace = workspace;
    this.#helperPath = helperPath;
    this.#deniedOrigins = deniedOrigins;
    this.#native = nativeClient ?? new NativeClient({ helperPath });
    this.#bridge = extensionBridge ?? new ExtensionBridge();
    this.#cdp =
      browserAdapter ??
      new BrowserAdapter({
        workspace: this.#workspace,
        deniedOrigins: this.#deniedOrigins,
      });

    this.#native.on('paused', () => {
      this.#sessionReady = false;
      this.#syncedOverlayKey = null;
      this.#nativeSnapshots.clear();
    });
    this.#native.on('disconnect', () => {
      this.#sessionReady = false;
      this.#syncedOverlayKey = null;
      this.#nativeSnapshots.clear();
    });
  }

  get configStore() {
    return this.#configStore;
  }

  get native() {
    return this.#native;
  }

  get bridge() {
    return this.#bridge;
  }

  async init() {
    await this.#configStore.load();
    await this.#bridge.start(this.#configStore.dataDir);
    // Record active data dir pointer so CLI setup-browser matches Antigravity's PLUGIN_DATA
    try {
      await fs.mkdir(DEFAULT_POINTER_DIR, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(DEFAULT_POINTER_DIR, '.active-data-dir'),
        this.#configStore.dataDir + '\n',
        { mode: 0o600 }
      );
    } catch {
      // non-fatal
    }
  }

  #exclusive(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #assertEnabledAndRunning() {
    const cfg = this.#configStore.current;
    if (!cfg.enabled) {
      throw new PolicyError('disabled', 'Starlight Cursor plugin is currently disabled in Studio.');
    }
    if (cfg.paused) {
      throw new PolicyError(
        'paused',
        'Starlight Cursor is paused. Ask the user to click Resume in the Starlight Cursor Studio.'
      );
    }
  }

  async #ensureNativeSession(signal) {
    this.#assertEnabledAndRunning();
    if (process.platform !== 'darwin') {
      throw new PolicyError('unsupported_platform', 'Native macOS control requires macOS.');
    }
    await this.#native.start({ signal });
    const cfg = this.#configStore.current;
    if (!this.#sessionReady) {
      await this.#native.request(
        'session.start',
        { privateSkyLight: cfg.privateSkyLight === true },
        { signal }
      );
      this.#sessionReady = true;
    }
    await this.#syncNativeOverlay(signal);
  }

  async #syncNativeOverlay(signal, force = false) {
    if (!this.#native.connected) return;
    const cfg = this.#configStore.current;
    const payload = {
      mode: cfg.overlayMode,
      variant: cfg.cursorVariant,
      size: cfg.cursorSize,
      holdMs: cfg.cursorHoldMs,
      reducedMotion: cfg.reducedMotion,
    };
    const key = JSON.stringify(payload);
    if (!force && this.#syncedOverlayKey === key) return;
    await this.#native.request('overlay.configure', payload, { signal });
    this.#syncedOverlayKey = key;
  }

  #compactNativeSnapshot(snap, bundleId) {
    if (!snap || typeof snap !== 'object') return snap;
    const refMap = new Map();
    const compactTree = [];
    let idx = 0;
    for (const node of snap.tree || []) {
      const cleanActions = (node.actions || []).filter((a) => /^AX[A-Za-z]+$/.test(a));
      const hasInfo =
        node.role === 'AXWindow' ||
        Boolean(node.title) ||
        Boolean(node.description) ||
        (node.value !== undefined && node.value !== '') ||
        cleanActions.length > 0 ||
        node.secure === true;
      if (!hasInfo) continue;
      const alias = `n${++idx}`;
      if (node.ref) refMap.set(alias, node.ref);
      const row = { ref: alias, role: node.role };
      if (node.title) row.title = node.title;
      if (node.description) row.desc = node.description;
      if (node.value !== undefined && node.value !== '') row.value = node.value;
      if (node.enabled === false) row.enabled = false;
      if (node.secure === true) row.secure = true;
      if (cleanActions.length) row.actions = cleanActions;
      if (node.frame) {
        row.frame = [
          Math.round(node.frame.x * 10) / 10,
          Math.round(node.frame.y * 10) / 10,
          Math.round(node.frame.width * 10) / 10,
          Math.round(node.frame.height * 10) / 10,
        ];
      }
      compactTree.push(row);
    }
    if (snap.snapshotId && snap.frame) {
      this.#nativeSnapshots.set(snap.snapshotId, {
        bundleId,
        windowId: snap.windowId,
        frame: snap.frame,
        refMap,
        observedAt: Date.now(),
      });
      if (this.#nativeSnapshots.size > 32) {
        const oldest = this.#nativeSnapshots.keys().next().value;
        this.#nativeSnapshots.delete(oldest);
      }
    }
    const out = {
      snapshotId: snap.snapshotId,
      bundleId: snap.bundleId,
      windowId: snap.windowId,
      frontmost: snap.frontmost,
      frame: snap.frame,
      tree: compactTree,
    };
    if (snap.truncated) out.truncated = true;
    if (snap.warnings?.length) out.warnings = snap.warnings;
    if (snap.ocr?.length) out.ocr = snap.ocr;
    if (snap.image) out.image = snap.image;
    return out;
  }

  #compactChromeSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    const tree = (snap.tree || []).map((n) => {
      const row = { ref: n.ref, role: n.role, title: n.title };
      if (n.value !== undefined && n.value !== '') row.value = n.value;
      if (n.hasValue) row.hasValue = true;
      if (n.checked !== undefined) row.checked = n.checked;
      if (n.selected !== undefined) row.selected = n.selected;
      if (n.expanded !== undefined) row.expanded = n.expanded;
      if (n.disabled) row.disabled = true;
      if (n.readOnly) row.readOnly = true;
      if (n.href) row.href = n.href;
      if (n.options) row.options = n.options;
      if (n.rect) row.rect = [n.rect.x, n.rect.y, n.rect.w, n.rect.h];
      return row;
    });
    const out = {
      snapshotId: snap.snapshotId,
      url: snap.url,
      title: snap.title,
      viewport: snap.viewport,
      tree,
      text: snap.text,
    };
    if (snap.headings?.length) out.headings = snap.headings;
    if (snap.videos?.length) out.videos = snap.videos;
    if (snap.truncated) out.truncated = true;
    if (snap.image) out.image = snap.image;
    return out;
  }

  async helperExecutableAvailable() {
    try {
      await fs.access(this.#helperPath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  async status({ probeNative = false, signal } = {}) {
    const cfg = this.#configStore.current;
    const helperBuilt = await this.helperExecutableAvailable();
    let nativeStatus = null;
    if (process.platform === 'darwin' && (this.#native.connected || (probeNative && helperBuilt))) {
      try {
        nativeStatus = await this.#native.request('status', {}, { signal, timeoutMs: 5000 });
      } catch (err) {
        nativeStatus = { error: err?.code || 'native_unavailable', message: err?.message };
      }
    }
    return {
      product: 'agy-starlight-cursor',
      version: '1.0.0',
      platform: process.platform,
      config: cfg,
      paused: cfg.paused,
      native: {
        supported: process.platform === 'darwin',
        helperBuilt,
        helperPath: this.#helperPath,
        connected: this.#native.connected,
        permissions: nativeStatus?.permissions ?? null,
        paused: nativeStatus?.paused ?? cfg.paused,
        cursor: nativeStatus?.cursor ?? null,
        error: nativeStatus?.error ?? null,
      },
      chromeExtension: {
        extensionId: EXTENSION_ID,
        extensionDir: path.join(PLUGIN_ROOT, 'browser-extension'),
        extensionZip: path.join(PLUGIN_ROOT, 'dist', 'Antigravity-Starlight-Chrome-Extension.zip'),
        connectionState: this.#bridge.connectionState,
        sharedConnected: this.#bridge.connected,
        autoReady: this.#bridge.autoReady,
        launcherCount: this.#bridge.launcherCount,
        linkRecordPath: this.#bridge.linkRecordPath ?? null,
      },
      cdp: {
        configuredEndpoint: cfg.browserEndpoint || null,
        ...this.#cdp.status(),
      },
    };
  }

  // ---- User-only Studio UI commands (exposed only via visibility:["app"]) ----

  async uiUpdateSettings(patch) {
    const next = await this.#configStore.update(patch);
    if (this.#native.connected) {
      await this.#syncNativeOverlay().catch(() => {});
    }
    return { config: next, status: await this.status({ probeNative: false }) };
  }

  async uiPreviewCursor() {
    if (process.platform !== 'darwin') {
      throw new PolicyError('unsupported_platform', 'Desktop overlay preview requires macOS.');
    }
    await this.#native.start();
    await this.#syncNativeOverlay();
    await this.#native.request('overlay.preview', { userInitiated: true }, { timeoutMs: 5000 });
    return { previewed: true };
  }

  async uiPause(manualStop = true) {
    await this.#configStore.update({ paused: true });
    this.#sessionReady = false;
    this.#nativeSnapshots.clear();
    this.#chromeSnapshot = null;
    this.#native.pauseNow(manualStop);
    this.#bridge.clearIndicators();
    await this.#cdp.clearCursor().catch(() => {});
    return { paused: true, status: await this.status({ probeNative: false }) };
  }

  async uiResume() {
    await this.#configStore.update({ paused: false });
    if (this.#native.connected) {
      try {
        await this.#native.request('resume', { userInitiated: true });
        this.#sessionReady = true;
      } catch {
        this.#sessionReady = false;
      }
    }
    return { paused: false, status: await this.status({ probeNative: false }) };
  }

  async uiRequestPermission(kind) {
    if (process.platform !== 'darwin') {
      throw new PolicyError('unsupported_platform', 'macOS permission prompts require macOS.');
    }
    if (!['accessibility', 'screenCapture', 'inputMonitoring'].includes(kind)) {
      throw new PolicyError('invalid_params', 'Unsupported permission kind.');
    }
    await this.#native.start();
    const res = await this.#native.request(
      'permissions.request',
      { kind, userInitiated: true },
      { timeoutMs: 15_000 }
    );
    return res;
  }

  async uiSetupChromeHost() {
    const installed = await registerAvailableBrowsers({ dataDir: this.#configStore.dataDir });
    await this.#bridge.markPrepared();
    return {
      installed,
      extensionDir: path.join(PLUGIN_ROOT, 'browser-extension'),
      extensionId: EXTENSION_ID,
      status: await this.status({ probeNative: false }),
    };
  }

  async uiRevealExtensionDir() {
    const extDir = path.join(PLUGIN_ROOT, 'browser-extension');
    await fs.access(extDir, constants.R_OK);
    const [cmd, args] =
      process.platform === 'darwin'
        ? ['/usr/bin/open', ['-R', extDir]]
        : process.platform === 'win32'
          ? ['explorer.exe', [extDir]]
          : ['xdg-open', [extDir]];
    await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: 'ignore' });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code === 0 || process.platform === 'win32') resolve();
        else reject(new PolicyError('reveal_failed', `Failed to open folder (${code}).`));
      });
    });
    return { opened: true, extensionDir: extDir };
  }

  // ---- Model-callable emergency pause ----

  async modelPause() {
    return this.uiPause(false);
  }

  // ---- Native macOS operations ----

  async nativeApps({ query, signal } = {}) {
    return this.#exclusive(async () => {
      await this.#ensureNativeSession(signal);
      if (query && String(query).trim()) {
        return this.#native.request('apps.find', { query: String(query).trim() }, { signal });
      }
      return this.#native.request('apps.list', {}, { signal });
    });
  }

  async nativeOpenApp({ bundleId, signal }) {
    return this.#exclusive(async () => {
      assertSafeTarget(bundleId);
      await this.#ensureNativeSession(signal);
      return this.#native.request('app.open', { bundleId }, { signal });
    });
  }

  async nativeWindows({ bundleId, signal }) {
    return this.#exclusive(async () => {
      assertSafeTarget(bundleId);
      await this.#ensureNativeSession(signal);
      return this.#native.request(
        'windows.list',
        { bundleId, deniedOrigins: this.#deniedOrigins },
        { signal }
      );
    });
  }

  async nativeObserve({
    bundleId,
    windowId,
    screenshot = false,
    ocr = false,
    maxNodes = 250,
    maxDepth = 12,
    signal,
  }) {
    return this.#exclusive(async () => {
      assertSafeTarget(bundleId);
      await this.#ensureNativeSession(signal);
      const cfg = this.#configStore.current;
      const allowScreenshot = screenshot === true && cfg.screenshots !== false;
      const params = {
        bundleId,
        deniedOrigins: this.#deniedOrigins,
        screenshot: allowScreenshot,
        ocr: ocr === true,
        maxNodes: Math.max(10, Math.min(500, Number(maxNodes) || 250)),
        maxDepth: Math.max(2, Math.min(20, Number(maxDepth) || 12)),
      };
      if (windowId !== undefined && windowId !== null) params.windowId = Number(windowId);
      const snap = await this.#native.request('observe', params, { signal });
      return this.#compactNativeSnapshot(snap, bundleId);
    });
  }

  async nativeAction(input, { signal } = {}) {
    return this.#exclusive(async () => {
      const { bundleId, ...rest } = input;
      assertSafeTarget(bundleId);
      await this.#ensureNativeSession(signal);

      let normalized = { ...rest };
      if (normalized.action === 'doubleClick') {
        normalized.action = 'click';
        normalized.count = 2;
      } else if (normalized.action === 'rightClick') {
        normalized.action = 'click';
        normalized.button = 'right';
      }

      const validated = validateAction(normalized);
      const snapMeta = this.#nativeSnapshots.get(validated.snapshotId);
      if (validated.elementRef && snapMeta?.refMap?.has(validated.elementRef)) {
        validated.elementRef = snapMeta.refMap.get(validated.elementRef);
      }
      const coords =
        validated.relative === true
          ? normalizeCoordinates(validated, snapMeta?.frame)
          : validated;
      const cfg = this.#configStore.current;
      const mode = coords.mode || (cfg.mode === 'foreground' ? 'foreground' : 'preserve');

      const params = {
        ...coords,
        bundleId,
        mode,
        deniedOrigins: this.#deniedOrigins,
      };
      delete params.relative;

      const res = await this.#native.request('action', params, { signal });
      this.#nativeSnapshots.delete(validated.snapshotId);
      if (res?.snapshot) {
        res.snapshot = this.#compactNativeSnapshot(res.snapshot, bundleId);
      }
      return res;
    });
  }

  async nativeClickButton({ bundleId, name, names, windowId, signal }) {
    return this.#exclusive(async () => {
      assertSafeTarget(bundleId);
      await this.#ensureNativeSession(signal);

      const sequence = Array.isArray(names) && names.length
        ? names.slice(0, 16).map((v) => String(v || '').trim()).filter(Boolean)
        : [String(name || '').trim()].filter(Boolean);
      if (!sequence.length) {
        throw new PolicyError('invalid_params', 'Provide name or non-empty names array.');
      }

      const observeParams = {
        bundleId,
        deniedOrigins: this.#deniedOrigins,
        screenshot: false,
        ocr: false,
        maxNodes: 300,
        maxDepth: 14,
      };
      if (windowId !== undefined && windowId !== null) observeParams.windowId = Number(windowId);
      let currentSnap = await this.#native.request('observe', observeParams, { signal });
      const cfg = this.#configStore.current;
      const mode = cfg.mode === 'foreground' ? 'foreground' : 'preserve';
      const clicks = [];
      let lastRes = null;

      for (const targetName of sequence) {
        const candidates = (currentSnap.tree || []).filter((n) => {
          const isButton =
            ['AXButton', 'AXRadioButton', 'AXCheckBox', 'AXMenuButton', 'AXPopUpButton'].includes(
              n.role
            ) || (n.actions || []).includes('AXPress');
          const label = String(n.title || n.description || '').trim();
          return isButton && n.enabled !== false && label === targetName;
        });
        if (candidates.length === 0) {
          throw new PolicyError(
            'button_not_found',
            `No enabled button named "${targetName}" found in ${bundleId}. Completed: ${clicks.length}/${sequence.length}.`
          );
        }
        if (candidates.length > 1) {
          throw new PolicyError(
            'ambiguous_button',
            `Found ${candidates.length} buttons named "${targetName}". Call native_observe and target an exact elementRef.`
          );
        }
        lastRes = await this.#native.request(
          'action',
          {
            bundleId,
            snapshotId: currentSnap.snapshotId,
            action: 'click',
            elementRef: candidates[0].ref,
            mode,
            deniedOrigins: this.#deniedOrigins,
          },
          { signal }
        );
        clicks.push({ name: targetName, verified: lastRes?.dispatch?.verified === true });
        if (lastRes?.snapshot?.snapshotId) {
          currentSnap = lastRes.snapshot;
        } else if (clicks.length < sequence.length) {
          currentSnap = await this.#native.request('observe', observeParams, { signal });
        }
      }

      const compact = this.#compactNativeSnapshot(currentSnap, bundleId);
      return sequence.length > 1
        ? { clicked: clicks, dispatch: lastRes?.dispatch, snapshot: compact }
        : { dispatch: lastRes?.dispatch, snapshot: compact };
    });
  }

  // ---- Chrome Extension operations ----

  async chromeState({ includeTabs = true, signal } = {}) {
    const appearance = this.#configStore.appearance();
    const base = {
      connectionState: this.#bridge.connectionState,
      sharedConnected: this.#bridge.connected,
      autoReady: this.#bridge.autoReady,
      extensionId: EXTENSION_ID,
      extensionDir: path.join(PLUGIN_ROOT, 'browser-extension'),
    };
    let openTabs;
    if (includeTabs && this.#bridge.autoReady) {
      const all = await this.#bridge.listAllTabs(signal).catch(() => null);
      if (all?.tabs) openTabs = all.tabs;
    }
    if (!this.#bridge.connected) return { ...base, ...(openTabs ? { openTabs } : {}) };
    const meta = await this.#bridge.request('meta', { appearance }, signal);
    let taskTabs = [];
    if (includeTabs) {
      const listed = await this.#bridge.request('listTaskTabs', { appearance }, signal).catch(() => ({ tabs: [] }));
      taskTabs = listed.tabs || [];
    }
    return { ...base, meta, taskTabs, ...(openTabs ? { openTabs } : {}) };
  }

  async chromeOpenTab({ url, active = false, taskTitle, signal }) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      assertNotControlPlane(url, this.#deniedOrigins);
      const appearance = this.#configStore.appearance();
      this.#chromeSnapshot = null;
      return this.#bridge.openUrl(url, { signal, appearance, taskTitle, active });
    });
  }

  async chromeObserve({ screenshot = false, tabId, signal } = {}) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      const appearance = this.#configStore.appearance();
      if (tabId && this.#bridge.autoReady) {
        await this.#bridge.attachTab({ tabId, signal, appearance });
      } else if (!this.#bridge.connected && this.#bridge.autoReady) {
        await this.#bridge.attachTab({ signal, appearance });
      }
      const meta = await this.#bridge.request('meta', { appearance }, signal);
      assertNotControlPlane(meta.url, this.#deniedOrigins);
      const snap = await this.#bridge.request(
        'observe',
        { tabId: meta.tabId, url: meta.url, appearance },
        signal
      );
      this.#chromeSnapshot = {
        snapshotId: snap.snapshotId,
        tabId: meta.tabId,
        url: meta.url,
        observedAt: Date.now(),
      };
      const cfg = this.#configStore.current;
      if (screenshot === true && cfg.screenshots !== false) {
        const img = await this.#bridge.request('screenshot', { appearance }, signal, 10_000);
        snap.image = img;
      }
      return { meta, snapshot: this.#compactChromeSnapshot(snap) };
    });
  }

  async chromeAction(input, { signal } = {}) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      const {
        action,
        snapshotId,
        ref,
        text,
        key,
        checked,
        labels,
        direction,
        amount,
        url,
        targetTabId,
        muted,
        steps,
      } = input;

      const appearance = this.#configStore.appearance();

      if (action === 'wait') {
        const ms = Math.max(0, Math.min(2000, Number(amount) || 400));
        await new Promise((r) => setTimeout(r, ms));
        return { waitedMs: ms };
      }
      if (action === 'listAllTabs') {
        return this.#bridge.listAllTabs(signal);
      }
      if (action === 'attachTab') {
        this.#chromeSnapshot = null;
        return this.#bridge.attachTab({ tabId: targetTabId, signal, appearance });
      }
      if (action === 'listTaskTabs') {
        return this.#bridge.request('listTaskTabs', { appearance }, signal);
      }
      if (action === 'selectTaskTab') {
        this.#chromeSnapshot = null;
        return this.#bridge.request('selectTaskTab', { targetTabId, appearance }, signal);
      }
      if (action === 'closeTaskTab') {
        this.#chromeSnapshot = null;
        return this.#bridge.request('closeTaskTab', { targetTabId, appearance }, signal);
      }
      if (['back', 'forward', 'reload'].includes(action)) {
        this.#chromeSnapshot = null;
        return this.#bridge.request(action, { appearance }, signal);
      }

      const freshCached =
        this.#chromeSnapshot && Date.now() - this.#chromeSnapshot.observedAt < 12_000
          ? this.#chromeSnapshot
          : null;
      const targetTab = freshCached
        ? { tabId: freshCached.tabId, url: freshCached.url }
        : await this.#bridge.request('meta', { appearance }, signal);
      assertNotControlPlane(targetTab.url, this.#deniedOrigins);
      if (action === 'navigate') {
        assertNotControlPlane(url, this.#deniedOrigins);
      }

      const activeSnapId = snapshotId || this.#chromeSnapshot?.snapshotId;
      if (!activeSnapId && action !== 'navigate' && action !== 'batch') {
        throw new PolicyError('snapshot_required', 'Call chrome_observe first to get a fresh snapshotId.');
      }

      const cfg = this.#configStore.current;
      const payload = {
        tabId: targetTab.tabId,
        url: targetTab.url,
        snapshotId: activeSnapId,
        ref,
        text,
        key,
        checked,
        labels,
        direction,
        amount,
        destination: url,
        muted,
        steps,
        autoObserve: true,
        appearance,
        showCursor: cfg.overlayMode !== 'hidden',
        cursorMode: cfg.overlayMode,
        variant: cfg.cursorVariant,
        size: cfg.cursorSize,
        cursorHold: cfg.cursorHoldMs,
        reducedMotion: cfg.reducedMotion,
      };

      const timeout = action === 'batch' ? 22_000 : 12_000;
      const res = await this.#bridge.request(action, payload, signal, timeout);
      this.#chromeSnapshot = null;

      if (res?.snapshot?.snapshotId) {
        this.#chromeSnapshot = {
          snapshotId: res.snapshot.snapshotId,
          tabId: targetTab.tabId,
          url: res.snapshot.url || targetTab.url,
          observedAt: Date.now(),
        };
        return {
          ...(res.batch ? { batch: res.batch } : { result: res.result ?? res }),
          snapshot: this.#compactChromeSnapshot(res.snapshot),
        };
      }
      return { result: res, requiresObservation: true };
    });
  }

  async chromeOpenExtensions({ signal } = {}) {
    return this.#bridge.openExtensionsManager(signal);
  }

  // ---- Optional Loopback CDP Browser operations ----

  async cdpBrowser(input, { signal } = {}) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      const cfg = this.#configStore.current;
      if (!cfg.browserEndpoint) {
        throw new PolicyError(
          'cdp_not_configured',
          'No loopback CDP endpoint configured. Set browserEndpoint (e.g. http://127.0.0.1:9222) in Starlight Cursor Studio, or use Chrome Extension tools.'
        );
      }
      await this.#cdp.connect({ endpoint: cfg.browserEndpoint, signal });
      const { operation, ...rest } = input;
      if (operation === 'tabs') return this.#cdp.listTabs({ signal });
      if (operation === 'open') {
        return this.#cdp.openTab({ url: rest.url, contextTabId: rest.contextTabId, signal });
      }
      if (operation === 'observe') {
        return this.#cdp.observe({
          tabId: rest.tabId,
          screenshot: rest.screenshot === true && cfg.screenshots !== false,
          signal,
        });
      }
      if (operation === 'action') {
        return this.#cdp.action({
          ...rest,
          cursor: this.#configStore.appearance(),
          signal,
        });
      }
      throw new PolicyError('invalid_operation', 'Unknown cdp_browser operation.');
    });
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.allSettled([
      this.#native.dispose(),
      this.#bridge.dispose(),
      this.#cdp.disconnect(),
    ]);
  }
}
