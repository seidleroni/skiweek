# Ski Week

A 7-day ski planner for New England Epic Pass resorts. It combines live trail and lift counts, summit-elevation forecasts, snowmaking windows, and drive times from wherever you're starting so you can pick the best day and mountain in a few seconds.

Nothing to install and no account to make — it's a static web page that refreshes automatically four times a day during ski season.

**[Open Ski Week](https://seidleroni.github.io/skiweek/)**

![Ski Week ranked list view in dark mode showing Best Bet cards, 7-day selector, and heuristic terrain expansion bars](docs/screenshots/ranked-list-dark.png)

## Why I built this

Every winter week I was doing the same dance: opening seven resort snow reports, checking summit forecasts to see who was getting snow vs. rain or 50 mph wind holds, mentally estimating how much new terrain snowmaking might open by Thursday, and cross-checking drive times from Newton.

I wanted one fast page I could open over coffee (or on my phone — *Share → Add to Home Screen* works nicely) that lays out the whole next week honestly: what's actually open today, what's realistically looking good later in the week, and whether the longer drive north is actually worth it.

## What it does

- **Best Bet cards:** Right at the top, see the top pick for the day you're looking at and the best overall mountain-and-day window anywhere in the next 7 days (with a quick link to the best unrestricted midweek option when the top window lands on a peak date).
- **Honest `LIVE` vs. `EST` terrain counts:** Today (Day 0) shows exact live reported trails and lifts. Future days (Days 1–6) keep today's live count as a solid blue bar and add a diagonal-striped estimate (`EST`) based on incoming snowfall, cold wet-bulb snowmaking hours (under 27.5°F), and weekend/holiday operations.
- **Three ranking priorities:** Flip between **Closer** (for a quick half-day under 2 hours), **Balanced**, and **Chase Snow** (heavily favors fresh snow and relaxes the drive-time penalty).
- **Your starting location & drive cap:** Defaults to Newton Centre, MA, with quick picks for Boston, Cambridge, Worcester, Portland, Hartford, and Burlington — or type any US ZIP code or city. Drag the **Max Drive Time** slider (1.5h – 4.5h) to tuck farther resorts out of the way until you're up for the drive.
- **Morning Briefing drawer:** Click any resort row (or any cell in the matrix) for summit vs. base temperatures, a summit wind-gust meter with a 38 mph wind-hold risk marker, a 7-day snow / snowmaking / rain chart, key lifts, the exact score breakdown, and direct links to official mountain reports and live webcams.
- **7-Day Matrix view:** Switch from **Ranked List** to **7-Day Matrix** to scan all 7 mountains across all 7 days as a single color-coded grid.
- **Pass restriction shading:** Subtle shading and `Peak` tags for Epic Northeast Midweek restricted dates (weekends plus 2026/27 holiday periods at Stowe, Okemo, Mount Snow, and Mount Sunapee). Toggle it to **None** if you have an unrestricted pass.
- **Condition badges:** Flags `Wind Risk` (gusts ≥ 38 mph), `Fresh Snow` (≥ 3 in.), `Rain/Mix` (≥ 0.15 in.), and `Refreeze` (checks the prior day too, so you know when yesterday's rain or warm afternoon froze solid overnight). If a resort's live feed ever fails to update, it is marked `STALE` rather than hiding the problem.
- **Dark & light themes, zero tracking:** Preferences and cached drive times stay in your browser's local storage (`skiweek_prefs`). No cookies, no logins, no analytics.

### Morning Briefing drawer

![Expanded Morning Briefing drawer for Okemo showing summit/base temps, wind hold meter, 7-day chart, score breakdown, and heuristic inputs](docs/screenshots/morning-briefing.png)

### 7-Day Matrix view

![7-Day Matrix heatmap view comparing all 7 resorts across the next 7 days](docs/screenshots/seven-day-matrix.png)

### Live Day 0 & Light theme

![Light theme showing Day 0 live trail and lift counts, condition badges, and 7-day snow/rain sparklines](docs/screenshots/live-light-mode.png)

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `←` / `→` | Step backward / forward through the 7 forecast days |

## Resorts covered

Currently covers the 7 New England Epic Pass resorts, with plans to add Ikon, Indy, and Independent New England mountains later.

| Resort | State | Summit | Vertical |
|---|---|---|---|
| **Mount Sunapee** | NH | 2,743 ft (836 m) | 1,500 ft |
| **Crotched Mountain** | NH | 2,066 ft (630 m) | 1,016 ft |
| **Mount Snow** | VT | 3,599 ft (1,097 m) | 1,700 ft |
| **Okemo Mountain Resort** | VT | 3,343 ft (1,019 m) | 2,200 ft |
| **Attitash Mountain Resort** | NH | 2,349 ft (716 m) | 1,750 ft |
| **Wildcat Mountain** | NH | 4,062 ft (1,238 m) | 2,112 ft |
| **Stowe Mountain Resort** | VT | 3,661 ft (1,116 m) | 2,360 ft |

## Seasonal behavior

- **Ski season (Nov 1 – Apr 30):** Data refreshes automatically four times a day (5:45 AM, 8:15 AM, 12:15 PM, and 8:15 PM ET). You can also click **Refresh** in the top bar anytime to pull the latest summit forecast straight from Open-Meteo.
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
