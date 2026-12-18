from __future__ import annotations

import json
import re
import threading
from datetime import date
from pathlib import Path
from typing import Any

from .workspace import ensure_workspace

_LOCK = threading.RLock()
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _path() -> Path:
    return ensure_workspace() / "System" / "daily-plans.json"


def _load() -> dict[str, Any]:
    path = _path()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def get(day: str | None = None) -> dict[str, str]:
    day = day or date.today().isoformat()
    _validate_date(day)
    with _LOCK:
        item = _load().get(day) or {}
    return {"date": day, "content": str(item.get("content") or ""), "updated": str(item.get("updated") or "")}


def save(payload: dict[str, Any]) -> dict[str, str]:
    if not isinstance(payload, dict):
        raise ValueError("每日计划必须是 JSON 对象")
    day = str(payload.get("date") or date.today().isoformat())
    _validate_date(day)
    content = payload.get("content", "")
    if not isinstance(content, str):
        raise ValueError("计划内容必须是文本")
    content = content.strip()
    if len(content) > 20000:
        raise ValueError("计划内容不能超过 20000 个字符")
    from datetime import datetime

    updated = datetime.now().isoformat(timespec="seconds")
    with _LOCK:
        records = _load()
        records[day] = {"content": content, "updated": updated}
        path = _path()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(records, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(path)
    return {"date": day, "content": content, "updated": updated}


def _validate_date(value: str) -> None:
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        raise ValueError("日期必须是 YYYY-MM-DD")
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("日期无效") from exc
