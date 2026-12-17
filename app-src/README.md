# HerdrFloat 源码

`../app/HerdrFloat.app` 的源码。改完在 `app-src/` 下跑 `./build.sh`，生成 `dist/HerdrFloat.app`，再同步到 `../app/HerdrFloat.app` 并重签。

- `Sources/Logic.swift`：herdr/hc JSON、pi 会话与问卷解析、答题按键序列、自检。
- `Sources/main.swift`：桌面宠物/对话窗口/完成气泡/轮询/发送/hc 调用。
- `Resources/pet/`：星绫 12 帧 256px PNG。
- `Resources/ui.html`、`style.css`、`app.js`：对话窗口界面（Markdown、问卷、工作区浮层）。
- `Resources/parse_session.js`：远程会话解析脚本。
