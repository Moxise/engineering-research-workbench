from datetime import date

import pytest

from app import daily_plans


def test_daily_plan_round_trip_is_date_scoped(tmp_path, monkeypatch):
    monkeypatch.setattr(daily_plans, "ensure_workspace", lambda: tmp_path)

    saved = daily_plans.save({"date": "2026-11-25", "content": "完成配准实验\n整理指标"})

    assert saved["date"] == "2026-11-25"
    assert saved["content"] == "完成配准实验\n整理指标"
    assert daily_plans.get("2026-11-25")["content"] == saved["content"]
    assert daily_plans.get("2026-11-26")["content"] == ""


@pytest.mark.parametrize("value", ["2026-02-30", "not-a-date", "2026-1-01"])
def test_daily_plan_rejects_invalid_dates(value):
    with pytest.raises(ValueError):
        daily_plans.save({"date": value, "content": "计划"})


def test_daily_plan_defaults_to_today(tmp_path, monkeypatch):
    monkeypatch.setattr(daily_plans, "ensure_workspace", lambda: tmp_path)
    today = date.today().isoformat()

    assert daily_plans.save({"content": "今日安排"})["date"] == today
    assert daily_plans.get()["content"] == "今日安排"
