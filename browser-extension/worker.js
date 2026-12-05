import { groupNewTab, releaseGroups } from './task-tabs.js';
import { operate } from './page.js';

const HOST_PAGE = 'local.antigravity.starlight_browser';
const HOST_TASKS = 'local.antigravity.starlight_tasks';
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

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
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
      title: active ? 'Antigravity 星光指针正在协同此页 · 点击查看状态' : 'Antigravity · 星光指针',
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

async function waitForTabReady(tabId, timeoutMs = 6000) {
  const initial = await chrome.tabs.get(tabId);
  if (isHttpUrl(initial.url) && initial.status === 'complete') return initial;
  return new Promise((resolve) => {
    let settled = false;
    let timer = 0;
    const done = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      resolve(await chrome.tabs.get(tabId).catch(() => initial));
    };
    const onUpdate = (id, change, tab) => {
      if (id !== tabId) return;
      if (isHttpUrl(tab.url) && (change.status === 'complete' || tab.status === 'complete')) {
        void done();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdate);
    timer = setTimeout(() => void done(), timeoutMs);
  });
}

async function metadata() {
  if (!target) throw new Error('没有共享标签页');
  let t = await chrome.tabs.get(target.id);
  if ((!t.url || t.url === 'about:blank') && isHttpUrl(t.pendingUrl)) {
    t = await waitForTabReady(target.id, 3500);
  }
  if (!t.url || !allowed(t.url)) {
    throw new Error('标签页已离开共享站点，请在新页面点击星光指针图标重新共享');
  }
  const w = await chrome.windows.get(t.windowId);
  const member = target.members.find((entry) => entry.id === t.id);
  return {
    extensionVersion: chrome.runtime.getManifest().version,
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
  if (!target) return;
  target.members = target.members.filter((m) => m.id !== tabId);
  if (target.id === tabId) disconnect(true);
});

async function saveShare(owner) {
  if (target === owner) {
    await chrome.storage.session.set({
      sharedTab: {
        id: owner.id,
        origin: owner.origin,
        allowAnyOrigin: owner.allowAnyOrigin === true,
        members: owner.members,
        groupTitle: owner.groupTitle,
      },
    });
  }
}

async function groupCreated(owner, tab, valid) {
  await groupNewTab(owner, tab, () => target === owner && valid()).catch(() => {});
  await saveShare(owner);
}

async function listTaskTabs(owner) {
  const rows = await Promise.all(
    owner.members.map(async (member) => {
      const tab = await chrome.tabs.get(member.id).catch(() => null);
      if (!tab) return null;
      if (isHttpUrl(tab.url)) {
        return {
          tabId: String(tab.id),
          current: tab.id === owner.id,
          selectedInWindow: tab.active,
          url: tab.url,
          title: tab.title?.slice(0, 200) || '',
        };
      }
      if (tab.status === 'loading') {
        return { tabId: String(tab.id), loading: true, current: tab.id === owner.id };
      }
      return null;
    })
  );
  return rows.filter(Boolean);
}

async function selectTaskTab(owner, id, valid) {
  const member = owner.members.find((entry) => String(entry.id) === String(id));
  if (!member) throw new Error('请选择当前任务已打开的标签');
  const deadline = Date.now() + 5000;
  let tab;
  for (;;) {
    valid();
    tab = await chrome.tabs.get(member.id);
    valid();
    if (target !== owner) throw new Error('任务标签已变化');
    if (isHttpUrl(tab.url) && (!tab.pendingUrl || tab.url === tab.pendingUrl)) break;
    if (Date.now() >= deadline) throw new Error('任务页尚未就绪');
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (tab.id !== owner.id) {
    const next = {
      ...owner,
      id: tab.id,
      origin: new URL(tab.url).origin,
      key: crypto.randomUUID(),
    };
    clearPage(owner);
    target = next;
    generation++;
    await Promise.all([setIcon(owner.id, false), setIcon(next.id, true), saveShare(next)]);
    if (next.visual?.mode === 'companion') void prepareLayer(next, tab).catch(() => {});
  }
  return { tabId: String(tab.id), url: tab.url, title: tab.title || '', requiresObservation: true };
}

async function closeTaskTab(owner, id) {
  const member = owner.members.find((entry) => String(entry.id) === String(id));
  if (!member) throw new Error('未找到指定的任务标签');
  await chrome.tabs.remove(member.id);
  owner.members = owner.members.filter((m) => m.id !== member.id);
  await saveShare(owner);
  return { closed: true, tabId: String(member.id) };
}

async function runInPage(input, tabId, documentId) {
  const execTarget = documentId ? { tabId, documentIds: [documentId] } : { tabId };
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

async function captureScreenshot(owner, tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) {
    throw new Error('仅支持对当前窗口可见的活动标签页截图');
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
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    return { base64, mediaType: 'image/png', url: tab.url, title: tab.title || '' };
  } finally {
    await chrome.scripting
      .executeScript({
        injectImmediately: true,
        target: { tabId },
        world: 'ISOLATED',
        func: () => globalThis.__agyStarlightCursor?.setCaptureHidden(false),
      })
      .catch(() => {});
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
    const tabs = await listTaskTabs(owner);
    valid();
    return { tabs };
  }
  if (m.op === 'selectTaskTab') {
    return selectTaskTab(owner, m.args.targetTabId, valid);
  }
  if (m.op === 'closeTaskTab') {
    return closeTaskTab(owner, m.args.targetTabId);
  }
  if (m.op === 'screenshot') {
    return captureScreenshot(owner, Number(meta.tabId));
  }
  if (m.op === 'back') {
    await chrome.tabs.goBack(Number(meta.tabId));
    return { navigated: 'back', requiresObservation: true };
  }
  if (m.op === 'forward') {
    await chrome.tabs.goForward(Number(meta.tabId));
    return { navigated: 'forward', requiresObservation: true };
  }
  if (m.op === 'reload') {
    await chrome.tabs.reload(Number(meta.tabId));
    return { reloaded: true, requiresObservation: true };
  }

  if (changed && owner.visual?.mode === 'companion') {
    await prepareLayer(owner, meta).catch(() => {});
  }
  valid();
  if (m.args.tabId && meta.tabId !== String(m.args.tabId)) {
    throw new Error('目标标签已变化，请重新观察');
  }
  if (m.args.url && meta.url !== m.args.url) {
    throw new Error('页面已变化，请重新观察');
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
    'batch',
  ];
  if (!supportedOps.includes(m.op)) throw new Error('不支持的操作: ' + m.op);

  activity = {
    at: Date.now(),
    id: m.id,
    label: ['observe', 'verifyPlayback'].includes(m.op) ? '正在观察页面' : '星光指针操作中',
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
    if (m.op === 'batch') {
      const steps = Array.isArray(m.args.steps) ? m.args.steps.slice(0, 12) : [];
      if (!steps.length) throw new Error('批量操作需要至少一个步骤');
      const results = [];
      let snapId = m.args.snapshotId;
      for (let i = 0; i < steps.length; i++) {
        valid();
        const step = steps[i];
        if (!snapId) {
          const obs = await runInPage({ ...input, op: 'observe' }, tabId);
          snapId = obs.result.snapshotId;
        }
        const stepInput = {
          ...input,
          ...step,
          op: step.action,
          snapshotId: snapId,
          callId: `${m.id}:${i}`,
        };
        const stepRow = await runInPage(stepInput, tabId);
        results.push({ step: i, action: step.action, ref: step.ref, result: stepRow.result });
        snapId = null;
        if (stepRow.result?.navigate) {
          await chrome.tabs.update(tabId, { url: stepRow.result.navigate });
          if (target === owner) {
            owner.origin = new URL(stepRow.result.navigate).origin;
            await saveShare(owner);
          }
          return { batch: results, navigated: true, url: stepRow.result.navigate, requiresObservation: true };
        }
        // Immediately re-observe inside page so next step has fresh snapshotId & latest DOM state
        const liveMeta = await chrome.tabs.get(tabId);
        if (liveMeta.url !== meta.url) {
          return { batch: results, urlChanged: true, url: liveMeta.url, requiresObservation: true };
        }
        if (i < steps.length - 1) {
          const nextObs = await runInPage({ ...input, op: 'observe' }, tabId);
          snapId = nextObs.result.snapshotId;
        }
      }
      const finalObs = await runInPage({ ...input, op: 'observe' }, tabId).catch(() => null);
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
      await waitForTabReady(tabId, 5000);
      return { navigated: true, url: m.args.destination, requiresObservation: true };
    }

    const row = await runInPage(input, tabId);
    valid();
    if (m.op === 'openLinkTab' && row.result.navigate) {
      const source = await chrome.tabs.get(tabId);
      const child = await chrome.tabs.create({
        windowId: source.windowId,
        active: false,
        url: row.result.navigate,
      });
      owner.members.push({ id: child.id, createdByAGY: true });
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
      await waitForTabReady(tabId, 5000);
      return { navigated: true, url: row.result.navigate, requiresObservation: true };
    }
    if (
      m.args.autoObserve === true &&
      ['click', 'doubleClick', 'hover', 'fill', 'type', 'press', 'setChecked', 'selectOption', 'scroll'].includes(
        m.op
      )
    ) {
      const liveTab = await chrome.tabs.get(tabId).catch(() => null);
      if (liveTab && liveTab.url === meta.url) {
        const fresh = await runInPage({ ...input, op: 'observe' }, tabId).catch(() => null);
        if (fresh?.result) return { result: row.result, snapshot: fresh.result };
      }
    }
    return row.result;
  } finally {
    if (activity?.id === m.id) activity = null;
  }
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
  const effectiveUrl = isHttpUrl(tab?.url)
    ? tab.url
    : isHttpUrl(tab?.pendingUrl)
      ? tab.pendingUrl
      : isHttpUrl(options.initialUrl)
        ? options.initialUrl
        : '';
  if (!tab?.id || !effectiveUrl) {
    throw new Error('仅支持共享普通 HTTP / HTTPS 网页（不支持浏览器内置页）');
  }
  disconnect(false);
  const owner = {
    id: tab.id,
    origin: new URL(effectiveUrl).origin,
    allowAnyOrigin: options.allowAnyOrigin === true,
    key: crypto.randomUUID(),
    members: [{ id: tab.id, createdByAGY: options.createdByAGY === true }],
    groupTitle: options.groupTitle || '星光指针',
    visual: null,
    visualEpoch: 0,
  };
  target = owner;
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
        if (msg.op === 'openExtensionsManager') {
          const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
          const win = wins.find((w) => w.focused) || wins[0];
          if (!win) throw new Error('没有可用的普通 Chrome 窗口');
          const tab = await chrome.tabs.create({
            windowId: win.id,
            url: 'chrome://extensions/',
            active: false,
          });
          result = { created: true, tabId: String(tab.id), openedInBackground: true };
        } else if (msg.op === 'listAllTabs') {
          const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
          const tabs = [];
          for (const w of wins) {
            if (w.incognito) continue;
            for (const t of w.tabs || []) {
              if (!isHttpUrl(t.url)) continue;
              tabs.push({
                tabId: String(t.id),
                windowId: w.id,
                active: t.active && w.focused,
                activeInWindow: t.active,
                shared: target?.id === t.id,
                title: (t.title || '').slice(0, 200),
                url: t.url,
              });
            }
          }
          result = { tabs };
        } else if (msg.op === 'attachTab') {
          let chosen = null;
          if (msg.args?.tabId) {
            const t = await chrome.tabs.get(Number(msg.args.tabId)).catch(() => null);
            if (!t || t.incognito || !isHttpUrl(t.url)) {
              throw new Error('指定标签页不存在或不是普通 HTTP(S) 网页');
            }
            chosen = t;
          } else {
            const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
            const focusedWin = wins.find((w) => w.focused && !w.incognito) || wins.find((w) => !w.incognito);
            const activeTab = focusedWin?.tabs?.find((t) => t.active && isHttpUrl(t.url));
            const fallbackTab = focusedWin?.tabs?.find((t) => isHttpUrl(t.url));
            chosen = activeTab || fallbackTab;
            if (!chosen) throw new Error('当前 Chrome 窗口没有可接入的 HTTP(S) 标签页，请先用 chrome_open_tab 打开网页');
          }
          await shareTab(chosen, {
            createdByAGY: false,
            allowAnyOrigin: true,
            initialUrl: chosen.url,
          });
          const waitUntil = Date.now() + 2500;
          while (!connected && Date.now() < waitUntil) {
            await new Promise((r) => setTimeout(r, 40));
          }
          result = {
            tabId: String(chosen.id),
            url: chosen.url,
            title: (chosen.title || '').slice(0, 200),
            attached: true,
          };
        } else if (msg.op === 'openTask') {
          const url = msg.args?.url;
          if (!isHttpUrl(url)) throw new Error('仅支持打开 HTTP(S) 网页');
          const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
          const win = wins.find((w) => w.focused) || wins[0];
          if (!win) throw new Error('没有可用的普通 Chrome 窗口');
          const activeTabs = await chrome.tabs.query({ windowId: win.id, active: true });
          const prevActiveId = activeTabs[0]?.id;
          const tab = await chrome.tabs.create({
            windowId: win.id,
            url,
            active: msg.args?.active === true,
          });
          const owner = await shareTab(tab, {
            createdByAGY: true,
            allowAnyOrigin: true,
            initialUrl: url,
            groupTitle: msg.args?.taskTitle || '星光指针',
          });
          await Promise.all([
            groupCreated(owner, tab, () => target === owner),
            waitForTabReady(tab.id, 5500),
          ]);
          // Wait briefly for the page port handshake to pair
          const waitUntil = Date.now() + 2500;
          while (!connected && Date.now() < waitUntil) {
            await new Promise((r) => setTimeout(r, 40));
          }
          const currentActive = (await chrome.tabs.query({ windowId: win.id, active: true }))[0]?.id;
          result = {
            tabId: String(tab.id),
            created: true,
            sourceTabPreserved: msg.args?.active === true ? false : currentActive === prevActiveId,
          };
        } else {
          throw new Error('未知任务指令');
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
        launcherRetry = setTimeout(connectLauncher, 4000);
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
      title: '停止 Antigravity 星光指针共享',
      contexts: ['action'],
    });
  });
  connectLauncher();
});

chrome.runtime.onStartup.addListener(() => {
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
      const waitUntil = Date.now() + 2000;
      while (!connected && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 60));
      }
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

connectLauncher();
