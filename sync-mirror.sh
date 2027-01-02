#!/bin/sh
# 把 herdr_abs_panel 的源码、界面资源、模块和编译好的程序同步到镜像仓库 herdr-app-abs-layout，并校验两边一致。
# 用法：sh sync-mirror.sh [镜像仓库目录]   （默认 ../herdr-app-abs-layout）
# 镜像仓库只用来给别人安装，所以 install.sh、get.sh、README、tests 不进镜像。
set -e
SRC=$(cd "$(dirname "$0")" && pwd)
DST=${1:-"$SRC/../herdr-app-abs-layout"}
[ -d "$DST/.git" ] || { echo "找不到镜像仓库：$DST" >&2; exit 1; }

ITEMS="app-src/Sources app-src/Resources app-src/build.sh app/HerdrFloat.app mods layouts themes pi-ext detail agent2api.example.json"
for item in $ITEMS; do
  [ -e "$SRC/$item" ] || continue
  mkdir -p "$DST/$(dirname "$item")"
  rm -rf "$DST/$item"
  cp -R "$SRC/$item" "$DST/$item"
done

fail=0
for item in $ITEMS; do
  [ -e "$SRC/$item" ] || continue
  if ! diff -rq "$SRC/$item" "$DST/$item" >/dev/null 2>&1; then
    echo "同步后仍不一致：$item" >&2
    diff -rq "$SRC/$item" "$DST/$item" >&2 || true
    fail=1
  fi
done
[ $fail -eq 0 ] && echo "镜像仓库已同步并校验一致：$DST"
exit $fail
