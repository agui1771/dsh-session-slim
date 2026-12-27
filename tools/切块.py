#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把会话原文切成块：一轮 = 若干块，块按 turn 归到文件里。

为什么不是「一轮一块」：实测一轮对话中位 1802 字、p90 10308 字、最大 118328 字。
按轮切，最大那块读一次就是 5 万 token。

切法：
  · 对话块（kind=chat）：按「消息边界」累积，接近 CHUNK 就封块；
    单条消息超过 HARD 就硬切，每片标明 (i/n)
  · 思考块（kind=think）：assistant 消息里的 reasoning 单列一块，超 TOOLMAX 截断
  · 调用块（kind=call）：一次工具调用一块，只留工具名 + 参数前 400 字
  · 结果块（kind=tool）：一次工具输出一块，超过 TOOLMAX 截断并标注原长度
  · 同一轮的所有块共用一个前缀：B<轮号补足4位>-<序号>

落盘：$WS/history/blocks/NNNN.jsonl
  NNNN = 轮号 // 100，每行一个块（JSON）
  这样 8928 轮只有 90 个文件，不会把目录撑坏。

用法：
  python3 切块.py                 # 从全量原件切（覆盖写，全量重建）
  python3 切块.py 看               # 只看统计，不写文件
  python3 切块.py <源文件>          # **增量**：只补没切过的轮，追加写，不动已有的块
  python3 切块.py <源文件> 全量     # 拿这个源覆盖重建

为什么要增量这一条（2026-12-10）：
  瘦身会把长工具输出换成指针，原文只剩「瘦身前备份」。所以切块必须在**瘦身之前**、
  从还没被指针化的原文上抽；抽完再瘦身。而每次瘦身都多出一截新轮次，只能增量补。
  以前是「想起才手动全量重建」，结果 8929–9299 这四百轮一直没块——指针在、原文没有。
"""
import json
import os
import subprocess
import sys

WS = os.environ.get("WS", "/sdcard/dsh")
SRC = os.environ.get("SRC", "")
OUT = os.environ.get("BLOCKS_DIR", os.path.join(WS, "history", "blocks"))
CHUNK = 3000      # 一个对话块的目标上限（字符）
HARD = 8000       # 单条消息超过它就开始硬切
SLICE = 6000      # 硬切时每片多大
TOOLMAX = 6000    # 工具输出超过它截断


def when(ts):
    import datetime
    if not isinstance(ts, (int, float)):
        return ""
    return datetime.datetime.fromtimestamp(
        ts / 1000, datetime.timezone(datetime.timedelta(hours=8))
    ).strftime("%m-%d %H:%M")


def texts_of(o):
    """取一条消息的文字，返回 (谁, 文本, 有没有工具调用)"""
    t = o.get("type")
    d = o.get("data") or {}
    if t == "user/message":
        cont = d.get("content") or []
        txt = "".join(c.get("text") or "" for c in cont if isinstance(c, dict))
        return "他", txt
    if t == "assistant/message":
        m = d.get("message") or {}
        cont = m.get("content") or []
        txt = "".join(c.get("text") or "" for c in cont if isinstance(c, dict) and c.get("type") == "text")
        return "我", txt
    return None, ""


def existing_turns():
    """已经在库里的轮号。增量模式下这些轮直接跳过（不重切、不覆盖）。"""
    seen = set()
    try:
        for name in os.listdir(OUT):
            if not name.endswith(".jsonl"):
                continue
            with open(os.path.join(OUT, name), encoding="utf-8") as f:
                for line in f:
                    try:
                        t = json.loads(line).get("turn")
                    except Exception:
                        continue
                    if isinstance(t, int):
                        seen.add(t)
    except FileNotFoundError:
        pass
    return seen


def run(write=True, src=None, append=False, skip=None):
    if write:
        os.makedirs(OUT, exist_ok=True)

    cur_turn = None
    buf = []          # [(谁, 时间, 文本)]
    buf_len = 0
    part = 0
    nchat = 0
    ntool = 0
    nthink = 0
    ncall = 0
    bytes_out = 0
    out_files = {}
    rows = {}         # turn//100 -> [块]

    def block_id(turn, p):
        return "B%04d-%d" % (turn, p)

    def flush():
        nonlocal buf, buf_len, part, nchat
        if not buf:
            return
        part += 1
        body = "\n".join("[%s %s] %s" % (w, t, x) if w else x for w, t, x in buf)
        b = {"id": block_id(cur_turn, part), "turn": cur_turn, "part": part, "kind": "chat", "text": body}
        rows.setdefault(cur_turn // 100, []).append(b)
        nchat += 1
        buf = []
        buf_len = 0

    def add_msg(who, ts, txt):
        nonlocal buf_len, buf
        if not txt.strip():
            return
        # 单条太长：先封当前块，再硬切
        if len(txt) > HARD:
            flush()
            n = (len(txt) + SLICE - 1) // SLICE
            for i in range(n):
                piece = txt[i * SLICE:(i + 1) * SLICE]
                buf = [(who, when(ts), "(%d/%d) %s" % (i + 1, n, piece))]
                buf_len = len(piece)
                flush()
            return
        if buf_len + len(txt) > CHUNK and buf:
            flush()
        buf.append((who, when(ts), txt))
        buf_len += len(txt)

    use = src or SRC
    if str(use).endswith(".zstd"):
        p = subprocess.Popen(["zstd", "-dc", use], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        stream = p.stdout
    else:
        p = None
        stream = open(use, "rb")
    for raw in stream:
        try:
            o = json.loads(raw)
        except Exception:
            continue
        t = o.get("type")
        d = o.get("data") or {}
        if t == "turn/start":
            flush()
            cur_turn = d.get("turn")
            part = 0
            continue
        if t == "turn/end":
            flush()
            continue
        if t in ("user/message", "assistant/message"):
            # 思考链：单独切块，kind=think。以前整块被瘦身丢掉、也没进索引，
            # 2026-12-09 补上——这样每轮的「我怎么想的」能顺着同一个轮号取回来。
            if t == "assistant/message":
                cont0 = (d.get("message") or {}).get("content") or []
                for c in cont0:
                    if not (isinstance(c, dict) and c.get("type") == "reasoning"):
                        continue
                    think = str(c.get("text") or c.get("thinking") or "")
                    if not think.strip():
                        continue
                    flush()
                    part += 1
                    body = think if len(think) <= TOOLMAX else (
                        think[:TOOLMAX] + "\n…（原 %d 字符，已截断）" % len(think))
                    rows.setdefault((cur_turn or 0) // 100, []).append({
                        "id": block_id(cur_turn or 0, part), "turn": cur_turn, "part": part,
                        "kind": "think", "text": body,
                    })
                    nthink += 1
            who, txt = texts_of(o)
            if who:
                add_msg(who, o.get("time"), txt)
            # 助手消息里可能带 tool-call 块，只记一笔标记
            if t == "assistant/message":
                cont = (d.get("message") or {}).get("content") or []
                calls = [c for c in cont if isinstance(c, dict) and c.get("type") == "tool-call"]
                for c in calls:
                    part += 1
                    rows.setdefault(cur_turn // 100, []).append({
                        "id": block_id(cur_turn, part), "turn": cur_turn, "part": part,
                        "kind": "call", "name": c.get("name"),
                        "text": str(c.get("arguments"))[:400],
                    })
                    ncall += 1
        elif t == "tool/result":
            cont = (d.get("message") or {}).get("content") or []
            txt = "".join(c.get("text") or "" for c in cont if isinstance(c, dict))
            part += 1
            cut = txt[:TOOLMAX]
            rows.setdefault(cur_turn // 100, []).append({
                "id": block_id(cur_turn, part), "turn": cur_turn, "part": part,
                "kind": "tool", "name": (d.get("message") or {}).get("name"),
                "chars": len(txt),
                "text": cut + ("\n…（还有 %d 字符）" % (len(txt) - TOOLMAX) if len(txt) > TOOLMAX else ""),
            })
            ntool += 1
    if p is not None:
        p.wait()
    else:
        stream.close()
    flush()

    if skip:
        rows = {k: [b for b in v if b.get("turn") not in skip] for k, v in rows.items()}
        rows = {k: v for k, v in rows.items() if v}

    if write:
        for shard, blocks in rows.items():
            path = os.path.join(OUT, "%04d.jsonl" % shard)
            with open(path, "a" if append else "w", encoding="utf-8") as f:
                for b in blocks:
                    f.write(json.dumps(b, ensure_ascii=False) + "\n")
            bytes_out += os.path.getsize(path)
            out_files[shard] = len(blocks)
        print("块文件 %d 个，%d 字节（%.1f MB）" % (len(out_files), bytes_out, bytes_out / 1048576))
    print("对话块 %d，思考块 %d，调用块 %d，结果块 %d，总块 %d"
          % (nchat, nthink, ncall, ntool, nchat + nthink + ncall + ntool))
    print("落盘：%s" % OUT)


if __name__ == "__main__":
    a = sys.argv[1:]
    if a and a[0] == "看":
        run(write=False)
    elif a and a[0] != "全量":
        full = len(a) > 1 and a[1] == "全量"
        skip = None if full else existing_turns()
        run(write=True, src=a[0], append=not full, skip=skip)
    else:
        run(write=True)
