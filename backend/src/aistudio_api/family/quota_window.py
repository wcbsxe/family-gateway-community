"""额度日按美西当地午夜估算。冷却结束时间不用于反推统计起点。"""

from datetime import UTC, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def quota_window(now_ms: int) -> dict:
    try:
        zone = ZoneInfo("America/Los_Angeles")
        source = "pacific_midnight_estimate"
    except ZoneInfoNotFoundError:
        # 与调度器无时区库时的保底策略一致。夏令时可能偏差一小时。
        zone = timezone(timedelta(hours=-8))
        source = "fixed_utc_minus_8_estimate"
    now = datetime.fromtimestamp(now_ms // 1000, UTC).astimezone(zone)
    start = now.replace(hour=0, minute=0, second=0, microsecond=0, fold=0)
    end = start + timedelta(days=1)
    return {
        "start_ms": int(start.timestamp()) * 1000,
        "reset_ms": int(end.timestamp()) * 1000,
        "source": source,
    }
