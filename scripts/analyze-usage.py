#!/usr/bin/env python3
"""
QuietPair token 消耗与产出基线分析。

读取 transcript 日志（session-*.jsonl），输出 markdown 报告：
总量分源 / 按天 / 守望三层成本（decision 免费层、triage 分诊、深度分析）/
建议漏斗 / chat 历史累积 / 单文件消耗 top。

用途：改动 triage、分析、chat 链路前后各跑一次，对比基线判断改动是否省钱。

用法：
    python3 scripts/analyze-usage.py [日志目录]
    默认目录：~/Library/Application Support/Code/User/globalStorage/herta.quietpair/logs

输出即 markdown，可直接重定向存快照：
    python3 scripts/analyze-usage.py > docs/usage-baseline/$(date +%F).md

注意：usage 事件依赖网关返回 usage 字段，不返回的调用不在统计内（UsageTracker 同口径）。
"""
import json
import os
import re
import sys
import glob
import collections
from datetime import datetime, timezone

DEFAULT_LOGS = os.path.expanduser(
    '~/Library/Application Support/Code/User/globalStorage/herta.quietpair/logs'
)


def load_sessions(logs_dir):
    """返回 [(date, [events])]，按文件名（即时间）排序。"""
    sessions = []
    for f in sorted(glob.glob(os.path.join(logs_dir, 'session-*.jsonl'))):
        events = []
        with open(f, encoding='utf-8') as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue  # 半截行（崩溃时最后一行可能不完整），跳过不致命
        sessions.append((os.path.basename(f)[8:18], events))
    return sessions


def median(sorted_vals):
    n = len(sorted_vals)
    if n == 0:
        return 0
    return sorted_vals[n // 2]


def pct(part, whole):
    return f'{part / whole * 100:.0f}%' if whole else '-'


def analyze(sessions):
    """纯数据归集，不碰格式。返回 dict，便于以后加测试或换展示层。"""
    by_source = collections.defaultdict(lambda: [0, 0, 0])  # source → [prompt, completion, calls]
    by_day = collections.defaultdict(lambda: [0, 0, 0])
    decisions = collections.Counter()  # (verdict, reason) → n
    analyses = []  # (day, file, tokens, n_suggestions, raw_fallback)
    shown_suggestions = 0
    shown_events = 0
    stale_events = 0
    viewed = 0
    feedback = collections.Counter()  # (rating, targetKind) → n
    feedback_detail = []              # 完整反馈事件，供逐条复盘
    chat_call_tokens = []
    cache = [0, 0, 0]  # [hit, miss, 有缓存字段的调用数]——DeepSeek 磁盘上下文缓存命中率

    for day, events in sessions:
        used = [False] * len(events)
        # 分析轮认领：end 事件向前找最近一条未认领的 companion usage（两者紧邻写入，见 extension.ts）
        for i, e in enumerate(events):
            if e.get('kind') == 'companion' and e.get('phase') == 'end':
                tokens = 0
                for j in range(i - 1, max(i - 50, -1), -1):
                    u = events[j]
                    if not used[j] and u.get('kind') == 'usage' and u.get('source') == 'companion':
                        used[j] = True
                        tokens = u.get('prompt', 0) + u.get('completion', 0)
                        break
                analyses.append((day, e.get('file', '?'), tokens, e.get('count', 0), bool(e.get('rawFallback'))))

        for i, e in enumerate(events):
            kind = e.get('kind')
            if kind == 'usage':
                src = e.get('source', '?')
                p, c = e.get('prompt', 0), e.get('completion', 0)
                for agg in (by_source[src], by_day[day]):
                    agg[0] += p
                    agg[1] += c
                    agg[2] += 1
                if isinstance(e.get('cacheHit'), int) or isinstance(e.get('cacheMiss'), int):
                    cache[0] += e.get('cacheHit', 0)
                    cache[1] += e.get('cacheMiss', 0)
                    cache[2] += 1
                if src == 'chat':
                    chat_call_tokens.append(p + c)
            elif kind == 'companion' and e.get('phase') == 'decision':
                decisions[(e.get('verdict', '?'), e.get('reason', ''))] += 1
            elif kind == 'metric':
                s = e.get('summary', '')
                m = re.match(r'metric: shown (\d+) suggestion', s)
                if m:
                    shown_events += 1
                    shown_suggestions += int(m.group(1))
                elif re.match(r'metric: \d+ suggestion\(s\) stale', s):
                    stale_events += 1  # 注意：stale 埋点有重复噪音（KNOWN_ISSUES 已登记），只看量级
                elif s.startswith('metric: viewed'):
                    viewed += 1
                elif s.startswith('metric: feedback'):
                    m = re.match(r'metric: feedback (\S+) \[(\w+)\]', s)
                    if m:
                        feedback[(m.group(1), m.group(2))] += 1
                if e.get('name') == 'feedback':
                    feedback_detail.append(e)

    # 未被分析轮认领的 companion usage = triage 分诊 + deepen 深化
    triage = []
    for day, events in sessions:
        used_ids = set()
        for i, e in enumerate(events):
            if e.get('kind') == 'companion' and e.get('phase') == 'end':
                for j in range(i - 1, max(i - 50, -1), -1):
                    u = events[j]
                    if j not in used_ids and u.get('kind') == 'usage' and u.get('source') == 'companion':
                        used_ids.add(j)
                        break
        for i, e in enumerate(events):
            if e.get('kind') == 'usage' and e.get('source') == 'companion' and i not in used_ids:
                triage.append(e.get('prompt', 0) + e.get('completion', 0))

    return {
        'by_source': by_source,
        'by_day': by_day,
        'decisions': decisions,
        'analyses': analyses,
        'triage': sorted(triage),
        'chat_call_tokens': sorted(chat_call_tokens),
        'shown_events': shown_events,
        'shown_suggestions': shown_suggestions,
        'stale_events': stale_events,
        'viewed': viewed,
        'feedback': feedback,
        'feedback_detail': feedback_detail,
        'cache': cache,
    }


def render(data, sessions, logs_dir):
    out = []
    w = out.append
    w('# QuietPair 用量基线报告')
    w('')
    w(f'- 生成时间：{datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}')
    w(f'- 日志目录：`{logs_dir}`')
    w(f'- 会话数：{len(sessions)}（{sessions[0][0]} → {sessions[-1][0]}）' if sessions else '- 会话数：0')
    w('')

    bs = data['by_source']
    tp = sum(v[0] for v in bs.values())
    tc = sum(v[1] for v in bs.values())
    tn = sum(v[2] for v in bs.values())
    w('## 总量（按来源）')
    w('')
    w('| 来源 | 调用 | prompt | completion | 合计 | 占比 |')
    w('| --- | ---: | ---: | ---: | ---: | ---: |')
    for src, (p, c, n) in sorted(bs.items(), key=lambda kv: -(kv[1][0] + kv[1][1])):
        w(f'| {src} | {n} | {p:,} | {c:,} | {p + c:,} | {pct(p + c, tp + tc)} |')
    w(f'| **总计** | **{tn}** | **{tp:,}** | **{tc:,}** | **{tp + tc:,}** | 100% |')
    w('')

    hit, miss, n_cached = data['cache']
    if n_cached:
        w('## 前缀缓存（DeepSeek Context Caching，命中价约 1/10）')
        w('')
        w(f'- 带缓存字段的调用 {n_cached} 次；命中 {hit:,} / 未命中 {miss:,} prompt tokens，'
          f'**命中率 {hit * 100 // max(1, hit + miss)}%**')
        w('')

    w('## 按天')
    w('')
    w('| 日期 | 调用 | 合计 tokens |')
    w('| --- | ---: | ---: |')
    for day, (p, c, n) in sorted(data['by_day'].items()):
        w(f'| {day} | {n} | {p + c:,} |')
    w('')

    # 守望三层
    ana = data['analyses']
    tri = data['triage']
    ana_tokens = sum(a[2] for a in ana)
    tri_tokens = sum(tri)
    sugg_total = sum(a[3] for a in ana)
    zero_rounds = sum(1 for a in ana if a[3] == 0)
    raw_fb = sum(1 for a in ana if a[4])
    w('## 守望（companion）三层成本')
    w('')
    blocked = sum(n for (v, _), n in data['decisions'].items() if v in ('delay', 'suppress'))
    w(f'- **decision 启发式**（免费层）：拦截 {blocked} 次（不花 token）')
    w(f'- **triage 分诊**（LLM 判 YES/NO）：{len(tri)} 次，共 {tri_tokens:,} tokens'
      f'（中位 {median(tri):,}/次）——占守望预算 {pct(tri_tokens, tri_tokens + ana_tokens)}')
    w(f'- **深度分析**：{len(ana)} 轮，共 {ana_tokens:,} tokens（中位 '
      f'{median(sorted(a[2] for a in ana)):,}/轮）')
    w(f'  - 建议产出 {sugg_total} 条 → 每条 {ana_tokens // max(sugg_total, 1):,} tokens（仅分析层）')
    w(f'  - 零产出轮次 {zero_rounds} 轮（{pct(zero_rounds, len(ana))}），其中解析失败（rawFallback）{raw_fb} 轮')
    w('')

    w('### decision 判定分布')
    w('')
    w('| 判定 | 原因 | 次数 |')
    w('| --- | --- | ---: |')
    for (v, r), n in data['decisions'].most_common():
        w(f'| {v} | {r} | {n} |')
    w('')

    # chat
    ct = data['chat_call_tokens']
    w('## chat')
    w('')
    if ct:
        w(f'- {len(ct)} 次调用，合计 {sum(ct):,} tokens，中位 {median(ct):,}，'
          f'p90 {ct[int(len(ct) * 0.9)]:,}，max {ct[-1]:,}')
    w('')

    # 单文件消耗
    byfile = collections.defaultdict(lambda: [0, 0, 0])
    for day, f, t, ns, rf in ana:
        byfile[f][0] += t
        byfile[f][1] += 1
        byfile[f][2] += ns
    w('## 单文件分析消耗 top 10')
    w('')
    w('| 文件 | tokens | 轮次 | 建议 |')
    w('| --- | ---: | ---: | ---: |')
    for f, (t, rounds, ns) in sorted(byfile.items(), key=lambda kv: -kv[1][0])[:10]:
        w(f'| {f} | {t:,} | {rounds} | {ns} |')
    w('')

    # 漏斗
    w('## 建议漏斗')
    w('')
    w(f'- 上卡事件 {data["shown_events"]} 次，共 {data["shown_suggestions"]} 条建议')
    w(f'- 用户查看（viewed）{data["viewed"]} 次')
    fb = data['feedback']
    if fb:
        w(f'- 主动反馈：' + '，'.join(f'{r}/{k} ×{n}' for (r, k), n in sorted(fb.items())))
    w(f'- stale 事件 {data["stale_events"]} 次（⚠️ 埋点有重复噪音，只看量级，见 KNOWN_ISSUES）')
    w('')

    # 反馈明细：👎 是用户明示的「值得研究」标注，逐条列出供复盘
    detail = data['feedback_detail']
    if detail:
        icon = {'up': '👍', 'down': '👎', 'note': '📝', 'cancel': '↩️'}
        w('## 反馈明细')
        w('')
        for e in sorted(detail, key=lambda x: x.get('ts', '')):
            ts = e.get('ts', '')
            try:
                local = datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone()
                ts = local.strftime('%m-%d %H:%M')
            except ValueError:
                pass
            rating = icon.get(e.get('rating', '?'), e.get('rating', '?'))
            kind = e.get('targetKind', '?')
            loc = f" `{e['file']}`" if e.get('file') else ''
            note = f" **{e['note']}** —" if e.get('note') else ''
            excerpt = ' '.join((e.get('excerpt') or '').split())[:80]
            w(f'- {ts} {rating} [{kind}]{loc}{note} {excerpt}')
        w('')
    return '\n'.join(out)


def main():
    logs_dir = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_LOGS
    if not os.path.isdir(logs_dir):
        print(f'日志目录不存在：{logs_dir}', file=sys.stderr)
        sys.exit(1)
    sessions = load_sessions(logs_dir)
    print(render(analyze(sessions), sessions, logs_dir))


if __name__ == '__main__':
    main()
