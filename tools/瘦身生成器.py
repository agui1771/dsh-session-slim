import json, subprocess, sys, os

SRC = os.environ.get("SRC", "")
TOTAL = int(os.environ.get("TOTAL", "8928"))
# 只删“运行噪音”：它们不参与 turn/step/tool 关系，也不在 surface 上
DROP = {'session-log-deepseek/delivery-accepted', 'job/registered', 'job/settled',
        'agent/inbox/spliced', 'request/context', 'session/title-llm-request',
        'workspace/changes',
        'compaction/start', 'compaction/summary', 'compaction/prune', 'compaction/end',
        'tool/call', 'tool/result'}
ARR_REF = {'sourceEventSeqs', 'messageSeqs', 'shadowedSeqs'}
ONE_REF = {'headerSeq', 'throughSeq', 'beforeSeq', 'startSeq', 'endSeq', 'sourceEventSeq'}
SPAN_REF = {'shadowedRange'}



IMG_REPLACED = 0


def inline_images(o):
    global IMG_REPLACED
    """把 image 块换成一行地址索引。
    图片不在 session 日志里，是按 sha256 单独存的对象；缺对象时发消息会 ENOENT，
    被上层包装成 transport failed。换成文字后既能发得出去，又留着可追溯的路径。"""
    def fix(arr):
        global IMG_REPLACED
        if not isinstance(arr, list):
            return arr
        for i, c in enumerate(arr):
            if isinstance(c, dict) and c.get('type') == 'image':
                a = c.get('attachment') or {}
                aid = str(a.get('attachmentId') or '')
                h = aid.split(':', 1)[1] if ':' in aid else aid
                path = ('~/.dsh/attachments/v1/objects/%s/%s' % (h[:2], h)) if h else '?'
                arr[i] = {'type': 'text', 'text': '〔图片 · %s · %s · %sx%s · %sB · 原路径 %s〕' % (
                    a.get('name') or '无名', aid or '?', a.get('width') or '?',
                    a.get('height') or '?', a.get('bytes') or '?', path)}
                IMG_REPLACED += 1
        return arr
    d = o.get('data') if isinstance(o, dict) else None
    if isinstance(d, dict):
        fix(d.get('content'))
        if isinstance(d.get('message'), dict):
            fix(d['message'].get('content'))
    if isinstance(o, dict):
        fix(o.get('content'))



def externalize_heavy(o):
    """把不吃对话的重内容换成地址：工具输出、流式快照。
    目标不是省文件，是省 token——这些占全量 2765 万字符，是对话的 2.7 倍。"""
    t = o.get('type')
    d = o.get('data') or {}
    if t == 'tool/result':
        m = d.get('message') or {}
        for c in (m.get('content') or []):
            if isinstance(c, dict) and c.get('type') == 'text':
                x = c.get('text') or ''
                if len(x) > 120:
                    c['text'] = '〔工具输出 %d 字符，已外置〕' % len(x)
    if t == 'assistant/message':
        # stream 必须是数组（校验器要求），只能清空不能换成字符串
        st = d.get('stream')
        if isinstance(st, list) and st:
            d['stream'] = []



PTR_LEN = int(os.environ.get('PTR_LEN', '100'))
# 最近这么多轮**保持原样**，不做指针化、不外置工具输出。
# 给"要接着聊"的会话用：老轮次压成一行索引，最近几轮必须原样留着，
# 否则新窗口接过来说不出"我们刚才在干什么"。
KEEP_TAIL = int(os.environ.get('KEEP_TAIL', '0'))
PUNCT_STRONG = '。！？…；'
PUNCT_WEAK = '，、,.!?;:：'


def preview(txt, L=None):
    """指针里保留的开头。按标点/空格断开，绝不切半个词，也不切在反引号里；
    截了就加「…」，让人一眼看出这是索引不是正文
    （正文在 $WS/history/blocks，用取块.py 取）。
    以前硬切 28 字，会切出「node::OOMErro」这种半截词，看着像日志坏了。"""
    L = PTR_LEN if L is None else L
    s = ' '.join(txt.split())
    if len(s) <= L:
        return s
    cut = s[:L]
    floor = max(8, int(L * 0.6))
    pos = -1
    for chars in (PUNCT_STRONG, PUNCT_WEAK):
        for i in range(len(cut) - 1, floor - 1, -1):
            if cut[i] in chars:
                pos = i + 1
                break
        if pos > 0:
            break
    if pos < 0:
        sp = cut.rfind(' ')
        pos = sp if sp >= floor else L
    head = s[:pos]
    if head.count('`') % 2 == 1:          # 别把代码块切一半
        k = head.rfind('`')
        if k >= floor:
            head = s[:k]
    return head.rstrip() + '…'


def index_dialog(o, cur_turn=None):
    """把 user/assistant 的正文也换成一行索引。
    只留：谁说的、什么时候、开头几个字、第几轮。
    全文在 history/ 里，要读的时候用 history.py 取。"""
    import datetime
    t = o.get('type')
    if t not in ('user/message', 'assistant/message'):
        return
    d = o.get('data') or {}
    ts = o.get('time')
    when = ''
    if isinstance(ts, (int, float)):
        when = datetime.datetime.fromtimestamp(
            ts / 1000, datetime.timezone(datetime.timedelta(hours=8))
        ).strftime('%m-%d %H:%M')
    turn = d.get('turn')
    if turn is None:
        turn = cur_turn
    who = '他' if t == 'user/message' else '我'
    cont = d.get('content') if t == 'user/message' else (d.get('message') or {}).get('content')
    if not isinstance(cont, list):
        return
    txt = ''.join(c.get('text') or '' for c in cont if isinstance(c, dict) and c.get('type') == 'text')
    head = preview(txt) if txt.strip() else '（只调了工具）'
    line = '〔%s · %s · 「%s」 · 第%s轮〕' % (who, when, head, turn)
    # 只替换文字块；tool-call / reasoning 等结构块必须原样留着，
    # 否则报 "tool/call has no advertised tool lifecycle"
    keep = []   # 工具调用整组去掉，tool-call 声明也不能留
    newcont = [{'type': 'text', 'text': line}] + keep
    if t == 'user/message':
        d['content'] = newcont
    else:
        d['message']['content'] = newcont


def _open_src():
    """源可以是 .jsonl.zstd（用 zstd 命令流式解）或纯 .jsonl（直接开）。
    纯 jsonl 这条路是为没有 zstd 可执行文件的环境准备的：
    先用 解压.mjs 解成 .jsonl，再喂进来。"""
    if SRC.endswith('.zstd'):
        return subprocess.Popen(['zstd', '-dc', SRC], stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL).stdout
    return open(SRC, 'rb')


def _close_src(p):
    try:
        p.close()
    except Exception:
        pass


def retry_turns():
    """含 llm/retry 的 turn：这些轮不能合并 step，
    否则同 turn 内不同 step 的 retry 链会被压到同一坐标，attempt 序列打架。"""
    p = _open_src()
    bad = set(); cur = None
    for raw in p:
        if b'llm/retry' in raw:
            bad.add(cur)
        elif b'turn/start' in raw:
            try:
                cur = json.loads(raw)['data'].get('turn')
            except Exception:
                pass
    _close_src(p)
    return bad


def build(n, out, new_id, new_cwd):
    skip = max(0, TOTAL - n)
    turn_old = 0; new_turn = 0; head_open = False; head_end = False
    step_map = {}; step_counter = 0
    cur_turn = None
    BADTURN = retry_turns()
    cur_merge = True
    mp = {}; new_i = 0
    kept = 0; dangling = 0; dropped_empty = 0; pending_end = None
    p = _open_src()
    f = open(out, 'w', encoding='utf-8')
    first = True
    for raw in p:
        if first:
            h = json.loads(raw)
            if new_id: h['id'] = new_id      # 空 = 沿用源文件，不瞎改身份
            if new_cwd: h['cwd'] = new_cwd
            f.write(json.dumps(h, ensure_ascii=False) + '\n'); first = False; continue
        o = json.loads(raw)
        t = o.get('type')
        if t == 'turn/start':
            turn_old += 1
            if turn_old == 1:
                head_open = True
        # 保留会话开头的第一个 turn（里面有 system/message，不能丢），以及最近 N 轮
        keep_head = head_open and not head_end
        if turn_old <= skip and not keep_head:
            continue
        # 注意：head_end 必须在这个 turn/end 自己被保留之后才置位，
        # 否则会把它一起跳过，留下一个永远不关的 turn
        if t == 'turn/end' and head_open:
            head_end = True
        # 最近 KEEP_TAIL 轮：连 tool/call、tool/result 一起留着，
        # 否则 assistant 消息里的 tool-call 声明会找不到对应的生命周期事件。
        keep_recent = KEEP_TAIL > 0 and isinstance(cur_turn, int) and cur_turn > n - KEEP_TAIL
        # 最近几轮只多留工具事件这一对；别的噪音（delivery/job/compaction…）照旧丢，
        # 它们的 throughSeq 指向被删的邻居，留着会报 "must precede its marker"。
        if t in DROP and not (keep_recent and t in ('tool/call', 'tool/result')): continue
        # 压缩摘要那条 user/message 必须配 compaction/start；那组已经删了，它也不能留
        so = o.get('surfaceOp')
        if isinstance(so, dict) and so.get('op') == 'replace':
            continue

        if t == 'turn/start':
            new_turn += 1; step_map = {}; step_counter = 0
            cur_merge = turn_old not in BADTURN
            cur_turn = new_turn
        elif t == 'step/start':
            if step_counter >= 1 and cur_merge:
                # 这个 turn 已经有 step 了：合并，跳过这条。
                # 但它带的原 step 号必须登记到当前 step，否则后面事件里的
                # data.step=2/3… 会落回原值，与打开着的 step 不符。
                step_map[(o.get('data') or {}).get('step')] = step_counter
                pending_end = None
                continue
            step_counter += 1
            ostep = (o.get('data') or {}).get('step')
            step_map[ostep] = step_counter if cur_merge else ostep
        elif t == 'step/end' and cur_merge:
            # 先把暂存的上一个 step/end 丢掉（同 turn 内合并）
            pending_end = o
            continue

        def walk(x):
            nonlocal dangling
            if isinstance(x, list):
                for v in x: walk(v)
                return
            if not isinstance(x, dict): return
            for k in list(x.keys()):
                v = x[k]
                if k == 'seq': continue
                if k in ARR_REF and isinstance(v, list):
                    lost = sum(1 for q in v if isinstance(q, int) and q not in mp)
                    dangling += lost
                    x[k] = [mp[q] for q in v if isinstance(q, int) and q in mp]
                elif k in ONE_REF and isinstance(v, int):
                    if v in mp: x[k] = mp[v]
                    elif k == 'sourceEventSeq': x.pop(k, None)
                elif k in SPAN_REF and isinstance(v, dict):
                    for kk in ('start', 'end'):
                        if isinstance(v.get(kk), int) and v[kk] in mp: v[kk] = mp[v[kk]]
                elif k == 'surfaceOp' and isinstance(v, dict):
                    for kk in ('startSeq', 'endSeq'):
                        if isinstance(v.get(kk), int):
                            v[kk] = mp.get(v[kk])
                    if v.get('op') == 'replace' and (v.get('startSeq') is None or v.get('endSeq') is None):
                        x[k] = 'append'
                elif k == 'turn' and isinstance(v, int):
                    x[k] = new_turn
                elif k == 'step' and isinstance(v, int):
                    x[k] = step_map.get(v, v)
                else:
                    walk(v)

        old = o.get('seq')
        walk(o)
        inline_images(o)
        if not keep_recent:
            externalize_heavy(o)
            index_dialog(o, cur_turn)
        if isinstance(o.get('sourceEventSeqs'), list) and len(o['sourceEventSeqs']) == 0:
            dropped_empty += 1
            continue
        if t == 'turn/end' and pending_end is not None:
            pe = pending_end; pending_end = None
            pe['seq'] = new_i
            # pending_end 没走过 walk，turn/step 号要手动对上（合并后 step 恒为 1）
            pd = pe.get('data') if isinstance(pe.get('data'), dict) else None
            if pd is not None:
                if isinstance(pd.get('turn'), int): pd['turn'] = new_turn
                if isinstance(pd.get('step'), int): pd['step'] = 1
            pe.pop('seq', None); pe['seq'] = new_i
            new_i += 1; kept += 1
            f.write(json.dumps(pe, ensure_ascii=False, separators=(',', ':')) + '\n')
        o['seq'] = new_i
        if old is not None: mp[old] = new_i
        new_i += 1; kept += 1
        f.write(json.dumps(o, ensure_ascii=False, separators=(',', ':')) + '\n')
    _close_src(p); f.close()
    print(f"{n} 轮: 保留 {kept} 事件（丢空引用 {dropped_empty}），{os.path.getsize(out)/1048576:.1f} MB，悬空 {dangling}")
    if IMG_REPLACED:
        # 2026-12-10 鲸鲸那台实测（488 处）：换完这些图就真看不见了，只剩一行索引。
        # 不写这一行，下一个醒来的会以为自己瞎了。
        print(f"⚠ 图 {IMG_REPLACED} 处已换成文字索引：换完就看不见图了，只剩路径与尺寸。写交接时要写明这一条。")


def count_turns():
    """数源文件里有多少个 turn/start，省得手填 TOTAL。"""
    p = _open_src()
    n = 0
    for raw in p:
        if b'"turn/start"' in raw:
            n += 1
    _close_src(p)
    return n


if __name__ == '__main__':
    n = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] != 'all' else 0
    if n == 0:
        n = count_turns()
        TOTAL = n
    out = sys.argv[2] if len(sys.argv) > 2 else '/tmp/slim-out.jsonl'
    new_id = sys.argv[3] if len(sys.argv) > 3 else os.environ.get('NEW_ID', '')
    new_cwd = sys.argv[4] if len(sys.argv) > 4 else os.environ.get('NEW_CWD', '')
    build(n, out, new_id, new_cwd)
