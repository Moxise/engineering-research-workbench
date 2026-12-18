"""v261209 · 知识分析快照（只读）。

为什么单开一个接口：派生索引只覆盖部分条目（本机实测 50/293），
而「知识分析」页要的是全量结构与缺口，所以这里按磁盘扫描取全量
（store.list_docs），与概览页走的 indexer.dashboard 互补：
概览看节奏，分析看结构。

索引里有多少条单独返回（index.entries），供页面标注「索引滞后」，
避免用户把「索引少」误读成「库小」。
"""
from __future__ import annotations

import json
import time
from typing import Any

from . import store

# 文件扫描比索引慢（本机 293 条约 0.6s），给一个短缓存；
# 页面上的「刷新」带 refresh=1 强制重算。
CACHE_TTL = 30.0
_cache: dict[str, Any] = {"at": 0.0, "data": None}


def _load_project_records() -> list[dict[str, Any]]:
    """读 System/projects.json（只读，不触发 ensure_registry 的迁移写入）。"""
    try:
        path = store.ensure_workspace() / "System" / "projects.json"
        raw = json.loads(path.read_text(encoding="utf-8"))
        rows = raw if isinstance(raw, list) else []
    except Exception:
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        out.append({
            "id": str(row.get("id") or ""),
            "name": str(row.get("name") or ""),
            "display_name": str(row.get("display_name") or ""),
            "status": str(row.get("status") or ""),
            "parent_id": str(row.get("parent_id") or ""),
        })
    return out


def _index_count() -> int | None:
    try:
        from . import indexer

        status = indexer.status() or {}
        counts = status.get("counts") if isinstance(status.get("counts"), dict) else {}
        for value in (counts.get("documents"), status.get("documents"), status.get("entries")):
            if isinstance(value, int):
                return value
        return None
    except Exception:
        return None


def snapshot(force: bool = False) -> dict[str, Any]:
    now = time.time()
    if not force and _cache["data"] and now - _cache["at"] < CACHE_TTL:
        return _cache["data"]

    labels = store.kind_label_map()
    entries: list[dict[str, Any]] = []
    for doc in store.list_docs():
        kind = str(doc.get("kind") or "")
        projects = [str(x).strip() for x in (doc.get("projects") or []) if str(x).strip()]
        if not projects and str(doc.get("project") or "").strip():
            projects = [str(doc.get("project")).strip()]
        entries.append({
            "id": str(doc.get("id") or ""),
            "kind": kind,
            "kind_label": labels.get(kind, kind),
            "title": str(doc.get("title") or ""),
            "status": str(doc.get("status") or ""),
            "created": str(doc.get("created") or ""),
            "updated": str(doc.get("updated") or ""),
            "projects": projects,
            "tags": [str(x).strip() for x in (doc.get("tags") or []) if str(x).strip()],
            "pinned": bool(doc.get("pinned")),
            "excerpt": str(doc.get("excerpt") or "")[:180],
        })

    data = {
        "generated": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "source": "files",
        "entries": entries,
        "projects": _load_project_records(),
        "index": {"entries": _index_count()},
    }
    _cache["at"] = now
    _cache["data"] = data
    return data
