# 会话瘦身工具箱 · 给 AI 看的使用说明

> 路径约定：文中 `/sdcard/dsh` 是 Android 上的工作区示例；换位置时把 `WS` 环境变量指到你的工作区即可（工具里凡是从 `$WS`/`$DSH_HOME` 推出来的路径都会跟着变）。


> 你拿到的是一套**已经在本机验证过**的工具和流程，用来把一个大到打不开的
> DSH 会话日志（`session.v4.jsonl.zstd`）瘦身成能装、能开、能聊的包。
> 照着做就行，不要自己改进流程。有拿不准的地方先问人，不要猜。

---

## 0. 先搞清楚这套东西治什么病

DSH 的会话日志只追加不删。它会撞上两堵墙：

| 墙 | 数值 | 撞上会怎样 |
|---|---|---|
| **内存墙** | 事件条数 × 4~6 KB，堆上限约 1.5 GB | 打不开，或一开就 OOM 崩 |
| **窗口墙** | 窗口 1,048,576 token，预留 256,000 给回答，历史只能用 792,576 | `CONTEXT_WINDOW_EXCEEDED` |

实测参照（同一台机器）：

| 版本 | 事件数 | 裸加载 | 真机常驻 | 真机峰值 |
|---|---|---|---|---|
| 原始全量 | 223,988 | — | 919 MB | 1,215 MB |
| 合并 step + 21帧 | 97,654 | 255 MB | 552 MB | 835 MB |
| + 1000 行/帧 | 97,654 | 270~275 MB | 600 MB | 609 MB |

**「裸加载」和「真机」差约 300 MB，那是 DSH 自身（插件、工具表、投影缓存）。**
两个数不能互相引用，写预期时必须说明是哪条路径。

---

## 1. 这套工具在哪个目录

装好之后在 `<工作区>/history/tools/`（默认 `/sdcard/dsh/history/tools/`）：

| 文件 | 干什么 |
|---|---|
| `一键瘦身.sh` | **入口**。解压→生成→切帧→校验→打包，一条命令 |
| `瘦身生成器.py` | 合并 step、外置工具输出、对话指针化、重排 seq/turn/step |
| `解压.mjs` | 多帧 zstd → 纯 jsonl（不依赖 `zstd` 命令） |
| `切帧.mjs` | 纯 jsonl → 多帧 zstd（**第一帧只有 header**） |
| `验会话.mjs` | 用 DSH 自己的 restore 严格校验 |
| `首帧检查.mjs` | 装之前体检：首帧、seq、turn/step、附件、header 身份 |
| `抹上下文.cjs` | 追加一条 `surfaceOp.replace` 抹掉表面，旧字节不动 |
| `切块.py` / `取块.py` | 生成/读取块索引（指针里的地址对应的原文）。kind 四类：chat / think / call / tool，`取块.py N 思考` 单独取思考链 |

---

## 2. 标准流程

### 2.0 什么时候该做

会话文件 **> 8 MB** 或 **轮数 > 3000** 时做一次。不到就别动。

**必须冷改**：DSH 正开着那个文件时改它，进程会按内存状态把文件覆盖回去。
所以流程里一定包含「停 DSH」和「重启」。

### 2.1 瘦身（生成包）

```bash
bash <tools>/一键瘦身.sh <源会话.v4.jsonl.zstd> [轮数 all] [每帧行数 1000]
```

产出 `out-<时间戳>/`：`session.v4.jsonl.zstd` + `安装.sh` + `说明.txt` + `verify.log`。
任一步失败会立刻退出，不会带半成品往下走。

**最近几轮要原样留着**（要接着聊的会话必须这样）：

```bash
KEEP_TAIL=6 bash <tools>/一键瘦身.sh <源> all 1000
```

`KEEP_TAIL=N` = 最近 N 轮不做指针化、也不外置工具输出，连 `tool/call` `tool/result`
一起保留。不设的话整份都会压成一行索引，新窗口接过来说不出"我们刚才在干什么"。

**跑完先看两件事**：
1. `verify.log` 最后一行必须是 `OK 事件数 …`
2. `node <tools>/首帧检查.mjs <包里的 zstd>` 必须全部 ✅

### 2.2 装

```bash
# ① 先备份现在那份
cp -p ~/.dsh/sessions/*/session-<id>/session.v4.jsonl.zstd \
      /sdcard/dsh/backups/瘦身前-$(date +%m%d%H%M).zstd

# ② 停 DSH（App 里停，不要 kill -9）

# ③ 装
cd out-<时间戳> && bash 安装.sh

# ④ 起 DSH，打开会话，发一句话
```

### 2.2b 看守（可选，让它自己盯）

```bash
bash <tools>/看守.sh [阈值MB，默认8]
```

低于阈值：只报当前大小，什么都不做。
到阈值：自动拍快照 → 出一份带 `KEEP_TAIL=8` 的瘦身包 → 跑预检 → 打印三条安装命令。
**它不会自己装**（装必须停 DSH），也永远不碰正在用的那份文件。

### 2.3 抹上下文（可选，只在需要时）

**它删的不是日志，是"模型看得见的那串"。**

做法是往文件末尾**追加一条** `user/message`，带 `surfaceOp.replace`，
把「表面」的第 2 个到最后一个节点整体替换成这一条。旧事件一条不删，
行数是 `+1`，seq 连续。表面第一节点（系统提示）不替换，所以会话起来仍带系统提示。

「表面」只认五类事件：`system/message`、`developer/message`、`user/message`、
`assistant/message`、`tool/result`。

```bash
# 0. 备份（必做，这就是回滚点）
cp -p <会话文件> /sdcard/dsh/backups/抹前-$(date +%m%d%H%M).zstd

# 1. 停 DSH（App 里停，不要 kill -9）

# 2. 先只看不写
node <tools>/抹上下文.cjs <会话文件> "上下文已清空" --dry
#    看输出里的 surfaceNodes 和会被遮掉的节点数

# 3. 真跑
node <tools>/抹上下文.cjs <会话文件> "上下文已清空"

# 4. 体检（必须过）
node <tools>/验会话.mjs <会话文件>

# 5. 起 DSH
```

**注意事项**

- **必须停 DSH**。进程在跑的时候抹，它会按内存状态把文件写回旧内容，
  你会以为没生效，然后反复抹。
- **抹上下文 ≠ 瘦身，别混**。`KEEP_TAIL=N` 是瘦身阶段的事（最近 N 轮留原文）；
  抹上下文是在此之上把「看得见的表面」整个换掉。两个一起用 =
  新窗口能接着聊最近 N 轮，更早的只剩指针。
- 抹完表面只剩「一条说明 + 系统提示」。模型要查以前，得靠块索引
  （`取块.py`）或原始日志。**所以块索引必须先建好**，否则抹完就真查不到了。
- **可以重复抹**：再跑一次会先把上一次 `replace` 遮掉的节点折叠掉再替换，
  不会越积越多。
- 抹完**不代表内存降**。事件还在，条数没变；它省的是上下文 token，不是内存。
  要降内存走第 1 层（合并条数）。

**两条真实报错（真踩过）**

1. **保留了 tool-call 声明、却把 `tool/call` 事件删了**
   → 校验报错。指针化时 `tool/call` 和 `tool/result` 必须成对处理。
2. **把 delivery 之类的噪音一起留在表面里**
   → 报 `throughSeq must precede its marker`。表面只留上面那五类，别混别的。

### 2.4 清 request/header 冗余（可选，降内存的第二刀）

日志里 `request/header` 事件常占三到四成（今天实测 684 条 × 55 KB = 37 MB），
是每次请求的完整工具定义快照，**内容几乎一样，模型从不看**。

做法（事件条数、seq、type、time 全不动，只改 `data.header.tools`）：

1. 先扫 `developer/message`，建 `data.headerSeq → [toolName…]` 的引用表
2. 每个 `request/header`：
   - 没被引用的 → **删掉 `header.tools` 字段**（不能设成 `[]`）
   - 被引用的 → `tools` 只留被点名的那些
3. `header` 里其余字段（`config` 等）保留

实测：同 102 帧，峰值 288 → 225 MB，文件 11.16 → 9.32 MB。

### 2.5 删 replayState（可选，第三刀）

`assistant/message` 的 `data.message.source.replayState` 只用于回放，删掉不影响对话。

**`usage` 字段不能删**——它是 token 账本，删了界面上的 token 数会错。

实测：225 → 212 MB。

---

## 3. 坑（每条都是真踩过的）

### 3.1 第一帧必须只有一行 header ★ 最常见

DSH 源码 `assertIndependentHeaderFrame`（`dsh-session-persistence-jsonl/lib/index.js:1897`）
要求第一帧解出来**恰好是一行 header**，多一行就报
`corrupt Zstandard session log: first frame is not exactly one header line`。

`切帧.mjs` 已经处理了。如果你用的是别的切帧方式，必须自己保证。
自查：`node 首帧检查.mjs <文件>`，第一项必须是 ✅。

### 3.2 header 的 id / cwd 必须和磁盘位置一致

- 目录名必须是 `session-<header.id>`
- 分组目录名必须是 `--` + cwd（`/`、`\`、`:` 折成 `-`）+ `--`
- 否则报 `requested id "X" does not match header id "Y"` 或 `header id and cwd identify "…"`

### 3.3 附件对象不在 → 假装"网络失败"

能打开、一发消息就 `DeepSeek Messages transport failed`，十有八九是会话里引用的
image 块指向 `~/.dsh/attachments/v1/objects/<sha前2位>/<sha>`，文件不在了 → ENOENT
被包成 TRANSPORT。`瘦身生成器.py` 已把 image 块换成一行文字索引。
`type:"file"` 的块不用管（只渲染成句柄，不读字节）。

### 3.4 事件骨架不能乱删

- `turn/start…turn/end` 成对、每轮 `step` 从 1 连续
- `tool/call ↔ tool/result` 的 callId 配对
- `seq` 从 0 连续
- 开头的 `system/message` 不能删
- 带 `llm/retry` 的轮**不能合并 step**（同 turn 不同 step 的 retry 链会撞 attempt 号）

生成器已经处理这些；你要做的是**别绕过它手改**。

### 3.5 环境类（换机器会变）

- 有的环境 `/tmp` 不可写 → 用 `$TDSH_ROOTFS/tmp` 或工作区目录
- 有的环境没有 `zstd` 命令 → 用 `解压.mjs`（Node 24 自带 zlib）
- 脚本用 `bash` 跑，`sh` 不支持 `set -o pipefail`
- `/sdcard` 是 FUSE，**不支持软链接**
- 校验时别用 `grep -q` 配 `pipefail`（会误判失败），先重定向到文件再 grep

---

### 3.6 不要在正在跑的会话上替换文件 ★ 2026-12-09 崩了两次

这是那天所有崩溃的唯一根因，放在坑里单独说。

DSH 进程持有会话文件的 fd，**写偏移钉在文件末尾**。你拿一个更小的新文件
`cp` 覆盖它，文件被截短，但进程的记忆里偏移还在老位置，下一次写就落在
空洞后面 → 尾部撕裂 → 会话打不开，或者进程直接崩。

`mv` 原子替换安全一点（进程继续写旧 inode），但**替换到重启之间新发生的事件
会写进已经没人读的旧 inode**，等于丢掉那一段。

**唯一安全的做法：停服务 → 换文件 → 起服务。**

而且这件事**不能由正坐在这个会话里说话的 AI 自己做**——它自己就在那个进程里。
必须换一个位置执行：App 的容器终端（服务没起时的空窗）、或另一个人。

### 3.7 request/header 的结构有硬要求

改 `request/header` 时会连着撞三堵墙，顺序碰到的：

1. `data` 整个换成占位符 → `format v4 request/header requires data and header objects`
   （`data` 和 `data.header` 都必须还是对象）
2. `data.header.tools = []` → `must omit empty tools`
   （空数组不行，必须把 `tools` 这个键删掉）
3. 清掉 tools、但 `developer/message` 的 `tool-addition` 引用了它
   → `tool-addition "xxx" must name exactly one tool in headerSeq N`
   （先收集引用，再决定每条留哪些工具）

### 3.8 容器 mtime 是 UTC

文件显示 `08:42`，北京时间是 `16:42`。所有「几点几分」的判断都要 +8，
不然交接、压缩点、日志时间轴全会错位。

### 3.9 重排 seq = 换了一套编号空间 ★ 2026-12-09 补

合并 step 后 `seq` 全部重编。同类坑在成熟系统里有名字：SQLite `VACUUM` 会改
无显式主键表的 `ROWID`；Kafka compaction 会留 offset 空洞，读取方可能早依赖原 offset。

本机的 `seq` 只有 DSH 自己用、没有外部游标，**现状风险低**。但要做「按 seq 续读 /
增量校验 / 按 offset 导出」之前，**先留一份旧号→新号的映射**，否则老游标会静默落错位。

### 3.10 合并 step 删的东西没有第二份 ★ 2026-12-09 补

删之前问：**这条还有没有副本？**

- `tool/call` ↔ `tool/result` 的配对：拆开就报错，配错整个会话废；
- 每次重试（`llm/retry`、`assistant/attempt`）、每步自己的中间请求头、
  fork/分支锚点、step 中间状态：**只有全量原件里有**，删了就永久救不回。

所以：**`backups/session-*-FULL-*.jsonl.zstd` 不在，就不许跑瘦身。**

### 3.11 「能读」不等于「能接着写」★ 2026-12-09 补

`验会话.mjs` 走的是 restore（读），**证明不了新文件还能被追加**。
2026-12-09 两次崩溃都是「读通过、写坏掉」。

所以加两道，缺一不可：

```bash
zstd -t <新文件>              # 解到物理 EOF，期望 OK
zstd -dc <新文件> | tail -1   # 最后一条应是 turn/end（其后可能跟零星 job/registered），seq = 预期末号
```

换上去、说过一句话之后，再查一次文件末尾：**新事件的 seq 必须 = 末号 + 1**。
对不上或工具结果变 `unknown` → 立刻停，回滚。

---

## 4. 验收（四步，缺一不可）

1. **机器查**：`首帧检查.mjs` 全 ✅
2. **完整性**：`zstd -t` 报 OK，且 `zstd -dc | tail -1` 是 `turn/end`、seq 对得上
3. **能开**：重启后打开会话，不报 `corrupt`
4. **能聊**：发一句话能出字，**且文件末尾新事件的 seq 接着上**（这条是「能写」的证据）
   - `corrupt …` → 回 3.1 / 3.2
   - `transport failed` → 回 3.3
   - 结果变 `unknown` / seq 断 → 立刻回滚，别重试

---

## 5. 回滚

```bash
cp -p /sdcard/dsh/backups/瘦身前-*.zstd \
      ~/.dsh/sessions/<分组>/session-<id>/session.v4.jsonl.zstd
# 重启 DSH
```

安装脚本自己也会在会话目录里留一份 `.bak-<时间戳>`，但那会越堆越多，定期清。

---

## 6. 不要做的事

- 不要改 `/opt/.../node_modules/@deepseek-ai/` 下的任何文件（那是内核）
- 不要删 `/sdcard/dsh/backups/` 和 `history/day/` 里的原件
- 不要在 DSH 运行时覆盖会话文件
- 不要在缺全量原件的情况下跑瘦身（见 3.10）
- 不要绕过生成器手改 seq / turn / step
- 拿不准就停下问人，不要自己发明一套"看起来能过"的改法

---

## 7. 附：已知的下一步（还没做）

- **减条数到硬底**：一轮最少要 `turn/start`、`step/start`、`user/message`、
  `assistant/message`、`step/end`、`turn/end` 六样，再少 restore 会拒。
  8928 轮的下限约 5.4 万事件。第 1 层已证明能改结构，但没试到极限。
- **按需加载（「水车」）**：让加载器每轮只留一个空壳，正文按需取。完整构想、三个落点、成败判据只在《/sdcard/dsh/会话寿命-操作手册与坑-20261209.md》§8 第 2 条——别在这里另起一份。
  文件层做不到（DSH 读一次就全在内存），要么改加载器，要么找插件钩子。
- DSH 自带 `dsh-spill` / `dsh-spill-local` / `dsh-spill-policy` 三个包，
  可以把大工具输出在**写入时**换成文件地址。但这只降文件体积和上下文，
  **不降事件条数**，所以内存该涨还是涨。需要时再研究，别默认它替代瘦身。

**一句话的账**：清内容清到底，剩下的全是条数税（实测每个事件约 2.1 KB 固定开销）。
10 万事件 = 212 MB，跟正文空不空关系不大。要再降，只能减条数。
