#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""抓腾讯 ifzq 前复权周线 / 月线。

规则：
  * 每个标的的周线、月线分别抓，单个失败不影响其他标的；
  * 抓取失败或返回比缓存更旧的序列时，沿用 cache/bars.json 里的上一版，
    并在结果里标 fresh=False（页面据此标红，绝不当作新数据）；
  * 全部结果原子写回缓存，供下一次失败时兜底。

单独运行：python3 scripts/fetch_bars.py   # 只刷新缓存，不出页面数据
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

BJ = timezone(timedelta(hours=8))
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")
BASE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(BASE, "cache", "bars.json")
API = "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get"


def now_bj():
    return datetime.now(BJ)


def prefix_of(code):
    return "sh" if code[:1] in "569" else "sz"


def http_text(url, timeout=30):
    cmd = ["curl", "-sS", "--compressed", "--max-time", str(timeout),
           "-H", "User-Agent: " + UA, url]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=timeout + 8)
        if p.returncode == 0 and p.stdout:
            return p.stdout.decode("utf-8", "ignore")
    except Exception:
        pass
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "ignore")
    except Exception:
        return ""


def parse_kline(symbol, period, count, fq="qfq"):
    """返回 [[date, open, close, high, low], ...]，失败为 []。"""
    url = "%s?param=%s,%s,,,%d,%s&_=%d" % (
        API, symbol, period, count, fq, int(time.time() * 1000))
    text = http_text(url)
    if not text:
        return []
    try:
        j = json.loads(text)
    except Exception:
        lo, hi = text.find("{"), text.rfind("}")
        if lo < 0 or hi <= lo:
            return []
        try:
            j = json.loads(text[lo:hi + 1])
        except Exception:
            return []
    node = (j.get("data") or {}).get(symbol) or {}
    arr = node.get(fq + period) or node.get(period) or []
    rows = []
    for r in arr:
        if len(r) < 6:
            continue
        try:
            rows.append([r[0], float(r[1]), float(r[2]), float(r[3]), float(r[4])])
        except (TypeError, ValueError):
            continue
    rows.sort(key=lambda x: x[0])
    return rows


def fetch_one(code, cfg):
    symbol = prefix_of(code) + code
    f = cfg["fetch"]
    out = {}
    errs = []
    for key, period, count in (("weekly", "week", f["weekly_count"]),
                               ("monthly", "month", f["monthly_count"])):
        rows = []
        for attempt in range(int(f["retries"])):
            rows = parse_kline(symbol, period, count)
            if rows:
                break
            time.sleep(0.8 + attempt * 0.8)
        if rows:
            out[key] = rows
        else:
            errs.append(period)
    out["error"] = "；".join("取不到%s线" % ("周" if p == "week" else "月")
                            for p in errs) if errs else ""
    return code, out


def load_cache():
    try:
        with open(CACHE, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {"updated_at": None, "weekly": {}, "monthly": {}}


def save_cache(cache):
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    tmp = CACHE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cache, fh, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, CACHE)


def fetch_all(universe, cfg):
    """返回 {code: {weekly, monthly, fresh, error, fetched:{weekly,monthly}}}"""
    cache = load_cache()
    old_meta = cache.get("meta") or {}
    results = {}
    jobs = [u["code"] for u in universe]
    stamp = now_bj().isoformat(timespec="seconds")
    with ThreadPoolExecutor(max_workers=int(cfg["fetch"]["workers"])) as ex:
        for code, got in ex.map(lambda c: fetch_one(c, cfg), jobs):
            entry = {"fresh": True, "notes": [], "fetched": {}}
            for key, label in (("weekly", "周线"), ("monthly", "月线")):
                new_rows = got.get(key) or []
                old_rows = cache.get(key, {}).get(code) or []
                if new_rows and (not old_rows or new_rows[-1][0] >= old_rows[-1][0]):
                    entry[key] = new_rows
                    entry[key + "_from"] = "fetch"
                    entry["fetched"][key] = stamp
                elif old_rows:
                    entry[key] = old_rows
                    entry[key + "_from"] = "cache"
                    entry["fetched"][key] = ((old_meta.get(code) or {}).get(key)
                                             or cache.get("updated_at") or stamp)
                    entry["fresh"] = False
                    entry["notes"].append(
                        "%s取数失败，沿用 %s 缓存" % (label, old_rows[-1][0]))
                else:
                    entry[key] = []
                    entry[key + "_from"] = "none"
                    entry["fresh"] = False
                    entry["notes"].append("%s无数据" % label)
            entry["error"] = got.get("error", "")
            results[code] = entry

    new_cache = {"updated_at": cache.get("updated_at") or stamp,
                 "weekly": {}, "monthly": {}, "meta": {}}
    got_new = False
    for code, e in results.items():
        if e["weekly"]:
            new_cache["weekly"][code] = e["weekly"]
        if e["monthly"]:
            new_cache["monthly"][code] = e["monthly"]
        meta = {}
        for key in ("weekly", "monthly"):
            if e["fetched"].get(key) == stamp:
                meta[key] = stamp
                got_new = True
            elif (old_meta.get(code) or {}).get(key):
                meta[key] = old_meta[code][key]
            elif e["fetched"].get(key):
                meta[key] = e["fetched"][key]
        new_cache["meta"][code] = meta
    if got_new:
        new_cache["updated_at"] = stamp
    save_cache(new_cache)
    return results


def load_config():
    with open(os.path.join(BASE, "config.json"), encoding="utf-8") as fh:
        return json.load(fh)


if __name__ == "__main__":
    sys.path.insert(0, BASE)
    import universe

    cfg = load_config()
    uni, src = universe.load(cfg)
    print("标的池 %d 只（%s）" % (len(uni), src))
    res = fetch_all(uni, cfg)
    bad = [c for c, e in res.items() if not e["fresh"]]
    print("完成：%d 只，其中未取到新数据 %d 只 %s"
          % (len(res), len(bad), ",".join(bad[:8])))
