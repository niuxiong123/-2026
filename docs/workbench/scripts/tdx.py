#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 本文件为 /workspace/workbench-design/tools/tdx.py 的只读副本（2026-12-16），
# 公式未改动；阈值与信号组装见 engine.py。
"""通达信指标引擎（周线）——严格按用户原文公式实现，参数一律不改。

约定：
  * 所有序列为 numpy float64，缺失用 NaN。
  * SMA(X,N,M): Y = (M*X + (N-M)*Y_prev)/N         （通达信/同花顺口径）
  * EMA: alpha = 2/(N+1)
  * HHV/LLV/SUM/MA: 起始不足 N 根时按“已有根数”计算（通达信行为）
  * XMA(X,N): 偏移平均，取以 i 为中心、左 N//2 右 N-1-N//2 的均值 → 用到未来数据
  * CROSS(A,B): A[i]>B[i] 且 A[i-1]<=B[i-1]
"""
import numpy as np

NAN = float("nan")


# ---------------- 基础函数 ----------------
def ref(x, n):
    out = np.full_like(x, np.nan)
    if n == 0:
        return x.copy()
    if n > 0:
        out[n:] = x[:-n]
    else:
        out[:n] = x[-n:]
    return out


def ema(x, n):
    out = np.full_like(x, np.nan)
    prev = None
    a = 2.0 / (n + 1.0)
    for i, v in enumerate(x):
        if np.isnan(v):
            continue
        prev = v if prev is None else a * v + (1 - a) * prev
        out[i] = prev
    return out


def sma(x, n, m):
    out = np.full_like(x, np.nan)
    prev = None
    for i, v in enumerate(x):
        if np.isnan(v):
            continue
        prev = v if prev is None else (m * v + (n - m) * prev) / n
        out[i] = prev
    return out


def ma(x, n):
    out = np.full_like(x, np.nan)
    n = int(n)
    if n < 1:
        return out
    csum = np.nancumsum(np.where(np.isnan(x), 0.0, x))
    cnt = np.cumsum(~np.isnan(x))
    for i in range(len(x)):
        if i + 1 < n:
            continue
        j = i - n
        s = csum[i] - (csum[j] if j >= 0 else 0.0)
        c = cnt[i] - (cnt[j] if j >= 0 else 0)
        if c == n:
            out[i] = s / n
    return out


def ma_dyn(x, periods):
    """动态周期 MA（原文 MA(CLOSE,10-CS*10)）：周期取整、最小 1。"""
    out = np.full_like(x, np.nan)
    for i in range(len(x)):
        p = int(periods[i]) if not np.isnan(periods[i]) else 0
        p = max(1, p)
        if i + 1 < p:
            continue
        seg = x[i - p + 1:i + 1]
        if np.isnan(seg).any():
            continue
        out[i] = seg.mean()
    return out


def hhv(x, n):
    out = np.full_like(x, np.nan)
    for i in range(len(x)):
        seg = x[max(0, i - n + 1):i + 1]
        if np.isnan(seg).all():
            continue
        out[i] = np.nanmax(seg)
    return out


def llv(x, n):
    out = np.full_like(x, np.nan)
    for i in range(len(x)):
        seg = x[max(0, i - n + 1):i + 1]
        if np.isnan(seg).all():
            continue
        out[i] = np.nanmin(seg)
    return out


def sum_n(x, n):
    out = np.full_like(x, np.nan)
    for i in range(len(x)):
        seg = x[max(0, i - n + 1):i + 1]
        if np.isnan(seg).all():
            continue
        out[i] = np.nansum(seg)
    return out


def cross(a, b):
    out = np.zeros(len(a), dtype=bool)
    for i in range(1, len(a)):
        if np.isnan(a[i]) or np.isnan(b[i]) or np.isnan(a[i - 1]) or np.isnan(b[i - 1]):
            continue
        out[i] = a[i] > b[i] and a[i - 1] <= b[i - 1]
    return out


def barslast(cond):
    out = np.zeros(len(cond), dtype=float)
    last = -1
    for i in range(len(cond)):
        if cond[i]:
            last = i
            out[i] = 0
        else:
            out[i] = (i - last) if last >= 0 else len(cond) + 1
    return out


def xma(x, n, mode="xma"):
    """XMA(X,N) 及两种可实盘替代。
    mode='xma'    : 原版，中心均值，用到未来 N-1-N//2 根
    mode='ma'     : 延后确认（数学上等于原版右移 N//2 根，完全可复现）
    mode='ema'    : 同周期 EMA 折中替代，无未来数据、滞后更小
    """
    if mode == "ma":
        return ma(x, n)
    if mode == "ema":
        return ema(x, n)
    left = n // 2
    right = n - 1 - left
    out = np.full_like(x, np.nan)
    for i in range(len(x)):
        if i - left < 0 or i + right >= len(x):
            continue
        seg = x[i - left:i + right + 1]
        if np.isnan(seg).any():
            continue
        out[i] = seg.mean()
    return out


def div(a, b, floor=None):
    """逐元素除法，分母 0/NaN → NaN；floor 给定时按 MAX(b,floor) 处理"""
    a = np.asarray(a, dtype=float)
    b = np.asarray(b, dtype=float)
    if floor is not None:
        b = np.where(np.isnan(b), np.nan, np.maximum(b, floor))
    out = np.full(len(a), np.nan)
    ok = (~np.isnan(a)) & (~np.isnan(b)) & (b != 0)
    out[ok] = a[ok] / b[ok]
    return out


def iff(cond, a, b):
    cond = np.asarray(cond, dtype=bool)
    a = np.asarray(a, dtype=float)
    b = np.asarray(b, dtype=float)
    if a.ndim == 0:
        a = np.full(len(cond), float(a))
    if b.ndim == 0:
        b = np.full(len(cond), float(b))
    return np.where(cond, a, b)


# ---------------- 主图 ----------------
def main_chart(o, h, l, c, mode="xma", collapse_tags=True):
    r = {}
    n1, n2 = 9, 5
    mtm = c - ref(c, 2)
    e1 = ema(ema(mtm, n1), n1)
    d1 = ema(ema(np.abs(mtm), n1), n1) + 0.15 * ema(np.abs(mtm), 34)
    r["zl"] = 100 * div(e1, d1, floor=1e-9)

    var1 = (c + h + o + l) / 4
    r["sell"] = xma(var1, 20, mode) * (1 + 80 / 1000.0)
    r["buy"] = xma(var1, 32, mode) * (1 - 100 / 1000.0)

    v8 = div((c - llv(l, 21)) * 100, hhv(h, 21) - llv(l, 21), floor=1e-9)
    v9 = sma(v8, 13, 8)
    r["fast"] = np.ceil(sma(v9, 13, 8))
    r["slow"] = ema(div((c - llv(l, 55)) * 100, hhv(h, 55) - llv(l, 55), floor=1e-9), 3)

    zl = r["zl"]
    with np.errstate(invalid="ignore"):
        jb_r = np.where((zl <= -80) & (c < r["buy"] * 0.97) & (c < o), zl, np.nan)
        jb_s = np.where((zl >= 80) & (c > r["sell"] * 1.03) & (c > o), zl, np.nan)
        dt = np.where((zl <= -70) & (c < r["buy"] * 0.98) & (c < o), zl, np.nan)
        jc = np.where((zl >= 70) & (c > r["sell"] * 1.02) & (c > o), zl, np.nan)

    buy_sig = ((~np.isnan(jb_r)) | (~np.isnan(dt))
               | (cross(c, r["buy"]) & (c < o))
               | ((r["fast"] <= 7) & (r["slow"] <= 3) & (c < o)))
    sell_sig = ((~np.isnan(jb_s)) | (~np.isnan(jc))
                | (cross(c, r["sell"]) & (c > o))
                | ((r["fast"] >= 90) & (r["slow"] >= 95) & (c > o)))
    r["buy_sig"] = buy_sig
    r["sell_sig"] = sell_sig

    jb_buy = buy_sig & (c <= r["buy"] * 0.97) & (c < o)
    normal_buy = buy_sig & (~jb_buy) & (c < o)
    normal_sell = sell_sig & np.isnan(jb_s) & (c > o)
    next_kong = (ref(c, 1) > ref(c, 2)) & (c < o) & np.concatenate(
        [[False], (cross(c, r["sell"]) & (c > o))[:-1]])
    low_tag = (l < r["buy"] * 0.97) & (c < o)
    high_tag = (h > r["sell"] * 1.03) & (c > o)
    if collapse_tags:   # 原文每根都标，手机上一周一个'低'会糊成色带，只保留连续段首
        low_tag = low_tag & ~np.concatenate([[False], low_tag[:-1]])
        high_tag = high_tag & ~np.concatenate([[False], high_tag[:-1]])

    events = []
    for i in np.where(jb_buy)[0]:
        events.append((int(i), "购", float(l[i] * 0.94)))
    for i in np.where(normal_buy)[0]:
        events.append((int(i), "多", float(l[i] * 0.98)))
    for i in np.where(normal_sell)[0]:
        events.append((int(i), "卖出", float(h[i] * 1.02)))
    for i in np.where(next_kong)[0]:
        events.append((int(i), "空", float(h[i] * 1.05)))
    for i in np.where(low_tag)[0]:
        events.append((int(i), "低", float(l[i] * 0.97)))
    for i in np.where(high_tag)[0]:
        events.append((int(i), "高", float(h[i] * 1.04)))
    r["events"] = sorted(events)
    return r


# ---------------- 副图 ----------------
def sub_chart(o, h, l, c, scheme=2):
    r = {}
    n1 = 9
    mtm = c - ref(c, 2)
    r["zl"] = 100 * div(ema(ema(mtm, n1), n1), ema(ema(np.abs(mtm), n1), n1), floor=1e-9)

    n, m, p1, p2 = 18, 34, 89, 110
    base = 91.0
    thr = 33.0
    again = 0.97
    cool = 3

    dt = r["zl"] <= -50          # 定投
    jb_in = r["zl"] <= -85       # 加倍入
    jc = r["zl"] >= 70           # 减仓
    jb_out = r["zl"] >= 85       # 加倍卖
    dt_in = dt                   # 口径=0 → 定投
    dt_now = dt_in | jb_in
    jc_now = jc | jb_out

    var1 = (c + h + o + l) / 4
    buy_rail = ma(var1, m) * (1 - p2 / 1000.0)
    sell_rail = ma(var1, n) * (1 + p1 / 1000.0)

    b1 = c <= buy_rail * 1.02
    b2 = dt

    v1 = ref(var1, 1)
    v2 = div(sma(np.abs(l - v1), 13, 1), sma(np.maximum(l - v1, 0), 10, 1), floor=1e-6)
    v3 = ema(v2, 10)
    v4 = llv(l, 33)
    v5 = ema(np.where(l <= v4, v3, 0.0), 3)
    b3 = (v5 > ref(v5, 1)) & (v5 == hhv(v5, 10))

    dir_ = np.abs(c - ref(c, 10))
    vir = sum_n(np.abs(c - ref(c, 1)), 10)
    er = div(dir_, vir, floor=1e-6)
    cs = sma(er * (2 / 3.0 - 2 / 14.0) + 2 / 14.0, 3, 1)
    verd = ema(ma_dyn(c, 10 - cs * 10), 2)
    cd = div(c, verd, floor=1e-9) * 100
    od = div(o, verd, floor=1e-9) * 100
    ol = div(l, verd, floor=1e-9) * 100
    b4 = (ol < base) & (c > o) & cross(cd, np.full(len(c), base))

    m5, m10, m20 = ma(c, 5), ma(c, 10), ma(c, 20)
    m30, m60 = ma(c, 30), ma(c, 60)
    md = np.maximum.reduce([m5, m10, m20, m30, m60])
    mn = np.minimum.reduce([m5, m10, m20, m30, m60])
    mj = div(md - mn, c, floor=1e-9) <= 0.02
    dif = ema(c, 12) * 10 - ema(c, 26) * 10
    dea = ema(dif, 9) * 10
    b5 = mj & cross(dea, dif) & (c > m5)

    aa2 = div(c - ma(c, 8), ma(c, 8), floor=1e-9) * 100
    aa3 = div(c - ma(c, 13), ma(c, 13), floor=1e-9) * 100
    aa4 = div(c - ma(c, 34), ma(c, 34), floor=1e-9) * 100
    aa5 = (aa2 + 2 * aa3 + 3 * aa4) / 6
    a6 = ma(aa5, 5)
    b6 = a6 <= -12

    s1 = c >= sell_rail * 0.98
    s2 = jc
    v21 = div(sma(np.abs(h - v1), 13, 1), sma(np.minimum(h - v1, 0), 10, 1))
    v31 = ema(v21, 10)
    v41 = hhv(h, 33)
    v51 = ema(np.where(h >= v41, v31, 0.0), 3)
    s3 = (v51 > ref(v51, 1)) & (v51 == hhv(v51, 10))
    s4 = (cd < od) & cross(np.full(len(c), base), cd)
    s5 = a6 >= 12

    lc = ref(c, 1)
    rsi6 = div(sma(np.maximum(c - lc, 0), 6, 1),
               sma(np.abs(c - lc), 6, 1), floor=1e-6) * 100
    f_rsi = rsi6 < 30
    pos = div(c - llv(c, 250), hhv(c, 250) - llv(c, 250), floor=1e-9)
    f_low = pos <= 0.20
    f_deep = pos <= 0.10

    bs = (b1.astype(float) + b2 + b3 + b4 + b5 + b6) * 16.67
    ss = (s1.astype(float) + s2 + s3 + s4 + s5) * 20
    r["bstrength"] = bs
    r["sstrength"] = ss

    buy_sig = (bs > thr) & dt & f_rsi & f_low & f_deep
    sell_sig = (ss > thr) & jc
    r["buy_sig"] = buy_sig
    r["sell_sig"] = sell_sig

    dist = np.minimum(barslast(buy_sig), 500)
    last_px = np.array([c[i - int(dist[i])] if 0 <= int(dist[i]) <= i else np.nan
                        for i in range(len(c))])
    cheaper = c < last_px * again
    cooled = dist >= cool
    backup = dt_now & cheaper & cooled & f_low
    j1 = dt_now & f_low & f_deep & (bs > 16.67)
    j2 = (buy_sig & ~np.concatenate([[False], buy_sig[:-1]])) | \
         (backup & ~np.concatenate([[False], backup[:-1]]))
    j3 = dt_now & (bs > thr) & (rsi6 < 40) & f_low & cheaper
    j4 = dt_now & (b1 | b6) & f_deep & cheaper & cooled
    j5 = dt_now & cheaper & cooled & (c < ref(c, 1))
    pick = {1: j1, 2: j2, 3: j3, 4: j4, 5: j5}[scheme]
    r["buy_word"] = pick
    r["sell_word"] = sell_sig & ~np.concatenate([[False], sell_sig[:-1]])

    jb_buy = pick & jb_in
    normal_buy = pick & (~jb_in)
    jb_sell = r["sell_word"] & jb_out
    normal_sell = r["sell_word"] & (~jb_out)

    # 指标②（副图一·主力轨道）：主力状态首次进入点
    def edges(mask):
        return mask & ~np.concatenate([[False], mask[:-1]])

    ev1 = []
    for i in np.where(edges(jb_in))[0]:
        ev1.append((int(i), "加倍入"))
    for i in np.where(edges(dt & ~jb_in))[0]:
        ev1.append((int(i), "定投"))
    for i in np.where(edges(jc & ~jb_out))[0]:
        ev1.append((int(i), "减仓"))
    for i in np.where(edges(jb_out))[0]:
        ev1.append((int(i), "加倍卖"))

    # 指标③（副图二·强度裁决）：合成买卖字
    ev2 = []
    for i in np.where(normal_buy)[0]:
        ev2.append((int(i), "买"))
    for i in np.where(jb_buy)[0]:
        ev2.append((int(i), "倍买"))
    for i in np.where(normal_sell)[0]:
        ev2.append((int(i), "卖"))
    for i in np.where(jb_sell)[0]:
        ev2.append((int(i), "倍卖"))

    r.update({
        "buy_rail": buy_rail, "sell_rail": sell_rail, "cd": cd, "od": od, "ol": ol,
        "b1": b1, "b2": b2, "b3": b3, "b4": b4, "b5": b5, "b6": b6,
        "s1": s1, "s2": s2, "s3": s3, "s4": s4, "s5": s5,
        "dt": dt, "jb_in": jb_in, "jc": jc, "jb_out": jb_out,
        "pos250": pos, "rsi6": rsi6,
        "ev1": sorted(ev1), "ev2": sorted(ev2),
        # 兼容旧字段
        "events": sorted([(i, k, 112) for i, k in ev2]),
    })
    return r
