#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""周线/月线 → 通达信三套指标 → signals 行 + 页面数据。

分工（与 signal_spec §5 一致）：
  * 主图  tdx.main_chart（XMA 用 causal 版：ma(X,N)，等价 ideal 右移 N//2）
          只做结构确认，滞后 9/15 周，不进执行清单；
  * 副图一 zl 档位（-70/-85 买，68/85 卖）→ 周线主信号；
  * 副图二 六维买强度 / 五维卖强度 + 三重过滤 → 周线扳机；
  * 月线只做 MA12 方向闸门，不产生 side；否决时写 trend_filter 行（state=vetoed）。

信号只在收盘确认的 bar 上生效；最后一根未收盘的 bar 只画不算。
"""
import hashlib
import math
from datetime import date, datetime, timedelta, timezone

import numpy as np

import tdx

BJ = timezone(timedelta(hours=8))
WRITER = "signals.tdx_engine@1.0"
FORMULA = {
    "main": "tdx_main@1.0",
    "sub1": "tdx_sub1@1.0",
    "sub2": "tdx_sub2@1.0",
    "trend": "trend_filter@1.0",
}
IND_LABEL = {
    "tdx_main_rail": "主图·轨线",
    "tdx_sub1_event": "副图一·档位",
    "tdx_sub2_event": "副图二·扳机",
    "trend_filter": "月线·闸门",
}


def _r(v, n=4):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, n)


def _list(arr, n=4):
    return [_r(v, n) for v in arr]


def bar_time(d):
    return "%sT15:00:00+08:00" % d


def _edges(mask):
    return mask & ~np.concatenate([[False], mask[:-1]])


def _shift1(mask):
    return np.concatenate([[False], mask[:-1]])


def is_partial_last(dates, timeframe, now):
    """最后一根 bar 是否还没收盘（周末/月末前一律视为未确认）。"""
    if not dates:
        return True
    d = date.fromisoformat(dates[-1])
    today = now.date()
    if timeframe == "W":
        if d < today:
            same_week = d.isocalendar()[:2] == today.isocalendar()[:2]
            if not same_week:
                return False
            week_closed = today.weekday() >= 5 or (
                today.weekday() == 4 and (now.hour, now.minute) >= (15, 0))
            return not week_closed
        # 当日 bar：只有周五 15:00 后算收盘，周一~周四白天一律视为未走完
        if today.weekday() == 4:
            return (now.hour, now.minute) < (15, 0)
        return True
    if (d.year, d.month) == (today.year, today.month):
        return True
    return False


def _signal_id(module, code, tf, indicator, side, bt, ver):
    raw = "|".join([module, code, tf, indicator, side, bt, ver])
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _row(module, code, tf, indicator, side, strength, price_ref, bt, source,
         confirmed, reason, ver, state="active", gate="none", ttl=4,
         extra=None):
    det = "%s|%s|%s|%s|%s" % (code, tf, indicator, side, bt[:10])
    row = {
        "schema": 1,
        "signal_id": _signal_id(module, code, tf, indicator, side, bt, ver),
        "module": module,
        "code": code,
        "bar_time": bt,
        "timeframe": tf,
        "indicator": indicator,
        "side": side,
        "strength": round(float(strength), 1),
        "price_ref": _r(price_ref, 4),
        "source": source,
        "source_time": bt,
        "confirmed": bool(confirmed),
        "reason": reason,
        "percentile_window": None,
        "percentile_scope": None,
        "formula_ver": ver,
        "dedupe_key": det,
        "state": state,
        "gate": gate,
        "ttl_bars": ttl,
        "written_by": WRITER,
    }
    if extra:
        row.update(extra)
    return row


def _sub2_series(o, h, l, c, zl, cfg):
    """副图二：六维买强度 / 五维卖强度 / 三重过滤（阈值全部来自配置）。"""
    sub1 = cfg["indicators"]["sub1"]
    sub2 = cfg["indicators"]["sub2"]
    dt = zl <= sub1["buy"]
    jb_in = zl <= sub1["buy2"]
    jc = zl >= sub1["sell"]
    jb_out = zl >= sub1["sell2"]

    var1 = (c + h + o + l) / 4.0
    n, m, p1, p2 = 18, 34, 89, 110
    base = 91.0
    buy_rail = tdx.ma(var1, m) * (1 - p2 / 1000.0)
    sell_rail = tdx.ma(var1, n) * (1 + p1 / 1000.0)

    b1 = c <= buy_rail * 1.02
    b2 = dt

    v1 = tdx.ref(var1, 1)
    v2 = tdx.div(tdx.sma(np.abs(l - v1), 13, 1),
                 tdx.sma(np.maximum(l - v1, 0), 10, 1), floor=1e-6)
    v3 = tdx.ema(v2, 10)
    v4 = tdx.llv(l, 33)
    v5 = tdx.ema(np.where(l <= v4, v3, 0.0), 3)
    b3 = (v5 > tdx.ref(v5, 1)) & (v5 == tdx.hhv(v5, 10))

    dir_ = np.abs(c - tdx.ref(c, 10))
    vir = tdx.sum_n(np.abs(c - tdx.ref(c, 1)), 10)
    er = tdx.div(dir_, vir, floor=1e-6)
    cs = tdx.sma(er * (2 / 3.0 - 2 / 14.0) + 2 / 14.0, 3, 1)
    verd = tdx.ema(tdx.ma_dyn(c, 10 - cs * 10), 2)
    cd = tdx.div(c, verd, floor=1e-9) * 100
    od = tdx.div(o, verd, floor=1e-9) * 100
    ol = tdx.div(l, verd, floor=1e-9) * 100
    b4 = (ol < base) & (c > o) & tdx.cross(cd, np.full(len(c), base))

    m5, m10, m20 = tdx.ma(c, 5), tdx.ma(c, 10), tdx.ma(c, 20)
    m30, m60 = tdx.ma(c, 30), tdx.ma(c, 60)
    md = np.maximum.reduce([m5, m10, m20, m30, m60])
    mn = np.minimum.reduce([m5, m10, m20, m30, m60])
    mj = tdx.div(md - mn, c, floor=1e-9) <= 0.02
    dif = tdx.ema(c, 12) * 10 - tdx.ema(c, 26) * 10
    dea = tdx.ema(dif, 9) * 10
    b5 = mj & tdx.cross(dea, dif) & (c > m5)

    aa2 = tdx.div(c - tdx.ma(c, 8), tdx.ma(c, 8), floor=1e-9) * 100
    aa3 = tdx.div(c - tdx.ma(c, 13), tdx.ma(c, 13), floor=1e-9) * 100
    aa4 = tdx.div(c - tdx.ma(c, 34), tdx.ma(c, 34), floor=1e-9) * 100
    aa5 = (aa2 + 2 * aa3 + 3 * aa4) / 6
    a6 = tdx.ma(aa5, 5)
    b6 = a6 <= -12

    s1 = c >= sell_rail * 0.98
    s2 = jc
    v21 = tdx.div(tdx.sma(np.abs(h - v1), 13, 1),
                  tdx.sma(np.minimum(h - v1, 0), 10, 1))
    v31 = tdx.ema(v21, 10)
    v41 = tdx.hhv(h, 33)
    v51 = tdx.ema(np.where(h >= v41, v31, 0.0), 3)
    s3 = (v51 > tdx.ref(v51, 1)) & (v51 == tdx.hhv(v51, 10))
    s4 = (cd < od) & tdx.cross(np.full(len(c), base), cd)
    s5 = a6 >= 12

    lc = tdx.ref(c, 1)
    rsi6 = tdx.div(tdx.sma(np.maximum(c - lc, 0), 6, 1),
                   tdx.sma(np.abs(c - lc), 6, 1), floor=1e-6) * 100
    pos = tdx.div(c - tdx.llv(c, 250), tdx.hhv(c, 250) - tdx.llv(c, 250),
                  floor=1e-9)

    bs = (b1.astype(float) + b2 + b3 + b4 + b5 + b6) * 16.67
    ss = (s1.astype(float) + s2 + s3 + s4 + s5) * 20

    thr = sub2["strength_thr"]
    buy_sig = (bs > thr) & dt & (rsi6 < sub2["rsi_lt"]) & \
              (pos <= sub2["pos_low"]) & (pos <= sub2["pos_deep"])
    sell_sig = (ss > thr) & jc

    # 方案2 断档：距上次买 ≥3 根、比上次买点再跌 3%、POS250 ≤0.20
    dist = np.minimum(tdx.barslast(buy_sig), 500)
    last_px = np.array([c[i - int(dist[i])] if 0 <= int(dist[i]) <= i else np.nan
                        for i in range(len(c))])
    cheaper = c < last_px * 0.97
    backup = dt & cheaper & (dist >= 3) & (pos <= sub2["pos_low"])

    grp2 = buy_sig & (jb_in | backup)
    grp1 = buy_sig & ~grp2
    e_buy = _edges(grp1)
    e_buy2 = _edges(grp2) | _edges(backup & ~buy_sig)
    e_buy2 = e_buy2 & ~e_buy

    sell2 = sell_sig & jb_out
    sell1 = sell_sig & ~sell2
    return {
        "bs": bs, "ss": ss, "rsi6": rsi6, "pos": pos,
        "buy_rail": buy_rail, "sell_rail": sell_rail,
        "dt": dt, "jb_in": jb_in, "jc": jc, "jb_out": jb_out,
        "buy_sig": buy_sig, "sell_sig": sell_sig,
        "e_buy": e_buy, "e_buy2": e_buy2,
        "e_sell": _edges(sell1), "e_sell2": _edges(sell2),
        "backup": backup,
    }


def _monthly_gate(monthly, cfg, now):
    """月线方向闸门：有多少算多少。

    样本短时不再直接判“数据不足”，而是把均线周期与斜率窗口缩到可用长度：
      * 确认月线 < 3 根 → 算不出方向，按“不否决”处理（标明样本不足）；
      * 否则 MA 周期 = min(12, 确认根数-1)，斜率窗口 = min(3, 可用 MA 点数-1)。
    """
    gate_cfg = cfg["indicators"]["gate"]
    dates = [r[0] for r in monthly]
    closes = np.array([r[2] for r in monthly], dtype=float)
    partial = is_partial_last(dates, "M", now)
    conf_n = len(closes) - (1 if partial else 0)
    need_n = int(gate_cfg["ma_n"])
    want_back = int(gate_cfg["slope_months"])
    eps = float(gate_cfg["slope_eps"])
    if conf_n < 3:
        return {
            "dir": "数据不足", "ma12": None, "slopePct": None, "veto": False,
            "status": "insufficient", "maN": 0, "slopeBars": 0, "short": True,
            "text": ("月线只有 %d 根（不足 3 根），算不出方向；不否决买点，仓位档照给（样本不足）"
                     % max(conf_n, 0)),
            "partial": partial, "ma12Series": _list(np.full(len(closes), np.nan)),
            "bars": conf_n,
        }
    conf = closes[:conf_n]
    ma_n = min(need_n, conf_n - 1)          # 至少留 2 个 MA 点
    ma_series = tdx.ma(conf, ma_n)
    i = conf_n - 1
    back = min(want_back, conf_n - ma_n)     # 可用 MA 点数 - 1
    anchor = ma_series[i - back] if back > 0 else float("nan")
    slope = (ma_series[i] / anchor - 1) * 100 if (back > 0 and anchor == anchor) else None
    short = (ma_n != need_n or back != want_back)
    label = "MA%d" % ma_n
    if slope is None:
        direction, veto, status = "数据不足", False, "insufficient"
        text = ("月线可用 %d 根，%s 只有 1 个点，算不出斜率；不否决买点（样本不足）"
                % (conf_n, label))
        ma_val, slope_val = ma_series[i], None
    else:
        if slope > eps:
            direction = "向上"
        elif slope < -eps:
            direction = "向下"
        else:
            direction = "走平"
        veto = direction == "向下"
        status = "vetoed" if veto else "passed"
        ma_val, slope_val = ma_series[i], slope
        text = ("月线 %s %.3f，近 %d 个月 %+.1f%% → %s：%s"
                % (label, ma_series[i], back, slope, direction,
                   "周线买点降为观察" if veto else "不否决周线买点"))
        if short:
            text += "（样本短：月线 %d 根，斜率按 %d 个月）" % (conf_n, back)
    full_ma = np.full(len(closes), np.nan)
    full_ma[:conf_n] = ma_series
    return {
        "dir": direction, "ma12": _r(ma_val, 4), "slopePct": _r(slope_val, 2),
        "veto": veto, "status": status, "text": text,
        "maN": int(ma_n), "slopeBars": int(back), "short": bool(short),
        "partial": partial, "ma12Series": _list(full_ma, 4),
        "bars": conf_n,
    }


def analyze(code, name, weekly, monthly, cfg, now, source, fetch_note="",
            fetched=None):
    fetched = fetched or {}
    weekly_time = fetched.get("weekly") or now.isoformat(timespec="seconds")
    monthly_time = fetched.get("monthly") or now.isoformat(timespec="seconds")
    item = {"code": code, "name": name, "status": "ok", "fetchNote": fetch_note}
    # 有多少算多少：只有连 3 根周线都不到（算不出主力线）才不出信号；
    # 其余样本不足的照常算、照常给信号，只在 sample 里标出来，页面标注“仅供参照”。
    if len(weekly) < 3:
        item.update({
            "status": "insufficient",
            "reason": "周线只有 %d 根（至少 3 根才能算主力线），暂不出信号" % len(weekly),
        })
        return item, []

    dates = [r[0] for r in weekly]
    o = np.array([r[1] for r in weekly], dtype=float)
    c = np.array([r[2] for r in weekly], dtype=float)
    h = np.array([r[3] for r in weekly], dtype=float)
    l = np.array([r[4] for r in weekly], dtype=float)
    n = len(dates)
    partial_w = is_partial_last(dates, "W", now)
    confirmed_w = np.ones(n, dtype=bool)
    if partial_w:
        confirmed_w[-1] = False

    main = tdx.main_chart(o, h, l, c, mode="ma")
    mtm = c - tdx.ref(c, 2)
    zl_sub1 = 100 * tdx.div(tdx.ema(tdx.ema(mtm, 9), 9),
                            tdx.ema(tdx.ema(np.abs(mtm), 9), 9), floor=1e-9)
    sub2 = _sub2_series(o, h, l, c, zl_sub1, cfg)
    gate = _monthly_gate(monthly, cfg, now)

    rows = []
    marks = {"main": [], "sub1": [], "sub2": []}
    events = []          # 可执行事件（副图一/二）
    ttl = int(cfg["ttl_bars"]["W"])
    row_start = max(0, n - int(cfg["chart"]["weekly_bars"]))

    def bt_at(i):
        """未收盘的最后一根 bar 没有收盘时刻，用实际取数时刻代替，避免假装 15:00 已有数据。"""
        if i == n - 1 and partial_w:
            return weekly_time
        return bar_time(dates[i])

    def add_event(i, side, word, strength, set_name, indicator, price, reason,
                  lag=None, extra_reason=""):
        bt = bt_at(i)
        conf = bool(confirmed_w[i])
        marks[set_name].append({
            "i": int(i), "side": side, "word": word,
            "strength": round(float(strength), 1), "confirmed": conf,
            "barTime": bt,
        })
        if set_name != "main":
            events.append({
                "i": int(i), "side": side, "word": word,
                "strength": round(float(strength), 1), "confirmed": conf,
                "barTime": bt, "indicator": indicator,
                "reason": reason + extra_reason,
            })
        state = "new" if conf and i == n - 1 else (
            "active" if conf else "expired")
        if set_name == "main" or side == "sell":
            row_gate = "none"
        elif gate["veto"]:
            row_gate = "trend_filter:vetoed"
        else:
            row_gate = "trend_filter:passed"
        if i < row_start:
            return
        rows.append(_row(
            "tdx", code, "W", indicator, side, strength, price, bt, source,
            conf, reason + extra_reason, FORMULA["main" if set_name == "main" else
                                                  ("sub1" if set_name == "sub1" else "sub2")],
            state=state, gate=row_gate, ttl=ttl,
            extra={"confirmed_lag": lag} if lag else None))

    # ---------- 主图（结构，滞后 9/15 周） ----------
    for i, word, _y in main["events"]:
        if word in ("购", "多"):
            side = "buy"
            rail = main["buy"][i]
            strength = min(100.0, abs(c[i] / rail - 1) * 100 * 20) if rail == rail else 0
            lag = 15
        elif word in ("卖出", "空"):
            side = "sell"
            rail = main["sell"][i]
            strength = min(100.0, abs(c[i] / rail - 1) * 100 * 20) if rail == rail else 0
            lag = 9
        else:
            continue
        reason = ("周线主图 %s：收盘 %.3f，买入轨 %.3f / 卖出轨 %.3f"
                  "（XMA20 滞后 9 周、XMA32 滞后 15 周，causal）"
                  % (word, c[i], main["buy"][i] if main["buy"][i] == main["buy"][i] else 0,
                     main["sell"][i] if main["sell"][i] == main["sell"][i] else 0))
        add_event(i, side, word, strength, "main", "tdx_main_rail", c[i],
                  reason, lag=lag)

    # ---------- 副图一（zl 档位） ----------
    s1cfg = cfg["indicators"]["sub1"]
    for i in np.where(_edges(sub2["jb_in"]))[0]:
        add_event(i, "buy", "买2", 75, "sub1", "tdx_sub1_event", c[i],
                  "周线主力线 zl=%.1f ≤ %d → 买2（阈值 %d/%d）"
                  % (zl_sub1[i], s1cfg["buy2"], s1cfg["buy"], s1cfg["buy2"]))
    for i in np.where(_edges(sub2["dt"] & ~sub2["jb_in"]))[0]:
        add_event(i, "buy", "定买", 60, "sub1", "tdx_sub1_event", c[i],
                  "周线主力线 zl=%.1f ≤ %d → 定买（阈值 %d/%d）"
                  % (zl_sub1[i], s1cfg["buy"], s1cfg["buy"], s1cfg["buy2"]))
    for i in np.where(_edges(sub2["jc"] & ~sub2["jb_out"]))[0]:
        add_event(i, "sell", "定卖", 60, "sub1", "tdx_sub1_event", c[i],
                  "周线主力线 zl=%.1f ≥ %d → 定卖（阈值 %d/%d）"
                  % (zl_sub1[i], s1cfg["sell"], s1cfg["sell"], s1cfg["sell2"]))
    for i in np.where(_edges(sub2["jb_out"]))[0]:
        add_event(i, "sell", "卖2", 75, "sub1", "tdx_sub1_event", c[i],
                  "周线主力线 zl=%.1f ≥ %d → 卖2（阈值 %d/%d）"
                  % (zl_sub1[i], s1cfg["sell2"], s1cfg["sell"], s1cfg["sell2"]))

    # ---------- 副图二（强度 + 三重过滤） ----------
    sub2cfg = cfg["indicators"]["sub2"]
    for i in np.where(sub2["e_buy"])[0]:
        add_event(i, "buy", "买", 60, "sub2", "tdx_sub2_event", c[i],
                  "六维买强度 %.1f>%d，zl=%.1f≤%d，RSI6=%.1f<%d，"
                  "POS250=%.2f≤%.2f（实际门槛 %.2f）→ 买"
                  % (sub2["bs"][i], sub2cfg["strength_thr"], zl_sub1[i],
                     s1cfg["buy"], sub2["rsi6"][i], sub2cfg["rsi_lt"],
                     sub2["pos"][i], sub2cfg["pos_low"], sub2cfg["pos_deep"]))
    for i in np.where(sub2["e_buy2"])[0]:
        reason = ("六维买强度 %.1f>%d，zl=%.1f（≤%d 或方案2 断档），"
                  "RSI6=%.1f<%d，POS250=%.2f≤%.2f → 倍买"
                  % (sub2["bs"][i], sub2cfg["strength_thr"], zl_sub1[i],
                     s1cfg["buy2"], sub2["rsi6"][i], sub2cfg["rsi_lt"],
                     sub2["pos"][i], sub2cfg["pos_low"]))
        add_event(i, "buy", "倍买", 90, "sub2", "tdx_sub2_event", c[i], reason)
    for i in np.where(sub2["e_sell"])[0]:
        add_event(i, "sell", "卖", 60, "sub2", "tdx_sub2_event", c[i],
                  "五维卖强度 %.1f>%d，zl=%.1f≥%d → 卖"
                  % (sub2["ss"][i], sub2cfg["strength_thr"], zl_sub1[i],
                     s1cfg["sell"]))
    for i in np.where(sub2["e_sell2"])[0]:
        add_event(i, "sell", "倍卖", 90, "sub2", "tdx_sub2_event", c[i],
                  "五维卖强度 %.1f>%d，zl=%.1f≥%d → 倍卖"
                  % (sub2["ss"][i], sub2cfg["strength_thr"], zl_sub1[i],
                     s1cfg["sell2"]))

    # ---------- 当前信号（只用副图一/二，主图只做结构） ----------
    conf_events = [e for e in events if e["confirmed"]]
    latest = max(conf_events, key=lambda e: e["i"]) if conf_events else None
    last_i = n - 2 if partial_w else n - 1
    if latest:
        age = last_i - latest["i"]
        expired = age > ttl
    else:
        age, expired = None, False

    structure = None
    main_conf = [m for m in marks["main"] if m["confirmed"]]
    if main_conf:
        m = max(main_conf, key=lambda x: x["i"])
        structure = {
            "word": m["word"], "side": m["side"], "barTime": m["barTime"],
            "lagWeeks": 15 if m["side"] == "buy" else 9,
            "text": "主图 %s（结构，滞后 %d 周）" % (
                m["word"], 15 if m["side"] == "buy" else 9),
        }

    item["_posText"] = (
        "位置 · 收盘 %.3f，买入轨 %s、卖出轨 %s（XMA32/XMA20 causal）"
        % (c[last_i],
           "%.3f" % main["buy"][last_i] if main["buy"][last_i] == main["buy"][last_i] else "—",
           "%.3f" % main["sell"][last_i] if main["sell"][last_i] == main["sell"][last_i] else "—"))
    decision, signal = _decide(item, latest, gate, expired, age, ttl,
                               structure, sub2, zl_sub1, last_i)
    # 盘中（最后一根未收盘）临时判断：只提示，不算确认信号
    tent = [e for e in events if not e["confirmed"] and e["i"] == n - 1]
    if tent:
        e = sorted(tent, key=lambda x: (0 if x["indicator"] == "tdx_sub1_event" else 1,
                                        -x["strength"]))[0]
        item["tentative"] = {
            "side": e["side"], "word": e["word"], "strength": round(e["strength"], 1),
            "barTime": e["barTime"], "indicator": e["indicator"],
            "note": ("盘中：月线向下，确认后仍会降为观察"
                     if (e["side"] == "buy" and gate.get("veto")) else "盘中临时判断"),
            "veto": bool(e["side"] == "buy" and gate.get("veto")),
        }
    else:
        item["tentative"] = None
    # 实时口径：把最后一根（可能未收盘）也当依据算一次，供清单排序与仓位展示
    live_ev = None
    for e in events:
        if e["indicator"] not in ("tdx_sub1_event", "tdx_sub2_event"):
            continue
        if (live_ev is None or e["i"] > live_ev["i"] or
                (e["i"] == live_ev["i"] and (e["strength"] > live_ev["strength"] or
                 e["indicator"] == "tdx_sub1_event"))):
            live_ev = e
    if live_ev is not None:
        age_live = (n - 1) - live_ev["i"]
        ldec, lsig = _decide(item, live_ev, gate, age_live > ttl, age_live, ttl,
                             structure, sub2, zl_sub1, n - 1)
        item["liveDecision"], item["liveSignal"] = ldec, lsig
    else:
        item["liveDecision"], item["liveSignal"] = None, None
    item.pop("_posText", None)
    # 月线闸门否决 → trend_filter 行（保留原始买点，供事后统计）
    if latest and latest["side"] == "buy" and gate["veto"] and not expired:
        bt = bt_at(latest["i"])
        rows.append(_row(
            "trend_filter", code, "M", "trend_filter", "watch",
            min(100.0, abs(gate.get("slopePct") or 100) * 10), gate.get("ma12"),
            bt, source, True,
            "月线 MA12 方向否决：%s（周线 %s %s 降为观察）"
            % (gate["text"], latest["word"], latest["barTime"][:10]),
            FORMULA["trend"], state="vetoed", gate="trend_filter:vetoed", ttl=2))

    # ---------- 页面图表数据 ----------
    cw = int(cfg["chart"]["weekly_bars"])
    start = max(0, n - cw)
    idx = list(range(start, n))
    weekly_payload = {
        "t": [dates[i] for i in idx],
        "o": _list(o[idx]), "h": _list(h[idx]), "l": _list(l[idx]),
        "c": _list(c[idx]),
        "buyRail": _list(main["buy"][idx]), "sellRail": _list(main["sell"][idx]),
        "partial": bool(partial_w),
        "lastBarTime": bt_at(n - 1),
        "lastConfirmedDate": dates[last_i],
        "lastDate": dates[-1],
    }
    mcw = int(cfg["chart"]["monthly_bars"])
    mdates = [r[0] for r in monthly]
    ms = max(0, len(mdates) - mcw)
    midx = list(range(ms, len(mdates)))
    monthly_payload = {
        "t": [mdates[i] for i in midx],
        "o": _list(np.array([r[1] for r in monthly])[midx]),
        "h": _list(np.array([r[3] for r in monthly])[midx]),
        "l": _list(np.array([r[4] for r in monthly])[midx]),
        "c": _list(np.array([r[2] for r in monthly])[midx]),
        "ma12": gate["ma12Series"][ms:],
        "partial": gate["partial"],
        "lastBarTime": (monthly_time if gate["partial"] else bar_time(mdates[-1])),
        "lastConfirmedDate": mdates[gate["bars"] - 1] if gate.get("bars") else None,
        "lastDate": mdates[-1],
    } if mdates else None

    payload_marks = {}
    for key, arr in marks.items():
        keep = sorted([m for m in arr if m["i"] >= start], key=lambda m: m["i"])
        for m in keep:
            m["i"] = m["i"] - start
        payload_marks[key] = keep

    metrics = {
        "barTime": bar_time(dates[last_i]),
        "close": _r(c[last_i]),
        "zlMain": _r(main["zl"][last_i], 1),
        "zlSub1": _r(zl_sub1[last_i], 1),
        "bs": _r(sub2["bs"][last_i], 1),
        "ss": _r(sub2["ss"][last_i], 1),
        "rsi6": _r(sub2["rsi6"][last_i], 1),
        "pos250": _r(sub2["pos"][last_i], 2),
        "railBuy": _r(main["buy"][last_i]),
        "railSell": _r(main["sell"][last_i]),
        "partialIgnored": bool(partial_w),
    }

    sample = {
        "bars": int(n),
        "confirmed": int(confirmed_w.sum()),
        "standard": 60,
        "short": bool(n < 60),
        "posWindow": int(min(250, n)),
        "railBars": int(max(0, n - 31)),
        "monthlyBars": int(gate.get("bars") or 0),
        "monthlyMa": int(gate.get("maN") or 0),
        "slopeBars": int(gate.get("slopeBars") or 0),
    }
    if sample["short"]:
        decision["why"].append(
            "样本 · 周线只有 %d 根（标准 60 根起）：主图轨线仅最近 %d 根、POS250 用上市以来 %d 根分位、"
            "月线 %d 根（%s）；信号可靠性更低，仅供参照"
            % (n, sample["railBars"], sample["posWindow"], sample["monthlyBars"],
               ("斜率按 %d 个月" % sample["slopeBars"]) if sample["slopeBars"] else "方向不可判"))

    item.update({
        "weekly": weekly_payload,
        "monthly": monthly_payload,
        "marks": payload_marks,
        "metrics": metrics,
        "signal": signal,
        "structure": structure,
        "sample": sample,
        "gate": {k: gate[k] for k in ("dir", "ma12", "slopePct", "veto",
                                      "status", "text", "maN", "slopeBars", "short")},
        "decision": decision,
    })
    return item, rows


def _decide(item, latest, gate, expired, age, ttl, structure, sub2, zl,
            last_i):
    """周线档位 × 月线闸门 → 动作与仓位区间（Python 算，前端只显示）。"""
    why = []
    if latest is None:
        decision = {
            "action": "无信号", "band": None, "tone": "hold",
            "executable": False,
            "reason": "近 4 周没有收盘确认的副图一/副图二信号，按「不动」处理。",
        }
        signal = None
    else:
        word, side, strength = latest["word"], latest["side"], latest["strength"]
        why.append("周线 · %s：%s（强度 %.0f），%s 收盘确认"
                   % (_ind_label(latest["indicator"]), word, strength,
                      latest["barTime"][:10]))
        if gate["status"] == "insufficient":
            why.append("月线 · %s" % gate["text"])
        else:
            why.append("月线 · MA%d %.3f，近 %d 个月 %+.1f%% → %s（%s）"
                       % (gate.get("maN") or 12, gate["ma12"],
                          gate.get("slopeBars") or 3, gate["slopePct"], gate["dir"],
                          "否决买点" if gate["veto"] else "放行"))
        why.append(item["_posText"])
        if expired:
            decision = {
                "action": "无新信号", "band": None, "tone": "hold",
                "executable": False,
                "reason": "最近一次周线%s在 %s，已过 %d 根 K 线（有效期 %d 根），不再执行。"
                          % (word, latest["barTime"][:10], age, ttl),
            }
        elif side == "buy":
            if gate["veto"]:
                decision = {
                    "action": "观察", "band": [0, 0], "tone": "watch",
                    "executable": False,
                    "reason": "周线 %s 成立，但%s；按规则不加仓。"
                              % (word, gate["text"]),
                }
            else:
                band = [8, 12] if word in ("倍买", "买2") else [4, 8]
                decision = {
                    "action": "建仓", "band": band, "tone": "buy",
                    "executable": True,
                    "reason": "周线 %s 成立，月线不否决；单只 %d–%d%%，分两笔。"
                              % (word, band[0], band[1]),
                }
        else:
            decision = {
                "action": "减仓", "band": [0, 2], "tone": "sell",
                "executable": True,
                "reason": "周线 %s 成立，月线方向不阻挡卖侧；减到 0–2%%，跌破卖出轨清仓。"
                          % word,
            }
        signal = {
            "side": side, "word": word, "strength": strength,
            "barTime": latest["barTime"], "indicator": latest["indicator"],
            "ageBars": age, "confirmed": True, "expired": bool(expired),
            "reason": latest["reason"],
        }
        why.append("过滤 · RSI6 %.1f、POS250 %.2f（副图二三重过滤实际门槛 ≤0.10）"
                   % (sub2["rsi6"][last_i], sub2["pos"][last_i]))
        why.append("失效 · 再出现反向信号、或距本次买点超过 %d 根周线即失效"
                   % ttl)
        if gate["veto"]:
            why.append("闸门 · 月线转平/向上后，本次观察才恢复为 4–8%")
    decision["why"] = why
    return decision, signal


def _ind_label(ind):
    return IND_LABEL.get(ind, ind)
