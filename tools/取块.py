#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按块取会话原文。

会话里看到的 `〔他 · 10-22 18:01 · 「前 28 字」 · 第N轮〕` 是指针。
第 N 轮的完整原文在 块 里，块 ID 是 B<N>-<序号>。

用法：
  python3 取块.py 8928               # 第 8928 轮的全部块
  python3 取块.py 8928 对话          # 只要对话块（chat），不含工具调用/输出
  python3 取块.py 8928 思考          # 只要思考链块（think）
  python3 取块.py 8928 工具          # 只要工具块（call + tool）
  python3 取块.py B8928-6            # 单个块
  python3 取块.py 找 "node::OOMError" # 全库搜索，返回命中的块 id
  python3 取块.py 找 "OOMError" 5     # 最多给 5 条

落盘位置：$WS/history/blocks/NNNN.jsonl
  NNNN = 轮号 // 100
"""
import json
import os
import re
import sys

BLOCKS = os.environ.get("BLOCKS_DIR", os.path.join(os.environ.get("WS", "/sdcard/dsh"), "history", "blocks"))


def shard_path(turn):
    return os.path.join(BLOCKS, "%04d.jsonl" % (turn // 100))


def load_turn(turn):
    p = shard_path(turn)
    if not os.path.exists(p):
        print("没有这个块文件：%s" % p)
        return []
    out = []
    with open(p, encoding="utf-8") as f:
        for line in f:
            b = json.loads(line)
            if b.get("turn") == turn:
                out.append(b)
    return out


def show(b, show_tool_text=True):
    print("── %s  [%s]" % (b["id"], b["kind"] + (("/" + b.get("name")) if b.get("name") else "")))
    txt = b.get("text") or ""
    if b.get("kind") == "tool" and not show_tool_text:
        print("   （%s 字符，省略）" % b.get("chars", len(txt)))
        return
    print(txt)
    print()


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    arg = sys.argv[1]

    if arg == "找":
        if len(sys.argv) < 3:
            print("用法：取块.py 找 \"关键词\" [条数]")
            return
        kw = sys.argv[2]
        limit = int(sys.argv[3]) if len(sys.argv) > 3 else 20
        hits = 0
        try:
            pat = re.compile(kw, re.I)
        except re.error:
            pat = None
        for name in sorted(os.listdir(BLOCKS)):
            if not name.endswith(".jsonl"):
                continue
            with open(os.path.join(BLOCKS, name), encoding="utf-8") as f:
                for line in f:
                    if kw not in line and not (pat and pat.search(line)):
                        continue
                    b = json.loads(line)
                    t = (b.get("text") or "").replace("\n", " ")
                    print("%-10s 第%-5s轮 %-6s %s" % (b["id"], b["turn"], b["kind"], t[:90]))
                    hits += 1
                    if hits >= limit:
                        print("（到上限 %d 条，还有更多）" % limit)
                        return
        if hits == 0:
            print("没找到「%s」" % kw)
        return

    m = re.match(r"^B(\d+)-(\d+)$", arg)
    if m:
        turn, part = int(m.group(1)), int(m.group(2))
        for b in load_turn(turn):
            if b.get("part") == part:
                show(b)
                return
        print("没有这个块：%s" % arg)
        return

    if not arg.isdigit():
        print(__doc__)
        return

    turn = int(arg)
    mode = sys.argv[2] if len(sys.argv) > 2 else ""
    blocks = load_turn(turn)
    if not blocks:
        print("第 %d 轮没有块" % turn)
        return
    print("第 %d 轮共 %d 块，合计 %d 字符\n" % (
        turn, len(blocks), sum(len(b.get("text") or "") for b in blocks)))
    for b in blocks:
        if mode == "对话" and b["kind"] != "chat":
            continue
        if mode == "思考" and b["kind"] != "think":
            continue
        if mode == "工具" and b["kind"] not in ("call", "tool"):
            continue
        show(b, show_tool_text=(mode != "工具"))


if __name__ == "__main__":
    main()
