# Ski Week

A 7-day ski planner for all 16 Epic Northeast resorts across Vermont, New Hampshire, New York, and Pennsylvania. It combines live trail and lift counts, summit-elevation forecasts, snowmaking windows, and drive times from wherever you are so you can pick the best day and mountain in a few seconds.

Nothing to install and no account to make — it's a static web page that refreshes and deploys itself automatically four times a day during ski season.

**[Open Ski Week](https://seidleroni.github.io/skiweek/)**

![Ski Week ranked list view in dark mode with prominent 7-day selector at the top, Best Bet cards, and heuristic terrain expansion bars](docs/screenshots/ranked-list-dark.png)

## Why I built this

Every winter week I was doing the same dance: opening a pile of resort snow reports, checking summit forecasts to see who was getting snow vs. rain or 50 mph wind holds, mentally estimating how much new terrain snowmaking might open by Thursday, and cross-checking drive times.

I wanted one fast page I could open over coffee (or on my phone — *Share → Add to Home Screen* works nicely) that lays out the whole next week honestly: what's actually open today, what's realistically looking good later in the week, and whether the longer drive is actually worth it.

## What it does

- **7-day date strip right at the top:** Pick any day of the coming week immediately below the header. Each day shows snowfall or rain/mix at a glance and tags the highest-scoring day of the week (`BEST`).
- **Best Bet cards:** See the top pick for the day you selected alongside the best overall mountain-and-day window anywhere in the next 7 days (with a one-click jump to the best unrestricted midweek option if the top window lands on a weekend or peak holiday).
- **Automatic browser location + drive cap:** Uses your browser's location automatically if allowed, or click the crosshair button anytime (or click the location pill to type any US city or ZIP code). Drag the **Max Drive Time** slider (1.5h – 6h) to focus on the mountains within your range and tuck farther resorts out of the way.
- **Honest `LIVE` vs. `EST` terrain counts:** Today (Day 0) shows exact live reported trails and lifts. Future days (Days 1–6) keep today's live count as a solid blue bar and add a diagonal-striped estimate (`EST`) based on incoming snowfall, cold wet-bulb snowmaking hours (under 27.5°F), and weekend/holiday operations.
- **Three ranking priorities:** Flip between **Closer** (quick half-day under 2 hours), **Balanced**, and **Chase Snow** (heavily favors fresh snow and relaxes the drive-time penalty).
- **Morning Briefing drawer:** Click any resort row (or any cell in the matrix) for summit vs. base temperatures, a summit wind-gust meter with a 38 mph wind-hold risk marker, a 7-day snow / snowmaking / rain chart, key lifts, the exact score breakdown, and direct links to official mountain reports and live webcams.
- **7-Day Matrix view:** Switch from **Ranked List** to **7-Day Matrix** to scan all 16 mountains across all 7 days as a single color-coded grid, grouped by your drive limit.
- **Pass restriction shading:** Subtle shading and `Wknd` / `Peak` tags for Epic Northeast Midweek restrictions (weekends across all resorts, plus 2026/27 holiday dates at Stowe, Okemo, Mount Snow, Mount Sunapee, and Hunter). Toggle it to **None** if you have an unrestricted pass.
- **Condition badges:** Flags `Wind Risk` (gusts ≥ 38 mph), `Fresh Snow` (≥ 3 in.), `Rain/Mix` (≥ 0.15 in.), and `Refreeze` (checks the prior day too, so you know when yesterday's rain or warm afternoon froze solid overnight). If a resort's live feed ever fails to update, it is marked `STALE` rather than hiding the problem.
- **Dark & light themes, zero tracking:** Preferences and cached drive times stay in your browser's local storage (`skiweek_prefs`). No cookies, no logins, no analytics.

### Morning Briefing drawer

![Expanded Morning Briefing drawer for Okemo showing summit/base temps, wind hold meter, 7-day chart, score breakdown, and heuristic inputs](docs/screenshots/morning-briefing.png)

### 7-Day Matrix view

![7-Day Matrix heatmap view comparing Epic Northeast resorts across the next 7 days](docs/screenshots/seven-day-matrix.png)

### Live Day 0 & Light theme

![Light theme showing top 7-day strip, Day 0 live trail and lift counts, condition badges, and 7-day snow/rain sparklines](docs/screenshots/live-light-mode.png)

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `←` / `→` | Step backward / forward through the 7 forecast days |
| `Esc` | Close the location popover |

## Resorts covered

Covers all **16 Epic Northeast resorts** (Vermont, New Hampshire, New York, and Pennsylvania), with plans to add Ikon, Indy, and Independent mountains later.

| Resort | State | Summit | Vertical |
|---|---|---|---|
| **Stowe Mountain Resort** | VT | 3,661 ft (1,116 m) | 2,360 ft |
| **Okemo Mountain Resort** | VT | 3,343 ft (1,019 m) | 2,200 ft |
| **Mount Snow** | VT | 3,599 ft (1,097 m) | 1,700 ft |
| **Wildcat Mountain** | NH | 4,062 ft (1,238 m) | 2,112 ft |
| **Attitash Mountain Resort** | NH | 2,349 ft (716 m) | 1,750 ft |
| **Mount Sunapee** | NH | 2,743 ft (836 m) | 1,500 ft |
| **Crotched Mountain** | NH | 2,066 ft (630 m) | 1,016 ft |
| **Hunter Mountain** | NY | 3,200 ft (975 m) | 1,600 ft |
| **Whitetail Resort** | PA | 1,800 ft (549 m) | 935 ft |
| **Laurel Mountain** | PA | 2,780 ft (847 m) | 761 ft |
| **Seven Springs Mountain Resort** | PA | 2,994 ft (913 m) | 750 ft |
| **Liberty Mountain Resort** | PA | 1,190 ft (363 m) | 620 ft |
| **Jack Frost** | PA | 2,000 ft (610 m) | 600 ft |
| **Roundtop Mountain Resort** | PA | 1,335 ft (407 m) | 600 ft |
| **Big Boulder** | PA | 2,175 ft (663 m) | 475 ft |
| **Hidden Valley Resort** | PA | 2,875 ft (876 m) | 470 ft |

## Seasonal behavior

- **Ski season (Nov 1 – Apr 30):** Data refreshes and publishes automatically four times a day (5:45 AM, 8:15 AM, 12:15 PM, and 8:15 PM ET). You can also click **Refresh** in the top bar anytime to pull the latest summit forecast straight from Open-Meteo.
- **Pre-Season Snowmaking Watch (November):** Before lifts spin (when all resorts report 0 open trails), Ski Week switches automatically to rank mountains by 7-day snowmaking hours + natural snow so you can see who is getting ready to open first.
- **Off-Season Archive (May 1 – Oct 31):** Scheduled updates pause over the summer, and the app automatically shows an Archive Mode banner whenever the snapshot is over 48 hours old.

## How it's built

Curious about the zero-server architecture, Python data pipeline, Stull wet-bulb snowmaking math, scoring weights, OSRM drive-time calibration, or how to run and test it locally?

See **[docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)** (and [SPEC.md](SPEC.md) for the full specification).

## Data & attribution

- Weather and summit-downscaled forecasts by [Open-Meteo](https://open-meteo.com/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- Road routing powered by [OSRM](https://project-osrm.org/) with offline Haversine fallback.

## License

[MIT](LICENSE)
