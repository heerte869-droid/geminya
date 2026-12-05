# Chrome 浏览器连接与自由调用

## 首次配置

1. 安装完插件后，在 Antigravity 侧栏打开 **Geminya** 控制台。
2. 点击 **注册本机消息宿主**（`npm run install:agy` 已默认执行过一次），系统会为已安装的 Chrome / Chromium / Brave / Edge 写入 `NativeMessagingHosts` 配置。
3. 点击 **用访达打开** 定位 `browser-extension` 目录，打开 Chrome 的 `chrome://extensions`，启用右上角 **开发者模式**，将该目录加载为已解压的扩展程序。
4. 控制台徽章显示 **「已连接 · 待命」** 即表示通道就绪。

## 两种使用方式

- **自由接管当前或任意已打开网页**：无需手动点弹窗，直接让 Antigravity 观察当前网页（`chrome_observe`）或先通过 `chrome_state` 列出全部普通网页标签后切入指定 `tabId`。
- **后台独立任务标签组**：调用 `chrome_open_tab` 时会在紫色 **「星光指针」** 分组中打开新标签，默认不打断你当前正在浏览的页面。
- **随时断开**：点击浏览器工具栏的 Geminya 图标可一键 **停止共享**，或在扩展图标右键菜单选择停止；Antigravity 侧栏控制台也提供全局 **紧急停止**。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `activeTab`、`tabs`、`scripting` | 列出普通 HTTP(S) 标签页，在接管页内观察控件、执行操作并绘制隔离层光标。 |
| `nativeMessaging` | 通过本机 Unix Socket 与 Antigravity MCP 服务通信，不监听任何公网端口。 |
| `storage`、`tabGroups` | 保存弹窗内光标快捷偏好并管理后台任务标签组。 |
| `contextMenus` | 扩展图标右键菜单中的「停止共享」。 |
| `http://*/*`、`https://*/*` | 支持在用户发起任务时直接打开或接管任意普通网页，密码框与控制面仍严格屏蔽。 |

## 可选本机 CDP 调试连接（Windows / Linux / 独立配置）

如希望通过 Chrome DevTools Protocol 连接独立测试配置，可在启动 Chrome 时指定回环调试端口：

```bash
# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.cache/geminya-chrome"
```

然后在 Geminya 控制台底部展开 **高级：可选本机 CDP 调试连接**，填入 `http://127.0.0.1:9222` 即可使用 `cdp_browser`。
