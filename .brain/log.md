# 🗒 Activity Log
## [2026-11-30 11:35] [dlg-outside-close] [[fanchao]] 发布 v2.3.9：弹窗点框外关闭。只读弹窗（铁律增删改、图谱页没找到文档、文件新建/重命名/删除确认）去掉 modal 交给 app 自带行为；abs 详情编辑器与 files 文件查看器保留 modal 自己接 on_mouse_down_out，有未保存改动走原确认框。四个 mod check 全过，install.sh 重装完成，实测点框外 overlay 从 ['files-mine'] 变 []；layout 镜像同步打同名标签，两仓库 main + v2.3.9 已推 GitHub
## [2026-11-30 10:06] [release-v238] [[fanchao]] 发布 v2.3.8：铁律卡去掉 1/2/3 序号、展开/收起整行居中高 24；端口转发标题行 + 缩到 24 点击区 mr -4 贴右；日志条目标题被 shortTitle 在空格切开时把冒号后那段还给正文。herdr-app check 三个 mod 全过（files-mine 有 scheduler WARN 是重载残留，非报错），install.sh 重装到 ~/.config/herdr-app 完成，layout 镜像同步打同名标签，两个仓库 main + v2.3.8 都已推到 GitHub
## [2026-11-24 09:32] [enable-panels] [[fanchao]] 把原始文件管理器和 Git 面板挂回 abs 布局。review-body 加 files/changes 两页，顶栏加文件/Git 按钮，快捷键 Cmd+Shift+F / Cmd+Shift+R。herdr-app check 通过，截图确认顶栏图标在、无报错。

<!-- 每条一行：## [YYYY-MM-DD HH:MM] [[作者]] kind | 正文（kind: note|dev|concept|ingest） -->
