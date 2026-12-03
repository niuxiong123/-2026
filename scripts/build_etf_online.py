#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ETF 手机在线版数据管线
======================
口径（2026-12 改造）
- 标的池：scripts/etfs.json（54 只；已剔除 5 只债券 ETF，补齐 5 只缺失行业 ETF）
- 图表：只画每只 ETF 跟踪的“行业指数”收盘线，彻底删除 ETF 价格线
- 信号：分位 / MA / 买入点 / 卖出点 / 条件位全部按行业指数重算
- 指数历史：腾讯指数（交易所指数、港股指数）+ 同花顺指数（中证 9xxxx / H30xxx）
- 拿不到指数历史：status=index_insufficient，卡片标注「指数数据不足」；
  不回退 ETF 价格、不画替代线（硬要求）
- ETF 行情：腾讯 ifzq 前复权，仅用于卡片上的 ETF 现价参考，不参与作图与信号
- 卖出规则修复：一旦分位 >90% 进入高位就持续跟踪，即使分位回落也不清零；
  出现「自高点回落 >=10% 或 收盘跌破 MA250」即确认卖出，确认后重置状态

输出：
  docs/etf-online/data.json      页面数据
  docs/etf-online/version.json   版本探针（页面每 60 秒检查）
"""
import bisect
import hashlib
import json
import math
import os
import random
import subprocess
import sys
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

BJ = timezone(timedelta(hours=8))
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")
REF_TENCENT = "https://gu.qq.com/"
REF_JQKA = "https://stockpage.10jqka.com.cn/"

WINDOW_DAILY = 2500       # 近 10 年交易日
WINDOW_WEEKLY = 500       # 周线约 10 年
MA_DAILY = 250            # 日线年线
MA_WEEKLY = 50            # 50 周 ≈ 250 个交易日
MIN_BARS = 60             # 少于 60 根视为指数数据不足
HIST_MAX = 240            # 图表最多采样点数（保留首尾与最大跨度）
BUY_PCT = 10.0
SELL_PCT = 90.0
DROP_CONFIRM = 0.10       # 自高点回落 10% 确认卖出

BASE = os.path.dirname(os.path.abspath(__file__))
IN_REPO_SCRIPTS = os.path.basename(BASE) == "scripts"
ROOT = os.path.dirname(BASE) if IN_REPO_SCRIPTS else BASE
UNIVERSE = os.path.join(BASE, "etfs.json")
OUT_DIR = os.environ.get("ETF_ONLINE_OUT") or (
    os.path.join(ROOT, "docs", "etf-online") if IN_REPO_SCRIPTS else BASE)

SOURCE_LABEL = {
    "tencent": "腾讯指数",
    "jqka": "同花顺指数",
    "none": "无指数数据",
}


def now_bj():
    return datetime.now(BJ)


def prefix_of(code):
    return "sh" if code[0] in "569" else "sz"


# --------------------------------------------------------------------------
# HTTP：优先 curl（CI/沙箱代理都稳定），失败再退回 urllib
# --------------------------------------------------------------------------
def http_text(url, referer=None, timeout=40):
    cmd = ["curl", "-sS", "--compressed", "--max-time", str(timeout),
           "-H", "User-Agent: " + UA]
    if referer:
        cmd += ["-H", "Referer: " + referer]
    cmd.append(url)
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=timeout + 8)
        if p.returncode == 0 and p.stdout:
            return p.stdout.decode("utf-8", "ignore")
    except Exception:
        pass
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA,
                                                   "Referer": referer or ""})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "ignore")
    except Exception:
        return ""


def parse_json_like(text):
    if not text:
        return {}
    text = text.strip()
    try:
        return json.loads(text)
    except Exception:
        pass
    lo = text.find("{")
    hi = text.rfind("}")
    if lo >= 0 and hi > lo:
        try:
            return json.loads(text[lo:hi + 1])
        except Exception:
            return {}
    return {}


# --------------------------------------------------------------------------
# 腾讯：ETF 前复权 + 交易所 / 港股指数
# --------------------------------------------------------------------------
def tencent_history(symbol, pages=8, count=800, page_sleep=0.18):
    """按 800 根分页向前抓腾讯日线。返回 [(date, close), ...]。"""
    merged = {}
    end = ""
    for _ in range(pages):
        if end:
            param = "%s,day,2005-01-01,%s,%d,qfq" % (symbol, end, count)
        else:
            param = "%s,day,,,%d,qfq" % (symbol, count)
        ts = int(time.time() * 1000)
        url = ("https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get"
               "?param=%s&_=%d" % (param, ts))
        j = {}
        for attempt in range(3):
            j = parse_json_like(http_text(url, referer=REF_TENCENT))
            if j:
                break
            time.sleep(0.5 + attempt * 0.6)
        node = (j.get("data") or {}).get(symbol) or {}
        arr = node.get("qfqday") or node.get("day") or []
        if not arr:
            break
        for r in arr:
            if len(r) >= 6:
                try:
                    merged[r[0]] = (r[0], float(r[2]))   # date, close
                except (TypeError, ValueError):
                    continue
        first = arr[0][0]
        if len(arr) < count or first <= "2005-01-03":
            break
        end = (date.fromisoformat(first) - timedelta(days=1)).isoformat()
        time.sleep(page_sleep + random.random() * 0.1)
    return [merged[k] for k in sorted(merged)]


def fetch_etf_price(code):
    rows = tencent_history(prefix_of(code) + code, pages=1, count=10)
    if not rows:
        return None
    return round(rows[-1][1], 4)


# --------------------------------------------------------------------------
# 同花顺：中证 9xxxx / H30xxx 指数（腾讯未提供）
# --------------------------------------------------------------------------
_JQ_LAST = 0.0


def jqka_json(symbol, period, kind):
    """取同花顺指数 K 线 JSONP；带上节流与重试，避免 WAF。"""
    global _JQ_LAST
    url = ("https://d.10jqka.com.cn/v6/line/%s/%s/%s.js?_=%d"
           % (symbol, period, kind, int(time.time() * 1000)))
    for attempt in range(4):
        wait = 1.4 - (time.time() - _JQ_LAST)
        if wait > 0:
            time.sleep(wait)
        text = http_text(url, referer=REF_JQKA)
        _JQ_LAST = time.time()
        if text.startswith("quotebridge") or text.startswith("{"):
            j = parse_json_like(text)
            if j:
                return j
        time.sleep(2.0 + attempt * 2.0)
    return {}


def _jqka_daily_once(symbol):
    """同花顺 all.js：返回完整日线。价格编码 [low, open-low, high-low, close-low]。"""
    j = jqka_json(symbol, "01", "all")
    total = int(j.get("total") or 0)
    price = j.get("price") or ""
    dates = j.get("dates") or ""
    years = []
    for item in j.get("sortYear") or []:
        try:
            y, n = int(item[0]), int(item[1])
            years += [y] * n
        except Exception:
            continue
    if total <= 0 or not price or not dates or not years:
        return []
    vals = [float(x) for x in price.split(",") if x != ""]
    mmdds = dates.split(",")
    if len(vals) < total * 4:
        return []
    factor = float(j.get("priceFactor") or 100)
    n = min(len(years), len(mmdds), len(vals) // 4, total)
    rows = []
    for i in range(n):
        mm = mmdds[i]
        if len(mm) < 4:
            continue
        low = vals[4 * i] / factor
        close = low + vals[4 * i + 3] / factor
        ds = "%04d-%s-%s" % (years[i], mm[:2], mm[2:4])
        rows.append((ds, close))
    return sorted(rows)


def jqka_daily(symbol, tries=2):
    """all.js 偶发返回滞后数据；取最新的一次，尽量拿到日线。"""
    best = []
    for attempt in range(tries):
        rows = _jqka_daily_once(symbol)
        if len(rows) > len(best):
            best = rows
        if best:
            try:
                lag = (now_bj().date() - date.fromisoformat(best[-1][0])).days
                if lag <= 10:
                    break
            except Exception:
                pass
        if attempt + 1 < tries:
            time.sleep(1.6)
    return best


def jqka_weekly(symbol):
    """同花顺周线 last.js：返回完整周线。"""
    j = jqka_json(symbol, "11", "last")
    data = j.get("data") or ""
    rows = []
    for item in data.split(";"):
        p = item.split(",")
        if len(p) >= 5 and len(p[0]) == 8:
            try:
                ds = "%s-%s-%s" % (p[0][:4], p[0][4:6], p[0][6:8])
                rows.append((ds, float(p[4])))   # date, open, high, low, close
            except (TypeError, ValueError):
                continue
    return sorted(rows)


def load_index_series(etf):
    """返回 (rows, freq)。freq: D=日线, W=周线。拿不到返回 ([], None)。"""
    src = etf.get("index_source")
    symbol = etf.get("index_symbol") or ""
    if src == "tencent" and symbol:
        return tencent_history(symbol, pages=8), "D"
    if src == "jqka" and symbol:
        rows = jqka_daily(symbol)
        # 部分港股指数日线会滞后数月；若日线最新日期落后超过 10 天，改用周线
        stale = False
        if rows:
            try:
                lag = (now_bj().date() - date.fromisoformat(rows[-1][0])).days
                stale = lag > 10
            except Exception:
                stale = False
        if len(rows) >= MIN_BARS and not stale:
            return rows, "D"
        rows_w = jqka_weekly(symbol)
        if rows_w and (not rows or rows_w[-1][0] > rows[-1][0]):
            return rows_w, "W"
        if len(rows) >= MIN_BARS:
            return rows, "D"
        return rows_w, "W"
    return [], None


# --------------------------------------------------------------------------
# 指标
# --------------------------------------------------------------------------
def rolling_pct(closes, win):
    buf = []
    out = []
    for i, c in enumerate(closes):
        bisect.insort(buf, c)
        if len(buf) > win:
            old = closes[i - win]
            buf.pop(bisect.bisect_left(buf, old))
        out.append(bisect.bisect_right(buf, c) / len(buf) * 100.0)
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


def pct_of(sorted_vals, p):
    n = len(sorted_vals)
    if not n:
        return 0.0
    k = (n - 1) * p
    lo = int(math.floor(k))
    hi = int(math.ceil(k))
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def scan_signals(dates, closes, pcts, mas):
    """
    修复后的状态机：
    - 分位 >90% 进入高位后，即使分位回落也持续跟踪（不再清零）；
    - 自高点回落 >=10% 或 收盘跌破 MA 即确认卖出；
    - 确认后重置；需等分位再次回到 <=90% 才重新武装，避免同一轮重复卖。
    """
    marks = []
    prev_buy = False
    armed = True
    in_high = False
    peak = None
    high_start = None
    last_confirm = None
    for i in range(len(dates)):
        if i < MIN_BARS - 1:
            prev_buy = False
            continue
        p = pcts[i]
        c = closes[i]
        buy = p < BUY_PCT
        if buy and not prev_buy:
            marks.append({
                "i": i, "date": dates[i], "price": round(c, 4),
                "type": "buy", "pct": round(p, 1), "text": "买入",
                "note": "历史买入点：行业指数收盘分位 %.1f%% 低于 %.0f%%，触发买入。"
                        % (p, BUY_PCT),
            })
        prev_buy = buy

        if p <= SELL_PCT:
            armed = True
        if armed and not in_high and p > SELL_PCT:
            in_high = True
            peak = c
            high_start = dates[i]
        if in_high:
            peak = max(peak, c)
            if c <= peak * (1 - DROP_CONFIRM) or c < mas[i]:
                drop = (peak - c) / peak * 100.0 if peak else 0.0
                marks.append({
                    "i": i, "date": dates[i], "price": round(c, 4),
                    "type": "sell", "pct": round(p, 1), "text": "卖出",
                    "note": "历史卖出点：分位曾进入 >%.0f%% 高位（%s 起），"
                            "行业指数收盘 %.3f，自高点 %.3f 回落 %.1f%%%s，确认卖出。"
                            % (SELL_PCT, high_start or dates[i], c, peak, drop,
                               "（并跌破 MA）" if c < mas[i] else ""),
                })
                last_confirm = {"date": dates[i], "price": round(c, 4),
                                "peak": round(peak, 4), "pct": round(p, 1)}
                in_high = False
                peak = None
                high_start = None
                armed = False
    return marks, {
        "armed": armed, "in_high": in_high, "peak": peak,
        "high_start": high_start, "last_confirm": last_confirm,
    }


def current_state(dates, closes, pcts, mas, freq, state):
    last_pct = pcts[-1]
    last_ma = mas[-1]
    cur = closes[-1]
    ma_n = MA_DAILY if freq == "D" else MA_WEEKLY
    ma_label = "MA250" if freq == "D" else "MA250（50 周近似）"
    last_confirm = state.get("last_confirm")
    signal = "none"
    action = "无信号"
    signal_date = dates[-1]
    trigger = cur
    reason = ""

    if last_confirm and last_confirm["date"] == dates[-1]:
        signal = "sell"
        action = "卖出"
        signal_date = dates[-1]
        trigger = cur
        reason = ("行业指数分位曾进入 >%.0f%% 高位，最新收盘 %.3f 已确认卖出"
                  "（自高点 %.3f 回落 ≥10%% 或收盘跌破 %s %.3f）。确认后状态已重置。"
                  % (SELL_PCT, cur, last_confirm["peak"], ma_label, last_ma))
    elif last_pct < BUY_PCT:
        signal = "buy"
        action = "买入"
        start_i = len(dates) - 1
        while start_i > 0 and pcts[start_i - 1] < BUY_PCT:
            start_i -= 1
        signal_date = dates[start_i]
        trigger = cur
        reason = ("行业指数收盘分位 %.1f%%（近 10 年滚动窗口）低于 %.0f%%，触发买入。"
                  "最近收盘 %.3f，%s %s（%.3f）。"
                  % (last_pct, BUY_PCT, cur,
                     "高于" if cur >= last_ma else "低于", ma_label, last_ma))
    elif last_pct > SELL_PCT and state.get("in_high"):
        signal = "sell_warn"
        action = "等确认再卖"
        signal_date = state.get("high_start") or dates[-1]
        trigger = state.get("peak") or cur
        reason = ("行业指数收盘分位 %.1f%% 处于高位区（>%.0f%%）。按规则不立即卖："
                  "持续跟踪高位状态，需出现「自高点 %.3f 回落 ≥10%% 或收盘跌破 %s %.3f」才确认卖出。"
                  % (last_pct, SELL_PCT, state.get("peak") or cur, ma_label, last_ma))
    elif last_pct > SELL_PCT and last_confirm and not state.get("armed"):
        action = "已卖出·观望"
        reason = ("行业指数分位 %.1f%% 仍在高位，但本轮高位已在 %s 确认卖出（自高点 %.3f 回落 ≥10%% "
                  "或跌破 %s），按规则不重复追卖；等待分位回到 90%% 以下再重新跟踪。"
                  % (last_pct, last_confirm["date"], last_confirm["peak"], ma_label))
    else:
        reason = ("当前无信号。行业指数收盘分位 %.1f%%（近 10 年滚动窗口），"
                  "最近收盘 %.3f，%s %s（%.3f）。"
                  % (last_pct, cur,
                     "高于" if cur >= last_ma else "低于", ma_label, last_ma))

    position = round(min(0.90, max(0.10, 1.0 - last_pct / 100.0)) * 100)
    return {
        "signal": signal, "action": action, "signalDate": signal_date,
        "triggerPrice": round(trigger, 4), "pct": round(last_pct, 1),
        "position": position, "reason": reason,
        "lastCloseDate": dates[-1], "lastClose": round(cur, 4),
        "ma250": round(last_ma, 4), "maLabel": ma_label,
        "lastConfirm": last_confirm,
    }


def sample_indices(n, max_points):
    """等距降采样到 <= max_points 个点，并强制保留首尾。"""
    if n <= 0:
        return []
    if n <= max_points or max_points < 2:
        return list(range(n))
    idxs = sorted(set(int(round(i * (n - 1) / float(max_points - 1)))
                      for i in range(max_points)))
    if idxs[0] != 0:
        idxs.insert(0, 0)
    if idxs[-1] != n - 1:
        idxs.append(n - 1)
    return idxs[:max_points]


def build_hist(dates, closes):
    """只保留图表采样点：日期（先本地存，主流程再换共享日期索引）+ 取整收盘。"""
    idxs = sample_indices(len(dates), HIST_MAX)
    d = [dates[i] for i in idxs]
    c = [int(round(closes[i])) for i in idxs]
    srt = sorted(closes)
    q10 = pct_of(srt, 0.10)
    q90 = pct_of(srt, 0.90)
    return {
        "dates": d, "c": c,
        "q10": int(round(q10)), "q90": int(round(q90)),
    }


def _nearest_pos(sorted_dates, target):
    pos = bisect.bisect_left(sorted_dates, target)
    if pos >= len(sorted_dates):
        return len(sorted_dates) - 1
    if pos > 0:
        try:
            lo = date.fromisoformat(sorted_dates[pos - 1])
            hi = date.fromisoformat(sorted_dates[pos])
            t = date.fromisoformat(target)
            if abs((lo - t).days) <= abs((hi - t).days):
                pos -= 1
        except Exception:
            pass
    return pos


def attach_marks(marks, hist, current):
    """标记只保留：索引、类型、价格、分位；说明文案由页面生成。"""
    d = hist["dates"]
    out = []
    for m in marks:
        try:
            pos = _nearest_pos(d, m["date"])
        except Exception:
            pos = len(d) - 1
        out.append({
            "i": pos,
            "type": m["type"],
            "price": int(round(m["price"])),
            "pct": int(round(m["pct"])),
        })
    if current and current.get("signal") != "none":
        cm = {
            "i": len(d) - 1,
            "type": current["signal"],
            "price": int(round(current["lastClose"])),
            "pct": int(round(current["pct"])),
        }
        if out and out[-1]["i"] == cm["i"] and out[-1]["type"] == cm["type"]:
            out[-1] = cm
        else:
            out.append(cm)
    return out


def build_fund(etf, phase):
    code = etf["code"]
    name = etf["name"]
    base = {
        "code": code, "name": name, "verified": bool(etf.get("verified")),
        "indexCode": etf.get("index_code") or "",
        "indexName": etf.get("index_name") or "",
        "indexSource": SOURCE_LABEL.get(etf.get("index_source"), "无指数数据"),
    }
    etf_price = fetch_etf_price(code)
    base["etfPrice"] = etf_price

    if etf.get("index_source") == "none":
        base.update({
            "status": "index_insufficient",
            "reason": "指数数据不足：%s（%s）暂无可用历史。按硬要求不回退 ETF 价格，也不画替代价格线。"
                      % (base["indexName"], base["indexCode"]),
            "bars": 0,
        })
        return base

    rows, freq = load_index_series(etf)
    if len(rows) < MIN_BARS or not freq:
        base.update({
            "status": "index_insufficient",
            "reason": "指数数据不足：%s（%s）仅取得 %d 根 K 线，少于 %d 根。"
                      "按硬要求不回退 ETF 价格，也不画替代价格线。"
                      % (base["indexName"], base["indexCode"], len(rows), MIN_BARS),
            "bars": len(rows),
        })
        return base

    dates = [r[0] for r in rows]
    closes = [r[1] for r in rows]
    win = WINDOW_DAILY if freq == "D" else WINDOW_WEEKLY
    ma_n = MA_DAILY if freq == "D" else MA_WEEKLY
    pcts = rolling_pct(closes, win)
    mas = moving_avg(closes, ma_n)
    marks, state = scan_signals(dates, closes, pcts, mas)
    cur = current_state(dates, closes, pcts, mas, freq, state)
    hist = build_hist(dates, closes)
    marks_out = attach_marks(marks, hist, cur)

    span_days = (date.fromisoformat(dates[-1]) - date.fromisoformat(dates[0])).days
    span_years = round(span_days / 365.25, 1)
    short_history = span_days < 3650

    base.update({
        "status": "ok",
        "bars": len(rows),
        "freq": "日线" if freq == "D" else "周线",
        "price": cur["lastClose"],
        "pct": cur["pct"],
        "position": cur["position"],
        "signal": cur["signal"],
        "action": cur["action"],
        "signalDate": cur["signalDate"],
        "triggerPrice": cur["triggerPrice"],
        "reason": cur["reason"],
        "intraday": False,
        "lastCloseDate": cur["lastCloseDate"],
        "lastClose": cur["lastClose"],
        "ma250": cur["ma250"],
        "maLabel": cur["maLabel"],
        "spanStart": dates[0],
        "spanEnd": dates[-1],
        "spanYears": span_years,
        "shortHistory": short_history,
        "historyNote": ("指数历史约 %.1f 年（不足 10 年，按可用最长区间绘制）" % span_years)
                        if short_history else "",
        "hist": hist,
        "marks": marks_out,
        "buyCount": sum(1 for m in marks if m["type"] == "buy"),
        "sellCount": sum(1 for m in marks if m["type"] == "sell"),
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


def finalize_shared_dates(funds):
    """把所有基金采样日期合并成共享日期数组，hist.x 改为共享索引。"""
    used = set()
    for f in funds:
        h = f.get("hist")
        if isinstance(h, dict) and isinstance(h.get("dates"), list):
            used.update(h["dates"])
    shared = sorted(used)
    pos = {d: i for i, d in enumerate(shared)}
    for f in funds:
        h = f.get("hist")
        if isinstance(h, dict) and isinstance(h.get("dates"), list):
            h["x"] = [pos[d] for d in h.pop("dates")]
    return shared


def validate_payload(d, expected_funds):
    assert isinstance(d.get("dates"), list), "缺少共享日期数组"
    assert d.get("schema") == 2, "schema 不是 2"
    funds = d.get("funds")
    assert isinstance(funds, list) and len(funds) == expected_funds, "基金数量不符"
    nd = len(d["dates"])
    for f in funds:
        h = f.get("hist")
        if not h:
            continue
        x, c = h.get("x"), h.get("c")
        assert isinstance(x, list) and isinstance(c, list), "hist.x/hist.c 不是数组"
        assert len(x) == len(c) <= HIST_MAX, "hist 点数超过 %d" % HIST_MAX
        assert d["dates"][x[0]] == f.get("spanStart"), "hist 未保留首日"
        assert d["dates"][x[-1]] == f.get("spanEnd"), "hist 未保留末日"
        assert all(isinstance(i, int) and 0 <= i < nd for i in x), "hist.x 索引越界"
        assert all(isinstance(v, int) for v in c), "hist.c 未取整"
        assert all(x[i] < x[i + 1] for i in range(len(x) - 1)), "hist.x 非递增"
        for m in f.get("marks") or []:
            assert set(m.keys()) == {"i", "type", "price", "pct"}, "mark 字段多余/缺失"
            assert isinstance(m["i"], int) and 0 <= m["i"] < len(c), "mark 索引越界"
            assert isinstance(m["price"], int) and isinstance(m["pct"], int), "mark 数值未取整"


def atomic_write_json(path, obj, check=None):
    """先写临时文件 → 回读 json.loads 自检 → 通过才原子替换目标文件。"""
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json",
                               dir=os.path.dirname(path) or ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        with open(tmp, encoding="utf-8") as fh:
            back = json.load(fh)
        if check:
            check(back)
        os.replace(tmp, path)
        return len(text.encode("utf-8"))
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main():
    universe = json.load(open(UNIVERSE, encoding="utf-8"))
    print("标的池: %d 只 | 指数口径：腾讯指数 + 同花顺指数" % len(universe))
    phase = "closed"
    hr = now_bj().hour * 60 + now_bj().minute
    if now_bj().weekday() < 5:
        if 570 <= hr <= 690 or 780 <= hr <= 900:
            phase = "intraday"
        elif hr < 570:
            phase = "pre"

    results = [None] * len(universe)
    with ThreadPoolExecutor(max_workers=3) as ex:
        futs = {ex.submit(build_fund, e, phase): i for i, e in enumerate(universe)}
        for fut in futs:
            i = futs[fut]
            try:
                results[i] = fut.result()
            except Exception as e:
                results[i] = {
                    "code": universe[i]["code"], "name": universe[i]["name"],
                    "verified": bool(universe[i].get("verified")),
                    "indexCode": universe[i].get("index_code") or "",
                    "indexName": universe[i].get("index_name") or "",
                    "indexSource": SOURCE_LABEL.get(universe[i].get("index_source"), "未知"),
                    "status": "index_insufficient",
                    "reason": "构建失败：%s" % str(e)[:120],
                }
            f = results[i]
            print("  %s %-18s %-18s %s" % (
                f["code"], f["name"][:14],
                (f.get("indexName") or "")[:12], f["status"]))

    ok = [f for f in results if f["status"] == "ok"]
    if len(ok) < 30:
        print("可用标的不足 30 只，拒绝覆盖旧数据")
        return 1

    counts = mode_counts(results)
    total_buy = sum(f.get("buyCount", 0) for f in results)
    total_sell = sum(f.get("sellCount", 0) for f in results)
    gen = now_bj().isoformat(timespec="seconds")
    shared_dates = finalize_shared_dates(results)
    payload = {
        "schema": 2,
        "source": "腾讯行情 ifzq 前复权（qfq）+ 行业指数（腾讯指数/同花顺指数）",
        "generated": gen,
        "phase": phase,
        "phaseText": {"intraday": "盘中", "pre": "盘前", "closed": "收盘后"}[phase],
        "rules": {
            "chart": "只画跟踪的行业指数收盘线，ETF 价格线已删除",
            "buy": "行业指数收盘分位 < 10%（近 10 年滚动窗口）",
            "sell": "分位 > 90% 进入高位后持续跟踪；自高点回落 ≥10% 或收盘跌破 MA250 确认卖出，确认后重置",
            "insufficient": "拿不到行业指数历史时标注「指数数据不足」，不回退 ETF 价格、不画替代线",
            "intraday": "页面每 15 分钟重算；指数信号以最近收盘为准（日线/周线）",
        },
        "stats": {
            "total": len(results), "ok": len(ok),
            "insufficient": len(results) - len(ok),
            "buyPoints": total_buy, "sellPoints": total_sell,
            **counts,
        },
        "dates": shared_dates,
        "funds": results,
    }
    key = hashlib.sha1(json.dumps(
        [payload["schema"], payload["dates"], payload["funds"],
         payload["stats"], payload["rules"]],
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

    try:
        size = atomic_write_json(
            data_path, payload,
            lambda back: validate_payload(back, len(results)))
    except Exception as e:
        print("数据自检/写入失败：%s；已保留旧 data.json" % e, file=sys.stderr)
        return 1
    try:
        atomic_write_json(ver_path, {
            "version": key, "generated": gen, "phase": phase,
            "counts": counts, "stats": payload["stats"]})
    except Exception as e:
        print("版本文件写入失败：%s" % e, file=sys.stderr)
        return 1

    print("写入 %s (%.1f KB) 共享日期 %d 个 version=%s"
          % (data_path, size / 1024.0, len(shared_dates), key))
    if size > 400 * 1024:
        print("警告：data.json 超过 400KB（%d 字节），请降低 HIST_MAX" % size,
              file=sys.stderr)
    print("信号汇总: 验过 %d / 观察 %d / 高位 %d | 指数数据不足 %d | 历史买点 %d / 卖点 %d"
          % (counts["v"], counts["u"], counts["s"], payload["stats"]["insufficient"],
             total_buy, total_sell))
    print("逐只买卖点数量：")
    for f in results:
        if f["status"] == "ok":
            print("  %s %-18s 指数 %-10s %s 买%d 卖%d 跨度%.1f年(%s)"
                  % (f["code"], f["name"][:14], f.get("indexCode", ""),
                     f.get("freq", ""), f.get("buyCount", 0), f.get("sellCount", 0),
                     f.get("spanYears", 0), f.get("indexSource", "")))
        else:
            print("  %s %-18s 指数数据不足（%s）" % (f["code"], f["name"][:14],
                                                f.get("indexCode", "")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
