#!/usr/bin/env python3
"""Regression check for the two pricing rules the plugin implements.

1. DeepSeek's peak window: 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday.
2. OpenRouter catalog windows: `utc_start`/`utc_end` arrive both as hours
   (`4`) and as hundredths (`400`); the latter used to be read as hours, which
   silently priced peak hours at the off-peak rate.

This mirrors `index.js` (`isDeepSeekPeak`, `utcHour`, `effectivePricing`). If
the plugin changes, update this file too — it is a spec, not a shared module.
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone

WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]


def utc_hour(value, fallback):
    if value is None:
        return fallback
    raw = float(value)
    return raw / 100 if raw > 24 else raw


def is_deepseek_peak(when: datetime) -> bool:
    if when.weekday() >= 5:  # Saturday, Sunday
        return False
    hour = when.hour
    return (1 <= hour < 4) or (6 <= hour < 10)


def pick(override: dict, key: str, fallback):
    value = override.get(key)
    return float(value) if value is not None else fallback


def effective_pricing(pricing: dict, when: datetime):
    base = {
        "prompt": float(pricing["prompt"]) if "prompt" in pricing else None,
        "completion": float(pricing["completion"]) if "completion" in pricing else None,
        "cacheRead": float(pricing["input_cache_read"]) if "input_cache_read" in pricing else None,
    }
    day = WEEKDAYS[(when.weekday() + 1) % 7]  # Python Monday=0, the catalog says "monday"
    hour = when.hour
    for override in pricing.get("overrides") or []:
        days = override.get("utc_days")
        if days is not None and day not in days:
            continue
        start = utc_hour(override.get("utc_start"), 0)
        end = utc_hour(override.get("utc_end"), 24)
        inside = (start <= hour < end) if end > start else (hour >= start or hour < end)
        if not inside:
            continue
        return {
            "prompt": pick(override, "prompt", base["prompt"]),
            "completion": pick(override, "completion", base["completion"]),
            "cacheRead": pick(override, "input_cache_read", base["cacheRead"]),
        }
    return base


def at(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(timezone.utc)


PEAK_CASES = [
    ("2026-11-02T00:30:00Z", False),
    ("2026-11-02T02:00:00Z", True),
    ("2026-11-02T03:59:00Z", True),
    ("2026-11-02T05:00:00Z", False),
    ("2026-11-02T06:00:00Z", True),
    ("2026-11-02T09:06:00Z", True),
    ("2026-11-02T10:00:00Z", False),
    ("2026-11-07T09:00:00Z", False),  # Saturday
]

# One catalog entry as OpenRouter actually serves it: base price is the peak
# rate, and the override windows are spelled hour*100.
CATALOG_ENTRY = {
    "prompt": "0.0000003",
    "completion": "0.0000012",
    "input_cache_read": "0.000000006",
    "overrides": [
        {"utc_days": ["saturday", "sunday"], "prompt": "0.00000015", "completion": "0.0000006",
         "input_cache_read": "0.000000003"},
        {"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"], "utc_start": 0, "utc_end": 100,
         "prompt": "0.00000015", "completion": "0.0000006", "input_cache_read": "0.000000003"},
        {"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"], "utc_start": 100, "utc_end": 400,
         "prompt": "0.0000003", "completion": "0.0000012", "input_cache_read": "0.000000006"},
        {"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"], "utc_start": 400, "utc_end": 600,
         "prompt": "0.00000015", "completion": "0.0000006", "input_cache_read": "0.000000003"},
        {"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"], "utc_start": 600, "utc_end": 1000,
         "prompt": "0.0000003", "completion": "0.0000012", "input_cache_read": "0.000000006"},
        {"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"], "utc_start": 1000, "utc_end": 0,
         "prompt": "0.00000015", "completion": "0.0000006", "input_cache_read": "0.000000003"},
    ],
}

WINDOW_CASES = [
    ("2026-11-02T00:30:00Z", 0.00000015),  # 00:00-01:00 off-peak
    ("2026-11-02T02:00:00Z", 0.0000003),   # 01:00-04:00 peak
    ("2026-11-02T05:00:00Z", 0.00000015),  # 04:00-06:00 off-peak
    ("2026-11-02T09:06:00Z", 0.0000003),   # 06:00-10:00 peak
    ("2026-11-02T12:00:00Z", 0.00000015),  # 10:00-24:00 off-peak
    ("2026-11-07T09:00:00Z", 0.00000015),  # weekend
]


def main() -> int:
    problems = 0
    for text, expected in PEAK_CASES:
        actual = is_deepseek_peak(at(text))
        ok = actual == expected
        problems += 0 if ok else 1
        print(f"{'ok  ' if ok else 'FAIL'} peak   {text} → {actual}")
    for text, expected in WINDOW_CASES:
        price = effective_pricing(CATALOG_ENTRY, at(text))
        ok = abs(price["prompt"] - expected) < 1e-12
        problems += 0 if ok else 1
        print(f"{'ok  ' if ok else 'FAIL'} window {text} → prompt {price['prompt']:.9f} (want {expected:.9f})")
    if problems:
        print(f"\n{problems} check(s) failed", file=sys.stderr)
        return 1
    print("\nall pricing checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
