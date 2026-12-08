import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
await fs.mkdir(distDir, { recursive: true });

const [css, logoBuf, largeBuf, miniBuf, metricsRaw] = await Promise.all([
  fs.readFile(path.join(root, 'ui', 'studio.css'), 'utf8'),
  fs.readFile(path.join(root, 'browser-extension', 'icons', 'agy-128.png')),
  fs.readFile(path.join(root, 'browser-extension', 'cursor-large.png')),
  fs.readFile(path.join(root, 'browser-extension', 'cursor-mini.png')),
  fs.readFile(path.join(root, 'assets', 'cursor-metrics.json'), 'utf8'),
]);

const built = await esbuild.build({
  entryPoints: [path.join(root, 'ui', 'studio.js')],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true,
});

const js = built.outputFiles[0].text;
const assetsPayload = JSON.stringify({
  logo: 'data:image/png;base64,' + logoBuf.toString('base64'),
  large: 'data:image/png;base64,' + largeBuf.toString('base64'),
  mini: 'data:image/png;base64,' + miniBuf.toString('base64'),
});

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Geminya · 星喵光标</title>
<style>${css}</style>
</head>
<body>
<div class="shell">
  <header class="hero">
    <div class="hero-left">
      <img id="heroAvatar" class="hero-avatar" alt="Gemini酱星光指针">
      <div>
        <div class="hero-title-row">
          <h1 class="hero-title">Geminya · 星喵光标</h1>
          <span id="heroPill" class="pill"><span class="dot"></span><span id="heroPillText">初始化中</span></span>
        </div>
        <p class="hero-sub">独立可视化 AI 光标 · macOS 原生控件 &amp; Chrome 扩展协同控制</p>
      </div>
    </div>
    <div class="hero-actions">
      <button id="refreshBtn" type="button" class="btn outline sm">刷新状态</button>
      <button id="togglePauseBtn" type="button" class="btn danger">紧急停止</button>
    </div>
  </header>

  <div id="errorBanner" class="error-banner" role="alert" hidden>
    <span id="errorText"></span>
    <button id="dismissErrorBtn" type="button" class="btn sm outline">关闭</button>
  </div>

  <section class="card">
    <div class="card-head">
      <div>
        <h2 class="card-title">实时光标演练场</h2>
        <p class="card-desc">在下方画布移动或点击，实时预览 Geminya 落点精度、星光波纹与动效模式</p>
      </div>
      <div class="btn-row">
        <button id="autoDemoBtn" type="button" class="btn soft sm">自动演示轨迹</button>
        <button id="desktopPreviewBtn" type="button" class="btn primary sm">桌面预览 2 秒</button>
      </div>
    </div>

    <div id="stageWrap" class="stage-wrap" data-cx="118" data-cy="108">
      <div class="stage-topbar">
        <div class="stage-dots"><span></span><span></span><span></span></div>
        <span id="stageCaption">移动或点击下方控件体验星光指针</span>
      </div>
      <div class="stage-body">
        <div class="mock-calc">
          <div id="mockScreen" class="mock-screen">504</div>
          <div class="mock-keys">
            <button type="button" class="stage-target" data-act="clear">AC</button>
            <button type="button" class="stage-target" data-act="calc">× 3</button>
            <button type="button" class="stage-target" data-act="calc">=</button>
          </div>
        </div>
        <div class="mock-form">
          <div class="mock-card-row">
            <button type="button" class="stage-target" data-act="chip">星光套房</button>
            <button type="button" class="stage-target" data-act="chip">免费取消</button>
            <button type="button" class="stage-target" data-act="chip">确认预订</button>
          </div>
          <div class="stage-caption">提示：流畅模式先等待光标平滑到达再派发操作；极速模式零动画延迟。</div>
        </div>
      </div>
      <div id="stageRipple" class="stage-ripple"></div>
      <div id="stageCursor" class="stage-cursor">
        <img id="stageCursorImg" alt="">
        <span class="agy-tag">AGY</span>
      </div>
    </div>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <h2 class="card-title">光标涂装与交互行为</h2>
        <p class="card-desc">修改即时生效并同步到 macOS 原生浮层与 Chrome 扩展</p>
      </div>
    </div>

    <div class="variant-grid">
      <button type="button" class="variant-card active" data-variant="large">
        <img id="thumbLarge" class="variant-thumb" alt="">
        <div>
          <span class="variant-name">星光猫娘 · 大图</span>
          <span class="variant-meta">Gemini酱 紧抱箭头 · 清晰辨识</span>
        </div>
      </button>
      <button type="button" class="variant-card" data-variant="mini">
        <img id="thumbMini" class="variant-thumb" alt="">
        <div>
          <span class="variant-name">星光指针 · 迷你</span>
          <span class="variant-meta">经典锐利箭头 · 小尺寸不遮挡</span>
        </div>
      </button>
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label-row">
          <span class="ctrl-label">显示模式</span>
          <button type="button" class="info-btn" data-info="infoMode" aria-expanded="false" aria-controls="infoMode" title="查看说明">i</button>
        </span>
        <span class="ctrl-hint">陪伴模式保留落点停留；整洁模式操作后淡出</span>
      </div>
      <div class="seg">
        <button type="button" class="seg-btn" data-mode="companion">陪伴</button>
        <button type="button" class="seg-btn" data-mode="clean">整洁</button>
        <button type="button" class="seg-btn" data-mode="hidden">隐藏</button>
      </div>
    </div>
    <div id="infoMode" class="info-drawer" hidden>
      <strong>陪伴模式：</strong>操作结束后光标柔和停留在目标窗口内，方便随时确认 AI 当前位置。<br>
      <strong>整洁模式：</strong>每次操作后按下方设定时长自动淡出，不遮挡阅读视线。<br>
      <strong>隐藏模式：</strong>完全不渲染可视化浮层，仅保留底层指令执行。
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label-row">
          <span class="ctrl-label">移动动效</span>
          <button type="button" class="info-btn" data-info="infoMotion" aria-expanded="false" aria-controls="infoMotion" title="查看说明">i</button>
        </span>
        <span class="ctrl-hint">流畅模式 120Hz 贝塞尔弧线到达后点击；极速模式零延迟</span>
      </div>
      <div class="seg">
        <button type="button" class="seg-btn" data-motion="fluent">流畅模式</button>
        <button type="button" class="seg-btn" data-motion="instant">极速模式</button>
      </div>
    </div>
    <div id="infoMotion" class="info-drawer" hidden>
      <strong>流畅模式（推荐）：</strong>macOS 端走 Core Animation 120Hz ProMotion 硬件合成弧线滑行，Chrome 端走 120fps Web Animations 24 段贝塞尔曲线；箭头尖端锁定落点做按压回弹与星光波纹，到达后再派发真实点击。<br>
      <strong>极速模式：</strong>关闭滑行与波纹动画，零等待直接执行批量任务。
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label">光标尺寸</span>
        <span class="ctrl-hint">384px / 1024px 高清多倍图自适应缩放</span>
      </div>
      <div class="slider-wrap">
        <input id="sizeSlider" type="range" min="20" max="128" step="2" value="48">
        <span id="sizeValue" class="slider-val">48 px</span>
        <div class="preset-row">
          <button type="button" class="chip" data-size="28">28</button>
          <button type="button" class="chip" data-size="48">48</button>
          <button type="button" class="chip" data-size="72">72</button>
          <button type="button" class="chip" data-size="96">96</button>
        </div>
      </div>
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label">整洁模式停留时长</span>
        <span class="ctrl-hint">操作完成后光标保持可见的时间</span>
      </div>
      <div class="slider-wrap">
        <input id="holdSlider" type="range" min="300" max="5000" step="100" value="1800">
        <span id="holdValue" class="slider-val">1.8 s</span>
      </div>
    </div>

    <div class="divider"></div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label-row">
          <span class="ctrl-label">允许按需窗口截图</span>
          <button type="button" class="info-btn" data-info="infoScreenshots" aria-expanded="false" aria-controls="infoScreenshots" title="查看说明">i</button>
        </span>
        <span class="ctrl-hint">仅在观察指令显式请求时截取目标窗口，自动隐藏光标</span>
      </div>
      <label class="switch">
        <input id="screenshotsToggle" type="checkbox" checked>
        <span class="switch-track"></span>
      </label>
    </div>
    <div id="infoScreenshots" class="info-drawer" hidden>
      开启后，AI 仅在显式调用截图或 OCR 观察时截取<strong>单个目标窗口</strong>（不截全屏，自动隐去星喵光标，且遇到密码框等敏感控件时自动拒绝），并在本机通过 Apple Vision 完成中英双语文字识别。
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label-row">
          <span class="ctrl-label">SkyLight 后台增强路线（实验性）</span>
          <button type="button" class="info-btn" data-info="infoSkylight" aria-expanded="false" aria-controls="infoSkylight" title="查看说明">i</button>
          <span id="skylightSupportTag" class="mini-tag">检测中</span>
        </span>
        <span class="ctrl-hint">尝试不切换前台窗口向支持的应用投递事件（切换即时生效）</span>
      </div>
      <label class="switch">
        <input id="skylightToggle" type="checkbox">
        <span class="switch-track"></span>
      </label>
    </div>
    <div id="infoSkylight" class="info-drawer" hidden>
      <div><strong>它是什么：</strong>通过 macOS 底层 <code>SkyLight.framework</code>，按精确进程 PID、窗口号与窗口局部坐标向后台窗口投递点击/双击/右键事件，<strong>不抢前台焦点、不移动你的物理鼠标</strong>。</div>
      <div><strong>何时需要开启：</strong>默认关闭时走苹果官方无障碍接口（AX），计算器 / 访达 / 文本编辑等标准应用已原生支持；仅当遇到自绘界面或未暴露 AXPress 的后台应用点不动时再开启测试。</div>
      <div><strong>安全边界：</strong>修改即时同步到原生引擎无需重启；严格校验目标窗口与物理鼠标未变动，自动屏蔽密码框与敏感控件，永不回退全局抢焦点输入。</div>
      <div id="skylightDiagLine" class="info-diag">本机状态：等待检测原生引擎…</div>
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label-row">
          <span class="ctrl-label">应用控制权限模式</span>
          <button type="button" class="info-btn" data-info="infoPermissionMode" aria-expanded="false" aria-controls="infoPermissionMode" title="查看说明">i</button>
          <span id="permModeTag" class="mini-tag ok">普通 · 默认</span>
        </span>
        <span id="permModeHint" class="ctrl-hint">普通拦截终端/系统设置/AI 应用；进阶额外放行它们；完全允许放开全部应用</span>
      </div>
      <div class="seg">
        <button type="button" class="seg-btn" data-perm-mode="standard">普通</button>
        <button type="button" class="seg-btn" data-perm-mode="elevated">进阶</button>
        <button type="button" class="seg-btn" data-perm-mode="full">完全允许</button>
      </div>
    </div>
    <div id="infoPermissionMode" class="info-drawer" hidden>
      <div><strong>普通（默认）：</strong>保持最严保护，拦截终端（Terminal / iTerm / Warp / Ghostty）、系统设置、AI 桌面客户端（Codex / ChatGPT / DeepSeek）、钥匙串/密码管理器与宿主控制面。</div>
      <div><strong>进阶（开发者）：</strong>额外允许操作 <strong>AI 桌面应用（如 Codex / ChatGPT）、终端与系统设置</strong>；仍保护密码管理器、钥匙串、系统安全授权窗口与 Antigravity 宿主自身。</div>
      <div><strong>完全允许（高权限）：</strong>放开插件层的应用黑名单与控制面限制，允许观察与操作所有 macOS 应用（macOS 系统层 TCC 与密码框保护仍由操作系统强制执行）。</div>
      <div><strong>安全保证：</strong>该设置仅限你在本面板中手动切换，AI 工具调用无法自行提权，切换即时同步到原生引擎并持久化生效。</div>
    </div>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <h2 class="card-title" style="display:flex;align-items:center;gap:6px;">
          <span>独立 Chrome 扩展连接</span>
          <button type="button" class="info-btn" data-info="infoChrome" aria-expanded="false" aria-controls="infoChrome" title="查看说明">i</button>
        </h2>
        <p class="card-desc">独立扩展直连方案，无需重启浏览器或暴露全局调试端口</p>
      </div>
      <span id="chromeBadge" class="pill"><span class="dot"></span><span id="chromeBadgeText">检测中</span></span>
    </div>
    <div id="infoChrome" class="info-drawer" hidden>
      通过 Chrome 原生 <code>Native Messaging</code>（Protocol v2）与本机安全通信：无需开 9222 全局调试端口，不打断你当前登录态与浏览窗口；任务标签页自动归入紫色后台任务组，支持穿透 6 层 Shadow DOM 与 120Hz 弯弧星喵光标。
    </div>

    <div class="path-box">
      <input id="extPathInput" class="path-input" readonly value="">
      <button id="revealExtDirBtn" type="button" class="btn soft sm">用访达打开</button>
      <button id="copyExtPathBtn" type="button" class="btn outline sm">复制目录</button>
    </div>

    <div class="btn-row">
      <button id="setupChromeHostBtn" type="button" class="btn primary sm">注册本机消息宿主</button>
      <button id="openChromeExtBtn" type="button" class="btn outline sm">在 Chrome 打开扩展管理页</button>
    </div>

    <details class="advanced">
      <summary><span>高级：可选本机 CDP 调试连接（Windows / Linux / 独立配置）</span><span>▾</span></summary>
      <div class="cdp-row">
        <input id="cdpEndpointInput" class="text-input" placeholder="例如 http://127.0.0.1:9222">
        <button id="saveCdpBtn" type="button" class="btn soft sm">应用地址</button>
      </div>
    </details>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <h2 class="card-title">macOS 原生引擎与系统权限</h2>
        <p class="card-desc">Core Animation 硬件合成浮层，按需授权即可操作原生应用</p>
      </div>
      <span id="nativeBadge" class="pill"><span class="dot"></span><span id="nativeBadgeText">检测中</span></span>
    </div>

    <div class="perm-list">
      <div class="perm-item">
        <div>
          <span class="perm-name">辅助功能 (AX)</span>
          <span id="permAxState" class="perm-state">检测中</span>
        </div>
        <button id="permAxBtn" type="button" class="btn soft sm">去授权</button>
      </div>
      <div class="perm-item">
        <div>
          <span class="perm-name">屏幕录制</span>
          <span id="permScreenState" class="perm-state">检测中</span>
        </div>
        <button id="permScreenBtn" type="button" class="btn soft sm">去授权</button>
      </div>
      <div class="perm-item">
        <div>
          <span class="perm-name">输入监控 · Esc 急停</span>
          <span id="permInputState" class="perm-state">检测中</span>
        </div>
        <button id="permInputBtn" type="button" class="btn soft sm">去授权</button>
      </div>
    </div>
  </section>
</div>
<script>window.__STARLIGHT_ASSETS__=${assetsPayload};window.__STARLIGHT_HOTSPOTS__=${metricsRaw.trim()};</script>
<script>${js}</script>
</body>
</html>
`;

const outPath = path.join(distDir, 'studio.html');
await fs.writeFile(outPath, html, 'utf8');
console.log(`Built Starlight Cursor Studio UI: ${path.relative(root, outPath)} (${Buffer.byteLength(html)} bytes)`);
