# dsh-session-slim

A toolkit for slimming oversized **DSH (DeepSeek Harness)** session logs (`session.v4.jsonl.zstd`) until they can be installed, opened, and chatted with again — **without deleting a single old event**.

> Tested on: DSH 0.3.0-rc.4 · Node 24 · OnePlus PLF110 / Android 16 (proot container).
> Pure Node + Python standard library. Fully offline; no `zstd` binary required.

**中文**: [README.md](README.md)

---

## The two walls

A DSH session log is append-only. Long-running sessions hit two walls:

| Wall | Limit | What happens |
|---|---|---|
| **Memory** | event count × 4–6 KB; heap ceiling ≈ 1.5 GB | won't open, or OOM at open |
| **Context window** | 1,048,576 tokens, 256,000 reserved for the answer, 792,576 usable for history | `CONTEXT_WINDOW_EXCEEDED` |

Measured on the same device (a ~220k-event session):

| State | Events | Raw load | Resident | Peak |
|---|---|---|---|---|
| original | 223,988 | — | 919 MB | 1,215 MB |
| merged steps + 21 frames | 97,654 | 255 MB | 552 MB | 835 MB |
| + 1000 lines/frame | 97,654 | 270–275 MB | 600 MB | 609 MB |

"Raw load" and "resident" differ by ~300 MB — that is DSH itself (plugins, tool tables, projection cache). Don't mix the two numbers.

---

## What it does (3 layers + optional cuts)

### Layer 1 — slim (fewer events, smaller file)

`tools/瘦身生成器.py`:
- **merge steps** within a turn (turns with `llm/retry` are left alone);
- **externalize long tool outputs** into `〔… turn N〕` pointers; full text goes to the block index;
- **pointerize dialog** (user/assistant bodies → one-line index: who, when, first chars, turn);
- **replace image blocks** with a one-line text index (image objects are not stored in the log; missing them fails as a fake `transport failed`);
- **renumber seq / turn / step** so the structure stays valid;
- **`KEEP_TAIL=N`** keeps the last N turns verbatim (not pointerized / not externalized) so a fresh window can see what was just happening.

**Pointers must be redeemable**: run `tools/切块.py` *before* slimming to cut originals into blocks (`history/blocks/NNNN.jsonl`, NNNN = turn // 100); later `tools/取块.py` fetches them. Blocking is incremental.

### Layer 2 — framing

`tools/切帧.mjs`: converts plain jsonl into multi-frame zstd. **The first frame must contain exactly one line — the header** (a hard assertion in DSH; anything else throws `first frame is not exactly one header line`). Remaining lines are framed N per frame.

### Layer 3 — context wipe (optional; saves tokens, not memory)

`tools/抹上下文.cjs` appends one `user/message` carrying `surfaceOp.replace`, which replaces "the surface" (the sequence the model actually sees) from node 2 to the last node with that note.

- No old event is deleted; line count +1, seq stays contiguous.
- The surface recognises only five event types: `system/message` / `developer/message` / `user/message` / `assistant/message` / `tool/result`.
- You can wipe repeatedly (previous replacements are folded first).
- **Build the block index before wiping**, otherwise old content becomes unreachable.

### One-command wipe

`tools/wipe.sh` does the whole sequence: find session → stop DSH → backup → move its index → generate a handoff note → append replacement → verify with DSH's own validator.

```bash
sh tools/wipe.sh --dry      # show what it will touch; touches nothing
sh tools/wipe.sh            # do it (--yes skips the countdown; -s <id prefix> picks a session; --note file.txt uses your own note)
# then restart DSH manually from the App
```

### Optional cuts (see `docs/给AI看-使用说明.md` §2.4 / §2.5)

- **Deduplicate `request/header` tools**: unreferenced headers lose the `header.tools` key (it must be omitted, not `[]`); referenced ones keep only named tools. Measured 11.16 → 9.32 MB, peak 288 → 225 MB.
- **Drop `replayState`** from `assistant/message` (`data.message.source.replayState`). 225 → 212 MB. **Never drop `usage`** (token accounting).

---

## Quick start

Requirements: Node ≥ 24 (bundled zstd in zlib), Python 3. Offline.

Optional env: `WS` = workspace (default `/sdcard/dsh`); `DSH_HOME` defaults to `~/.dsh`.

```bash
# 0. install the toolbox into $WS/history/tools/
bash tools/装到本机.sh

# 1. keep a full backup first (mandatory)
cp -p ~/.dsh/sessions/<group>/<session-id>/session.v4.jsonl.zstd \
      $WS/backups/session-<id>-FULL-$(date +%Y%m%dT%H%M).jsonl.zstd

# 2. build a slimmed package (reads the source, writes a copy)
KEEP_TAIL=6 bash $WS/history/tools/一键瘦身.sh \
      $WS/backups/session-<id>-FULL-*.jsonl.zstd all 1000

# 3. check verify.log's last line is OK, then preflight
node $WS/history/tools/首帧检查.mjs $WS/history/tools/out-<time>/session.v4.jsonl.zstd

# 4. stop DSH in the App (do not kill -9) -> install
sh $WS/history/tools/安全安装.sh $WS/history/tools/out-<time>

# 5. start DSH, open the session, send a message; confirm new event seq == last seq + 1
```

**Optional watcher** (auto-builds a package when the live session exceeds a size threshold; never installs by itself):

```bash
bash $WS/history/tools/看守.sh 8     # MB threshold
```

---

## Tools (`tools/`)

| File | What it does |
|---|---|
| `一键瘦身.sh` | entry point: unpack → block-cut → generate → frame → verify → package |
| `瘦身生成器.py` | merge steps, externalize tool output, pointerize dialog, renumber seq/turn/step |
| `切块.py` / `取块.py` | block index for pointers: build / read (chat, think, call, tool) |
| `解压.mjs` | multi-frame zstd → plain jsonl (no zstd binary) |
| `切帧.mjs` | plain jsonl → multi-frame zstd (first frame = header only) |
| `验会话.mjs` | strict validation with DSH's own format validator |
| `首帧检查.mjs` | read-only preflight: first frame, seq, turn/step, attachments, header identity |
| `安全安装.sh` | check DSH stopped → backup → install → clear lock/index → verify |
| `回滚这一包.sh` | restore the pre-install file (requires DSH stopped) |
| `看守.sh` | watcher: build a package when above threshold, preflight it (never installs) |
| `wipe.sh` | one-command context wipe |
| `抹上下文.cjs` / `抹前摘要.mjs` | append `surfaceOp.replace` / generate the handoff note |
| `在写吗.sh` | is anything still writing to this session file? |
| `查会话哪去了.sh` | read-only: where is the session, its size, backups, index |
| `全量体检.mjs` | scan all sessions and find the broken one |
| `工作区体检.mjs` / `重建工作区.mjs` | inspect / rebuild `workspace.json` ↔ sessions mapping |
| `扫错位会话.mjs` | find sessions whose group dir ≠ projectKey(header.cwd) |
| `拆首帧.mjs` | repair a session whose first frame isn't header-only |
| `装到本机.sh` | copy `tools/` into `$WS/history/tools/` |

Full details, pitfalls, acceptance and rollback: [`docs/给AI看-使用说明.md`](docs/给AI看-使用说明.md) (Chinese) and [`docs/操作手册-安装与抹除.md`](docs/操作手册-安装与抹除.md) (Chinese).

---

## Hard rules (all learned the hard way)

1. **Always edit cold**: stop DSH → swap file → start DSH. Overwriting while DSH is running tears the tail (two crashes on 2026-12-09).
2. **No full backup, no slimming.** Retries, intermediate request headers and branch anchors only exist in the full original.
3. **First frame = header line only.**
4. `header.id` == directory name `session-<id>`; `projectKey(header.cwd)` == group directory name.
5. Keep the event skeleton intact: `turn/start ↔ turn/end` pairs, step numbering from 1, `tool/call ↔ tool/result` callId pairs, contiguous `seq` 0..N-1, and never delete the leading `system/message`.
6. **Readable ≠ appendable**: after `验会话.mjs` passes, send a message and verify the new event's seq is last+1.
7. Don't hand-edit seq/turn/step; go through the generator.
8. Missing image objects → `transport failed` (the generator replaces image blocks with a text index).
9. `zstd -t` must pass; `zstd -dc | tail -1` should be `turn/end` (job/registered events may follow).
10. Renumbering `seq` creates a new numbering space: don't treat old seqs as cursors; keep an old→new map if needed.
11. On another machine or after a DSH upgrade: verify on a copy before touching the live file.

## Acceptance (four steps, all required)

1. `node 首帧检查.mjs <new file>` all ✅
2. `zstd -t <new file>` prints OK; last line of `zstd -dc` is `turn/end`, seq matches
3. DSH restarts and opens the session without `corrupt`
4. Sending a message gets a reply, and the next event's seq continues

On failure: `corrupt …` → rules 3/4; `transport failed` → attachments; `unknown` results or seq gap → roll back immediately.

## Rollback

```bash
sh tools/回滚这一包.sh <session-id>
# or manually:
cp -p $WS/backups/瘦身前-*.zstd ~/.dsh/sessions/<group>/session-<id>/session.v4.jsonl.zstd
```

The installer also leaves `.bak-<timestamp>` in the session directory.

## Known limits

- Only validated for DSH's session.v4 format (DSH 0.3.0-rc.4, Android 16). Verify on a copy for other versions.
- **A context wipe saves tokens, not memory**: events still exist. Use layer 1 to cut event count.
- Minimum event count per turn (6) is structural; not pushed to the limit.
- On-demand loading ("waterwheel") is not implemented — requires loader changes or plugin hooks.
- DSH's own `dsh-spill*` packages externalize large tool outputs at write time, but do not reduce event count.
- Not a generic chat log compressor; it follows DSH's event model.

## FAQ

**Is this clearing "stream" or "message"?**
Neither. It operates on the event stream in `session.v4.jsonl.zstd` (one event per line: `user/message`, `assistant/message`, `tool/call`, `tool/result`, `request/header`, `step/start`, …). Slimming merges events and replaces long content with pointers; a wipe only replaces the model-visible surface. Old events are never deleted.

**Is it a plugin? Do I need to install something?**
No plugin. It is a set of scripts (Node ≥ 24 + Python 3, zero third-party deps, offline). Drop them into `<workspace>/history/tools/`. Swapping files must be done by a human with DSH stopped.

**Does it fix "thinking-chain repetition"?**
No. This only shrinks the log. Repetition usually comes from context pollution / compaction policy.

**What if the context window is nearly full?**
Run `sh tools/wipe.sh --dry`, then `sh tools/wipe.sh` (stops DSH, backs up, generates a handoff note, appends the replacement, validates with DSH's own validator), then restart DSH from the App. Old content is still there; use `取块.py` by turn number or keyword.

---

## Companion: compaction gate & cost formula

- **`compact-gate/`** — companion DSH plugin ("compaction gate"): when context hits a threshold (default 15% notify / 30% hard wall / 80% system fallback), it tells the model first — **the model nods, then it compacts**; a stray `/compact` or an automatic trigger also asks first. Also marks forked sessions. Install: copy into the profile's `node_modules/` and add to its `package.json` (or use the plugin manager). It optionally calls a few memory-side helper scripts; they are skipped if absent. Paths can be changed with `DSH_MEMORY_DIR` / `DSH_SESSIONS_DIR`.
- **`docs/压缩成本模型.md`** (Chinese) — why the trigger sits at 15%: the amortized cost `C(P)`, closed-form optimum `P*`, measured parameters and three caveats (compaction breaks the cache / H is only an estimate / a new session is not compaction).

## License

MIT
