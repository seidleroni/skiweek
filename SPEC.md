# Ski Week — Technical Specification

## 1. Overview
**Ski Week** is a zero-server, static GitHub Pages web application for deciding where and when to ski over the next 7 days across the 7 New England Epic Pass resorts (designed to expand to Ikon, Indy, and Independent resorts in future versions).

## 2. Architecture & Guardrails
- **Frontend**: Vanilla HTML, CSS, and JavaScript only. No React, no Node/npm build step, and no external CDN dependencies. Renders immediately from `./data/conditions.json`.
- **Data Pipeline**: Python 3.12+ managed with `uv` (`uv run scripts/fetch_conditions.py`). Minimal dependencies (`httpx`, Python stdlib otherwise).
- **Client State**: Persisted in a single `localStorage` key (`skiweek_prefs`), storing:
  - User origin (`originLabel`, `originLat`, `originLon`)
  - Cached drive times (`driveCache`: OSRM driving durations keyed by origin, with Haversine fallback)
  - Theme (`dark` / `light`, dark default)
  - Max Drive Time slider (`1.5`–`4.5` hours, default `2.5`)
  - Active ranking preset (`closer` / `balanced` / `chase`, default `balanced`)
  - View mode (`list` / `matrix`, default `list`)
  - Pass-restriction shading (`midweek` / `none`, default `midweek`)
  - No cookies, user accounts, or backend database.
- **Fault Isolation**:
  - Each resort's live terrain fetch is isolated.
  - Primary terrain feed: Vail Resorts terrain & lift status page (`/the-mountain/mountain-conditions/terrain-and-lift-status.aspx`, parsing `FR.TerrainStatusFeed` or equivalent).
  - Secondary live fallback: OnTheSnow New England live ski report (`https://www.onthesnow.com/new-england/skireport`), used automatically when Vail returns an Akamai WAF / bot challenge or error page.
  - Tertiary fallback: If all live terrain sources fail for a resort, preserve its previous entry from `data/conditions.json` with `"stale": true` and `"stale_reason"`. Never fail the entire pipeline run over one resort.
- **Honesty in UI**:
  - **Day 0 (Today)** displays exact `LIVE` counts with explicit `trails` and `lifts` labels.
  - **Days 1–6** preserve live counts as a solid baseline bar plus a diagonal-striped heuristic expansion estimate (`EST`) driven by cumulative natural snowfall, cumulative wet-bulb snowmaking hours (< 27.5°F via Stull's formula), and weekend/holiday operational scaling.
- **Seasonal States**:
  - **Active Season (Nov 1 – Apr 30)**: GitHub Actions runs 4×/day at 5:45 AM, 8:15 AM, 12:15 PM, and 8:15 PM `America/New_York` (plus manual `workflow_dispatch`).
  - **Pre-Season Watch (Nov)**: When all resorts report `0` open trails, UI activates Pre-Season Watch mode and ranks resorts by 7-day cumulative wet-bulb snowmaking hours + natural snowfall.
  - **Off-Season Archive (May 1 – Oct 31)**: Scheduled scraping pauses. When `generated_at` is more than 48 hours old, the UI displays an Off-Season Archive Mode banner.
- **Attribution**: Visible Open-Meteo CC BY 4.0 attribution link in the footer.

## 3. v1 Resorts (`data/resorts.json`)
Default origin: **Newton Centre, MA** (`42.3293, -71.1924`).

| Resort | Slug | State | Coordinates | Summit (m) | Vert (ft) | Fallback Trails / Lifts | Domain |
| --- | --- | --- | --- | ---: | ---: | --- | --- |
| Mount Sunapee | `mount-sunapee` | NH | 43.3306, -72.0801 | 836 | 1,500 | 67 / 8 | `mountsunapee.com` |
| Crotched Mountain | `crotched` | NH | 43.0056, -71.8737 | 630 | 1,016 | 25 / 5 | `crotchedmtn.com` |
| Mount Snow | `mount-snow` | VT | 42.9602, -72.9204 | 1,097 | 1,700 | 86 / 19 | `mountsnow.com` |
| Okemo Mountain Resort | `okemo` | VT | 43.4018, -72.7170 | 1,019 | 2,200 | 123 / 20 | `okemo.com` |
| Attitash Mountain Resort | `attitash` | NH | 44.0828, -71.2294 | 716 | 1,750 | 68 / 9 | `attitash.com` |
| Wildcat Mountain | `wildcat` | NH | 44.2639, -71.2392 | 1,238 | 2,112 | 48 / 5 | `skiwildcat.com` |
| Stowe Mountain Resort | `stowe` | VT | 44.5303, -72.7814 | 1,116 | 2,360 | 116 / 12 | `stowe.com` |

### Epic Northeast Midweek Pass Restrictions (2026/27)
Subtle pass-restriction shading applies on Saturdays, Sundays, and peak holiday dates (`2026-11-27`, `2026-12-25`, `2026-12-28`, `2026-12-29`, `2026-12-30`, `2026-12-31`, `2027-01-18`, `2027-02-15`) for:
- `stowe`
- `okemo`
- `mount-snow`
- `mount-sunapee`

## 4. Weather & Terrain Pipeline

### 4.1 Open-Meteo Summit Downscaling
Single batched multi-location GET to `https://api.open-meteo.com/v1/forecast`:
- `latitude`, `longitude`, `elevation` (summit elevation in meters)
- `past_days=1`, `forecast_days=7`
- `temperature_unit=fahrenheit`, `wind_speed_unit=mph`, `precipitation_unit=inch`
- `timezone=America/New_York`
- `daily=snowfall_sum,rain_sum,temperature_2m_max,temperature_2m_min,wind_gusts_10m_max,weather_code`
- `hourly=temperature_2m,relative_humidity_2m`

### 4.2 Wet-Bulb Snowmaking Hours (Stull's Formula)
For each hourly `(temp_f, rh_pct)` observation, convert `T = (temp_f - 32) * 5 / 9` and compute wet-bulb temperature in °C using Stull (2011):
```
Tw = T * atan(0.151977 * sqrt(RH + 8.313659))
   + atan(T + RH)
   - atan(RH - 1.676331)
   + 0.00391838 * RH^1.5 * atan(0.023101 * RH)
   - 4.686035
```
Convert `Tw` back to °F (`Tw_f = Tw * 9 / 5 + 32`). Count hours per day where `Tw_f < 27.5`.

### 4.3 Daily Condition Badges
Computed per resort-day (using `past_days=1` as prior-day context for Day 0):
- **`Wind Risk`**: `wind_gusts_10m_max >= 38` mph
- **`Fresh Snow`**: `snowfall_sum >= 3.0` in.
- **`Rain/Mix`**: `rain_sum >= 0.15` in.
- **`Refreeze`**: prior day had `rain_sum >= 0.15` in. OR `temperature_2m_max >= 37`°F, followed by `temperature_2m_min <= 26`°F AND `snowfall_sum < 2.0` in.

## 5. `data/conditions.json` Schema
```json
{
  "schema_version": 1,
  "generated_at": "2026-12-28T13:15:00Z",
  "timezone": "America/New_York",
  "weather_source": "open-meteo",
  "days": ["2026-12-28", "..."],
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
      "domain": "stowe.com",
      "webcam_url": "https://www.stowe.com/the-mountain/mountain-conditions/mountain-cams.aspx",
      "snowmaking_cap": 9,
      "newton_drive_min": 205,
      "open_status": "open",
      "trails_open": 24,
      "trails_total": 116,
      "lifts_open": 10,
      "lifts_total": 12,
      "key_lifts": [{"name": "FourRunner Quad", "status": "open"}],
      "snow_base_in": 8,
      "snow_summit_in": 20,
      "terrain_source": "vail | onthesnow | cached",
      "terrain_updated_at": "2026-12-28T13:15:00Z",
      "stale": false,
      "stale_reason": null,
      "forecast": [
        {
          "date": "2026-12-28",
          "snowfall_in": 4.5,
          "rain_in": 0.05,
          "summit_high_f": 33,
          "summit_low_f": 29,
          "base_high_f": 37,
          "base_low_f": 32,
          "wind_gusts_mph": 42,
          "weather_code": 73,
          "snowmaking_hours": 3,
          "badges": ["Wind Risk", "Fresh Snow"]
        }
      ]
    }
  ]
}
```
