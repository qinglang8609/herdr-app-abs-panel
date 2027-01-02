# 把两套解析（本地 Swift、远程 node）的输出压成可以逐字比较的形式：只留界面上用得到的字段。
import json
import sys


def block(b):
    out = {"type": b["type"]}
    if b["type"] == "text":
        out["text"] = b["text"]
    if b["type"] == "tool":
        out["tool"] = {k: b["tool"][k] for k in ("id", "name", "state")}
    return out


d = json.load(sys.stdin)
print(json.dumps({
    "messages": [(m["id"], m["role"], [block(b) for b in m["blocks"]]) for m in d["messages"]],
    "questionnaires": [(q["toolCallId"], len(q["questions"])) for q in d["questionnaires"]],
    "model": d.get("model"),
    "thinking": d.get("thinking"),
    "hasEarlier": d.get("hasEarlier"),
}, ensure_ascii=False, sort_keys=True))
