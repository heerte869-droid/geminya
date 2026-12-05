# Build & Verification / 构建与测试

## Build from Source

```bash
npm install
npm run build:native     # Compile & ad-hoc sign Starlight Cursor.app + Fixture + run Swift --self-test
npm run build:ui         # Bundle self-contained MCP App dist/studio.html
npm run build:extension  # Package dist/Antigravity-Starlight-Chrome-Extension.zip
```

Or run all three steps together:

```bash
npm run build
```

## Automated Checks

```bash
npm run check
```

The suite verifies:

- **Native Swift self-test** (341 assertions): Core Animation glide math, display layout coordinate transforms, occlusion admission, cursor configuration, and interruption safety.
- **Live NativeClient IPC**: Spawns the compiled helper, checks protocol handshake, overlay configuration, artwork variant switching, motion toggle, and clean shutdown.
- **Real Headless Chrome**: Runs `browser-extension/cursor-layer.js` and `browser-extension/page.js` against a live local page (observe, secret password exclusion, fill, selectOption, setChecked, click arrival, post-redraw retention, screenshot capture-hide) and verifies `dist/studio.html` renders with zero page errors.
- **Native Messaging Bridge**: Spawns real `scripts/browser-host.mjs` processes on both `page` and `--tasks` channels, checks 0600 permissions, rejects invalid keys, and verifies request/reply framing & busy refusal.
- **MCP Server End-to-End**: Connects over stdio with `@modelcontextprotocol/sdk`, validates `ui://starlight-cursor/studio.html`, verifies `visibility: ["app"]` isolation on all 9 `ui_*` tools, tests pause/resume, and asserts terminal & control-plane denials.
- **Optimization & Free-Calling Checks**: Compact native snapshot alias resolution, overlay dirty-check, multi-button batching, and Chrome auto-attach.
- **Shadow DOM, Web Components & Live Websites**: Verifies 3-level nested Shadow DOM discovery & `composed: true` pointer/input dispatch (Colab / Lit / Material Web style), sticky-header-safe scrolling, label-overlaid custom checkboxes, in-viewport prioritization over 240 off-screen links, page-level `Escape` without `ref`, and live public websites (GitHub & interactive form POST verification).
- **Protocol v2 & Disconnect Resilience**: Exercises real `browser-extension/worker.js` + `scripts/browser-host.mjs` + `ExtensionBridge` over Native Messaging framing, verifying protocol v2 `ping` handshake, stale-extension reload diagnostics, no redundant `attachTab`, `selectTaskTab` window activation, launcher-backed `closeTaskTab` while page ports are down, and automatic re-attach recovery.

## Real-Machine Visual Continuity & Multi-App Verification

On macOS 14+, verified end-to-end across real desktop apps:

- **Calculator**: Continuous 7-key (`168 × 3 = 504`, **207 / 207 visible frames, 0 flicker**) and 8-key (`2026 + 42 = 2068`, **2.2s**) execution, plus window-bounded ScreenCaptureKit PNG capture and bilingual Vision OCR (~234–553 ms warm).
- **TextEdit**: Real window discovery, screenshot capture, background `AXValue` `setValue`, `selectText` range verification, and `type` replacement.
- **Finder**: Deep AX tree observation (124 controls, `truncated: false`).
