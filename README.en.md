<p align="center"><img src=".github/media/geminya.png" width="96" alt="Geminya logo"></p>

<h1 align="center">Geminya · Computer Use for Antigravity</h1>

<p align="center">An independent, visible catgirl AI cursor for Antigravity: native macOS Core Animation overlay + standalone Chrome extension + built-in MCP App Studio.</p>

<p align="center"><a href="#install">Install</a> · <a href="docs/CHROME.zh.md">Chrome Extension</a> · <a href="docs/TESTING.md">Build &amp; Test</a> · <a href="README.md">中文</a></p>

![Geminya calculates 168 × 3 = 504 on macOS Calculator and completes a multi-step booking form in Chrome](.github/media/geminya-in-action.gif)

## Highlights

- **Native macOS Engine**: Swift Core Animation hardware-composited click-through overlay with calibrated 2D pointer hotspots, fluent (arrive-before-click) and instant motion modes, automatic hide during screenshots, and continuous multi-button sequences (`native_click_button` with `names`).
- **Standalone Chrome Extension**: Connects over local Native Messaging + Unix domain sockets (no browser restarts or open debug ports required). Supports isolated `popover="manual"` top-layer rendering, purple task tab groups, free-calling auto-attach to open tabs, and single-round-trip `batch` DOM actions.
- **Built-in Geminya Studio (MCP App)**: Open directly inside Antigravity's side pane or sidebar for a live interactive cursor playground, artwork/size/motion controls, macOS permission checks, and one-click Finder reveal & Chrome host registration.
- **Optional Loopback CDP**: Configure an explicit `http://127.0.0.1:9222` endpoint in Studio for Chromium testing on macOS, Windows, or Linux.

<a id="install"></a>
## Install

Requires Apple Silicon Mac (macOS 14+), Node.js 22+, Xcode Command Line Tools, and Chrome 118+.

```bash
git clone https://github.com/heerte869-droid/geminya.git
cd geminya
npm install
npm run build
npm run install:agy
```

Then load the unpacked extension from `browser-extension/` in `chrome://extensions` (with Developer Mode enabled). Antigravity discovers the plugin automatically without restarting.

## Safety

- Denies terminals, password managers, OS security dialogs, and Antigravity's own control plane.
- Omits password, OTP, and payment fields from observations and refuses pointer/keyboard dispatch when protected dialogs cover a target.
- User-only actions (resume, OS permission prompts, settings updates, desktop preview) are isolated via MCP App `visibility: ["app"]` and hidden from the model.

[Build & Verification](docs/TESTING.md) · [Contribute](CONTRIBUTING.md) · [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)

Independent community project, not affiliated with Google.
