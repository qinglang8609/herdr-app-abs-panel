# HerdrFloat 源码

`../app/HerdrFloat.app` 的源码。改完在 `app-src/` 下跑 `./build.sh`，生成 `dist/HerdrFloat.app`，再同步到 `../app/HerdrFloat.app` 并重签。

- `Sources/Logic.swift`：herdr/hc JSON、pi 会话与问卷解析、答题按键序列、自检。
- `Sources/Shared.swift`：进程调用、Backend、完成气泡原生视图。
- `Sources/PetMain.swift`：常驻桌宠进程（不链接 WebKit，含状态轮询、星绫动画、原生完成气泡、拉起/关闭对话进程）。
- `Sources/DialogMain.swift`：按需对话进程（WKWebView，关闭即退出释放 WebKit）。
- `Resources/pet/`：星绫 12 帧 256px PNG。
- `Resources/ui.html`、`style.css`、`app.js`：对话窗口界面（Markdown、问卷、工作区浮层）。
- `Resources/parse_session.js`：远程会话解析脚本。
