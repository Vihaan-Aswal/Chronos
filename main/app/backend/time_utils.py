"""
Shared ISO-8601 parsing used by assessment, presence, and case management.
"""
from datetime import datetime, timezone
from typing import Optional, Union


def normalize_optional_dt(
    value: Optional[Union[str, datetime]]
) -> Optional[datetime]:
    """Return a timezone-aware datetime, or None when the value is absent/invalid."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    try:
        return parse_iso_datetime(value)
    except (TypeError, ValueError):
        return None


def parse_iso_datetime(
    value: Optional[Union[str, datetime]],
    *,
    fallback_now: bool = False,
) -> datetime:
    """Parse an ISO-8601 value into a timezone-aware UTC datetime.

    ``fallback_now`` keeps the tolerant behaviour needed by event ingestion:
    a missing or malformed timestamp becomes "now" instead of aborting.
    """
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)

    if value is None:
        if fallback_now:
            return datetime.now(timezone.utc)
        raise ValueError("Missing ISO-8601 datetime value")

    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        if fallback_now:
            return datetime.now(timezone.utc)
        raise

    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)
