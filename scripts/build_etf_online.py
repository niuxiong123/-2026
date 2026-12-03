#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ETF 手机在线版数据管线（数据源：腾讯行情 ifzq 前复权 qfq）
=========================================================
- 标的池：etf_universe.json（54 只 A/H 股 ETF，全部纳入）
- 分位口径：近 10 年（最多 2500 个交易日）滚动价格分位，沿用现有 M4 口径
- 买入：分位 < 10%
- 卖出：分位 > 90% 进入高位；再用日线收盘确认（自高点回落 >= 10% 或 收盘 < MA250）
- 盘中：分位用当前价重算；日线趋势/卖出确认只用最近收盘（不拿盘中价当收盘）
- 缺腾讯前复权数据：标记“数据不足”，不混用其它数据源
输出：
  docs/etf-online/data.json      页面数据
  docs/etf-online/version.json   版本探针（页面每 60 秒检查）
"""
import bisect
import hashlib
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

BJ = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (ETF-Online/1.0)"
WINDOW = 2500          # 近 10 年交易日
MA_N = 250             # 年线
MIN_BARS = 60          # 少于 60 根日线视为数据不足
HIST_POINTS = 600      # 图表展示的最近交易日数量
BUY_PCT = 10.0
SELL_PCT = 90.0
DROP_CONFIRM = 0.10    # 自高点回落 10% 确认卖出

BASE = os.path.dirname(os.path.abspath(__file__))
IN_REPO_SCRIPTS = os.path.basename(BASE) == "scripts"
ROOT = os.path.dirname(BASE) if IN_REPO_SCRIPTS else BASE
UNIVERSE = os.path.join(BASE, "etf_universe.json")
OUT_DIR = os.environ.get("ETF_ONLINE_OUT") or (
    os.path.join(ROOT, "docs", "etf-online") if IN_REPO_SCRIPTS else BASE)


def now_bj():
    return datetime.now(BJ)


def prefix_of(code):
    return "sh" if code[0] in "569" else "sz"


def http_json(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "ignore"))


def fetch_chunk(pre, code, end):
    if end:
        param = "%s%s,day,2005-01-01,%s,800,qfq" % (pre, code, end)
    else:
        param = "%s%s,day,,,800,qfq" % (pre, code)
    ts = int(time.time() * 1000)
    # 腾讯前复权日线：newfqkline 为主，fqkline 为备（同为腾讯 qfq 口径）
    urls = [
        "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=%s&_=%d" % (param, ts),
        "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=%s&_=%d" % (param, ts),
    ]
    for url in urls:
        try:
            j = http_json(url)
        except Exception:
            continue
        node = (j.get("data") or {}).get(pre + code) or {}
        arr = node.get("qfqday") or node.get("day") or []
        if arr:
            return arr
    return []


def fetch_history(code):
    """分页向前抓取，最多约 2600 根腾讯前复权日线。失败返回 []。"""
    pre = prefix_of(code)
    merged = {}
    end = ""
    for _ in range(5):
        arr = None
        for attempt in range(2):
            try:
                arr = fetch_chunk(pre, code, end)
                break
            except Exception:
                time.sleep(0.35)
        if not arr:
            break
        for r in arr:
            if len(r) >= 6:
                try:
                    merged[r[0]] = [r[0], float(r[1]), float(r[2]), float(r[3]), float(r[4])]
                except (TypeError, ValueError):
                    continue
        first = arr[0][0]
        if len(merged) >= WINDOW + 100 or first <= "2005-01-03":
            break
        end = (date.fromisoformat(first) - timedelta(days=1)).isoformat()
        time.sleep(0.08)
    return [merged[k] for k in sorted(merged)]


def rolling_pct(closes):
    win = []
    out = []
    for i, c in enumerate(closes):
        bisect.insort(win, c)
        if len(win) > WINDOW:
            old = closes[i - WINDOW]
            win.pop(bisect.bisect_left(win, old))
        out.append(bisect.bisect_right(win, c) / len(win) * 100.0)
    return out


def moving_avg(closes, n):
    out = []
    s = 0.0
    for i, c in enumerate(closes):
        s += c
        if i >= n:
            s -= closes[i - n]
        out.append(s / min(i + 1, n))
    return out


def trading_phase(dt):
    if dt.weekday() >= 5:
        return "closed"
    hm = dt.hour * 60 + dt.minute
    if 570 <= hm <= 690 or 780 <= hm <= 900:   # 09:30-11:30 / 13:00-15:00
        return "intraday"
    if hm < 570:
        return "pre"
    return "closed"


def build_marks(dates, closes, pcts, mas):
    """历史买卖点：买入=分位跌破10%；卖出=高位后日线收盘确认。"""
    marks = []
    prev_buy = False
    warning = False
    peak = None
    confirmed = False
    warn_start = None
    for i in range(len(dates)):
        if i < MIN_BARS - 1:
            prev_buy = False
            continue
        p = pcts[i]
        buy = p < BUY_PCT
        if buy and not prev_buy:
            marks.append({"i": i, "date": dates[i], "price": round(closes[i], 4),
                          "type": "buy", "pct": round(p, 1), "text": "买入",
                          "note": "历史买入点：价格分位 %.1f%% 低于 %.0f%%，触发买入。" % (p, BUY_PCT)})
        prev_buy = buy
        if p > SELL_PCT:
            if not warning:
                warning = True
                peak = closes[i]
                warn_start = dates[i]
                confirmed = False
            peak = max(peak, closes[i])
            if not confirmed and (closes[i] <= peak * (1 - DROP_CONFIRM) or closes[i] < mas[i]):
                marks.append({"i": i, "date": dates[i], "price": round(closes[i], 4),
                              "type": "sell", "pct": round(p, 1), "text": "卖出",
                              "note": "历史卖出点：高位后日线收盘确认（自高点 %.3f 回落≥10%% 或收盘跌破年线 MA250 %.3f）。"
                                      % (peak, mas[i])})
                confirmed = True
        else:
            warning = False
            peak = None
            confirmed = False
    return marks


def current_state(all_rows, phase):
    """返回当前信号。盘中时：分位用当前价，趋势/确认只用最近收盘。"""
    dates = [r[0] for r in all_rows]
    closes = [r[2] for r in all_rows]
    today = now_bj().strftime("%Y-%m-%d")
    intraday = (phase == "intraday" and dates[-1] == today and len(all_rows) > 40)

    if intraday:
        closed_dates, closed_closes = dates[:-1], closes[:-1]
        cur_price = closes[-1]
    else:
        closed_dates, closed_closes = dates, closes
        cur_price = closes[-1]

    pcts = rolling_pct(closed_closes)
    mas = moving_avg(closed_closes, MA_N)

    # 最近收盘的分位/年线状态
    last_pct = pcts[-1]
    last_ma = mas[-1]
    # 当前分位：盘中用当前价，其余用最近收盘
    if intraday:
        win = sorted(closed_closes[-WINDOW:])
        pct_now = bisect.bisect_right(win, cur_price) / len(win) * 100.0
    else:
        pct_now = last_pct

    # 高位/卖出确认状态（只用收盘）
    warning = False
    peak = None
    confirmed = False
    warn_start = None
    sell_date = None
    sell_price = None
    for i in range(len(closed_dates)):
        if i < MIN_BARS - 1:
            continue
        p = pcts[i]
        if p > SELL_PCT:
            if not warning:
                warning = True
                peak = closed_closes[i]
                warn_start = closed_dates[i]
                confirmed = False
            peak = max(peak, closed_closes[i])
            if not confirmed and (closed_closes[i] <= peak * (1 - DROP_CONFIRM) or closed_closes[i] < mas[i]):
                confirmed = True
                sell_date = closed_dates[i]
                sell_price = closed_closes[i]
        else:
            warning = False
            peak = None
            confirmed = False
            warn_start = None
            sell_date = None
            sell_price = None

    signal = "none"
    signal_date = closed_dates[-1]
    trigger_price = cur_price
    reason = ""
    action = "无信号"

    if pct_now < BUY_PCT:
        signal = "buy"
        action = "买入"
        # 找本轮买入信号起始日
        start_i = len(closed_dates) - 1
        while start_i > 0 and pcts[start_i - 1] < BUY_PCT:
            start_i -= 1
        if intraday and last_pct < BUY_PCT:
            signal_date = closed_dates[start_i]
            trigger_price = closed_closes[start_i]
        else:
            signal_date = today if intraday else closed_dates[-1]
            trigger_price = cur_price
        above = closed_closes[-1] >= last_ma
        reason = ("价格分位 %.1f%%（近10年窗口）低于 %.0f%%，触发买入。"
                  "日线趋势以收盘为准：最近收盘 %.3f，%s年线 MA250（%.3f）。"
                  % (pct_now, BUY_PCT, closed_closes[-1],
                     "高于" if above else "低于", last_ma))
    elif pct_now > SELL_PCT:
        # 与现有页面口径一致：高位只提示“等确认再卖”，不把历史上早已确认的卖出当成今天的动作
        signal = "sell_warn"
        action = "等确认再卖"
        if not warning:
            warn_start = today if intraday else closed_dates[-1]
            peak = max(closed_closes[-1], cur_price)
        signal_date = warn_start or closed_dates[-1]
        trigger_price = peak or cur_price
        if confirmed:
            reason = ("价格分位 %.1f%% 处于高位区（>%.0f%%）。该轮高位此前已在日线收盘确认过卖出信号"
                      "（自高点 %.3f 回落≥10%% 或收盘跌破年线 MA250 %.3f）；现价重新回到高位，"
                      "按方案二仍以“等确认再卖”提示，不重复追卖。"
                      % (pct_now, SELL_PCT, peak or cur_price, last_ma))
        else:
            reason = ("价格分位 %.1f%% 进入高位区（>%.0f%%）。按方案二不立即卖："
                      "需日线收盘确认——自高点 %.3f 回落≥10%% 或收盘跌破年线（MA250 %.3f）。目前未确认。"
                      % (pct_now, SELL_PCT, peak or cur_price, last_ma))

    position = round(min(0.90, max(0.10, 1.0 - pct_now / 100.0)) * 100)
    return {
        "signal": signal, "action": action, "signalDate": signal_date,
        "triggerPrice": round(trigger_price, 4), "pct": round(pct_now, 1),
        "position": position, "reason": reason,
        "intraday": intraday, "lastCloseDate": closed_dates[-1],
        "lastClose": round(closed_closes[-1], 4), "ma250": round(last_ma, 4),
        "pctSeries": pcts, "maSeries": mas, "closedDates": closed_dates,
        "closedCloses": closed_closes, "curPrice": round(cur_price, 4),
    }


def build_fund(etf):
    code = etf["code"]
    name = etf["name"]
    phase = trading_phase(now_bj())
    rows = fetch_history(code)
    base = {"code": code, "name": name, "verified": bool(etf.get("verified"))}
    if len(rows) < MIN_BARS:
        base.update({"status": "insufficient", "reason": "腾讯前复权日线不足 %d 个交易日，按规则标注数据不足" % MIN_BARS,
                     "bars": len(rows)})
        return base
    st = current_state(rows, phase)
    # 图表历史（只对有信号的基金输出，控制弱网体积）
    hist = None
    marks = []
    if st["signal"] != "none":
        closes = st["closedCloses"]
        pcts = st["pctSeries"]
        mas = st["maSeries"]
        dates = st["closedDates"]
        all_marks = build_marks(dates, closes, pcts, mas)
        start = max(0, len(dates) - HIST_POINTS)
        d_out = dates[start:]
        c_out = [round(x, 4) for x in closes[start:]]
        m_out = [round(x, 3) for x in mas[start:]]
        if st["intraday"]:
            d_out = d_out + [now_bj().strftime("%Y-%m-%d")]
            c_out = c_out + [st["curPrice"]]
            m_out = m_out + [m_out[-1]]
        hist = {"d": d_out, "c": c_out, "ma": m_out}
        for m in all_marks:
            if m["date"] >= d_out[0]:
                last_i = len(d_out) - 1
                if m["date"] in d_out:
                    m["i"] = d_out.index(m["date"])
                else:
                    m["i"] = last_i
                marks.append(m)
        marks.append({"i": len(d_out) - 1, "date": d_out[-1],
                      "price": st["curPrice"], "type": st["signal"],
                      "pct": st["pct"], "text": st["action"], "current": True,
                      "note": st["reason"]})
    base.update({
        "status": "ok", "bars": len(rows), "price": st["curPrice"],
        "pct": st["pct"], "position": st["position"],
        "signal": st["signal"], "action": st["action"],
        "signalDate": st["signalDate"], "triggerPrice": st["triggerPrice"],
        "reason": st["reason"], "intraday": st["intraday"],
        "lastCloseDate": st["lastCloseDate"], "lastClose": st["lastClose"],
        "ma250": st["ma250"], "hist": hist, "marks": marks,
    })
    return base


def mode_counts(funds):
    v = u = s = 0
    for f in funds:
        if f["status"] != "ok":
            continue
        if f["signal"] == "buy":
            if f["verified"]:
                v += 1
            else:
                u += 1
        elif f["signal"] in ("sell", "sell_warn"):
            u += 1
            s += 1
    return {"v": v, "u": u, "s": s}


def main():
    universe = json.load(open(UNIVERSE, encoding="utf-8"))
    print("标的池: %d 只 | 腾讯前复权 qfq" % len(universe))
    phase = trading_phase(now_bj())
    results = [None] * len(universe)
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(build_fund, e): i for i, e in enumerate(universe)}
        for fut, i in futs.items():
            try:
                results[i] = fut.result()
                f = results[i]
                print("  %s %-16s %s" % (f["code"], f["name"][:14], f["status"]))
            except Exception as e:
                results[i] = {"code": universe[i]["code"], "name": universe[i]["name"],
                              "verified": bool(universe[i].get("verified")),
                              "status": "insufficient", "reason": "抓取失败: %s" % str(e)[:80]}
                print("  %s ERR %s" % (universe[i]["code"], e))

    ok = [f for f in results if f["status"] == "ok"]
    if len(ok) < 30:
        print("可用标的不足 30 只，拒绝覆盖旧数据")
        return 1

    counts = mode_counts(results)
    gen = now_bj().isoformat(timespec="seconds")
    payload = {
        "source": "腾讯行情 ifzq 前复权（qfq）",
        "generated": gen,
        "phase": phase,
        "phaseText": {"intraday": "盘中", "pre": "盘前", "closed": "收盘后"}[phase],
        "rules": {
            "buy": "价格分位 < 10%（近10年滚动窗口）",
            "sell": "分位 > 90% 后，日线收盘确认：自高点回落≥10% 或 收盘跌破 MA250",
            "intraday": "盘中分位用当前价；日线趋势与卖出确认只用最近收盘",
        },
        "stats": {"total": len(results), "ok": len(ok),
                  "insufficient": len(results) - len(ok), **counts},
        "funds": results,
    }
    key = hashlib.sha1(json.dumps([payload["funds"], payload["stats"], payload["rules"]],
                                  ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:12]
    payload["version"] = key

    os.makedirs(OUT_DIR, exist_ok=True)
    data_path = os.path.join(OUT_DIR, "data.json")
    ver_path = os.path.join(OUT_DIR, "version.json")

    old_ver = None
    try:
        old_ver = json.load(open(ver_path, encoding="utf-8")).get("version")
    except Exception:
        pass
    if old_ver == key:
        print("数据无变化，跳过写入 (version=%s)" % key)
        return 0

    with open(data_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    with open(ver_path, "w", encoding="utf-8") as f:
        json.dump({"version": key, "generated": gen, "phase": phase,
                   "counts": counts, "stats": payload["stats"]},
                  f, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(data_path) / 1024.0
    print("写入 %s (%.1f KB) version=%s" % (data_path, size, key))
    print("信号汇总: 验过 %d / 观察 %d / 高位 %d | 数据不足 %d"
          % (counts["v"], counts["u"], counts["s"], payload["stats"]["insufficient"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
