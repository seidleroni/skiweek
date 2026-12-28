(function () {
  'use strict';

  /* =========================================================================
     1. CONSTANTS & FALLBACK REGISTRIES
     ========================================================================= */
  const STORAGE_KEY = 'skiweek_prefs';
  const CONDITIONS_URL = './data/conditions.json';
  const ARCHIVE_STALE_MS = 48 * 60 * 60 * 1000;
  const NEWTON_COORDS = { lat: 42.3293, lon: -71.1924 };

  // Silent offline ZIP/city fallback for offline/sandbox use (not displayed as clutter)
  const OFFLINE_LOOKUP = {
    '02459': { label: 'Newton Centre, MA', lat: 42.3293, lon: -71.1924 },
    '02116': { label: 'Boston, MA',        lat: 42.3601, lon: -71.0589 },
    '02138': { label: 'Cambridge, MA',     lat: 42.3736, lon: -71.1097 },
    '01608': { label: 'Worcester, MA',     lat: 42.2626, lon: -71.8023 },
    '04101': { label: 'Portland, ME',      lat: 43.6591, lon: -70.2568 },
    '06103': { label: 'Hartford, CT',      lat: 41.7658, lon: -72.6734 },
    '05401': { label: 'Burlington, VT',    lat: 44.4759, lon: -73.2121 },
    '10001': { label: 'New York, NY',      lat: 40.7506, lon: -73.9972 },
    '19103': { label: 'Philadelphia, PA',  lat: 39.9526, lon: -75.1652 },
    '15222': { label: 'Pittsburgh, PA',    lat: 40.4406, lon: -79.9959 }
  };

  let RESTRICTED_DATES = new Set([
    '2026-11-27',
    '2026-12-25',
    '2026-12-28',
    '2026-12-29',
    '2026-12-30',
    '2026-12-31',
    '2027-01-18',
    '2027-02-15'
  ]);
  let RESTRICTED_DOW = new Set(['Sat', 'Sun']);
  let WEEKEND_RESTRICTED_ALL = true;
  let RESTRICTED_SLUGS = new Set(['stowe', 'okemo', 'mount-snow', 'mount-sunapee', 'hunter']);

  const PRIORITY_MODES = [
    {
      id: 'closer',
      label: 'Closer',
      desc: 'Prioritizes shorter drives (< 2 hrs) · Drive 50% · Terrain 20% · Snow 15% · Wind 15%',
      weights: { terrain: 0.20, snow: 0.15, wind: 0.15, drive: 0.50 }
    },
    {
      id: 'balanced',
      label: 'Balanced',
      desc: 'Terrain 30% · Snow 28% · Wind 20% · Drive 22%',
      weights: { terrain: 0.30, snow: 0.28, wind: 0.20, drive: 0.22 }
    },
    {
      id: 'chase',
      label: 'Chase Snow',
      desc: 'Favors fresh snow, relaxes drive penalty · Snow 48% · Terrain 22% · Wind 18% · Drive 12%',
      weights: { terrain: 0.22, snow: 0.48, wind: 0.18, drive: 0.12 }
    }
  ];

  const PREVIEW_MODES = [
    { id: 'auto',  label: 'Live Data' },
    { id: 'pre',   label: 'Pre-Season (Nov)' },
    { id: 'off',   label: 'Off-Season (>48h)' },
    { id: 'stale', label: 'Stale Resort Test' }
  ];

  /* =========================================================================
     2. APPLICATION STATE & SINGLE LOCALSTORAGE KEY (skiweek_prefs)
     ========================================================================= */
  const DEFAULT_PREFS = {
    theme: 'dark',
    originLabel: 'Newton Centre, MA',
    originLat: 42.3293,
    originLon: -71.1924,
    originSource: 'default', // 'default' | 'geo' | 'manual'
    maxDriveHrs: 2.5,
    priority: 'balanced',
    viewMode: 'list',
    passShading: 'midweek',
    driveCache: {}
  };

  let DAYS = [];
  let RESORTS = [];
  let DATA_META = {
    generatedAt: null,
    isArchiveAge: false,
    allClosedLive: false,
    weatherSource: 'conditions',
    weatherRefreshedAt: null
  };

  const state = {
    ...DEFAULT_PREFS,
    driveCache: {},
    dayIdx: 0,
    expandedSlug: null,
    outsideOpen: false,
    previewMode: 'auto',
    popoverOpen: false,
    locating: false,
    osrmInFlight: null,
    loadError: null
  };

  function loadPrefs() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.theme === 'light' || parsed.theme === 'dark') state.theme = parsed.theme;
      if (typeof parsed.originLabel === 'string' && parsed.originLabel.trim()) state.originLabel = parsed.originLabel;
      if (typeof parsed.originLat === 'number' && !isNaN(parsed.originLat)) state.originLat = parsed.originLat;
      if (typeof parsed.originLon === 'number' && !isNaN(parsed.originLon)) state.originLon = parsed.originLon;
      if (['default', 'geo', 'manual'].includes(parsed.originSource)) state.originSource = parsed.originSource;
      if (typeof parsed.maxDriveHrs === 'number' && parsed.maxDriveHrs >= 1.5 && parsed.maxDriveHrs <= 6.0) {
        state.maxDriveHrs = parsed.maxDriveHrs;
      }
      if (['closer', 'balanced', 'chase'].includes(parsed.priority)) state.priority = parsed.priority;
      if (['list', 'matrix'].includes(parsed.viewMode)) state.viewMode = parsed.viewMode;
      if (['midweek', 'none'].includes(parsed.passShading)) state.passShading = parsed.passShading;
      if (parsed.driveCache && typeof parsed.driveCache === 'object') state.driveCache = parsed.driveCache;
    } catch (e) {
      // Ignore storage errors in restricted environments
    }
  }

  function savePrefs() {
    try {
      const keys = Object.keys(state.driveCache || {});
      if (keys.length > 8) {
        const trimmed = {};
        keys.slice(-8).forEach((k) => { trimmed[k] = state.driveCache[k]; });
        state.driveCache = trimmed;
      }
      const payload = {
        theme: state.theme,
        originLabel: state.originLabel,
        originLat: state.originLat,
        originLon: state.originLon,
        originSource: state.originSource,
        maxDriveHrs: state.maxDriveHrs,
        priority: state.priority,
        viewMode: state.viewMode,
        passShading: state.passShading,
        driveCache: state.driveCache
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {
      // Ignore storage errors
    }
  }

  /* =========================================================================
     3. UTILITIES: DATE, DISTANCE, OSRM ROUTING, GEOLOCATION, WET-BULB
     ========================================================================= */
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function buildDayObjects(isoDates) {
    const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const mos = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return isoDates.slice(0, 7).map((iso, i) => {
      const [y, m, day] = iso.split('-').map(Number);
      const dt = new Date(y, m - 1, day);
      const dow = dows[dt.getDay()];
      return {
        idx: i,
        iso,
        dow,
        shortDate: m + '/' + day,
        monthDay: mos[m - 1] + ' ' + day,
        full: dow + ', ' + mos[m - 1] + ' ' + day
      };
    });
  }

  function originKey(lat, lon) {
    return 'v3:' + Number(lat).toFixed(3) + ',' + Number(lon).toFixed(3);
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    const R = 3958.8;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(lat2 - lat1);
    const dLon = rad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function getDriveInfo(resort) {
    const oKey = originKey(state.originLat, state.originLon);
    const cached = state.driveCache && state.driveCache[oKey];
    if (cached && typeof cached[resort.slug] === 'number' && cached[resort.slug] > 0) {
      return { minutes: Math.round(cached[resort.slug]), source: 'osrm' };
    }

    if (
      Math.abs(state.originLat - NEWTON_COORDS.lat) < 0.002 &&
      Math.abs(state.originLon - NEWTON_COORDS.lon) < 0.002
    ) {
      return { minutes: resort.newtonDriveMin, source: 'baseline' };
    }
    const straightMi = haversineMiles(state.originLat, state.originLon, resort.lat, resort.lon);
    const estRoadMi = straightMi * 1.24;
    const estMin = Math.max(12, Math.round((estRoadMi / 54) * 60 + 6));
    return { minutes: estMin, source: 'haversine' };
  }

  function getDriveMinutes(resort) {
    return getDriveInfo(resort).minutes;
  }

  async function ensureOsrmDriveTimes() {
    if (!RESORTS.length) return;
    const oKey = originKey(state.originLat, state.originLon);
    const existing = state.driveCache && state.driveCache[oKey];
    if (existing && RESORTS.every((r) => typeof existing[r.slug] === 'number')) {
      return;
    }
    if (state.osrmInFlight === oKey) return;
    state.osrmInFlight = oKey;

    const coords = [
      state.originLon + ',' + state.originLat,
      ...RESORTS.map((r) => r.lon + ',' + r.lat)
    ].join(';');
    const url =
      'https://router.project-osrm.org/table/v1/driving/' +
      coords +
      '?sources=0&annotations=duration,distance';

    let timer = null;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(url, controller ? { signal: controller.signal } : {});
      if (!res.ok) throw new Error('OSRM HTTP ' + res.status);
      const data = await res.json();
      const durRow = data && Array.isArray(data.durations) ? data.durations[0] : null;
      const distRow = data && Array.isArray(data.distances) ? data.distances[0] : null;
      if (!Array.isArray(durRow) || durRow.length < RESORTS.length + 1) {
        throw new Error('Unexpected OSRM durations');
      }
      const entry = {};
      RESORTS.forEach((r, idx) => {
        const sec = durRow[idx + 1];
        const meters = Array.isArray(distRow) ? distRow[idx + 1] : null;
        if (typeof sec === 'number' && sec > 0) {
          const rawMin = sec / 60;
          if (typeof meters === 'number' && meters > 0) {
            const roadMiles = meters / 1609.344;
            const highwayEstMin = (roadMiles / 58) * 60 + 5;
            entry[r.slug] = Math.max(10, Math.round(Math.min(rawMin * 0.78, highwayEstMin)));
          } else {
            entry[r.slug] = Math.max(10, Math.round(rawMin * 0.8));
          }
        }
      });
      if (Object.keys(entry).length === RESORTS.length) {
        state.driveCache[oKey] = entry;
        savePrefs();
        render();
      }
    } catch (err) {
      // Haversine fallback already active — stay silent
    } finally {
      if (timer) clearTimeout(timer);
      if (state.osrmInFlight === oKey) state.osrmInFlight = null;
    }
  }

  async function reverseGeocode(lat, lon) {
    let timer = null;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) timer = setTimeout(() => controller.abort(), 4500);
      const url =
        'https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=' +
        encodeURIComponent(lat) +
        '&longitude=' +
        encodeURIComponent(lon) +
        '&localityLanguage=en';
      const res = await fetch(url, controller ? { signal: controller.signal } : {});
      if (!res.ok) throw new Error('Reverse geocode HTTP ' + res.status);
      const data = await res.json();
      const city = data.city || data.locality || '';
      const subCode = typeof data.principalSubdivisionCode === 'string' && data.principalSubdivisionCode.includes('-')
        ? data.principalSubdivisionCode.split('-')[1]
        : (data.principalSubdivision || '');
      if (city && subCode) return city + ', ' + subCode;
      if (city) return city;
    } catch (e) {
      // Fall through to coordinate label
    } finally {
      if (timer) clearTimeout(timer);
    }
    return lat.toFixed(2) + '°, ' + lon.toFixed(2) + '°';
  }

  function updateGeoButtonsUI() {
    const geoBtn = document.getElementById('geo-btn');
    const geoIcon = document.getElementById('geo-icon');
    const popGeoLbl = document.getElementById('pop-geo-label');
    if (geoBtn) {
      geoBtn.classList.toggle('locating', state.locating);
      geoBtn.classList.toggle('active-geo', state.originSource === 'geo');
    }
    if (geoIcon) {
      geoIcon.classList.toggle('spin', state.locating);
    }
    if (popGeoLbl) {
      popGeoLbl.textContent = state.locating ? 'Locating…' : 'Use my current location';
    }
  }

  function requestBrowserLocation(silent) {
    if (!navigator.geolocation) {
      if (!silent) showToast('Browser location is not available — type a city or ZIP.');
      return;
    }
    if (state.locating) return;
    state.locating = true;
    updateGeoButtonsUI();

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const label = await reverseGeocode(lat, lon);
        state.originLat = lat;
        state.originLon = lon;
        state.originLabel = label;
        state.originSource = 'geo';
        state.locating = false;
        closePopover();
        savePrefs();
        updateGeoButtonsUI();
        render();
        ensureOsrmDriveTimes();
        if (!silent) showToast('Location set to ' + label);
      },
      (err) => {
        state.locating = false;
        updateGeoButtonsUI();
        if (!silent) {
          if (err && err.code === 1) {
            showToast('Location permission denied — type a city or ZIP instead.');
          } else {
            showToast('Could not detect location — type a city or ZIP instead.');
          }
        }
      },
      { enableHighAccuracy: false, timeout: 6500, maximumAge: 600000 }
    );
  }

  function fmtMins(m) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h === 0) return rem + 'm';
    return rem === 0 ? h + 'h' : h + 'h ' + rem + 'm';
  }

  function fmtTimestampShort(iso) {
    if (!iso) return 'Unknown';
    const dt = new Date(iso);
    if (isNaN(dt.getTime())) return iso;
    return dt.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  function calcWetBulbF(tempF, rh) {
    const T = (tempF - 32) * (5 / 9);
    const R = Math.max(5, Math.min(100, rh));
    const twC =
      T * Math.atan(0.151977 * Math.sqrt(R + 8.313659)) +
      Math.atan(T + R) -
      Math.atan(R - 1.676331) +
      0.00391838 * Math.pow(R, 1.5) * Math.atan(0.023101 * R) -
      4.686035;
    return (twC * 9) / 5 + 32;
  }

  function isPeakRestricted(resortSlug, dayIdx) {
    const d = DAYS[dayIdx];
    if (!d) return false;
    if (RESTRICTED_DOW.has(d.dow)) {
      return WEEKEND_RESTRICTED_ALL || RESTRICTED_SLUGS.has(resortSlug);
    }
    return RESTRICTED_SLUGS.has(resortSlug) && RESTRICTED_DATES.has(d.iso);
  }

  function isPeakDayAny(dayIdx) {
    const d = DAYS[dayIdx];
    return Boolean(d && (RESTRICTED_DATES.has(d.iso) || RESTRICTED_DOW.has(d.dow)));
  }

  function getEffectiveSeasonMode() {
    if (state.previewMode === 'pre') return 'pre';
    if (state.previewMode === 'off') return 'off';
    if (DATA_META.isArchiveAge) return 'off';
    if (DATA_META.allClosedLive) return 'pre';
    return 'mid';
  }

  /* =========================================================================
     4. VIEWPORT-CLAMPED POPOVER POSITIONING
     ========================================================================= */
  function positionPopover() {
    const pop = document.getElementById('origin-popover');
    const trigger = document.getElementById('origin-trigger');
    if (!pop || !trigger || !state.popoverOpen) return;

    const margin = 12;
    const rect = trigger.getBoundingClientRect();
    const popWidth = Math.min(276, window.innerWidth - margin * 2);
    pop.style.width = popWidth + 'px';

    // Measure height after ensuring display:block
    const popHeight = pop.offsetHeight || 150;

    let left = rect.right - popWidth;
    if (left < margin) left = margin;
    if (left + popWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popWidth - margin);
    }

    let top = rect.bottom + 8;
    if (top + popHeight > window.innerHeight - margin) {
      const above = rect.top - popHeight - 8;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - popHeight - margin);
    }

    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function openPopover() {
    const pop = document.getElementById('origin-popover');
    const trigger = document.getElementById('origin-trigger');
    const input = document.getElementById('origin-input');
    if (!pop || !trigger) return;
    state.popoverOpen = true;
    pop.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    positionPopover();
    if (input) input.focus();
  }

  function closePopover() {
    const pop = document.getElementById('origin-popover');
    const trigger = document.getElementById('origin-trigger');
    if (!pop || !trigger) return;
    state.popoverOpen = false;
    pop.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
  }

  /* =========================================================================
     5. DATA LOADING (./data/conditions.json)
     ========================================================================= */
  function hydrateFromConditions(doc) {
    if (!doc || !Array.isArray(doc.resorts) || !doc.resorts.length) {
      throw new Error('Invalid conditions.json structure');
    }

    const pr = doc.pass_restrictions && doc.pass_restrictions.epic_northeast_midweek_2026_27;
    if (pr) {
      if (Array.isArray(pr.restricted_dates)) RESTRICTED_DATES = new Set(pr.restricted_dates);
      if (Array.isArray(pr.restricted_weekdays)) RESTRICTED_DOW = new Set(pr.restricted_weekdays);
      if (typeof pr.weekend_restricted_all === 'boolean') WEEKEND_RESTRICTED_ALL = pr.weekend_restricted_all;
      if (Array.isArray(pr.resorts)) RESTRICTED_SLUGS = new Set(pr.resorts);
    }

    const rawDays = Array.isArray(doc.days) && doc.days.length >= 7
      ? doc.days
      : (doc.resorts[0].forecast || []).map((f) => f.date);
    DAYS = buildDayObjects(rawDays);

    RESORTS = doc.resorts.map((r) => {
      const forecast = Array.isArray(r.forecast) ? r.forecast.slice(0, 7) : [];
      const dayTuples = forecast.map((f) => ({
        date: f.date,
        snow: Number(f.snowfall_in) || 0,
        rain: Number(f.rain_in) || 0,
        sumHi: Math.round(Number(f.summit_high_f) || 0),
        sumLo: Math.round(Number(f.summit_low_f) || 0),
        baseHi: Math.round(Number(f.base_high_f) || 0),
        baseLo: Math.round(Number(f.base_low_f) || 0),
        gusts: Math.round(Number(f.wind_gusts_mph) || 0),
        weatherCode: Number(f.weather_code) || 0,
        smHrs: Math.round(Number(f.snowmaking_hours) || 0),
        badges: Array.isArray(f.badges) ? f.badges : []
      }));

      return {
        slug: r.slug,
        name: r.name,
        state: r.state,
        region: r.region || 'Northeast',
        lat: Number(r.lat),
        lon: Number(r.lon),
        summitElevM: Number(r.summit_elevation_m) || 900,
        vert: Number(r.vertical_ft) || 1500,
        liveTrails: Number(r.trails_open) || 0,
        totalTrails: Number(r.trails_total) || 50,
        liveLifts: Number(r.lifts_open) || 0,
        totalLifts: Number(r.lifts_total) || 6,
        openStatus: r.open_status || (r.trails_open > 0 ? 'open' : 'closed'),
        newtonDriveMin: Number(r.newton_drive_min) || 120,
        domain: r.domain || '',
        webcamUrl: r.webcam_url || ('https://www.' + r.domain + '/the-mountain/mountain-conditions/mountain-cams.aspx'),
        terrainUrl: r.terrain_url || ('https://www.' + r.domain + '/the-mountain/mountain-conditions/terrain-and-lift-status.aspx'),
        keyLifts: Array.isArray(r.key_lifts) ? r.key_lifts : [],
        snowBaseIn: r.snow_base_in,
        snowSummitIn: r.snow_summit_in,
        snowmakingCap: Number(r.snowmaking_cap) || 8,
        terrainSource: r.terrain_source || 'vail',
        terrainUpdatedAt: r.terrain_updated_at || doc.generated_at,
        stale: Boolean(r.stale),
        staleReason: r.stale_reason || null,
        days: dayTuples
      };
    });

    const genMs = doc.generated_at ? Date.parse(doc.generated_at) : NaN;
    DATA_META.generatedAt = doc.generated_at || null;
    DATA_META.isArchiveAge = !isNaN(genMs) && (Date.now() - genMs > ARCHIVE_STALE_MS);
    DATA_META.allClosedLive = RESORTS.every((r) => r.liveTrails === 0);
    DATA_META.weatherSource = 'conditions';
    state.loadError = null;
  }

  async function loadConditionsJson() {
    try {
      const res = await fetch(CONDITIONS_URL, { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' loading data/conditions.json');
      const doc = await res.json();
      hydrateFromConditions(doc);
      updateWeatherPill(false);
      render();
      ensureOsrmDriveTimes();
      // Auto-detect browser location on first visit if user hasn't set a manual origin
      if (state.originSource === 'default') {
        requestBrowserLocation(true);
      }
    } catch (err) {
      state.loadError = err && err.message ? err.message : 'Unable to load ./data/conditions.json';
      updateWeatherPill(false);
      render();
    }
  }

  /* =========================================================================
     6. HEURISTIC EXPANSION & UNIFIED SCORING ENGINE
     ========================================================================= */
  function computeHeuristicProjection(resort, dayIdx) {
    const effMode = getEffectiveSeasonMode();
    const isPreSeason = effMode === 'pre';
    const baseLiveTrails = isPreSeason ? 0 : resort.liveTrails;
    const baseLiveLifts = isPreSeason ? 0 : resort.liveLifts;

    if (isPreSeason) {
      let cumSnow = 0;
      let cumSmHrs = 0;
      for (let i = 0; i < resort.days.length; i++) {
        cumSnow += resort.days[i].snow;
        cumSmHrs += resort.days[i].smHrs;
      }
      return {
        isClosed: true,
        isPreSeason: true,
        isProjection: dayIdx > 0,
        liveTrails: 0,
        liveLifts: 0,
        projectedTrails: 0,
        addedTrails: 0,
        projectedLifts: 0,
        cumSnow: Math.round(cumSnow * 10) / 10,
        cumSmHrs,
        opsFactor: 'Pre-Season Watch',
        confidence: 'Medium'
      };
    }

    const isClosedToday = resort.openStatus !== 'open' && baseLiveTrails === 0 && dayIdx === 0;
    if (isClosedToday) {
      return {
        isClosed: true,
        isPreSeason: false,
        isProjection: false,
        liveTrails: 0,
        liveLifts: 0,
        projectedTrails: 0,
        addedTrails: 0,
        projectedLifts: 0,
        cumSnow: resort.days[0] ? resort.days[0].snow : 0,
        cumSmHrs: resort.days[0] ? resort.days[0].smHrs : 0,
        opsFactor: 'Closed',
        confidence: 'High'
      };
    }

    if (dayIdx === 0) {
      return {
        isClosed: false,
        isPreSeason: false,
        isProjection: false,
        liveTrails: baseLiveTrails,
        liveLifts: baseLiveLifts,
        projectedTrails: baseLiveTrails,
        addedTrails: 0,
        projectedLifts: baseLiveLifts,
        cumSnow: resort.days[0] ? resort.days[0].snow : 0,
        cumSmHrs: resort.days[0] ? resort.days[0].smHrs : 0,
        opsFactor: 'Live Ops',
        confidence: 'High'
      };
    }

    let cumSnow = 0;
    let cumSmHrs = 0;
    for (let i = 0; i <= dayIdx && i < resort.days.length; i++) {
      cumSnow += resort.days[i].snow;
      cumSmHrs += resort.days[i].smHrs;
    }
    cumSnow = Math.round(cumSnow * 10) / 10;

    const dObj = DAYS[dayIdx];
    const isWkndOrHoliday = Boolean(dObj && (RESTRICTED_DATES.has(dObj.iso) || RESTRICTED_DOW.has(dObj.dow)));
    const opsMult = isWkndOrHoliday ? 1.12 : 1.0;

    if (baseLiveTrails === 0 && cumSmHrs < 16 && cumSnow < 2) {
      return {
        isClosed: true,
        isPreSeason: false,
        isProjection: true,
        liveTrails: 0,
        liveLifts: 0,
        projectedTrails: 0,
        addedTrails: 0,
        projectedLifts: 0,
        cumSnow,
        cumSmHrs,
        opsFactor: 'Closed',
        confidence: 'Medium'
      };
    }

    const startTrails = baseLiveTrails === 0 ? 4 : baseLiveTrails;
    const smGain = (cumSmHrs / 20) * (resort.snowmakingCap * 0.35);
    const snowGain = cumSnow * 0.52;
    const rawAdd = Math.round((smGain + snowGain) * opsMult);

    const projectedTrails = Math.min(resort.totalTrails, startTrails + rawAdd);
    const addedTrails = Math.max(0, projectedTrails - baseLiveTrails);

    const startLifts = baseLiveLifts === 0 ? 1 : baseLiveLifts;
    const liftGain = Math.floor(addedTrails / 8) + (isWkndOrHoliday && addedTrails >= 3 ? 1 : 0);
    const projectedLifts = Math.min(resort.totalLifts, startLifts + liftGain);

    let confidence = 'Medium';
    if (dayIdx <= 2) confidence = 'High';
    else if (dayIdx >= 5) confidence = 'Low';

    return {
      isClosed: false,
      isPreSeason: false,
      isProjection: true,
      liveTrails: baseLiveTrails,
      liveLifts: baseLiveLifts,
      projectedTrails,
      addedTrails,
      projectedLifts,
      cumSnow,
      cumSmHrs,
      opsFactor: isWkndOrHoliday ? 'Holiday/Wknd (+12%)' : 'Midweek (1.0×)',
      confidence
    };
  }

  function evaluateResortDay(resort, dayIdx) {
    const proj = computeHeuristicProjection(resort, dayIdx);
    const driveInfo = getDriveInfo(resort);
    const driveMin = driveInfo.minutes;
    const d = resort.days[dayIdx] || {
      snow: 0, rain: 0, sumHi: 30, sumLo: 20, baseHi: 34, baseLo: 23, gusts: 15, smHrs: 0, badges: []
    };
    const prev = dayIdx > 0 ? resort.days[dayIdx - 1] : null;
    const isStale = resort.stale || (state.previewMode === 'stale' && resort.slug === 'wildcat');
    const staleReason = resort.staleReason || (isStale ? 'Simulated timeout / Akamai block; retaining prior live terrain counts.' : null);
    const peakRestricted = state.passShading === 'midweek' && isPeakRestricted(resort.slug, dayIdx);

    if (proj.isPreSeason) {
      const smScore = Math.min(100, Math.round((proj.cumSmHrs / 130) * 75 + (proj.cumSnow / 18) * 25));
      return {
        resort, dayIdx, proj, driveMin, driveSource: driveInfo.source,
        snow: d.snow, rain: d.rain, sumHi: d.sumHi, sumLo: d.sumLo,
        baseHi: d.baseHi, baseLo: d.baseLo, gusts: d.gusts, smHrs: d.smHrs,
        score: smScore,
        sub: {
          terrain: 0,
          snow: Math.min(100, Math.round(proj.cumSnow * 6)),
          wind: 80,
          drive: Math.max(15, Math.round(125 - driveMin * 0.4))
        },
        badges: [{ cls: 'b-snow', text: proj.cumSmHrs + 'h Snowmaking' }],
        isStale, staleReason, peakRestricted
      };
    }

    if (proj.isClosed) {
      const closedBadges = [];
      if (isStale) closedBadges.push({ cls: 'b-stale', text: 'STALE' });
      closedBadges.push({ cls: 'b-peak', text: 'Closed' });
      return {
        resort, dayIdx, proj, driveMin, driveSource: driveInfo.source,
        snow: d.snow, rain: d.rain, sumHi: d.sumHi, sumLo: d.sumLo,
        baseHi: d.baseHi, baseLo: d.baseLo, gusts: d.gusts, smHrs: d.smHrs,
        score: 0,
        sub: { terrain: 0, snow: 0, wind: 0, drive: 0 },
        badges: closedBadges,
        isStale, staleReason, peakRestricted
      };
    }

    // 1. Terrain (0-100)
    const countPts = Math.min(1, proj.projectedTrails / 62) * 52;
    const pctPts = resort.totalTrails > 0 ? (proj.projectedTrails / resort.totalTrails) * 23 : 0;
    const vertPts = Math.min(1, resort.vert / 2360) * 25;
    const terrainScore = Math.round(Math.min(100, countPts + pctPts + vertPts));

    // 2. Snow & Surface (0-100)
    const prevSnow = prev ? prev.snow : 0;
    const badgeNames = new Set(d.badges || []);
    const isMix = d.rain >= 0.15 || badgeNames.has('Rain/Mix');
    const isRefreeze = !isMix && (
      badgeNames.has('Refreeze') ||
      (prev !== null && (prev.rain >= 0.15 || prev.sumHi >= 37) && d.sumLo <= 26 && d.snow < 2.0)
    );

    let snowScore = 54 + Math.min(34, d.snow * 5.0) + Math.min(12, prevSnow * 2.0);
    if (isMix) snowScore -= 18;
    if (isRefreeze) snowScore -= 10;
    if (!isMix && d.sumHi <= 28 && d.gusts <= 26) snowScore += 8;
    snowScore = Math.round(Math.max(15, Math.min(100, snowScore)));

    // 3. Wind Comfort (0-100)
    let windScore = 96;
    if (d.gusts >= 50) windScore = 18;
    else if (d.gusts >= 40) windScore = 36;
    else if (d.gusts >= 38) windScore = 46;
    else if (d.gusts >= 32) windScore = 66;
    else if (d.gusts >= 25) windScore = 82;

    // 4. Drive Efficiency (0-100)
    const driveScore = Math.round(Math.max(12, Math.min(100, 128 - driveMin * 0.42)));

    const mode = PRIORITY_MODES.find((m) => m.id === state.priority) || PRIORITY_MODES[1];
    const w = mode.weights;
    const score = Math.round(
      Math.max(10, Math.min(99, terrainScore * w.terrain + snowScore * w.snow + windScore * w.wind + driveScore * w.drive))
    );

    const badges = [];
    if (isStale) badges.push({ cls: 'b-stale', text: 'STALE' });
    if (d.gusts >= 38 || badgeNames.has('Wind Risk')) badges.push({ cls: 'b-wind', text: 'Wind Risk' });
    if (d.snow >= 3.0 || badgeNames.has('Fresh Snow')) badges.push({ cls: 'b-snow', text: 'Fresh Snow' });
    if (isMix) badges.push({ cls: 'b-rain', text: 'Rain/Mix' });
    else if (isRefreeze) badges.push({ cls: 'b-refreeze', text: 'Refreeze' });
    if (peakRestricted) {
      const dObj = DAYS[dayIdx];
      badges.push({ cls: 'b-peak', text: dObj && RESTRICTED_DOW.has(dObj.dow) ? 'Wknd' : 'Peak' });
    }

    return {
      resort, dayIdx, proj, driveMin, driveSource: driveInfo.source,
      snow: d.snow, rain: d.rain, sumHi: d.sumHi, sumLo: d.sumLo,
      baseHi: d.baseHi, baseLo: d.baseLo, gusts: d.gusts, smHrs: d.smHrs,
      score,
      sub: { terrain: terrainScore, snow: snowScore, wind: windScore, drive: driveScore },
      badges: badges.slice(0, 4),
      isStale, staleReason, peakRestricted
    };
  }

  /* =========================================================================
     7. LIVE OPEN-METEO REFRESH (CLIENT-SIDE OPTIONAL OVERLAY)
     ========================================================================= */
  function updateWeatherPill(loading) {
    const dot = document.getElementById('status-dot');
    const txt = document.getElementById('status-text');
    const icon = document.getElementById('refresh-icon');
    const pill = document.getElementById('status-pill');
    if (!dot || !txt || !icon || !pill) return;

    if (loading) {
      dot.className = 'dot dot-cyan';
      txt.textContent = 'Refreshing…';
      icon.classList.add('spin');
      return;
    }
    icon.classList.remove('spin');

    if (state.loadError) {
      dot.className = 'dot dot-amber';
      txt.textContent = 'Data Error';
      pill.title = state.loadError;
      return;
    }

    if (DATA_META.weatherSource === 'live_client') {
      dot.className = 'dot dot-emerald';
      txt.textContent = 'Live · ' + (DATA_META.weatherRefreshedAt || 'Now');
      pill.title = 'Live Open-Meteo summit forecast refreshed in browser at ' + DATA_META.weatherRefreshedAt;
    } else if (getEffectiveSeasonMode() === 'off') {
      dot.className = 'dot dot-amber';
      txt.textContent = 'Archive · ' + fmtTimestampShort(DATA_META.generatedAt);
      pill.title = 'Conditions snapshot is over 48 hours old (Archive Mode)';
    } else {
      dot.className = 'dot dot-emerald';
      txt.textContent = 'Updated · ' + fmtTimestampShort(DATA_META.generatedAt);
      pill.title = 'Loaded from ./data/conditions.json generated at ' + DATA_META.generatedAt;
    }
  }

  async function refreshOpenMeteo() {
    if (!RESORTS.length) {
      await loadConditionsJson();
      return;
    }
    updateWeatherPill(true);
    let timer = null;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) timer = setTimeout(() => controller.abort(), 10000);

      const params = new URLSearchParams({
        latitude: RESORTS.map((r) => r.lat).join(','),
        longitude: RESORTS.map((r) => r.lon).join(','),
        elevation: RESORTS.map((r) => r.summitElevM).join(','),
        past_days: '1',
        forecast_days: '7',
        daily: 'snowfall_sum,rain_sum,temperature_2m_max,temperature_2m_min,wind_gusts_10m_max,weather_code',
        hourly: 'temperature_2m,relative_humidity_2m',
        temperature_unit: 'fahrenheit',
        wind_speed_unit: 'mph',
        precipitation_unit: 'inch',
        timezone: 'America/New_York'
      });

      const res = await fetch(
        'https://api.open-meteo.com/v1/forecast?' + params.toString(),
        controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' }
      );
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!Array.isArray(data) || data.length !== RESORTS.length) {
        throw new Error('Unexpected response shape');
      }

      data.forEach((entry, idx) => {
        const r = RESORTS[idx];
        const d = entry.daily;
        const h = entry.hourly;
        const snowUnit = String((entry.daily_units && entry.daily_units.snowfall_sum) || 'inch').toLowerCase();
        const snowFactor = snowUnit.includes('cm') ? 1 / 2.54 : 1;
        const lapseHi = Math.max(2, Math.round((r.vert / 1000) * 3.2));
        const lapseLo = Math.max(1, Math.round((r.vert / 1000) * 2.4));

        const totalSlots = d.time.length;
        const startIdx = totalSlots >= 8 ? 1 : 0;
        const allDays = [];
        for (let i = 0; i < totalSlots; i++) {
          const snow = Math.round(((Number(d.snowfall_sum[i]) || 0) * snowFactor) * 10) / 10;
          const rain = Math.round((Number(d.rain_sum[i]) || 0) * 100) / 100;
          const sumHi = Math.round(Number(d.temperature_2m_max[i]) || 0);
          const sumLo = Math.round(Number(d.temperature_2m_min[i]) || 0);
          const gusts = Math.round(Number(d.wind_gusts_10m_max[i]) || 0);
          let smHrs = 0;
          for (let hr = 0; hr < 24; hr++) {
            const k = i * 24 + hr;
            if (h.temperature_2m[k] != null && h.relative_humidity_2m[k] != null) {
              if (calcWetBulbF(Number(h.temperature_2m[k]), Number(h.relative_humidity_2m[k])) < 27.5) {
                smHrs++;
              }
            }
          }
          allDays.push({
            date: d.time[i],
            snow,
            rain,
            sumHi,
            sumLo,
            baseHi: sumHi + lapseHi,
            baseLo: sumLo + lapseLo,
            gusts,
            weatherCode: Number(d.weather_code[i]) || 0,
            smHrs,
            badges: []
          });
        }

        const forecast7 = [];
        for (let i = startIdx; i < Math.min(startIdx + 7, allDays.length); i++) {
          const cur = allDays[i];
          const prev = i > 0 ? allDays[i - 1] : null;
          const b = [];
          if (cur.gusts >= 38) b.push('Wind Risk');
          if (cur.snow >= 3.0) b.push('Fresh Snow');
          if (cur.rain >= 0.15) b.push('Rain/Mix');
          else if (prev && (prev.rain >= 0.15 || prev.sumHi >= 37) && cur.sumLo <= 26 && cur.snow < 2.0) {
            b.push('Refreeze');
          }
          cur.badges = b;
          forecast7.push(cur);
        }
        r.days = forecast7;
      });

      if (RESORTS[0] && RESORTS[0].days.length >= 7) {
        DAYS = buildDayObjects(RESORTS[0].days.map((d) => d.date));
      }
      DATA_META.weatherSource = 'live_client';
      DATA_META.weatherRefreshedAt = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      updateWeatherPill(false);
      render();
      showToast('Live Open-Meteo summit forecast updated.');
    } catch (err) {
      updateWeatherPill(false);
      showToast('Could not reach Open-Meteo — keeping cached conditions.json.');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* =========================================================================
     8. RENDERING HELPERS
     ========================================================================= */
  function scoreClass(score, isClosed) {
    if (isClosed) return 'sc-off';
    if (score >= 76) return 'sc-high';
    if (score >= 58) return 'sc-mid';
    return 'sc-low';
  }

  function matrixCellClass(score, isClosed) {
    if (isClosed) return 'mc-off';
    if (score >= 76) return 'mc-high';
    if (score >= 58) return 'mc-mid';
    return 'mc-low';
  }

  function renderSeasonBanner() {
    const el = document.getElementById('season-banner');
    if (!el) return;
    const eff = getEffectiveSeasonMode();
    if (eff === 'pre') {
      el.className = 'season-banner show preseason';
      el.innerHTML =
        '<span><strong>Pre-Season Snowmaking Watch (Nov)</strong> — All resorts report 0 open trails. Ranking by 7-day cumulative wet-bulb snowmaking hours (&lt; 27.5°F) + natural snow.</span>';
    } else if (eff === 'off') {
      const ts = DATA_META.generatedAt ? fmtTimestampShort(DATA_META.generatedAt) : 'Apr 30';
      el.className = 'season-banner show offseason';
      el.innerHTML =
        '<span><strong>Off-Season — Archive Mode</strong> (Last updated ' + escapeHtml(ts) + ' · Auto-resumes Nov 1). Showing archived season snapshot.</span>';
    } else {
      el.className = 'season-banner';
      el.innerHTML = '';
    }
  }

  function computeWeekCandidates() {
    const maxMin = Math.round(state.maxDriveHrs * 60);
    const allCandidates = [];
    for (let d = 0; d < DAYS.length; d++) {
      for (let i = 0; i < RESORTS.length; i++) {
        const ev = evaluateResortDay(RESORTS[i], d);
        if (ev.driveMin <= maxMin && (!ev.proj.isClosed || ev.proj.isPreSeason)) {
          allCandidates.push(ev);
        }
      }
    }
    allCandidates.sort((a, b) => b.score - a.score);
    return { maxMin, allCandidates };
  }

  function renderWeekRibbon(bestWeek) {
    const strip = document.getElementById('day-strip');
    const rangeLbl = document.getElementById('week-ribbon-range');
    if (!strip || !DAYS.length) return;

    const maxMin = Math.round(state.maxDriveHrs * 60);
    const inRangeResorts = RESORTS.filter((r) => getDriveMinutes(r) <= maxMin);
    const wxPool = inRangeResorts.length > 0 ? inRangeResorts : RESORTS;

    if (rangeLbl) {
      rangeLbl.textContent =
        DAYS[0].monthDay + ' – ' + DAYS[DAYS.length - 1].monthDay +
        ' · ' + inRangeResorts.length + ' of ' + RESORTS.length + ' resorts within ' + fmtMins(maxMin);
    }

    const bestDayIdx = bestWeek ? bestWeek.dayIdx : -1;

    strip.innerHTML = DAYS.map((d) => {
      const active = d.idx === state.dayIdx ? ' active' : '';
      const maxSnow = Math.max(0, ...wxPool.map((r) => (r.days[d.idx] ? r.days[d.idx].snow : 0)));
      const maxRain = Math.max(0, ...wxPool.map((r) => (r.days[d.idx] ? r.days[d.idx].rain : 0)));

      let wxHTML = '<span class="wdot wdot-calm"></span><span>Dry</span>';
      if (maxSnow >= 1.5 && maxRain >= 0.15) {
        wxHTML = '<span class="wdot wdot-snow"></span><span class="day-wx-snow">' + maxSnow + '&quot;</span><span class="wdot wdot-rain"></span>';
      } else if (maxSnow >= 0.5) {
        wxHTML = '<span class="wdot wdot-snow"></span><span class="day-wx-snow">' + maxSnow + '&quot; snow</span>';
      } else if (maxRain >= 0.15) {
        wxHTML = '<span class="wdot wdot-rain"></span><span class="day-wx-rain">Rain/Mix</span>';
      }

      const peakDot = (state.passShading === 'midweek' && isPeakDayAny(d.idx))
        ? '<span class="peak-corner" title="Epic NE Midweek Restricted Date"></span>'
        : '';

      const kickerLabel = d.idx === 0 ? 'Today' : d.dow;
      const bestBadge = d.idx === bestDayIdx ? '<span class="day-best-tag">Best</span>' : '';

      return (
        '<button type="button" class="day-pill' + active + '" data-day="' + d.idx + '">' +
          peakDot +
          '<span class="day-pill-kicker">' + escapeHtml(kickerLabel) + bestBadge + '</span>' +
          '<span class="day-pill-date tabular">' + escapeHtml(d.monthDay) + '</span>' +
          '<span class="day-pill-wx tabular">' + wxHTML + '</span>' +
        '</button>'
      );
    }).join('');
  }

  function renderHeroStrip(maxMin, allCandidates) {
    const host = document.getElementById('hero-strip');
    if (!host) return;
    if (!RESORTS.length || !DAYS.length) {
      host.innerHTML = '';
      return;
    }

    const todayList = RESORTS.map((r) => evaluateResortDay(r, state.dayIdx))
      .filter((x) => x.driveMin <= maxMin && (!x.proj.isClosed || x.proj.isPreSeason))
      .sort((a, b) => b.score - a.score);
    const bestToday = todayList[0] || null;
    const bestWeek = allCandidates[0] || null;
    const bestUnrestricted = (bestWeek && bestWeek.peakRestricted)
      ? allCandidates.find((c) => !c.peakRestricted)
      : null;

    const c1HTML = bestToday
      ? '<article class="hero-card" data-hero-jump="' + escapeHtml(bestToday.resort.slug) + '" data-hero-day="' + state.dayIdx + '">' +
          '<div class="hero-kicker"><strong>Best On ' + escapeHtml(DAYS[state.dayIdx].full) + '</strong><span>Within ' + fmtMins(maxMin) + '</span></div>' +
          '<div class="hero-main">' +
            '<div>' +
              '<div class="hero-name">' + escapeHtml(bestToday.resort.name) + ' <span class="res-state">' + escapeHtml(bestToday.resort.state) + '</span></div>' +
              '<div class="hero-meta tabular">' + fmtMins(bestToday.driveMin) + ' · ' + bestToday.snow + '&quot; snow · ' +
                (bestToday.proj.isPreSeason
                  ? bestToday.proj.cumSmHrs + 'h snowmaking'
                  : (bestToday.proj.isProjection ? '~' : '') + bestToday.proj.projectedTrails + '/' + bestToday.resort.totalTrails + ' trails · ' + (bestToday.proj.isProjection ? '~' : '') + bestToday.proj.projectedLifts + '/' + bestToday.resort.totalLifts + ' lifts') +
              '</div>' +
            '</div>' +
            '<div class="hero-score tabular ' + scoreClass(bestToday.score, false) + '">' + bestToday.score + '</div>' +
          '</div>' +
        '</article>'
      : '<article class="hero-card"><div class="hero-kicker"><strong>Best On ' + escapeHtml(DAYS[state.dayIdx].full) + '</strong></div><div class="hero-meta">No open resorts within ' + fmtMins(maxMin) + '. Increase Max Drive Time below.</div></article>';

    const c2HTML = bestWeek
      ? '<article class="hero-card" data-hero-jump="' + escapeHtml(bestWeek.resort.slug) + '" data-hero-day="' + bestWeek.dayIdx + '">' +
          '<div class="hero-kicker"><strong>Best Window This Week</strong><span>' + escapeHtml(DAYS[bestWeek.dayIdx].full) + '</span></div>' +
          '<div class="hero-main">' +
            '<div>' +
              '<div class="hero-name">' + escapeHtml(bestWeek.resort.name) + ' <span style="font-weight:600; color:var(--text-secondary); font-size:0.84rem;">on ' + escapeHtml(DAYS[bestWeek.dayIdx].dow + ' ' + DAYS[bestWeek.dayIdx].shortDate) + '</span></div>' +
              '<div class="hero-meta tabular">' + fmtMins(bestWeek.driveMin) + ' · ' + bestWeek.snow + '&quot; snow · ' + bestWeek.gusts + ' mph gusts</div>' +
            '</div>' +
            '<div class="hero-score tabular ' + scoreClass(bestWeek.score, false) + '">' + bestWeek.score + '</div>' +
          '</div>' +
          (bestUnrestricted
            ? '<div class="hero-alt"><span>Best unrestricted midweek:</span><button type="button" class="hero-alt-btn" data-hero-jump="' + escapeHtml(bestUnrestricted.resort.slug) + '" data-hero-day="' + bestUnrestricted.dayIdx + '">' + escapeHtml(bestUnrestricted.resort.name) + ' · ' + escapeHtml(DAYS[bestUnrestricted.dayIdx].dow + ' ' + DAYS[bestUnrestricted.dayIdx].shortDate) + ' (' + bestUnrestricted.score + ') &rarr;</button></div>'
            : '') +
        '</article>'
      : '<article class="hero-card"><div class="hero-kicker"><strong>Best Window This Week</strong></div><div class="hero-meta">Increase Max Drive Time to scan the 7-day window.</div></article>';

    host.innerHTML = c1HTML + c2HTML;
  }

  function renderControls() {
    const pSeg = document.getElementById('priority-seg');
    const pDesc = document.getElementById('priority-desc');
    if (pSeg) {
      pSeg.innerHTML = PRIORITY_MODES.map((m) =>
        '<button type="button" class="seg-btn' + (state.priority === m.id ? ' active' : '') + '" data-priority="' + m.id + '">' + m.label + '</button>'
      ).join('');
    }
    const activeMode = PRIORITY_MODES.find((m) => m.id === state.priority) || PRIORITY_MODES[1];
    if (pDesc) pDesc.textContent = activeMode.desc;

    const slider = document.getElementById('drive-slider');
    const readout = document.getElementById('drive-readout');
    if (slider) slider.value = String(state.maxDriveHrs);
    if (readout) readout.textContent = fmtMins(Math.round(state.maxDriveHrs * 60));

    const vSeg = document.getElementById('view-seg');
    if (vSeg) {
      vSeg.innerHTML =
        '<button type="button" class="seg-btn' + (state.viewMode === 'list' ? ' active' : '') + '" data-view="list">Ranked List</button>' +
        '<button type="button" class="seg-btn' + (state.viewMode === 'matrix' ? ' active' : '') + '" data-view="matrix">7-Day Matrix</button>';
    }

    const passSeg = document.getElementById('pass-seg');
    if (passSeg) {
      passSeg.innerHTML =
        '<button type="button" class="seg-btn' + (state.passShading === 'midweek' ? ' active' : '') + '" data-pass="midweek">NE Midweek</button>' +
        '<button type="button" class="seg-btn' + (state.passShading === 'none' ? ' active' : '') + '" data-pass="none">None</button>';
    }

    const legend = document.getElementById('inline-legend');
    if (legend) {
      legend.classList.toggle('show', state.dayIdx > 0 && state.viewMode === 'list' && getEffectiveSeasonMode() !== 'pre');
    }

    const pillLbl = document.getElementById('origin-label-pill');
    if (pillLbl) pillLbl.textContent = state.originLabel;
    updateGeoButtonsUI();

    const sBtns = document.getElementById('season-buttons');
    if (sBtns) {
      sBtns.innerHTML = PREVIEW_MODES.map((m) =>
        '<button type="button" class="season-btn' + (state.previewMode === m.id ? ' active' : '') + '" data-season="' + m.id + '">' + m.label + '</button>'
      ).join('');
    }
  }

  function buildTerrainHTML(ev) {
    const { resort, proj } = ev;
    if (proj.isPreSeason) {
      return (
        '<div class="terrain-cell">' +
          '<div class="terrain-top"><span class="trails-label tabular">0 <span>/ ' + resort.totalTrails + ' trails</span></span><span class="tag-est">PRE</span></div>' +
          '<div class="bar-track"></div>' +
          '<div class="terrain-sub tabular">' + proj.cumSmHrs + 'h snowmaking · ' + proj.cumSnow + '&quot; 7d snow</div>' +
        '</div>'
      );
    }
    if (proj.isClosed) {
      return (
        '<div class="terrain-cell">' +
          '<div class="terrain-top"><span class="trails-label tabular">0 <span>/ ' + resort.totalTrails + ' trails (Closed)</span></span></div>' +
          '<div class="bar-track"></div>' +
          '<div class="terrain-sub tabular">0 / ' + resort.totalLifts + ' lifts</div>' +
        '</div>'
      );
    }

    const livePct = resort.totalTrails > 0 ? Math.round((proj.liveTrails / resort.totalTrails) * 100) : 0;
    if (!proj.isProjection) {
      return (
        '<div class="terrain-cell">' +
          '<div class="terrain-top"><span class="trails-label tabular">' + proj.liveTrails + ' <span>/ ' + resort.totalTrails + ' trails</span></span><span class="tag-live">LIVE</span></div>' +
          '<div class="bar-track"><div class="bar-live" style="width:' + livePct + '%"></div></div>' +
          '<div class="terrain-sub tabular">' + proj.liveLifts + ' / ' + resort.totalLifts + ' lifts</div>' +
        '</div>'
      );
    }

    const addPct = resort.totalTrails > 0
      ? Math.max(0, Math.min(100 - livePct, Math.round((proj.addedTrails / resort.totalTrails) * 100)))
      : 0;
    return (
      '<div class="terrain-cell">' +
        '<div class="terrain-top"><span class="trails-label tabular">~' + proj.projectedTrails + ' <span>/ ' + resort.totalTrails + ' trails</span></span><span class="tag-est">EST</span></div>' +
        '<div class="bar-track"><div class="bar-live" style="width:' + livePct + '%"></div><div class="bar-est" style="width:' + addPct + '%"></div></div>' +
        '<div class="terrain-sub tabular">Now: ' + proj.liveTrails + ' · <span class="est-plus">+' + proj.addedTrails + ' est.</span> · ~' + proj.projectedLifts + '/' + resort.totalLifts + ' lifts</div>' +
      '</div>'
    );
  }

  function buildSparklineSVG(resort, ev) {
    const maxSnow = Math.max(5, ...resort.days.map((d) => d.snow));
    const colW = 30;
    const totalW = colW * Math.max(1, DAYS.length);
    let svgParts = '';

    for (let i = 0; i < DAYS.length; i++) {
      const d = resort.days[i] || { snow: 0, rain: 0 };
      const x = i * colW;
      const isAct = i === state.dayIdx;
      const sH = d.snow > 0 ? Math.max(3, Math.round((d.snow / maxSnow) * 20)) : 0;
      const rH = d.rain >= 0.05 ? Math.max(3, Math.min(16, Math.round(d.rain * 38))) : 0;

      svgParts += '<g class="spark-hit" data-spark-day="' + i + '">';
      svgParts += '<title>' + escapeHtml(DAYS[i].full) + ': ' + d.snow + '" snow, ' + d.rain + '" rain</title>';
      svgParts += '<rect class="spark-bg" x="' + (x + 1) + '" y="0" width="' + (colW - 2) + '" height="36" rx="5" fill="' + (isAct ? 'var(--accent-soft)' : 'transparent') + '" stroke="' + (isAct ? 'var(--accent)' : 'none') + '" stroke-width="1"/>';

      if (sH > 0) {
        svgParts += '<rect x="' + (x + 8) + '" y="' + (24 - sH) + '" width="10" height="' + sH + '" rx="2" fill="var(--accent)"/>';
      } else {
        svgParts += '<rect x="' + (x + 8) + '" y="22" width="10" height="2" rx="1" fill="var(--border-strong)"/>';
      }
      if (rH > 0) {
        svgParts += '<rect x="' + (x + 19) + '" y="' + (24 - rH) + '" width="5" height="' + rH + '" rx="1.5" fill="var(--coral)"/>';
      }
      svgParts += '<text x="' + (x + colW / 2) + '" y="33" text-anchor="middle" font-size="8.5" font-weight="' + (isAct ? '800' : '600') + '" fill="' + (isAct ? 'var(--accent)' : 'var(--text-muted)') + '">' + escapeHtml(DAYS[i].dow.charAt(0)) + '</text>';
      svgParts += '</g>';
    }

    return (
      '<div class="spark-wrap">' +
        '<div class="spark-summary tabular">' +
          '<span><span class="spark-snow">' + ev.snow + '&quot;</span>' + (ev.rain > 0 ? ' <span class="spark-rain">+' + ev.rain + '&quot;r</span>' : '') + '</span>' +
          '<span class="' + (ev.gusts >= 38 ? 'spark-gust-hi' : '') + '">' + ev.gusts + ' mph</span>' +
        '</div>' +
        '<svg class="spark-svg" viewBox="0 0 ' + totalW + ' 36" preserveAspectRatio="none">' + svgParts + '</svg>' +
      '</div>'
    );
  }

  function buildDrawerSVG(resort) {
    const w = 315;
    const h = 76;
    const colW = w / Math.max(1, DAYS.length);
    const maxSnow = Math.max(5, ...resort.days.map((d) => d.snow));
    let parts = '';
    for (let i = 0; i < DAYS.length; i++) {
      const d = resort.days[i] || { snow: 0, rain: 0, smHrs: 0 };
      const x = i * colW;
      const act = i === state.dayIdx;
      const sH = d.snow > 0 ? Math.max(4, Math.round((d.snow / maxSnow) * 34)) : 0;
      const smH = d.smHrs > 0 ? Math.max(3, Math.round((d.smHrs / 24) * 34)) : 0;

      parts += '<rect x="' + (x + 2) + '" y="2" width="' + (colW - 4) + '" height="70" rx="5" fill="' + (act ? 'var(--accent-soft)' : 'transparent') + '"/>';
      if (smH > 0) {
        parts += '<rect x="' + (x + 23) + '" y="' + (52 - smH) + '" width="8" height="' + smH + '" rx="2" fill="var(--indigo)" opacity="0.75"/>';
      }
      if (sH > 0) {
        parts += '<rect x="' + (x + 11) + '" y="' + (52 - sH) + '" width="10" height="' + sH + '" rx="2" fill="var(--accent)"/>';
      }
      if (d.rain >= 0.05) {
        parts += '<circle cx="' + (x + 16) + '" cy="10" r="3" fill="var(--coral)"/>';
      }
      parts += '<text x="' + (x + colW / 2) + '" y="65" text-anchor="middle" font-size="9" font-weight="' + (act ? '800' : '600') + '" fill="' + (act ? 'var(--accent)' : 'var(--text-muted)') + '">' + escapeHtml(DAYS[i].dow) + '</text>';
    }
    return (
      '<svg width="100%" height="76" viewBox="0 0 ' + w + ' ' + h + '" style="display:block;">' +
        '<line x1="0" y1="52" x2="' + w + '" y2="52" stroke="var(--border-strong)" stroke-width="1"/>' +
        parts +
      '</svg>'
    );
  }

  function buildBriefingHTML(ev, forceOpen) {
    const { resort, proj, gusts, sumHi, sumLo, baseHi, baseLo, score, sub, isStale, staleReason } = ev;
    const windPct = Math.min(100, Math.round((gusts / 60) * 100));
    const windColor = gusts >= 40 ? 'var(--coral)' : (gusts >= 32 ? 'var(--amber)' : 'var(--emerald)');
    const mode = PRIORITY_MODES.find((m) => m.id === state.priority) || PRIORITY_MODES[1];
    const w = mode.weights;
    const confCls = proj.confidence === 'High' ? 'conf-high' : (proj.confidence === 'Low' ? 'conf-low' : 'conf-med');

    const liftsHTML = (resort.keyLifts || []).map((liftObj, idx) => {
      const name = typeof liftObj === 'string' ? liftObj : liftObj.name;
      const rawStatus = typeof liftObj === 'string' ? 'open' : (liftObj.status || 'open');
      const isHold = !proj.isClosed && (rawStatus === 'hold' || (idx === 0 && gusts >= 40));
      const isClosedLift = proj.isClosed || rawStatus === 'closed';
      const dotCls = isClosedLift ? 'var(--text-muted)' : (isHold ? 'var(--coral)' : 'var(--emerald)');
      const statusTxt = isClosedLift ? 'Closed' : (isHold ? 'Wind Hold Risk' : 'Open');
      return '<span class="lift-chip"><span class="dot" style="background:' + dotCls + ';"></span>' + escapeHtml(name) + ' <span style="color:var(--text-muted);">(' + statusTxt + ')</span></span>';
    }).join('');

    const depthText = (resort.snowBaseIn != null || resort.snowSummitIn != null)
      ? (resort.snowBaseIn != null && resort.snowSummitIn != null && resort.snowBaseIn !== resort.snowSummitIn
          ? resort.snowBaseIn + '–' + resort.snowSummitIn + '&quot; base'
          : (resort.snowSummitIn != null ? resort.snowSummitIn : resort.snowBaseIn) + '&quot; base')
      : null;

    const sourceLabel = resort.terrainSource === 'vail'
      ? 'Vail Live'
      : (resort.terrainSource === 'onthesnow' ? 'OnTheSnow Live' : 'Cached / Unavailable');

    return (
      '<div class="drawer' + (forceOpen ? ' force-open' : '') + '">' +
        (isStale
          ? '<div class="stale-alert">STALE DATA — ' + escapeHtml(staleReason || 'Last terrain scrape failed; retaining prior live counts.') + '</div>'
          : '') +
        '<div class="drawer-grid">' +
          '<div class="brief-card">' +
            '<div class="brief-head"><span>Morning Briefing · ' + escapeHtml(DAYS[ev.dayIdx].full) + '</span><span>' + escapeHtml(sourceLabel) + '</span></div>' +
            '<div class="stat-row tabular">' +
              '<div class="stat-box"><span class="stat-k">Summit (' + resort.summitElevM + 'm)</span><span class="stat-v">' + sumHi + '° / ' + sumLo + '°F</span></div>' +
              '<div class="stat-box"><span class="stat-k">Base Area</span><span class="stat-v">' + baseHi + '° / ' + baseLo + '°F</span></div>' +
            '</div>' +
            '<div class="wind-meter-wrap">' +
              '<div class="wind-meter-top tabular"><span>Summit Wind Gusts</span><span style="color:' + windColor + ';">' + gusts + ' mph</span></div>' +
              '<div class="wind-track"><div class="wind-fill" style="width:' + windPct + '%; background:' + windColor + ';"></div><div class="wind-marker" title="38 mph Wind Hold Threshold"></div></div>' +
              '<div class="wind-marker-lbl">38 mph Wind Hold Risk</div>' +
            '</div>' +
            '<div>' +
              '<div class="brief-head" style="margin-bottom:4px;"><span>7-Day Snow (Cyan) · Snowmaking Hrs (Indigo) · Rain (Dot)</span></div>' +
              buildDrawerSVG(resort) +
            '</div>' +
            '<div>' +
              '<div class="brief-head" style="margin-bottom:6px;"><span>Key Lifts</span></div>' +
              '<div class="lifts-list">' + liftsHTML + '</div>' +
            '</div>' +
            '<div class="drawer-footer-row">' +
              '<span class="tabular" style="color:var(--text-muted);">Vertical: ' + resort.vert.toLocaleString() + ' ft' + (depthText ? ' · ' + depthText : '') + '</span>' +
              '<span class="drawer-links">' +
                '<a href="' + escapeHtml(resort.terrainUrl) + '" target="_blank" rel="noopener noreferrer" style="font-weight:700;">Official Report</a>' +
                '<a href="' + escapeHtml(resort.webcamUrl) + '" target="_blank" rel="noopener noreferrer" style="font-weight:700;">Live Webcams &rarr;</a>' +
              '</span>' +
            '</div>' +
          '</div>' +

          '<div style="display:flex; flex-direction:column; gap:12px;">' +
            '<div class="brief-card">' +
              '<div class="brief-head"><span>Score Breakdown (' + mode.label + ')</span><span class="tabular">' + (proj.isClosed && !proj.isPreSeason ? 'Closed' : score + ' / 100') + '</span></div>' +
              '<div class="sbars tabular">' +
                '<div class="sbar-row"><span>Terrain (' + Math.round(w.terrain * 100) + '%)</span><div class="sbar-track"><div class="sbar-fill" style="width:' + sub.terrain + '%"></div></div><span>' + sub.terrain + '</span></div>' +
                '<div class="sbar-row"><span>Snow (' + Math.round(w.snow * 100) + '%)</span><div class="sbar-track"><div class="sbar-fill" style="width:' + sub.snow + '%"></div></div><span>' + sub.snow + '</span></div>' +
                '<div class="sbar-row"><span>Wind (' + Math.round(w.wind * 100) + '%)</span><div class="sbar-track"><div class="sbar-fill" style="width:' + sub.wind + '%"></div></div><span>' + sub.wind + '</span></div>' +
                '<div class="sbar-row"><span>Drive (' + Math.round(w.drive * 100) + '%)</span><div class="sbar-track"><div class="sbar-fill" style="width:' + sub.drive + '%"></div></div><span>' + sub.drive + '</span></div>' +
              '</div>' +
            '</div>' +

            '<div class="brief-card" style="flex:1;">' +
              '<div class="brief-head"><span>Terrain Expansion Heuristic</span><span class="conf-pill ' + confCls + '">' + proj.confidence + ' Conf</span></div>' +
              '<div class="stat-row tabular">' +
                '<div class="stat-box"><span class="stat-k">Live Baseline</span><span class="stat-v">' + proj.liveTrails + ' / ' + resort.totalTrails + ' trails</span></div>' +
                '<div class="stat-box"><span class="stat-k">Cum. Natural Snow</span><span class="stat-v">' + proj.cumSnow + '&quot;</span></div>' +
                '<div class="stat-box"><span class="stat-k">Wet-Bulb &lt;27.5°F</span><span class="stat-v">' + proj.cumSmHrs + ' hrs</span></div>' +
                '<div class="stat-box"><span class="stat-k">Ops Factor</span><span class="stat-v">' + escapeHtml(proj.opsFactor) + '</span></div>' +
              '</div>' +
              '<p style="margin:0; font-size:0.72rem; color:var(--text-secondary);">Day 0 shows live reported counts. Future trail &amp; lift counts are weather-based projections layered on top of today&rsquo;s live baseline.</p>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function buildResortRowHTML(ev, rankNum) {
    const { resort, proj, driveMin, driveSource, score, badges, peakRestricted } = ev;
    const expanded = state.expandedSlug === resort.slug;
    const badgesHTML = badges.map((b) => '<span class="badge ' + b.cls + '">' + escapeHtml(b.text) + '</span>').join('');
    const driveTitle = driveSource === 'osrm'
      ? 'Road driving time via OSRM'
      : 'Estimated drive time (Haversine fallback)';

    return (
      '<article class="resort-item' +
        (expanded ? ' expanded' : '') +
        (peakRestricted ? ' is-peak' : '') +
        (proj.isClosed && !proj.isPreSeason ? ' is-closed' : '') +
        '" data-slug="' + escapeHtml(resort.slug) + '">' +
        '<div class="resort-row grid-cols" data-toggle-row="' + escapeHtml(resort.slug) + '">' +
          '<div class="rank-cell">' +
            '<span class="rank-num tabular">#' + rankNum + '</span>' +
            '<div class="score-pill tabular ' + scoreClass(score, proj.isClosed && !proj.isPreSeason) + '">' + (proj.isClosed && !proj.isPreSeason ? '—' : score) + '</div>' +
          '</div>' +
          '<div>' +
            '<div class="res-title-row">' +
              '<span class="res-name">' + escapeHtml(resort.name) + '</span>' +
              '<span class="res-state">' + escapeHtml(resort.state) + '</span>' +
            '</div>' +
            '<div class="badges">' + badgesHTML + '</div>' +
          '</div>' +
          '<div class="drive-cell" title="' + driveTitle + '">' +
            '<span class="drive-val tabular">' + fmtMins(driveMin) + '</span>' +
            '<span class="drive-sub tabular">' + resort.vert.toLocaleString() + ' ft vert</span>' +
          '</div>' +
          buildTerrainHTML(ev) +
          buildSparklineSVG(resort, ev) +
          '<div class="chev-cell" aria-hidden="true">' +
            '<svg class="chev-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
          '</div>' +
        '</div>' +
        buildBriefingHTML(ev, false) +
      '</article>'
    );
  }

  function buildMatrixRowHTML(r, maxMin) {
    const dMin = getDriveMinutes(r);
    const overLimit = dMin > maxMin;
    const cells = DAYS.map((d) => {
      const ev = evaluateResortDay(r, d.idx);
      const isClosed = ev.proj.isClosed && !ev.proj.isPreSeason;
      const isSel = state.expandedSlug === r.slug && state.dayIdx === d.idx;
      const windIcon = ev.gusts >= 38 ? ' <span title="Wind Risk (' + ev.gusts + ' mph)" style="color:var(--amber);">~</span>' : '';
      return (
        '<td>' +
          '<button type="button" class="matrix-cell-btn ' +
            matrixCellClass(ev.score, isClosed) +
            (isSel ? ' selected' : '') +
            (ev.peakRestricted ? ' peak-cell' : '') +
            '" data-matrix-slug="' + escapeHtml(r.slug) + '" data-matrix-day="' + d.idx + '">' +
            '<span class="mc-score tabular">' + (isClosed ? 'Closed' : ev.score) + '</span>' +
            '<span class="mc-sub tabular">' + ev.snow + '&quot;' + windIcon + '</span>' +
          '</button>' +
        '</td>'
      );
    }).join('');

    return (
      '<tr style="' + (overLimit ? 'opacity:0.6;' : '') + '">' +
        '<td>' +
          '<div class="matrix-res-name">' + escapeHtml(r.name) + ' <span class="res-state">' + escapeHtml(r.state) + '</span></div>' +
          '<div class="matrix-res-sub tabular">' + fmtMins(dMin) + (overLimit ? ' · &gt; limit' : '') + '</div>' +
        '</td>' +
        cells +
      '</tr>'
    );
  }

  function renderMainView() {
    const host = document.getElementById('main-host');
    const outSec = document.getElementById('outside-section');
    const outLbl = document.getElementById('outside-label');
    const outList = document.getElementById('outside-list');
    const outChev = document.getElementById('outside-chev');
    const outBtn = document.getElementById('outside-btn');
    if (!host) return;

    if (state.loadError) {
      if (outSec) outSec.style.display = 'none';
      host.innerHTML =
        '<div class="board"><div class="empty-state">Unable to load <code>./data/conditions.json</code> (' +
        escapeHtml(state.loadError) +
        '). Run <code>uv run scripts/fetch_conditions.py</code> and serve over HTTP.</div></div>';
      return;
    }

    if (!RESORTS.length || !DAYS.length) {
      host.innerHTML = '<div class="board"><div class="empty-state">Loading live Epic Northeast ski conditions…</div></div>';
      return;
    }

    const maxMin = Math.round(state.maxDriveHrs * 60);

    if (state.viewMode === 'list') {
      const evals = RESORTS.map((r) => evaluateResortDay(r, state.dayIdx)).sort((a, b) => {
        const aOff = a.proj.isClosed && !a.proj.isPreSeason;
        const bOff = b.proj.isClosed && !b.proj.isPreSeason;
        if (aOff !== bOff) return aOff ? 1 : -1;
        return b.score - a.score;
      });

      const inside = evals.filter((x) => x.driveMin <= maxMin);
      const outside = evals.filter((x) => x.driveMin > maxMin);

      const rowsHTML = inside.length > 0
        ? inside.map((ev, i) => buildResortRowHTML(ev, i + 1)).join('')
        : '<div class="empty-state">No resorts within ' + fmtMins(maxMin) + ' of ' + escapeHtml(state.originLabel) + '. Increase the Max Drive Time slider above.</div>';

      host.innerHTML =
        '<div class="board">' +
          '<div class="board-head grid-cols">' +
            '<div style="text-align:center;">Rank</div>' +
            '<div>Resort &amp; Conditions</div>' +
            '<div>Drive</div>' +
            '<div>Trails &amp; Lifts</div>' +
            '<div>7-Day Snow / Rain</div>' +
            '<div></div>' +
          '</div>' +
          rowsHTML +
        '</div>';

      if (outSec && outLbl && outList && outChev && outBtn) {
        if (outside.length === 0) {
          outSec.style.display = 'none';
        } else {
          outSec.style.display = 'block';
          outLbl.textContent =
            'Outside Drive Limit (' + outside.length + ' resort' + (outside.length === 1 ? '' : 's') + ' > ' + fmtMins(maxMin) + ')';
          outList.innerHTML = outside.map((ev, i) => buildResortRowHTML(ev, inside.length + i + 1)).join('');
          outList.classList.toggle('hidden', !state.outsideOpen);
          outChev.style.transform = state.outsideOpen ? 'rotate(180deg)' : 'rotate(0deg)';
          outBtn.setAttribute('aria-expanded', state.outsideOpen ? 'true' : 'false');
        }
      }
      return;
    }

    // 7-Day Matrix (Heatmap Grid View)
    if (outSec) outSec.style.display = 'none';

    const sortedResorts = [...RESORTS].sort((a, b) => getDriveMinutes(a) - getDriveMinutes(b));
    const inMatrix = sortedResorts.filter((r) => getDriveMinutes(r) <= maxMin);
    const outMatrix = sortedResorts.filter((r) => getDriveMinutes(r) > maxMin);

    const headCols = DAYS.map((d) =>
      '<th class="' + (d.idx === state.dayIdx ? 'active-col' : '') + '">' + escapeHtml(d.dow) + '<br><span class="tabular" style="font-weight:600;">' + escapeHtml(d.shortDate) + '</span></th>'
    ).join('');

    let bodyRows = inMatrix.map((r) => buildMatrixRowHTML(r, maxMin)).join('');
    if (outMatrix.length > 0) {
      bodyRows +=
        '<tr class="matrix-divider-row"><td colspan="' + (DAYS.length + 1) + '">Outside Drive Limit (&gt; ' + fmtMins(maxMin) + ' · ' + outMatrix.length + ' resorts)</td></tr>' +
        outMatrix.map((r) => buildMatrixRowHTML(r, maxMin)).join('');
    }

    let briefingPanel = '';
    if (state.expandedSlug) {
      const rObj = RESORTS.find((r) => r.slug === state.expandedSlug);
      if (rObj) {
        const ev = evaluateResortDay(rObj, state.dayIdx);
        briefingPanel =
          '<div class="matrix-briefing-host">' +
            '<div class="matrix-briefing-bar">' +
              '<span>' + escapeHtml(rObj.name) + ' · ' + escapeHtml(DAYS[state.dayIdx].full) + '</span>' +
              '<button type="button" class="mini-action" data-close-matrix-brief="1">Close</button>' +
            '</div>' +
            buildBriefingHTML(ev, true) +
          '</div>';
      }
    }

    host.innerHTML =
      '<div class="matrix-wrap">' +
        '<table class="matrix-table">' +
          '<thead><tr><th>Resort &amp; Drive</th>' + headCols + '</tr></thead>' +
          '<tbody>' + bodyRows + '</tbody>' +
        '</table>' +
      '</div>' +
      briefingPanel;
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    const sun = document.getElementById('icon-sun');
    const moon = document.getElementById('icon-moon');
    if (sun && moon) {
      sun.style.display = state.theme === 'dark' ? 'block' : 'none';
      moon.style.display = state.theme === 'dark' ? 'none' : 'block';
    }
  }

  function render() {
    applyTheme();
    renderSeasonBanner();
    const { maxMin, allCandidates } = computeWeekCandidates();
    renderWeekRibbon(allCandidates[0] || null);
    renderHeroStrip(maxMin, allCandidates);
    renderControls();
    renderMainView();
    if (state.popoverOpen) positionPopover();
  }

  /* =========================================================================
     9. ORIGIN RESOLUTION (OFFLINE FALLBACK + LIVE ZIP / CITY GEOCODE)
     ========================================================================= */
  async function resolveOriginInput(raw) {
    const val = raw.trim();
    if (!val) return false;

    if (OFFLINE_LOOKUP[val]) {
      const hit = OFFLINE_LOOKUP[val];
      state.originLabel = hit.label;
      state.originLat = hit.lat;
      state.originLon = hit.lon;
      state.originSource = 'manual';
      return true;
    }

    const lower = val.toLowerCase();
    const offlineHit = Object.values(OFFLINE_LOOKUP).find((o) => o.label.toLowerCase().includes(lower));
    if (offlineHit) {
      state.originLabel = offlineHit.label;
      state.originLat = offlineHit.lat;
      state.originLon = offlineHit.lon;
      state.originSource = 'manual';
      return true;
    }

    if (/^\d{5}$/.test(val)) {
      try {
        const res = await fetch('https://api.zippopotam.us/us/' + val);
        if (res.ok) {
          const data = await res.json();
          const place = data.places && data.places[0];
          if (place) {
            state.originLabel = place['place name'] + ', ' + place['state abbreviation'];
            state.originLat = parseFloat(place.latitude);
            state.originLon = parseFloat(place.longitude);
            state.originSource = 'manual';
            return true;
          }
        }
      } catch (e) {
        // Fall through
      }
    }

    try {
      const res = await fetch(
        'https://geocoding-api.open-meteo.com/v1/search?name=' +
          encodeURIComponent(val) +
          '&count=5&language=en&format=json'
      );
      if (res.ok) {
        const data = await res.json();
        const hit = (data.results || []).find((p) => p.country_code === 'US') || (data.results || [])[0];
        if (hit) {
          state.originLabel = hit.name + (hit.admin1 ? ', ' + hit.admin1 : '');
          state.originLat = Number(hit.latitude);
          state.originLon = Number(hit.longitude);
          state.originSource = 'manual';
          return true;
        }
      }
    } catch (e) {
      // Fall through
    }

    showToast('Location not found — try a 5-digit US ZIP or city name.');
    return false;
  }

  /* =========================================================================
     10. EVENT LISTENERS
     ========================================================================= */
  function bindEvents() {
    const themeBtn = document.getElementById('theme-btn');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        savePrefs();
        render();
      });
    }

    const refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => refreshOpenMeteo());
    }

    const geoBtn = document.getElementById('geo-btn');
    if (geoBtn) {
      geoBtn.addEventListener('click', () => requestBrowserLocation(false));
    }

    const popGeoBtn = document.getElementById('pop-geo-btn');
    if (popGeoBtn) {
      popGeoBtn.addEventListener('click', () => requestBrowserLocation(false));
    }

    const originTrigger = document.getElementById('origin-trigger');
    const originPop = document.getElementById('origin-popover');
    const originInput = document.getElementById('origin-input');
    const originApply = document.getElementById('origin-apply');

    if (originTrigger && originPop) {
      originTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.popoverOpen) closePopover();
        else openPopover();
      });
      document.addEventListener('click', (e) => {
        if (state.popoverOpen && !originPop.contains(e.target) && !originTrigger.contains(e.target)) {
          closePopover();
        }
      });
      window.addEventListener('resize', () => {
        if (state.popoverOpen) positionPopover();
      });
      window.addEventListener('scroll', () => {
        if (state.popoverOpen) positionPopover();
      }, { passive: true });
    }

    if (originApply && originInput) {
      const applyFn = async () => {
        if (await resolveOriginInput(originInput.value)) {
          closePopover();
          originInput.value = '';
          savePrefs();
          render();
          ensureOsrmDriveTimes();
        }
      };
      originApply.addEventListener('click', applyFn);
      originInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') applyFn();
        else if (e.key === 'Escape') closePopover();
      });
    }

    const dayStrip = document.getElementById('day-strip');
    if (dayStrip) {
      dayStrip.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-day]');
        if (!btn) return;
        state.dayIdx = parseInt(btn.getAttribute('data-day'), 10) || 0;
        render();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.popoverOpen) {
        closePopover();
        return;
      }
      if (!DAYS.length) return;
      if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
      if (e.key === 'ArrowRight') {
        state.dayIdx = (state.dayIdx + 1) % DAYS.length;
        render();
      } else if (e.key === 'ArrowLeft') {
        state.dayIdx = (state.dayIdx + DAYS.length - 1) % DAYS.length;
        render();
      }
    });

    const pSeg = document.getElementById('priority-seg');
    if (pSeg) {
      pSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-priority]');
        if (!btn) return;
        state.priority = btn.getAttribute('data-priority');
        savePrefs();
        render();
      });
    }

    const vSeg = document.getElementById('view-seg');
    if (vSeg) {
      vSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-view]');
        if (!btn) return;
        state.viewMode = btn.getAttribute('data-view');
        savePrefs();
        render();
      });
    }

    const passSeg = document.getElementById('pass-seg');
    if (passSeg) {
      passSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-pass]');
        if (!btn) return;
        state.passShading = btn.getAttribute('data-pass');
        savePrefs();
        render();
      });
    }

    const slider = document.getElementById('drive-slider');
    if (slider) {
      slider.addEventListener('input', () => {
        state.maxDriveHrs = parseFloat(slider.value) || 2.5;
        savePrefs();
        render();
      });
    }

    const hero = document.getElementById('hero-strip');
    if (hero) {
      hero.addEventListener('click', (e) => {
        const target = e.target.closest('[data-hero-jump]');
        if (!target) return;
        const slug = target.getAttribute('data-hero-jump');
        const day = parseInt(target.getAttribute('data-hero-day'), 10);
        if (!isNaN(day)) state.dayIdx = day;
        state.expandedSlug = slug;
        render();
      });
    }

    const handleBoardClick = (e) => {
      const spark = e.target.closest('[data-spark-day]');
      if (spark) {
        e.stopPropagation();
        state.dayIdx = parseInt(spark.getAttribute('data-spark-day'), 10) || 0;
        render();
        return;
      }

      const mCell = e.target.closest('[data-matrix-slug]');
      if (mCell) {
        state.expandedSlug = mCell.getAttribute('data-matrix-slug');
        state.dayIdx = parseInt(mCell.getAttribute('data-matrix-day'), 10) || 0;
        render();
        return;
      }

      if (e.target.closest('[data-close-matrix-brief]')) {
        state.expandedSlug = null;
        render();
        return;
      }

      const row = e.target.closest('[data-toggle-row]');
      if (row) {
        const slug = row.getAttribute('data-toggle-row');
        state.expandedSlug = state.expandedSlug === slug ? null : slug;
        render();
      }
    };

    const mainHost = document.getElementById('main-host');
    const outList = document.getElementById('outside-list');
    if (mainHost) mainHost.addEventListener('click', handleBoardClick);
    if (outList) outList.addEventListener('click', handleBoardClick);

    const outBtn = document.getElementById('outside-btn');
    if (outBtn) {
      outBtn.addEventListener('click', () => {
        state.outsideOpen = !state.outsideOpen;
        render();
      });
    }

    const sBtns = document.getElementById('season-buttons');
    if (sBtns) {
      sBtns.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-season]');
        if (!btn) return;
        state.previewMode = btn.getAttribute('data-season');
        updateWeatherPill(false);
        render();
      });
    }

    const resetBtn = document.getElementById('reset-prefs-btn');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        Object.assign(state, DEFAULT_PREFS);
        state.driveCache = {};
        state.dayIdx = 0;
        state.expandedSlug = null;
        state.previewMode = 'auto';
        try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) {}
        updateWeatherPill(false);
        render();
        ensureOsrmDriveTimes();
        showToast('Preferences reset to defaults.');
      });
    }
  }

  /* =========================================================================
     11. BOOTSTRAP
     ========================================================================= */
  loadPrefs();
  applyTheme();
  bindEvents();
  renderControls();
  loadConditionsJson();
})();
