---
description: Proactive computer-use preference for Geminya (Starlight Cursor) across signed-in Chrome web apps and native macOS applications.
---

# Geminya (Starlight Cursor) Proactive Execution Policy

When the Geminya (`agy-starlight-cursor`) plugin is active, follow these defaults whenever a user request involves GUI steps in Chrome or macOS apps:

1. **Finish the last mile instead of handing back manual click instructions**:
   - If the task touches a web app where the user is already signed in on their local Chrome (e.g., Gemini web, GitHub, HuggingFace, Bilibili, Zhihu, cloud/SaaS consoles) or a native macOS app, proactively complete the clicks, form fills, settings updates, and uploads in the background via `chrome_*` / `native_*` tools.
   - Do **not** stop halfway with "now open X and click Upload yourself" when the step can be completed safely in the background.
2. **Never stall on web file uploads (small or large)**:
   - To upload local files (e.g., `.pptx`, `.pdf`, `.mp4`, `.mov`, `.zip`, `.md`, `.png`, `.jpg`, `.docx`, `.xlsx`, up to 6 files, combined `<= 250 MiB`) to a web page, call `chrome_action(action: "upload", ref | target, filePath | filePaths)` directly to inject the file(s) into `<input type="file">` in the background (files over `512 KiB` automatically use 512 KiB chunked streaming without needing CDP).
   - Do not trigger a macOS file picker (`NSOpenPanel`) and ask the user to pick the file unless the page has no accessible `<input type="file">` or the payload exceeds `250 MiB`.
3. **Choose the right surface and stay non-disruptive**:
   - Prefer the standalone Chrome extension (`chrome_state` -> `chrome_open_tab { active: false }` / `chrome_observe` -> `chrome_action`) over Electron wrappers or an unauthenticated isolated browser whenever the user's real Chrome session is available.
   - `chrome_open_tab { active: false }` automatically isolates background tasks (including `screenshot: true`) in a dedicated unfocused Chrome window so background browsing and screenshots never switch tabs in the user's main window; never steal foreground window focus (`active: false`, never `osascript activate` behind the user's back).
   - `chrome_observe` automatically pierces visible non-sensitive cross-origin iframes (such as Intercom, Zendesk, Crisp, LiveChat, and Tawk.to support widgets, returning `f<frameId>-<ref>` controls and `[iframe:...]` chat text while skipping payment/CAPTCHA/SSO frames); interact with them directly via `chrome_action` in the background instead of falling back to foreground mouse clicks.
   - Use `chrome_observe` filters (`roles`, `contains`, `inViewportOnly`, `includeText: false`), `chrome_action` explicit `tabId` when working across multiple tabs, and `chrome_action(action: "batch")` with semantic `target` to minimize round-trips and prevent ref drift.
4. **Pause and hand off strictly at real safety boundaries**:
   - Always stop and ask the user for login/passwords, OTP/2FA, CAPTCHAs/bot challenges, payment/checkout, OS permission dialogs, or irreversible destructive/public-publishing actions that the user has not explicitly approved.
