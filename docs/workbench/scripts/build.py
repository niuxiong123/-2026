#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""工作台构建：抓数 → 指标 → signals.json + data.json。

失败策略（与 S1 一致）：
  * 可用标的少于 fetch.min_ok → 整轮失败，**不覆盖** app/data.json，页面继续用上一版；
  * 单只失败 → 沿用本地缓存并在该标的标 stale，页面标红，不进执行清单；
  * 任何失败都不会把旧数据伪装成新数据：generated_at 只在成功写入时更新。
"""
import json
import os
import sys
import traceback
from datetime import date, datetime, timedelta, timezone

BASE = os.path.dirname(os.path.abspath(__file__))
APP = os.environ.get("WB_OUT") or os.path.join(os.path.dirname(BASE), "app")
sys.path.insert(0, BASE)

import engine  # noqa: E402
import fetch_bars  # noqa: E402
import universe  # noqa: E402

BJ = timezone(timedelta(hours=8))


def now_bj():
    return datetime.now(BJ)


def _read_json(paths):
    for p in paths:
        try:
            with open(p, encoding="utf-8") as fh:
                return json.load(fh), p
        except Exception:
            continue
    return None, None


MACRO_ITEMS = [
    ("pmi", "PMI", "", 1),
    ("vix", "VIX（日频）", "", 2),
    ("cn10y", "中债10年", "%", 2),
    ("us10y", "美债10年", "%", 2),
    ("breadth_up", "上涨占比", "%", 1),
    ("dxy", "美元指数", "", 1),
]


def _age_days(date_str, today):
    try:
        return (today - date.fromisoformat(str(date_str)[:10])).days
    except Exception:
        return None


def _level(days, warn, err):
    if days is None:
        return "none"
    if days > err:
        return "err"
    if days > warn:
        return "warn"
    return "ok"


def build_market(cfg, today):
    """大盘仓位与宏观温度：只读同源 JSON，缺失/过期照实标，不补假数。"""
    fresh = cfg["freshness"]
    warn, err = int(fresh["ref_warn_days"]), int(fresh["ref_error_days"])
    sb, sb_path = _read_json([
        "/workspace/repo/docs/stockbond.json",
        "/workspace/workbench-audit/raw/stockbond.json",
    ])
    position = {"ok": False, "reason": "找不到 stockbond.json，仓位留空"}
    if sb and isinstance(sb.get("latest"), dict):
        L = sb["latest"]
        cheng = L.get("final_position")
        valid = isinstance(cheng, (int, float)) and 0 <= cheng <= 100
        days = _age_days(L.get("date"), today)
        position = {
            "ok": bool(valid),
            "date": L.get("date"),
            "ageDays": days,
            "level": _level(days, warn, err),
            "cheng": cheng if valid else None,
            "percent": round(float(cheng), 1) if valid else None,
            "pct": L.get("pct"),
            "reason": L.get("final_reason") or "",
            "generatedAt": sb.get("generated_at"),
            "source": sb_path,
            "invalid": not valid,
        }

    macro, macro_path = _read_json([
        "/workspace/repo/docs/macro.json",
        "/workspace/workbench-audit/raw/owner_macro.json",
    ])
    items = []
    macro_meta = {"ok": False, "generatedAt": None, "source": None,
                  "okCount": None, "total": None}
    if macro:
        data = macro.get("data") or {}
        macro_meta.update({
            "ok": bool(data), "generatedAt": macro.get("generated_at"),
            "source": macro_path, "okCount": macro.get("ok_count"),
            "total": macro.get("total"),
        })
        for key, label, unit, nd in MACRO_ITEMS:
            node = data.get(key) or {}
            val = node.get("value")
            if val is None:
                continue
            as_of = node.get("asOf")
            d = _age_days(as_of, today)
            items.append({
                "key": key, "label": label, "unit": unit,
                "value": round(float(val), nd) if isinstance(val, (int, float)) else val,
                "asOf": as_of, "ageDays": d, "level": _level(d, warn, err),
            })
    return {
        "position": position,
        "macro": dict(macro_meta, items=items),
        "thresholds": {"warnDays": warn, "errorDays": err},
    }


def write_atomic(path, payload):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def rank_key(item):
    """可执行度：可建仓 → 观察 → 减仓 → 无信号 → 数据不足 → 数据过期。"""
    code = item["code"]
    if item["status"] != "ok":
        return (4, 0, 0, code)
    tone = item["decision"]["tone"]
    order = {"buy": 0, "watch": 1, "sell": 2, "hold": 3}
    strength = (item.get("signal") or {}).get("strength", 0)
    if item.get("dataStale"):
        return (5, order.get(tone, 3), -float(strength), code)
    return (order.get(tone, 3), 0, -float(strength), code)


def main():
    cfg = fetch_bars.load_config()
    now0 = now_bj()
    trading, idx_date = fetch_bars.market_open_today(now0)
    os.makedirs(APP, exist_ok=True)
    write_atomic(os.path.join(APP, "calendar.json"), {
        "schema": 1, "date": now0.date().isoformat(), "trading": trading,
        "indexLast": idx_date, "checked_at": now0.isoformat(timespec="seconds"),
    })
    if not trading:
        print("今日休市（上证指数最后一根 %s）：不重建、不覆盖线上数据" % idx_date)
        return 2
    uni, uni_path = universe.load(cfg)
    print("标的池 %d 只：%s" % (len(uni), uni_path))

    fetched = fetch_bars.fetch_all(uni, cfg)
    ok = [c for c, e in fetched.items() if e["weekly"] and e["monthly"]]
    if len(ok) < int(cfg["fetch"]["min_ok"]):
        print("只有 %d 只取到数据（< %d），本轮不覆盖页面数据"
              % (len(ok), int(cfg["fetch"]["min_ok"])))
        return 1

    now = now_bj()
    items = {}
    rows = []
    stale_codes = []
    failed = []
    for u in uni:
        code = u["code"]
        e = fetched.get(code) or {}
        weekly, monthly = e.get("weekly") or [], e.get("monthly") or []
        if not weekly or not monthly:
            failed.append({"code": code, "name": u["name"],
                           "error": e.get("error") or "无数据"})
        try:
            item, sig_rows = engine.analyze(
                code, u["name"], weekly, monthly, cfg, now,
                cfg["source"], "；".join(e.get("notes") or []),
                fetched=e.get("fetched"))
        except Exception as exc:
            traceback.print_exc()
            item = {"code": code, "name": u["name"], "status": "insufficient",
                    "reason": "指标计算失败：%s" % str(exc)[:120]}
            sig_rows = []
        item["indexName"] = u.get("indexName") or ""
        item["dataStale"] = bool(e.get("notes"))
        item["sourceFallback"] = (e.get("source") == "sina")
        if item["dataStale"]:
            stale_codes.append(code)
        items[code] = item
        rows.extend(sig_rows)

    order = sorted(items, key=lambda c: rank_key(items[c]))
    weekly_last = max((it["weekly"]["lastBarTime"] for it in items.values()
                       if it.get("weekly")), default=None)
    weekly_confirmed_date = max(
        (it["weekly"]["lastConfirmedDate"] for it in items.values()
         if it.get("weekly")), default=None)
    monthly_confirmed_date = max(
        (it["monthly"]["lastConfirmedDate"] for it in items.values()
         if it.get("monthly") and it["monthly"].get("lastConfirmedDate")),
        default=None)

    n_fallback = sum(1 for it in items.values() if it.get("sourceFallback"))
    payload = {
        "meta": {
            "schema": 1,
            "generated_at": now.isoformat(timespec="seconds"),
            "source": cfg["source"],
            "sourceLabel": "腾讯 ifzq 前复权",
            "mode": ("intraday" if any((it.get("weekly") or {}).get("partial")
                                       for it in items.values() if it.get("weekly")) else "close"),
            "universe": {"path": uni_path, "count": len(uni)},
            "status": "partial" if (stale_codes or failed) else "ok",
            "bars": {
                "weeklyLast": weekly_last,
                "weeklyConfirmed": weekly_confirmed_date,
                "monthlyConfirmed": monthly_confirmed_date,
            },
            "fetch": {
                "ok": len(ok),
                "fallback": n_fallback,
                "staleCodes": stale_codes,
                "failed": failed,
                "minOk": int(cfg["fetch"]["min_ok"]),
            },
            "config": {
                "sub1": cfg["indicators"]["sub1"],
                "sub2": cfg["indicators"]["sub2"],
                "gate": cfg["indicators"]["gate"],
                "ttlBars": cfg["ttl_bars"]["W"],
                "freshness": cfg["freshness"],
            },
            "rules": {
                "W": "周线出买卖点（副图一档位 + 副图二扳机），信号 4 根内有效",
                "M": "月线只做方向闸门（MA12 向下否决周线买点），不出买卖点",
                "main": "主图 XMA 用 causal（滞后 9/15 周），只做结构，不进执行清单",
                "position": "倍买/买2 8–12%，买 4–8%，被闸门否决 0，卖 0–2%",
                "short": "样本不足（周线 <60 根）照常算、照常出信号，只标「样本 N 根 · 仅供参照」；"
                         "POS250 用上市以来分位，月线不足时自动缩短 MA 与斜率窗口",
            },
            "market": build_market(cfg, now.date()),
        },
        "order": order,
        "items": items,
    }

    os.makedirs(APP, exist_ok=True)
    write_atomic(os.path.join(APP, "data.json"), payload)
    write_atomic(os.path.join(APP, "signals.json"),
                 sorted(rows, key=lambda r: (r["code"], r["bar_time"],
                                             r["indicator"], r["side"])))

    n_sig = sum(1 for it in items.values()
                if it["status"] == "ok" and it["decision"]["tone"] in ("buy", "sell"))
    n_watch = sum(1 for it in items.values()
                  if it["status"] == "ok" and it["decision"]["tone"] == "watch")
    print("写入 %s（%d 只，可执行 %d，观察 %d，信号行 %d）"
          % (os.path.join(APP, "data.json"), len(items), n_sig, n_watch, len(rows)))
    print("周线确认 %s / 行情最后 %s / 月线确认 %s"
          % (weekly_confirmed_date, weekly_last, monthly_confirmed_date))
    if stale_codes:
        print("沿用缓存（标红）：%s" % ",".join(stale_codes[:10]))
    if failed:
        print("无数据：%s" % ",".join(f["code"] for f in failed[:10]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
