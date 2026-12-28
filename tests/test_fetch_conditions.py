"""Unit tests for scripts/fetch_conditions.py using saved fixtures."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from scripts.fetch_conditions import (
    TerrainFetchError,
    compute_badges,
    count_snowmaking_hours,
    merge_resort_record,
    parse_onthesnow_skireport_html,
    parse_open_meteo_response,
    parse_vail_terrain_html,
    run_pipeline,
    wet_bulb_f,
)

FIXTURES = Path(__file__).parent / "fixtures"


def test_wet_bulb_stull_formula():
    # At 100% RH, wet-bulb is close to dry-bulb temperature
    tw_sat = wet_bulb_f(32.0, 100.0)
    assert 31.0 <= tw_sat <= 32.5

    # Low humidity depresses wet-bulb below 27.5F even when dry-bulb is 31F
    tw_dry = wet_bulb_f(31.0, 40.0)
    assert tw_dry < 27.5

    # Warm humid air stays well above 27.5F
    tw_warm = wet_bulb_f(35.0, 85.0)
    assert tw_warm > 32.0


def test_count_snowmaking_hours():
    temps = [20.0, 25.0, 35.0, None, 29.0]
    rhs = [70.0, 80.0, 90.0, 50.0, 40.0]
    # 20F/70%, 25F/80%, and 29F/40% are all < 27.5F wet-bulb; 35F/90% is not; None skipped
    assert count_snowmaking_hours(temps, rhs) == 3


def test_compute_badges():
    # Wind Risk + Fresh Snow
    day = {
        "wind_gusts_mph": 42,
        "snowfall_in": 4.0,
        "rain_in": 0.0,
        "summit_high_f": 25,
        "summit_low_f": 15,
    }
    assert compute_badges(day, None) == ["Wind Risk", "Fresh Snow"]

    # Rain/Mix overrides Refreeze
    rain_day = {
        "wind_gusts_mph": 20,
        "snowfall_in": 0.0,
        "rain_in": 0.2,
        "summit_high_f": 35,
        "summit_low_f": 24,
    }
    prev_warm = {"rain_in": 0.25, "summit_high_f": 38}
    assert compute_badges(rain_day, prev_warm) == ["Rain/Mix"]

    # Refreeze triggered by prior day warm >= 37F followed by lo <= 26F and snow < 2 in.
    refreeze_day = {
        "wind_gusts_mph": 18,
        "snowfall_in": 1.0,
        "rain_in": 0.0,
        "summit_high_f": 29,
        "summit_low_f": 22,
    }
    assert compute_badges(refreeze_day, {"rain_in": 0.0, "summit_high_f": 37}) == ["Refreeze"]

    # Fresh snow >= 2 in. softens refreeze -> no Refreeze badge
    softened = dict(refreeze_day, snowfall_in=2.5)
    assert compute_badges(softened, {"rain_in": 0.3, "summit_high_f": 38}) == []


def test_parse_vail_terrain_ok_fixture():
    html = (FIXTURES / "vail_terrain_ok.html").read_text(encoding="utf-8")
    parsed = parse_vail_terrain_html(
        html,
        fallback_trails_total=116,
        fallback_lifts_total=12,
        key_lift_names=["FourRunner Quad", "Over Easy Gondola", "Sensation Quad"],
    )
    assert parsed["open_status"] == "open"
    assert parsed["trails_open"] == 3
    assert parsed["trails_total"] == 5
    assert parsed["lifts_open"] == 2
    assert parsed["lifts_total"] == 4
    assert parsed["terrain_source"] == "vail"
    assert parsed["key_lifts"] == [
        {"name": "FourRunner Quad", "status": "open"},
        {"name": "Over Easy Gondola", "status": "hold"},
        {"name": "Sensation Quad", "status": "open"},
    ]


def test_parse_vail_akamai_blocked_raises():
    html = (FIXTURES / "vail_akamai_blocked.html").read_text(encoding="utf-8")
    with pytest.raises(TerrainFetchError, match="Akamai/bot"):
        parse_vail_terrain_html(html, fallback_trails_total=116, fallback_lifts_total=12)


def test_parse_onthesnow_skireport_fixture():
    html = (FIXTURES / "onthesnow_skireport.html").read_text(encoding="utf-8")
    catalog = parse_onthesnow_skireport_html(html)
    assert "stowe-mountain-resort" in catalog
    assert "mount-sunapee" in catalog
    assert "crotched-mountain" in catalog

    stowe = catalog["stowe-mountain-resort"]
    assert stowe["open_status"] == "open"
    assert stowe["trails_open"] == 24
    assert stowe["trails_total"] == 126
    assert stowe["lifts_open"] == 10
    assert stowe["lifts_total"] == 12
    assert stowe["snow_base_in"] == 8
    assert stowe["snow_summit_in"] == 20

    crotched = catalog["crotched-mountain"]
    assert crotched["open_status"] == "closed"
    assert crotched["trails_open"] == 0
    assert crotched["lifts_open"] == 0


def test_parse_open_meteo_fixture():
    payload = json.loads((FIXTURES / "open_meteo_stowe.json").read_text(encoding="utf-8"))
    resorts = [{"slug": "stowe", "vertical_ft": 2360}]
    parsed = parse_open_meteo_response(payload, resorts)
    days = parsed["stowe"]
    assert len(days) == 7
    # Day 0 is 2026-12-28 (index 1, after past_days=1 index 0 = 2026-12-27)
    d0 = days[0]
    assert d0["date"] == "2026-12-28"
    assert d0["wind_gusts_mph"] == 41
    assert d0["snowmaking_hours"] == 6
    # Day -1 had 0.25" rain & 39F high, Day 0 has 22F low & 0.5" snow -> Refreeze + Wind Risk!
    assert "Wind Risk" in d0["badges"]
    assert "Refreeze" in d0["badges"]

    # Day 1 (2026-12-29): 4.2" snow -> Fresh Snow, 24h snowmaking
    d1 = days[1]
    assert d1["date"] == "2026-12-29"
    assert "Fresh Snow" in d1["badges"]
    assert d1["snowmaking_hours"] == 24

    # Day 2 (2026-12-30): 0.20" rain -> Rain/Mix
    assert "Rain/Mix" in days[2]["badges"]
    # Day 3 (2026-12-31): follows Day 2 rain with 18F low & 0" snow -> Refreeze
    assert "Refreeze" in days[3]["badges"]


def test_fault_isolation_preserves_previous_entry():
    resort_cfg = {
        "slug": "wildcat",
        "name": "Wildcat Mountain",
        "state": "NH",
        "pass": "epic",
        "lat": 44.2639,
        "lon": -71.2392,
        "summit_elevation_m": 1238,
        "vertical_ft": 2112,
        "fallback_trails_total": 48,
        "fallback_lifts_total": 5,
        "domain": "skiwildcat.com",
        "webcam_url": "https://www.skiwildcat.com/cams",
        "terrain_url": "https://www.skiwildcat.com/terrain",
        "key_lifts": ["Wildcat Express"],
    }
    prev_entry = {
        "open_status": "open",
        "trails_open": 14,
        "trails_total": 48,
        "lifts_open": 3,
        "lifts_total": 5,
        "key_lifts": [{"name": "Wildcat Express", "status": "open"}],
        "snow_base_in": 12,
        "snow_summit_in": 18,
        "terrain_updated_at": "2026-12-28T05:45:00Z",
        "forecast": [],
    }
    fresh_forecast = [{"date": "2026-12-28", "snowfall_in": 2.0}]

    merged = merge_resort_record(
        resort_cfg=resort_cfg,
        terrain_data=None,
        terrain_error="HTTP 403 bot challenge",
        vail_error="HTTP 403",
        forecast=fresh_forecast,
        weather_error=None,
        prev_entry=prev_entry,
        now_iso="2026-12-28T13:15:00Z",
    )
    assert merged["stale"] is True
    assert "403" in merged["stale_reason"]
    assert merged["trails_open"] == 14
    assert merged["lifts_open"] == 3
    assert merged["terrain_source"] == "cached"
    assert merged["terrain_updated_at"] == "2026-12-28T05:45:00Z"
    assert merged["forecast"] == fresh_forecast


def test_dry_run_does_not_modify_output(tmp_path, monkeypatch):
    resorts_file = tmp_path / "resorts.json"
    output_file = tmp_path / "conditions.json"
    resorts_file.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "default_origin": {"label": "Newton Centre, MA", "lat": 42.3293, "lon": -71.1924},
                "pass_restrictions": {},
                "resorts": [
                    {
                        "slug": "stowe",
                        "name": "Stowe Mountain Resort",
                        "state": "VT",
                        "pass": "epic",
                        "lat": 44.5303,
                        "lon": -72.7814,
                        "summit_elevation_m": 1116,
                        "vertical_ft": 2360,
                        "fallback_trails_total": 116,
                        "fallback_lifts_total": 12,
                        "domain": "stowe.com",
                        "terrain_url": "https://www.stowe.com/terrain",
                        "webcam_url": "https://www.stowe.com/cams",
                        "onthesnow_slug": "stowe-mountain-resort",
                        "key_lifts": ["FourRunner Quad"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    meteo_fixture = json.loads((FIXTURES / "open_meteo_stowe.json").read_text(encoding="utf-8"))
    vail_ok_html = (FIXTURES / "vail_terrain_ok.html").read_text(encoding="utf-8")

    monkeypatch.setattr(
        "scripts.fetch_conditions.fetch_open_meteo_batched",
        lambda client, resorts: parse_open_meteo_response(meteo_fixture, resorts),
    )
    monkeypatch.setattr(
        "scripts.fetch_conditions.fetch_vail_terrain",
        lambda client, r: parse_vail_terrain_html(vail_ok_html, 116, 12, r["key_lifts"]),
    )

    doc = run_pipeline(resorts_file, output_file, dry_run=True)
    assert not output_file.exists()
    assert doc["schema_version"] == 1
    assert len(doc["resorts"]) == 1
    assert doc["resorts"][0]["trails_open"] == 3
    assert doc["resorts"][0]["stale"] is False


def test_resorts_registry_has_all_epic_northeast_resorts():
    registry_path = Path(__file__).parent.parent / "data" / "resorts.json"
    registry = json.loads(registry_path.read_text(encoding="utf-8"))
    resorts = registry["resorts"]
    slugs = [r["slug"] for r in resorts]
    assert len(slugs) == len(set(slugs)) == 16
    for expected in [
        "stowe",
        "okemo",
        "mount-snow",
        "mount-sunapee",
        "attitash",
        "wildcat",
        "crotched",
        "hunter",
        "jack-frost",
        "big-boulder",
        "roundtop",
        "liberty",
        "whitetail",
        "seven-springs",
        "hidden-valley-pa",
        "laurel-mountain",
    ]:
        assert expected in slugs
    for r in resorts:
        assert r["onthesnow_region"] in {"new-england", "new-york", "pennsylvania"}
        assert r["summit_elevation_m"] > 0
        assert r["vertical_ft"] > 0


def test_multiregion_onthesnow_fallback_caches_per_region(tmp_path, monkeypatch):
    resorts_file = tmp_path / "resorts.json"
    output_file = tmp_path / "conditions.json"
    resorts_file.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "default_origin": {"label": "Newton Centre, MA", "lat": 42.3293, "lon": -71.1924},
                "pass_restrictions": {},
                "resorts": [
                    {
                        "slug": "stowe",
                        "name": "Stowe Mountain Resort",
                        "state": "VT",
                        "region": "New England",
                        "pass": "epic",
                        "lat": 44.5303,
                        "lon": -72.7814,
                        "summit_elevation_m": 1116,
                        "vertical_ft": 2360,
                        "fallback_trails_total": 116,
                        "fallback_lifts_total": 12,
                        "domain": "stowe.com",
                        "terrain_url": "https://www.stowe.com/terrain",
                        "webcam_url": "https://www.stowe.com/cams",
                        "onthesnow_region": "new-england",
                        "onthesnow_slug": "stowe-mountain-resort",
                        "key_lifts": ["FourRunner Quad"],
                    },
                    {
                        "slug": "hunter",
                        "name": "Hunter Mountain",
                        "state": "NY",
                        "region": "New York",
                        "pass": "epic",
                        "lat": 42.2030,
                        "lon": -74.2255,
                        "summit_elevation_m": 975,
                        "vertical_ft": 1600,
                        "fallback_trails_total": 67,
                        "fallback_lifts_total": 12,
                        "domain": "huntermtn.com",
                        "terrain_url": "https://www.huntermtn.com/terrain",
                        "webcam_url": "https://www.huntermtn.com/cams",
                        "onthesnow_region": "new-york",
                        "onthesnow_slug": "hunter-mountain",
                        "key_lifts": ["Kaatskill Flyer"],
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    meteo_fixture = json.loads((FIXTURES / "open_meteo_stowe.json").read_text(encoding="utf-8"))
    monkeypatch.setattr(
        "scripts.fetch_conditions.fetch_open_meteo_batched",
        lambda client, resorts: {
            r["slug"]: parse_open_meteo_response(meteo_fixture, [r])[r["slug"]]
            for r in resorts
        },
    )
    monkeypatch.setattr(
        "scripts.fetch_conditions.fetch_vail_terrain",
        lambda client, r: (_ for _ in ()).throw(TerrainFetchError("Akamai block")),
    )

    fetched_regions: list[str] = []

    def fake_ots(client, region="new-england"):
        fetched_regions.append(region)
        if region == "new-england":
            return {
                "stowe-mountain-resort": {
                    "open_status": "open",
                    "trails_open": 24,
                    "trails_total": 126,
                    "lifts_open": 10,
                    "lifts_total": 12,
                    "snow_base_in": 8,
                    "snow_summit_in": 20,
                    "terrain_source": "onthesnow",
                }
            }
        return {
            "hunter-mountain": {
                "open_status": "open",
                "trails_open": 6,
                "trails_total": 68,
                "lifts_open": 5,
                "lifts_total": 12,
                "snow_base_in": 12,
                "snow_summit_in": 18,
                "terrain_source": "onthesnow",
            }
        }

    monkeypatch.setattr("scripts.fetch_conditions.fetch_onthesnow_catalog", fake_ots)
    doc = run_pipeline(resorts_file, output_file, dry_run=True)
    assert fetched_regions == ["new-england", "new-york"]
    by_slug = {r["slug"]: r for r in doc["resorts"]}
    assert by_slug["stowe"]["trails_open"] == 24
    assert by_slug["hunter"]["trails_open"] == 6
    assert by_slug["hunter"]["stale"] is False


def test_append_daily_history_upserts_and_skips_stale(tmp_path):
    from scripts.fetch_conditions import append_daily_history

    hist = tmp_path / "history.jsonl"
    doc1 = {
        "days": ["2026-12-28"],
        "resorts": [
            {
                "slug": "stowe",
                "trails_open": 40,
                "trails_total": 126,
                "lifts_open": 8,
                "lifts_total": 12,
                "terrain_source": "onthesnow",
                "stale": False,
                "forecast": [
                    {
                        "date": "2026-12-28",
                        "snowfall_in": 4.0,
                        "rain_in": 0.0,
                        "summit_high_f": 28,
                        "summit_low_f": 18,
                        "wind_gusts_mph": 30,
                        "snowmaking_hours": 14,
                    }
                ],
            },
            {
                "slug": "laurel-mountain",
                "trails_open": 0,
                "trails_total": 20,
                "lifts_open": 0,
                "lifts_total": 1,
                "terrain_source": "unavailable",
                "stale": True,
                "forecast": [{"date": "2026-12-28"}],
            },
        ],
    }
    assert append_daily_history(doc1, hist) == 1
    lines = [json.loads(x) for x in hist.read_text(encoding="utf-8").splitlines()]
    assert len(lines) == 1
    assert lines[0]["slug"] == "stowe"
    assert lines[0]["trails_open"] == 40

    # Same-day update should upsert in place (still 1 line), not duplicate
    doc1["resorts"][0]["trails_open"] = 45
    assert append_daily_history(doc1, hist) == 1
    lines2 = [json.loads(x) for x in hist.read_text(encoding="utf-8").splitlines()]
    assert len(lines2) == 1
    assert lines2[0]["trails_open"] == 45


def test_calibrated_heuristic_model_valid_and_bidirectional():
    from scripts.calibrate_heuristic import BOUNDS, FEATURE_NAMES, fit_constrained_ridge

    model_path = Path("data/heuristic_model.json")
    assert model_path.exists()
    model = json.loads(model_path.read_text(encoding="utf-8"))
    w = model["weights"]
    assert w["snowmaking_per_24h_cap"] > 0
    assert w["natural_snow_per_10in"] > 0
    assert w["wind_hold_excess_20mph"] < 0
    assert w["rain_washout_per_in"] < 0
    summary = model["calibration_summary"]
    assert summary["transitions_n"] >= 50
    assert summary["cv5_mae_trails"]["v2_calibrated"] < summary["cv5_mae_trails"]["v1_open_only"]

    # Verify constrained ridge solver respects sign bounds on synthetic check
    X = [
        [1.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        [0.0, 0.0, 0.0, 1.0, 0.8, 0.2, 0.0, 0.0],
    ]
    y = [0.15, -0.30]
    fitted = fit_constrained_ridge(X, y, lam=0.1)
    assert len(fitted) == len(FEATURE_NAMES)
    for val, (lo, hi) in zip(fitted, BOUNDS):
        assert lo <= val <= hi


