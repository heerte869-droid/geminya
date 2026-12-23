import { groupNewTab, releaseGroups } from './task-tabs.js';
import { operate } from './page.js';

const HOST_PAGE = 'local.antigravity.starlight_browser';
const HOST_TASKS = 'local.antigravity.starlight_tasks';
const PROTOCOL_VERSION = 2;
const CAPABILITIES = [
  'ping',
  'listAllTabs',
  'attachTab',
  'openTask',
  'listTaskTabs',
  'selectTaskTab',
  'closeTaskTab',
  'closeTab',
  'navigateTab',
  'back',
  'forward',
  'reload',
  'batch',
  'shadowDom',
  'freeCall',
  'reloadExtension',
  'chunkedUpload',
  'isolatedTaskWindow',
  'crossOriginIframes',
];
const HOTSPOTS = {
  large: { x: 0.0764, y: 0.0695 },
  mini: { x: 0.1008, y: 0.092 },
};

let generation = 0;
let activity = null;
const pending = new Set();
let link = null;
let target = null;
let connected = false;
let launcher = null;
let launcherReady = false;
let launcherRetry = null;
let taskMembers = [];
let closingTabId = null;
let taskWindowId = null;
const frameSnapshotsByTab = new Map();

function isBlockedSubframeUrl(rawHref) {
  try {
    const s = String(rawHref || '').toLowerCase();
    if (!s || s === 'about:blank' || s === 'about:srcdoc') return false;
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) return true;
    const h = u.hostname;
    const p = u.pathname;
    if (
      /(^|\.)(stripe\.com|stripe\.network|paypal\.com|paypalobjects\.com|braintreegateway\.com|adyen\.com|squarecdn\.com|alipay\.com|pay\.weixin\.qq\.com)$/.test(h) ||
      /(^|\.)(recaptcha\.net|hcaptcha\.com|arkoselabs\.com|funcaptcha\.com|geetest\.com)$/.test(h) ||
      h === 'challenges.cloudflare.com' ||
      (h.endsWith('google.com') && p.startsWith('/recaptcha')) ||
      /(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com)$/.test(h)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function parseFrameRef(ref) {
  if (typeof ref === 'string') {
    const m = /^f(\d+)-(\d+)$/.exec(ref.trim());
    if (m) {
      return { frameId: Number(m[1]), localRef: m[2] };
    }
  }
  return { frameId: 0, localRef: ref };
}

function shortFrameHost(frameUrl) {
  try {
    const u = new URL(frameUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname;
  } catch {}
  return 'iframe';
}

async function saveTaskWindowId() {
  try {
    if (Number.isInteger(taskWindowId)) {
      await chrome.storage.session.set({ taskWindowId });
    } else {
      await chrome.storage.session.remove('taskWindowId');
    }
  } catch {}
}

async function getAliveTaskWindow() {
  if (!Number.isInteger(taskWindowId)) return null;
  const w = await chrome.windows.get(taskWindowId).catch(() => null);
  if (!w || w.incognito || w.type !== 'normal') {
    taskWindowId = null;
    void saveTaskWindowId();
    return null;
  }
  return w;
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

function effectiveTabUrl(tab, fallback = '') {
  if (isHttpUrl(tab?.url)) return tab.url;
  if (isHttpUrl(tab?.pendingUrl)) return tab.pendingUrl;
  if (isHttpUrl(fallback)) return fallback;
  return '';
}

function allowed(value) {
  if (!isHttpUrl(value) || !target) return false;
  if (target.allowAnyOrigin) return true;
  try {
    return new URL(value).origin === target.origin;
  } catch {
    return false;
  }
}

async function setIcon(id, active) {
  await Promise.allSettled([
    chrome.action.setBadgeText({ tabId: id, text: active ? '★' : '' }),
    chrome.action.setBadgeBackgroundColor({ tabId: id, color: '#6d4aff' }),
    chrome.action.setTitle({
      tabId: id,
      title: active ? 'Geminya 星喵光标正在协同此页 · 点击查看状态' : 'Geminya · 星喵光标',
    }),
  ]);
}

function clearPage(owner, callId) {
  if (!owner) return;
  owner.visual = null;
  owner.visualEpoch = (owner.visualEpoch || 0) + 1;
  void chrome.scripting
    .executeScript({
      injectImmediately: true,
      target: { tabId: owner.id },
      world: 'ISOLATED',
      func: (key, id, epoch) => {
        globalThis.__agyStarlightCursor?.disarm(key, epoch);
        if (globalThis.__agyStarlightShareKey !== key) return;
        if (id && globalThis.__agyStarlightFlight !== id) return;
        globalThis.__agyStarlightFlight = null;
        globalThis.__agyStarlightMarker?.remove();
      },
      args: [owner.key, callId ?? null, owner.visualEpoch],
    })
    .catch(() => {});
}

async function saveTaskMembers() {
  try {
    await chrome.storage.session.set({ taskMembers });
  } catch {}
}

function upsertTaskMember(entry) {
  const existing = taskMembers.find((m) => m.id === entry.id);
  if (existing) {
    Object.assign(existing, entry);
  } else {
    taskMembers.push({ ...entry });
  }
  if (target) {
    const tExisting = target.members.find((m) => m.id === entry.id);
    if (tExisting) Object.assign(tExisting, entry);
    else target.members.push({ ...entry });
  }
  void saveTaskMembers();
}

function removeTaskMember(tabId) {
  taskMembers = taskMembers.filter((m) => m.id !== tabId);
  if (target) {
    target.members = target.members.filter((m) => m.id !== tabId);
  }
  void saveTaskMembers();
}

function disconnect(forget = true) {
  if (forget) {
    generation++;
    void chrome.storage.session.remove('sharedTab').catch(() => {});
  }
  clearPage(target);
  activity = null;
  const old = link;
  const prev = target;
  link = null;
  target = null;
  connected = false;
  pending.clear();
  try {
    old?.disconnect();
  } catch {}
  if (prev) void setIcon(prev.id, false);
  if (forget && prev) void releaseGroups(prev.members);
}

async function waitForTabReady(tabId, timeoutMs = 6500) {
  let initial = await chrome.tabs.get(tabId).catch(() => null);
  if (!initial) throw new Error('目标标签页已关闭');
  if (isHttpUrl(initial.url) && initial.status === 'complete' && !initial.pendingUrl) {
    return initial;
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = 0;
    let settleDelay = 0;
    const done = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(settleDelay);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve((await chrome.tabs.get(tabId).catch(() => initial)) || initial);
    };
    const onRemoved = (removedId) => {
      if (removedId === tabId) void done();
    };
    const onUpdate = (id, change, tab) => {
      if (id !== tabId) return;
      if (isHttpUrl(tab.url) && (change.status === 'complete' || tab.status === 'complete')) {
        clearTimeout(settleDelay);
        // Brief settle window so immediate meta/JS redirects (e.g. Colab, OAuth) start before returning
        settleDelay = setTimeout(async () => {
          const latest = await chrome.tabs.get(tabId).catch(() => tab);
          if (!latest || (latest.status === 'complete' && !latest.pendingUrl)) {
            void done();
          }
        }, 140);
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdate);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(() => void done(), timeoutMs);
  });
}

async function metadata() {
  if (!target) throw new Error('没有共享标签页');
  let t = await chrome.tabs.get(target.id);
  if (
    t.status === 'loading' ||
    ((!t.url || t.url === 'about:blank') && isHttpUrl(t.pendingUrl))
  ) {
    t = await waitForTabReady(target.id, 4500);
  }
  if (!t.url || !allowed(t.url)) {
    throw new Error('标签页已离开共享站点，请在新页面点击星喵光标图标重新共享');
  }
  if (target.allowAnyOrigin) {
    try {
      const nextOrigin = new URL(t.url).origin;
      if (nextOrigin !== target.origin) {
        target.origin = nextOrigin;
        void saveShare(target);
      }
    } catch {}
  }
  const w = await chrome.windows.get(t.windowId);
  const member =
    target.members.find((entry) => entry.id === t.id) ||
    taskMembers.find((entry) => entry.id === t.id);
  return {
    extensionVersion: chrome.runtime.getManifest().version,
    protocolVersion: PROTOCOL_VERSION,
    tabId: String(t.id),
    url: t.url,
    active: t.active,
    tabMuted: t.mutedInfo?.muted === true,
    taskTabsSupported: true,
    formControlsSupported: true,
    inTaskGroup:
      member?.groupId != null && member.groupId === t.groupId && member.windowId === t.windowId,
    windowFocused: w.focused,
    windowBounds: { x: w.left, y: w.top, w: w.width, h: w.height },
    title: t.title?.slice(0, 240) || '',
  };
}

const imgs = new Map();
async function png(variant) {
  const k = variant === 'mini' ? 'mini' : 'large';
  if (!imgs.has(k)) {
    const bytes = new Uint8Array(
      await (await fetch(chrome.runtime.getURL('cursor-' + k + '.png'))).arrayBuffer()
    );
    let raw = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    imgs.set(k, 'data:image/png;base64,' + btoa(raw));
  }
  return imgs.get(k);
}

async function getPopupOverride() {
  try {
    const data = await chrome.storage.local.get('cursorPrefs');
    return data?.cursorPrefs || null;
  } catch {
    return null;
  }
}

function visualSettings(raw) {
  if (!raw || !['companion', 'clean', 'hidden'].includes(raw.mode)) return null;
  return {
    mode: raw.mode,
    variant: raw.variant === 'mini' ? 'mini' : 'large',
    size: Math.max(20, Math.min(128, Number(raw.size) || 48)),
    hold: Math.max(300, Math.min(15000, Number(raw.hold || raw.holdMs) || 1800)),
    reducedMotion: raw.reducedMotion === true,
  };
}

function updateVisual(owner, raw) {
  const settings = visualSettings(raw);
  if (!settings) return false;
  if (settings.mode === 'hidden') {
    if (owner.visual) clearPage(owner);
    return false;
  }
  if (JSON.stringify(settings) === JSON.stringify(owner.visual)) return false;
  owner.visual = settings;
  owner.visualEpoch = (owner.visualEpoch || 0) + 1;
  return true;
}

async function prepareLayer(owner, tab) {
  if (target !== owner || !owner?.visual || !allowed(tab.url)) return;
  const epoch = owner.visualEpoch;
  const style = owner.visual;
  const valid = () => target === owner && owner.visualEpoch === epoch && owner.visual === style;
  const [doc] = await chrome.scripting.executeScript({
    injectImmediately: true,
    target: { tabId: owner.id },
    world: 'ISOLATED',
    files: ['cursor-layer.js'],
  });
  if (!valid() || !doc?.documentId) return;
  const data = doc.result?.cached?.includes(style.variant) ? null : await png(style.variant);
  if (!valid()) return;
  const hs = HOTSPOTS[style.variant] || HOTSPOTS.large;
  await chrome.scripting.executeScript({
    injectImmediately: true,
    target: { tabId: owner.id, documentIds: [doc.documentId] },
    world: 'ISOLATED',
    func: (settings) => globalThis.__agyStarlightCursor?.bind(settings),
    args: [
      {
        ...style,
        data,
        hotspotX: hs.x,
        hotspotY: hs.y,
        key: owner.key,
        epoch,
        url: tab.url,
        active: tab.active,
      },
    ],
  });
}

chrome.tabs.onUpdated.addListener((id, change, tab) => {
  const owner = target;
  if (owner?.id === id && owner.allowAnyOrigin && isHttpUrl(tab.url)) {
    try {
      const nextOrigin = new URL(tab.url).origin;
      if (nextOrigin !== owner.origin) {
        owner.origin = nextOrigin;
        void saveShare(owner);
      }
    } catch {}
  }
  if (
    owner?.id === id &&
    owner.visual?.mode === 'companion' &&
    (change.status === 'complete' || change.url) &&
    allowed(tab.url)
  ) {
    void prepareLayer(owner, tab).catch(() => {});
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!target) return;
  const active = target.id === tabId;
  void chrome.scripting
    .executeScript({
      injectImmediately: true,
      target: { tabId: target.id },
      world: 'ISOLATED',
      func: (key, isActive) => globalThis.__agyStarlightCursor?.setActive(key, isActive),
      args: [target.key, active],
    })
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  removeTaskMember(tabId);
  if (tabId === closingTabId) return;
  if (target && target.id === tabId) disconnect(true);
});

chrome.windows?.onRemoved?.addListener?.((winId) => {
  if (winId === taskWindowId) {
    taskWindowId = null;
    void saveTaskWindowId();
  }
});

async function saveShare(owner) {
  if (target === owner) {
    await chrome.storage.session
      .set({
        sharedTab: {
          id: owner.id,
          origin: owner.origin,
          allowAnyOrigin: owner.allowAnyOrigin === true,
          members: owner.members,
          groupTitle: owner.groupTitle,
        },
        taskMembers,
      })
      .catch(() => {});
  }
}

async function restoreSession() {
  try {
    const saved = await chrome.storage.session.get(['sharedTab', 'taskMembers', 'taskWindowId']);
    if (Number.isInteger(saved?.taskWindowId)) {
      const w = await chrome.windows.get(saved.taskWindowId).catch(() => null);
      taskWindowId = w && !w.incognito && w.type === 'normal' ? w.id : null;
    }
    if (Array.isArray(saved?.taskMembers)) {
      const alive = [];
      for (const m of saved.taskMembers) {
        const t = await chrome.tabs.get(m.id).catch(() => null);
        if (t) alive.push(m);
      }
      taskMembers = alive;
    }
    if (!target && saved?.sharedTab?.id) {
      const tab = await chrome.tabs.get(saved.sharedTab.id).catch(() => null);
      const url = effectiveTabUrl(tab);
      if (tab && url) {
        const restored = {
          id: tab.id,
          origin: new URL(url).origin,
          allowAnyOrigin: saved.sharedTab.allowAnyOrigin === true,
          key: crypto.randomUUID(),
          members: Array.isArray(saved.sharedTab.members) ? saved.sharedTab.members : [{ id: tab.id }],
          groupTitle: saved.sharedTab.groupTitle || 'Geminya',
          visual: null,
          visualEpoch: 0,
        };
        target = restored;
        await setIcon(tab.id, true);
        attachPagePort(restored);
      }
    }
  } catch {}
}

async function groupCreated(owner, tab, valid) {
  await groupNewTab(owner, tab, () => target === owner && valid()).catch(() => {});
  const m = owner.members.find((entry) => entry.id === tab.id);
  if (m) upsertTaskMember(m);
  await saveShare(owner);
}

async function listTrackedTaskTabs() {
  const combined = new Map();
  for (const m of taskMembers) combined.set(m.id, m);
  for (const m of target?.members || []) combined.set(m.id, m);

  const rows = await Promise.all(
    [...combined.values()].map(async (member) => {
      const tab = await chrome.tabs.get(member.id).catch(() => null);
      if (!tab) {
        removeTaskMember(member.id);
        return null;
      }
      const url = effectiveTabUrl(tab);
      if (url) {
        return {
          tabId: String(tab.id),
          current: target?.id === tab.id,
          selectedInWindow: tab.active,
          loading: tab.status === 'loading',
          url,
          title: tab.title?.slice(0, 200) || '',
        };
      }
      if (tab.status === 'loading') {
        return { tabId: String(tab.id), loading: true, current: target?.id === tab.id };
      }
      return null;
    })
  );
  return rows.filter(Boolean);
}

async function selectTrackedTaskTab(id, { focus = true, valid = () => {} } = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId)) throw new Error('无效的标签页 ID');
  const tab = await chrome.tabs.get(numId).catch(() => null);
  if (!tab || tab.incognito) throw new Error('指定标签页不存在或已关闭');

  const settled = await waitForTabReady(tab.id, 5000);
  valid();
  const url = effectiveTabUrl(settled);
  if (!url) throw new Error('目标标签页不是普通 HTTP(S) 网页');

  if (focus !== false) {
    await chrome.tabs.update(settled.id, { active: true }).catch(() => {});
    await chrome.windows.update(settled.windowId, { focused: true }).catch(() => {});
  }

  if (target && target.id === settled.id && connected) {
    return { tabId: String(settled.id), url, title: settled.title || '', reused: true, requiresObservation: true };
  }

  await shareTab(settled, {
    createdByAGY: taskMembers.some((m) => m.id === settled.id && m.createdByAGY),
    allowAnyOrigin: true,
    initialUrl: url,
    groupTitle: target?.groupTitle || 'Geminya',
  });
  await waitForPageConnected(2500);
  return { tabId: String(settled.id), url, title: settled.title || '', requiresObservation: true };
}

async function closeTrackedTab(id, { deferDisconnect = false } = {}) {
  const numId = id != null ? Number(id) : target?.id;
  if (!Number.isInteger(numId)) throw new Error('未找到指定的任务标签');
  const tab = await chrome.tabs.get(numId).catch(() => null);
  removeTaskMember(numId);
  if (!tab) {
    return { closed: true, alreadyClosed: true, tabId: String(numId) };
  }
  const wasTarget = target?.id === numId;
  if (wasTarget && deferDisconnect) closingTabId = numId;
  await chrome.tabs.remove(numId);
  if (wasTarget) {
    if (deferDisconnect) {
      setTimeout(() => {
        if (closingTabId === numId) closingTabId = null;
        if (target?.id === numId) disconnect(true);
      }, 80);
    } else {
      disconnect(true);
    }
  } else if (target) {
    await saveShare(target);
  }
  return { closed: true, tabId: String(numId) };
}

async function runInPage(input, tabId, documentId, frameId = 0) {
  let execTarget;
  if (Number.isInteger(frameId) && frameId > 0) {
    execTarget = { tabId, frameIds: [frameId] };
  } else if (documentId) {
    execTarget = { tabId, documentIds: [documentId] };
  } else {
    execTarget = { tabId };
  }
  const [row] = await chrome.scripting.executeScript({
    injectImmediately: true,
    target: execTarget,
    world: 'ISOLATED',
    func: operate,
    args: [input],
  });
  if (!row?.result || row.error) {
    throw new Error(row?.error?.message || '页面未返回结果，请重新观察');
  }
  if (row.result.failure) {
    const err = new Error(row.result.failure);
    err.notDispatched = row.result.notDispatched === true;
    throw err;
  }
  return row;
}

async function observeAllFrames(input, tabId) {
  let rows;
  try {
    rows = await chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId, allFrames: true },
      world: 'ISOLATED',
      func: operate,
      args: [{ ...input, op: 'observe', allowSubframe: true }],
    });
  } catch {
    // Fallback to top-level only if allFrames injection fails on a restricted tab
    return runInPage({ ...input, op: 'observe' }, tabId);
  }
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('页面未返回结果，请重新观察');
  }
  const mainRow = rows.find((r) => (r.frameId == null || r.frameId === 0) && r.result && !r.result.isSubframe) || rows[0];
  if (!mainRow?.result || mainRow.error) {
    throw new Error(mainRow?.error?.message || '页面未返回结果，请重新观察');
  }
  if (mainRow.result.failure) {
    const err = new Error(mainRow.result.failure);
    err.notDispatched = mainRow.result.notDispatched === true;
    throw err;
  }

  const mainSnap = mainRow.result;
  const frameMap = new Map();
  const mergedTree = Array.isArray(mainSnap.tree) ? [...mainSnap.tree] : [];
  let mergedText = typeof mainSnap.text === 'string' ? mainSnap.text : '';
  const MAX_TOTAL_TREE = 280;
  const MAX_TOTAL_TEXT = 7500;

  for (const row of rows) {
    if (row === mainRow) continue;
    const fId = Number(row.frameId);
    const res = row.result;
    if (!Number.isInteger(fId) || fId <= 0 || !res || res.skippedSubframe || res.failure || !res.isSubframe) {
      continue;
    }
    if (isBlockedSubframeUrl(res.frameUrl)) continue;
    const host = shortFrameHost(res.frameUrl);
    frameMap.set(fId, {
      frameId: fId,
      frameUrl: res.frameUrl || '',
      frameOrigin: res.frameOrigin || '',
      frameHost: host,
      snapshotId: res.snapshotId,
    });
    for (const node of res.tree || []) {
      if (mergedTree.length >= MAX_TOTAL_TREE) {
        mainSnap.truncated = true;
        break;
      }
      mergedTree.push({
        ...node,
        ref: `f${fId}-${node.ref}`,
        frameId: fId,
        frameHost: host,
      });
    }
    const subText = typeof res.text === 'string' ? res.text.trim() : '';
    if (subText && mergedText.length < MAX_TOTAL_TEXT - 80) {
      const remaining = MAX_TOTAL_TEXT - mergedText.length - 40;
      mergedText += `\n\n[iframe:${host} frameId=${fId}]\n${subText.slice(0, remaining)}`;
    }
  }

  frameSnapshotsByTab.set(tabId, {
    snapshotId: mainSnap.snapshotId,
    frames: frameMap,
    observedAt: Date.now(),
  });
  mainSnap.tree = mergedTree;
  mainSnap.text = mergedText;
  if (frameMap.size > 0) {
    mainSnap.subframeCount = frameMap.size;
  }
  return { documentId: mainRow.documentId, result: mainSnap };
}

async function runActionInTarget(input, tabId) {
  const { frameId, localRef } = parseFrameRef(input.ref);
  if (frameId > 0) {
    const cached = frameSnapshotsByTab.get(tabId);
    const frameMeta = cached?.frames?.get(frameId);
    if (!frameMeta || !frameMeta.snapshotId) {
      throw new Error(`子框架 frameId=${frameId} 观察已过期，请重新观察`);
    }
    if (isBlockedSubframeUrl(frameMeta.frameUrl)) {
      throw new Error('出于安全限制，不允许操作支付、验证码或认证子框架，请手动处理');
    }
    const subInput = {
      ...input,
      ref: localRef,
      isSubframe: true,
      allowSubframe: true,
      frameOrigin: frameMeta.frameOrigin,
      frameUrl: frameMeta.frameUrl,
      snapshotId: frameMeta.snapshotId,
      showCursor: false,
    };
    return runInPage(subInput, tabId, null, frameId);
  }
  return runInPage(input, tabId);
}

async function captureScreenshot(owner, tabId, { activate = false } = {}) {
  let tab = await chrome.tabs.get(tabId);
  const inTaskWin = Number.isInteger(taskWindowId) && tab.windowId === taskWindowId;
  let restoreTabId = null;
  if (!tab.active) {
    if (inTaskWin) {
      // Safe silent activation inside Geminya's isolated background window — never touches the user's main window.
      await chrome.tabs.update(tabId, { active: true });
      await new Promise((r) => setTimeout(r, 120));
      tab = await chrome.tabs.get(tabId);
    } else if (activate) {
      const prevActive = (await chrome.tabs.query({ windowId: tab.windowId, active: true }))[0]?.id;
      if (prevActive && prevActive !== tabId) restoreTabId = prevActive;
      await chrome.tabs.update(tabId, { active: true });
      await new Promise((r) => setTimeout(r, 120));
      tab = await chrome.tabs.get(tabId);
    } else {
      throw new Error('标签页当前在后台，请传入 activate: true 或先 selectTaskTab 切换到前台后再截图');
    }
  }
  await chrome.scripting
    .executeScript({
      injectImmediately: true,
      target: { tabId },
      world: 'ISOLATED',
      func: () => globalThis.__agyStarlightCursor?.setCaptureHidden(true),
    })
    .catch(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Re-verify active tab identity & HTTP(S) URL immediately before captureVisibleTab
    // to eliminate any TOCTOU window if the user switched to a non-HTTP(S) tab.
    const liveTab = await chrome.tabs.get(tabId);
    if (!liveTab || !liveTab.active || liveTab.windowId !== tab.windowId || !isHttpUrl(liveTab.url)) {
      throw new Error('截图前目标标签页已切换或不再是受支持的 HTTP(S) 页面，已安全中止截图');
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(liveTab.windowId, { format: 'png' });
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    return {
      base64,
      mediaType: 'image/png',
      url: liveTab.url,
      title: liveTab.title || '',
      isolatedWindow: inTaskWin,
      restoredPreviousTab: Boolean(restoreTabId),
    };
  } finally {
    await chrome.scripting
      .executeScript({
        injectImmediately: true,
        target: { tabId },
        world: 'ISOLATED',
        func: () => globalThis.__agyStarlightCursor?.setCaptureHidden(false),
      })
      .catch(() => {});
    if (restoreTabId) {
      await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
    }
  }
}

async function execute(m, port) {
  const valid = () => {
    if (port !== link || !pending.has(m.id) || !Number.isFinite(m.deadline) || Date.now() >= m.deadline) {
      throw new Error('任务已停止或过期');
    }
  };
  valid();
  const owner = target;
  const meta = await metadata();
  valid();

  const popupOverride = await getPopupOverride();
  const mergedAppearance = m.args.appearance
    ? { ...m.args.appearance, ...(popupOverride || {}) }
    : popupOverride;
  const changed = updateVisual(owner, mergedAppearance);

  if (m.op === 'meta') {
    if (changed && owner.visual?.mode === 'companion') void prepareLayer(owner, meta).catch(() => {});
    return meta;
  }
  if (m.op === 'listTaskTabs') {
    const tabs = await listTrackedTaskTabs();
    valid();
    return { tabs };
  }
  if (m.op === 'selectTaskTab') {
    return selectTrackedTaskTab(m.args.targetTabId, { focus: m.args.focus !== false, valid });
  }
  if (m.op === 'closeTaskTab') {
    return closeTrackedTab(m.args.targetTabId, { deferDisconnect: true });
  }
  if (m.op === 'screenshot') {
    return captureScreenshot(owner, Number(meta.tabId), { activate: m.args.activate === true });
  }
  if (m.op === 'back') {
    await chrome.tabs.goBack(Number(meta.tabId));
    await waitForTabReady(Number(meta.tabId), 4500).catch(() => {});
    return { navigated: 'back', requiresObservation: true };
  }
  if (m.op === 'forward') {
    await chrome.tabs.goForward(Number(meta.tabId));
    await waitForTabReady(Number(meta.tabId), 4500).catch(() => {});
    return { navigated: 'forward', requiresObservation: true };
  }
  if (m.op === 'reload') {
    await chrome.tabs.reload(Number(meta.tabId));
    await waitForTabReady(Number(meta.tabId), 5000).catch(() => {});
    return { reloaded: true, requiresObservation: true };
  }
  if (m.op === 'uploadStageBegin') {
    if (m.args.tabId && meta.tabId !== String(m.args.tabId)) {
      throw new Error('目标标签已变化，请重新观察');
    }
    if (m.args.url) {
      try {
        const a = new URL(meta.url);
        const b = new URL(m.args.url);
        if (a.origin !== b.origin || a.pathname !== b.pathname || a.search !== b.search) {
          throw new Error('页面已变化，请重新观察');
        }
      } catch (e) {
        if (e.message === '页面已变化，请重新观察') throw e;
      }
    }
    const tabId = Number(meta.tabId);
    const { uploadId, files, frameId: rawFrameId } = m.args || {};
    const stageTarget = Number.isInteger(rawFrameId) && rawFrameId > 0 ? { tabId, frameIds: [rawFrameId] } : { tabId };
    if (typeof uploadId !== 'string' || !uploadId || !Array.isArray(files) || !files.length) {
      throw new Error('无效的分片上传初始化参数');
    }
    const [row] = await chrome.scripting.executeScript({
      injectImmediately: true,
      target: stageTarget,
      world: 'ISOLATED',
      args: [uploadId, files],
      func: (id, fileSpecs) => {
        const key = '__agyStarlightUploadStaging';
        const store = (globalThis[key] = globalThis[key] || new Map());
        const now = Date.now();
        for (const [oldId, entry] of store.entries()) {
          if (now - (entry?.createdAt || 0) > 300000) store.delete(oldId);
        }
        store.set(id, {
          createdAt: now,
          files: fileSpecs.map((f) => ({
            fileName: String(f.fileName || 'file'),
            fileMime: String(f.fileMime || 'application/octet-stream'),
            size: Number(f.size) || 0,
            chunkCount: Number(f.chunkCount) || 0,
            chunks: new Array(Number(f.chunkCount) || 0),
            received: 0,
          })),
        });
        return { staged: true, uploadId: id, fileCount: fileSpecs.length };
      },
    });
    if (!row?.result?.staged) throw new Error('初始化页面分片上传缓冲区失败');
    return row.result;
  }
  if (m.op === 'uploadStageChunk') {
    if (m.args.tabId && meta.tabId !== String(m.args.tabId)) {
      throw new Error('目标标签已变化，请重新观察');
    }
    if (m.args.url) {
      try {
        const a = new URL(meta.url);
        const b = new URL(m.args.url);
        if (a.origin !== b.origin || a.pathname !== b.pathname || a.search !== b.search) {
          throw new Error('页面已变化，请重新观察');
        }
      } catch (e) {
        if (e.message === '页面已变化，请重新观察') throw e;
      }
    }
    const tabId = Number(meta.tabId);
    const { uploadId, fileIndex, chunkIndex, chunkBase64, frameId: rawFrameId } = m.args || {};
    const stageTarget = Number.isInteger(rawFrameId) && rawFrameId > 0 ? { tabId, frameIds: [rawFrameId] } : { tabId };
    if (
      typeof uploadId !== 'string' ||
      !Number.isInteger(fileIndex) ||
      !Number.isInteger(chunkIndex) ||
      typeof chunkBase64 !== 'string'
    ) {
      throw new Error('无效的分片数据参数');
    }
    const [row] = await chrome.scripting.executeScript({
      injectImmediately: true,
      target: stageTarget,
      world: 'ISOLATED',
      args: [uploadId, fileIndex, chunkIndex, chunkBase64],
      func: (id, fIdx, cIdx, b64) => {
        const store = globalThis.__agyStarlightUploadStaging;
        const entry = store?.get(id);
        const file = entry?.files?.[fIdx];
        if (!file || cIdx < 0 || cIdx >= file.chunkCount) {
          return { failure: '分片上传会话不存在或已过期，请重试' };
        }
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        if (!file.chunks[cIdx]) file.received += 1;
        file.chunks[cIdx] = bytes;
        entry.createdAt = Date.now();
        return { ok: true, received: file.received, chunkCount: file.chunkCount };
      },
    });
    if (!row?.result?.ok) {
      throw new Error(row?.result?.failure || '写入上传分片失败');
    }
    return row.result;
  }
  if (m.op === 'uploadStageAbort') {
    const tabId = Number(meta.tabId);
    const { uploadId, frameId: rawFrameId } = m.args || {};
    const stageTarget = Number.isInteger(rawFrameId) && rawFrameId > 0 ? { tabId, frameIds: [rawFrameId] } : { tabId };
    if (typeof uploadId === 'string' && uploadId) {
      await chrome.scripting
        .executeScript({
          injectImmediately: true,
          target: stageTarget,
          world: 'ISOLATED',
          args: [uploadId],
          func: (id) => {
            globalThis.__agyStarlightUploadStaging?.delete(id);
            return { aborted: true };
          },
        })
        .catch(() => {});
    }
    return { aborted: true };
  }

  if (changed && owner.visual?.mode === 'companion') {
    await prepareLayer(owner, meta).catch(() => {});
  }
  valid();
  if (m.args.tabId && meta.tabId !== String(m.args.tabId)) {
    throw new Error('目标标签已变化，请重新观察');
  }
  if (m.args.url) {
    try {
      const a = new URL(meta.url);
      const b = new URL(m.args.url);
      if (a.origin !== b.origin || a.pathname !== b.pathname || a.search !== b.search) {
        throw new Error('页面已变化，请重新观察');
      }
    } catch (e) {
      if (e.message === '页面已变化，请重新观察') throw e;
    }
  }

  const supportedOps = [
    'openLinkTab',
    'observe',
    'verifyPlayback',
    'click',
    'doubleClick',
    'hover',
    'fill',
    'type',
    'press',
    'selectOption',
    'setChecked',
    'scroll',
    'submit',
    'follow',
    'navigate',
    'play',
    'pauseVideo',
    'upload',
    'batch',
  ];
  if (!supportedOps.includes(m.op)) throw new Error('不支持的操作: ' + m.op);

  activity = {
    at: Date.now(),
    id: m.id,
    label: ['observe', 'verifyPlayback'].includes(m.op) ? '正在观察页面' : '星喵光标操作中',
  };

  const tabId = Number(meta.tabId);
  const input = {
    ...m.args,
    url: meta.url,
    callId: m.id,
    shareKey: owner.key,
    tabActive: meta.active,
    op: m.op === 'openLinkTab' ? 'follow' : m.op,
    deadline: m.deadline,
    origin: new URL(meta.url).origin,
    reducedMotion: owner.visual?.reducedMotion === true || m.args.reducedMotion === true,
  };

  if (!['observe', 'verifyPlayback', 'navigate'].includes(m.op) && m.args.showCursor !== false) {
    updateVisual(owner, {
      mode: m.args.cursorMode || owner.visual?.mode || 'companion',
      variant: m.args.variant || owner.visual?.variant || 'large',
      size: m.args.size || owner.visual?.size || 48,
      hold: m.args.cursorHold || owner.visual?.hold || 1800,
      reducedMotion: input.reducedMotion,
    });
    await prepareLayer(owner, meta).catch(() => {});
  }

  try {
    valid();
    const syncMainWorldEditor = async (syncMode, textVal, isAppend) => {
      await chrome.scripting
        .executeScript({
          target: { tabId },
          world: 'MAIN',
          args: [syncMode, String(textVal || ''), isAppend === true],
          func: (mode, text, append) => {
            if (mode === 'codemirror5') {
              const host = document.activeElement?.closest?.('.CodeMirror') || document.querySelector('.CodeMirror');
              const cm = host?.CodeMirror;
              if (cm && typeof cm.setValue === 'function') {
                cm.setValue(append ? String(cm.getValue() || '') + text : text);
                return true;
              }
              return false;
            }
            if (mode === 'draftjs') {
              const el = document.activeElement?.isContentEditable
                ? document.activeElement
                : document.querySelector('.public-DraftEditor-content[contenteditable="true"]');
              if (!el) return false;
              el.focus();
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(el);
                if (append) range.collapse(false);
                sel.removeAllRanges();
                sel.addRange(range);
              } catch {}
              const dt = new DataTransfer();
              dt.setData('text/plain', text);
              el.dispatchEvent(
                new ClipboardEvent('paste', {
                  bubbles: true,
                  cancelable: true,
                  clipboardData: dt,
                })
              );
              return true;
            }
            return false;
          },
        })
        .catch(() => null);
      await new Promise((r) => setTimeout(r, 120));
    };

    const resolveTargetInTree = (tree, targetSpec) => {
      const nodes = Array.isArray(tree) ? tree : [];
      const roleWant = typeof targetSpec.role === 'string' && targetSpec.role.trim()
        ? targetSpec.role.trim().toLowerCase()
        : null;
      const titleWant = typeof targetSpec.title === 'string' && targetSpec.title.trim()
        ? targetSpec.title.trim()
        : null;
      const containsWant = typeof targetSpec.contains === 'string' && targetSpec.contains.trim()
        ? targetSpec.contains.trim().toLowerCase()
        : null;
      const match = (n, ci) => {
        if (!n || !n.ref || n.disabled) return false;
        if (roleWant && String(n.role || '').toLowerCase() !== roleWant) return false;
        const t = String(n.title || '');
        const v = String(n.value || '');
        const h = String(n.href || '');
        if (titleWant && (ci ? t.toLowerCase() !== titleWant.toLowerCase() : t !== titleWant)) return false;
        if (containsWant && !`${t}\n${v}\n${h}`.toLowerCase().includes(containsWant)) return false;
        return true;
      };
      let cands = nodes.filter((n) => match(n, false));
      if (!cands.length) cands = nodes.filter((n) => match(n, true));
      if (!cands.length) throw new Error(`未找到匹配语义目标的控件: ${JSON.stringify(targetSpec)}`);
      if (Number.isInteger(targetSpec.index)) {
        if (targetSpec.index < 0 || targetSpec.index >= cands.length) {
          throw new Error(`语义目标 index=${targetSpec.index} 越界 (仅匹配 ${cands.length} 个控件)`);
        }
        return cands[targetSpec.index].ref;
      }
      if (cands.length > 1) {
        throw new Error(`语义目标匹配到 ${cands.length} 个控件，请指定 index 或缩小条件`);
      }
      return cands[0].ref;
    };

    const relocateBatchRef = (tree, refId, hint) => {
      if (!refId || !hint || !Array.isArray(tree) || !tree.length) return refId;
      const current = tree.find((n) => n.ref === refId);
      const sameRole = current && (!hint.role || current.role === hint.role);
      const sameTitle = current && (!hint.title || current.title === hint.title);
      const sameHref = current && (!hint.href || current.href === hint.href);
      if (sameRole && sameTitle && sameHref) return refId;
      // The prior step scrolled or mutated the DOM and re-indexed refs; relocate safely instead of misclicking.
      const matches = tree.filter(
        (n) =>
          !n.disabled &&
          (!hint.role || n.role === hint.role) &&
          (!hint.title || n.title === hint.title) &&
          (!hint.href || n.href === hint.href)
      );
      if (matches.length === 1) return matches[0].ref;
      throw new Error(
        `批量操作中目标 ref=${refId} (${hint.role}:${hint.title || ''}) 已因页面滚动或更新移位，请改用 target 语义定位或重新观察`
      );
    };

    if (m.op === 'batch') {
      const steps = Array.isArray(m.args.steps) ? m.args.steps.slice(0, 12) : [];
      if (!steps.length) throw new Error('批量操作需要至少一个步骤');
      const results = [];
      let snapId = m.args.snapshotId;
      let currentTree = null;
      for (let i = 0; i < steps.length; i++) {
        valid();
        const step = steps[i];
        if (step.action === 'wait') {
          const ms = Math.max(0, Math.min(2000, Number(step.amount) || 300));
          await new Promise((r) => setTimeout(r, ms));
          results.push({ step: i, action: 'wait', result: { waitedMs: ms } });
          continue;
        }
        if (!snapId || (step.target && !currentTree)) {
          const obs = await observeAllFrames(input, tabId);
          snapId = obs.result.snapshotId;
          currentTree = obs.result.tree || [];
        }
        let stepRef = step.ref;
        if (step.target) {
          stepRef = resolveTargetInTree(currentTree, step.target);
        } else if (i > 0 && stepRef && step.refHint && currentTree) {
          stepRef = relocateBatchRef(currentTree, stepRef, step.refHint);
        }
        const stepInput = {
          ...input,
          ...step,
          ref: stepRef,
          op: step.action,
          snapshotId: snapId,
          callId: `${m.id}:${i}`,
        };
        const stepRow = await runActionInTarget(stepInput, tabId);
        if (
          (step.action === 'fill' || step.action === 'type') &&
          (stepRow.result?.needsMainWorldSync === 'codemirror5' || stepRow.result?.needsMainWorldSync === 'draftjs')
        ) {
          await syncMainWorldEditor(stepRow.result.needsMainWorldSync, step.text, step.action === 'type');
        }
        results.push({ step: i, action: step.action, ref: stepRef, result: stepRow.result });
        snapId = null;
        currentTree = null;
        if (stepRow.result?.navigate) {
          await chrome.tabs.update(tabId, { url: stepRow.result.navigate });
          if (target === owner) {
            owner.origin = new URL(stepRow.result.navigate).origin;
            await saveShare(owner);
          }
          await waitForTabReady(tabId, 5000).catch(() => {});
          return { batch: results, navigated: true, url: stepRow.result.navigate, requiresObservation: true };
        }
        const liveMeta = await chrome.tabs.get(tabId);
        if (liveMeta.url !== meta.url) {
          return { batch: results, urlChanged: true, url: liveMeta.url, requiresObservation: true };
        }
        if (i < steps.length - 1) {
          await new Promise((r) => setTimeout(r, 35));
          const nextObs = await observeAllFrames(input, tabId);
          snapId = nextObs.result.snapshotId;
          currentTree = nextObs.result.tree || [];
        }
      }
      const finalObs = await observeAllFrames(input, tabId).catch(() => null);
      return {
        batch: results,
        ...(finalObs?.result ? { snapshot: finalObs.result } : { requiresObservation: true }),
      };
    }
    if (m.op === 'navigate') {
      if (!isHttpUrl(m.args.destination)) throw new Error('仅支持跳转 HTTP(S) 网址');
      await chrome.tabs.update(tabId, { url: m.args.destination });
      if (target === owner) {
        owner.origin = new URL(m.args.destination).origin;
        await saveShare(owner);
      }
      const settled = await waitForTabReady(tabId, 5500).catch(() => null);
      return { navigated: true, url: settled?.url || m.args.destination, requiresObservation: true };
    }

    const row = m.op === 'observe' ? await observeAllFrames(input, tabId) : await runActionInTarget(input, tabId);
    valid();
    if (
      (m.op === 'fill' || m.op === 'type') &&
      (row.result?.needsMainWorldSync === 'codemirror5' || row.result?.needsMainWorldSync === 'draftjs')
    ) {
      await syncMainWorldEditor(row.result.needsMainWorldSync, m.args.text, m.op === 'type');
    }
    if (m.op === 'openLinkTab' && row.result.navigate) {
      const source = await chrome.tabs.get(tabId);
      const child = await chrome.tabs.create({
        windowId: source.windowId,
        active: false,
        url: row.result.navigate,
      });
      upsertTaskMember({ id: child.id, createdByAGY: true });
      await groupCreated(owner, child, () => link === port && pending.has(m.id));
      return {
        tabId: String(child.id),
        url: row.result.navigate,
        openedInBackground: true,
        requiresObservation: true,
      };
    }
    if (m.op === 'follow' && row.result.navigate) {
      await chrome.tabs.update(tabId, { url: row.result.navigate });
      if (target === owner) {
        owner.origin = new URL(row.result.navigate).origin;
        await saveShare(owner);
      }
      const settled = await waitForTabReady(tabId, 5500).catch(() => null);
      return { navigated: true, url: settled?.url || row.result.navigate, requiresObservation: true };
    }
    if (
      m.args.autoObserve === true &&
      ['click', 'doubleClick', 'hover', 'fill', 'type', 'press', 'setChecked', 'selectOption', 'scroll', 'upload'].includes(
        m.op
      )
    ) {
      // Brief micro-tick so SPA frameworks (React/Vue/Lit) flush synchronous state updates
      await new Promise((r) => setTimeout(r, m.op === 'upload' ? 280 : 35));
      const liveTab = await chrome.tabs.get(tabId).catch(() => null);
      if (liveTab && liveTab.status !== 'loading' && liveTab.url === meta.url) {
        const fresh = await observeAllFrames(input, tabId).catch(() => null);
        if (fresh?.result) return { result: row.result, snapshot: fresh.result };
      }
    }
    return row.result;
  } finally {
    if (activity?.id === m.id) activity = null;
  }
}

async function waitForPageConnected(timeoutMs = 2500) {
  const waitUntil = Date.now() + timeoutMs;
  while (!connected && Date.now() < waitUntil) {
    await new Promise((r) => setTimeout(r, 35));
  }
  return connected;
}

function attachPagePort(owner) {
  const old = link;
  link = null;
  connected = false;
  try {
    old?.disconnect();
  } catch {}
  const port = chrome.runtime.connectNative(HOST_PAGE);
  link = port;
  const myGen = ++generation;

  port.onMessage.addListener(async (msg) => {
    if (port !== link || generation !== myGen) return;
    if (msg.type === 'paired') {
      connected = true;
      return;
    }
    if (msg.type === 'clear') {
      clearPage(target);
      return;
    }
    if (msg.type === 'released' || msg.type === 'unavailable') {
      disconnect(true);
      return;
    }
    if (msg.type === 'cancel') {
      pending.delete(msg.id);
      clearPage(target, msg.id);
      return;
    }
    if (msg.type !== 'request') return;
    if (pending.size >= 2) {
      port.postMessage({
        type: 'reply',
        id: msg.id,
        code: 'extension_busy',
        error: '上一项页面操作尚未完成',
        notDispatched: true,
      });
      return;
    }
    pending.add(msg.id);
    try {
      const result = await execute(msg, port);
      if (port === link && pending.has(msg.id)) {
        port.postMessage({ type: 'reply', id: msg.id, result });
      }
    } catch (err) {
      if (port === link && pending.has(msg.id)) {
        port.postMessage({
          type: 'reply',
          id: msg.id,
          error: err?.message || '操作失败',
          notDispatched: err?.notDispatched === true,
        });
      }
    } finally {
      pending.delete(msg.id);
    }
  });

  port.onDisconnect.addListener(() => {
    if (port === link) {
      link = null;
      connected = false;
      pending.clear();
    }
  });
}

async function shareTab(tab, options = {}) {
  const effectiveUrl = effectiveTabUrl(tab, options.initialUrl);
  if (!tab?.id || !effectiveUrl) {
    throw new Error('仅支持共享普通 HTTP / HTTPS 网页（不支持浏览器内置页）');
  }
  const existingMembers = [...taskMembers];
  if (!existingMembers.some((m) => m.id === tab.id)) {
    existingMembers.push({ id: tab.id, createdByAGY: options.createdByAGY === true });
  }
  disconnect(false);
  const owner = {
    id: tab.id,
    origin: new URL(effectiveUrl).origin,
    allowAnyOrigin: options.allowAnyOrigin === true,
    key: crypto.randomUUID(),
    members: existingMembers,
    groupTitle: options.groupTitle || 'Geminya',
    visual: null,
    visualEpoch: 0,
  };
  target = owner;
  upsertTaskMember({ id: tab.id, createdByAGY: options.createdByAGY === true });
  await setIcon(tab.id, true);
  await saveShare(owner);
  attachPagePort(owner);
  return owner;
}

function connectLauncher() {
  if (launcher) return;
  try {
    const port = chrome.runtime.connectNative(HOST_TASKS);
    launcher = port;
    launcherReady = false;
    port.onMessage.addListener(async (msg) => {
      if (port !== launcher) return;
      if (msg.type === 'paired') {
        launcherReady = true;
        return;
      }
      if (msg.type === 'waiting') {
        launcherReady = false;
        return;
      }
      if (msg.type === 'clear') {
        clearPage(target);
        return;
      }
      if (msg.type !== 'request') return;
      try {
        let result;
        if (msg.op === 'ping') {
          result = {
            extensionVersion: chrome.runtime.getManifest().version,
            protocolVersion: PROTOCOL_VERSION,
            capabilities: CAPABILITIES,
            connected,
            targetTabId: target ? String(target.id) : null,
            taskCount: taskMembers.length,
          };
        } else if (msg.op === 'reloadExtension') {
          port.postMessage({ type: 'reply', id: msg.id, result: { reloading: true } });
          setTimeout(() => chrome.runtime.reload(), 60);
          return;
        } else if (msg.op === 'openExtensionsManager') {
          const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
          const win = wins.find((w) => w.focused && !w.incognito) || wins.find((w) => !w.incognito);
          let tab;
          if (win) {
            tab = await chrome.tabs.create({
              windowId: win.id,
              url: 'chrome://extensions/',
              active: msg.args?.active === true,
            });
          } else if (typeof chrome.windows?.create === 'function') {
            const createdWin = await chrome.windows.create({
              url: 'chrome://extensions/',
              focused: msg.args?.active === true,
              type: 'normal',
            });
            tab = createdWin.tabs?.[0] || (await chrome.tabs.query({ windowId: createdWin.id }))[0];
          } else {
            throw new Error('没有可用的普通 Chrome 窗口');
          }
          result = { created: true, tabId: String(tab.id), openedInBackground: msg.args?.active !== true };
        } else if (msg.op === 'listAllTabs') {
          const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
          const tabs = [];
          for (const w of wins) {
            if (w.incognito) continue;
            for (const t of w.tabs || []) {
              const url = effectiveTabUrl(t);
              if (!url) continue;
              tabs.push({
                tabId: String(t.id),
                windowId: w.id,
                active: t.active && w.focused,
                activeInWindow: t.active,
                loading: t.status === 'loading',
                shared: target?.id === t.id,
                title: (t.title || '').slice(0, 200),
                url,
              });
            }
          }
          result = { tabs };
        } else if (msg.op === 'listTaskTabs') {
          result = { tabs: await listTrackedTaskTabs() };
        } else if (msg.op === 'selectTaskTab') {
          result = await selectTrackedTaskTab(msg.args?.targetTabId, {
            focus: msg.args?.focus !== false,
          });
        } else if (msg.op === 'closeTaskTab' || msg.op === 'closeTab') {
          result = await closeTrackedTab(msg.args?.targetTabId ?? msg.args?.tabId);
        } else if (msg.op === 'navigateTab') {
          const tabId = Number(msg.args?.tabId ?? target?.id);
          const destination = msg.args?.url;
          if (!Number.isInteger(tabId)) throw new Error('没有可导航的标签页');
          if (!isHttpUrl(destination)) throw new Error('仅支持跳转 HTTP(S) 网址');
          await chrome.tabs.update(tabId, { url: destination });
          if (target?.id === tabId) {
            target.origin = new URL(destination).origin;
            await saveShare(target);
          }
          const settled = await waitForTabReady(tabId, 5500).catch(() => null);
          result = { navigated: true, tabId: String(tabId), url: settled?.url || destination, requiresObservation: true };
        } else if (msg.op === 'back' || msg.op === 'forward' || msg.op === 'reload') {
          const tabId = Number(msg.args?.tabId ?? target?.id);
          if (!Number.isInteger(tabId)) throw new Error('没有可操作的标签页');
          if (msg.op === 'back') await chrome.tabs.goBack(tabId);
          else if (msg.op === 'forward') await chrome.tabs.goForward(tabId);
          else await chrome.tabs.reload(tabId);
          const settled = await waitForTabReady(tabId, 5000).catch(() => null);
          result = {
            ...(msg.op === 'reload' ? { reloaded: true } : { navigated: msg.op }),
            tabId: String(tabId),
            url: settled?.url || '',
            requiresObservation: true,
          };
        } else if (msg.op === 'attachTab') {
          let chosen = null;
          if (msg.args?.tabId) {
            const t = await chrome.tabs.get(Number(msg.args.tabId)).catch(() => null);
            const url = effectiveTabUrl(t);
            if (!t || t.incognito || !url) {
              throw new Error('指定标签页不存在或不是普通 HTTP(S) 网页');
            }
            chosen = t;
          } else {
            const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
            const focusedWin = wins.find((w) => w.focused && !w.incognito) || wins.find((w) => !w.incognito);
            const activeTab = focusedWin?.tabs?.find((t) => t.active && effectiveTabUrl(t));
            const fallbackTab = focusedWin?.tabs?.find((t) => effectiveTabUrl(t));
            chosen = activeTab || fallbackTab;
            if (!chosen) {
              throw new Error('当前 Chrome 窗口没有可接入的 HTTP(S) 标签页，请先用 chrome_open_tab 打开网页');
            }
          }
          // Fast path: if already connected to this exact tab, do NOT tear down the page port!
          if (target?.id === chosen.id && connected && link) {
            const settled = await waitForTabReady(chosen.id, 4000).catch(() => chosen);
            result = {
              tabId: String(settled.id),
              url: effectiveTabUrl(settled),
              title: (settled.title || '').slice(0, 200),
              attached: true,
              reused: true,
            };
          } else {
            const initUrl = effectiveTabUrl(chosen);
            await shareTab(chosen, {
              createdByAGY: false,
              allowAnyOrigin: true,
              initialUrl: initUrl,
            });
            await Promise.all([
              waitForTabReady(chosen.id, 4500).catch(() => chosen),
              waitForPageConnected(2500),
            ]);
            const settled = await chrome.tabs.get(chosen.id).catch(() => chosen);
            result = {
              tabId: String(settled.id),
              url: effectiveTabUrl(settled, initUrl),
              title: (settled.title || '').slice(0, 200),
              attached: true,
            };
          }
        } else if (msg.op === 'openTask') {
          const url = msg.args?.url;
          if (!isHttpUrl(url)) throw new Error('仅支持打开 HTTP(S) 网页');
          const wantForeground = msg.args?.active === true;
          const canCreateWin = typeof chrome.windows?.create === 'function';
          let tab = null;
          let isolatedWindow = false;
          let sourceTabPreserved = true;

          if (!wantForeground && canCreateWin) {
            // Isolate background tasks in a dedicated unfocused Chrome window so switching tabs
            // and taking screenshots NEVER interrupts or steals the user's active tab in their main window.
            const existingTaskWin = await getAliveTaskWindow();
            if (existingTaskWin && existingTaskWin.state !== 'minimized') {
              tab = await chrome.tabs.create({
                windowId: existingTaskWin.id,
                url,
                active: true,
              });
              isolatedWindow = true;
            } else {
              const createdWin = await chrome.windows.create({
                url,
                focused: false,
                type: 'normal',
                width: 1280,
                height: 860,
              });
              taskWindowId = createdWin.id;
              void saveTaskWindowId();
              tab = createdWin.tabs?.[0] || (await chrome.tabs.query({ windowId: createdWin.id }))[0];
              isolatedWindow = true;
            }
          } else {
            const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
            const userWin =
              wins.find((w) => w.focused && !w.incognito && w.id !== taskWindowId) ||
              wins.find((w) => !w.incognito && w.id !== taskWindowId) ||
              wins.find((w) => !w.incognito);
            if (userWin) {
              const activeTabs = await chrome.tabs.query({ windowId: userWin.id, active: true });
              const prevActiveId = activeTabs[0]?.id;
              tab = await chrome.tabs.create({
                windowId: userWin.id,
                url,
                active: wantForeground,
              });
              const currentActive = (await chrome.tabs.query({ windowId: userWin.id, active: true }))[0]?.id;
              sourceTabPreserved = wantForeground ? false : currentActive === prevActiveId;
            } else if (canCreateWin) {
              const createdWin = await chrome.windows.create({
                url,
                focused: wantForeground,
                type: 'normal',
                width: 1280,
                height: 860,
              });
              if (!wantForeground) {
                taskWindowId = createdWin.id;
                void saveTaskWindowId();
                isolatedWindow = true;
              }
              tab = createdWin.tabs?.[0] || (await chrome.tabs.query({ windowId: createdWin.id }))[0];
              sourceTabPreserved = !wantForeground;
            } else {
              throw new Error('没有可用的普通 Chrome 窗口');
            }
          }

          if (!tab?.id) throw new Error('创建后台任务标签页失败');
          const owner = await shareTab(tab, {
            createdByAGY: true,
            allowAnyOrigin: true,
            initialUrl: url,
            groupTitle: msg.args?.taskTitle || 'Geminya',
          });
          await Promise.all([
            groupCreated(owner, tab, () => target === owner),
            waitForTabReady(tab.id, 6000).catch(() => tab),
            waitForPageConnected(2500),
          ]);
          const settled = await chrome.tabs.get(tab.id).catch(() => tab);
          result = {
            tabId: String(tab.id),
            windowId: settled.windowId ?? tab.windowId,
            url: effectiveTabUrl(settled, url),
            title: (settled.title || '').slice(0, 200),
            created: true,
            isolatedWindow,
            sourceTabPreserved,
          };
        } else {
          throw new Error('未知任务指令: ' + msg.op);
        }
        port.postMessage({ type: 'reply', id: msg.id, result });
      } catch (err) {
        port.postMessage({ type: 'reply', id: msg.id, error: err?.message || '任务启动失败' });
      }
    });
    port.onDisconnect.addListener(() => {
      if (port === launcher) {
        launcher = null;
        launcherReady = false;
        clearTimeout(launcherRetry);
        launcherRetry = setTimeout(connectLauncher, 1500);
      }
    });
  } catch {
    launcher = null;
    launcherReady = false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'agy-starlight-stop',
      title: '停止 Geminya 星喵光标共享',
      contexts: ['action'],
    });
  });
  connectLauncher();
});

chrome.runtime.onStartup.addListener(() => {
  void restoreSession();
  connectLauncher();
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === 'agy-starlight-stop') disconnect(true);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'popup:state') {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const prefs = (await getPopupOverride()) || {
        mode: 'companion',
        reducedMotion: false,
      };
      let sharedInfo = null;
      if (target) {
        const st = await chrome.tabs.get(target.id).catch(() => null);
        if (st) {
          sharedInfo = {
            tabId: st.id,
            title: st.title || '',
            url: st.url || '',
            isCurrent: st.id === activeTab?.id,
          };
        }
      }
      return {
        extensionVersion: chrome.runtime.getManifest().version,
        protocolVersion: PROTOCOL_VERSION,
        connected,
        launcherReady,
        activity,
        shared: sharedInfo,
        currentTab: activeTab
          ? {
              id: activeTab.id,
              title: activeTab.title || '',
              url: activeTab.url || '',
              shareable: isHttpUrl(activeTab.url),
            }
          : null,
        prefs,
      };
    }
    if (msg?.type === 'popup:shareCurrent') {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await shareTab(activeTab, { allowAnyOrigin: false });
      await waitForPageConnected(2000);
      return { ok: true, connected };
    }
    if (msg?.type === 'popup:stop') {
      disconnect(true);
      return { ok: true };
    }
    if (msg?.type === 'popup:focusTask') {
      if (target) {
        const t = await chrome.tabs.get(target.id);
        await chrome.windows.update(t.windowId, { focused: true });
        await chrome.tabs.update(t.id, { active: true });
      }
      return { ok: true };
    }
    if (msg?.type === 'popup:setPrefs') {
      const next = {
        mode: ['companion', 'clean', 'hidden'].includes(msg.prefs?.mode)
          ? msg.prefs.mode
          : 'companion',
        reducedMotion: msg.prefs?.reducedMotion === true,
      };
      await chrome.storage.local.set({ cursorPrefs: next });
      if (target) {
        const tab = await chrome.tabs.get(target.id).catch(() => null);
        if (tab && allowed(tab.url)) {
          updateVisual(target, { ...(target.visual || { variant: 'large', size: 48, hold: 1800 }), ...next });
          if (next.mode !== 'hidden') await prepareLayer(target, tab).catch(() => {});
        }
      }
      return { ok: true, prefs: next };
    }
    return { error: 'unknown message' };
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ error: err?.message || '操作失败' }));
  return true;
});

void restoreSession();
connectLauncher();
