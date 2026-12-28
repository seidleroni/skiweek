#!/usr/bin/env python3
"""Empirically calibrate Ski Week's bidirectional trail open/close heuristic.

Harvests historical daily resort trail counts from Wayback Machine archives of
OnTheSnow regional ski reports (2021-2026) and Vail Stowe terrain pages, pairs
1-to-7-day transitions with real Open-Meteo Historical Archive summit weather
(including Stull wet-bulb snowmaking hours), fits a sign-constrained ridge
regression model for trail openings and weather-driven closures, evaluates
5-fold cross-validated accuracy against persistence and the v1 heuristic, and
writes ``data/heuristic_model.json``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import re
import sys
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.fetch_conditions import (  # noqa: E402
    parse_onthesnow_skireport_html,
    parse_vail_terrain_html,
    wet_bulb_f,
)

RESORTS_PATH = REPO_ROOT / "data" / "resorts.json"
MODEL_OUT_PATH = REPO_ROOT / "data" / "heuristic_model.json"
DEFAULT_CACHE_DIR = Path("/tmp/skiweek_calibration_cache")

WAYBACK_OTS_TARGETS = [
    ("new-england", "www.onthesnow.com/new-england/skireport"),
    ("vermont", "www.onthesnow.com/vermont/skireport"),
    ("new-hampshire", "www.onthesnow.com/new-hampshire/skireport"),
    ("new-york", "www.onthesnow.com/new-york/skireport"),
    ("pennsylvania", "www.onthesnow.com/pennsylvania/skireport"),
]

WAYBACK_VAIL_TARGETS = [
    ("stowe", "www.stowe.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx"),
]

# Major Northeast ski holidays across 2021-2027 (Thanksgiving Fri, Xmas/NY week, MLK, Presidents)
HOLIDAY_MONTH_DAYS = {
    (11, 25), (11, 26), (11, 27), (11, 28),
    (12, 24), (12, 25), (12, 26), (12, 27), (12, 28), (12, 29), (12, 30), (12, 31),
    (1, 1), (1, 15), (1, 16), (1, 17), (1, 18), (1, 19), (1, 20),
    (2, 15), (2, 16), (2, 17), (2, 18), (2, 19), (2, 20), (2, 21),
}

# Exposed summit / wind-hold sensitivity multiplier by elevation band
def wind_exposure_factor(summit_elev_m: float) -> float:
    """Higher-elevation summits experience stronger ridge exposure and lift wind holds."""
    return max(0.65, min(1.35, 0.70 + (summit_elev_m - 600.0) / 1000.0))


def is_weekend_or_holiday(iso_date: str) -> bool:
    d = date.fromisoformat(iso_date)
    if d.weekday() >= 5:  # Sat/Sun
        return True
    return (d.month, d.day) in HOLIDAY_MONTH_DAYS


def _cache_get(cache_dir: Path, key: str) -> str | None:
    path = cache_dir / (hashlib.sha256(key.encode()).hexdigest() + ".cache")
    if path.exists():
        return path.read_text(encoding="utf-8")
    return None


def _cache_set(cache_dir: Path, key: str, value: str) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    path = cache_dir / (hashlib.sha256(key.encode()).hexdigest() + ".cache")
    path.write_text(value, encoding="utf-8")


def cached_get_text(
    client: httpx.Client,
    url: str,
    cache_dir: Path,
    *,
    sleep_s: float = 0.25,
) -> str | None:
    cached = _cache_get(cache_dir, url)
    if cached is not None:
        return cached
    for attempt in range(3):
        try:
            resp = client.get(url)
            if resp.status_code == 200 and resp.text:
                _cache_set(cache_dir, url, resp.text)
                time.sleep(sleep_s)
                return resp.text
            if resp.status_code in (429, 503, 504):
                time.sleep(1.5 * (attempt + 1))
                continue
            return None
        except Exception:
            time.sleep(1.0 * (attempt + 1))
    return None


def parse_onthesnow_any_html(html: str) -> dict[str, dict[str, Any]]:
    """Parse both modern Next.js RSC and legacy __NEXT_DATA__ OnTheSnow pages."""
    try:
        return parse_onthesnow_skireport_html(html)
    except Exception:
        pass

    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, flags=re.S)
    if not m:
        return {}
    try:
        doc = json.loads(m.group(1))
    except Exception:
        return {}

    def _find_list(obj: Any) -> list[dict[str, Any]] | None:
        if (
            isinstance(obj, list)
            and len(obj) >= 5
            and isinstance(obj[0], dict)
            and "slug" in obj[0]
            and ("runs" in obj[0] or "lifts" in obj[0])
        ):
            return obj
        if isinstance(obj, dict):
            for v in obj.values():
                res = _find_list(v)
                if res is not None:
                    return res
        elif isinstance(obj, list):
            for v in obj:
                res = _find_list(v)
                if res is not None:
                    return res
        return None

    items = _find_list(doc)
    if not items:
        return {}

    out: dict[str, dict[str, Any]] = {}
    for item in items:
        slug = str(item.get("slug") or "").strip().lower()
        if not slug:
            continue
        runs = item.get("runs") or {}
        lifts = item.get("lifts") or {}
        status = item.get("status") or {}
        trails_open = runs.get("open")
        trails_total = runs.get("total")
        lifts_open = lifts.get("open")
        lifts_total = lifts.get("total")
        if trails_open is None or trails_total is None:
            continue
        try:
            t_open = int(trails_open)
            t_total = int(trails_total)
            l_open = int(lifts_open) if lifts_open is not None else 0
            l_total = int(lifts_total) if lifts_total is not None else 0
        except (TypeError, ValueError):
            continue
        if t_total <= 0:
            continue
        open_flag = status.get("openFlag")
        out[slug] = {
            "trails_open": max(0, min(t_open, t_total)),
            "trails_total": t_total,
            "lifts_open": max(0, l_open),
            "lifts_total": max(l_open, l_total),
            "open_status": "open" if (open_flag in (1, 2) or t_open > 0) else "closed",
        }
    return out


def harvest_historical_snapshots(
    client: httpx.Client,
    resorts: list[dict[str, Any]],
    cache_dir: Path,
) -> dict[str, dict[str, dict[str, Any]]]:
    """Return {resort_slug: {iso_date: {trails_open, trails_total, lifts_open, source}}}."""
    ots_to_slug: dict[str, str] = {}
    for r in resorts:
        ots_slug = (r.get("onthesnow_slug") or "").strip().lower()
        if ots_slug:
            ots_to_slug[ots_slug] = r["slug"]
        ots_to_slug[r["slug"]] = r["slug"]

    resort_by_slug = {r["slug"]: r for r in resorts}
    records: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)

    # 1. OnTheSnow regional archives
    for region, target_url in WAYBACK_OTS_TARGETS:
        cdx_url = (
            f"https://web.archive.org/cdx/search/cdx?url={target_url}"
            "&from=20211115&to=20260430&output=json&filter=statuscode:200"
            "&collapse=timestamp:8&fl=timestamp,original"
        )
        cdx_txt = cached_get_text(client, cdx_url, cache_dir, sleep_s=0.2)
        if not cdx_txt:
            continue
        try:
            rows = json.loads(cdx_txt)[1:]
        except Exception:
            continue

        winter_rows = [r for r in rows if int(r[0][4:6]) in (11, 12, 1, 2, 3, 4)]
        print(f"  Harvesting OTS {region}: {len(winter_rows)} archived winter snapshots...")
        for ts, orig in winter_rows:
            iso = f"{ts[:4]}-{ts[4:6]}-{ts[6:8]}"
            snap_url = f"https://web.archive.org/web/{ts}id_/{orig}"
            html = cached_get_text(client, snap_url, cache_dir, sleep_s=0.18)
            if not html:
                continue
            parsed = parse_onthesnow_any_html(html)
            for ots_k, vals in parsed.items():
                slug = ots_to_slug.get(ots_k)
                if not slug:
                    continue
                if iso not in records[slug]:
                    records[slug][iso] = {
                        "trails_open": vals["trails_open"],
                        "trails_total": vals["trails_total"],
                        "lifts_open": vals.get("lifts_open", 0),
                        "lifts_total": vals.get("lifts_total", resort_by_slug[slug]["fallback_lifts_total"]),
                        "source": f"ots-{region}",
                    }

    # 2. Vail Stowe archive (direct FR.TerrainStatusFeed)
    for slug, target_url in WAYBACK_VAIL_TARGETS:
        r_cfg = resort_by_slug[slug]
        cdx_url = (
            f"https://web.archive.org/cdx/search/cdx?url={target_url}"
            "&from=20211115&to=20260430&output=json&filter=statuscode:200"
            "&collapse=timestamp:8&fl=timestamp,original"
        )
        cdx_txt = cached_get_text(client, cdx_url, cache_dir, sleep_s=0.2)
        if not cdx_txt:
            continue
        try:
            rows = json.loads(cdx_txt)[1:]
        except Exception:
            continue
        winter_rows = [r for r in rows if int(r[0][4:6]) in (11, 12, 1, 2, 3, 4)]
        print(f"  Harvesting Vail {slug}: {len(winter_rows)} archived winter snapshots...")
        for ts, orig in winter_rows:
            iso = f"{ts[:4]}-{ts[4:6]}-{ts[6:8]}"
            snap_url = f"https://web.archive.org/web/{ts}id_/{orig}"
            html = cached_get_text(client, snap_url, cache_dir, sleep_s=0.18)
            if not html:
                continue
            try:
                parsed = parse_vail_terrain_html(
                    html,
                    r_cfg["fallback_trails_total"],
                    r_cfg["fallback_lifts_total"],
                    r_cfg.get("key_lifts"),
                )
            except Exception:
                continue
            # Prefer direct Vail terrain feed over aggregator when available
            records[slug][iso] = {
                "trails_open": parsed["trails_open"],
                "trails_total": parsed["trails_total"],
                "lifts_open": parsed["lifts_open"],
                "lifts_total": parsed["lifts_total"],
                "source": "vail-wayback",
            }

    return records


def extract_transitions(
    records: dict[str, dict[str, dict[str, Any]]],
    max_gap_days: int = 7,
) -> list[dict[str, Any]]:
    """Extract all 1-to-max_gap_days transitions within the same ski season."""
    transitions: list[dict[str, Any]] = []
    for slug, by_date in sorted(records.items()):
        dates = sorted(by_date.keys())
        for i in range(len(dates)):
            d1 = date.fromisoformat(dates[i])
            s1 = by_date[dates[i]]
            for j in range(i + 1, len(dates)):
                d2 = date.fromisoformat(dates[j])
                gap = (d2 - d1).days
                if gap > max_gap_days:
                    break
                if gap < 1:
                    continue
                s2 = by_date[dates[j]]
                # Skip off-season 0 -> 0 pairs (nothing operating at either end)
                if s1["trails_open"] == 0 and s2["trails_open"] == 0:
                    continue
                # Use consistent total trail count (prefer s1's total, fallback max)
                t_tot = max(s1["trails_total"], s2["trails_total"], 1)
                transitions.append({
                    "slug": slug,
                    "d1": dates[i],
                    "d2": dates[j],
                    "gap_days": gap,
                    "open1": min(s1["trails_open"], t_tot),
                    "open2": min(s2["trails_open"], t_tot),
                    "total": t_tot,
                    "lifts1": s1["lifts_open"],
                    "lifts2": s2["lifts_open"],
                    "source1": s1["source"],
                    "source2": s2["source"],
                })
    return transitions


def fetch_archive_weather_for_resort(
    client: httpx.Client,
    resort: dict[str, Any],
    start_iso: str,
    end_iso: str,
    cache_dir: Path,
) -> dict[str, dict[str, float]]:
    """Fetch Open-Meteo Historical Archive summit weather for [start_iso, end_iso]."""
    url = (
        "https://archive-api.open-meteo.com/v1/archive"
        f"?latitude={resort['lat']}&longitude={resort['lon']}"
        f"&elevation={resort['summit_elevation_m']}"
        f"&start_date={start_iso}&end_date={end_iso}"
        "&daily=snowfall_sum,rain_sum,temperature_2m_max,temperature_2m_min,wind_gusts_10m_max"
        "&hourly=temperature_2m,relative_humidity_2m"
        "&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch"
        "&timezone=America%2FNew_York"
    )
    txt = cached_get_text(client, url, cache_dir, sleep_s=0.35)
    if not txt:
        return {}
    doc = json.loads(txt)
    daily = doc.get("daily") or {}
    hourly = doc.get("hourly") or {}
    times = daily.get("time") or []
    snow_unit = str((doc.get("daily_units") or {}).get("snowfall_sum") or "inch").lower()
    snow_factor = (1.0 / 2.54) if "cm" in snow_unit else 1.0

    temps_h = hourly.get("temperature_2m") or []
    rhs_h = hourly.get("relative_humidity_2m") or []

    out: dict[str, dict[str, float]] = {}
    for idx, iso in enumerate(times):
        sm_hrs = 0
        for hr in range(24):
            k = idx * 24 + hr
            if k < len(temps_h) and k < len(rhs_h) and temps_h[k] is not None and rhs_h[k] is not None:
                if wet_bulb_f(float(temps_h[k]), float(rhs_h[k])) < 27.5:
                    sm_hrs += 1
        snow = float((daily.get("snowfall_sum") or [0])[idx] or 0.0) * snow_factor
        rain = float((daily.get("rain_sum") or [0])[idx] or 0.0)
        hi = float((daily.get("temperature_2m_max") or [30])[idx] or 30.0)
        lo = float((daily.get("temperature_2m_min") or [20])[idx] or 20.0)
        gust = float((daily.get("wind_gusts_10m_max") or [15])[idx] or 15.0)
        out[iso] = {
            "snow_in": round(snow, 2),
            "rain_in": round(rain, 3),
            "hi_f": hi,
            "lo_f": lo,
            "gust_mph": gust,
            "sm_hrs": float(sm_hrs),
        }
    return out


def storm_open_dampener(gust_mph: float, rain_in: float) -> float:
    """Suppress new same-day trail openings during active wind holds or heavy rain."""
    if gust_mph >= 45.0 or rain_in >= 0.35:
        return 0.15
    if gust_mph >= 38.0 or rain_in >= 0.20:
        return 0.45
    return 1.0


def build_feature_row(
    tr: dict[str, Any],
    resort: dict[str, Any],
    wx_by_date: dict[str, dict[str, float]],
) -> tuple[list[float], float] | None:
    """Compute physical feature vector x and target y = (open2 - open1) / total."""
    d1 = date.fromisoformat(tr["d1"])
    d2 = date.fromisoformat(tr["d2"])
    # Gather daily weather from d1 through d2 inclusive (plus d2-1 for refreeze)
    cum_snow = 0.0
    cum_sm_hrs = 0.0
    cum_rain = 0.0
    cum_thaw_deg = 0.0
    cur = d1
    while cur <= d2:
        iso = cur.isoformat()
        w = wx_by_date.get(iso)
        if w is None:
            return None
        cum_snow += w["snow_in"]
        cum_sm_hrs += w["sm_hrs"]
        cum_rain += w["rain_in"]
        if w["hi_f"] > 38.0:
            cum_thaw_deg += (w["hi_f"] - 38.0)
        cur += timedelta(days=1)

    w_target = wx_by_date.get(d2.isoformat())
    w_prev = wx_by_date.get((d2 - timedelta(days=1)).isoformat())
    if w_target is None:
        return None

    open_frac = tr["open1"] / tr["total"]
    headroom = max(0.0, 1.0 - open_frac)
    sm_cap = float(resort.get("snowmaking_cap", 8)) / 10.0
    exposure = wind_exposure_factor(float(resort.get("summit_elevation_m", 900)))
    open_damp = storm_open_dampener(w_target["gust_mph"], w_target["rain_in"])

    wk1 = 1.0 if is_weekend_or_holiday(tr["d1"]) else 0.0
    wk2 = 1.0 if is_weekend_or_holiday(tr["d2"]) else 0.0

    # Refreeze: prior day rain >= 0.15" or hi >= 37F followed by target lo <= 26F and snow < 2"
    refreeze = 0.0
    if w_prev and (w_prev["rain_in"] >= 0.15 or w_prev["hi_f"] >= 37.0):
        if w_target["lo_f"] <= 26.0 and w_target["snow_in"] < 2.0:
            refreeze = 1.0

    # Positive (opening) signals scaled by remaining closed headroom & storm-day dampener
    x_sm = (cum_sm_hrs / 24.0) * sm_cap * headroom * open_damp
    x_snow = (cum_snow / 10.0) * headroom * open_damp
    x_wknd_up = max(0.0, wk2 - wk1) * headroom * open_damp

    # Negative (closure / hold) signals scaled by currently open fraction
    # Wind hold uses excess gusts above 36 mph on target day
    x_wind = (max(0.0, w_target["gust_mph"] - 36.0) / 20.0) * exposure * open_frac
    x_rain = cum_rain * open_frac
    x_thaw = (cum_thaw_deg / 20.0) * open_frac
    x_refreeze = refreeze * open_frac
    x_wknd_down = max(0.0, wk1 - wk2) * open_frac

    y = (tr["open2"] - tr["open1"]) / tr["total"]
    return [x_sm, x_snow, x_wknd_up, x_wind, x_rain, x_thaw, x_refreeze, x_wknd_down], y


FEATURE_NAMES = [
    "snowmaking_per_24h_cap",
    "natural_snow_per_10in",
    "wknd_holiday_ramp",
    "wind_hold_excess_20mph",
    "rain_washout_per_in",
    "thaw_melt_per_20deg_days",
    "refreeze_hold",
    "midweek_pullback",
]

# Physical sign bounds: first 3 features drive openings (>= 0), last 5 drive closures (<= 0)
BOUNDS = [
    (0.005, 0.35),   # snowmaking
    (0.01,  0.40),   # natural snow
    (0.0,   0.18),   # weekend/holiday ramp
    (-0.40, -0.02),  # wind hold closure (minimum physical floor so 50+ mph wind always reflects hold risk)
    (-0.35, -0.01),  # rain washout closure
    (-0.25, -0.005), # warm thaw melt closure
    (-0.18, -0.005), # post-rain refreeze hold
    (-0.15,  0.0),   # midweek pullback
]


def fit_constrained_ridge(
    X: list[list[float]],
    y: list[float],
    lam: float = 0.25,
    iters: int = 400,
) -> list[float]:
    """Solve min 0.5*||Xw - y||^2 + 0.5*lam*||w||^2 s.t. lo_j <= w_j <= hi_j."""
    n = len(X)
    p = len(FEATURE_NAMES)
    w = [0.0] * p
    # Precompute column norms
    col_sq = [sum(X[i][j] * X[i][j] for i in range(n)) for j in range(p)]
    preds = [0.0] * n

    for _ in range(iters):
        for j in range(p):
            old_wj = w[j]
            # Residual excluding feature j
            num = 0.0
            for i in range(n):
                xij = X[i][j]
                if xij != 0.0:
                    r_no_j = y[i] - (preds[i] - xij * old_wj)
                    num += xij * r_no_j
            denom = col_sq[j] + lam
            new_wj = num / denom if denom > 1e-12 else 0.0
            lo, hi = BOUNDS[j]
            new_wj = max(lo, min(hi, new_wj))
            if new_wj != old_wj:
                delta = new_wj - old_wj
                for i in range(n):
                    preds[i] += X[i][j] * delta
                w[j] = new_wj
    return w


def predict_open_v2(tr: dict[str, Any], x: list[float], w: list[float]) -> int:
    delta_frac = sum(xj * wj for xj, wj in zip(x, w))
    raw = tr["open1"] + round(delta_frac * tr["total"])
    return max(0, min(tr["total"], raw))


def predict_open_v1_old(
    tr: dict[str, Any],
    resort: dict[str, Any],
    wx_by_date: dict[str, dict[str, float]],
) -> int:
    """Reproduce the original v1 positive-only heuristic for apples-to-apples benchmark."""
    d1 = date.fromisoformat(tr["d1"])
    d2 = date.fromisoformat(tr["d2"])
    cum_snow = 0.0
    cum_sm_hrs = 0.0
    cur = d1
    while cur <= d2:
        w = wx_by_date[cur.isoformat()]
        cum_snow += w["snow_in"]
        cum_sm_hrs += w["sm_hrs"]
        cur += timedelta(days=1)
    ops_mult = 1.12 if is_weekend_or_holiday(tr["d2"]) else 1.0
    start = 4 if tr["open1"] == 0 else tr["open1"]
    sm_gain = (cum_sm_hrs / 20.0) * (float(resort.get("snowmaking_cap", 8)) * 0.35)
    snow_gain = cum_snow * 0.52
    raw_add = round((sm_gain + snow_gain) * ops_mult)
    return min(tr["total"], start + raw_add)


def main() -> int:
    parser = argparse.ArgumentParser(description="Calibrate Ski Week trail open/close heuristic")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--write", action="store_true", help="Write data/heuristic_model.json")
    args = parser.parse_args()

    resorts_doc = json.loads(RESORTS_PATH.read_text(encoding="utf-8"))
    resorts = resorts_doc["resorts"]
    resort_by_slug = {r["slug"]: r for r in resorts}

    client = httpx.Client(
        timeout=25.0,
        follow_redirects=True,
        headers={"User-Agent": "SkiWeek-Calibration/1.0 (https://github.com/seidleroni/skiweek)"},
    )
    try:
        print("Step 1: Harvesting historical trail-count archives from Wayback Machine (2021-2026)...")
        records = harvest_historical_snapshots(client, resorts, args.cache_dir)
        total_obs = sum(len(v) for v in records.values())
        print(f"  Collected {total_obs} resort-day snapshots across {len(records)} resorts.")

        transitions = extract_transitions(records, max_gap_days=7)
        print(f"  Extracted {len(transitions)} 1-to-7-day historical transitions.")
        if len(transitions) < 20:
            print("ERROR: Not enough historical transitions harvested.", file=sys.stderr)
            return 1

        # Group required weather ranges per resort + season (Nov-Apr)
        print("Step 2: Fetching Open-Meteo Historical Archive summit weather...")
        wx_cache: dict[str, dict[str, dict[str, float]]] = defaultdict(dict)
        ranges_by_resort: dict[str, set[tuple[str, str]]] = defaultdict(set)
        for tr in transitions:
            d1 = date.fromisoformat(tr["d1"])
            season_start_yr = d1.year if d1.month >= 10 else d1.year - 1
            s_start = f"{season_start_yr}-11-01"
            s_end = min(f"{season_start_yr + 1}-04-30", (date.today() - timedelta(days=2)).isoformat())
            if s_start <= s_end:
                ranges_by_resort[tr["slug"]].add((s_start, s_end))

        for slug, ranges in sorted(ranges_by_resort.items()):
            r_cfg = resort_by_slug[slug]
            for s_start, s_end in sorted(ranges):
                wx = fetch_archive_weather_for_resort(client, r_cfg, s_start, s_end, args.cache_dir)
                wx_cache[slug].update(wx)
            print(f"  Weather loaded for {slug:16}: {len(wx_cache[slug])} days")
    finally:
        client.close()

    # Step 3: Build dataset
    dataset: list[tuple[dict[str, Any], list[float], float]] = []
    for tr in transitions:
        r_cfg = resort_by_slug[tr["slug"]]
        feat = build_feature_row(tr, r_cfg, wx_cache[tr["slug"]])
        if feat is not None:
            dataset.append((tr, feat[0], feat[1]))

    n = len(dataset)
    pos_ct = sum(1 for tr, _, _ in dataset if tr["open2"] > tr["open1"])
    neg_ct = sum(1 for tr, _, _ in dataset if tr["open2"] < tr["open1"])
    flat_ct = n - pos_ct - neg_ct
    resorts_covered = sorted({tr["slug"] for tr, _, _ in dataset})
    dates_all = sorted({tr["d1"] for tr, _, _ in dataset} | {tr["d2"] for tr, _, _ in dataset})
    print(
        f"\nStep 3: Paired dataset ready: N={n} transitions "
        f"(openings={pos_ct}, closures={neg_ct}, flat={flat_ct}) "
        f"across {len(resorts_covered)} resorts ({dates_all[0]} to {dates_all[-1]})."
    )

    # Step 4: 5-fold cross-validation benchmark
    rng = random.Random(42)
    indices = list(range(n))
    rng.shuffle(indices)
    folds = [indices[i::5] for i in range(5)]

    err_persist: list[float] = []
    err_v1: list[float] = []
    err_v2: list[float] = []
    sq_persist: list[float] = []
    sq_v1: list[float] = []
    sq_v2: list[float] = []
    closure_err_v1: list[float] = []
    closure_err_v2: list[float] = []

    for f_idx in range(5):
        val_set = set(folds[f_idx])
        X_tr = [dataset[i][1] for i in range(n) if i not in val_set]
        y_tr = [dataset[i][2] for i in range(n) if i not in val_set]
        w_fold = fit_constrained_ridge(X_tr, y_tr, lam=0.35)

        for i in folds[f_idx]:
            tr, x, _ = dataset[i]
            actual = tr["open2"]
            p_pers = tr["open1"]
            p_v1 = predict_open_v1_old(tr, resort_by_slug[tr["slug"]], wx_cache[tr["slug"]])
            p_v2 = predict_open_v2(tr, x, w_fold)

            err_persist.append(abs(actual - p_pers))
            err_v1.append(abs(actual - p_v1))
            err_v2.append(abs(actual - p_v2))
            sq_persist.append((actual - p_pers) ** 2)
            sq_v1.append((actual - p_v1) ** 2)
            sq_v2.append((actual - p_v2) ** 2)
            if tr["open2"] < tr["open1"]:
                closure_err_v1.append(abs(actual - p_v1))
                closure_err_v2.append(abs(actual - p_v2))

    mae_pers = sum(err_persist) / n
    mae_v1 = sum(err_v1) / n
    mae_v2 = sum(err_v2) / n
    rmse_pers = math.sqrt(sum(sq_persist) / n)
    rmse_v1 = math.sqrt(sum(sq_v1) / n)
    rmse_v2 = math.sqrt(sum(sq_v2) / n)
    c_mae_v1 = sum(closure_err_v1) / max(1, len(closure_err_v1))
    c_mae_v2 = sum(closure_err_v2) / max(1, len(closure_err_v2))

    print("\n5-Fold Cross-Validation Results (trails error):")
    print(f"  Persistence (Δ=0):        MAE={mae_pers:.2f} trails | RMSE={rmse_pers:.2f}")
    print(f"  v1 heuristic (open-only): MAE={mae_v1:.2f} trails | RMSE={rmse_v1:.2f} | Closure-days MAE={c_mae_v1:.2f}")
    print(f"  v2 calibrated (open+cls): MAE={mae_v2:.2f} trails | RMSE={rmse_v2:.2f} | Closure-days MAE={c_mae_v2:.2f}")

    # Step 5: Fit final weights on full dataset
    X_all = [row[1] for row in dataset]
    y_all = [row[2] for row in dataset]
    w_final = fit_constrained_ridge(X_all, y_all, lam=0.35)

    weights_dict = {name: round(val, 4) for name, val in zip(FEATURE_NAMES, w_final)}
    print("\nFinal Calibrated Weights (fractional Δtrails / total):")
    for k, v in weights_dict.items():
        print(f"  {k:26}: {v:+.4f}")

    model_doc = {
        "schema_version": 1,
        "model_version": "v2-empirical-bidirectional",
        "calibrated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "calibration_summary": {
            "transitions_n": n,
            "openings_n": pos_ct,
            "closures_n": neg_ct,
            "flat_n": flat_ct,
            "resorts_covered": len(resorts_covered),
            "resort_slugs": resorts_covered,
            "date_range": [dates_all[0], dates_all[-1]],
            "sources": [
                "Wayback Machine archives of OnTheSnow regional ski reports (2021-2026)",
                "Wayback Machine archives of Stowe FR.TerrainStatusFeed (2021-2026)",
                "Open-Meteo Historical Weather Archive (summit-elevation downscaled)",
            ],
            "cv5_mae_trails": {
                "persistence": round(mae_pers, 2),
                "v1_open_only": round(mae_v1, 2),
                "v2_calibrated": round(mae_v2, 2),
            },
            "cv5_closure_mae_trails": {
                "v1_open_only": round(c_mae_v1, 2),
                "v2_calibrated": round(c_mae_v2, 2),
            },
        },
        "weights": weights_dict,
    }

    if args.write:
        MODEL_OUT_PATH.write_text(json.dumps(model_doc, indent=2) + "\n", encoding="utf-8")
        print(f"\nWrote calibrated model to {MODEL_OUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
