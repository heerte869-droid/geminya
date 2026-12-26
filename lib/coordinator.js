import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  ConfigStore,
  DEFAULT_HELPER_PATH,
  PLUGIN_ROOT,
} from './config-store.js';
import { NativeClient } from './native-client.js';
import { ExtensionBridge, EXPECTED_PROTOCOL_VERSION } from './extension-bridge.js';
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
  #syncedPolicyKey = null;
  #nativeSnapshots = new Map();
  #chromeSnapshot = null;
  #lastChromeTabId = null;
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

    this.#native.on('paused', (data) => {
      this.#sessionReady = false;
      this.#syncedOverlayKey = null;
      this.#syncedPolicyKey = null;
      this.#nativeSnapshots.clear();
      if (data?.userStopped === true) {
        this.#chromeSnapshot = null;
        this.#bridge.clearIndicators();
        void this.#cdp.clearCursor().catch(() => {});
        void this.#configStore.update({ paused: true }).catch(() => {});
      }
    });
    this.#native.on('disconnect', () => {
      this.#sessionReady = false;
      this.#syncedOverlayKey = null;
      this.#syncedPolicyKey = null;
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
    // Never overwrite with ephemeral temp directories (e.g. unit tests).
    try {
      const resolvedData = await fs.realpath(this.#configStore.dataDir).catch(() => this.#configStore.dataDir);
      const tmpRoot = await fs.realpath(os.tmpdir()).catch(() => os.tmpdir());
      const relTmp = path.relative(tmpRoot, resolvedData);
      const isTemp =
        (relTmp !== '' && !relTmp.startsWith('..') && !path.isAbsolute(relTmp)) ||
        /^\/(?:private\/)?(?:tmp|var\/folders)\//.test(resolvedData) ||
        process.env.STARLIGHT_SKIP_POINTER === '1';
      if (!isTemp) {
        await fs.mkdir(DEFAULT_POINTER_DIR, { recursive: true, mode: 0o700 });
        await fs.writeFile(
          path.join(DEFAULT_POINTER_DIR, '.active-data-dir'),
          resolvedData + '\n',
          { mode: 0o600 }
        );
      }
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

  async #ensureNativeReadOnlySession(signal) {
    await this.#configStore.load();
    const cfg = this.#configStore.current;
    if (!cfg.enabled) {
      throw new PolicyError('disabled', 'Starlight Cursor plugin is currently disabled in Studio.');
    }
    if (process.platform !== 'darwin') {
      throw new PolicyError('unsupported_platform', 'Native macOS control requires macOS.');
    }
    await this.#native.start({ signal });
    if (!cfg.paused && !this.#sessionReady) {
      await this.#native.request(
        'session.start',
        {
          privateSkyLight: cfg.privateSkyLight === true,
          permissionMode: cfg.permissionMode || 'standard',
        },
        { signal }
      );
      this.#sessionReady = true;
      this.#syncedPolicyKey = `${cfg.permissionMode || 'standard'}|${cfg.privateSkyLight === true}`;
      await this.#syncNativeOverlay(signal);
    } else if (cfg.paused) {
      await this.#syncNativePolicyAndInput(null, cfg, signal);
    }
    return { paused: cfg.paused === true };
  }

  async #ensureNativeSession(signal) {
    await this.#configStore.load();
    this.#assertEnabledAndRunning();
    if (process.platform !== 'darwin') {
      throw new PolicyError('unsupported_platform', 'Native macOS control requires macOS.');
    }
    await this.#native.start({ signal });
    const cfg = this.#configStore.current;
    if (!this.#sessionReady) {
      await this.#native.request(
        'session.start',
        {
          privateSkyLight: cfg.privateSkyLight === true,
          permissionMode: cfg.permissionMode || 'standard',
        },
        { signal }
      );
      this.#sessionReady = true;
      this.#syncedPolicyKey = `${cfg.permissionMode || 'standard'}|${cfg.privateSkyLight === true}`;
    } else {
      await this.#syncNativePolicyAndInput(null, cfg, signal);
    }
    await this.#syncNativeOverlay(signal);
  }

  async #syncNativePolicyAndInput(nativeStatus, cfg, signal) {
    if (!this.#native.connected) {
      return {
        permissionMode: nativeStatus?.permissionMode ?? cfg.permissionMode ?? 'standard',
        privateInput: nativeStatus?.privateInput ?? null,
      };
    }
    const desiredPerm = cfg.permissionMode || 'standard';
    const desiredSkyLight = cfg.privateSkyLight === true;
    const policyKey = `${desiredPerm}|${desiredSkyLight}`;
    let effectivePerm = nativeStatus?.permissionMode ?? desiredPerm;
    let effectivePrivateInput = nativeStatus?.privateInput ?? null;

    if (!nativeStatus && this.#syncedPolicyKey === policyKey) {
      return {
        permissionMode: desiredPerm,
        privateInput: effectivePrivateInput,
      };
    }

    let syncedOk = true;
    if (!nativeStatus || nativeStatus.permissionMode !== desiredPerm) {
      const permRes = await this.#native
        .request(
          'policy.configure',
          { userInitiated: true, permissionMode: desiredPerm },
          { signal, timeoutMs: 5000 }
        )
        .catch(() => {
          syncedOk = false;
          return null;
        });
      if (permRes && typeof permRes.permissionMode === 'string') {
        effectivePerm = permRes.permissionMode;
      }
    }

    const shouldSyncSkyLight =
      !nativeStatus ||
      (nativeStatus.privateInput?.available === true &&
        nativeStatus.privateInput.enabled !== desiredSkyLight);
    if (shouldSyncSkyLight) {
      const inputRes = await this.#native
        .request(
          'input.configure',
          { userInitiated: true, privateSkyLight: desiredSkyLight },
          { signal, timeoutMs: 5000 }
        )
        .catch(() => {
          syncedOk = false;
          return null;
        });
      if (inputRes && typeof inputRes.available === 'boolean') {
        effectivePrivateInput = inputRes;
      }
    }

    if (syncedOk) {
      this.#syncedPolicyKey = policyKey;
    }

    return {
      permissionMode: effectivePerm,
      privateInput: effectivePrivateInput,
    };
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

  static #INTERACTIVE_ROLES = new Set([
    'AXButton',
    'AXTextArea',
    'AXTextField',
    'AXComboBox',
    'AXCheckBox',
    'AXRadioButton',
    'AXPopUpButton',
    'AXMenuButton',
    'AXMenuItem',
    'AXTab',
    'AXLink',
    'AXSlider',
    'AXSwitch',
    'AXIncrementor',
    'AXRow',
    'AXCell',
    'AXSearchField',
  ]);

  static #validateSemanticTarget(target) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new PolicyError('invalid_action', 'target must be an object with role/title/desc/contains.');
    }
    const hasCriterion =
      (typeof target.role === 'string' && target.role.trim().length > 0) ||
      (typeof target.title === 'string' && target.title.trim().length > 0) ||
      (typeof target.desc === 'string' && target.desc.trim().length > 0) ||
      (typeof target.contains === 'string' && target.contains.trim().length > 0);
    if (!hasCriterion) {
      throw new PolicyError('invalid_action', 'target requires at least one of role, title, desc, or contains.');
    }
    if (
      target.index !== undefined &&
      (!Number.isInteger(target.index) || target.index < 0 || target.index > 200)
    ) {
      throw new PolicyError('invalid_action', 'target.index must be a non-negative integer <= 200.');
    }
    return target;
  }

  #resolveSemanticTarget(snapMeta, target) {
    StarlightCoordinator.#validateSemanticTarget(target);
    const nodes = snapMeta?.nodes || [];
    if (!nodes.length) {
      throw new PolicyError(
        'stale_snapshot',
        'No cached snapshot tree is available for semantic target resolution; call native_observe first.'
      );
    }
    const roleWant = typeof target.role === 'string' && target.role.trim() ? target.role.trim() : null;
    const titleWant = typeof target.title === 'string' && target.title.trim() ? target.title.trim() : null;
    const descWant = typeof target.desc === 'string' && target.desc.trim() ? target.desc.trim() : null;
    const containsWant =
      typeof target.contains === 'string' && target.contains.trim()
        ? target.contains.trim().toLowerCase()
        : null;

    const matchesNode = (n, caseInsensitive = false) => {
      if (n.enabled === false || n.secure === true) return false;
      if (roleWant && n.role !== roleWant) return false;
      const t = String(n.title || '').trim();
      const d = String(n.desc || '').trim();
      const p = String(n.placeholder || '').trim();
      const v = String(n.value || '').trim();
      if (titleWant) {
        const matched = caseInsensitive
          ? t.toLowerCase() === titleWant.toLowerCase() || d.toLowerCase() === titleWant.toLowerCase()
          : t === titleWant || d === titleWant;
        if (!matched) return false;
      }
      if (descWant) {
        const matched = caseInsensitive
          ? d.toLowerCase() === descWant.toLowerCase()
          : d === descWant;
        if (!matched) return false;
      }
      if (containsWant) {
        const hay = `${t}\n${d}\n${p}\n${v}`.toLowerCase();
        if (!hay.includes(containsWant)) return false;
      }
      return true;
    };

    let candidates = nodes.filter((n) => matchesNode(n, false));
    if (!candidates.length) {
      candidates = nodes.filter((n) => matchesNode(n, true));
    }
    if (!candidates.length) {
      throw new PolicyError(
        'target_not_found',
        `No enabled control matched semantic target ${JSON.stringify(target)}.`
      );
    }
    if (target.index !== undefined) {
      const picked = candidates[target.index];
      if (!picked) {
        throw new PolicyError(
          'target_not_found',
          `Semantic target matched ${candidates.length} control(s), but index ${target.index} is out of bounds.`
        );
      }
      return picked.ref;
    }
    if (candidates.length > 1) {
      // Prefer writable input or interactive button if multiple nodes (e.g. AXStaticText inside AXButton) share a label.
      const interactive = candidates.filter(
        (n) =>
          n.valueSettable === true ||
          StarlightCoordinator.#INTERACTIVE_ROLES.has(n.role) ||
          (n.actions || []).includes('AXPress')
      );
      if (interactive.length === 1) return interactive[0].ref;
      // Pick the last (bottom-most) matching control when streaming lists repeat labels only if caller passed index; otherwise report ambiguity clearly.
      throw new PolicyError(
        'ambiguous_target',
        `Semantic target ${JSON.stringify(target)} matched ${candidates.length} controls (${candidates
          .slice(0, 5)
          .map((c) => `${c.ref}:${c.role}`)
          .join(', ')}). Refine role/title or pass target.index.`
      );
    }
    return candidates[0].ref;
  }

  #assertNativeTarget(snapMeta, assertTarget) {
    StarlightCoordinator.#validateSemanticTarget(assertTarget);
    if (!snapMeta || !Array.isArray(snapMeta.nodes)) {
      throw new PolicyError(
        'stale_snapshot',
        'Snapshot metadata not found for assertTarget; call native_observe first.'
      );
    }
    try {
      return this.#resolveSemanticTarget(snapMeta, assertTarget);
    } catch (err) {
      if (err?.code === 'target_not_found') {
        const roleWant = typeof assertTarget.role === 'string' ? assertTarget.role.trim() : '';
        const pool = roleWant
          ? snapMeta.nodes.filter((n) => n.role === roleWant && n.enabled !== false)
          : snapMeta.nodes.filter((n) => n.role === 'AXWindow' || n.role === 'AXPopUpButton' || n.role === 'AXHeading');
        const actualControls = pool.slice(0, 8).map((n) => ({
          ref: n.ref,
          role: n.role,
          ...(n.title ? { title: n.title } : {}),
          ...(n.desc ? { desc: n.desc } : {}),
        }));
        throw new PolicyError(
          'assertion_failed',
          `Precondition assertTarget ${JSON.stringify(assertTarget)} did not match the target window; action aborted before mutating state.`,
          { notDispatched: true, assertTarget, actualControls }
        );
      }
      throw err;
    }
  }

  async #probePostInterruptionState(bundleId, windowId) {
    if (process.platform !== 'darwin' || !this.#native.connected) return null;
    try {
      const snap = await this.#native.request(
        'observe',
        {
          bundleId,
          ...(windowId !== undefined && windowId !== null ? { windowId: Number(windowId) } : {}),
          allowPaused: true,
          deniedOrigins: this.#deniedOrigins,
          screenshot: false,
          ocr: false,
          maxNodes: 400,
          maxDepth: 36,
        },
        { timeoutMs: 4000 }
      );
      const tree = Array.isArray(snap?.tree) ? snap.tree : [];
      const winNode = tree.find((n) => n.role === 'AXWindow');
      const headerControls = tree
        .filter((n) => (n.role === 'AXPopUpButton' || n.role === 'AXHeading') && (n.title || n.description))
        .slice(0, 4)
        .map((n) => ({ role: n.role, title: String(n.title || n.description).slice(0, 120) }));
      const textInputs = tree
        .filter((n) => ['AXTextArea', 'AXTextField', 'AXComboBox'].includes(n.role) && n.secure !== true)
        .slice(0, 6)
        .map((n) => {
          const val = typeof n.value === 'string' ? n.value : '';
          return {
            role: n.role,
            ...(n.title || n.description ? { title: String(n.title || n.description).slice(0, 80) } : {}),
            isEmpty: val.trim().length === 0,
            valueLength: val.length,
            ...(val ? { valuePreview: val.replace(/\s+/g, ' ').trim().slice(0, 120) } : {}),
          };
        });
      const buttons = tree
        .filter((n) => n.role === 'AXButton' && n.enabled !== false && (n.title || n.description))
        .slice(0, 16)
        .map((n) => String(n.title || n.description).slice(0, 80));
      return {
        observedAt: snap?.observedAt || Date.now(),
        paused: snap?.paused === true,
        windowId: snap?.windowId ?? windowId ?? null,
        ...(winNode?.title ? { windowTitle: String(winNode.title).slice(0, 160) } : {}),
        ...(headerControls.length ? { headerControls } : {}),
        ...(textInputs.length ? { textInputs } : {}),
        ...(buttons.length ? { buttons } : {}),
      };
    } catch {
      return null;
    }
  }

  #compactNativeSnapshot(snap, bundleId, { interactiveOnly = false, roles = null, contains = null, compact = false } = {}) {
    if (!snap || typeof snap !== 'object') return snap;
    const refMap = new Map();
    const allCompactNodes = [];
    const roleFilter =
      Array.isArray(roles) && roles.length
        ? new Set(roles.map((r) => String(r || '').trim()).filter(Boolean))
        : null;
    const containsFilter =
      typeof contains === 'string' && contains.trim().length > 0
        ? contains.trim().toLowerCase()
        : null;
    let idx = 0;
    for (const node of snap.tree || []) {
      const cleanActions = (node.actions || []).filter(
        (a) => /^AX[A-Za-z]+$/.test(a) && a !== 'AXShowMenu' && a !== 'AXScrollToVisible'
      );
      const isVisibleImage =
        node.role === 'AXImage' &&
        node.frame &&
        node.frame.width >= 6 &&
        node.frame.height >= 6;
      const hasInfo =
        node.role === 'AXWindow' ||
        Boolean(node.title) ||
        Boolean(node.description) ||
        Boolean(node.placeholder) ||
        (node.value !== undefined && node.value !== '') ||
        node.valueSettable === true ||
        cleanActions.length > 0 ||
        isVisibleImage ||
        node.secure === true;
      if (!hasInfo) continue;
      const alias = `n${++idx}`;
      if (node.ref) refMap.set(alias, node.ref);
      const row = { ref: alias, role: node.role };
      if (node.title) row.title = node.title;
      if (node.description) row.desc = node.description;
      if (node.placeholder) row.placeholder = node.placeholder;
      if (node.value !== undefined && node.value !== '') row.value = node.value;
      if (node.valueSettable === true) row.valueSettable = true;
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
      allCompactNodes.push(row);
    }
    const winW = snap.frame?.width || 0;
    const winH = snap.frame?.height || 0;
    const textInputRoles = new Set(['AXTextArea', 'AXTextField', 'AXSearchField', 'AXComboBox']);
    const compactTree = allCompactNodes.filter((row) => {
      if (row.role === 'AXWindow') return true;
      if (roleFilter && !roleFilter.has(row.role)) return false;
      if (containsFilter) {
        const hay = `${row.title || ''}\n${row.desc || ''}\n${row.placeholder || ''}\n${row.value || ''}`.toLowerCase();
        if (!hay.includes(containsFilter)) return false;
      }
      if (interactiveOnly === true) {
        const isGroupWrapper =
          row.role === 'AXGroup' &&
          !row.title &&
          !row.desc &&
          !row.placeholder &&
          !row.value &&
          row.valueSettable !== true;
        if (isGroupWrapper) return false;
        const isInteractive =
          row.valueSettable === true ||
          StarlightCoordinator.#INTERACTIVE_ROLES.has(row.role) ||
          (row.actions || []).some((a) => ['AXPress', 'AXOpen', 'AXConfirm', 'AXPick'].includes(a));
        if (!isInteractive) return false;
        // Strip Chromium/Electron scroll-clipped 0–2px ghost buttons and off-viewport history controls,
        // while always retaining text input fields so focused/composer inputs are never hidden.
        if (row.frame && !textInputRoles.has(row.role) && row.valueSettable !== true) {
          const [fx, fy, fw, fh] = row.frame;
          if (fw <= 2 || fh <= 2) return false;
          if (winW > 0 && winH > 0 && (fx + fw <= 0 || fx >= winW || fy + fh <= 0 || fy >= winH)) {
            return false;
          }
        }
      }
      return true;
    });
    if (snap.snapshotId && snap.frame) {
      this.#nativeSnapshots.set(snap.snapshotId, {
        bundleId,
        windowId: snap.windowId,
        frame: snap.frame,
        refMap,
        nodes: allCompactNodes,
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
    };
    if (snap.paused === true) out.paused = true;
    if (compact === true) {
      out.format = 'compact-tuple';
      out.columns = ['ref', 'role', 'label', 'frame', 'value'];
      out.elements = compactTree.map((row) => {
        const label = String(row.title || row.desc || row.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        const val =
          row.value !== undefined && row.value !== ''
            ? String(row.value).replace(/\s+/g, ' ').trim().slice(0, 120)
            : '';
        const tuple = [row.ref, row.role, label, row.frame || null];
        if (val) tuple.push(val);
        return tuple;
      });
    } else {
      out.tree = compactTree;
    }
    if (interactiveOnly === true || roleFilter || containsFilter) {
      out.filteredFrom = allCompactNodes.length;
    }
    if (snap.truncated) out.truncated = true;
    if (snap.warnings?.length) out.warnings = snap.warnings;
    if (snap.ocr?.length) out.ocr = snap.ocr;
    if (snap.image) out.image = snap.image;
    return out;
  }

  static #validateChromeTarget(target) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new PolicyError('invalid_action', 'target must be an object with role/title/contains.');
    }
    const hasCriterion =
      (typeof target.role === 'string' && target.role.trim().length > 0) ||
      (typeof target.title === 'string' && target.title.trim().length > 0) ||
      (typeof target.contains === 'string' && target.contains.trim().length > 0);
    if (!hasCriterion) {
      throw new PolicyError('invalid_action', 'target requires at least one of role, title, or contains.');
    }
    if (
      target.index !== undefined &&
      (!Number.isInteger(target.index) || target.index < 0 || target.index > 200)
    ) {
      throw new PolicyError('invalid_action', 'target.index must be a non-negative integer <= 200.');
    }
    return target;
  }

  #resolveChromeTarget(tree, target) {
    StarlightCoordinator.#validateChromeTarget(target);
    const nodes = Array.isArray(tree) ? tree : [];
    if (!nodes.length) {
      throw new PolicyError(
        'stale_snapshot',
        'No cached Chrome snapshot tree is available for semantic target resolution; call chrome_observe first.'
      );
    }
    const roleWant = typeof target.role === 'string' && target.role.trim() ? target.role.trim().toLowerCase() : null;
    const titleWant = typeof target.title === 'string' && target.title.trim() ? target.title.trim() : null;
    const containsWant =
      typeof target.contains === 'string' && target.contains.trim() ? target.contains.trim().toLowerCase() : null;

    const matchesNode = (n, caseInsensitiveTitle) => {
      if (!n || !n.ref || n.disabled) return false;
      if (roleWant && String(n.role || '').toLowerCase() !== roleWant) return false;
      const t = String(n.title || '');
      const v = String(n.value || '');
      const h = String(n.href || '');
      if (titleWant) {
        const ok = caseInsensitiveTitle ? t.toLowerCase() === titleWant.toLowerCase() : t === titleWant;
        if (!ok) return false;
      }
      if (containsWant) {
        const hay = `${t}\n${v}\n${h}`.toLowerCase();
        if (!hay.includes(containsWant)) return false;
      }
      return true;
    };

    let candidates = nodes.filter((n) => matchesNode(n, false));
    if (!candidates.length) candidates = nodes.filter((n) => matchesNode(n, true));
    if (!candidates.length) {
      throw new PolicyError(
        'target_not_found',
        `No enabled Chrome control matched semantic target ${JSON.stringify(target)}.`
      );
    }
    if (target.index !== undefined) {
      if (target.index >= candidates.length) {
        throw new PolicyError(
          'target_not_found',
          `Semantic target index ${target.index} out of range (matched ${candidates.length} control(s)).`
        );
      }
      return candidates[target.index].ref;
    }
    if (candidates.length > 1) {
      const sample = candidates.slice(0, 5).map((c) => `${c.ref}:${c.role}:${c.title || ''}`).join(', ');
      throw new PolicyError(
        'ambiguous_target',
        `Semantic target ${JSON.stringify(target)} matched ${candidates.length} controls (${sample}); specify index or narrower criteria.`
      );
    }
    return candidates[0].ref;
  }

  #compactChromeSnapshot(snap, opts = {}) {
    if (!snap || typeof snap !== 'object') return snap;
    const fullTree = (snap.tree || []).map((n) => {
      const row = { ref: n.ref, role: n.role, title: n.title };
      if (n.value !== undefined && n.value !== '') row.value = n.value;
      if (n.hasValue) row.hasValue = true;
      if (n.checked !== undefined) row.checked = n.checked;
      if (n.selected !== undefined) row.selected = n.selected;
      if (n.expanded !== undefined) row.expanded = n.expanded;
      if (n.disabled) row.disabled = true;
      if (n.readOnly) row.readOnly = true;
      if (n.href) row.href = n.href;
      if (n.frameId) row.frameId = n.frameId;
      if (n.frameHost) row.frameHost = n.frameHost;
      if (n.options) row.options = n.options;
      if (n.rect) row.rect = [n.rect.x, n.rect.y, n.rect.w, n.rect.h];
      return row;
    });

    const roleSet =
      Array.isArray(opts.roles) && opts.roles.length
        ? new Set(opts.roles.map((r) => String(r).trim().toLowerCase()).filter(Boolean))
        : null;
    const containsLower =
      typeof opts.contains === 'string' && opts.contains.trim() ? opts.contains.trim().toLowerCase() : null;
    const inViewportOnly = opts.inViewportOnly === true;
    const includeText = opts.includeText !== false;
    const maxElements =
      Number.isInteger(opts.maxElements) && opts.maxElements >= 1
        ? Math.min(300, opts.maxElements)
        : null;
    const vp = snap.viewport || {};
    const vpW = Number(vp.width) || 0;
    const vpH = Number(vp.height) || 0;

    let tree = fullTree;
    const filtered = Boolean(roleSet || containsLower || inViewportOnly || maxElements);
    if (roleSet) {
      tree = tree.filter((n) => roleSet.has(String(n.role || '').toLowerCase()));
    }
    if (containsLower) {
      tree = tree.filter((n) =>
        `${n.title || ''}\n${n.value || ''}\n${n.href || ''}\n${n.frameHost || ''}`.toLowerCase().includes(containsLower)
      );
    }
    if (inViewportOnly && vpW > 0 && vpH > 0) {
      tree = tree.filter((n) => {
        if (!Array.isArray(n.rect) || n.rect.length < 4) return false;
        const [x, y, w, h] = n.rect;
        if (n.frameId > 0) return w > 0 && h > 0 && x + w > 0 && y + h > 0;
        return w > 0 && h > 0 && x + w > 0 && x < vpW && y + h > 0 && y < vpH;
      });
    }
    if (maxElements && tree.length > maxElements) {
      tree = tree.slice(0, maxElements);
    }

    const out = {
      snapshotId: snap.snapshotId,
      url: snap.url,
      title: snap.title,
      viewport: snap.viewport,
      tree,
    };
    if (filtered && tree.length !== fullTree.length) out.filteredFrom = fullTree.length;
    if (includeText && snap.text !== undefined) out.text = snap.text;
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
    await this.#configStore.load();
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
    const nativeUserStopped = nativeStatus?.userStopped === true;
    if (nativeUserStopped && !cfg.paused) {
      await this.#configStore.update({ paused: true }).catch(() => {});
    }
    const latestCfg = this.#configStore.current;
    const effectivePaused = Boolean(latestCfg.paused || nativeUserStopped);
    let effectivePerm = nativeStatus?.permissionMode ?? latestCfg.permissionMode ?? 'standard';
    let effectivePrivateInput = nativeStatus?.privateInput ?? null;
    if (process.platform === 'darwin' && this.#native.connected && nativeStatus && !nativeStatus.error) {
      const synced = await this.#syncNativePolicyAndInput(nativeStatus, latestCfg, signal);
      effectivePerm = synced.permissionMode;
      effectivePrivateInput = synced.privateInput;
    }
    const helperSessionActive = Boolean(
      nativeStatus && !nativeStatus.error && nativeStatus.paused === false
    );
    const nativeReady = Boolean(
      process.platform === 'darwin' &&
        helperBuilt &&
        latestCfg.enabled &&
        !effectivePaused &&
        !nativeStatus?.error &&
        (nativeStatus ? nativeStatus.permissions?.accessibility === true : false)
    );
    if (
      !this.#bridge.autoReady &&
      this.#bridge.connectionState === 'offline' &&
      typeof this.#bridge.waitForLauncher === 'function'
    ) {
      await this.#bridge.waitForLauncher(signal, 1200);
    }
    const launcherInfo =
      this.#bridge.autoReady && typeof this.#bridge.probeLauncher === 'function'
        ? await this.#bridge.probeLauncher(signal).catch(() => null)
        : null;
    return {
      product: 'agy-starlight-cursor',
      version: '1.1.0',
      platform: process.platform,
      config: latestCfg,
      paused: effectivePaused,
      native: {
        supported: process.platform === 'darwin',
        helperBuilt,
        helperPath: this.#helperPath,
        connected: this.#native.connected,
        permissions: nativeStatus?.permissions ?? null,
        paused: effectivePaused,
        sessionActive: helperSessionActive,
        ready: nativeReady,
        userStopped: nativeUserStopped,
        permissionMode: effectivePerm,
        cursor: nativeStatus?.cursor ?? null,
        privateInput: effectivePrivateInput,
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
        extensionVersion: launcherInfo?.extensionVersion ?? null,
        protocolVersion: launcherInfo?.protocolVersion ?? null,
        expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
        needsReload: launcherInfo?.needsReload === true,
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
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'privateSkyLight')) {
        await this.#native
          .request(
            'input.configure',
            { userInitiated: true, privateSkyLight: next.privateSkyLight === true },
            { timeoutMs: 5000 }
          )
          .catch(() => {});
      }
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'permissionMode')) {
        await this.#native
          .request(
            'policy.configure',
            { userInitiated: true, permissionMode: next.permissionMode || 'standard' },
            { timeoutMs: 5000 }
          )
          .catch(() => {});
      }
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
    if (
      process.platform === 'darwin' &&
      (this.#native.connected || (await this.helperExecutableAvailable()))
    ) {
      try {
        await this.#native.request('resume', { userInitiated: true });
      } catch {
        // next native operation will run session.start cleanly
      }
      this.#sessionReady = false;
    }
    return { paused: false, status: await this.status({ probeNative: true }) };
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

  async #assertSafeNativeTarget(bundleId) {
    await this.#configStore.load();
    const permissionMode = this.#configStore.current.permissionMode || 'standard';
    assertSafeTarget(bundleId, permissionMode);
    return permissionMode;
  }

  async nativeOpenApp({ bundleId, signal }) {
    return this.#exclusive(async () => {
      await this.#assertSafeNativeTarget(bundleId);
      await this.#ensureNativeSession(signal);
      const res = await this.#native.request('app.open', { bundleId }, { signal });
      // Wait briefly until at least one AX window is ready so immediate native_observe succeeds
      const deadline = Date.now() + 2200;
      while (Date.now() < deadline && !signal?.aborted) {
        const listed = await this.#native
          .request('windows.list', { bundleId, deniedOrigins: this.#deniedOrigins }, { signal, timeoutMs: 2500 })
          .catch(() => null);
        if (listed?.windows?.length) {
          return { ...res, windowsReady: listed.windows.length };
        }
        await new Promise((r) => setTimeout(r, 140));
      }
      return res;
    });
  }

  async nativeWindows({ bundleId, signal }) {
    return this.#exclusive(async () => {
      await this.#assertSafeNativeTarget(bundleId);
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
    maxNodes,
    maxDepth,
    interactiveOnly = false,
    roles = null,
    contains = null,
    compact = false,
    signal,
  }) {
    return this.#exclusive(async () => {
      await this.#assertSafeNativeTarget(bundleId);
      const { paused } = await this.#ensureNativeReadOnlySession(signal);
      const cfg = this.#configStore.current;
      const allowScreenshot = screenshot === true && cfg.screenshots !== false;
      const deepScan = allowScreenshot || ocr === true;
      const defaultNodes = deepScan ? 1400 : 1000;
      const defaultDepth = deepScan ? 56 : 48;
      const params = {
        bundleId,
        allowPaused: true,
        deniedOrigins: this.#deniedOrigins,
        screenshot: allowScreenshot,
        ocr: ocr === true,
        maxNodes: Math.max(10, Math.min(2000, Number(maxNodes) || defaultNodes)),
        maxDepth: Math.max(2, Math.min(64, Number(maxDepth) || defaultDepth)),
      };
      if (windowId !== undefined && windowId !== null) params.windowId = Number(windowId);
      const timeoutMs = ocr === true ? 35_000 : 20_000;
      const snap = await this.#native.request('observe', params, { signal, timeoutMs });
      if (paused && snap && typeof snap === 'object') snap.paused = true;
      return this.#compactNativeSnapshot(snap, bundleId, {
        interactiveOnly: interactiveOnly === true,
        roles,
        contains,
        compact: compact === true,
      });
    });
  }

  async #runSingleNativeStep(
    bundleId,
    stepInput,
    { signal, interactiveOnly = false, roles = null, compact = false } = {}
  ) {
    let normalized = { ...stepInput };
    const semanticTarget = normalized.target;
    delete normalized.target;
    delete normalized.assertTarget;
    delete normalized.interactiveOnly;
    delete normalized.roles;
    delete normalized.compact;

    if (normalized.action === 'doubleClick') {
      normalized.action = 'click';
      normalized.count = 2;
    } else if (normalized.action === 'rightClick') {
      normalized.action = 'click';
      normalized.button = 'right';
    }

    const snapMeta = this.#nativeSnapshots.get(normalized.snapshotId);
    if (semanticTarget !== undefined && !normalized.elementRef) {
      normalized.elementRef = this.#resolveSemanticTarget(snapMeta, semanticTarget);
    }

    const validated = validateAction(normalized);
    if (validated.elementRef && snapMeta?.refMap?.has(validated.elementRef)) {
      validated.elementRef = snapMeta.refMap.get(validated.elementRef);
    }
    const coords =
      validated.relative === true
        ? normalizeCoordinates(validated, snapMeta?.frame)
        : validated;
    const cfg = this.#configStore.current;
    // Never allow an untrusted caller to escalate to foreground mode unless
    // the user explicitly enabled foreground mode in Starlight Cursor Studio.
    if (coords.mode === 'foreground' && cfg.mode !== 'foreground') {
      throw new PolicyError(
        'approval_required',
        'Foreground mode must be enabled in Starlight Cursor Studio before using mode="foreground".'
      );
    }
    const mode = coords.mode || (cfg.mode === 'foreground' ? 'foreground' : 'preserve');
    const foregroundApproved = mode === 'foreground' && cfg.mode === 'foreground';

    const params = {
      ...coords,
      bundleId,
      mode,
      ...(foregroundApproved ? { foregroundApproved: true } : {}),
      deniedOrigins: this.#deniedOrigins,
    };
    delete params.relative;

    try {
      const res = await this.#native.request('action', params, { signal });
      if (res?.snapshot) {
        res.snapshot = this.#compactNativeSnapshot(res.snapshot, bundleId, {
          interactiveOnly: interactiveOnly === true,
          roles,
          compact: compact === true,
        });
      }
      return res;
    } catch (err) {
      const uncertainCodes = new Set([
        'paused',
        'cancelled',
        'action_uncertain',
        'foreground_changed',
        'timeout',
        'delivery_failed',
      ]);
      if (err && typeof err === 'object' && uncertainCodes.has(err.code)) {
        const postState = await this.#probePostInterruptionState(bundleId, snapMeta?.windowId);
        if (postState) {
          err.details = {
            ...(err.details && typeof err.details === 'object' ? err.details : {}),
            postState,
          };
        }
      }
      throw err;
    } finally {
      this.#nativeSnapshots.delete(validated.snapshotId);
    }
  }

  async nativeAction(input, { signal } = {}) {
    return this.#exclusive(async () => {
      const {
        bundleId,
        interactiveOnly = false,
        roles = null,
        compact = false,
        assertTarget = undefined,
        ...rest
      } = input;
      await this.#assertSafeNativeTarget(bundleId);
      await this.#ensureNativeSession(signal);

      if (assertTarget !== undefined) {
        const initialSnapMeta = this.#nativeSnapshots.get(rest.snapshotId);
        this.#assertNativeTarget(initialSnapMeta, assertTarget);
      }

      if (rest.action === 'batch') {
        const steps = Array.isArray(rest.steps) ? rest.steps : [];
        if (!steps.length || steps.length > 20) {
          throw new PolicyError('invalid_action', 'Batch steps must contain between 1 and 20 actions.');
        }
        if (typeof rest.snapshotId !== 'string' || !rest.snapshotId.trim()) {
          throw new PolicyError('invalid_action', 'Batch requires a fresh snapshotId.');
        }
        const cfg = this.#configStore.current;
        // Pre-validate every step BEFORE dispatching step 0 so invalid later steps
        // never partially mutate the app. Steps >= 1 may use semantic `target`
        // (resolved against the fresh post-step snapshot) instead of brittle `elementRef`.
        for (let i = 0; i < steps.length; i += 1) {
          const step = steps[i];
          if (!step || typeof step !== 'object' || Array.isArray(step) || step.action === 'batch') {
            throw new PolicyError('invalid_action', `Invalid batch step at index ${i}.`);
          }
          if (i >= 1 && step.elementRef !== undefined) {
            throw new PolicyError(
              'invalid_action',
              `Batch step ${i} cannot reuse elementRef across snapshot mutations; use target ({role,title,contains}), coordinates, press/type/scroll/wait, or a separate observe.`
            );
          }
          const probe = {
            ...step,
            snapshotId: rest.snapshotId,
            ...(rest.mode && !step.mode ? { mode: rest.mode } : {}),
          };
          if (probe.target !== undefined) {
            StarlightCoordinator.#validateSemanticTarget(probe.target);
            delete probe.target;
            if (!probe.elementRef) probe.elementRef = '__semantic_target__';
          }
          if (probe.action === 'doubleClick') {
            probe.action = 'click';
            probe.count = 2;
          } else if (probe.action === 'rightClick') {
            probe.action = 'click';
            probe.button = 'right';
          }
          const checked = validateAction(probe);
          if (checked.mode === 'foreground' && cfg.mode !== 'foreground') {
            throw new PolicyError(
              'approval_required',
              'Foreground mode must be enabled in Starlight Cursor Studio before using mode="foreground".'
            );
          }
        }

        let currentSnapshotId = rest.snapshotId;
        const completed = [];
        let lastSnapshot = null;
        for (let i = 0; i < steps.length; i += 1) {
          const step = steps[i];
          const stepPayload = {
            ...step,
            snapshotId: currentSnapshotId,
            ...(rest.mode && !step.mode ? { mode: rest.mode } : {}),
          };
          try {
            const isLast = i === steps.length - 1;
            const res = await this.#runSingleNativeStep(bundleId, stepPayload, {
              signal,
              interactiveOnly: isLast ? interactiveOnly === true : false,
              roles: isLast ? roles : null,
              compact: isLast ? compact === true : false,
            });
            completed.push({
              index: i,
              action: step.action,
              dispatch: res?.dispatch || null,
            });
            lastSnapshot = res?.snapshot || null;
            if (lastSnapshot?.snapshotId) {
              currentSnapshotId = lastSnapshot.snapshotId;
            } else if (i + 1 < steps.length) {
              throw new PolicyError('stale_snapshot', 'Batch step did not return a fresh snapshotId.');
            }
          } catch (err) {
            if (completed.length > 0 && err && typeof err === 'object') {
              err.details = {
                ...(err.details && typeof err.details === 'object' ? err.details : {}),
                notDispatched: false,
                partialBatch: true,
                completedCount: completed.length,
                failedIndex: i,
                completed,
                snapshotId: lastSnapshot?.snapshotId || null,
              };
            }
            throw err;
          }
        }
        return { batch: completed, snapshot: lastSnapshot };
      }

      return this.#runSingleNativeStep(bundleId, rest, {
        signal,
        interactiveOnly: interactiveOnly === true,
        roles,
        compact: compact === true,
      });
    });
  }

  async nativeClickButton({
    bundleId,
    name,
    names,
    windowId,
    maxDepth,
    interactiveOnly = false,
    signal,
  }) {
    return this.#exclusive(async () => {
      await this.#assertSafeNativeTarget(bundleId);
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
        maxNodes: 1400,
        maxDepth: Math.max(2, Math.min(64, Number(maxDepth) || 56)),
      };
      if (windowId !== undefined && windowId !== null) observeParams.windowId = Number(windowId);
      let currentSnap = await this.#native.request('observe', observeParams, { signal });
      const cfg = this.#configStore.current;
      const mode = cfg.mode === 'foreground' ? 'foreground' : 'preserve';
      const clicks = [];
      let lastRes = null;

      for (const targetName of sequence) {
        const isPrimaryButton = (n) =>
          ['AXButton', 'AXRadioButton', 'AXCheckBox', 'AXMenuButton', 'AXPopUpButton', 'AXLink'].includes(
            n.role
          ) || (n.actions || []).includes('AXPress');
        const labelOf = (n) => String(n.title || n.description || n.value || '').trim();
        let candidates = (currentSnap.tree || []).filter(
          (n) => isPrimaryButton(n) && n.enabled !== false && labelOf(n) === targetName
        );
        if (candidates.length === 0) {
          const lower = targetName.toLowerCase();
          candidates = (currentSnap.tree || []).filter(
            (n) => isPrimaryButton(n) && n.enabled !== false && labelOf(n).toLowerCase() === lower
          );
        }
        if (candidates.length === 0) {
          // Electron / Chromium webviews often expose clickable pill buttons as AXGroup/AXStaticText without AXPress.
          const lower = targetName.toLowerCase();
          candidates = (currentSnap.tree || []).filter(
            (n) =>
              ['AXGroup', 'AXStaticText', 'AXTab'].includes(n.role) &&
              n.enabled !== false &&
              labelOf(n).toLowerCase() === lower
          );
        }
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

      const compact = this.#compactNativeSnapshot(currentSnap, bundleId, {
        interactiveOnly: interactiveOnly === true,
      });
      return sequence.length > 1
        ? { clicked: clicks, dispatch: lastRes?.dispatch, snapshot: compact }
        : { dispatch: lastRes?.dispatch, snapshot: compact };
    });
  }

  // ---- Chrome Extension operations ----

  async #ensureChromePageConnected({ tabId, appearance, signal } = {}) {
    const wanted = tabId != null ? String(tabId) : null;
    if (this.#bridge.connected && (!wanted || wanted === this.#bridge.currentTabId)) {
      return;
    }
    if (!this.#bridge.autoReady) return;
    const attachTarget = wanted || this.#lastChromeTabId || undefined;
    try {
      const attached = await this.#bridge.attachTab({ tabId: attachTarget, signal, appearance });
      if (attached?.tabId) this.#lastChromeTabId = String(attached.tabId);
    } catch (err) {
      // If cached #lastChromeTabId was closed, fall back to active Chrome tab
      if (!wanted && this.#lastChromeTabId && err?.code !== 'extension_reload_required') {
        this.#lastChromeTabId = null;
        const attached = await this.#bridge.attachTab({ signal, appearance });
        if (attached?.tabId) this.#lastChromeTabId = String(attached.tabId);
        return;
      }
      throw err;
    }
  }

  async chromeState({ includeTabs = true, signal } = {}) {
    const appearance = this.#configStore.appearance();
    if (
      !this.#bridge.autoReady &&
      this.#bridge.connectionState === 'offline' &&
      typeof this.#bridge.waitForLauncher === 'function'
    ) {
      await this.#bridge.waitForLauncher(signal, 2500);
    }
    const launcherInfo =
      this.#bridge.autoReady && typeof this.#bridge.probeLauncher === 'function'
        ? await this.#bridge.probeLauncher(signal).catch(() => null)
        : null;
    const base = {
      connectionState: this.#bridge.connectionState,
      sharedConnected: this.#bridge.connected,
      autoReady: this.#bridge.autoReady,
      extensionId: EXTENSION_ID,
      extensionDir: path.join(PLUGIN_ROOT, 'browser-extension'),
      extensionVersion: launcherInfo?.extensionVersion ?? null,
      protocolVersion: launcherInfo?.protocolVersion ?? null,
      expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
      needsReload: launcherInfo?.needsReload === true,
      ...(launcherInfo?.capabilities?.length ? { capabilities: launcherInfo.capabilities } : {}),
    };
    let openTabs;
    let taskTabs = [];
    if (includeTabs && this.#bridge.autoReady && !launcherInfo?.needsReload) {
      const [all, tracked] = await Promise.all([
        typeof this.#bridge.listAllTabs === 'function'
          ? this.#bridge.listAllTabs(signal).catch(() => null)
          : Promise.resolve(null),
        typeof this.#bridge.listTaskTabs === 'function'
          ? this.#bridge.listTaskTabs(signal, appearance).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (all?.tabs) openTabs = all.tabs;
      if (tracked?.tabs) taskTabs = tracked.tabs;
    }
    if (!this.#bridge.connected) {
      return {
        ...base,
        ...(taskTabs.length ? { taskTabs } : {}),
        ...(openTabs ? { openTabs } : {}),
      };
    }
    const meta = await this.#bridge.request('meta', { appearance }, signal).catch(() => null);
    if (meta?.tabId) this.#lastChromeTabId = String(meta.tabId);
    if (includeTabs && !taskTabs.length) {
      const listed =
        typeof this.#bridge.listTaskTabs === 'function'
          ? await this.#bridge.listTaskTabs(signal, appearance).catch(() => ({ tabs: [] }))
          : await this.#bridge.request('listTaskTabs', { appearance }, signal).catch(() => ({ tabs: [] }));
      taskTabs = listed.tabs || [];
    }
    return {
      ...base,
      ...(meta ? { meta } : {}),
      taskTabs,
      ...(openTabs ? { openTabs } : {}),
    };
  }

  async chromeOpenTab({ url, active = false, taskTitle, signal }) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      assertNotControlPlane(url, this.#deniedOrigins);
      const appearance = this.#configStore.appearance();
      this.#chromeSnapshot = null;
      const res = await this.#bridge.openUrl(url, { signal, appearance, taskTitle, active });
      if (res?.tabId) this.#lastChromeTabId = String(res.tabId);
      return res;
    });
  }

  async chromeObserve({
    screenshot = false,
    tabId,
    activate = false,
    roles,
    contains,
    inViewportOnly = false,
    includeText = true,
    maxElements,
    signal,
  } = {}) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      const appearance = this.#configStore.appearance();
      await this.#ensureChromePageConnected({ tabId, appearance, signal });

      const readOnce = async () => {
        const meta = await this.#bridge.request('meta', { appearance }, signal);
        if (meta?.tabId) this.#lastChromeTabId = String(meta.tabId);
        assertNotControlPlane(meta.url, this.#deniedOrigins);
        const snap = await this.#bridge.request(
          'observe',
          { tabId: meta.tabId, url: meta.url, appearance },
          signal
        );
        return { meta, snap };
      };

      let meta;
      let snap;
      try {
        ({ meta, snap } = await readOnce());
      } catch (err) {
        // Recover seamlessly once if a redirect/service-worker wake transiently dropped the page channel
        if (err?.code === 'extension_disconnected' && this.#bridge.autoReady) {
          this.#bridge.disconnect(true);
          await this.#ensureChromePageConnected({
            tabId: tabId || this.#lastChromeTabId,
            appearance,
            signal,
          });
          ({ meta, snap } = await readOnce());
        } else {
          throw err;
        }
      }

      this.#chromeSnapshot = {
        snapshotId: snap.snapshotId,
        tabId: meta.tabId,
        url: meta.url,
        tree: Array.isArray(snap.tree) ? snap.tree : [],
        observedAt: Date.now(),
      };
      const cfg = this.#configStore.current;
      if (screenshot === true && cfg.screenshots !== false) {
        const img = await this.#bridge.request(
          'screenshot',
          { appearance, activate: activate === true },
          signal,
          10_000
        );
        snap.image = img;
      }
      return {
        meta,
        snapshot: this.#compactChromeSnapshot(snap, {
          roles,
          contains,
          inViewportOnly,
          includeText,
          maxElements,
        }),
      };
    });
  }

  async chromeAction(input, { signal } = {}) {
    return this.#exclusive(async () => {
      this.#assertEnabledAndRunning();
      const {
        action,
        snapshotId,
        ref,
        target,
        text,
        key,
        checked,
        labels,
        direction,
        amount,
        url,
        tabId,
        targetTabId,
        focus,
        muted,
        steps,
        filePath,
        filePaths,
        roles,
        contains,
        inViewportOnly = false,
        includeText = true,
        maxElements,
      } = input;

      const appearance = this.#configStore.appearance();

      if (action === 'wait') {
        const ms = Math.max(0, Math.min(2000, Number(amount) || 400));
        await new Promise((r) => setTimeout(r, ms));
        return { waitedMs: ms };
      }
      if (action === 'reloadExtension') {
        this.#chromeSnapshot = null;
        return this.#bridge.reloadExtension(signal);
      }
      if (action === 'listAllTabs') {
        return this.#bridge.listAllTabs(signal);
      }
      if (action === 'attachTab') {
        this.#chromeSnapshot = null;
        const attached = await this.#bridge.attachTab({ tabId: targetTabId, signal, appearance });
        if (attached?.tabId) this.#lastChromeTabId = String(attached.tabId);
        return attached;
      }
      if (action === 'listTaskTabs') {
        return typeof this.#bridge.listTaskTabs === 'function'
          ? this.#bridge.listTaskTabs(signal, appearance)
          : this.#bridge.request('listTaskTabs', { appearance }, signal);
      }
      if (action === 'selectTaskTab') {
        this.#chromeSnapshot = null;
        const shouldFocus = focus === true;
        const res =
          typeof this.#bridge.selectTaskTab === 'function'
            ? await this.#bridge.selectTaskTab({
                targetTabId,
                focus: shouldFocus,
                signal,
                appearance,
              })
            : await this.#bridge.request('selectTaskTab', { targetTabId, focus: shouldFocus, appearance }, signal);
        if (res?.tabId) this.#lastChromeTabId = String(res.tabId);
        return res;
      }
      if (action === 'closeTaskTab') {
        this.#chromeSnapshot = null;
        const res =
          typeof this.#bridge.closeTaskTab === 'function'
            ? await this.#bridge.closeTaskTab({ targetTabId, signal, appearance })
            : await this.#bridge.request('closeTaskTab', { targetTabId, appearance }, signal);
        if (res?.tabId && String(res.tabId) === this.#lastChromeTabId) {
          this.#lastChromeTabId = null;
        }
        return res;
      }
      if (['back', 'forward', 'reload'].includes(action)) {
        this.#chromeSnapshot = null;
        return typeof this.#bridge.historyAction === 'function'
          ? this.#bridge.historyAction(action, {
              tabId: targetTabId || this.#bridge.currentTabId || this.#lastChromeTabId,
              signal,
              appearance,
            })
          : this.#bridge.request(action, { appearance }, signal);
      }

      if (tabId && String(tabId) !== String(this.#bridge.currentTabId || '')) {
        this.#chromeSnapshot = null;
        await this.#ensureChromePageConnected({ tabId: String(tabId), appearance, signal });
      } else if (!this.#bridge.connected && this.#bridge.autoReady) {
        await this.#ensureChromePageConnected({ tabId: this.#lastChromeTabId, appearance, signal });
      }

      const freshCached =
        this.#chromeSnapshot &&
        (!tabId || String(this.#chromeSnapshot.tabId) === String(tabId)) &&
        Date.now() - this.#chromeSnapshot.observedAt < 110_000
          ? this.#chromeSnapshot
          : null;
      let targetTab;
      if (freshCached) {
        targetTab = { tabId: freshCached.tabId, url: freshCached.url };
      } else {
        try {
          targetTab = await this.#bridge.request('meta', { appearance }, signal);
        } catch (err) {
          if (err?.code === 'extension_disconnected' && this.#bridge.autoReady) {
            this.#bridge.disconnect(true);
            await this.#ensureChromePageConnected({ tabId: this.#lastChromeTabId, appearance, signal });
            targetTab = await this.#bridge.request('meta', { appearance }, signal);
          } else {
            throw err;
          }
        }
      }
      if (targetTab?.tabId) this.#lastChromeTabId = String(targetTab.tabId);
      assertNotControlPlane(targetTab.url, this.#deniedOrigins);
      if (action === 'navigate') {
        assertNotControlPlane(url, this.#deniedOrigins);
      }

      const activeSnapId = snapshotId || this.#chromeSnapshot?.snapshotId;
      if (!activeSnapId && action !== 'navigate' && action !== 'batch') {
        throw new PolicyError('snapshot_required', 'Call chrome_observe first to get a fresh snapshotId.');
      }

      let resolvedRef = ref;
      if (action !== 'batch' && !resolvedRef && target) {
        resolvedRef = this.#resolveChromeTarget(this.#chromeSnapshot?.tree, target);
      }

      let normalizedSteps = steps;
      if (action === 'batch') {
        if (!Array.isArray(steps) || !steps.length) {
          throw new PolicyError('invalid_action', 'batch requires a non-empty steps array.');
        }
        normalizedSteps = steps.slice(0, 12).map((step) => {
          if (step.target) {
            StarlightCoordinator.#validateChromeTarget(step.target);
          }
          // Attach ref fingerprint from cached snapshot so worker.js can relocate shifted numeric refs
          // safely after scroll/DOM updates instead of clicking a different control.
          if (step.ref && !step.target && Array.isArray(this.#chromeSnapshot?.tree)) {
            const match = this.#chromeSnapshot.tree.find((n) => n.ref === step.ref);
            if (match) {
              return {
                ...step,
                refHint: {
                  role: match.role || '',
                  title: match.title || '',
                  href: match.href || '',
                },
              };
            }
          }
          return step;
        });
      }

      let uploadFields = {};
      let stagedUploadId = null;
      if (action === 'upload') {
        const rawPaths = Array.isArray(filePaths) && filePaths.length
          ? filePaths
          : typeof filePath === 'string' && filePath.trim()
            ? [filePath]
            : [];
        if (!rawPaths.length) {
          throw new PolicyError('invalid_action', 'upload requires a local filePath or filePaths array.');
        }
        if (rawPaths.length > 6) {
          throw new PolicyError('invalid_action', 'upload supports at most 6 files per call.');
        }
        const mimeMap = {
          // Images
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
          '.bmp': 'image/bmp',
          '.ico': 'image/x-icon',
          '.avif': 'image/avif',
          '.heic': 'image/heic',
          '.heif': 'image/heif',
          '.tif': 'image/tiff',
          '.tiff': 'image/tiff',
          // Documents, slides, spreadsheets & text
          '.pdf': 'application/pdf',
          '.ppt': 'application/vnd.ms-powerpoint',
          '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          '.doc': 'application/msword',
          '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          '.xls': 'application/vnd.ms-excel',
          '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          '.key': 'application/vnd.apple.keynote',
          '.pages': 'application/vnd.apple.pages',
          '.numbers': 'application/vnd.apple.numbers',
          '.rtf': 'application/rtf',
          '.odt': 'application/vnd.oasis.opendocument.text',
          '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
          '.odp': 'application/vnd.oasis.opendocument.presentation',
          '.epub': 'application/epub+zip',
          '.md': 'text/markdown',
          '.txt': 'text/plain',
          '.csv': 'text/csv',
          '.tsv': 'text/tab-separated-values',
          '.json': 'application/json',
          '.xml': 'application/xml',
          '.yaml': 'application/yaml',
          '.yml': 'application/yaml',
          '.html': 'text/html',
          '.htm': 'text/html',
          // Video
          '.mp4': 'video/mp4',
          '.mov': 'video/quicktime',
          '.wmv': 'video/x-ms-wmv',
          '.webm': 'video/webm',
          '.mkv': 'video/x-matroska',
          '.avi': 'video/x-msvideo',
          '.m4v': 'video/x-m4v',
          '.flv': 'video/x-flv',
          '.mpeg': 'video/mpeg',
          '.mpg': 'video/mpeg',
          // Audio
          '.mp3': 'audio/mpeg',
          '.wav': 'audio/wav',
          '.m4a': 'audio/mp4',
          '.aac': 'audio/aac',
          '.ogg': 'audio/ogg',
          '.flac': 'audio/flac',
          '.opus': 'audio/opus',
          // Archives & code/data
          '.zip': 'application/zip',
          '.tar': 'application/x-tar',
          '.gz': 'application/gzip',
          '.tgz': 'application/gzip',
          '.7z': 'application/x-7z-compressed',
          '.rar': 'application/vnd.rar',
          '.ipynb': 'application/x-ipynb+json',
          '.py': 'text/x-python',
          '.js': 'text/javascript',
          '.mjs': 'text/javascript',
          '.ts': 'text/typescript',
          '.tsx': 'text/tsx',
          '.jsx': 'text/jsx',
          '.css': 'text/css',
          '.sql': 'application/sql',
          '.log': 'text/plain',
        };
        const INLINE_UPLOAD_MAX_BYTES = 512 * 1024;
        const STREAM_UPLOAD_CHUNK_BYTES = 512 * 1024;
        const MAX_UPLOAD_TOTAL_BYTES = 250 * 1024 * 1024;
        const fileMetas = [];
        let totalBytes = 0;
        for (const p of rawPaths) {
          if (typeof p !== 'string' || !p.trim()) {
            throw new PolicyError('invalid_action', 'Each upload file path must be a non-empty string.');
          }
          const resolved = await fs.realpath(path.resolve(p));
          const ext = path.extname(resolved).toLowerCase();
          if (!mimeMap[ext]) {
            throw new PolicyError('invalid_action', `Unsupported upload file type: ${ext || '(none)'}`);
          }
          const stat = await fs.stat(resolved);
          if (!stat.isFile() || stat.size === 0) {
            throw new PolicyError(
              'invalid_action',
              `Upload file must be a non-empty regular file: ${path.basename(resolved)}`
            );
          }
          totalBytes += stat.size;
          if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
            throw new PolicyError(
              'invalid_action',
              `Upload payload must be <= 250 MiB total (got ${totalBytes} bytes).`
            );
          }
          fileMetas.push({
            resolved,
            fileName: path.basename(resolved),
            fileMime: mimeMap[ext],
            size: stat.size,
            chunkCount: Math.ceil(stat.size / STREAM_UPLOAD_CHUNK_BYTES),
          });
        }

        if (totalBytes <= INLINE_UPLOAD_MAX_BYTES) {
          const loadedFiles = [];
          for (const meta of fileMetas) {
            const buf = await fs.readFile(meta.resolved);
            loadedFiles.push({
              fileName: meta.fileName,
              fileMime: meta.fileMime,
              fileBase64: buf.toString('base64'),
            });
          }
          uploadFields = {
            fileName: loadedFiles[0].fileName,
            fileMime: loadedFiles[0].fileMime,
            fileBase64: loadedFiles[0].fileBase64,
            files: loadedFiles,
          };
        } else {
          // Large-file streaming path (> 512 KiB up to 250 MiB): stream 512 KiB chunks through
          // Native Messaging into the page's isolated staging map so every frame stays well below
          // Chrome's 1 MiB Native Messaging limit without requiring CDP or OS file pickers.
          stagedUploadId = randomUUID();
          const frameMatch = typeof resolvedRef === 'string' ? /^f(\d+)-(\d+)$/.exec(resolvedRef.trim()) : null;
          const uploadFrameId = frameMatch ? Number(frameMatch[1]) : 0;
          try {
            await this.#bridge.request(
              'uploadStageBegin',
              {
                tabId: targetTab.tabId,
                url: targetTab.url,
                ...(uploadFrameId > 0 ? { frameId: uploadFrameId } : {}),
                uploadId: stagedUploadId,
                files: fileMetas.map((m) => ({
                  fileName: m.fileName,
                  fileMime: m.fileMime,
                  size: m.size,
                  chunkCount: m.chunkCount,
                })),
              },
              signal,
              15_000
            );
            const chunkBuf = Buffer.allocUnsafe(STREAM_UPLOAD_CHUNK_BYTES);
            for (let fIdx = 0; fIdx < fileMetas.length; fIdx += 1) {
              const meta = fileMetas[fIdx];
              const handle = await fs.open(meta.resolved, 'r');
              try {
                for (let cIdx = 0; cIdx < meta.chunkCount; cIdx += 1) {
                  const offset = cIdx * STREAM_UPLOAD_CHUNK_BYTES;
                  const toRead = Math.min(STREAM_UPLOAD_CHUNK_BYTES, meta.size - offset);
                  let filled = 0;
                  while (filled < toRead) {
                    const { bytesRead } = await handle.read(chunkBuf, filled, toRead - filled, offset + filled);
                    if (bytesRead <= 0) {
                      throw new PolicyError('operation_failed', `Unexpected EOF while reading ${meta.fileName}.`);
                    }
                    filled += bytesRead;
                  }
                  await this.#bridge.request(
                    'uploadStageChunk',
                    {
                      tabId: targetTab.tabId,
                      url: targetTab.url,
                      ...(uploadFrameId > 0 ? { frameId: uploadFrameId } : {}),
                      uploadId: stagedUploadId,
                      fileIndex: fIdx,
                      chunkIndex: cIdx,
                      chunkBase64: chunkBuf.subarray(0, filled).toString('base64'),
                    },
                    signal,
                    15_000
                  );
                }
              } finally {
                await handle.close();
              }
            }
            uploadFields = {
              uploadId: stagedUploadId,
              fileName: fileMetas[0].fileName,
              fileMime: fileMetas[0].fileMime,
            };
          } catch (err) {
            await this.#bridge
              .request(
                'uploadStageAbort',
                {
                  tabId: targetTab.tabId,
                  url: targetTab.url,
                  ...(uploadFrameId > 0 ? { frameId: uploadFrameId } : {}),
                  uploadId: stagedUploadId,
                },
                undefined,
                3000
              )
              .catch(() => {});
            if (err?.message && err.message.includes('不支持的操作: uploadStageBegin')) {
              throw new PolicyError(
                'extension_reload_required',
                'Chrome 中的 Geminya 扩展需要热重载以启用大文件分片直传，请先调用 chrome_action(action="reloadExtension") 后重试。'
              );
            }
            throw err;
          }
        }
      }

      const cfg = this.#configStore.current;
      const payload = {
        tabId: targetTab.tabId,
        url: targetTab.url,
        snapshotId: activeSnapId,
        ref: resolvedRef,
        text,
        key,
        checked,
        labels,
        direction,
        amount,
        destination: url,
        muted,
        steps: normalizedSteps,
        ...uploadFields,
        autoObserve: true,
        appearance,
        showCursor: cfg.overlayMode !== 'hidden',
        cursorMode: cfg.overlayMode,
        variant: cfg.cursorVariant,
        size: cfg.cursorSize,
        cursorHold: cfg.cursorHoldMs,
        reducedMotion: cfg.reducedMotion,
      };

      const timeout = action === 'batch' ? 25_000 : action === 'upload' ? 30_000 : 14_000;
      let res;
      try {
        res = await this.#bridge.request(action, payload, signal, timeout);
      } catch (err) {
        if (stagedUploadId) {
          await this.#bridge
            .request(
              'uploadStageAbort',
              { tabId: targetTab.tabId, url: targetTab.url, uploadId: stagedUploadId },
              undefined,
              3000
            )
            .catch(() => {});
        }
        throw err;
      }
      this.#chromeSnapshot = null;

      if (res?.snapshot?.snapshotId) {
        this.#chromeSnapshot = {
          snapshotId: res.snapshot.snapshotId,
          tabId: targetTab.tabId,
          url: res.snapshot.url || targetTab.url,
          tree: Array.isArray(res.snapshot.tree) ? res.snapshot.tree : [],
          observedAt: Date.now(),
        };
        return {
          ...(res.batch ? { batch: res.batch } : { result: res.result ?? res }),
          snapshot: this.#compactChromeSnapshot(res.snapshot, {
            roles,
            contains,
            inViewportOnly,
            includeText,
            maxElements,
          }),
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
