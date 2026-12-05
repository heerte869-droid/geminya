# Contributing / 参与贡献

欢迎提交 Issue、实机测试记录和小范围 PR。

反馈问题时请尽量附上：

- 操作系统版本、Node.js 版本、Chrome 版本以及使用的模式（原生 / Chrome 扩展 / CDP）；
- 可复现步骤、期望结果与实际现象；
- 如涉及界面或光标显示问题，请附脱敏截图或错误码，切勿上传真实密码、Token 或私人网页数据。

本地开发与验证命令：

```bash
npm install
npm run build
npm run check
```

涉及 macOS 原生浮层或 Chrome 扩展行为的改动，请在 PR 中补充真实运行验收结果，而不仅仅是编译通过。
