#!/usr/bin/env python3
"""Ski Week data pipeline.

Fetches live terrain/lift counts (Vail primary with OnTheSnow live fallback)
and batched summit-downscaled 7-day forecasts from Open-Meteo into
data/conditions.json with per-resort fault isolation.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

SCHEMA_VERSION = 1
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
ONTHESNOW_SKIREPORT_URL_TMPL = "https://www.onthesnow.com/{region}/skireport"
WET_BULB_THRESHOLD_F = 27.5

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


class TerrainFetchError(Exception):
    """Raised when a resort terrain page is blocked, invalid, or unreachable."""


def wet_bulb_f(temp_f: float, rh_pct: float) -> float:
    """Compute wet-bulb temperature (°F) from dry-bulb °F and RH% via Stull (2011)."""
    t_c = (temp_f - 32.0) * (5.0 / 9.0)
    rh = max(5.0, min(100.0, float(rh_pct)))
    tw_c = (
        t_c * math.atan(0.151977 * math.sqrt(rh + 8.313659))
        + math.atan(t_c + rh)
        - math.atan(rh - 1.676331)
        + 0.00391838 * (rh**1.5) * math.atan(0.023101 * rh)
        - 4.686035
    )
    return tw_c * (9.0 / 5.0) + 32.0


def count_snowmaking_hours(
    hourly_temps_f: list[float | None],
    hourly_rhs: list[float | None],
    threshold_f: float = WET_BULB_THRESHOLD_F,
) -> int:
    """Count hourly intervals with wet-bulb temperature strictly under threshold_f."""
    count = 0
    for temp, rh in zip(hourly_temps_f, hourly_rhs):
        if temp is None or rh is None:
            continue
        if wet_bulb_f(float(temp), float(rh)) < threshold_f:
            count += 1
    return count


def compute_badges(day: dict[str, Any], prev_day: dict[str, Any] | None) -> list[str]:
    """Compute condition badges for a forecast day."""
    badges: list[str] = []
    if day["wind_gusts_mph"] >= 38:
        badges.append("Wind Risk")
    if day["snowfall_in"] >= 3.0:
        badges.append("Fresh Snow")
    if day["rain_in"] >= 0.15:
        badges.append("Rain/Mix")
    elif prev_day is not None:
        prior_wet_or_warm = (
            prev_day["rain_in"] >= 0.15 or prev_day["summit_high_f"] >= 37
        )
        if prior_wet_or_warm and day["summit_low_f"] <= 26 and day["snowfall_in"] < 2.0:
            badges.append("Refreeze")
    return badges


def _extract_balanced_json(text: str, start_idx: int) -> str | None:
    """Extract a balanced JSON object starting at the first '{' at or after start_idx."""
    brace_start = text.find("{", start_idx)
    if brace_start == -1:
        return None
    depth = 0
    in_string = False
    escaped = False
    for idx in range(brace_start, len(text)):
        ch = text[idx]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
        else:
            if ch == '"':
                in_string = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return text[brace_start : idx + 1]
    return None


def _is_status_open(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return int(value) == 1
    if isinstance(value, str):
        return value.strip().lower() in {"open", "scheduled", "1", "true"}
    return False


def _normalize_lift_status(value: Any) -> str:
    if isinstance(value, bool):
        return "open" if value else "closed"
    if isinstance(value, (int, float)):
        mapping = {1: "open", 2: "hold", 3: "scheduled", 0: "closed"}
        return mapping.get(int(value), "closed")
    if isinstance(value, str):
        low = value.strip().lower()
        if "hold" in low:
            return "hold"
        if low in {"open", "1", "true"}:
            return "open"
        if "sched" in low:
            return "scheduled"
    return "closed"


def parse_vail_terrain_html(
    html: str,
    fallback_trails_total: int,
    fallback_lifts_total: int,
    key_lift_names: list[str] | None = None,
) -> dict[str, Any]:
    """Parse Vail Resorts FR.TerrainStatusFeed embedded JSON from HTML."""
    lowered = html.lower()
    if (
        "vcui.system.down" in lowered
        or "the system cannot process your" in lowered
        or "access denied" in lowered
        or "cf-browser-verification" in lowered
        or "just a moment..." in lowered
    ):
        raise TerrainFetchError("Vail Akamai/bot challenge or system error page")

    marker = re.search(r"FR\.TerrainStatusFeed\s*=\s*", html)
    if not marker:
        raise TerrainFetchError("FR.TerrainStatusFeed not found in Vail page")

    raw_json = _extract_balanced_json(html, marker.end())
    if not raw_json:
        raise TerrainFetchError("Could not extract balanced FR.TerrainStatusFeed JSON")

    try:
        feed = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise TerrainFetchError(f"Malformed FR.TerrainStatusFeed JSON: {exc}") from exc

    # Gather trails from GroomingAreas or top-level Trails
    trails: list[dict[str, Any]] = []
    if isinstance(feed.get("GroomingAreas"), list):
        for area in feed["GroomingAreas"]:
            if isinstance(area, dict) and isinstance(area.get("Trails"), list):
                trails.extend(t for t in area["Trails"] if isinstance(t, dict))
    if not trails and isinstance(feed.get("Trails"), list):
        trails = [t for t in feed["Trails"] if isinstance(t, dict)]

    lifts: list[dict[str, Any]] = []
    if isinstance(feed.get("Lifts"), list):
        lifts = [l for l in feed["Lifts"] if isinstance(l, dict)]

    trails_total = len(trails) if trails else fallback_trails_total
    trails_open = sum(
        1 for t in trails if _is_status_open(t.get("IsOpen", t.get("Status")))
    )

    lifts_total = len(lifts) if lifts else fallback_lifts_total
    lifts_open = sum(
        1 for l in lifts if _normalize_lift_status(l.get("Status", l.get("IsOpen"))) == "open"
    )

    # Match key lifts if available
    lift_lookup = {
        str(l.get("Name", "")).strip().lower(): (
            str(l.get("Name", "")).strip(),
            _normalize_lift_status(l.get("Status", l.get("IsOpen"))),
        )
        for l in lifts
        if l.get("Name")
    }
    key_lifts: list[dict[str, str]] = []
    for target in key_lift_names or []:
        t_low = target.lower()
        matched = None
        for k_low, (orig_name, status) in lift_lookup.items():
            if t_low in k_low or k_low in t_low:
                matched = {"name": orig_name, "status": status}
                break
        if matched:
            key_lifts.append(matched)
        else:
            key_lifts.append(
                {"name": target, "status": "open" if lifts_open > 0 else "closed"}
            )

    open_status = "open" if (trails_open > 0 or lifts_open > 0) else "closed"
    return {
        "open_status": open_status,
        "trails_open": trails_open,
        "trails_total": trails_total,
        "lifts_open": lifts_open,
        "lifts_total": lifts_total,
        "key_lifts": key_lifts,
        "snow_base_in": None,
        "snow_summit_in": None,
        "terrain_source": "vail",
    }


def parse_onthesnow_skireport_html(html: str) -> dict[str, dict[str, Any]]:
    """Parse OnTheSnow New England /skireport Next.js RSC payload into resort records."""
    chunks = re.findall(r'self\.__next_f\.push\(\[1,"(.*?)"\]\)', html, re.S)
    if not chunks:
        raise TerrainFetchError("OnTheSnow Next.js RSC payload not found")

    decoded_parts: list[str] = []
    for chunk in chunks:
        try:
            decoded_parts.append(json.loads(f'"{chunk}"'))
        except json.JSONDecodeError:
            continue
    text = "".join(decoded_parts)

    resorts_marker = text.find('"resorts":{')
    if resorts_marker == -1:
        raise TerrainFetchError("OnTheSnow resorts object not found in payload")

    raw_resorts_obj = _extract_balanced_json(text, resorts_marker + len('"resorts":'))
    if not raw_resorts_obj:
        raise TerrainFetchError("Could not extract balanced OnTheSnow resorts JSON")

    try:
        grouped = json.loads(raw_resorts_obj)
    except json.JSONDecodeError as exc:
        raise TerrainFetchError(f"Malformed OnTheSnow JSON: {exc}") from exc

    # Support both grouped skireport ({"1": {"data": [...]}}) and flat {"data": [...]}
    resort_items: list[dict[str, Any]] = []
    if isinstance(grouped.get("data"), list):
        resort_items.extend(r for r in grouped["data"] if isinstance(r, dict))
    else:
        for group_val in grouped.values():
            if isinstance(group_val, dict) and isinstance(group_val.get("data"), list):
                resort_items.extend(r for r in group_val["data"] if isinstance(r, dict))

    def _cm_to_in(val: Any) -> int | None:
        if val is None:
            return None
        try:
            return round(float(val) / 2.54)
        except (TypeError, ValueError):
            return None

    by_slug: dict[str, dict[str, Any]] = {}
    for item in resort_items:
        slug = item.get("slug")
        if not isinstance(slug, str) or not slug:
            continue
        runs = item.get("runs") or {}
        lifts = item.get("lifts") or {}
        snow = item.get("snow") or {}
        status_obj = item.get("status") or {}

        open_flag = status_obj.get("openFlag")
        if open_flag == 1:
            open_status = "open"
        elif open_flag == 3:
            open_status = "temporarily_closed"
        else:
            open_status = "closed"

        trails_open = int(runs.get("open") or 0) if open_status == "open" else 0
        trails_total = int(runs.get("total") or 0)
        lifts_open = int(lifts.get("open") or 0) if open_status == "open" else 0
        lifts_total = int(lifts.get("total") or 0)

        base_cm = snow.get("base") if snow.get("base") is not None else snow.get("middle")
        summit_cm = (
            snow.get("summit") if snow.get("summit") is not None else snow.get("middle")
        )

        by_slug[slug] = {
            "open_status": open_status,
            "trails_open": trails_open,
            "trails_total": trails_total,
            "lifts_open": lifts_open,
            "lifts_total": lifts_total,
            "snow_base_in": _cm_to_in(base_cm),
            "snow_summit_in": _cm_to_in(summit_cm),
            "opening_date": status_obj.get("openingDate"),
            "terrain_source": "onthesnow",
        }
    return by_slug


def parse_open_meteo_response(
    payload: list[dict[str, Any]] | dict[str, Any],
    resorts: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Parse batched Open-Meteo response into per-resort 7-day forecast arrays."""
    entries = payload if isinstance(payload, list) else [payload]
    if len(entries) != len(resorts):
        raise ValueError(
            f"Open-Meteo returned {len(entries)} entries for {len(resorts)} resorts"
        )

    out: dict[str, list[dict[str, Any]]] = {}
    for resort, entry in zip(resorts, entries):
        daily = entry.get("daily") or {}
        hourly = entry.get("hourly") or {}
        daily_units = entry.get("daily_units") or {}

        times = daily.get("time") or []
        snow_arr = daily.get("snowfall_sum") or []
        rain_arr = daily.get("rain_sum") or []
        hi_arr = daily.get("temperature_2m_max") or []
        lo_arr = daily.get("temperature_2m_min") or []
        gust_arr = daily.get("wind_gusts_10m_max") or []
        code_arr = daily.get("weather_code") or []

        h_temps = hourly.get("temperature_2m") or []
        h_rhs = hourly.get("relative_humidity_2m") or []

        if len(times) < 7:
            raise ValueError(
                f"Expected at least 7 daily slots for {resort['slug']}, got {len(times)}"
            )

        # Open-Meteo returns snowfall_sum in cm unless daily_units says inch
        snow_unit = str(daily_units.get("snowfall_sum", "inch")).lower()
        snow_factor = 1.0 / 2.54 if "cm" in snow_unit else 1.0

        # Standard lapse offset from summit to base (~3.3°F per 1000 ft vertical drop)
        vert_ft = float(resort.get("vertical_ft") or 1500)
        lapse_hi = max(2, round((vert_ft / 1000.0) * 3.2))
        lapse_lo = max(1, round((vert_ft / 1000.0) * 2.4))

        # When past_days=1, index 0 is yesterday and indices 1..7 are the 7 forecast days
        start_idx = 1 if len(times) >= 8 else 0
        all_days: list[dict[str, Any]] = []
        for i in range(len(times)):
            snow_val = round(float(snow_arr[i] or 0.0) * snow_factor, 1)
            rain_val = round(float(rain_arr[i] or 0.0), 2)
            s_hi = round(float(hi_arr[i] or 0.0))
            s_lo = round(float(lo_arr[i] or 0.0))
            gust = round(float(gust_arr[i] or 0.0))
            w_code = int(code_arr[i] or 0) if i < len(code_arr) else 0

            h_slice_t = h_temps[i * 24 : (i + 1) * 24]
            h_slice_rh = h_rhs[i * 24 : (i + 1) * 24]
            sm_hrs = count_snowmaking_hours(h_slice_t, h_slice_rh)

            all_days.append(
                {
                    "date": str(times[i]),
                    "snowfall_in": snow_val,
                    "rain_in": rain_val,
                    "summit_high_f": s_hi,
                    "summit_low_f": s_lo,
                    "base_high_f": s_hi + lapse_hi,
                    "base_low_f": s_lo + lapse_lo,
                    "wind_gusts_mph": gust,
                    "weather_code": w_code,
                    "snowmaking_hours": sm_hrs,
                    "badges": [],
                }
            )

        forecast_7d: list[dict[str, Any]] = []
        for idx in range(start_idx, min(start_idx + 7, len(all_days))):
            day_obj = dict(all_days[idx])
            prev_obj = all_days[idx - 1] if idx > 0 else None
            day_obj["badges"] = compute_badges(day_obj, prev_obj)
            forecast_7d.append(day_obj)

        out[resort["slug"]] = forecast_7d
    return out


def fetch_open_meteo_batched(
    client: httpx.Client,
    resorts: list[dict[str, Any]],
    retries: int = 3,
) -> dict[str, list[dict[str, Any]]]:
    """Fetch batched 7-day summit forecasts (plus 1 past day) from Open-Meteo."""
    params = {
        "latitude": ",".join(str(r["lat"]) for r in resorts),
        "longitude": ",".join(str(r["lon"]) for r in resorts),
        "elevation": ",".join(str(r["summit_elevation_m"]) for r in resorts),
        "past_days": "1",
        "forecast_days": "7",
        "temperature_unit": "fahrenheit",
        "wind_speed_unit": "mph",
        "precipitation_unit": "inch",
        "timezone": "America/New_York",
        "daily": (
            "snowfall_sum,rain_sum,temperature_2m_max,"
            "temperature_2m_min,wind_gusts_10m_max,weather_code"
        ),
        "hourly": "temperature_2m,relative_humidity_2m",
    }

    last_exc: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            resp = client.get(OPEN_METEO_URL, params=params)
            resp.raise_for_status()
            return parse_open_meteo_response(resp.json(), resorts)
        except Exception as exc:
            last_exc = exc
            if attempt < retries:
                time.sleep(1.5 * attempt)
    raise RuntimeError(f"Open-Meteo batched fetch failed after {retries} attempts: {last_exc}")


def fetch_vail_terrain(
    client: httpx.Client,
    resort: dict[str, Any],
) -> dict[str, Any]:
    """Fetch and parse Vail terrain status for a single resort."""
    url = resort["terrain_url"]
    resp = client.get(url, headers=BROWSER_HEADERS, follow_redirects=True)
    if resp.status_code != 200:
        raise TerrainFetchError(f"HTTP {resp.status_code} from {resort['domain']}")
    return parse_vail_terrain_html(
        resp.text,
        fallback_trails_total=int(resort["fallback_trails_total"]),
        fallback_lifts_total=int(resort["fallback_lifts_total"]),
        key_lift_names=resort.get("key_lifts"),
    )


def fetch_onthesnow_catalog(
    client: httpx.Client,
    region: str = "new-england",
) -> dict[str, dict[str, Any]]:
    """Fetch regional live terrain catalog from OnTheSnow as secondary source."""
    url = ONTHESNOW_SKIREPORT_URL_TMPL.format(region=region)
    resp = client.get(url, headers=BROWSER_HEADERS, follow_redirects=True)
    if resp.status_code != 200:
        raise TerrainFetchError(f"HTTP {resp.status_code} from onthesnow.com/{region}")
    return parse_onthesnow_skireport_html(resp.text)


def merge_resort_record(
    resort_cfg: dict[str, Any],
    terrain_data: dict[str, Any] | None,
    terrain_error: str | None,
    vail_error: str | None,
    forecast: list[dict[str, Any]] | None,
    weather_error: str | None,
    prev_entry: dict[str, Any] | None,
    now_iso: str,
) -> dict[str, Any]:
    """Build a resort entry with strict per-resort fault isolation."""
    slug = resort_cfg["slug"]
    stale = False
    stale_reasons: list[str] = []

    if terrain_data is not None:
        open_status = terrain_data["open_status"]
        trails_open = int(terrain_data["trails_open"])
        trails_total = int(terrain_data.get("trails_total") or resort_cfg["fallback_trails_total"])
        lifts_open = int(terrain_data["lifts_open"])
        lifts_total = int(terrain_data.get("lifts_total") or resort_cfg["fallback_lifts_total"])
        key_lifts = terrain_data.get("key_lifts") or [
            {"name": name, "status": "open" if lifts_open > 0 else "closed"}
            for name in resort_cfg.get("key_lifts", [])
        ]
        snow_base_in = terrain_data.get("snow_base_in")
        snow_summit_in = terrain_data.get("snow_summit_in")
        terrain_source = terrain_data.get("terrain_source", "vail")
        terrain_updated_at = now_iso
    elif prev_entry is not None:
        stale = True
        stale_reasons.append(terrain_error or "Terrain feed unavailable")
        open_status = prev_entry.get("open_status", "closed")
        trails_open = int(prev_entry.get("trails_open", 0))
        trails_total = int(prev_entry.get("trails_total", resort_cfg["fallback_trails_total"]))
        lifts_open = int(prev_entry.get("lifts_open", 0))
        lifts_total = int(prev_entry.get("lifts_total", resort_cfg["fallback_lifts_total"]))
        key_lifts = prev_entry.get("key_lifts") or [
            {"name": name, "status": "open" if lifts_open > 0 else "closed"}
            for name in resort_cfg.get("key_lifts", [])
        ]
        snow_base_in = prev_entry.get("snow_base_in")
        snow_summit_in = prev_entry.get("snow_summit_in")
        terrain_source = "cached"
        terrain_updated_at = prev_entry.get("terrain_updated_at")
    else:
        stale = True
        stale_reasons.append(terrain_error or "Terrain feed unavailable")
        open_status = "closed"
        trails_open = 0
        trails_total = int(resort_cfg["fallback_trails_total"])
        lifts_open = 0
        lifts_total = int(resort_cfg["fallback_lifts_total"])
        key_lifts = [
            {"name": name, "status": "closed"}
            for name in resort_cfg.get("key_lifts", [])
        ]
        snow_base_in = None
        snow_summit_in = None
        terrain_source = "unavailable"
        terrain_updated_at = None

    if forecast is not None:
        final_forecast = forecast
    elif prev_entry is not None and isinstance(prev_entry.get("forecast"), list):
        stale = True
        stale_reasons.append(weather_error or "Weather feed unavailable")
        final_forecast = prev_entry["forecast"]
    else:
        stale = True
        stale_reasons.append(weather_error or "Weather feed unavailable")
        final_forecast = []

    return {
        "slug": slug,
        "name": resort_cfg["name"],
        "state": resort_cfg["state"],
        "region": resort_cfg.get("region", "Northeast"),
        "pass": resort_cfg.get("pass", "epic"),
        "lat": resort_cfg["lat"],
        "lon": resort_cfg["lon"],
        "summit_elevation_m": resort_cfg["summit_elevation_m"],
        "vertical_ft": resort_cfg["vertical_ft"],
        "domain": resort_cfg["domain"],
        "webcam_url": resort_cfg["webcam_url"],
        "terrain_url": resort_cfg["terrain_url"],
        "snowmaking_cap": resort_cfg.get("snowmaking_cap", 8),
        "newton_drive_min": resort_cfg.get("newton_drive_min", 120),
        "open_status": open_status,
        "trails_open": trails_open,
        "trails_total": trails_total,
        "lifts_open": lifts_open,
        "lifts_total": lifts_total,
        "key_lifts": key_lifts,
        "snow_base_in": snow_base_in,
        "snow_summit_in": snow_summit_in,
        "terrain_source": terrain_source,
        "terrain_updated_at": terrain_updated_at,
        "vail_status": "ok" if vail_error is None else f"fallback ({vail_error})",
        "stale": stale,
        "stale_reason": "; ".join(stale_reasons) if stale_reasons else None,
        "forecast": final_forecast,
    }


def run_pipeline(
    resorts_path: Path,
    output_path: Path,
    dry_run: bool = False,
    timeout_s: float = 30.0,
) -> dict[str, Any]:
    """Execute end-to-end data collection and optionally persist output JSON."""
    registry = json.loads(resorts_path.read_text(encoding="utf-8"))
    resorts_cfg: list[dict[str, Any]] = registry["resorts"]

    prev_by_slug: dict[str, dict[str, Any]] = {}
    if output_path.exists():
        try:
            prev_doc = json.loads(output_path.read_text(encoding="utf-8"))
            for item in prev_doc.get("resorts", []):
                if isinstance(item, dict) and item.get("slug"):
                    prev_by_slug[item["slug"]] = item
        except (OSError, json.JSONDecodeError):
            pass

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    forecasts_by_slug: dict[str, list[dict[str, Any]]] = {}
    weather_error: str | None = None
    onthesnow_catalogs: dict[str, dict[str, dict[str, Any]]] = {}
    onthesnow_errors: dict[str, str] = {}

    with httpx.Client(timeout=httpx.Timeout(timeout_s, connect=10.0)) as client:
        # 1. Batched Open-Meteo summit forecast
        try:
            forecasts_by_slug = fetch_open_meteo_batched(client, resorts_cfg)
        except Exception as exc:
            weather_error = str(exc)

        # 2. Per-resort isolated terrain fetch (Vail primary, OnTheSnow regional fallback)
        resort_records: list[dict[str, Any]] = []
        for resort_cfg in resorts_cfg:
            slug = resort_cfg["slug"]
            terrain_data: dict[str, Any] | None = None
            vail_error: str | None = None
            terrain_error: str | None = None

            try:
                terrain_data = fetch_vail_terrain(client, resort_cfg)
            except Exception as exc:
                vail_error = str(exc)

            if terrain_data is None:
                ots_region = resort_cfg.get("onthesnow_region", "new-england")
                if ots_region not in onthesnow_catalogs and ots_region not in onthesnow_errors:
                    try:
                        onthesnow_catalogs[ots_region] = fetch_onthesnow_catalog(
                            client, region=ots_region
                        )
                    except Exception as exc:
                        onthesnow_errors[ots_region] = str(exc)

                ots_slug = resort_cfg.get("onthesnow_slug", slug)
                region_catalog = onthesnow_catalogs.get(ots_region)
                if region_catalog and ots_slug in region_catalog:
                    ots_entry = dict(region_catalog[ots_slug])
                    if not ots_entry.get("trails_total"):
                        ots_entry["trails_total"] = int(resort_cfg["fallback_trails_total"])
                    if not ots_entry.get("lifts_total"):
                        ots_entry["lifts_total"] = int(resort_cfg["fallback_lifts_total"])
                    terrain_data = ots_entry
                else:
                    fb_err = onthesnow_errors.get(
                        ots_region, f"{ots_slug} missing from OnTheSnow {ots_region} catalog"
                    )
                    terrain_error = f"Vail: {vail_error}; OnTheSnow: {fb_err}"

            record = merge_resort_record(
                resort_cfg=resort_cfg,
                terrain_data=terrain_data,
                terrain_error=terrain_error,
                vail_error=vail_error,
                forecast=forecasts_by_slug.get(slug),
                weather_error=weather_error,
                prev_entry=prev_by_slug.get(slug),
                now_iso=now_iso,
            )
            resort_records.append(record)

    days = [
        d["date"]
        for d in (resort_records[0]["forecast"] if resort_records else [])
    ]
    all_closed = all(r["trails_open"] == 0 for r in resort_records)

    document = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": now_iso,
        "timezone": "America/New_York",
        "weather_source": "open-meteo" if weather_error is None else "cached",
        "season_mode": "preseason_watch" if all_closed else "active",
        "default_origin": registry["default_origin"],
        "pass_restrictions": registry["pass_restrictions"],
        "days": days,
        "resorts": resort_records,
    }

    if not dry_run:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(document, indent=2) + "\n", encoding="utf-8"
        )
        append_daily_history(document, output_path.parent / "history.jsonl")

    return document


def append_daily_history(document: dict[str, Any], history_path: Path) -> int:
    """Upsert today's non-stale resort trail+weather snapshot into history.jsonl."""
    days = document.get("days") or []
    if not days:
        return 0
    obs_date = days[0]

    existing: dict[tuple[str, str], dict[str, Any]] = {}
    if history_path.exists():
        for line in history_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
                if row.get("date") and row.get("slug"):
                    existing[(row["date"], row["slug"])] = row
            except json.JSONDecodeError:
                continue

    updated = 0
    for r in document.get("resorts", []):
        if r.get("stale") or not r.get("forecast"):
            continue
        d0 = r["forecast"][0]
        row = {
            "date": obs_date,
            "slug": r["slug"],
            "trails_open": int(r["trails_open"]),
            "trails_total": int(r["trails_total"]),
            "lifts_open": int(r["lifts_open"]),
            "lifts_total": int(r["lifts_total"]),
            "terrain_source": r.get("terrain_source"),
            "snowfall_in": d0.get("snowfall_in", 0.0),
            "rain_in": d0.get("rain_in", 0.0),
            "summit_high_f": d0.get("summit_high_f"),
            "summit_low_f": d0.get("summit_low_f"),
            "wind_gusts_mph": d0.get("wind_gusts_mph"),
            "snowmaking_hours": d0.get("snowmaking_hours", 0),
        }
        existing[(obs_date, r["slug"])] = row
        updated += 1

    if updated > 0:
        ordered = [existing[k] for k in sorted(existing.keys())]
        history_path.write_text(
            "\n".join(json.dumps(row, separators=(",", ":")) for row in ordered) + "\n",
            encoding="utf-8",
        )
    return updated


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch live New England ski conditions.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Fetch live data and print summary without writing data/conditions.json",
    )
    parser.add_argument(
        "--resorts-file",
        type=Path,
        default=Path("data/resorts.json"),
        help="Path to resorts registry JSON",
    )
    parser.add_argument(
        "--output-file",
        type=Path,
        default=Path("data/conditions.json"),
        help="Path to output conditions JSON",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=30.0,
        help="HTTP timeout in seconds",
    )
    args = parser.parse_args(argv)

    doc = run_pipeline(
        resorts_path=args.resorts_file,
        output_path=args.output_file,
        dry_run=args.dry_run,
        timeout_s=args.timeout,
    )

    mode = "DRY-RUN" if args.dry_run else "WROTE"
    print(f"[{mode}] generated_at={doc['generated_at']} weather={doc['weather_source']} days={len(doc['days'])}")
    for r in doc["resorts"]:
        day0 = r["forecast"][0] if r["forecast"] else {}
        snow_7d = round(sum(d["snowfall_in"] for d in r["forecast"]), 1)
        sm_7d = sum(d["snowmaking_hours"] for d in r["forecast"])
        print(
            f"  - {r['slug']:14s} | {r['trails_open']:3d}/{r['trails_total']:3d} trails "
            f"| {r['lifts_open']:2d}/{r['lifts_total']:2d} lifts "
            f"| src={r['terrain_source']:9s} | stale={str(r['stale']):5s} "
            f"| d0={day0.get('summit_high_f', '?')}/{day0.get('summit_low_f', '?')}F "
            f"gust={day0.get('wind_gusts_mph', '?')}mph | 7d={snow_7d}\" / {sm_7d}h SM"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
