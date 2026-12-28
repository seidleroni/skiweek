# Ski Week

Zero-server, static GitHub Pages 7-day New England ski planner for the 7 New England Epic Pass resorts.

**Live site:** https://seidleroni.github.io/skiweek/

## Features
- **Live Terrain & Lifts + 7-Day Heuristic Expansion**: Exact `LIVE` trail/lift counts on Day 0, plus solid baseline + diagonal-striped `EST` projections on Days 1–6 driven by cumulative natural snowfall, wet-bulb snowmaking hours (< 27.5°F via Stull's formula), and weekend/holiday ops.
- **Summit-Downscaled Forecasts**: Single batched Open-Meteo API request downscaled to each resort's summit elevation, with daily `Wind Risk`, `Fresh Snow`, `Rain/Mix`, and `Refreeze` badges.
- **Ranked List & 7-Day Matrix**: Switch between a ranked decision table (with interactive 7-day sparklines and expandable Morning Briefing drawers) and a 7-day resort×day heatmap.
- **Single `localStorage` Key (`skiweek_prefs`)**: Persists origin, OSRM cached drive times (with Haversine fallback), theme, Max Drive Time slider, ranking priority (`Closer` / `Balanced` / `Chase Snow`), view mode, and Epic Northeast Midweek pass-restriction shading.
- **Automated Updates**: GitHub Actions updates `data/conditions.json` 4×/day (5:45 AM, 8:15 AM, 12:15 PM, 8:15 PM `America/New_York`, Nov 1 – Apr 30) with per-resort fault isolation.

## Local Development
```bash
# Run unit tests
uv run pytest

# Dry-run data pipeline
uv run scripts/fetch_conditions.py --dry-run

# Fetch live conditions into data/conditions.json
uv run scripts/fetch_conditions.py

# Serve locally
python3 -m http.server 8000
```

Weather data by [Open-Meteo](https://open-meteo.com/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
