#!/bin/sh
# 改完浮窗代码后跑一遍：构建、自检、界面场景、两套解析对照、真实内核探针。任何一步失败都会以非零退出。
# 用法：sh tests/run-tests.sh
set -e
cd "$(dirname "$0")/.."
BIN=./dist/HerdrFloat.app/Contents/MacOS/HerdrFloat

echo "== 构建"
sh build.sh
echo "== 自检"
"$BIN" --selftest

echo "== 界面场景（jsdom）"
if [ ! -d tests/node_modules/jsdom ]; then
  (cd tests && npm install --silent --no-audit --no-fund)
fi
node tests/scenarios.js

echo "== 两套解析对照（本地 Swift 与远程 node 对同一份会话的输出）"
TMP=$(mktemp -d)
"$BIN" --parse-session tests/fixtures/sample.jsonl > "$TMP/local.json"
node -e "$(cat Resources/parse_session.js)" tests/fixtures/sample.jsonl 10 > "$TMP/remote.json"
python3 tests/normalize.py < "$TMP/local.json" > "$TMP/local_n.json"
python3 tests/normalize.py < "$TMP/remote.json" > "$TMP/remote_n.json"
if cmp -s "$TMP/local_n.json" "$TMP/remote_n.json"; then
  echo "两套解析结果一致"
else
  echo "两套解析结果不一致："
  diff "$TMP/local_n.json" "$TMP/remote_n.json" || true
  rm -rf "$TMP"
  exit 1
fi
rm -rf "$TMP"

echo "== 真实内核探针（会短暂弹出一个小窗口）"
swift tests/webkit_probe.swift dist/HerdrFloat.app/Contents/Resources
