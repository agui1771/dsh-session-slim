# dsh-compact-gate 0.1.6

**只做一件事：到线先通知模型，他点头才压。**

规矩是用户定的，不是公式定的：

| 位置 | 干什么 |
| --- | --- |
| 15% | 开始提醒，模型自己判断「现在压」还是「再等等」 |
| 中间某格 | 模型在 `compact-next.txt` 第一行写个数，那一格单独响一次 |
| 30% | 硬墙：这轮结束前写好交接，然后压 |
| 80% | 系统兜底，到这儿不再讨论 |

**两条路都拦**：`compactNow()`（`/compact` 命令、手滑）和
`compactIfNeeded()`（按阈值自动）。没点头一律返回 null，同时把「有人要压」
送进会话。

## 工具

- `compact_status` —— 用量 / 补丁数 / 待决定（只读）
- `compact_ready` —— 点头，等这一轮结束再压
- `compact_hold` —— 说「先别压」

## 交接的规矩（不在插件里）

**提醒一响，先写 handoff，再看要不要压。** 顺序不能反：
写在「点头」后面的东西，紧急时最先被舍掉。
没看到交接写成功的返回，就不调 `compact_ready`。

## 副本标记（0.1.7 加）

分叉是**可逆**的（源会话一个字节都不动），所以不该上审批。真正会伤人的是
**他以为自己在跟原对话说话**——上次 33 小时，再上次 30 分钟。

判据不靠猜，源码里写死的：

```
fork 出来的会话：header.isSeeded === true  且  inheritedEventCount > 0
新建的普通会话： header.isSeeded === false 且  inheritedEventCount === 0
```

做法（两条一起，缺一条都不可靠）：

1. **在对话里直说（主路）** —— 注入一条提示，让这一轮回复的第一句就点破：
   这是副本、原对话在别处、两边互相看不到。**他读的是回复，所以这句必须在回复里。**
2. **改会话名（备选）** —— 名字改成 `⚠️副本·<原名>`，用 `sessionTitle.rename()`，
   它会 supersede 自动标题不会被覆盖。

**为什么不能只靠名字**：分叉出来的会话名往往只是后面多个「(1)」，
放尾巴上的东西没人会注意到。名字只当保险。

`fork-marked.json` 记处理过的 session id，只做一次。两个动作**有一个成功就算处理过**，
都失败就下一轮重试。

## 踩过的坑（别再踩）

1. **`inject: ['compaction']` 会永远 pending** —— 它被塞在 `cordis:group` 里、
   `isolate` 过，root 层看不见。只能懒取：pre-step 时从 fiber 的 `ctx` 拿。
2. **别拿 `ctx.get()` 的返回值做幂等** —— 每次返回新的可追踪代理，
   同一个引擎会被包几十层（实测 30 → 165）。用 fiber 的 `ctx` 当 key。
3. **`compactNow(agent, signal, commandId)` 的 `signal` 不能省** ——
   内部会 `signal.throwIfAborted()`，省了直接炸（2026-11-13 15:47 就死在这）。
4. **点头不能靠包装层里的 `granted` 传下去** —— 多层包装时外层清零、内层再拦。
   存下第一个 `compactNow.bind(engine)`，点头时直调，绕开所有包装。
5. **`engine.config` 是 deepFreeze 的** —— 只能整个换对象。
6. **注入的消息必须有 `role`** —— 少了服务端 400 掉整轮（2026-11-12 14:12 那场）。
7. **`compact_hold` 不能清 `pending`** —— 清了之后引擎那条路马上又喊一遍。

## 已验证

2026-11-13 15:54：`214k(20.4%)` → 点头 → 压到 `26k(2.4%)`，
日志 `点头 → 直接压：有返回`。30/30 引擎稳定打补丁。

## 文件

```
index.js        全部代码
cordis.patch.yml
```
日志：`/tmp/compact-gate.log`（一行一条，UTC）。

旧版本打包放在 `../../archive-tgz/`（`/root/.dsh/profiles/web/archive-tgz/`）。

## 0.1.8 改了什么（只改日志，不改行为）

自动那条路（`compactIfNeeded` 里放行）调 `realNow` 原来是裸调用，
失败时一行日志都不留 —— 18:21:43 那次就是这样：看到「点头放行」，
后面什么都没有，只能靠猜。现在包了 try/catch：

- 成功：`点头放行：有返回`
- 失败：`点头放行失败（许可留着，等轮询在空闲时重试）：<原因>`，并把 `granted` 还回去

原因大概率是 `manual compaction requires an idle agent with no waking queued work` ——
自动压缩发生在回合中途，机器永远不是空闲的，所以**这条路人根本压不了**；
真正干活的是一直在轮询等空闲的 `compact_ready`。
