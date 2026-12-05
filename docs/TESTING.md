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

## Real-Machine Visual Continuity Verification

On macOS 14+, continuous 7-key Calculator execution (`AC → 1 → 6 → 8 → × → 3 → =`) was frame-audited across 207 consecutive active desktop frames with **207 / 207 visible frames (0 flicker frames)** and verified final output `504`.
