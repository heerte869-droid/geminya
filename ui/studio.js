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
  cursor.style.width = size + 'px';
  cursor.style.height = size + 'px';

  const left = x - size * hs.hotspotX;
  const top = y - size * hs.hotspotY;
  const smooth = animate && !cfg.reducedMotion;
  cursor.style.transition = smooth
    ? 'transform 185ms cubic-bezier(.333, 0, .667, 1)'
    : 'none';
  cursor.style.transform = `translate3d(${left}px, ${top}px, 0)`;

  if (click && !cfg.reducedMotion) {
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

  // Hero status pill
  const heroPill = el('heroPill');
  const heroPillText = el('heroPillText');
  heroPill.className = 'pill';
  if (cfg.paused) {
    heroPill.classList.add('danger');
    heroPillText.textContent = '已暂停';
  } else if (state.chromeExtension?.sharedConnected) {
    heroPill.classList.add('ok');
    heroPillText.textContent = 'Chrome 已连接';
  } else if (state.native?.helperBuilt) {
    heroPill.classList.add('ok');
    heroPillText.textContent = '待命中';
  } else {
    heroPill.classList.add('warn');
    heroPillText.textContent = '需要构建原生助手';
  }

  // Pause/Resume button
  const togglePauseBtn = el('togglePauseBtn');
  if (cfg.paused) {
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
    const isPaused = state?.config?.paused === true;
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
