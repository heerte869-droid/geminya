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
        <span class="ctrl-label">显示模式</span>
        <span class="ctrl-hint">陪伴模式保留落点停留；整洁模式操作后淡出</span>
      </div>
      <div class="seg">
        <button type="button" class="seg-btn" data-mode="companion">陪伴</button>
        <button type="button" class="seg-btn" data-mode="clean">整洁</button>
        <button type="button" class="seg-btn" data-mode="hidden">隐藏</button>
      </div>
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label">移动动效</span>
        <span class="ctrl-hint">流畅模式可见到达后再点击；极速模式立即执行</span>
      </div>
      <div class="seg">
        <button type="button" class="seg-btn" data-motion="fluent">流畅模式</button>
        <button type="button" class="seg-btn" data-motion="instant">极速模式</button>
      </div>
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
        <span class="ctrl-label">允许按需窗口截图</span>
        <span class="ctrl-hint">仅在观察指令显式请求时截取目标窗口，自动隐藏光标</span>
      </div>
      <label class="switch">
        <input id="screenshotsToggle" type="checkbox" checked>
        <span class="switch-track"></span>
      </label>
    </div>

    <div class="ctrl-row">
      <div class="ctrl-info">
        <span class="ctrl-label">SkyLight 后台增强路线（实验性）</span>
        <span class="ctrl-hint">尝试不切换前台窗口向支持的应用投递事件</span>
      </div>
      <label class="switch">
        <input id="skylightToggle" type="checkbox">
        <span class="switch-track"></span>
      </label>
    </div>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <h2 class="card-title">独立 Chrome 扩展连接</h2>
        <p class="card-desc">类似 Chrome 独立扩展直连方案，无需重启浏览器或暴露全局调试端口</p>
      </div>
      <span id="chromeBadge" class="pill"><span class="dot"></span><span id="chromeBadgeText">检测中</span></span>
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
