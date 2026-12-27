# dsh-session-slim

DSH（DeepSeek Harness）会话日志瘦身工具箱：把已经胀到打不开的 `session.v4.jsonl.zstd`，压到能装、能开、能聊；**老的日志一条不删**。

**English**: [README.en.md](README.en.md)

> 实测环境：DSH 0.3.0-rc.4 · Node 24 · 一加 PLF110 / Android 16（proot 容器）。
> 工具本身只用 Node + Python 标准库，全程离线，不需要 zstd 命令。

---

## 它治什么病

DSH 的会话日志只追加不删。聊得久了会撞上两堵墙：

| 墙 | 数值 | 撞上会怎样 |
|---|---|---|
| **内存墙** | 事件数 × 4~6 KB，堆上限约 1.5 GB | 打不开，或一开就 OOM 崩 |
| **窗口墙** | 窗口 1,048,576 token，预留 256,000 给回答，历史只能用 792,576 | `CONTEXT_WINDOW_EXCEEDED` |

同一台机器上的实测（22 万轮左右的大会话）：

| 状态 | 事件数 | 裸加载 | 真机常驻 | 真机峰值 |
|---|---|---|---|---|
| 原始全量 | 223,988 | — | 919 MB | 1,215 MB |
| 合并 step + 21 帧 | 97,654 | 255 MB | 552 MB | 835 MB |
| + 1000 行/帧 | 97,654 | 270~275 MB | 600 MB | 609 MB |

「裸加载」与「真机」差约 300 MB，那是 DSH 自身（插件、工具表、投影缓存）；报数时别把两个数混着引。

---

## 它做了什么（三层 + 可选三刀）

### 第一层：瘦身（减条数、减体积）

`tools/瘦身生成器.py`：

- **合并 step**：同一 turn 的多个 step 合并（`llm/retry` 的轮不并）；
- **外置长工具输出**：换成 `〔… 第N轮〕` 指针，正文进块索引；
- **对话指针化**：user / assistant 正文换成一行索引（谁、何时、开头字、第几轮）；
- **图片块换成一行文字索引**：图片对象不在日志里（缺了会假装 transport failed）；
- **重排 seq / turn / step**，让结构仍然合法；
- **`KEEP_TAIL=N`**：最近 N 轮原样保留（不指针化、不外置），接着聊的时候新窗口能看出「刚才在干嘛」。

**指针要能兑现**：瘦身之前必须先跑 `tools/切块.py` 把原文切成块（`history/blocks/NNNN.jsonl`，NNNN = 轮号 // 100），之后再靠 `tools/取块.py` 取回。切块是增量的，已有的轮不重切。

### 第二层：切帧

`tools/切帧.mjs`：把纯 jsonl 切成多帧 zstd。**第一帧必须只装 header 一行**（DSH 源码里的硬断言，多一行就报 `first frame is not exactly one header line`），其余按每帧 N 行切。

### 第三层：抹上下文（可选，减 token 不减内存）

`tools/抹上下文.cjs`：往文件末尾**追加一条**带 `surfaceOp.replace` 的 `user/message`，把「表面」（模型看得见的那串）从第 2 个到最后一个节点整体替换成这条说明。

- 旧事件**一条不删**，行数 +1，seq 连续；
- 表面只认五类事件：`system/message` / `developer/message` / `user/message` / `assistant/message` / `tool/result`；
- 可以重复抹（会先把上一次 replace 遮掉的节点折叠掉再替换）；
- **抹之前块索引必须先建好**，否则抹完真查不到了。

### 可选三刀（`docs/给AI看-使用说明.md` §2.4 / §2.5）

- **清 `request/header` 里重复的 tools**：没被引用的删 `header.tools` 字段（不能设成 `[]`），被引用的只留被点名的。实测 11.16 → 9.32 MB，峰值 288 → 225 MB。
- **删 `replayState`**：`assistant/message` 的 `data.message.source.replayState` 只用于回放。实测 225 → 212 MB。**`usage` 不能删**（token 账本）。
- 这些只改 `data` 内部，不改事件条数。

---

## 快速开始

前置：Node ≥ 24（自带 zlib zstd）、Python 3。**全程离线。**

约定环境变量（可选）：`WS`＝工作区（默认 `/sdcard/dsh`）；`DSH_HOME` 默认 `~/.dsh`。

```bash
# 0. 把工具箱装到 $WS/history/tools/
bash tools/装到本机.sh

# 1. 先留全量原件（没有它不许瘦身）
cp -p ~/.dsh/sessions/<分组>/<会话id>/session.v4.jsonl.zstd \
      $WS/backups/session-<id>-FULL-$(date +%Y%m%dT%H%M).jsonl.zstd

# 2. 出一包（只读原件 + 另存副本，不动正在用的那份）
KEEP_TAIL=6 bash $WS/history/tools/一键瘦身.sh \
      $WS/backups/session-<id>-FULL-*.jsonl.zstd all 1000

# 3. 看 verify.log 最后一行是不是 OK，再跑首帧检查
node $WS/history/tools/首帧检查.mjs $WS/history/tools/out-<时间>/session.v4.jsonl.zstd

# 4. 停 DSH（在 App 里停，不要 kill -9）→ 安装
sh $WS/history/tools/安全安装.sh $WS/history/tools/out-<时间>

# 5. 起 DSH，打开会话，发一句话；再看文件末尾新事件 seq 是否 = 末号 + 1
```

**可选：看守**（自己盯大小、到线出包，但永远不自己装）：

```bash
bash $WS/history/tools/看守.sh 8     # 阈值 MB
```

**一条命令抹上下文**（窗口快满、模型开始「记不住」时用；自动做完：找会话 → 停 DSH → 备份 → 清索引 → 生成交接书 → 追加抹除帧 → 严格校验）：

```bash
sh $WS/history/tools/wipe.sh --dry     # 先看它会动谁，一个字节不改
sh $WS/history/tools/wipe.sh           # 真抹（--yes 不问；-s <id前几位> 指定会话；--note 文件 用自己的交接书）
# 抹完去 App 里「手动重启」DSH
```

> 想拆开手动做也行：
> ```bash
> node $WS/history/tools/抹上下文.cjs <会话文件> "上下文已清空" --dry
> node $WS/history/tools/抹上下文.cjs <会话文件> "上下文已清空"
> node $WS/history/tools/验会话.mjs <会话文件>
> ```
> 记住：**抹之前块索引（`切块.py`）必须先建好**，否则抹完旧内容就真查不到了。

---

## 工具一览（`tools/`）

| 文件 | 干什么 |
|---|---|
| `一键瘦身.sh` | 入口：解压 → 切块 → 生成 → 切帧 → 校验 → 打包 |
| `瘦身生成器.py` | 合并 step、外置工具输出、对话指针化、重排 seq/turn/step |
| `切块.py` / `取块.py` | 指针的原文块索引：生成 / 读取（chat / think / call / tool 四类） |
| `解压.mjs` | 多帧 zstd → 纯 jsonl（不依赖 zstd 命令） |
| `切帧.mjs` | 纯 jsonl → 多帧 zstd（第一帧只有 header） |
| `验会话.mjs` | 用 DSH 自己的格式校验器严格校验 |
| `首帧检查.mjs` | 装之前只读体检：首帧、seq、turn/step、附件、header 身份 |
| `安全安装.sh` | 检测 DSH 已停 → 备份 → 安装 → 清锁/索引 → 体检 |
| `回滚这一包.sh` | 换回装之前那份（先停 DSH，会再备份当前文件） |
| `看守.sh` | 会话大于阈值时自动出包 + 预检（不自动装） |
| `wipe.sh` | 一条命令抹上下文：停 DSH → 备份 → 清索引 → 生成交接书 → 追加 → 校验 |
| `抹上下文.cjs` / `抹前摘要.mjs` | 追加 surfaceOp.replace 抹掉表面 / 生成「交接书」摘要 |
| `在写吗.sh` | 判「现在还有没有人在写这个会话文件」 |
| `查会话哪去了.sh` | 只读：这条会话在哪、多大、有没有备份、索引在不在 |
| `全量体检.mjs` | 扫所有会话，找坏的那个（侧栏「暂无会话」时先用它） |
| `工作区体检.mjs` / `重建工作区.mjs` | workspace.json 与会话对不上时的检查 / 重建 |
| `扫错位会话.mjs` | 找「目录分组名 ≠ header.cwd 推出的分组」的会话 |
| `拆首帧.mjs` | 修「首帧不是纯 header」的会话文件 |
| `装到本机.sh` | 把本仓库 `tools/` 下的脚本复制到 `$WS/history/tools/` |

更细的流程、逐条踩过的坑、验收四步、回滚，见 [`docs/给AI看-使用说明.md`](docs/给AI看-使用说明.md)；安装/抹除的实测步骤见 [`docs/操作手册-安装与抹除.md`](docs/操作手册-安装与抹除.md)。

---

## 铁律（每条都是真踩过的）

1. **必须冷改**：停 DSH → 换文件 → 起 DSH。DSH 开着时 `cp` 覆盖 = 尾部撕裂 = 会话坏掉（2026-12-09 崩了两次）。
2. **没有全量原件备份，不许瘦身**。合并 step 删掉的重试、中间请求头、分支锚点只在全量里。
3. **第一帧只能是一行 header**。
4. `header.id` 必须等于目录名 `session-<id>`；`header.cwd` 推出来的 `projectKey` 必须等于分组目录名。
5. 事件骨架不能乱删：`turn/start ↔ turn/end` 成对、step 从 1 连续、`tool/call ↔ tool/result` 的 callId 配对、`seq` 0..N-1 连续、开头的 `system/message` 不能删。
6. **能读 ≠ 能接着写**：`验会话.mjs` 过了还要发一句话，确认文件末尾新事件的 seq = 末号 + 1。
7. 别绕过生成器手改 seq / turn / step。
8. 图片对象不在 → 发消息时报 `transport failed`（生成器已把 image 块换成文字索引）。
9. `zstd -t` 要能过；`zstd -dc | tail -1` 应是 `turn/end`（其后可能跟零星 job/registered）。
10. `seq` 重排会换编号空间：别拿老 seq 当游标；需要的话先留旧号→新号映射。
11. 换机器/换 DSH 版本，先拿一份副本验过再动真的。

---

## 验收（四步，缺一不可）

1. `node 首帧检查.mjs <新文件>` 全部 ✅
2. `zstd -t <新文件>` 报 OK；`zstd -dc <新文件> | tail -1` 是 `turn/end`、seq 对得上
3. 重启后能打开会话，不报 `corrupt`
4. 发一句话能出字，**且文件末尾新事件 seq 接着上**

失败时：`corrupt …` → 查 3.1/3.2；`transport failed` → 查附件；结果变 `unknown` / seq 断 → 立刻回滚。

## 回滚

```bash
sh tools/回滚这一包.sh <会话id>
# 或手动：
cp -p $WS/backups/瘦身前-*.zstd ~/.dsh/sessions/<分组>/session-<id>/session.v4.jsonl.zstd
```

安装脚本自己在会话目录也会留 `.bak-<时间戳>`。

---

## 已知限制 / 还没做的

- **只验证了 DSH 的 session.v4 格式**（内核 0.3.0-rc.4 / Android 16 实测）。换版本请先用副本验。
- **抹上下文省 token，不省内存**：事件还在、条数没变。要降内存走第一层。
- 减条数到硬底（每轮最少 6 条事件）只证明了能改结构，没试到极限。
- 按需加载（「水车」）没做——文件层做不到，要么改加载器，要么找插件钩子。
- DSH 自带 `dsh-spill*` 包能在**写入时**把大工具输出换成地址，但只降体积/上下文，**不降事件条数**。
- 这套不是通用的聊天日志压缩器；它贴着 DSH 的事件模型写，别拿去套别的格式。

---

## 相关：压缩闸门与压缩成本公式

- **`compact-gate/`** —— 配套的 DSH 插件「压缩闸门」：上下文到线（默认 15% 提醒 / 30% 硬墙 / 80% 系统兜底）先通知模型，**模型点头才压**；手滑 `/compact` 或系统自动到线也先问。另带「副本标记」。装法：放进 profile 的 `node_modules/` 并在 profile 的 `package.json` 加依赖（或走插件管理器）。它默认对接记忆库的几个辅助脚本（体检 / 时窗 / 台账 / 交接），没有时会自动跳过；`DSH_MEMORY_DIR` / `DSH_SESSIONS_DIR` 可改路径。
- **`docs/压缩成本模型.md`** —— 压缩点为什么选在 15%：`C(P) = α·P·(1+r)/2 + w + [C_comp + r·P]·w/(P·(1−r))`，最优 `P*` 的闭式解、实测参数与三个坑（压缩会打断缓存 / H 只能估 / 换会话≠压缩）。

## License

MIT

---

## FAQ

**Q：这是「清 stream 还是 message」？**
A：都不是「清」。它动的是 `session.v4.jsonl.zstd` 里的事件流（一行一个事件：`user/message` / `assistant/message` / `tool/call` / `tool/result` / `request/header` / `step/start` …）。瘦身把事件合并、把长内容换成指针；抹上下文只换「模型看得见的那串表面」——旧事件一条不删。

**Q：是插件吗？需要装什么？**
A：不是插件，是一组脚本（Node ≥ 24 + Python 3，零第三方依赖、离线）。装进工作区的 `history/tools/` 就能用；换文件那一步必须由人停掉 DSH 再跑。

**Q：跟记忆插件（如 dsh-memory）什么关系？**
A：没关系、也不依赖。记忆插件决定「给模型喂什么」；这套解决「会话文件本身太大」。

**Q：会治「思考链复读」吗？**
A：不治。这套只负责把会话压小；复读通常是上下文污染 / 压缩策略的问题，不在本工具的范围。

**Q：清完就能一直聊下去吗？**
A：瘦身是减条数、减体积；抹上下文是减 token。真要长聊，还得配上按需的检索/记忆（比如从块索引 `取块.py` 取原文）。内存墙靠瘦身，窗口墙靠抹上下文 + 记忆。

**Q：窗口快满了、模型开始「记不住」了怎么办？**
A：先跑 `sh tools/wipe.sh --dry` 看一眼，再 `sh tools/wipe.sh`（它会先停 DSH、备份、生成一张交接书、追加抹除帧、用 DSH 自己的校验器验一遍），然后去 App 里手动重启。旧内容都还在，模型要查就用 `取块.py` 按轮号/关键词翻。
