// 真实 WebKit 内核探针：加载浮窗自己的 ui.html，按「流式 → 停下 → 正式回复到达」的顺序驱动页面，
// 每 10 毫秒记录回复条数、回复位置和过程组高度，断言一轮结束时的表现。
// jsdom 没有排版，量不了这些；这个脚本补上那一块。运行时会短暂弹出一个小窗口（约 3 秒）。
// 用法：swift tests/webkit_probe.swift [<Resources 目录>]   （默认用 dist/HerdrFloat.app 里的）
import AppKit
import WebKit

let resources = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("dist/HerdrFloat.app/Contents/Resources").path
let resourcesURL = URL(fileURLWithPath: resources)

final class Probe: NSObject, WKNavigationDelegate {
    var win: NSWindow!
    var web: WKWebView!
    var ticks = 0
    var started = false

    func run() {
        let screen = NSScreen.main!.visibleFrame
        win = NSWindow(contentRect: NSRect(x: screen.maxX - 440, y: screen.minY + 20, width: 420, height: 520),
                       styleMask: [.borderless], backing: .buffered, defer: false)
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 520))
        web.navigationDelegate = self
        win.contentView = web
        // 必须真的在最前面：被别的窗口挡住时系统会放慢页面定时器，采样会忽快忽慢。
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
        web.loadFileURL(resourcesURL.appendingPathComponent("ui.html"), allowingReadAccessTo: resourcesURL)
        Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in self?.tick() }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { tick() }

    func tick() {
        ticks += 1
        if started { return }
        if ticks > 50 { print("探针失败：页面没有加载好"); exit(2) }
        web.evaluateJavaScript("typeof window.applyState === 'function'") { [weak self] value, _ in
            guard let ok = value as? Bool, ok else { return }
            self?.started = true
            // 等界面展开动画走完再开始，否则第一次采样会量到还没展开的布局。
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                self?.web.evaluateJavaScript(Probe.scenario) { _, err in
                    if let err = err { print("探针失败：脚本错误 \(err.localizedDescription)"); exit(3) }
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { self?.collect() }
        }
    }

    func collect() {
        web.evaluateJavaScript("JSON.stringify(window.__probe)") { [weak self] value, _ in
            guard let json = value as? String, let data = json.data(using: .utf8),
                  let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
                print("探针失败：没有取到数据"); exit(2)
            }
            var failures: [String] = []
            func number(_ row: [String: Any], _ key: String) -> Double { (row[key] as? NSNumber)?.doubleValue ?? -1 }
            func string(_ row: [String: Any], _ key: String) -> String { row[key] as? String ?? "" }
            let streaming = rows.first { string($0, "tag") == "流式中" }
            let arrived0 = rows.first { string($0, "tag") == "正式到达" } ?? [:]
            // 停下后的头 300 毫秒页面可能还没重绘完（窗口不在最前面时定时器会被系统放慢），
            // 正式回复到达之后文字本来就会变：这两段不参与「回复没变」的判断。
            let arrived = rows.first { string($0, "tag") == "正式到达" }
            let settled = rows.filter { string($0, "tag") == "停下后" && number($0, "t") >= 2000 }
            guard let streaming = streaming, let arrived = arrived else { print("探针失败：采样不全"); exit(2) }
            let afterStop = rows.filter { string($0, "tag") == "停下后" && number($0, "t") >= number(streaming, "t") + 300 && number($0, "t") < number(arrived0, "t") - 30 }
            let replies = number(streaming, "replies")
            let startHeight = number(streaming, "bodyH")
            let top = number(streaming, "top")
            if startHeight < 100 { failures.append("流式中过程组应该是展开的（高度 \(startHeight)）") }
            if afterStop.contains(where: { number($0, "replies") != replies || string($0, "text") != string(streaming, "text") }) {
                failures.append("停下后到正式回复到达之前，回复消失或变了")
            }
            if afterStop.contains(where: { number($0, "cursor") > 0 }) { failures.append("停下后光标应该消失") }
            // 收起过程本身从停下那一刻开始看，不能跳过头 300 毫秒。
            let collapsing = rows.filter { string($0, "tag") == "停下后" && number($0, "t") >= number(streaming, "t") && number($0, "t") < number(arrived0, "t") }
            let mids = collapsing.filter { number($0, "bodyH") > startHeight * 0.1 && number($0, "bodyH") < startHeight * 0.9 }
            if mids.count < 2 { failures.append("过程组应该逐步收起（中间高度只采到 \(mids.count) 次）") }
            if number(arrived, "replies") != replies || !string(arrived, "text").hasSuffix("写完了") { failures.append("正式回复到达后应该原地换成完整文本") }
            if abs(number(arrived, "top") - top) > 2 { failures.append("正式回复到达时回复位置跳动了（\(top) → \(number(arrived, "top"))）") }
            if settled.contains(where: { abs(number($0, "top") - top) > 2 || number($0, "bodyH") != 0 }) { failures.append("结束后画面应该稳定：回复位置不变、过程组收完") }
            let heights = afterStop.map { Int(number($0, "bodyH")) }
            print("过程组高度: \(startHeight) → \(heights.prefix(10).map(String.init).joined(separator: " → ")) …")
            print("回复距顶: 流式中 \(Int(top))，正式到达 \(Int(number(arrived, "top")))，结束 \(settled.last.map { Int(number($0, "top")) } ?? -1)")
            if !failures.isEmpty {
                let arrivedT = number(arrived0, "t")
                for row in rows where number(row, "cursor") > 0 || abs(number(row, "top") - number(streaming, "top")) > 2 || number(row, "bodyH") > 0 && number(row, "t") > number(arrived0, "t") {
                    print("  \(string(row, "tag")) t=\(Int(number(row, "t"))) 回复=\(Int(number(row, "replies"))) 文字=\(string(row, "text").prefix(14)) 光标=\(Int(number(row, "cursor"))) 高度=\(Int(number(row, "bodyH"))) 距顶=\(Int(number(row, "top")))")
                }
            }
            if failures.isEmpty { print("内核探针通过：回复没有消失，过程组用约 250 毫秒逐步收起，回复位置不动") } else {
                print("内核探针失败："); failures.forEach { print("  - " + $0) }
            }
            self?.win.orderOut(nil)
            exit(failures.isEmpty ? 0 : 1)
        }
    }

    static let scenario = """
    (function(){
      const d = document; const out = []; window.__probe = out; const t0 = performance.now();
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
      window.setExpanded(true);
      const models = [{id:'m1',provider:'p',name:'M1',levels:['low']}];
      const sp = (st) => ({id:'s1',name:'x',machine:'',folder:'',active:true,agents:[{terminal:'t1',app:'pi',status:st}],terminal:'t1',status:st});
      const prior = []; for (let i = 0; i < 14; i++) { prior.push({id:'pu'+i,role:'user',ts:i*2+1,text:'历史问题 '+i}); prior.push({id:'pa'+i,role:'assistant',ts:i*2+2,blocks:[{type:'text',text:'历史回答 '.repeat(6)+i}]}); }
      const snap = (tag) => {
        const rows = [...d.querySelectorAll('#messages .msg.assistant .bubble')]; const p = rows[rows.length-1];
        const g = d.querySelector('.process-group'); const b = g && g.querySelector(':scope > .process-body');
        const m = d.querySelector('#messages'); const mr = m.getBoundingClientRect(); const r = p && p.getBoundingClientRect();
        out.push({t: Math.round(performance.now()-t0), tag, replies: rows.length, text: p ? p.textContent.replace(/\\s+/g,' ').slice(0,40) : '', cursor: d.querySelectorAll('.stream-cursor').length,
          bodyH: b ? Math.round(b.getBoundingClientRect().height) : 0, top: r ? Math.round(r.top - mr.top) : -1});
      };
      const st = (s) => ({selectedSpaceId:'s1',spaces:[s],machines:{},cwds:{t1:'/tmp'},error:''});
      const ch = (o) => Object.assign({spaceId:'s1',terminal:'t1',status:'working',messages:prior.concat([{id:'u1',role:'user',ts:100,text:'新问题'}]),questionnaires:[],error:null,model:'m1',modelProvider:'p',thinking:'low',models,hasEarlier:false},o);
      applyState(st(sp('working'))); applyChat(ch({}));
      setTimeout(() => {
        onLiveStream({spaceId:'s1',message:{id:'live-stream',role:'assistant',ts:105,blocks:[{type:'thinking',text:'思考内容。'.repeat(40)},{type:'text',text:'这是最终答复，正在逐字出现'}]}});
        setTimeout(() => {
          snap('流式中');
          applyState(st(sp('idle'))); onLiveStream({spaceId:'s1',message:null});
          const iv = setInterval(() => snap('停下后'), 10);
          setTimeout(() => { applyChat(ch({status:'idle',messages:prior.concat([{id:'u1',role:'user',ts:100,text:'新问题'},{id:'a1',role:'assistant',ts:130,blocks:[{type:'thinking',text:'思考内容。'.repeat(40)},{type:'text',text:'这是最终答复，正在逐字出现，现在整段都写完了'}]}])})); snap('正式到达'); }, 700);
          setTimeout(() => { clearInterval(iv); snap('停下后'); }, 2300);
        }, 500);
      }, 100);
    })();
    """
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let probe = Probe()
probe.run()
app.run()
