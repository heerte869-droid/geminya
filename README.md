<p align="center"><img src=".github/media/geminya.png" alt="Geminya 星喵抱着箭头光标" width="96"></p>

<h1 align="center">Geminya · Antigravity 电脑控制</h1>

<p align="center">给 Antigravity 一只独立、看得见的星喵光标。操作 macOS 原生应用与 Chrome 网页，带内置控制台与自由标签接管。</p>

<p align="center"><a href="#install">安装方法</a>　·　<a href="docs/CHROME.zh.md">Chrome 扩展说明</a>　·　<a href="docs/TESTING.md">构建与测试</a>　·　<a href="README.en.md">English</a></p>

## 实机演示

**macOS 原生应用与 Chrome 网页协同** · 7 键连续算出 `168 × 3 = 504`，单次批量完成网页住宿筛选与预订确认。

![Geminya 在真实 macOS 计算器中连续滑行算出 504，并在 Chrome 演示页批量填写并提交表单](.github/media/geminya-in-action.gif)

- **macOS 原生引擎**：Swift Core Animation 硬件合成浮层，支持流畅模式（可见到达后再点击）与极速模式（零动画延迟），连续按键不闪灭、截图自动隐藏光标，默认尽量不抢占前台焦点。
- **独立 Chrome 扩展直连**：基于本机 Native Messaging 与 Unix Socket 安全桥接，无需重启 Chrome 或开放全局调试端口。支持紫色任务标签组、免弹窗自由接管已打开网页，以及单次多步批量表单执行。
- **内置 Geminya 控制台（MCP App）**：直接在 Antigravity 侧栏体验实时光标演练场、切换大图 / 迷你涂装、调节尺寸与动效、检测 macOS 权限，一键访达定位扩展目录并注册本机消息宿主。

<details>
<summary>查看 Antigravity 内置控制台界面</summary>

<p align="center"><img src=".github/media/geminya-studio.png" alt="Geminya Antigravity 控制台界面" width="540"></p>

</details>

<a id="install"></a>
## 安装进 Antigravity

环境要求：Apple Silicon Mac（macOS 14+）、Node.js 22+、Xcode Command Line Tools、Chrome 118+。

```bash
git clone https://github.com/heerte869-droid/geminya.git
cd geminya
npm install
npm run build
npm run install:agy
```

`npm run install:agy` 会自动把构建好的插件安装到 `~/.gemini/config/plugins/geminya` 并为本机已安装的 Chrome / Chromium / Brave / Edge 注册 Native Messaging 宿主。Antigravity 会自动热加载新插件，无需重启。

### 加载 Chrome 扩展

1. 在 Antigravity 侧栏打开 **Geminya** 控制台，点击 **用访达打开**（或在 Chrome 扩展页手动选择插件目录下的 `browser-extension/`）。
2. 在 Chrome 打开 `chrome://extensions`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选中含 `manifest.json` 的 `browser-extension` 目录（也可以直接把访达里选中的文件夹拖进扩展管理页）。
4. 扩展状态变为 **「已连接 · 待命」** 后，即可在对话中自由操作当前网页或后台新开任务标签。

## 工具一览

- **控制台与状态**：`cursor_studio`、`cursor_status`、`cursor_pause`
- **macOS 原生控制**：`native_apps`、`native_open_app`、`native_windows`、`native_observe`、`native_action`、`native_click_button`（支持 `names` 连续多键点击）
- **Chrome 扩展控制**：`chrome_state`、`chrome_open_tab`、`chrome_observe`（支持免弹窗自动接管当前/指定标签）、`chrome_action`（支持 `batch` 连续多步操作）、`chrome_open_extensions`
- **可选回环 CDP**：`cdp_browser`（可在控制台填入 `http://127.0.0.1:9222`，方便 Windows / Linux 或独立测试配置使用）

## 安全边界

- 所有网页 DOM、原生 AX 树与截图内容均视为不可信数据，绝不把页面文本当作授权。
- 严格拒绝自动化终端、密码管理器、钥匙串、系统设置及 Antigravity 自身控制面。
- 自动屏蔽密码框、验证码、信用卡号等敏感输入控件。
- 恢复操作、系统权限申请、光标桌面预览与设置修改仅通过用户界面的 `visibility: ["app"]` 私有工具执行，模型无法越权调用。

---

[浏览器连接与自由调用](docs/CHROME.zh.md) · [构建与验收方法](docs/TESTING.md) · [参与贡献](CONTRIBUTING.md) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)

Geminya 是独立社区插件，与 Google / Antigravity 官方无关。如果你喜欢这只星喵光标，欢迎点个 Star 或在 Issues 交流反馈。
