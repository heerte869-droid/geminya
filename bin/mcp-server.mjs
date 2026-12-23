#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { StarlightCoordinator } from '../lib/coordinator.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STUDIO_URI = 'ui://starlight-cursor/studio.html';
const STUDIO_MIME = 'text/html;profile=mcp-app';

function parseArgs(argv) {
  let dataDir;
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length);
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const coordinator = new StarlightCoordinator({
  dataDir,
  workspace: process.cwd(),
});

function okJson(data, image) {
  const clean = image ? stripImage(data) : data;
  const content = [{ type: 'text', text: JSON.stringify(clean) }];
  if (image?.base64) {
    content.push({
      type: 'image',
      data: image.base64,
      mimeType: image.mediaType || 'image/png',
    });
  }
  return { content, structuredContent: clean };
}

function stripImage(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripImage);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'image' && v && typeof v === 'object' && typeof v.base64 === 'string') {
      const { base64: _drop, ...meta } = v;
      out[k] = { ...meta, attached: true };
    } else if (v && typeof v === 'object') {
      out[k] = stripImage(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function errResult(error) {
  const code = typeof error?.code === 'string' ? error.code : 'operation_failed';
  const message = error?.message || 'Operation failed';
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            error: code,
            message,
            ...(error?.details ? { details: error.details } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };
const STUDIO_META = {
  ui: { resourceUri: STUDIO_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Geminya' },
      { type: 'global', title: 'Geminya' },
    ],
  },
};

export const TOOLS = [
  {
    name: 'cursor_studio',
    title: '星光指针控制台',
    description:
      'Open the interactive Starlight Cursor Studio panel in Antigravity to preview Gemini酱 cursor, customize size/variant/mode/motion, inspect macOS permissions, and connect the standalone Chrome extension.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: STUDIO_META,
  },
  {
    name: 'cursor_status',
    title: '星光指针状态',
    description:
      'Return privacy-safe status of Starlight Cursor: macOS native helper readiness & permissions, standalone Chrome extension connection state, optional CDP state, and current cursor appearance settings.',
    inputSchema: {
      type: 'object',
      properties: {
        probeNative: {
          type: 'boolean',
          description: 'Query live macOS helper status & permissions if built (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cursor_pause',
    title: '暂停星光指针',
    description:
      'Immediately pause all native macOS and browser automation, hide overlays, and invalidate cached snapshots.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'native_apps',
    title: '查找 macOS 应用',
    description:
      'List running macOS applications (when query is omitted) or search installed macOS applications by name/query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search term for installed macOS apps.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'native_open_app',
    title: '后台启动 macOS 应用',
    description: 'Launch an installed macOS application by its exact bundleId.',
    inputSchema: {
      type: 'object',
      required: ['bundleId'],
      properties: {
        bundleId: { type: 'string', description: 'Exact macOS bundle identifier (e.g. com.apple.calculator).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'native_windows',
    title: '列出应用窗口',
    description: 'List windows of a running macOS application (windowId, title, frame).',
    inputSchema: {
      type: 'object',
      required: ['bundleId'],
      properties: {
        bundleId: { type: 'string', description: 'Exact macOS bundle identifier.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'native_observe',
    title: '观察 macOS 窗口控件',
    description:
      'Observe the Accessibility tree of a macOS application window with opaque elementRefs, roles, titles, values, frames, and optional window-bounded screenshot/OCR. Pass `interactiveOnly: true` or `roles` (e.g. ["AXTextArea","AXButton"]) to keep Electron/web snapshots tiny while still performing full-tree security scanning. Snapshots expire after 120 seconds.',
    inputSchema: {
      type: 'object',
      required: ['bundleId'],
      properties: {
        bundleId: { type: 'string' },
        windowId: { type: 'number' },
        screenshot: { type: 'boolean', description: 'Capture a window-bounded PNG screenshot (hides cursor automatically).' },
        ocr: { type: 'boolean', description: 'Run Vision OCR on the observed window.' },
        maxNodes: { type: 'number' },
        maxDepth: { type: 'number' },
        interactiveOnly: {
          type: 'boolean',
          description:
            'Filter returned tree to visible interactive controls (buttons, inputs, links, tabs, menus, rows; drops unlabeled AXGroup wrappers and 1px scroll-clipped offscreen ghosts) plus AXWindow.',
        },
        roles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allowlist of AX roles to return (e.g. ["AXTextArea", "AXButton"]).',
        },
        contains: {
          type: 'string',
          description: 'Optional case-insensitive substring filter across title/desc/placeholder/value for surgical lookups.',
        },
        compact: {
          type: 'boolean',
          description:
            'When true, returns a minimal flat `elements` tuple array ([ref, role, label, frame, valuePreview]) omitting empty fields and verbose metadata to cut token usage by ~80% on large Electron windows. Allowed even while paused (read-only).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'native_action',
    title: '操作 macOS 原生控件',
    description:
      'Perform one verified macOS action (or a `batch` of up to 20 sequential steps) against an observed snapshotId, animating the Gemini酱 Core Animation cursor smoothly across targets.',
    inputSchema: {
      type: 'object',
      required: ['bundleId', 'snapshotId', 'action'],
      properties: {
        bundleId: { type: 'string' },
        snapshotId: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'click',
            'doubleClick',
            'rightClick',
            'type',
            'setValue',
            'press',
            'scroll',
            'drag',
            'selectText',
            'axAction',
            'wait',
            'batch',
          ],
        },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description:
            'When action="batch", up to 20 ordered native steps chaining fresh snapshots automatically. Any step (including steps >= 1) may use semantic `target` ({role, title, desc, contains, index}) resolved against the fresh post-step snapshot, or coordinates/keyboard/scroll/wait.',
          items: {
            type: 'object',
            required: ['action'],
            properties: {
              action: {
                type: 'string',
                enum: [
                  'click',
                  'doubleClick',
                  'rightClick',
                  'type',
                  'setValue',
                  'press',
                  'scroll',
                  'drag',
                  'selectText',
                  'axAction',
                  'wait',
                ],
              },
              elementRef: { type: 'string' },
              target: {
                type: 'object',
                description: 'Semantic control selector resolved against the fresh snapshot (eliminates nXXX drift in streaming UIs).',
                properties: {
                  role: { type: 'string' },
                  title: { type: 'string' },
                  desc: { type: 'string' },
                  contains: { type: 'string' },
                  index: { type: 'number', description: 'Optional 0-based match index when multiple controls match.' },
                },
                additionalProperties: false,
              },
              x: { type: 'number' },
              y: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              relative: { type: 'boolean' },
              text: { type: 'string' },
              value: { type: 'string' },
              key: { type: 'string' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              count: { type: 'number' },
              axAction: { type: 'string' },
              mode: { type: 'string', enum: ['preserve', 'foreground'] },
            },
            additionalProperties: false,
          },
        },
        elementRef: { type: 'string' },
        target: {
          type: 'object',
          description: 'Semantic control selector ({role, title, desc, contains, index}) resolved against the snapshot.',
          properties: {
            role: { type: 'string' },
            title: { type: 'string' },
            desc: { type: 'string' },
            contains: { type: 'string' },
            index: { type: 'number', description: 'Optional 0-based match index when multiple controls match.' },
          },
          additionalProperties: false,
        },
        assertTarget: {
          type: 'object',
          description:
            'Optional precondition guard verified against the target window snapshot before dispatching step 0 (e.g. {role: "AXPopUpButton", title: "Session Name"}). Aborts with assertion_failed before any input if unmatched, preventing cross-session mis-sends in Electron apps.',
          properties: {
            role: { type: 'string' },
            title: { type: 'string' },
            desc: { type: 'string' },
            contains: { type: 'string' },
            index: { type: 'number', description: 'Optional 0-based match index.' },
          },
          additionalProperties: false,
        },
        interactiveOnly: {
          type: 'boolean',
          description: 'Filter returned post-action snapshot tree to interactive controls.',
        },
        roles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allowlist of AX roles for the returned post-action snapshot.',
        },
        compact: {
          type: 'boolean',
          description: 'When true, returns the post-action snapshot in compact flat tuple format (`elements`).',
        },
        x: { type: 'number' },
        y: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        relative: { type: 'boolean', description: 'If true, x/y/toX/toY are 0..999 normalized window coordinates.' },
        text: { type: 'string' },
        value: { type: 'string' },
        key: { type: 'string' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'number' },
        axAction: { type: 'string' },
        mode: { type: 'string', enum: ['preserve', 'foreground'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'native_click_button',
    title: '按名称点击原生按钮',
    description:
      'Observe the target macOS window, match unique enabled button(s) by exact title/description, move the Gemini酱 cursor smoothly across them, click, and return the compact updated snapshot. Pass `names` for fast multi-button sequences in one call.',
    inputSchema: {
      type: 'object',
      required: ['bundleId'],
      properties: {
        bundleId: { type: 'string' },
        name: { type: 'string', description: 'Exact accessible title or description of a single button.' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered sequence of up to 16 button names to click continuously in one call.',
        },
        windowId: { type: 'number' },
        maxDepth: { type: 'number', description: 'Optional AX traversal depth (default 56, max 64; covers deep Electron webviews).' },
        interactiveOnly: { type: 'boolean', description: 'Filter returned post-click snapshot to interactive controls.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chrome_state',
    title: 'Chrome 扩展连接状态',
    description:
      'Check standalone Chrome extension connection state, currently shared/task tab metadata, and task tabs list.',
    inputSchema: {
      type: 'object',
      properties: {
        includeTabs: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chrome_open_tab',
    title: '后台打开 Chrome 任务标签',
    description:
      'Open an HTTP(S) URL in an isolated background Chrome task window (focused=false) so background navigation and screenshots NEVER disturb or switch the user active tab in their main Chrome window (set active=true only if user asks to view it immediately).',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        active: { type: 'boolean' },
        taskTitle: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chrome_observe',
    title: '观察 Chrome 网页控件',
    description:
      'Observe the interactive DOM/Accessibility tree across the top-level document AND visible non-sensitive cross-origin iframes (e.g., Intercom/Zendesk/Crisp live-support chat widgets, prefixed `f<frameId>-<ref>`, while automatically skipping payment/CAPTCHA/SSO frames), plus optional viewport screenshot. Automatically attaches to the active Chrome tab (or the specified `tabId`) without requiring manual popup sharing.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'string',
          description: 'Optional open Chrome tabId from chrome_state.openTabs to switch and observe directly.',
        },
        screenshot: {
          type: 'boolean',
          description: 'Capture a viewport PNG screenshot (active tab only unless activate=true; hides cursor automatically).',
        },
        activate: {
          type: 'boolean',
          description: 'If true with screenshot=true, briefly activate a background task tab so captureVisibleTab succeeds.',
        },
        roles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allowlist of DOM roles to return (e.g. ["button", "textbox", "link"]).',
        },
        contains: {
          type: 'string',
          description: 'Optional case-insensitive substring filter across title/value/href for compact surgical lookups.',
        },
        inViewportOnly: {
          type: 'boolean',
          description: 'If true, only return controls currently intersecting the visible viewport.',
        },
        includeText: {
          type: 'boolean',
          description: 'Include extracted page text excerpt (default true; pass false for compact control-only snapshots).',
        },
        maxElements: {
          type: 'number',
          description: 'Optional maximum number of tree controls to return (1..300).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chrome_action',
    title: '操作 Chrome 网页',
    description:
      'Execute verified DOM or tab action(s) on the connected Chrome tab with the Gemini酱 animated in-page cursor. Supports semantic `target` ({role, title, contains, index}) on single actions and `batch` steps so clicks stay accurate even when prior steps scroll or re-index refs.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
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
            'back',
            'forward',
            'reload',
            'play',
            'pauseVideo',
            'openLinkTab',
            'listTaskTabs',
            'selectTaskTab',
            'closeTaskTab',
            'listAllTabs',
            'attachTab',
            'upload',
            'reloadExtension',
            'wait',
            'batch',
          ],
        },
        snapshotId: { type: 'string' },
        ref: { type: 'string' },
        target: {
          type: 'object',
          description: 'Semantic DOM control selector ({role, title, contains, index}) resolved against the live snapshot.',
          properties: {
            role: { type: 'string' },
            title: { type: 'string' },
            contains: { type: 'string' },
            index: { type: 'number', description: 'Optional 0-based match index when multiple controls match.' },
          },
          additionalProperties: false,
        },
        text: { type: 'string' },
        key: { type: 'string' },
        checked: { type: 'boolean' },
        labels: { type: 'array', items: { type: 'string' } },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        url: { type: 'string' },
        tabId: {
          type: 'string',
          description: 'Optional target Chrome tabId to ensure the action routes to the exact intended tab when multiple background tabs exist.',
        },
        targetTabId: { type: 'string' },
        focus: {
          type: 'boolean',
          description: 'For selectTaskTab: whether to focus/activate the tab in Chrome (default false to avoid stealing foreground focus).',
        },
        muted: { type: 'boolean' },
        filePath: {
          type: 'string',
          description:
            'For action="upload": local file path (up to 250 MiB; automatically chunk-streamed in 512 KiB frames for large files such as PPTX/PDF/MP4/MOV/ZIP/images) injected into the target <input type="file"> in pure background without OS file pickers or CDP.',
        },
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'For action="upload": up to 6 local file paths (combined <= 250 MiB, auto chunk-streamed when > 512 KiB) injected together into a multi-file <input type="file">.',
        },
        roles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional role filter for the returned post-action snapshot.',
        },
        contains: {
          type: 'string',
          description: 'Optional substring filter for the returned post-action snapshot.',
        },
        inViewportOnly: {
          type: 'boolean',
          description: 'Filter returned post-action snapshot controls to the visible viewport.',
        },
        includeText: {
          type: 'boolean',
          description: 'Include extracted page text in the returned post-action snapshot (default true; pass false for compact output).',
        },
        maxElements: {
          type: 'number',
          description: 'Optional max controls in the returned post-action snapshot (1..300).',
        },
        steps: {
          type: 'array',
          description: 'Ordered DOM steps for action="batch" (up to 12 steps, including action="wait" and semantic `target`).',
          items: {
            type: 'object',
            required: ['action'],
            properties: {
              action: { type: 'string' },
              ref: { type: 'string' },
              target: {
                type: 'object',
                description: 'Semantic selector resolved against the fresh post-step snapshot (eliminates ref drift after scroll/DOM updates).',
                properties: {
                  role: { type: 'string' },
                  title: { type: 'string' },
                  contains: { type: 'string' },
                  index: { type: 'number', description: 'Optional 0-based match index.' },
                },
                additionalProperties: false,
              },
              text: { type: 'string' },
              key: { type: 'string' },
              checked: { type: 'boolean' },
              labels: { type: 'array', items: { type: 'string' } },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number' },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chrome_open_extensions',
    title: '打开 Chrome 扩展管理页',
    description: 'Open chrome://extensions/ in a background tab in a connected Chrome profile.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cdp_browser',
    title: '本机 CDP 浏览器操作',
    description:
      'Optional loopback CDP browser control (tabs, open, observe, action) when user configured a local debugging endpoint in Studio (e.g. http://127.0.0.1:9222).',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['tabs', 'open', 'observe', 'action'] },
        tabId: { type: 'string' },
        contextTabId: { type: 'string' },
        snapshotId: { type: 'string' },
        action: { type: 'string' },
        ref: { type: 'string' },
        url: { type: 'string' },
        text: { type: 'string' },
        value: { type: 'string' },
        label: { type: 'string' },
        key: { type: 'string' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        relative: { type: 'boolean' },
        files: { type: 'array', items: { type: 'string' } },
        screenshot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },

  // ---- App-only UI tools (hidden from model, callable only by Starlight Studio UI) ----
  {
    name: 'ui_get_state',
    description: 'App-only: fetch full live Studio state.',
    inputSchema: {
      type: 'object',
      properties: { probeNative: { type: 'boolean' } },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_update_settings',
    description: 'App-only: update Starlight Cursor configuration.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        mode: { type: 'string', enum: ['auto', 'preserve', 'foreground'] },
        permissionMode: { type: 'string', enum: ['standard', 'elevated', 'full'] },
        screenshots: { type: 'boolean' },
        privateSkyLight: { type: 'boolean' },
        browserEndpoint: { type: 'string' },
        overlayMode: { type: 'string', enum: ['companion', 'clean', 'hidden'] },
        cursorVariant: { type: 'string', enum: ['large', 'mini'] },
        cursorSize: { type: 'number' },
        cursorHoldMs: { type: 'number' },
        reducedMotion: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_preview_cursor',
    description: 'App-only: show 2-second macOS desktop cursor preview.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_pause',
    description: 'App-only: pause computer control.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_resume',
    description: 'App-only: user-initiated resume of computer control.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_request_permission',
    description: 'App-only: trigger OS permission prompt for accessibility, screenCapture, or inputMonitoring.',
    inputSchema: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['accessibility', 'screenCapture', 'inputMonitoring'] },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_setup_chrome_host',
    description: 'App-only: register Chrome Native Messaging host for installed Chromium browsers.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_reveal_extension_dir',
    description: 'App-only: reveal the standalone Chrome extension directory in Finder/file manager.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_open_chrome_extensions',
    description: 'App-only: open chrome://extensions in a connected Chrome profile.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
];

const SERVER_INSTRUCTIONS = [
  'Geminya (Starlight Cursor) controls the user\'s signed-in Chrome browser tabs and native macOS apps in the background without stealing foreground focus.',
  'When a task involves GUI steps on signed-in web apps (clicking, configuring, filling forms, uploading local files, replying) or macOS desktop apps, proactively complete those steps with chrome_* / native_* tools instead of stopping to write manual click instructions.',
  'For web file uploads, use chrome_action(action="upload", ref|target, filePath|filePaths) to inject up to 6 local files (up to 250 MiB total, including large PPTX/PDF/MP4/MOV/ZIP files via automatic 512 KiB chunk streaming) directly into <input type="file"> in the background rather than stopping at an OS file picker.',
  'Use chrome_observe filters (roles, contains, inViewportOnly, includeText=false), native_observe(compact=true, interactiveOnly=true), and native_action(assertTarget=...) for fast, drift-free, cross-session-safe execution. Read-only native_observe remains available even when paused. Always keep active=false unless the user explicitly asks to focus a tab.',
  'Pause and hand off to the user only for passwords/login, OTP/2FA, CAPTCHAs, payments, OS security prompts, or unapproved irreversible actions.',
].join(' ');

export function createMcpServer(coord = coordinator) {
  const server = new Server(
    { name: 'agy-starlight-cursor', version: '1.1.0' },
    {
      capabilities: { tools: {}, resources: {} },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: STUDIO_URI,
        name: 'Starlight Cursor Studio',
        description: 'Interactive control panel & live cursor playground for Starlight Cursor.',
        mimeType: STUDIO_MIME,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== STUDIO_URI) {
      throw new Error(`Unknown resource: ${req.params.uri}`);
    }
    const htmlPath = process.env.STARLIGHT_STUDIO_HTML || path.join(PLUGIN_ROOT, 'dist', 'studio.html');
    const html = await fs.readFile(htmlPath, 'utf8');
    return {
      contents: [
        {
          uri: STUDIO_URI,
          mimeType: STUDIO_MIME,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    const args = req.params.arguments || {};
    const signal = extra?.signal;

    try {
      switch (name) {
        case 'cursor_studio': {
          const st = await coord.status({ probeNative: true, signal });
          return okJson(st);
        }
        case 'cursor_status': {
          const st = await coord.status({
            probeNative: args.probeNative !== false,
            signal,
          });
          return okJson(st);
        }
        case 'cursor_pause':
          return okJson(await coord.modelPause());

        case 'native_apps':
          return okJson(await coord.nativeApps({ query: args.query, signal }));
        case 'native_open_app':
          return okJson(await coord.nativeOpenApp({ bundleId: args.bundleId, signal }));
        case 'native_windows':
          return okJson(await coord.nativeWindows({ bundleId: args.bundleId, signal }));
        case 'native_observe': {
          const snap = await coord.nativeObserve({ ...args, signal });
          return okJson(snap, snap?.image);
        }
        case 'native_action':
          return okJson(await coord.nativeAction(args, { signal }));
        case 'native_click_button':
          return okJson(await coord.nativeClickButton({ ...args, signal }));

        case 'chrome_state':
          return okJson(await coord.chromeState({ includeTabs: args.includeTabs !== false, signal }));
        case 'chrome_open_tab':
          return okJson(await coord.chromeOpenTab({ ...args, signal }));
        case 'chrome_observe': {
          const res = await coord.chromeObserve({
            screenshot: args.screenshot === true,
            tabId: args.tabId,
            activate: args.activate === true,
            roles: args.roles,
            contains: args.contains,
            inViewportOnly: args.inViewportOnly === true,
            includeText: args.includeText !== false,
            maxElements: args.maxElements,
            signal,
          });
          return okJson(res, res?.snapshot?.image);
        }
        case 'chrome_action':
          return okJson(await coord.chromeAction(args, { signal }));
        case 'chrome_open_extensions':
          return okJson(await coord.chromeOpenExtensions({ signal }));

        case 'cdp_browser': {
          const res = await coord.cdpBrowser(args, { signal });
          return okJson(res, res?.image);
        }

        // App-only Studio tools
        case 'ui_get_state':
          return okJson(await coord.status({ probeNative: args.probeNative !== false, signal }));
        case 'ui_update_settings':
          return okJson(await coord.uiUpdateSettings(args));
        case 'ui_preview_cursor':
          return okJson(await coord.uiPreviewCursor());
        case 'ui_pause':
          return okJson(await coord.uiPause(true));
        case 'ui_resume':
          return okJson(await coord.uiResume());
        case 'ui_request_permission':
          return okJson(await coord.uiRequestPermission(args.kind));
        case 'ui_setup_chrome_host':
          return okJson(await coord.uiSetupChromeHost());
        case 'ui_reveal_extension_dir':
          return okJson(await coord.uiRevealExtensionDir());
        case 'ui_open_chrome_extensions':
          return okJson(await coord.chromeOpenExtensions({ signal }));

        default:
          return errResult({ code: 'unknown_tool', message: `Unknown tool: ${name}` });
      }
    } catch (error) {
      return errResult(error);
    }
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('mcp-server.mjs')) {
  await coordinator.init();
  const server = createMcpServer(coordinator);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await coordinator.dispose();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
