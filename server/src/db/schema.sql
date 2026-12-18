CREATE TABLE IF NOT EXISTS airports (
  iata TEXT PRIMARY KEY,
  icao TEXT,
  name TEXT NOT NULL,
  lat REAL,
  lon REAL
);

CREATE TABLE IF NOT EXISTS aircraft_state (
  hex TEXT PRIMARY KEY,
  reg TEXT,
  type TEXT,
  flt TEXT,
  airline TEXT,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  alt_ft INTEGER,
  gs_kt INTEGER,
  hdg INTEGER,
  on_ground INTEGER NOT NULL,
  orig TEXT,
  dest TEXT,
  ts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS aircraft_state_reg ON aircraft_state(reg);

-- Sampled aircraft state timeline for rotation replay and stale-state ETA fallback.
CREATE TABLE IF NOT EXISTS aircraft_state_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hex TEXT NOT NULL,
  reg TEXT,
  flt TEXT,
  airline TEXT,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  alt_ft INTEGER,
  gs_kt INTEGER,
  hdg INTEGER,
  on_ground INTEGER NOT NULL,
  orig TEXT,
  dest TEXT,
  ts INTEGER NOT NULL,
  observed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS state_history_hex_observed
  ON aircraft_state_history(hex, observed_at DESC);
CREATE INDEX IF NOT EXISTS state_history_reg_observed
  ON aircraft_state_history(reg, observed_at DESC);
CREATE INDEX IF NOT EXISTS state_history_flt_observed
  ON aircraft_state_history(flt, observed_at DESC);

-- Point-in-time hourly weather forecasts fetched from Open-Meteo for each airport.
CREATE TABLE IF NOT EXISTS weather_forecast (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  airport TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  valid_at INTEGER NOT NULL,
  precipitation_mm REAL,
  showers_mm REAL,
  wind_kt REAL,
  gust_kt REAL,
  visibility_m REAL,
  weather_code INTEGER,
  UNIQUE(airport, fetched_at, valid_at)
);

CREATE INDEX IF NOT EXISTS weather_airport_valid
  ON weather_forecast(airport, valid_at, fetched_at DESC);
CREATE INDEX IF NOT EXISTS weather_fetched_at
  ON weather_forecast(fetched_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hex TEXT NOT NULL,
  reg TEXT,
  flt TEXT,
  airline TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('DEP','ARR')),
  airport TEXT NOT NULL,
  dest TEXT,
  ts INTEGER NOT NULL,
  sched_ts INTEGER,
  UNIQUE(hex, kind, ts)
);

CREATE INDEX IF NOT EXISTS events_lookup ON events(kind, airport, flt, ts);
CREATE INDEX IF NOT EXISTS events_airport_ts ON events(airport, kind, ts);

CREATE TABLE IF NOT EXISTS poll_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  aircraft INTEGER,
  error TEXT
);

CREATE INDEX IF NOT EXISTS poll_log_ok_ts ON poll_log(ok, ts);

-- Point-in-time forecast audit: one row per candidate returned by /api/search,
-- storing raw model output before any later calibration.
CREATE TABLE IF NOT EXISTS forecast_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  forecast_key TEXT NOT NULL UNIQUE,
  issued_at INTEGER NOT NULL,
  target_ts INTEGER NOT NULL,
  target_date TEXT NOT NULL,
  horizon_min INTEGER,
  flt TEXT NOT NULL,
  airline TEXT,
  origin TEXT NOT NULL,
  dest TEXT NOT NULL,
  at_min INTEGER,
  p10 INTEGER,
  p50 INTEGER,
  p90 INTEGER,
  safe_by INTEGER,
  n INTEGER,
  score REAL,
  tail_reg TEXT,
  tail_status TEXT,
  tail_adjusted INTEGER,
  feed_stale INTEGER,
  event_max_id INTEGER,
  model_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  wx_origin_precip_mm REAL,
  wx_origin_wind_kt REAL,
  wx_origin_gust_kt REAL,
  wx_origin_visibility_m REAL,
  wx_origin_code INTEGER,
  wx_origin_valid_at INTEGER,
  wx_origin_fetched_at INTEGER,
  wx_dest_precip_mm REAL,
  wx_dest_wind_kt REAL,
  wx_dest_gust_kt REAL,
  wx_dest_visibility_m REAL,
  wx_dest_code INTEGER,
  wx_dest_valid_at INTEGER,
  wx_dest_fetched_at INTEGER
);

CREATE INDEX IF NOT EXISTS forecast_log_target ON forecast_log(target_date, flt);
CREATE INDEX IF NOT EXISTS forecast_log_model ON forecast_log(model_version, target_date);

-- Resolved actuals for a logged forecast; unscored forecasts have no row.
CREATE TABLE IF NOT EXISTS forecast_outcome (
  forecast_id INTEGER PRIMARY KEY REFERENCES forecast_log(id),
  actual_ts INTEGER,
  actual_min INTEGER,
  residual_min INTEGER,
  in_interval INTEGER,
  early INTEGER,
  outcome TEXT,
  matched_by TEXT,
  scored_at INTEGER
);

CREATE INDEX IF NOT EXISTS forecast_outcome_outcome ON forecast_outcome(outcome);

-- Point-in-time scheduled departures harvested from FR24 snapshots.
CREATE TABLE IF NOT EXISTS scheduled_flights (flt TEXT NOT NULL, orig TEXT NOT NULL, dest TEXT NOT NULL, sched_ts INTEGER NOT NULL, source TEXT, fetched_at INTEGER, PRIMARY KEY (flt, orig, dest, sched_ts));
CREATE INDEX IF NOT EXISTS scheduled_flights_lookup ON scheduled_flights(flt, orig, dest, sched_ts);

-- Point-in-time TAF advisories with pre-computed aviation impact signals.
CREATE TABLE IF NOT EXISTS aviation_advisories (id INTEGER PRIMARY KEY AUTOINCREMENT, airport TEXT NOT NULL, icao TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('taf')), fetched_at INTEGER NOT NULL, issued_at INTEGER, valid_from INTEGER, valid_to INTEGER, raw_text TEXT NOT NULL, min_visibility_m INTEGER, max_gust_kt INTEGER, has_convective INTEGER NOT NULL DEFAULT 0, has_precip INTEGER NOT NULL DEFAULT 0, UNIQUE(airport, source, fetched_at, valid_from, raw_text));
CREATE INDEX IF NOT EXISTS aviation_advisories_lookup ON aviation_advisories(airport, valid_from, valid_to, fetched_at DESC);
CREATE INDEX IF NOT EXISTS aviation_advisories_fetched ON aviation_advisories(fetched_at);
