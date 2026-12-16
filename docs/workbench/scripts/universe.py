#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""标的池加载：优先用 etf-universe/etfs_clean.json，缺失时退回现有 54 只。

不把任何代码写死在代码里；改变标的只改配置的 candidates 顺序或文件内容。
兼容三种文件形态：
  * [{"code","name",...}, ...]
  * {"etfs": [...]} / {"items": [...]} / {"funds": [...]}
  * {"510300": {"name": ...}, ...}
"""
import json
import os


def _normalize(obj):
    rows = obj
    if isinstance(obj, dict):
        for key in ("etfs", "items", "funds", "universe"):
            if isinstance(obj.get(key), list):
                rows = obj[key]
                break
        else:
            rows = [dict(v, code=k) for k, v in obj.items()
                    if isinstance(v, dict)]
    out = []
    seen = set()
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        code = str(r.get("code") or r.get("symbol") or "").strip()
        if not (len(code) == 6 and code.isdigit()):
            continue
        if code in seen:
            continue
        seen.add(code)
        out.append({
            "code": code,
            "name": r.get("name") or r.get("short_name") or code,
            "indexName": r.get("index_name") or r.get("indexName") or "",
            "indexCode": r.get("index_code") or r.get("indexCode") or "",
        })
    return out


def load(cfg, env_path=None):
    """返回 (universe, source_path)。全部候选都不存在时抛错，不静默降级。"""
    candidates = []
    if env_path:
        candidates.append(env_path)
    env = os.environ.get("WORKBENCH_UNIVERSE")
    if env:
        candidates.append(env)
    candidates += cfg.get("universe_candidates", [])

    tried = []
    for path in candidates:
        if not path or path in tried:
            continue
        tried.append(path)
        if not os.path.exists(path):
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                rows = _normalize(json.load(fh))
        except Exception as exc:
            print("标的池读取失败 %s：%s" % (path, exc))
            continue
        if len(rows) >= 5:
            return rows, path
        print("标的池 %s 只有 %d 只，跳过" % (path, len(rows)))
    raise SystemExit("找不到可用的标的池，已尝试：%s" % "、".join(tried))
