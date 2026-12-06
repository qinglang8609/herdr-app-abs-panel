// The bar over the thread: its title and project, the "···" thread menu; on
// the right Open (in an editor or the file manager, the last one picked;
// the chevron picks another), Commit (opens the review panel on the
// changes, where the commit box is), the integrated terminal toggle, and
// the diff counter (+added -removed against HEAD), which opens and closes
// the review panel. Where the system draws no window buttons, they come
// last. This part also takes the layout's key commands (studio.terminal,
// studio.review, studio.files): they reach every copy of the mod, and only
// this one acts on them.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { run, theme, shared, setShared, openOverlay, closeOverlay, exec, notify, nextCommand, props, hc, home, readTextFile, window as win, layout } from "herdr";
import { icon, own, activeSpace, activeTab, lead, glyph, machineOf, findNode, isShown, toggleReview, toggleTerminal, terminalDrawer, diffStat, openFolder } from "./lib.js";
import { threadTitle, projectName } from "./side.js";

// Where Open can send a folder, per platform: [id, label, program, args].
function editors(platform, dir) {
  if (platform === "macos")
    return [
      ["vscode", "VS Code", "open", ["-a", "Visual Studio Code", dir]],
      ["cursor", "Cursor", "open", ["-a", "Cursor", dir]],
      ["zed", "Zed", "open", ["-a", "Zed", dir]],
      ["files", "Finder", "open", [dir]],
      ["terminal", "Terminal", "open", ["-a", "Terminal", dir]],
    ];
  if (platform === "windows")
    return [
      ["vscode", "VS Code", "cmd", ["/c", "code", dir]],
      ["cursor", "Cursor", "cmd", ["/c", "cursor", dir]],
      ["files", "File Explorer", "explorer.exe", [dir]],
    ];
  return [
    ["vscode", "VS Code", "code", [dir]],
    ["cursor", "Cursor", "cursor", [dir]],
    ["zed", "Zed", "zed", [dir]],
    ["files", "Files", "xdg-open", [dir]],
  ];
}

function where() {
  const tab = activeTab();
  const space = activeSpace();
  const p = tab ? lead(tab.id) : null;
  return { tab, space, p, dir: p?.cwd || space?.folder || null, on: machineOf(p?.terminal) ?? space?.machine ?? null };
}

// 机器名 → ssh 主机名。空间的 machine 是这里的显示名，可能被改过（macos），
// 而 ssh 认的是 ~/.ssh/config 里的 Host（MACOS）。三个来源都查一遍，大小写不敏感匹配：
//   1. hc machine ls 的 target
//   2. ~/.ssh/config 里 Host 行的别名
//   3. 实在找不到就用原名
// 在 Header.init 的 cx.spawn 里预先查好，点击时同步读，不在回调里等 Promise。
// 点四页按钮时，先确保当前目录有 .brain —— 没有就跑一次 abs init。
// 只在后台起，不 await：abs init 要写文件，等它会拖慢切换。
function ensureBrain() {
  const { dir, on } = where();
  if (!dir) return;
  exec("sh", ["-c", `cd "${dir}" 2>/dev/null || exit 0; [ -d .brain ] || abs init >/dev/null 2>&1`],
    on ? { on } : undefined).catch(() => null);
}

async function openIn(choice) {
  const { dir, on } = where();
  return openFolder(choice, dir, on);
}
function button(t, id, children, onClick, { tip, framed = true, on = false, hoverBg = true } = {}) {
  return own(
    h_flex()
      .id(id)
      .h(22)
      .px(framed ? 8 : 5)
      .gap(6)
      .items_center()
      .justify_center()
      .rounded(8)
      .when(framed, (el) => el.border_1().border_color(t.border))
      .text_size(13)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.selected))
      .cursor_pointer()
      .hover((s) => hoverBg ? s.bg(t.hover).text_color(t.foreground) : s.text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click(onClick)
      .children(children),
  );
}

export class Header {
  init(cx) {
    this.stat = null;
    this.statKey = null;
    // 多标签时的标签条：记住滚到的是第几个，只在一屏放不下时生效。
    this.tabScroll = ScrollHandle.new();
    this.tabAt = -1;
    this.refresh(cx);
    cx.timer.every(12000, (cx) => this.refresh(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "terminal") toggleTerminal(run);
        else if (c === "review") toggleReview(run, "changes");
        else if (c === "files") toggleReview(run, "files");
        else if (c === "sidebar") run("layout.toggle", { id: "sidebar" });
        cx.notify();
      }
    });
  }

  refresh(cx) {
    const { dir, on } = where();
    const key = JSON.stringify([on, dir]);
    if (this.busy || !dir) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const s = await diffStat(dir, on).catch(() => null);
      this.busy = false;
      if (key !== this.statKey || JSON.stringify(s) !== JSON.stringify(this.stat)) {
        this.stat = s;
        this.statKey = key;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const w = win() ?? {};
    const { tab, space, p, dir, on } = where();
    // A folder change (new thread, cd) shows at once, numbers follow.
    if (JSON.stringify([on, dir]) !== this.statKey && !this.busy) this.refresh(cx);
    const stat = JSON.stringify([on, dir]) === this.statKey ? this.stat : null;
    const sidebarHidden = !isShown("sidebar");
    // 只有多个标签时才出现标签条：一个标签时仍是标题。
    const tabs = space?.tabs ?? [];
    const many = tabs.length > 1;
    const activeIndex = tabs.findIndex((c) => c.active);
    if (many && activeIndex !== this.tabAt) {
      this.tabAt = activeIndex;
      if (activeIndex >= 0) this.tabScroll.scroll_to_item(activeIndex);
    }
    // 标签上那个 ··· 开的就是线程菜单：操作作用在被点的这个标签上。
    const tabMenu = (c) =>
      openOverlay({ mod: "abs", kind: "popup", width: 200, props: { part: "menu", tab: "tab", target: { id: c.id, space: space.id, settled: c.settled } } });
    const tabChip = (c) => {
      const leadPane = lead(c.id);
      // 有名字的用它；agent 跟它的实时标题；普通终端跟程序名（zsh 而不是 t69）。
      const name = c.named ? c.name : leadPane?.program?.agent ? threadTitle(c, leadPane) : leadPane?.program?.name ?? threadTitle(c, leadPane);
      const g = glyph(leadPane?.program, 13, c.active ? t.muted : t.dim);
      return own(
        h_flex()
          .id(`sh-tab-${c.id}`)
          .h(24)
          .pl(8)
          .pr(3)
          .gap(6)
          .items_center()
          .flex_none()
          .rounded(7)
          .text_size(12.5)
          .bg(c.active ? t.selected : t.chrome)
          .text_color(c.active ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .when(Boolean(g), (el) => el.child(g))
          .child(div().max_w(150).truncate().child(name))
          .child(
            h_flex()
              .id(`sh-tab-menu-${c.id}`)
              .size(18)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(5)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("重命名 / 新建 / 关闭")
              .on_click((_e, cx) => { cx.stop_propagation(); tabMenu(c); })
              .child(svg(icon("ellipsis")).size(14)),
          )
          .on_click(() => run("tab.select", { id: c.id })),
      );
    };
    const mac = w.platform === "macos" && !w.fullscreen;
    const editor = editors(w.platform, dir ?? "").find((e) => e[0] === shared("studio.editor")) ?? editors(w.platform, dir ?? "")[0];
    const reviewOpen = isShown("review");
    const reviewActive = findNode(layout(), "review-body")?.active ?? "abs";
    const portsActive = reviewOpen && reviewActive === "abs" && (shared("abs.view") ?? "sessions") === "ports";

    return h_flex()
      .size_full()
      .pl(sidebarHidden && mac ? 84 : 20)
      .pr(12)
      .gap(8)
      .items_center()
      .when(sidebarHidden, (el) =>
        el.child(button(t, "sh-unfold", [svg(icon("panel-left")).size(16)], () => run("layout.show", { id: "sidebar" }), { framed: false, tip: "Show sidebar" })),
      )
      .when(Boolean(tab), (el) =>
        el
          // 多标签：项目名在前，标签条吃掉其余宽度；标签多了横向滚动。
          .when(many, (e) =>
            e
              .child(div().flex_none().max_w(160).truncate().text_size(13.5).text_color(t.dim).child(projectName(space)))
              .child(
                h_flex()
                  .id("sh-tabs")
                  .flex_1()
                  .min_w(0)
                  .gap(4)
                  .items_center()
                  .track_scroll(this.tabScroll)
                  .overflow_x_scrollbar()
                  .on_size_change((_size, cx) => {
                    if (activeIndex >= 0) { this.tabScroll.scroll_to_item(activeIndex); cx.notify(); }
                  })
                  .children(tabs.map(tabChip)),
              ),
          )
          // 单标签：标题、项目名、线程菜单。
          .when(!many, (e) =>
            e
              .child(div().flex_shrink(1).min_w(0).truncate().text_size(14).font_semibold().text_color(t.foreground).child(threadTitle(tab, p)))
              .child(div().flex_none().max_w(200).truncate().text_size(13.5).text_color(t.dim).child(projectName(space)))
              .child(button(t, "sh-menu", [svg(icon("ellipsis")).size(16)], () => tabMenu(tab), { framed: false, tip: "Thread" })),
          ),
      )
      .child(div().flex_1())
      .when(false, (el) =>
        el.child(
          own(
            h_flex()
              .h(28)
              .items_center()
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .text_size(13)
              .text_color(t.muted)
              .child(
                h_flex()
                  .id("sh-open")
                  .h_full()
                  .pl(10)
                  .pr(6)
                  .gap(6)
                  .items_center()
                  .rounded_l(8)
                  .cursor_pointer()
                  .hover((s) => hoverBg ? s.bg(t.hover).text_color(t.foreground) : s.text_color(t.foreground))
                  .tooltip(`Open in ${editor[1]}`)
                  .on_click(() => openIn(editor[0]))
                  .child(svg(icon("code-xml")).size(15))
                  .child("Open"),
              )
              .child(
                div()
                  .id("sh-open-pick")
                  .h_full()
                  .px(5)
                  .flex()
                  .items_center()
                  .rounded_r(8)
                  .cursor_pointer()
                  .hover((s) => hoverBg ? s.bg(t.hover).text_color(t.foreground) : s.text_color(t.foreground))
                  .on_click(() => openOverlay({ mod: "abs", kind: "popup", width: 200, props: { part: "open-menu" } }))
                  .child(svg(icon("chevron-down")).size(13)),
              ),
          ),
        ),
      )
      .when(false, (el) =>
        el.child(
          button(t, "sh-commit", [svg(icon("git-commit-horizontal")).size(15), div().child("Commit")], () => {
            run("layout.select", { stack: "review-body", child: "changes" });
            if (!reviewOpen) run("layout.show", { id: "review" });
          }, { tip: "Review and commit" }),
        ),
      )
      // 端口转发：只在当前是远程项目（on 非空）时显示，点开是右侧面板的 ports 页。
      .when(Boolean(on), (el) => el.child(
        button(
          t,
          "sh-ports",
          [svg(icon("server")).size(15)],
          () => {
            if (portsActive) run("layout.hide", { id: "review" });
            else {
              setShared("abs.view", "ports");
              run("layout.select", { stack: "review-body", child: "abs" });
              if (!reviewOpen) run("layout.show", { id: "review" });
            }
          },
          { framed: false, on: portsActive, hoverBg: false, tip: portsActive ? "收起端口转发" : "端口转发" },
        ),
      ))
      .children(
        [
          ["sessions", "session", "会话"],
          ["board", "board", "看板"],
          ["index", "graph", "图谱"],
          ["log", "log", "日志"],
        ].map(([id, glyph, tip]) => {
          const on = reviewOpen && (shared("abs.view") ?? "sessions") === id && reviewActive === "abs";
          return button(
            t,
            `sh-kb-${id}`,
            [svg(`mods/abs/icons/${id}.svg`).size(15)],
            () => {
              if (on) run("layout.hide", { id: "review" });
              else {
                ensureBrain();
                setShared("abs.view", id);
                run("layout.select", { stack: "review-body", child: "abs" });
                if (!reviewOpen) run("layout.show", { id: "review" });
              }
            },
            { framed: false, on, hoverBg: false, tip: on ? `收起${tip}` : tip },
          );
        }),
      )
      .child(div().w(1).h(16).bg(t.border).flex_none())
      .children(
        [
          ["files", "folder", "文件"],
          ["changes", "git-compare", "Git"],
        ].map(([id, glyph, tip]) => {
          const on = reviewOpen && reviewActive === id;
          return button(
            t,
            `sh-panel-${id}`,
            [svg(icon(glyph)).size(15)],
            () => toggleReview(run, id),
            { framed: false, on, hoverBg: false, tip: on ? `收起${tip}` : tip },
          );
        }),
      );
  }
}

// The status-bar Open button's menu: a plain four-item list, no "last used" state.
export class QuickOpen {
  init(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    const { dir } = where();
    const items = [
      ["vscode", "VS Code", "code-xml", () => openIn("vscode")],
      ["zed", "Zed", "square-pen", () => openIn("zed")],
      ["ttt", "TTT", "square-terminal", () => run("terminal.open", { argv: ["ttt"], folder: dir ?? undefined, place: "right" })],
      ["files", "文件窗口", "folder-open", () => dir && exec("open", [dir])],
    ];
    return v_flex()
      .id("sq-menu")
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape") closeOverlay(props().overlay);
      })
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(13)
      .children(
        items.map(([id, label, iconName, run_]) =>
          h_flex()
            .id(`sq-${id}`)
            .h(30)
            .px(9)
            .gap(8)
            .items_center()
            .rounded(7)
            .text_color(t.foreground)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected))
            .on_click(() => {
              closeOverlay(props().overlay);
              run_();
            })
            .child(svg(icon(iconName)).size(14))
            .child(div().flex_1().child(label)),
        ),
      );
  }
}

// The chevron's menu: where Open sends the folder, the last one checked.
export class OpenMenu {
  init(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    const w = win() ?? {};
    const { dir } = where();
    const chosen = shared("studio.editor");
    const list = editors(w.platform, dir ?? "");
    return v_flex()
      .id("so-menu")
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape") closeOverlay(props().overlay);
      })
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(13)
      .child(div().px(9).pt(4).pb(6).text_size(11.5).text_color(t.dim).child("Open in"))
      .children(
        list.map((e, i) =>
          h_flex()
            .id(`so-${e[0]}`)
            .h(30)
            .px(9)
            .gap(8)
            .items_center()
            .rounded(7)
            .text_color(t.foreground)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected))
            .on_click(() => {
              closeOverlay(props().overlay);
              openIn(e[0]);
            })
            .child(div().flex_1().child(e[1]))
            .when(chosen === e[0] || (!chosen && i === 0), (el) => el.child(div().text_color(t.accent).child("✓"))),
        ),
      );
  }
}
