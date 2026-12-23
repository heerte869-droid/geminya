import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const ASSETS = globalThis.__STARLIGHT_ASSETS__;
const HOTSPOTS = globalThis.__STARLIGHT_HOTSPOTS__;

const app = new App({ name: 'Starlight Cursor Studio', version: '1.0.0' }, {});

let state = null;
let saveTimer = 0;
let demoTimer = 0;
let calcExpr = '168 × 3';
let calcValue = '504';
let selectedChip = '星光套房';

const el = (id) => document.getElementById(id);

function showError(msg) {
  const banner = el('errorBanner');
  if (!msg) {
    banner.hidden = true;
    el('errorText').textContent = '';
    return;
  }
  banner.hidden = false;
  el('errorText').textContent = msg;
}

function applyTheme(ctx) {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

let stageCurPos = null;
let stageCurAnim = null;

function updatePlaygroundCursor(x, y, { animate = true, click = false } = {}) {
  const cfg = state?.config;
  const cursor = el('stageCursor');
  const stage = el('stageWrap');
  if (!cfg || !cursor || !stage) return;

  if (cfg.overlayMode === 'hidden') {
    cursor.style.display = 'none';
    return;
  }
  cursor.style.display = 'block';
  const variant = cfg.cursorVariant === 'mini' ? 'mini' : 'large';
  const size = cfg.cursorSize || 48;
  const hs = HOTSPOTS[variant] || HOTSPOTS.large;
  const img = el('stageCursorImg');
  if (img.dataset.variant !== variant) {
    img.src = variant === 'mini' ? ASSETS.mini : ASSETS.large;
    img.dataset.variant = variant;
  }
  img.style.transformOrigin = `${(hs.hotspotX * 100).toFixed(2)}% ${(hs.hotspotY * 100).toFixed(2)}%`;
  cursor.style.width = size + 'px';
  cursor.style.height = size + 'px';

  const left = x - size * hs.hotspotX;
  const top = y - size * hs.hotspotY;
  const smooth = animate && !cfg.reducedMotion && typeof cursor.animate === 'function';

  if (stageCurAnim) {
    try { stageCurAnim.cancel(); } catch {}
    stageCurAnim = null;
  }
  cursor.style.transition = 'none';

  if (smooth && stageCurPos) {
    const dx = left - stageCurPos.x;
    const dy = top - stageCurPos.y;
    const dist = Math.hypot(dx, dy);
    if (dist >= 3) {
      const bend = dist >= 24 ? Math.min(14, dist * 0.08) * (dx >= 0 ? -1 : 1) : 0;
      const nx = -dy / dist;
      const ny = dx / dist;
      const cx = (stageCurPos.x + left) / 2 + nx * bend;
      const cy = (stageCurPos.y + top) / 2 + ny * bend;
      const maxTilt = dist >= 36 ? Math.max(-5, Math.min(5, dx * 0.012)) : 0;
      const frames = [];
      for (let i = 0; i <= 24; i++) {
        const u = i / 24;
        const quadIO = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        const cubicOut = 1 - Math.pow(1 - u, 3);
        const t = 0.62 * quadIO + 0.38 * cubicOut;
        const mt = 1 - t;
        const px = mt * mt * stageCurPos.x + 2 * mt * t * cx + t * t * left;
        const py = mt * mt * stageCurPos.y + 2 * mt * t * cy + t * t * top;
        const tilt = Math.sin(u * Math.PI) * maxTilt;
        frames.push({
          transform: `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0) rotate(${tilt.toFixed(2)}deg)`,
          offset: u,
        });
      }
      const dur = Math.min(340, Math.max(190, 145 + dist * 0.28));
      const anim = cursor.animate(frames, { duration: dur, easing: 'linear', fill: 'forwards' });
      stageCurAnim = anim;
      anim.onfinish = () => {
        if (stageCurAnim === anim) {
          cursor.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
          try { anim.cancel(); } catch {}
          stageCurAnim = null;
        }
      };
    } else {
      cursor.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
    }
  } else {
    cursor.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
  }
  stageCurPos = { x: left, y: top };

  if (click && !cfg.reducedMotion) {
    if (typeof img.animate === 'function') {
      try {
        img.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(0.89)', offset: 0.34 },
            { transform: 'scale(1.03)', offset: 0.74 },
            { transform: 'scale(1)' },
          ],
          { duration: 145, easing: 'cubic-bezier(0.25, 0.85, 0.25, 1)', fill: 'none' }
        );
      } catch {}
    }
    const ripple = el('stageRipple');
    ripple.style.left = x + 'px';
    ripple.style.top = y + 'px';
    ripple.classList.remove('pop');
    void ripple.offsetWidth;
    ripple.classList.add('pop');
  }
}

function renderState(next) {
  if (!next) return;
  state = next;
  const cfg = state.config || {};

  const isPaused = Boolean(state.paused || cfg.paused || state.native?.userStopped);

  // Hero status pill: reflect real end-to-end readiness (never show false green when Chrome is offline or permissions are missing)
  const extHero = state.chromeExtension || {};
  const natHero = state.native || {};
  const permsHero = natHero.permissions || {};
  const chromeConnected = Boolean(extHero.sharedConnected || extHero.autoReady);
  const chromeNeedsReload = extHero.needsReload === true;
  const missingRequiredPerm = permsHero.accessibility === false;

  const heroPill = el('heroPill');
  const heroPillText = el('heroPillText');
  heroPill.className = 'pill';
  if (isPaused) {
    heroPill.classList.add('danger');
    heroPillText.textContent = '已暂停';
  } else if (chromeNeedsReload) {
    heroPill.classList.add('warn');
    heroPillText.textContent = 'Chrome 扩展需刷新';
  } else if (extHero.connectionState === 'multiple') {
    heroPill.classList.add('warn');
    heroPillText.textContent = 'Chrome 多配置冲突';
  } else if (chromeConnected && natHero.helperBuilt && !missingRequiredPerm) {
    heroPill.classList.add('ok');
    heroPillText.textContent = extHero.sharedConnected ? 'Chrome 已连接 · 全就绪' : 'Chrome + 桌面已就绪';
  } else if (chromeConnected) {
    heroPill.classList.add('warn');
    heroPillText.textContent = missingRequiredPerm ? 'Chrome 已连 · 桌面缺权限' : 'Chrome 已连 · 桌面未构建';
  } else if (natHero.helperBuilt) {
    heroPill.classList.add('warn');
    heroPillText.textContent = missingRequiredPerm
      ? '桌面缺权限 · Chrome 未连'
      : extHero.connectionState === 'offline'
        ? '仅桌面就绪 · Chrome 未连'
        : '仅桌面就绪 · 等待连接 Chrome';
  } else {
    heroPill.classList.add('warn');
    heroPillText.textContent = '未就绪 · 请构建并连接 Chrome';
  }

  // Pause/Resume button
  const togglePauseBtn = el('togglePauseBtn');
  if (isPaused) {
    togglePauseBtn.textContent = '恢复操作';
    togglePauseBtn.className = 'btn primary';
  } else {
    togglePauseBtn.textContent = '紧急停止';
    togglePauseBtn.className = 'btn danger';
  }

  // Variants
  for (const card of document.querySelectorAll('[data-variant]')) {
    card.classList.toggle('active', card.dataset.variant === (cfg.cursorVariant || 'large'));
  }

  // Mode segmented control
  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.classList.toggle('active', btn.dataset.mode === (cfg.overlayMode || 'companion'));
  }

  // Motion segmented control
  const motionKey = cfg.reducedMotion ? 'instant' : 'fluent';
  for (const btn of document.querySelectorAll('[data-motion]')) {
    btn.classList.toggle('active', btn.dataset.motion === motionKey);
  }

  // Size slider + presets
  const size = cfg.cursorSize ?? 48;
  el('sizeSlider').value = String(size);
  el('sizeValue').textContent = `${size} px`;
  for (const chip of document.querySelectorAll('[data-size]')) {
    chip.classList.toggle('active', Number(chip.dataset.size) === size);
  }

  // Hold slider
  const hold = cfg.cursorHoldMs ?? 1800;
  el('holdSlider').value = String(hold);
  el('holdValue').textContent = `${(hold / 1000).toFixed(1)} s`;

  // Switches
  el('screenshotsToggle').checked = cfg.screenshots !== false;
  el('skylightToggle').checked = cfg.privateSkyLight === true;

  // Permission mode 3-tier segmented control
  const permMode = cfg.permissionMode || 'standard';
  for (const btn of document.querySelectorAll('[data-perm-mode]')) {
    btn.classList.toggle('active', btn.dataset.permMode === permMode);
  }
  const permTag = el('permModeTag');
  const permHint = el('permModeHint');
  if (permTag && permHint) {
    const meta = {
      standard: ['mini-tag ok', '普通 · 默认', '拦截终端、系统设置、AI 应用、密码管理器与宿主控制面'],
      elevated: ['mini-tag warn', '进阶 · AI/终端/设置', '已放行 AI 应用（如 Codex/ChatGPT）、终端与系统设置；仍保护密码与宿主'],
      full: ['mini-tag danger', '完全允许 · 高权限', '已放开插件层全部应用拦截（仅保留 macOS 系统级安全限制）'],
    }[permMode] || ['mini-tag ok', '普通 · 默认', ''];
    permTag.className = meta[0];
    permTag.textContent = meta[1];
    permHint.textContent = meta[2];
  }

  // SkyLight live hardware compatibility tag & diagnostics
  const pi = state.native?.privateInput;
  const skyTag = el('skylightSupportTag');
  const skyDiag = el('skylightDiagLine');
  if (skyTag && skyDiag) {
    if (pi?.available) {
      skyTag.className = 'mini-tag ok';
      skyTag.textContent = cfg.privateSkyLight ? '已启用 · 支持' : '本机支持';
      skyDiag.textContent = `本机状态：macOS ${pi.osVersion || '27+'} · SkyLight 符号已就绪（当前${pi.enabled ? '已开启' : '未开启'}）`;
    } else if (pi) {
      skyTag.className = 'mini-tag warn';
      skyTag.textContent = '系统不支持';
      skyDiag.textContent = `本机状态：macOS ${pi.osVersion || '未知'} · 当前系统未满足 macOS 27+ 窗口局部坐标协议，仅使用官方 AX 通道`;
    } else {
      skyTag.className = 'mini-tag';
      skyTag.textContent = '待检测';
      skyDiag.textContent = '本机状态：点击右上角「刷新状态」可实时探测 SkyLight 符号支持度';
    }
  }

  // Native helper & permissions
  const nat = state.native || {};
  const nativeBadge = el('nativeBadge');
  nativeBadge.className = 'pill ' + (nat.helperBuilt ? 'ok' : 'warn');
  el('nativeBadgeText').textContent = nat.helperBuilt
    ? nat.connected
      ? '引擎运行中'
      : '引擎已就绪'
    : '未编译';

  const perms = nat.permissions || {};
  renderPerm('permAx', perms.accessibility);
  renderPerm('permScreen', perms.screenCapture);
  renderPerm('permInput', perms.inputMonitoring);

  // Chrome extension status
  const ext = state.chromeExtension || {};
  const chromeBadge = el('chromeBadge');
  chromeBadge.className = 'pill';
  const extLabelMap = {
    shared: ['ok', '已共享当前页'],
    ready: ['accent', '已连接 · 待命'],
    multiple: ['warn', '多配置在线'],
    waiting: ['warn', '等待加载扩展'],
    offline: ['warn', '等待打开 Chrome'],
    not_connected: ['', '未连接'],
  };
  const [cls, txt] = ext.needsReload
    ? ['warn', '需在 Chrome 刷新扩展']
    : extLabelMap[ext.connectionState] || ['', '未连接'];
  if (cls) chromeBadge.classList.add(cls);
  const verTag = ext.extensionVersion && !ext.needsReload ? ` v${ext.extensionVersion}` : '';
  el('chromeBadgeText').textContent = txt + verTag;
  el('extPathInput').value = ext.extensionDir || '';
  el('openChromeExtBtn').disabled = !ext.autoReady;

  // CDP endpoint
  if (document.activeElement !== el('cdpEndpointInput')) {
    el('cdpEndpointInput').value = cfg.browserEndpoint || '';
  }

  // Refresh cursor preview sprite
  const stage = el('stageWrap');
  const lastX = Number(stage.dataset.cx || 110);
  const lastY = Number(stage.dataset.cy || 105);
  updatePlaygroundCursor(lastX, lastY, { animate: false });
}

function renderPerm(prefix, value) {
  const statusEl = el(prefix + 'State');
  const btnEl = el(prefix + 'Btn');
  if (value === true) {
    statusEl.textContent = '已授权';
    statusEl.style.color = 'var(--ok)';
    btnEl.hidden = true;
  } else if (value === false) {
    statusEl.textContent = '未授权';
    statusEl.style.color = 'var(--warn)';
    btnEl.hidden = false;
  } else {
    statusEl.textContent = '点击检测';
    statusEl.style.color = 'var(--text-3)';
    btnEl.hidden = false;
  }
}

async function callUiTool(name, args = {}) {
  try {
    showError('');
    const result = await app.callServerTool({ name, arguments: args });
    if (result?.isError) {
      const text = result.content?.[0]?.text || '操作失败';
      showError(text);
      return null;
    }
    return result?.structuredContent ?? null;
  } catch (err) {
    showError(err?.message || '与插件服务通信失败');
    return null;
  }
}

function commitSettings(patch, immediate = true) {
  if (!state) return;
  state = { ...state, config: { ...state.config, ...patch } };
  renderState(state);
  const send = async () => {
    const res = await callUiTool('ui_update_settings', patch);
    if (res?.status) renderState(res.status);
  };
  clearTimeout(saveTimer);
  if (immediate) void send();
  else saveTimer = setTimeout(() => void send(), 180);
}

async function runAutoDemo() {
  clearTimeout(demoTimer);
  const stage = el('stageWrap');
  const targets = [...stage.querySelectorAll('.stage-target')];
  if (!targets.length) return;
  const stageRect = stage.getBoundingClientRect();
  for (let i = 0; i < targets.length; i++) {
    const btn = targets[i];
    const r = btn.getBoundingClientRect();
    const cx = r.left - stageRect.left + r.width / 2;
    const cy = r.top - stageRect.top + r.height / 2;
    stage.dataset.cx = String(cx);
    stage.dataset.cy = String(cy);
    updatePlaygroundCursor(cx, cy, { animate: true, click: false });
    await new Promise((res) => {
      demoTimer = setTimeout(res, state?.config?.reducedMotion ? 90 : 250);
    });
    updatePlaygroundCursor(cx, cy, { animate: false, click: true });
    btn.classList.add('hit');
    handleMockClick(btn);
    await new Promise((res) => {
      demoTimer = setTimeout(res, 220);
    });
    btn.classList.remove('hit');
  }
}

function handleMockClick(btn) {
  const act = btn.dataset.act;
  if (act === 'calc') {
    calcExpr = '168 × 3 =';
    calcValue = '504';
    el('mockScreen').textContent = calcValue;
    el('stageCaption').textContent = '原生模拟：精确落点点击 "="，结果 504';
  } else if (act === 'clear') {
    calcExpr = '0';
    calcValue = '0';
    el('mockScreen').textContent = '0';
    el('stageCaption').textContent = '原生模拟：已清零';
  } else if (act === 'chip') {
    selectedChip = btn.textContent;
    el('stageCaption').textContent = `网页模拟：已选中「${selectedChip}」`;
  }
}

function wireUI() {
  // Embed static images
  el('heroAvatar').src = ASSETS.logo;
  el('thumbLarge').src = ASSETS.large;
  el('thumbMini').src = ASSETS.mini;
  el('stageCursorImg').src = ASSETS.large;
  el('stageCursorImg').dataset.variant = 'large';

  // Playground interaction
  const stage = el('stageWrap');
  stage.addEventListener('pointermove', (e) => {
    const r = stage.getBoundingClientRect();
    const x = Math.max(4, Math.min(r.width - 4, e.clientX - r.left));
    const y = Math.max(32, Math.min(r.height - 4, e.clientY - r.top));
    stage.dataset.cx = String(x);
    stage.dataset.cy = String(y);
    updatePlaygroundCursor(x, y, { animate: false });
  });
  stage.addEventListener('click', (e) => {
    const r = stage.getBoundingClientRect();
    const x = Math.max(4, Math.min(r.width - 4, e.clientX - r.left));
    const y = Math.max(32, Math.min(r.height - 4, e.clientY - r.top));
    stage.dataset.cx = String(x);
    stage.dataset.cy = String(y);
    updatePlaygroundCursor(x, y, { animate: true, click: true });
    const targetBtn = e.target.closest('.stage-target');
    if (targetBtn) {
      targetBtn.classList.add('hit');
      handleMockClick(targetBtn);
      setTimeout(() => targetBtn.classList.remove('hit'), 180);
    }
  });

  el('autoDemoBtn').addEventListener('click', () => void runAutoDemo());
  el('desktopPreviewBtn').addEventListener('click', async () => {
    const btn = el('desktopPreviewBtn');
    btn.disabled = true;
    try {
      await callUiTool('ui_preview_cursor', {});
    } finally {
      btn.disabled = false;
    }
  });

  // Pause/Resume
  el('togglePauseBtn').addEventListener('click', async () => {
    const isPaused = Boolean(state?.paused || state?.config?.paused || state?.native?.userStopped);
    const res = await callUiTool(isPaused ? 'ui_resume' : 'ui_pause', {});
    if (res?.status) renderState(res.status);
  });

  // Refresh
  el('refreshBtn').addEventListener('click', async () => {
    const res = await callUiTool('ui_get_state', { probeNative: true });
    if (res) renderState(res);
  });

  // Variant cards
  for (const card of document.querySelectorAll('[data-variant]')) {
    card.addEventListener('click', () => commitSettings({ cursorVariant: card.dataset.variant }));
  }

  // Mode buttons
  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.addEventListener('click', () => commitSettings({ overlayMode: btn.dataset.mode }));
  }

  // Motion buttons
  for (const btn of document.querySelectorAll('[data-motion]')) {
    btn.addEventListener('click', () =>
      commitSettings({ reducedMotion: btn.dataset.motion === 'instant' })
    );
  }

  // Size slider & presets
  el('sizeSlider').addEventListener('input', (e) => {
    commitSettings({ cursorSize: Number(e.target.value) }, false);
  });
  for (const chip of document.querySelectorAll('[data-size]')) {
    chip.addEventListener('click', () => commitSettings({ cursorSize: Number(chip.dataset.size) }));
  }

  // Hold slider
  el('holdSlider').addEventListener('input', (e) => {
    commitSettings({ cursorHoldMs: Number(e.target.value) }, false);
  });

  // Toggles
  el('screenshotsToggle').addEventListener('change', (e) => {
    commitSettings({ screenshots: e.target.checked });
  });
  el('skylightToggle').addEventListener('change', (e) => {
    commitSettings({ privateSkyLight: e.target.checked });
  });
  for (const btn of document.querySelectorAll('[data-perm-mode]')) {
    btn.addEventListener('click', () => commitSettings({ permissionMode: btn.dataset.permMode }));
  }

  // Info (i) explanation buttons
  for (const btn of document.querySelectorAll('.info-btn[data-info]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetId = btn.dataset.info;
      const drawer = el(targetId);
      if (!drawer) return;
      const willOpen = drawer.hidden;
      drawer.hidden = !willOpen;
      btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
  }

  // Permission buttons
  el('permAxBtn').addEventListener('click', async () => {
    await callUiTool('ui_request_permission', { kind: 'accessibility' });
    const res = await callUiTool('ui_get_state', { probeNative: true });
    if (res) renderState(res);
  });
  el('permScreenBtn').addEventListener('click', async () => {
    await callUiTool('ui_request_permission', { kind: 'screenCapture' });
    const res = await callUiTool('ui_get_state', { probeNative: true });
    if (res) renderState(res);
  });
  el('permInputBtn').addEventListener('click', async () => {
    await callUiTool('ui_request_permission', { kind: 'inputMonitoring' });
    const res = await callUiTool('ui_get_state', { probeNative: true });
    if (res) renderState(res);
  });

  // Chrome setup buttons
  el('copyExtPathBtn').addEventListener('click', async () => {
    const input = el('extPathInput');
    try {
      await navigator.clipboard.writeText(input.value);
      el('copyExtPathBtn').textContent = '已复制';
      setTimeout(() => (el('copyExtPathBtn').textContent = '复制目录'), 1400);
    } catch {
      input.select();
      document.execCommand('copy');
      el('copyExtPathBtn').textContent = '已选中';
      setTimeout(() => (el('copyExtPathBtn').textContent = '复制目录'), 1400);
    }
  });

  el('revealExtDirBtn').addEventListener('click', async () => {
    const btn = el('revealExtDirBtn');
    btn.disabled = true;
    try {
      await callUiTool('ui_reveal_extension_dir', {});
    } finally {
      btn.disabled = false;
    }
  });

  el('setupChromeHostBtn').addEventListener('click', async () => {
    const btn = el('setupChromeHostBtn');
    btn.disabled = true;
    try {
      const res = await callUiTool('ui_setup_chrome_host', {});
      if (res?.status) renderState(res.status);
      if (res?.installed) {
        btn.textContent = `已注册 (${res.installed.length} 个浏览器)`;
        setTimeout(() => (btn.textContent = '注册本机消息宿主'), 2400);
      }
    } finally {
      btn.disabled = false;
    }
  });

  el('openChromeExtBtn').addEventListener('click', async () => {
    await callUiTool('ui_open_chrome_extensions', {});
  });

  // CDP endpoint save
  el('saveCdpBtn').addEventListener('click', () => {
    commitSettings({ browserEndpoint: el('cdpEndpointInput').value.trim() }, true);
  });

  el('dismissErrorBtn').addEventListener('click', () => showError(''));
}

// Register MCP App handlers BEFORE connecting
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent) renderState(result.structuredContent);
};
app.onhostcontextchanged = (ctx) => applyTheme(ctx);

wireUI();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state) {
    void callUiTool('ui_get_state', { probeNative: false }).then((fresh) => {
      if (fresh) renderState(fresh);
    });
  }
});

(async () => {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    const fresh = await callUiTool('ui_get_state', { probeNative: true });
    if (fresh) renderState(fresh);
  } catch (err) {
    showError(err?.message || '初始化控制台失败');
  }
})();
