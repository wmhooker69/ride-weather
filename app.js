'use strict';

/* ==========================================================================
   Trip Weather Tracker — no API key required.
   Data sources:
     - City lookup        Open-Meteo Geocoding API   (worldwide, free, no key)
     - Current + daily    Open-Meteo Forecast API    (worldwide, free, no key)
     - Official alerts    US National Weather Service api.weather.gov (US only)
   Everything is fetched in metric units and converted only for display, so
   the unit toggles never trigger a new request.
   ========================================================================== */

const CONFIG = Object.freeze({
  geocodeUrl: 'https://geocoding-api.open-meteo.com/v1/search',
  forecastUrl: 'https://api.open-meteo.com/v1/forecast',
  alertsUrl: 'https://api.weather.gov/alerts/active',
  routeUrl: 'https://router.project-osrm.org/route/v1/driving',   // free OSRM demo server, no key
  route: {
    sampleEveryKm: 80,         // one weather point roughly every 80 km of road
    maxSamples: 24,            // per leg, so long drives stay one forecast request
    maxSnapKm: 25,             // farther than this from a road = no driving route
    defaultDepartTime: '09:00',
  },
  displayDays: 5,      // days shown in each card's forecast
  fetchDays: 16,       // days fetched, so trip stats can cover dates beyond the 5-day view
  autoRefreshMs: 30 * 60 * 1000,
  maxSavedTrips: 10,
  storageKeys: {
    prefs: 'tripWeather.prefs',
    currentTrip: 'tripWeather.currentTrip',
    savedTrips: 'tripWeather.savedTrips',
  },
});

/* --------------------------------------------------------------------------
   Travel-warning thresholds — adjust here.
   All values are metric; the UI converts them for display.
   -------------------------------------------------------------------------- */
const WARNING_THRESHOLDS = {
  strongWind:  { warning: 40, severe: 62 },   // max sustained wind, km/h
  heavyPrecip: { warning: 10, severe: 25 },   // total rain + snow per day, mm
  extremeHeat: { warning: 32, severe: 38 },   // daily high, °C (at or above)
  freezing:    { warning: 0,  severe: -10 },  // daily low, °C (at or below)
  severeSky: {
    // WMO weather codes (https://open-meteo.com/en/docs#weather_variable_documentation)
    // 48 freezing fog, 56-57 freezing drizzle, 65 heavy rain, 66-67 freezing rain,
    // 75 heavy snow, 82 violent showers, 86 heavy snow showers, 95-99 thunderstorms
    warning: [[48, 48], [56, 57], [65, 67], [75, 75], [82, 82], [86, 86], [95, 99]],
    severe:  [[67, 67], [82, 82], [96, 99]],
  },
};

/* Driving-hazard thresholds for one forecast hour along the route (metric). */
const ROUTE_THRESHOLDS = {
  wind:        { warning: 40,  severe: 62 },    // sustained wind, km/h
  gust:        { warning: 65,  severe: 90 },    // gusts, km/h
  precipMm:    { warning: 4,   severe: 8 },     // rain per hour, mm (heavy ≈ 4+)
  snowCm:      { warning: 0.5, severe: 2 },     // snowfall per hour, cm
  visibilityM: { warning: 1000, severe: 200 },  // at or below, metres
  iceC: 1,                                      // precipitation at or below this temp → icy roads
};

/* Packing-suggestion thresholds (metric). */
const PACKING_RULES = {
  hotHighC: 28,
  coolLowC: 10,
  freezingLowC: 0,
  windyKmh: 30,
  wetMm: 2,
  wetPop: 0.5,
  bigSwingC: 8,
  dayNightRangeC: 12,
  similarC: 2,
};

const DEFAULT_PREFS = { tempUnit: 'F', windUnit: 'mph', autoRefresh: true, theme: 'light' };
const systemTheme = () => (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

const state = {
  prefs: { ...DEFAULT_PREFS },
  trip: null,          // { departure, departureDate, destinations: [{ city, start, end }] } — the last destination has no end
  results: [],         // one entry per city, in trip order
  busy: false,
  generation: 0,       // ignore results from superseded fetches
  lastUpdated: null,
  nextRefreshAt: null,
  refreshTimer: null,
  touched: new Set(),
  route: null,         // { legs: [...] } — driving route + weather along it
};

/* ==========================================================================
   Weather codes (WMO) → sky category, description, emoji icon [day, night]
   ========================================================================== */
const WMO = {
  0: ['Clear', 'Clear sky', '☀️', '🌙'],
  1: ['Clear', 'Mainly clear', '🌤️', '🌙'],
  2: ['Clouds', 'Partly cloudy', '⛅', '☁️'],
  3: ['Clouds', 'Overcast', '☁️'],
  45: ['Fog', 'Fog', '🌫️'],
  48: ['Fog', 'Freezing fog', '🌫️'],
  51: ['Drizzle', 'Light drizzle', '🌦️', '🌧️'],
  53: ['Drizzle', 'Drizzle', '🌦️', '🌧️'],
  55: ['Drizzle', 'Dense drizzle', '🌧️'],
  56: ['Drizzle', 'Light freezing drizzle', '🌧️'],
  57: ['Drizzle', 'Dense freezing drizzle', '🌧️'],
  61: ['Rain', 'Light rain', '🌦️', '🌧️'],
  63: ['Rain', 'Moderate rain', '🌧️'],
  65: ['Rain', 'Heavy rain', '🌧️'],
  66: ['Rain', 'Light freezing rain', '🌧️'],
  67: ['Rain', 'Heavy freezing rain', '🌧️'],
  71: ['Snow', 'Light snow', '🌨️'],
  73: ['Snow', 'Moderate snow', '🌨️'],
  75: ['Snow', 'Heavy snow', '❄️'],
  77: ['Snow', 'Snow grains', '🌨️'],
  80: ['Rain', 'Light rain showers', '🌦️', '🌧️'],
  81: ['Rain', 'Rain showers', '🌧️'],
  82: ['Rain', 'Violent rain showers', '🌧️'],
  85: ['Snow', 'Light snow showers', '🌨️'],
  86: ['Snow', 'Heavy snow showers', '❄️'],
  95: ['Thunderstorm', 'Thunderstorm', '⛈️'],
  96: ['Thunderstorm', 'Thunderstorm with hail', '⛈️'],
  99: ['Thunderstorm', 'Thunderstorm with heavy hail', '⛈️'],
};
function describeCode(code, isDay = true) {
  const w = WMO[code] || ['Clouds', 'Unknown conditions', '🌡️'];
  return { id: code, main: w[0], description: w[1], icon: (!isDay && w[3]) || w[2] };
}

const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
  CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky',
  LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
  OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', PR: 'Puerto Rico', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};
const STATE_ABBR = Object.fromEntries(Object.entries(US_STATES).map(([k, v]) => [v.toLowerCase(), k]));
const COUNTRY_ALIASES = { usa: 'us', 'united states': 'us', america: 'us', uk: 'gb', 'united kingdom': 'gb', england: 'gb', scotland: 'gb', wales: 'gb', uae: 'ae' };

/* ==========================================================================
   Small helpers
   ========================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const mean = (arr) => (arr.length ? sum(arr) / arr.length : 0);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Nothing is kept between visits. Trips, the saved-trips list and unit choices live
   only in memory for the current visit and reset when the page is left or reloaded. */
const memory = new Map();
const storage = {
  get(key, fallback) { return memory.has(key) ? structuredClone(memory.get(key)) : fallback; },
  set(key, value) { memory.set(key, structuredClone(value)); },
};

/* Remove anything earlier versions of the app saved in the browser. */
function clearSavedData() {
  try {
    Object.keys(localStorage).filter((k) => k.startsWith('tripWeather.')).forEach((k) => localStorage.removeItem(k));
  } catch { /* storage unavailable */ }
}

function todayISO() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function parseISODate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function fmtDay(iso, opts = { weekday: 'short', month: 'short', day: 'numeric' }) {
  return parseISODate(iso).toLocaleDateString(undefined, opts);
}
function daysInclusive(start, end) {
  return Math.round((parseISODate(end) - parseISODate(start)) / 86400000) + 1;
}
/* Open-Meteo returns local times like "2026-11-27T14:15" for the city's own time zone. */
const timeTag = (iso, text) => (iso ? `<time datetime="${escapeHtml(iso)}">${text}</time>` : text);

function fmtLocalClock(localIso) {
  return new Date(`${localIso}:00Z`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
}
function fmtInZone(iso, timeZone) {
  const opts = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  try { return new Date(iso).toLocaleString(undefined, { ...opts, timeZone }); } catch { return new Date(iso).toLocaleString(undefined, opts); }
}

/* ---------- Unit conversion (display only) ---------- */
const toTemp = (c) => (state.prefs.tempUnit === 'F' ? c * 9 / 5 + 32 : c);
const fmtTemp = (c) => (c == null || Number.isNaN(c) ? '—' : `${Math.round(toTemp(c))}°${state.prefs.tempUnit}`);
const fmtTempShort = (c) => (c == null || Number.isNaN(c) ? '—' : `${Math.round(toTemp(c))}°`);
const fmtTempDelta = (dc) => {
  const d = Math.round(state.prefs.tempUnit === 'F' ? dc * 9 / 5 : dc);
  return `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs(d)}°${state.prefs.tempUnit}`;
};
const msToKmh = (ms) => ms * 3.6;
const fmtWind = (ms) => {
  if (ms == null) return '—';
  return state.prefs.windUnit === 'mph' ? `${Math.round(ms * 2.23694)} mph` : `${Math.round(msToKmh(ms))} km/h`;
};
const fmtKmh = (kmh) => fmtWind(kmh / 3.6);
const fmtPrecip = (mm) => (mm < 0.05 ? '0 mm' : `${mm < 10 ? mm.toFixed(1) : Math.round(mm)} mm`);
const compass = (deg) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round((deg % 360) / 22.5) % 16];
const inRanges = (id, ranges) => ranges.some(([a, b]) => id >= a && id <= b);
/* Unavailable controls stay focusable (aria-disabled, not disabled) so Tab reaches every field. */
const setUnavailable = (el, off) => el.setAttribute('aria-disabled', String(Boolean(off)));
const isUnavailable = (el) => el?.getAttribute('aria-disabled') === 'true';
const iconHTML = (icon, label) => `<span class="wx-icon" role="img" aria-label="${escapeHtml(label)}">${icon}</span>`;

const SKY_SEVERITY = { Thunderstorm: 7, Snow: 6, Rain: 5, Drizzle: 4, Fog: 2, Clouds: 1, Clear: 0 };
const skyRank = (main) => SKY_SEVERITY[main] ?? 1;

/* ==========================================================================
   API layer
   ========================================================================== */
class ApiError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;       // notFound | rateLimit | outage | network | unknown
    this.status = status;
  }
}

async function getJSON(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...init });
  } catch {
    throw new ApiError('network', 'Network request failed');
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }

  if (res.ok && body) return body;
  const msg = body?.reason || body?.detail || body?.title || res.statusText || 'Request failed';
  if (res.status === 429) throw new ApiError('rateLimit', msg, 429);
  if (res.status >= 500 || res.ok) throw new ApiError('outage', msg, res.status);
  throw new ApiError('unknown', msg, res.status);
}

const asApiError = (err) => (err instanceof ApiError ? err : new ApiError('unknown', String(err?.message || err)));

/* Look up a city. Accepts "Paris", "Paris, FR", "Paris, France" or "Springfield, IL". */
async function geocode(query) {
  const [name, ...rest] = query.split(',').map((s) => s.trim()).filter(Boolean);
  const url = new URL(CONFIG.geocodeUrl);
  url.search = new URLSearchParams({ name, count: '10', language: 'en', format: 'json' });
  const results = (await getJSON(url)).results || [];
  if (!results.length) throw new ApiError('notFound', `No place named ${name}`);

  const qualifier = rest.join(', ').toLowerCase();
  if (!qualifier) return results[0];
  const code = COUNTRY_ALIASES[qualifier] || qualifier;
  const stateName = US_STATES[qualifier.toUpperCase()]?.toLowerCase();
  const lc = (s) => (s || '').toLowerCase();
  return results.find((r) => lc(r.country_code) === code || lc(r.country) === qualifier
      || lc(r.admin1) === qualifier || (stateName && r.country_code === 'US' && lc(r.admin1) === stateName))
    || results.find((r) => [r.country, r.admin1, r.admin2].some((x) => lc(x).startsWith(qualifier)))
    || results[0];
}

async function fetchForecast(place) {
  const url = new URL(CONFIG.forecastUrl);
  url.search = new URLSearchParams({
    latitude: place.latitude,
    longitude: place.longitude,
    timezone: 'auto',
    forecast_days: CONFIG.fetchDays,
    wind_speed_unit: 'ms',
    current: ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'precipitation', 'rain',
      'showers', 'snowfall', 'weather_code', 'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m', 'is_day'].join(','),
    daily: ['weather_code', 'temperature_2m_max', 'temperature_2m_min', 'precipitation_sum', 'snowfall_sum',
      'precipitation_probability_max', 'wind_speed_10m_max', 'wind_gusts_10m_max'].join(','),
  });
  return getJSON(url);
}

/* Official alerts: the US National Weather Service covers US locations only. */
async function fetchAlerts(place) {
  if (place.country_code !== 'US') return { status: 'unsupported' };
  const url = `${CONFIG.alertsUrl}?point=${place.latitude.toFixed(4)},${place.longitude.toFixed(4)}`;
  const data = await getJSON(url, { headers: { Accept: 'application/geo+json' } });
  return { status: 'ok', list: parseAlerts(data) };
}

/* Fetch everything for one city. Never throws: failures are captured per city
   (and alerts separately), so one bad city never breaks the others. */
async function fetchCity(entry) {
  const result = { entry, status: 'ok', loading: false, place: null, current: null, forecast: null, alerts: null, error: null };
  try {
    result.place = await geocode(entry.query);
  } catch (err) {
    return { ...result, status: 'error', error: asApiError(err) };
  }

  const [wx, al] = await Promise.allSettled([fetchForecast(result.place), fetchAlerts(result.place)]);
  if (wx.status === 'rejected') return { ...result, status: 'error', error: asApiError(wx.reason) };

  try {
    result.forecast = { days: parseDaily(wx.value) };
    result.current = parseCurrent(wx.value, result.place, result.forecast.days);
  } catch {
    return { ...result, status: 'error', error: new ApiError('outage', 'Unexpected response') };
  }
  result.alerts = al.status === 'fulfilled' ? al.value : { status: 'error', error: asApiError(al.reason) };
  return result;
}

/* ==========================================================================
   Parsing
   ========================================================================== */
function placeName(p) {
  const region = p.country_code === 'US' ? (STATE_ABBR[(p.admin1 || '').toLowerCase()] || p.admin1) : p.country_code;
  return region ? `${p.name}, ${region}` : p.name;
}

function parseCurrent(data, place, days) {
  const c = data.current;
  const cond = describeCode(c.weather_code, c.is_day !== 0);
  const today = days.find((d) => d.date === c.time.slice(0, 10)) || days[0];
  const snow = (c.snowfall ?? 0) > 0;
  const rain = (c.rain ?? 0) + (c.showers ?? 0) > 0;
  return {
    name: placeName(place),
    shortName: place.name,
    timezone: data.timezone,
    time: c.time,
    date: c.time.slice(0, 10),
    temp: c.temperature_2m,
    feelsLike: c.apparent_temperature,
    high: Math.max(today?.high ?? c.temperature_2m, c.temperature_2m),
    low: Math.min(today?.low ?? c.temperature_2m, c.temperature_2m),
    humidity: c.relative_humidity_2m,
    sky: cond.main,
    description: cond.description,
    icon: cond.icon,
    conditionId: cond.id,
    precip: c.precipitation ?? 0,
    precipType: snow ? 'snow' : rain ? 'rain' : null,
    wind: c.wind_speed_10m ?? 0,
    gust: c.wind_gusts_10m ?? null,
    windDeg: c.wind_direction_10m ?? 0,
  };
}

/* Open-Meteo already aggregates by local calendar day. */
function parseDaily(data) {
  const d = data.daily;
  return d.time.map((date, i) => {
    const cond = describeCode(d.weather_code[i]);
    const high = d.temperature_2m_max[i];
    const low = d.temperature_2m_min[i];
    return {
      date,
      high,
      low,
      avg: (high + low) / 2,
      sky: cond.main,
      description: cond.description,
      icon: cond.icon,
      conditions: [{ id: cond.id, main: cond.main, description: cond.description }],
      precip: d.precipitation_sum[i] ?? 0,
      pop: (d.precipitation_probability_max[i] ?? 0) / 100,
      hasSnow: (d.snowfall_sum[i] ?? 0) > 0 || cond.main === 'Snow',
      maxWind: d.wind_speed_10m_max[i] ?? 0,
      maxGust: d.wind_gusts_10m_max[i] ?? 0,
    };
  }).filter((day) => day.high != null && day.low != null);
}

function parseAlerts(data) {
  const seen = new Set();
  return (data.features || [])
    .map((f) => f.properties || {})
    .filter((a) => {
      const k = `${a.event}|${a.onset || a.effective}|${a.senderName}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((a) => ({
      event: a.event || 'Weather alert',
      headline: a.headline || '',
      sender: a.senderName || '',
      start: a.onset || a.effective,
      end: a.ends || a.expires,
      description: [a.description, a.instruction].filter(Boolean).join('\n\n') || 'No further details were provided.',
    }));
}

/* ==========================================================================
   Derived data: trip window, warnings, comparison, packing
   ========================================================================== */
const isTripDay = (date, entry) => date >= entry.start && date <= entry.end;

/* Which days represent this city's part of the trip?
   trip     → forecast days inside the travel dates (up to 16 days out)
   forecast → travel dates are beyond the forecast range, use the next 5 days */
function tripBasis(r) {
  if (!r.current) return null;
  const all = r.forecast.days;
  const inTrip = all.filter((d) => isTripDay(d.date, r.entry));
  if (inTrip.length) {
    const lastForecast = all[all.length - 1].date;
    return {
      source: 'trip',
      days: inTrip,
      beyondView: inTrip.some((d) => all.indexOf(d) >= CONFIG.displayDays),
      coveredUntil: r.entry.end > lastForecast ? lastForecast : null,
    };
  }
  return { source: 'forecast', days: all.slice(0, CONFIG.displayDays) };
}

function summarize(basis) {
  const d = basis.days;
  const counts = {};
  d.forEach((x) => { counts[x.sky] = (counts[x.sky] || 0) + 1; });
  const sky = Object.entries(counts).sort((a, b) => b[1] - a[1] || skyRank(b[0]) - skyRank(a[0]))[0][0];
  const rep = d.find((x) => x.sky === sky);
  return {
    source: basis.source,
    high: Math.max(...d.map((x) => x.high)),
    low: Math.min(...d.map((x) => x.low)),
    avg: mean(d.map((x) => x.avg)),
    precip: sum(d.map((x) => x.precip)),
    pop: Math.max(...d.map((x) => x.pop)),
    hasSnow: d.some((x) => x.hasSnow),
    maxWind: Math.max(...d.map((x) => x.maxWind)),
    maxGust: Math.max(...d.map((x) => x.maxGust)),
    conditions: d.flatMap((x) => x.conditions),
    sky,
    description: rep.description,
    icon: rep.icon,
  };
}

const dayList = (days) => days.map((d) => fmtDay(d.date, { weekday: 'short', day: 'numeric' })).join(', ');

function levelFor(value, t, below = false) {
  if (below) return value <= t.severe ? 'severe' : value <= t.warning ? 'warning' : null;
  return value >= t.severe ? 'severe' : value >= t.warning ? 'warning' : null;
}

/* Custom travel warnings computed from forecast data and WARNING_THRESHOLDS. */
function computeWarnings(r) {
  const basis = tripBasis(r);
  if (!basis) return [];
  const T = WARNING_THRESHOLDS;
  const out = [];
  const add = (key, hits, title, detail) => {
    if (!hits.length) return;
    out.push({
      key, title, detail,
      level: hits.some((h) => h.level === 'severe') ? 'severe' : 'warning',
      when: dayList(hits.map((h) => h.day)),
    });
  };
  const evaluate = (getValue, thresholds, below) => basis.days
    .map((day) => { const value = getValue(day); return { day, value, level: levelFor(value, thresholds, below) }; })
    .filter((h) => h.level);

  const wind = evaluate((d) => msToKmh(d.maxWind), T.strongWind);
  if (wind.length) {
    const peak = Math.max(...wind.map((h) => h.value));
    const gust = Math.max(...wind.map((h) => h.day.maxGust));
    add('wind', wind, 'Strong winds',
      `Sustained winds up to ${fmtKmh(peak)}${gust > 0 ? ` with gusts to ${fmtWind(gust)}` : ''}.`);
  }

  const precip = evaluate((d) => d.precip, T.heavyPrecip);
  if (precip.length) {
    const peak = Math.max(...precip.map((h) => h.value));
    const snowy = precip.some((h) => h.day.hasSnow);
    add('precip', precip, snowy ? 'Heavy precipitation (incl. snow)' : 'Heavy rain', `Up to ${fmtPrecip(peak)} in a single day.`);
  }

  const heat = evaluate((d) => d.high, T.extremeHeat);
  if (heat.length) add('heat', heat, 'Extreme heat', `Highs up to ${fmtTemp(Math.max(...heat.map((h) => h.value)))}.`);

  const cold = evaluate((d) => d.low, T.freezing, true);
  if (cold.length) add('freeze', cold, 'Freezing temperatures', `Lows down to ${fmtTemp(Math.min(...cold.map((h) => h.value)))}.`);

  const skyHits = [];
  let worst = null;
  for (const day of basis.days) {
    let dayLevel = null;
    for (const c of day.conditions) {
      const lvl = inRanges(c.id, T.severeSky.severe) ? 'severe' : inRanges(c.id, T.severeSky.warning) ? 'warning' : null;
      if (!lvl) continue;
      if (!worst || (lvl === 'severe' && worst.level !== 'severe') || (lvl === worst.level && c.id > worst.id)) {
        worst = { ...c, level: lvl };
      }
      if (lvl === 'severe' || !dayLevel) dayLevel = lvl;
    }
    if (dayLevel) skyHits.push({ day, level: dayLevel });
  }
  if (worst) add('sky', skyHits, 'Severe sky conditions', `${cap(worst.description)} expected.`);

  const order = { severe: 0, warning: 1 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

function packingSuggestions(s, deltaC) {
  const P = PACKING_RULES;
  const items = [];
  if (s.high >= P.hotHighC) items.push('Light, breathable clothing', 'Sunscreen, hat & sunglasses', 'Refillable water bottle');
  if (s.low <= P.freezingLowC) items.push('Insulated winter coat', 'Hat, gloves & scarf', 'Thermal base layers');
  else if (s.low <= P.coolLowC) items.push('Warm jacket or fleece');
  if (s.hasSnow) items.push('Waterproof boots with good grip');
  if (s.precip >= P.wetMm || s.pop >= P.wetPop) items.push('Compact umbrella', 'Waterproof jacket');
  if (msToKmh(Math.max(s.maxWind, s.maxGust * 0.7)) >= P.windyKmh) items.push('Windbreaker');
  if (s.high - s.low >= P.dayNightRangeC) items.push('Layers for warm days and cool nights');
  if (deltaC != null && Math.abs(deltaC) >= P.bigSwingC) {
    items.push(deltaC > 0
      ? 'Wear removable layers on travel day — it gets much warmer'
      : 'Keep a warm layer in your carry-on — it gets much colder');
  }
  if (s.conditions.some((c) => c.main === 'Thunderstorm')) items.push('Backup indoor plans for thunderstorms');
  if (!items.length) items.push('Comfortable everyday clothing', 'A light layer for evenings');
  return [...new Set(items)];
}

/* ==========================================================================
   Rendering — cards
   ========================================================================== */
const ERROR_COPY = {
  notFound:  (q) => ({ title: 'City not found', body: `We couldn't find “${q}”. Check the spelling, or add a country or state like “Paris, FR” or “Springfield, IL”.`, retry: false }),
  rateLimit: () => ({ title: 'Too many requests', body: 'The free weather service is limiting requests right now. Wait a minute, then retry.', retry: true }),
  network:   () => ({ title: 'Connection problem', body: "Couldn't reach the weather service. Check your internet connection and try again.", retry: true }),
  outage:    () => ({ title: 'Weather service unavailable', body: "The weather service isn't responding right now. Your other cities aren't affected — try again in a few minutes.", retry: true }),
  unknown:   () => ({ title: 'Something went wrong', body: 'An unexpected error occurred while loading this city.', retry: true }),
};
const errorCopy = (err, query) => (ERROR_COPY[err?.kind] || ERROR_COPY.unknown)(query);

function alertsErrorText(err) {
  switch (err?.kind) {
    case 'network': return "Official alerts couldn't load — check your connection.";
    case 'rateLimit': return 'Official alerts paused: too many requests. Refresh in a minute.';
    default: return 'Official alerts are temporarily unavailable.';
  }
}

function renderCards() {
  const container = $('#cards');
  const open = new Set($$('details[open][data-key]', container).map((d) => d.dataset.key));
  container.innerHTML = state.results.map(cardHTML).join('');
  $$('details[data-key]', container).forEach((d) => { if (open.has(d.dataset.key)) d.open = true; });
}

function cardHTML(r, i) {
  const e = r.entry;
  const isDep = e.role === 'departure';
  const c = r.current;
  const title = c ? c.name : e.query;
  const n = daysInclusive(e.start, e.end);
  const dates = isDep
    ? `Leaving ${timeTag(e.start, fmtDay(e.start))}`
    : !e.hasLeave ? `Arriving ${timeTag(e.start, fmtDay(e.start))}`
      : `${timeTag(e.start, fmtDay(e.start))} – ${timeTag(e.end, fmtDay(e.end))} · ${n} day${n === 1 ? '' : 's'}`;

  const head = `
    <header class="card-head">
      <div>
        <span class="role-badge ${e.role}">${isDep ? 'Departure' : 'Destination'}</span>${isDep ? '' : `<span class="stop">Stop ${i}</span>`}
        <h3>${escapeHtml(title)}</h3>
        <p class="dates">${dates}</p>
      </div>
      ${r.loading ? '<span class="spinner" role="status" aria-label="Updating"></span>' : ''}
    </header>`;

  let body;
  if (r.loading && (!c || r.status === 'error')) {
    body = `<div class="card-loading"><span class="spinner large" aria-hidden="true"></span><span>Fetching weather for ${escapeHtml(e.query)}…</span></div>`;
  } else if (r.status === 'error') {
    const copy = errorCopy(r.error, e.query);
    body = `
      <div class="card-error" role="alert">
        <strong>${escapeHtml(copy.title)}</strong>
        <p>${escapeHtml(copy.body)}</p>
        ${copy.retry ? `<button tabindex="0" type="button" class="btn ghost small" data-retry="${i}">Try again</button>` : ''}
      </div>`;
  } else {
    body = `<div class="card-body">${alertsHTML(r, i)}${currentHTML(c)}${warningsHTML(r)}${forecastHTML(r)}</div>`;
  }
  return `<article class="card ${e.role}${r.loading ? ' is-loading' : ''}" data-index="${i}" aria-busy="${r.loading}">${head}${body}</article>`;
}

function alertsHTML(r, i) {
  const a = r.alerts;
  if (!a) return '';
  if (a.status === 'unsupported') {
    return '<div class="alerts"><span class="badge muted" title="Official alerts come from the US National Weather Service, which only covers US locations. Travel warnings below still apply.">ℹ Official alerts: US cities only</span></div>';
  }
  if (a.status === 'error') return `<div class="alerts"><span class="badge muted">${escapeHtml(alertsErrorText(a.error))}</span></div>`;
  if (!a.list.length) return '<div class="alerts"><span class="badge ok">✓ No active alerts</span></div>';
  const tz = r.current.timezone;
  return `<div class="alerts">${a.list.map((al, j) => `
    <details class="alert-banner" data-key="alert-${i}-${j}-${escapeHtml(al.event)}">
      <summary tabindex="0"><span>⚠ ${escapeHtml(al.event)}</span></summary>
      <div class="alert-body">
        <div class="alert-meta">${al.sender ? `${escapeHtml(al.sender)} · ` : ''}${al.start ? timeTag(al.start, fmtInZone(al.start, tz)) : 'Now'} → ${al.end ? timeTag(al.end, fmtInZone(al.end, tz)) : 'until further notice'} (local)</div>
        ${al.headline ? `<p><strong>${escapeHtml(al.headline)}</strong></p>` : ''}
        <p>${escapeHtml(al.description.trim())}</p>
      </div>
    </details>`).join('')}</div>`;
}

function currentHTML(c) {
  const precip = c.precip > 0 ? `${fmtPrecip(c.precip)}${c.precipType ? ` ${c.precipType}` : ''}` : 'None';
  return `
    <div class="now">
    <div class="current">
      ${iconHTML(c.icon, c.description)}
      <div>
        <p class="temp">${fmtTemp(c.temp)}</p>
        <p class="sky">${escapeHtml(c.description)}</p>
        <p class="sub">Feels like ${fmtTemp(c.feelsLike)} · H ${fmtTemp(c.high)} / L ${fmtTemp(c.low)}</p>
      </div>
    </div>
    <dl class="stats">
      <div><dt>Humidity</dt><dd>${Math.round(c.humidity)}%</dd></div>
      <div><dt>Precipitation</dt><dd>${precip}</dd></div>
      <div><dt>Wind</dt><dd><span class="wind-arrow" style="transform: rotate(${(c.windDeg + 180) % 360}deg)" aria-hidden="true">↑</span> ${fmtWind(c.wind)} ${compass(c.windDeg)}</dd></div>
      ${c.gust ? `<div><dt>Gusts</dt><dd>${fmtWind(c.gust)}</dd></div>` : ''}
    </dl>
    <p class="observed">Updated ${timeTag(c.time, fmtLocalClock(c.time))} local time</p>
    </div>`;
}

function warningsHTML(r) {
  const basis = tripBasis(r);
  const warnings = computeWarnings(r);
  const isDep = r.entry.role === 'departure';
  const notes = [];
  if (basis.source === 'forecast') {
    notes.push(`Your ${isDep ? 'departure date is' : 'dates are'} beyond the ${CONFIG.fetchDays}-day forecast, so these use the next ${CONFIG.displayDays} days.`);
  } else {
    if (basis.beyondView) notes.push(`Based on the extended forecast for your dates (beyond the ${CONFIG.displayDays}-day view below).`);
    if (basis.coveredUntil) notes.push(`The forecast only reaches ${fmtDay(basis.coveredUntil)}; later trip days aren't covered yet.`);
  }
  const list = warnings.length
    ? `<ul class="warning-list">${warnings.map((w) => `
        <li class="warning ${w.level}"><strong>${escapeHtml(w.title)}</strong><span class="level">${w.level}</span><span class="detail">${escapeHtml(w.detail)} <span class="note">(${escapeHtml(w.when)})</span></span></li>`).join('')}</ul>`
    : `<p class="ok-line">✓ No weather concerns for your ${isDep ? 'departure day' : 'stay'}.</p>`;
  return `<section><h4>Travel warnings</h4>${list}${notes.map((t) => `<p class="note">${escapeHtml(t)}</p>`).join('')}</section>`;
}

function forecastHTML(r) {
  const today = r.current.date;
  const isDep = r.entry.role === 'departure';
  const rows = r.forecast.days.slice(0, CONFIG.displayDays).map((d) => {
    const trip = isTripDay(d.date, r.entry);
    const pop = d.pop >= 0.1 ? ` · ${Math.round(d.pop * 100)}%` : '';
    return `
      <li class="day${trip ? ' in-trip' : ''}">
        <div class="d-date">
          <strong>${d.date === today ? 'Today' : fmtDay(d.date, { weekday: 'short' })}</strong>
          <span>${timeTag(d.date, fmtDay(d.date, { month: 'short', day: 'numeric' }))}</span>
          ${trip ? `<span class="trip-tag">${isDep ? 'Depart' : 'Trip'}</span>` : ''}
        </div>
        ${iconHTML(d.icon, d.description)}
        <div class="d-sky">${escapeHtml(d.description)}
          <span class="d-meta"><span class="nw"><span aria-hidden="true">💧</span><span class="sr-only">Precipitation</span> ${fmtPrecip(d.precip)}${pop}</span> <span class="nw"><span aria-hidden="true">💨</span><span class="sr-only">Max wind</span> ${fmtWind(d.maxWind)}</span></span>
        </div>
        <div class="d-temp"><span class="hi">${fmtTempShort(d.high)}</span><span class="lo">${fmtTempShort(d.low)}</span></div>
      </li>`;
  }).join('');
  return `<section><h4>${CONFIG.displayDays}-day forecast</h4><ul class="forecast-list">${rows}</ul></section>`;
}

/* ==========================================================================
   Rendering — comparison table & legs
   ========================================================================== */
function renderComparison() {
  const section = $('#comparison');
  if (!state.results.length) { section.hidden = true; return; }
  section.hidden = false;

  let needsFootnote = false;
  const rows = state.results.map((r, i) => {
    const e = r.entry;
    const isDep = e.role === 'departure';
    const name = r.current ? r.current.name : e.query;
    const md = { month: 'short', day: 'numeric' };
    const dates = isDep || !e.hasLeave ? timeTag(e.start, fmtDay(e.start, md))
      : `${timeTag(e.start, fmtDay(e.start, md))} – ${timeTag(e.end, fmtDay(e.end, md))}`;
    const cityCell = `<th scope="row" class="cell-city"><strong>${escapeHtml(name)}</strong><span class="role-badge ${e.role}">${isDep ? 'Departure' : `Stop ${i}`}</span></th>`;

    if (!r.current) {
      const msg = r.loading ? 'Loading…' : errorCopy(r.error, e.query).title;
      return `<tr>${cityCell}<td>${dates}</td><td colspan="7" class="note">${escapeHtml(msg)}</td></tr>`;
    }
    const s = summarize(tripBasis(r));
    const mark = s.source !== 'trip' ? '*' : '';
    if (mark) needsFootnote = true;
    const warnings = computeWarnings(r);
    const severe = warnings.some((w) => w.level === 'severe');

    let alertCell;
    if (!r.alerts) alertCell = '<span class="pill muted">…</span>';
    else if (r.alerts.status === 'unsupported') alertCell = '<span class="pill muted" title="Official alerts cover US cities only">—</span>';
    else if (r.alerts.status === 'error') alertCell = '<span class="pill muted">N/A</span>';
    else alertCell = `<span class="pill ${r.alerts.list.length ? 'danger' : 'zero'}">${r.alerts.list.length}</span>`;

    return `<tr>
      ${cityCell}
      <td>${dates}</td>
      <td class="num">${fmtTemp(r.current.temp)}</td>
      <td class="num">${fmtTempShort(s.high)} / ${fmtTempShort(s.low)}${mark}</td>
      <td><span class="cell-sky">${iconHTML(s.icon, s.description)}${escapeHtml(s.description)}</span></td>
      <td class="num">${fmtPrecip(s.precip)}${mark}</td>
      <td class="num">${fmtWind(s.maxWind)}${mark}</td>
      <td class="num">${alertCell}</td>
      <td class="num"><span class="pill ${warnings.length ? (severe ? 'danger' : 'warn') : 'zero'}">${warnings.length}</span></td>
    </tr>`;
  }).join('');

  $('#comparison-table').innerHTML = `
    <table>
      <caption class="sr-only">Weather at each stop on your trip</caption>
      <thead><tr>
        <th scope="col">City</th><th scope="col">Dates</th><th scope="col" class="num">Now</th><th scope="col" class="num">Trip high / low</th>
        <th scope="col">Conditions</th><th scope="col" class="num">Precip</th><th scope="col" class="num">Max wind</th>
        <th scope="col" class="num">Alerts</th><th scope="col" class="num">Warnings</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${needsFootnote ? `<p class="footnote">* Travel dates are beyond the ${CONFIG.fetchDays}-day forecast, so these figures use the next ${CONFIG.displayDays} days.</p>` : ''}
    <p class="footnote">Alerts: official US National Weather Service alerts (US cities only; “—” elsewhere).</p>`;

  $('#legs').innerHTML = legsHTML();
}

function legsHTML() {
  const rs = state.results;
  const legs = [];
  for (let i = 1; i < rs.length; i++) {
    const from = rs[i - 1];
    const to = rs[i];
    const fromName = from.current?.shortName || from.entry.query;
    const toName = to.current?.shortName || to.entry.query;
    const header = `<h4>Leg ${i} · ${escapeHtml(fromName)} → ${escapeHtml(toName)}</h4>
      <p class="leg-date">Travel day ${timeTag(from.entry.end, fmtDay(from.entry.end))}</p>`;

    if (!from.current || !to.current) {
      const msg = (from.loading || to.loading) ? 'Waiting for weather data…' : `Weather unavailable for ${escapeHtml(!from.current ? fromName : toName)}, so this leg can't be compared.`;
      legs.push(`<article class="leg">${header}<p class="note">${msg}</p></article>`);
      continue;
    }
    const a = summarize(tripBasis(from));
    const b = summarize(tripBasis(to));
    const delta = b.avg - a.avg;
    const cls = Math.abs(delta) < PACKING_RULES.similarC ? 'same' : delta > 0 ? 'warmer' : 'cooler';
    const label = cls === 'same' ? 'about the same' : `${fmtTempDelta(delta)} ${cls}`;
    const items = packingSuggestions(b, delta);
    legs.push(`<article class="leg">
      ${header}
      <div class="leg-temps">
        <span class="t">${fmtTemp(a.avg)}</span><span class="to">→</span><span class="t">${fmtTemp(b.avg)}</span>
        <span class="delta ${cls}">${label}</span>
      </div>
      <p class="range">Highs ${fmtTempShort(a.high)} → ${fmtTempShort(b.high)} · Lows ${fmtTempShort(a.low)} → ${fmtTempShort(b.low)} · ${escapeHtml(b.description)} in ${escapeHtml(toName)}</p>
      <h5>Pack for ${escapeHtml(toName)}</h5>
      <ul>${items.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
    </article>`);
  }
  return legs.join('') || '<p class="note">Add a destination to see leg summaries.</p>';
}

/* ==========================================================================
   Rendering — status, global message, prefs
   ========================================================================== */
function renderStatus() {
  const bar = $('#status-bar');
  bar.hidden = !state.trip || !state.results.length;
  const timeOpts = { hour: 'numeric', minute: '2-digit' };
  let text;
  if (state.busy && !state.lastUpdated) text = 'Fetching weather…';
  else if (!state.lastUpdated) text = '';
  else {
    const mins = Math.floor((Date.now() - state.lastUpdated) / 60000);
    const ago = mins < 1 ? 'just now' : mins === 1 ? '1 min ago' : `${mins} min ago`;
    text = `Last updated ${state.lastUpdated.toLocaleTimeString(undefined, timeOpts)} (${ago})`;
    if (state.busy) text += ' · Refreshing…';
    else if (state.nextRefreshAt) text += ` · Next auto-refresh ${state.nextRefreshAt.toLocaleTimeString(undefined, timeOpts)}`;
  }
  $('#last-updated').textContent = text;
  $('#auto-refresh').checked = state.prefs.autoRefresh;
  const refreshBtn = $('#refresh-btn');
  setUnavailable(refreshBtn, state.busy);
  refreshBtn.classList.toggle('busy', state.busy);
}

function renderGlobalMessage() {
  const box = $('#global-message');
  const errs = state.results.filter((r) => r.status === 'error' && !r.loading).map((r) => r.error.kind);
  const done = state.results.every((r) => !r.loading);
  let msg = '';
  if (done && errs.length && errs.length === state.results.length && errs.every((k) => k === 'network' || k === 'outage')) {
    msg = "We can't reach the weather service at the moment. Your trip is saved — use Refresh now to try again shortly.";
  } else if (errs.includes('rateLimit')) {
    msg = 'The free weather service is limiting requests. Some cities may not have loaded — wait a minute and refresh.';
  }
  box.textContent = msg;
  box.hidden = !msg;
}

function renderPrefs() {
  document.documentElement.dataset.theme = state.prefs.theme;
  $$('[data-pref]').forEach((b) => b.setAttribute('aria-pressed', String(state.prefs[b.dataset.pref] === b.dataset.value)));
}

function renderAll() {
  renderCards();
  renderComparison();
  renderRoute();
  renderStatus();
  renderGlobalMessage();
}

function setBusy(busy) {
  state.busy = busy;
  const btn = $('#track-btn');
  btn.classList.toggle('busy', busy);
  $('.btn-label', btn).textContent = busy ? 'Tracking…' : 'Track Weather';
  validateAndRender();
  renderStatus();
}

/* ==========================================================================
   Fetch orchestration & refresh
   ========================================================================== */
function buildEntries(trip) {
  return [
    { role: 'departure', query: trip.departure, start: trip.departureDate, end: trip.departureDate, hasLeave: true },
    // The final destination has no Leave date: treat its stay as the arrival day.
    ...trip.destinations.map((d) => ({ role: 'destination', query: d.city, start: d.start, end: d.end || d.start, hasLeave: Boolean(d.end) })),
  ];
}

async function trackTrip() {
  if (!state.trip) return;
  const gen = ++state.generation;
  clearTimeout(state.refreshTimer);
  state.nextRefreshAt = null;

  const entries = buildEntries(state.trip);
  const sameShape = state.results.length === entries.length
    && state.results.every((r, i) => r.entry.query === entries[i].query);
  // Keep showing old data while refreshing the same trip; otherwise start fresh.
  state.results = entries.map((entry, i) => (sameShape
    ? { ...state.results[i], entry, loading: true }
    : { entry, status: 'loading', loading: true }));
  if (!sameShape) state.route = null;   // a different trip: drop the old route
  setBusy(true);
  renderAll();

  await Promise.all(entries.map((entry, i) => fetchCity(entry).then((res) => {
    if (gen !== state.generation) return;
    state.results[i] = res;
    renderAll();
  })));

  if (gen !== state.generation) return;
  state.lastUpdated = new Date();
  setBusy(false);
  scheduleAutoRefresh();
  renderAll();
  trackRoute(gen);
}

async function retryCity(i) {
  const r = state.results[i];
  if (!r || r.loading) return;
  const gen = state.generation;
  state.results[i] = { ...r, loading: true };
  renderAll();
  const res = await fetchCity(r.entry);
  if (gen !== state.generation) return;
  state.results[i] = res;
  renderAll();
  if (res.place) trackRoute(gen);
}

function scheduleAutoRefresh() {
  clearTimeout(state.refreshTimer);
  state.nextRefreshAt = null;
  if (!state.prefs.autoRefresh || !state.trip || !state.lastUpdated) return;
  const due = state.lastUpdated.getTime() + CONFIG.autoRefreshMs;
  state.nextRefreshAt = new Date(Math.max(due, Date.now() + 1000));
  state.refreshTimer = setTimeout(() => trackTrip(), state.nextRefreshAt - Date.now());
}

/* ==========================================================================
   Form: rows, validation, saved trips
   ========================================================================== */
let rowSeq = 0;
const CITY_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s.,'’()-]*$/u;

function addDestinationRow(data = {}) {
  const id = ++rowSeq;
  const rows = $$('.dest-row');
  const prevEnd = rows.length ? $('[name="end"]', rows[rows.length - 1]).value : $('#departure-date').value;

  const row = document.createElement('div');
  row.className = 'dest-row';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-labelledby', `dest-label-${id}`);
  row.innerHTML = `
    <div class="field city">
      <label id="dest-label-${id}" for="dest-city-${id}">Destination</label>
      <input id="dest-city-${id}" name="city" type="text" placeholder="e.g. Paris, FR" autocomplete="off" aria-describedby="err-dest-city-${id}">
      <small class="error" id="err-dest-city-${id}" data-error-for="dest-city-${id}"></small>
    </div>
    <div class="field">
      <label for="dest-start-${id}">Arrive</label>
      <input id="dest-start-${id}" name="start" type="date" aria-describedby="err-dest-start-${id}">
      <small class="error" id="err-dest-start-${id}" data-error-for="dest-start-${id}"></small>
    </div>
    <div class="field leave">
      <label for="dest-end-${id}">Leave</label>
      <input id="dest-end-${id}" name="end" type="date" aria-describedby="err-dest-end-${id}">
      <small class="error" id="err-dest-end-${id}" data-error-for="dest-end-${id}"></small>
    </div>
    <button tabindex="0" type="button" class="remove-row" aria-label="Remove destination" title="Remove destination">×</button>`;
  $('[name="city"]', row).value = data.city ?? '';
  $('[name="start"]', row).value = data.start ?? prevEnd;
  $('[name="end"]', row).value = data.end ?? '';
  $('#destination-rows').append(row);
  updateRowLabels();
  validateAndRender();
  return row;
}

/* Before adding a destination, give the last one a Leave date if it has none:
   the day after it starts (one night). The new row then starts that day. */
function fillPreviousLeave() {
  const rows = $$('.dest-row');
  const last = rows[rows.length - 1];
  if (!last) return;
  const start = $('[name="start"]', last);
  const end = $('[name="end"]', last);
  if (!start.value || end.value) return;
  end.value = addDaysISO(start.value, 1);
  state.touched.add(end.id);
}

function removeDestinationRow(row) {
  if ($$('.dest-row').length <= 1) return;
  $$('input', row).forEach((input) => state.touched.delete(input.id));
  row.remove();
  updateRowLabels();
  validateAndRender();
}

function updateRowLabels() {
  const rows = $$('.dest-row');
  rows.forEach((row, i) => {
    const isLast = i === rows.length - 1;
    $('.field.city label', row).textContent = `Destination ${i + 1}`;
    setUnavailable($('.remove-row', row), rows.length <= 1);
    // A Leave date only matters when there's another destination to drive to.
    row.classList.toggle('is-last', isLast);
    $('.field.leave', row).hidden = isLast;
  });
}

function readTrip() {
  return {
    departure: $('#departure-city').value.trim(),
    departureDate: $('#departure-date').value,
    destinations: $$('.dest-row').map((row) => ({
      city: $('[name="city"]', row).value.trim(),
      start: $('[name="start"]', row).value,
      end: row.classList.contains('is-last') ? '' : $('[name="end"]', row).value,
    })),
  };
}

function fillForm(trip) {
  $('#destination-rows').innerHTML = '';
  state.touched.clear();
  $('#departure-city').value = trip?.departure ?? '';
  $('#departure-date').value = trip?.departureDate ?? '';
  const dests = trip?.destinations?.length ? trip.destinations : [{}];
  dests.forEach((d) => addDestinationRow(d));
}

function validateCity(value, label) {
  const s = value.trim();
  if (!s) return `Enter a ${label}.`;
  if (s.length < 2) return 'City name is too short.';
  if (!CITY_RE.test(s)) return 'Use a city name, e.g. “Paris” or “Paris, FR”.';
  return null;
}

function validateForm() {
  const errors = {};
  const dep = validateCity($('#departure-city').value, 'departure city');
  if (dep) errors['departure-city'] = dep;

  const today = todayISO();
  const depDate = $('#departure-date');
  depDate.min = today;
  if (!depDate.value) errors[depDate.id] = 'Choose a leave date.';
  else if (depDate.value < today) errors[depDate.id] = "Leave date can't be in the past.";

  // Each arrival must be on or after the day you leave the stop before it.
  let prevLeave = depDate.value;
  let prevLabel = 'you leave';
  $$('.dest-row').forEach((row) => {
    const city = $('[name="city"]', row);
    const start = $('[name="start"]', row);
    const end = $('[name="end"]', row);
    start.min = prevLeave && prevLeave > today ? prevLeave : today;
    end.min = start.value || start.min;

    const ce = validateCity(city.value, 'destination city');
    if (ce) errors[city.id] = ce;
    if (!start.value) errors[start.id] = 'Choose an arrival date.';
    else if (start.value < today) errors[start.id] = "Arrival can't be in the past.";
    else if (prevLeave && start.value < prevLeave) errors[start.id] = `Must be on or after ${prevLabel}.`;
    if (!row.classList.contains('is-last')) {
      if (!end.value) errors[end.id] = 'Choose a leave date.';
      else if (start.value && end.value < start.value) errors[end.id] = 'Must be on or after arrival.';
    }
    prevLeave = row.classList.contains('is-last') ? '' : end.value;
    prevLabel = 'the previous Leave date';
  });
  return errors;
}

function validateAndRender() {
  const errors = validateForm();
  $$('[data-error-for]').forEach((el) => {
    const id = el.dataset.errorFor;
    const show = Boolean(errors[id] && state.touched.has(id));
    el.textContent = show ? errors[id] : '';
    const input = document.getElementById(id);
    if (input) {
      input.classList.toggle('invalid', show);
      input.setAttribute('aria-invalid', String(show));
    }
  });
  const count = Object.keys(errors).length;
  setUnavailable($('#track-btn'), count > 0 || state.busy);
  $('#form-hint').textContent = count ? `Complete ${count} more field${count === 1 ? '' : 's'} to track weather.` : '';
  return count === 0;
}

function tripLabel(t) {
  const start = t.departureDate;
  return `${t.departure} → ${t.destinations.map((d) => d.city).join(', ')}${start ? ` (${fmtDay(start, { month: 'short', day: 'numeric' })})` : ''}`;
}

function saveTrip(trip) {
  storage.set(CONFIG.storageKeys.currentTrip, trip);
  const sig = JSON.stringify(trip);
  const list = storage.get(CONFIG.storageKeys.savedTrips, []).filter((s) => JSON.stringify(s.trip) !== sig);
  list.unshift({ trip, savedAt: Date.now() });
  storage.set(CONFIG.storageKeys.savedTrips, list.slice(0, CONFIG.maxSavedTrips));
  renderSavedTrips(0);
}

function renderSavedTrips(selectIndex = null) {
  const select = $('#saved-trips');
  const list = storage.get(CONFIG.storageKeys.savedTrips, []);
  select.innerHTML = `<option value="">${list.length ? 'Saved trips…' : 'No saved trips yet'}</option>`
    + list.map((s, i) => `<option value="${i}">${escapeHtml(tripLabel(s.trip))}</option>`).join('');
  setUnavailable(select, !list.length);
  if (selectIndex != null && list[selectIndex]) select.value = String(selectIndex);
  setUnavailable($('#delete-saved'), select.value === '');
}

function savePrefs() { storage.set(CONFIG.storageKeys.prefs, state.prefs); }

/* ==========================================================================
   Weather along the route
   Each leg (stop → next stop) gets a driving route from OSRM, sampled every
   ~80 km. Every sample point gets the hourly forecast for the hour you'd
   reach it, assuming you leave at the chosen time on the travel day.
   ========================================================================== */
const routeCache = new Map();   // "lon,lat;lon,lat" → route (routes don't change, weather does)
let routeMap = null;            // Leaflet map, created the first time it's shown
let routeLayer = null;
let routeFitKey = '';

const toRad = (d) => (d * Math.PI) / 180;
function haversineKm([lon1, lat1], [lon2, lat2]) {
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

/* Offset (ms) of an IANA time zone from UTC at a given instant. */
function zoneOffsetMs(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}

/* "2026-11-28" + "09:00" in America/Chicago → UTC milliseconds. */
function zonedToUtc(dateISO, hhmm, timeZone) {
  const [y, m, d] = dateISO.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, h, mi);
  try {
    const first = wall - zoneOffsetMs(wall, timeZone);
    return wall - zoneOffsetMs(first, timeZone);
  } catch {
    return new Date(y, m - 1, d, h, mi).getTime();   // unknown zone: use this device's
  }
}

const addDaysISO = (iso, n) => {
  const d = parseISODate(iso);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/* Clock time at a point, using that point's UTC offset from the forecast. */
function fmtClockAt(utcMs, offsetSec, withDay = false) {
  return new Date(utcMs + offsetSec * 1000).toLocaleString(undefined, {
    timeZone: 'UTC', hour: 'numeric', minute: '2-digit', ...(withDay ? { weekday: 'short' } : {}),
  });
}
const isoAt = (utcMs) => new Date(utcMs).toISOString();
/* Short zone name such as "CST" (falls back to "GMT-6" where the browser has no abbreviation). */
function zoneName(utcMs, timeZone) {
  if (!timeZone) return '';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
      .formatToParts(new Date(utcMs)).find((x) => x.type === 'timeZoneName')?.value || '';
  } catch { return ''; }
}

const fmtDistance = (km) => (state.prefs.windUnit === 'mph'
  ? `${Math.round(km * 0.621371).toLocaleString()} mi`
  : `${Math.round(km).toLocaleString()} km`);
function fmtDuration(sec) {
  const mins = Math.round(sec / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

function roadName(step) {
  const ref = (step?.ref || '').split(';')[0].trim();
  if (ref) return ref.replace(/^([A-Z]+) (\d)/, '$1-$2');   // "I 90" → "I-90"
  return step?.name || 'local roads';
}

/* Fetch a driving route between two places (cached). Never throws. */
async function fetchRoute(a, b) {
  const coords = `${a.longitude.toFixed(5)},${a.latitude.toFixed(5)};${b.longitude.toFixed(5)},${b.latitude.toFixed(5)}`;
  if (routeCache.has(coords)) return routeCache.get(coords);
  let route;
  try {
    const data = await getJSON(`${CONFIG.routeUrl}/${coords}?overview=simplified&geometries=geojson&steps=true`);
    const r = data.routes?.[0];
    // OSRM snaps each end to the nearest road anywhere, even across an ocean;
    // a far-off snap means there's no real driving route.
    const snappedFar = (data.waypoints || []).some((w) => w.distance > CONFIG.route.maxSnapKm * 1000);
    if (data.code !== 'Ok' || !r || snappedFar) route = { status: 'noRoute' };
    else route = { status: 'ok', ...sampleRoute(r) };
  } catch (err) {
    const e = asApiError(err);
    // OSRM answers 400 with code "NoRoute" when the two places aren't connected by road.
    route = e.status === 400 ? { status: 'noRoute' } : { status: 'error', error: e };
  }
  if (route.status !== 'error') routeCache.set(coords, route);
  return route;
}

/* Turn an OSRM route into evenly spaced sample points with time offsets and road names. */
function sampleRoute(r) {
  const coords = r.geometry.coordinates;
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversineKm(coords[i - 1], coords[i]));
  const lineKm = cum[cum.length - 1] || 1;
  const totalKm = r.distance / 1000;

  // Where each step (maneuver) starts and ends, in km along the route.
  const steps = [];
  let at = 0;
  r.legs[0].steps.forEach((s) => { steps.push({ from: at, to: at + s.distance / 1000, s }); at += s.distance / 1000; });
  // Name the road you're on: skip the very short connector steps.
  const roadAt = (km) => {
    const hit = steps.find((x) => km >= x.from && km <= x.to) || steps[steps.length - 1];
    if (hit && hit.to - hit.from < 1) {
      const longer = steps.filter((x) => x.to - x.from >= 1)
        .sort((p, q) => Math.abs((p.from + p.to) / 2 - km) - Math.abs((q.from + q.to) / 2 - km))[0];
      return roadName(longer?.s || hit.s);
    }
    return roadName(hit?.s);
  };

  const n = Math.min(CONFIG.route.maxSamples, Math.max(1, Math.round(totalKm / CONFIG.route.sampleEveryKm)));
  const points = [];
  for (let k = 0; k <= n; k++) {
    const frac = k / n;
    const target = frac * lineKm;
    let i = cum.findIndex((c) => c >= target);
    if (i <= 0) i = 1;
    const seg = cum[i] - cum[i - 1] || 1;
    const t = Math.min(1, Math.max(0, (target - cum[i - 1]) / seg));
    const [lon1, lat1] = coords[i - 1];
    const [lon2, lat2] = coords[Math.min(i, coords.length - 1)];
    points.push({
      lon: lon1 + (lon2 - lon1) * t,
      lat: lat1 + (lat2 - lat1) * t,
      km: frac * totalKm,
      offsetSec: frac * r.duration,       // OSRM gives total time; spread it by distance
      road: k === 0 ? 'Start' : k === n ? 'Arrive' : roadAt(frac * totalKm),
    });
  }
  return { line: coords.map(([lon, lat]) => [lat, lon]), distanceKm: totalKm, durationSec: r.duration, points };
}

/* Hourly forecast for every sample point on a leg, in one request. */
async function fetchRouteWeather(points, startDate, endDate) {
  const url = new URL(CONFIG.forecastUrl);
  url.search = new URLSearchParams({
    latitude: points.map((p) => p.lat.toFixed(4)).join(','),
    longitude: points.map((p) => p.lon.toFixed(4)).join(','),
    timezone: 'auto',
    timeformat: 'unixtime',
    wind_speed_unit: 'ms',
    start_date: startDate,
    end_date: endDate,
    hourly: ['temperature_2m', 'precipitation', 'precipitation_probability', 'snowfall', 'weather_code',
      'wind_speed_10m', 'wind_gusts_10m', 'visibility', 'is_day'].join(','),
  });
  const data = await getJSON(url);
  return Array.isArray(data) ? data : [data];
}

/* The forecast hour closest to when you'd reach the point. */
function hourAt(loc, etaMs) {
  const h = loc?.hourly;
  if (!h?.time?.length) return null;
  const i = Math.round((etaMs / 1000 - h.time[0]) / 3600);
  if (i < 0 || i >= h.time.length) return null;
  const code = h.weather_code[i];
  if (code == null) return null;
  const cond = describeCode(code, h.is_day[i] !== 0);
  return {
    temp: h.temperature_2m[i],
    precip: h.precipitation[i] ?? 0,
    pop: h.precipitation_probability?.[i] ?? null,
    snow: h.snowfall?.[i] ?? 0,
    wind: h.wind_speed_10m[i] ?? 0,
    gust: h.wind_gusts_10m?.[i] ?? null,
    visibility: h.visibility?.[i] ?? null,
    code,
    description: cond.description,
    icon: cond.icon,
  };
}

/* Driving hazards for one forecast hour, most serious first. */
function routeHazards(w) {
  if (!w) return [];
  const T = ROUTE_THRESHOLDS;
  const S = WARNING_THRESHOLDS.severeSky;
  const out = [];
  const add = (level, text) => { if (level) out.push({ level, text }); };
  add(inRanges(w.code, S.severe) ? 'severe' : inRanges(w.code, S.warning) ? 'warning' : null, w.description);
  add(levelFor(msToKmh(w.wind), T.wind), `Wind ${fmtWind(w.wind)}`);
  if (w.gust != null) add(levelFor(msToKmh(w.gust), T.gust), `Gusts ${fmtWind(w.gust)}`);
  add(levelFor(w.snow, T.snowCm), `Snow ${w.snow.toFixed(1)} cm/h`);
  if (!w.snow) add(levelFor(w.precip, T.precipMm), `Rain ${fmtPrecip(w.precip)}/h`);
  if (w.temp <= T.iceC && w.precip > 0 && !out.length) add('warning', 'Icy roads possible');
  if (w.visibility != null) {
    add(levelFor(w.visibility, T.visibilityM, true),
      `Visibility ${state.prefs.windUnit === 'mph' ? `${(w.visibility / 1609).toFixed(1)} mi` : `${(w.visibility / 1000).toFixed(1)} km`}`);
  }
  return out.sort((a, b) => (a.level === 'severe' ? -1 : 0) - (b.level === 'severe' ? -1 : 0));
}
const worstLevel = (hazards) => (hazards.some((h) => h.level === 'severe') ? 'severe' : hazards.length ? 'warning' : 'ok');

/* Route + weather for every leg. Runs after the cities load, and again when the leave time changes. */
async function trackRoute(gen = state.generation) {
  const rs = state.results;
  if (rs.length < 2) { state.route = null; renderRoute(); return; }
  const departTime = CONFIG.route.defaultDepartTime;

  state.route = {
    legs: rs.slice(1).map((to, j) => ({
      index: j + 1,
      fromName: rs[j].current?.shortName || rs[j].entry.query,
      toName: to.current?.shortName || to.entry.query,
      travelDate: rs[j].entry.end,   // the Leave date of the stop you're driving from
      status: 'loading',
    })),
  };
  renderRoute();

  // Routes one at a time (the free OSRM server asks for gentle use); weather per leg as each route arrives.
  for (let j = 0; j < state.route.legs.length; j++) {
    const from = rs[j];
    const to = rs[j + 1];
    const leg = state.route.legs[j];
    if (!from.place || !to.place || !from.current) {
      Object.assign(leg, { status: 'missing' });
      renderRoute();
      continue;
    }
    const route = await fetchRoute(from.place, to.place);
    if (gen !== state.generation) return;
    if (route.status !== 'ok') {
      Object.assign(leg, { status: route.status, error: route.error, ends: [from.place, to.place] });
      renderRoute();
      continue;
    }

    const today = todayISO();
    let departUtc = zonedToUtc(leg.travelDate, departTime, from.current.timezone);
    const leavingNow = departUtc < Date.now();
    if (leavingNow) departUtc = Date.now();
    const lastDate = addDaysISO(today, CONFIG.fetchDays - 1);
    const startDate = leg.travelDate < today ? today : leg.travelDate;
    const endWanted = addDaysISO(startDate, Math.ceil((route.durationSec + 12 * 3600) / 86400));
    const endDate = endWanted > lastDate ? lastDate : endWanted;
    Object.assign(leg, { status: 'ok', route, departUtc, leavingNow, departTime });
    // Until the forecast says otherwise, show times in the departure city's zone.
    let homeOffset = 0;
    try { homeOffset = zoneOffsetMs(departUtc, from.current.timezone) / 1000; } catch { /* unknown zone */ }
    const noWeather = () => route.points.map((p) => ({ ...p, etaUtc: departUtc + p.offsetSec * 1000, wx: null, utcOffset: homeOffset }));

    if (startDate > lastDate) {
      leg.points = noWeather();
      leg.weather = 'beyond';
      renderRoute();
      continue;
    }
    try {
      const locs = await fetchRouteWeather(route.points, startDate, endDate);
      if (gen !== state.generation) return;
      leg.points = route.points.map((p, i) => {
        const etaUtc = departUtc + p.offsetSec * 1000;
        return { ...p, etaUtc, utcOffset: locs[i]?.utc_offset_seconds ?? homeOffset, tzAbbr: zoneName(etaUtc, locs[i]?.timezone) || locs[i]?.timezone_abbreviation || '', wx: hourAt(locs[i], etaUtc) };
      });
      leg.weather = leg.points.every((p) => p.wx) ? 'ok' : 'partial';
    } catch (err) {
      if (gen !== state.generation) return;
      leg.points = noWeather();
      leg.weather = 'error';
      leg.error = asApiError(err);
    }
    renderRoute();
  }
}

/* ---------- Rendering: route list ---------- */
function renderRoute() {
  const section = $('#route');
  const route = state.route;
  if (!route?.legs.length) { section.hidden = true; return; }
  const wasHidden = section.hidden;
  section.hidden = false;
  $('#route-legs').innerHTML = route.legs.map(routeLegHTML).join('');
  renderRouteMap(wasHidden);
}

function routeLegHTML(leg) {
  const title = `<h3>Leg ${leg.index} · ${escapeHtml(leg.fromName)} → ${escapeHtml(leg.toName)}</h3>`;
  const wrap = (body, extra = '') => `<article class="leg route-leg">${title}${extra}${body}</article>`;
  const travelDay = `<p class="route-summary">Travel day ${timeTag(leg.travelDate, fmtDay(leg.travelDate))}</p>`;

  switch (leg.status) {
    case 'loading': return wrap('<p class="note"><span class="spinner" aria-hidden="true"></span> Finding the driving route…</p>', travelDay);
    case 'missing': return wrap(`<p class="note">Weather for one of these cities didn't load, so this leg can't be mapped. Try that city again above.</p>`, travelDay);
    case 'noRoute': return wrap(`<p class="note">There's no driving route between ${escapeHtml(leg.fromName)} and ${escapeHtml(leg.toName)} (for example, it crosses an ocean). The map shows a straight dashed line instead.</p>`, travelDay);
    case 'error': return wrap(`<p class="note">${leg.error?.kind === 'rateLimit'
      ? 'The route service is busy. Refresh in a minute to try again.'
      : leg.error?.kind === 'network' ? "The driving route couldn't load. Check your connection and refresh."
        : 'The route service is temporarily unavailable. Refresh to try again.'}</p>`, travelDay);
    default: break;
  }

  const { route, points = [] } = leg;
  const startOff = points[0]?.utcOffset ?? 0;
  const endOff = points[points.length - 1]?.utcOffset ?? 0;
  const depart = timeTag(isoAt(leg.departUtc), fmtClockAt(leg.departUtc, startOff, true));
  const arriveUtc = leg.departUtc + route.durationSec * 1000;
  const arrive = timeTag(isoAt(arriveUtc), fmtClockAt(arriveUtc, endOff, true));
  const hazards = points.map((p) => routeHazards(p.wx));
  const flagged = hazards.filter((h) => h.length).length;
  const level = worstLevel(hazards.flat());
  const badge = leg.weather === 'ok' || leg.weather === 'partial'
    ? `<span class="pill ${level === 'severe' ? 'danger' : level === 'warning' ? 'warn' : 'zero'}">${flagged
      ? `${flagged} stretch${flagged === 1 ? '' : 'es'} with hazards` : 'No driving hazards'}</span>`
    : '';

  const summary = `<p class="route-summary">${fmtDistance(route.distanceKm)} · about ${fmtDuration(route.durationSec)} driving ·
    ${leg.leavingNow ? 'Leaving now' : `Leaving ${depart}`}, arriving around ${arrive} ${badge}</p>`;

  let note = '';
  if (leg.weather === 'beyond') note = `<p class="note">The hourly forecast only reaches ${CONFIG.fetchDays} days ahead, so weather along this leg isn't available yet.</p>`;
  else if (leg.weather === 'partial') note = '<p class="note">Part of this drive is beyond the forecast range, so some points have no weather yet.</p>';
  else if (leg.weather === 'error') {
    note = `<p class="note">${leg.error?.kind === 'network' ? "Weather along the route couldn't load. Check your connection and refresh."
      : leg.error?.kind === 'rateLimit' ? 'Weather along the route is paused: too many requests. Refresh in a minute.'
        : 'Weather along the route is temporarily unavailable. Refresh to try again.'}</p>`;
  }

  const rows = points.map((p, i) => {
    const w = p.wx;
    const hz = hazards[i];
    const lvl = worstLevel(hz);
    // Label the time zone at the start and wherever the drive crosses into a new one.
    const zoneChanged = p.tzAbbr && (i === 0 || p.utcOffset !== points[i - 1].utcOffset);
    const when = timeTag(isoAt(p.etaUtc), `${fmtClockAt(p.etaUtc, p.utcOffset, i === 0 || i === points.length - 1)}${zoneChanged ? ` ${escapeHtml(p.tzAbbr)}` : ''}`);
    const wx = w ? `
        ${iconHTML(w.icon, w.description)}
        <span class="rp-sky">${escapeHtml(w.description)}
          <span class="rp-meta"><span class="nw">${fmtTemp(w.temp)}</span>
          <span class="nw"><span aria-hidden="true">💧</span><span class="sr-only">Precipitation</span> ${fmtPrecip(w.precip)}${w.pop != null && w.pop >= 10 ? ` · ${Math.round(w.pop)}%` : ''}</span>
          <span class="nw"><span aria-hidden="true">💨</span><span class="sr-only">Wind</span> ${fmtWind(w.wind)}</span></span>
        </span>` : '<span class="rp-sky rp-meta">No forecast yet</span>';
    const flags = hz.length
      ? `<ul class="rp-flags">${hz.map((h) => `<li class="pill ${h.level === 'severe' ? 'danger' : 'warn'}">${escapeHtml(h.text)}</li>`).join('')}</ul>`
      : '';
    return `
      <li class="route-point ${lvl}">
        <span class="rp-when"><strong>${when}</strong><span class="rp-meta">${i === 0 ? 'Start' : fmtDistance(p.km)}</span></span>
        <span class="rp-where">${escapeHtml(i === 0 ? leg.fromName : i === points.length - 1 ? leg.toName : p.road)}</span>
        <span class="rp-wx">${wx}</span>
        ${flags}
      </li>`;
  }).join('');

  return wrap(`${note}<ol class="route-points">${rows}</ol>`, summary);
}

/* ---------- Rendering: map ---------- */
function cssColor(name) {
  return `rgb(${getComputedStyle(document.documentElement).getPropertyValue(name).trim()})`;
}

function renderRouteMap(justShown) {
  const el = $('#route-map');
  if (typeof L === 'undefined') {           // map library didn't load (offline, blocked)
    el.hidden = true;
    return;
  }
  if (!routeMap) {
    routeMap = L.map(el, { scrollWheelZoom: false, zoomSnap: 0.5 });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(routeMap);
    routeLayer = L.layerGroup().addTo(routeMap);
    routeMap.setView([39.8, -98.6], 4);
  }
  if (justShown) routeMap.invalidateSize();

  const accent = cssColor('--rgb-accent');
  const success = cssColor('--rgb-success');
  const error = cssColor('--rgb-error');
  const text = cssColor('--rgb-text');
  const bg = cssColor('--rgb-bg');
  routeLayer.clearLayers();
  const bounds = [];        // drivable routes (an ocean-crossing line would shrink them to a speck)
  const pinBounds = [];

  state.route.legs.forEach((leg) => {
    if (leg.status === 'ok') {
      L.polyline(leg.route.line, { color: accent, weight: 5, opacity: 0.8 }).addTo(routeLayer);
      bounds.push(...leg.route.line);
      (leg.points || []).forEach((p, i) => {
        if (i === 0 || i === leg.points.length - 1) return;   // the stop pins cover the ends
        const hz = routeHazards(p.wx);
        const lvl = worstLevel(hz);
        const color = !p.wx ? text : lvl === 'ok' ? success : error;
        const marker = L.circleMarker([p.lat, p.lon], {
          radius: 7, color, weight: 3, fillColor: lvl === 'severe' ? error : bg, fillOpacity: 1, opacity: p.wx ? 1 : 0.4,
        });
        const when = fmtClockAt(p.etaUtc, p.utcOffset, true);
        marker.bindPopup(`<strong>${escapeHtml(p.road)}</strong><br>${escapeHtml(when)} · ${fmtDistance(p.km)} from ${escapeHtml(leg.fromName)}<br>${p.wx
          ? `${p.wx.icon} ${escapeHtml(p.wx.description)} · ${fmtTemp(p.wx.temp)} · ${fmtWind(p.wx.wind)}${hz.length ? `<br><strong>${hz.map((h) => escapeHtml(h.text)).join(' · ')}</strong>` : ''}`
          : 'No forecast yet'}`);
        marker.addTo(routeLayer);
      });
    } else if (leg.status === 'noRoute' && leg.ends) {
      const line = leg.ends.map((p) => [p.latitude, p.longitude]);
      L.polyline(line, { color: text, weight: 2, opacity: 0.5, dashArray: '6 8' }).addTo(routeLayer);
    }
  });

  state.results.forEach((r, i) => {
    if (!r.place) return;
    const ll = [r.place.latitude, r.place.longitude];
    pinBounds.push(ll);
    L.marker(ll, {
      icon: L.divIcon({ className: `stop-pin ${r.entry.role}`, html: `<span>${i === 0 ? 'S' : i}</span>`, iconSize: [28, 28], iconAnchor: [14, 14] }),
      title: `${i === 0 ? 'Start' : `Stop ${i}`}: ${r.current?.name || r.entry.query}`,
      keyboard: false,
    }).addTo(routeLayer);
  });

  // Re-fit only when the set of stops changes, not on every unit toggle.
  const key = state.results.map((r) => r.place ? `${r.place.latitude},${r.place.longitude}` : '').join('|')
    + state.route.legs.map((l) => l.status).join('');
  const fit = bounds.length ? bounds : pinBounds;
  if (fit.length && key !== routeFitKey) {
    routeFitKey = key;
    routeMap.fitBounds(fit, { padding: [32, 32], maxZoom: 10 });
  }
}

/* ==========================================================================
   Events & init
   ========================================================================== */
function onSubmit(e) {
  e.preventDefault();
  $$('[data-error-for]').forEach((el) => state.touched.add(el.dataset.errorFor));
  if (!validateAndRender() || state.busy) return;
  state.trip = readTrip();
  saveTrip(state.trip);
  state.lastUpdated = null;
  trackTrip();
}

function bindEvents() {
  const form = $('#trip-form');
  form.addEventListener('submit', onSubmit);
  form.addEventListener('input', () => validateAndRender());
  form.addEventListener('change', (e) => {
    if (e.target.id) state.touched.add(e.target.id);
    validateAndRender();
  });
  form.addEventListener('focusout', (e) => {
    if (e.target.matches('input') && e.target.id) {
      state.touched.add(e.target.id);
      validateAndRender();
    }
  });

  $('#departure-date').addEventListener('change', (e) => {
    const firstArrive = $('.dest-row [name="start"]');
    if (firstArrive && !firstArrive.value && e.target.value) {
      firstArrive.value = e.target.value;
      validateAndRender();
    }
  });
  $('#add-destination').addEventListener('click', () => {
    fillPreviousLeave();
    const row = addDestinationRow();
    $('[name="city"]', row).focus();
  });
  $('#destination-rows').addEventListener('click', (e) => {
    const btn = e.target.closest('.remove-row');
    if (btn && !isUnavailable(btn)) removeDestinationRow(btn.closest('.dest-row'));
  });

  $('#saved-trips').addEventListener('change', (e) => {
    const list = storage.get(CONFIG.storageKeys.savedTrips, []);
    const item = list[Number(e.target.value)];
    setUnavailable($('#delete-saved'), e.target.value === '');
    if (!item) return;
    fillForm(item.trip);
    $$('[data-error-for]').forEach((el) => state.touched.add(el.dataset.errorFor));
    validateAndRender();
  });
  $('#delete-saved').addEventListener('click', (e) => {
    if (isUnavailable(e.currentTarget) || $('#saved-trips').value === '') return;
    const idx = Number($('#saved-trips').value);
    const list = storage.get(CONFIG.storageKeys.savedTrips, []);
    if (Number.isNaN(idx) || !list[idx]) return;
    list.splice(idx, 1);
    storage.set(CONFIG.storageKeys.savedTrips, list);
    renderSavedTrips();
  });

  $$('[data-pref]').forEach((btn) => btn.addEventListener('click', () => {
    state.prefs[btn.dataset.pref] = btn.dataset.value;
    savePrefs();
    renderPrefs();
    renderAll();   // re-render from cached data — no new requests
  }));

  $('#auto-refresh').addEventListener('change', (e) => {
    state.prefs.autoRefresh = e.target.checked;
    savePrefs();
    if (state.prefs.autoRefresh && state.lastUpdated && Date.now() - state.lastUpdated >= CONFIG.autoRefreshMs) trackTrip();
    else scheduleAutoRefresh();
    renderStatus();
  });
  $('#refresh-btn').addEventListener('click', (e) => { if (!isUnavailable(e.currentTarget)) trackTrip(); });

  $('#cards').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-retry]');
    if (btn) retryCity(Number(btn.dataset.retry));
  });

  // Timers are throttled in background tabs; catch up when the tab returns.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || state.busy) return;
    if (state.prefs.autoRefresh && state.lastUpdated && Date.now() - state.lastUpdated >= CONFIG.autoRefreshMs) trackTrip();
  });
  setInterval(renderStatus, 60 * 1000);
}

function init() {
  clearSavedData();
  state.prefs = { ...DEFAULT_PREFS, theme: systemTheme() };
  fillForm(null);
  bindEvents();
  renderPrefs();
  renderSavedTrips();
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', init);
  // Coming back with the browser's Back button can restore the old page from memory;
  // reload instead so every visit starts over.
  window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
}
