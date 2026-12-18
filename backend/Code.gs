/**
 * ============================================================================
 * RouteLab v3 — Google Apps Script Proxy for AeroDataBox (RapidAPI)
 * ============================================================================
 * Features:
 *   - Supports both Departure (default) and Arrival (?direction=Arrival) queries
 *   - 2-tier caching:
 *       Tier 1: CacheService (6-hour TTL, gzipped Base64 with auto-chunking)
 *       Tier 2: Google Sheet "FlightCache" tab (6-hour TTL, gzipped Base64)
 *   - Caches the FULL airport-day schedule before applying ?to= or ?from= filters
 *     so subsequent routes touching the same airport/date cost 0 API units
 *   - Logs every request to "UsageLog" tab with "ALL DEP cached (X matched)"
 *     or "ALL ARR cached (X matched)" format
 *   - Supports ?refresh=1 to force a live AeroDataBox refresh
 *
 * Setup:
 *   1. Open Extensions -> Apps Script in a Google Sheet.
 *   2. Paste this file into Code.gs.
 *   3. Project Settings -> Script Properties -> add AERODATABOX_API_KEY
 *      (your RapidAPI X-RapidAPI-Key for aerodatabox.p.rapidapi.com).
 *   4. Deploy -> New deployment -> Web app (Execute as: Me, Access: Anyone).
 *   5. Paste the resulting /exec URL into RouteLab -> Backend tab.
 * ============================================================================
 */

var CONFIG = {
  RAPIDAPI_HOST: 'aerodatabox.p.rapidapi.com',
  CACHE_TTL_SEC: 6 * 60 * 60,        // 6 hours
  CACHE_TTL_MS: 6 * 60 * 60 * 1000,  // 6 hours
  MAX_CACHE_CHUNK: 85000,            // safe under CacheService 100KB limit
  MAX_SHEET_CELL: 45000,             // safe under Google Sheets 50k char limit
  FLIGHT_CACHE_SHEET: 'FlightCache',
  USAGE_LOG_SHEET: 'UsageLog',
  UNITS_PER_WINDOW: 2                // AeroDataBox: 2 units per 12h FIDS window
};

/**
 * Web App GET entrypoint.
 * Query params:
 *   - airport   (required): 3-letter IATA code (e.g. DOH, LHR, MIA)
 *   - date      (required): YYYY-MM-DD
 *   - direction (optional): "Departure" (default) or "Arrival"
 *   - to        (optional): comma-separated destination IATAs (for Departure)
 *   - from      (optional): comma-separated origin IATAs (for Arrival)
 *   - refresh   (optional): "1" or "true" to bypass both cache layers
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var airport = String(params.airport || '').trim().toUpperCase();
    var date = String(params.date || '').trim();
    var rawDir = String(params.direction || 'Departure').trim().toLowerCase();
    var direction = (rawDir === 'arrival' || rawDir === 'arr') ? 'Arrival' : 'Departure';
    var forceRefresh = (params.refresh === '1' || params.refresh === 'true');

    if (!/^[A-Z]{3}$/.test(airport)) {
      return jsonResponse({ status: 'error', message: 'Invalid or missing 3-letter airport IATA code.' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return jsonResponse({ status: 'error', message: 'Invalid or missing date (expected YYYY-MM-DD).' });
    }

    var toFilter = parseIataList(params.to);
    var fromFilter = parseIataList(params.from);

    // Cache key convention:
    //   Departure -> "{AIRPORT}_{DATE}"
    //   Arrival   -> "ARR_{AIRPORT}_{DATE}"
    var cacheKey = (direction === 'Arrival')
      ? ('ARR_' + airport + '_' + date)
      : (airport + '_' + date);

    var allFlights = null;
    var cacheSource = 'live';
    var unitsSpent = 0;

    if (!forceRefresh) {
      allFlights = readMemoryCache(cacheKey);
      if (allFlights !== null) {
        cacheSource = 'memory';
      } else {
        allFlights = readSheetCache(cacheKey);
        if (allFlights !== null) {
          cacheSource = 'sheet';
          writeMemoryCache(cacheKey, allFlights);
        }
      }
    }

    if (allFlights === null) {
      var fetched = fetchAeroDataBoxDay(airport, date, direction);
      allFlights = fetched.flights;
      unitsSpent = fetched.unitsSpent;
      cacheSource = 'live';

      writeMemoryCache(cacheKey, allFlights);
      writeSheetCache(cacheKey, allFlights);
    }

    // Apply post-cache filtering so the full airport-day stays cached
    var matched = allFlights;
    if (direction === 'Departure' && toFilter.length > 0) {
      var toSet = {};
      for (var i = 0; i < toFilter.length; i++) toSet[toFilter[i]] = true;
      matched = allFlights.filter(function (f) { return !!toSet[f.to]; });
    } else if (direction === 'Arrival' && fromFilter.length > 0) {
      var fromSet = {};
      for (var j = 0; j < fromFilter.length; j++) fromSet[fromFilter[j]] = true;
      matched = allFlights.filter(function (f) { return !!fromSet[f.from]; });
    }

    var dirTag = (direction === 'Arrival') ? 'ARR' : 'DEP';
    var destFilterLog = 'ALL ' + dirTag + ' cached (' + matched.length + ' matched)';

    logUsage({
      airport: airport,
      date: date,
      direction: direction,
      destFilter: destFilterLog,
      cacheSource: cacheSource,
      unitsSpent: unitsSpent,
      totalCached: allFlights.length,
      matchedCount: matched.length
    });

    return jsonResponse({
      status: 'ok',
      version: '3.0',
      airport: airport,
      date: date,
      direction: direction,
      cached: cacheSource !== 'live',
      cacheSource: cacheSource,
      unitsSpent: unitsSpent,
      totalCached: allFlights.length,
      count: matched.length,
      flights: matched
    });
  } catch (err) {
    return jsonResponse({
      status: 'error',
      message: err && err.message ? err.message : String(err)
    });
  }
}

/**
 * Fetches two 12-hour FIDS windows from AeroDataBox for a full airport-day
 * and returns deduplicated, normalized flight objects.
 */
function fetchAeroDataBoxDay(airport, date, direction) {
  var props = PropertiesService.getScriptProperties();
  var apiKey = props.getProperty('AERODATABOX_API_KEY')
    || props.getProperty('RAPIDAPI_KEY')
    || props.getProperty('RAPID_API_KEY')
    || props.getProperty('AERODATABOX_KEY')
    || props.getProperty('ADB_API_KEY')
    || props.getProperty('API_KEY');
  if (!apiKey) {
    throw new Error('Missing AERODATABOX_API_KEY in Script Properties.');
  }

  var windows = [
    { from: date + 'T00:00', to: date + 'T11:59' },
    { from: date + 'T12:00', to: date + 'T23:59' }
  ];

  var rawList = [];
  var unitsSpent = 0;

  for (var w = 0; w < windows.length; w++) {
    var win = windows[w];
    var url = 'https://' + CONFIG.RAPIDAPI_HOST +
      '/flights/airports/iata/' + encodeURIComponent(airport) +
      '/' + encodeURIComponent(win.from) +
      '/' + encodeURIComponent(win.to) +
      '?withLeg=true' +
      '&direction=' + encodeURIComponent(direction) +
      '&withCancelled=false' +
      '&withCodeshared=false' +
      '&withCargo=false' +
      '&withPrivate=false' +
      '&withLocation=false';

    var resp = UrlFetchApp.fetch(url, {
      method: 'get',
      muteHttpExceptions: true,
      headers: {
        'X-RapidAPI-Key': apiKey,
        'X-RapidAPI-Host': CONFIG.RAPIDAPI_HOST
      }
    });

    var statusCode = resp.getResponseCode();
    if (statusCode === 204) {
      unitsSpent += CONFIG.UNITS_PER_WINDOW;
      continue;
    }
    if (statusCode < 200 || statusCode >= 300) {
      throw new Error('AeroDataBox HTTP ' + statusCode + ' (' + airport + ' ' + direction + '): ' + resp.getContentText().slice(0, 200));
    }

    unitsSpent += CONFIG.UNITS_PER_WINDOW;
    var body = resp.getContentText();
    if (!body) continue;

    var data = JSON.parse(body);
    var items = (direction === 'Arrival') ? (data.arrivals || []) : (data.departures || []);
    for (var i = 0; i < items.length; i++) {
      var norm = normalizeFlight(items[i], airport, direction);
      if (norm) rawList.push(norm);
    }
  }

  // Deduplicate by stable flight id
  var seen = {};
  var deduped = [];
  for (var k = 0; k < rawList.length; k++) {
    var f = rawList[k];
    if (!seen[f.id]) {
      seen[f.id] = true;
      deduped.push(f);
    }
  }

  // Sort chronologically by departure UTC
  deduped.sort(function (a, b) {
    return String(a.depUtc || '').localeCompare(String(b.depUtc || ''));
  });

  return { flights: deduped, unitsSpent: unitsSpent };
}

/**
 * Normalizes an AeroDataBox flight item for either Departure or Arrival direction.
 */
function normalizeFlight(item, queriedAirport, direction) {
  if (!item) return null;

  var dep = item.departure || {};
  var arr = item.arrival || {};
  var depAirport = (dep.airport && dep.airport.iata) ? String(dep.airport.iata).toUpperCase() : '';
  var arrAirport = (arr.airport && arr.airport.iata) ? String(arr.airport.iata).toUpperCase() : '';

  var fromIata = (direction === 'Arrival') ? depAirport : queriedAirport;
  var toIata = (direction === 'Arrival') ? queriedAirport : arrAirport;

  if (!fromIata || !toIata || fromIata === toIata) return null;

  var depTime = dep.scheduledTime || dep.revisedTime || dep.predictedTime || {};
  var arrTime = arr.scheduledTime || arr.revisedTime || arr.predictedTime || {};

  var depLocal = depTime.local || '';
  var arrLocal = arrTime.local || '';
  var depUtc = depTime.utc || '';
  var arrUtc = arrTime.utc || '';

  var durationMin = computeDurationMin(depUtc, arrUtc);
  var code = String(item.number || '').trim();
  var airline = (item.airline && item.airline.name) ? String(item.airline.name).trim() : '';
  var aircraft = (item.aircraft && item.aircraft.model) ? String(item.aircraft.model).trim() : '—';
  var depTerminal = dep.terminal ? String(dep.terminal).trim() : '—';
  var arrTerminal = arr.terminal ? String(arr.terminal).trim() : '—';

  var id = (code + '_' + fromIata + '_' + toIata + '_' + (depUtc || depLocal)).replace(/\s+/g, '');

  return {
    id: id,
    airline: airline || code.slice(0, 2) || 'Unknown Airline',
    code: code || 'N/A',
    from: fromIata,
    to: toIata,
    depLocal: depLocal,
    arrLocal: arrLocal,
    depUtc: depUtc,
    arrUtc: arrUtc,
    durationMin: durationMin,
    depTerminal: depTerminal,
    arrTerminal: arrTerminal,
    aircraft: aircraft
  };
}

function computeDurationMin(depUtc, arrUtc) {
  if (!depUtc || !arrUtc) return null;
  var d1 = Date.parse(String(depUtc).replace(' ', 'T'));
  var d2 = Date.parse(String(arrUtc).replace(' ', 'T'));
  if (isNaN(d1) || isNaN(d2) || d2 <= d1) return null;
  return Math.round((d2 - d1) / 60000);
}

/* ============================================================================
 * GZIP + BASE64 COMPRESSION HELPERS
 * ============================================================================ */

function compressJson(obj) {
  var jsonStr = JSON.stringify(obj);
  var blob = Utilities.newBlob(jsonStr, 'application/json', 'cache.json');
  var gz = Utilities.gzip(blob);
  return Utilities.base64Encode(gz.getBytes());
}

function decompressJson(b64) {
  var bytes = Utilities.base64Decode(b64);
  var gzBlob = Utilities.newBlob(bytes, 'application/x-gzip', 'cache.json.gz');
  var unzipped = Utilities.ungzip(gzBlob);
  return JSON.parse(unzipped.getDataAsString('UTF-8'));
}

/* ============================================================================
 * TIER 1: CACHE SERVICE (MEMORY CACHE)
 * ============================================================================ */

function readMemoryCache(cacheKey) {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(cacheKey + '__meta');
    if (!metaRaw) return null;

    var meta = JSON.parse(metaRaw);
    var chunks = [];
    for (var i = 0; i < meta.chunks; i++) {
      var part = cache.get(cacheKey + '__' + i);
      if (part === null) return null;
      chunks.push(part);
    }
    return decompressJson(chunks.join(''));
  } catch (err) {
    return null;
  }
}

function writeMemoryCache(cacheKey, flights) {
  try {
    var cache = CacheService.getScriptCache();
    var b64 = compressJson(flights);
    var chunkSize = CONFIG.MAX_CACHE_CHUNK;
    var count = Math.ceil(b64.length / chunkSize) || 1;
    var toPut = {};

    for (var i = 0; i < count; i++) {
      toPut[cacheKey + '__' + i] = b64.slice(i * chunkSize, (i + 1) * chunkSize);
    }
    toPut[cacheKey + '__meta'] = JSON.stringify({ chunks: count, savedAt: Date.now() });
    cache.putAll(toPut, CONFIG.CACHE_TTL_SEC);
  } catch (err) {
    // Non-fatal: Sheet cache still persists
  }
}

/* ============================================================================
 * TIER 2: GOOGLE SHEET CACHE ("FlightCache" TAB)
 * ============================================================================ */

function getOrCreateSheet(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (headers && headers.length) {
      sheet.appendRow(headers);
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function readSheetCache(cacheKey) {
  try {
    var sheet = getOrCreateSheet(CONFIG.FLIGHT_CACHE_SHEET, [
      'CacheKey', 'UpdatedAt', 'FlightCount', 'PayloadChunk1', 'PayloadChunk2', 'PayloadChunk3'
    ]);
    if (!sheet) return null;

    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return null;

    var values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues();
    var now = Date.now();

    for (var i = values.length - 1; i >= 0; i--) {
      if (String(values[i][0]) === cacheKey) {
        var updatedAt = Number(values[i][1] || 0);
        if (now - updatedAt > CONFIG.CACHE_TTL_MS) {
          return null;
        }
        var b64 = '';
        for (var c = 3; c < values[i].length; c++) {
          if (values[i][c]) b64 += String(values[i][c]);
        }
        if (!b64) return null;
        return decompressJson(b64);
      }
    }
    return null;
  } catch (err) {
    return null;
  }
}

function writeSheetCache(cacheKey, flights) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
    var sheet = getOrCreateSheet(CONFIG.FLIGHT_CACHE_SHEET, [
      'CacheKey', 'UpdatedAt', 'FlightCount', 'PayloadChunk1', 'PayloadChunk2', 'PayloadChunk3'
    ]);
    if (!sheet) return;

    var b64 = compressJson(flights);
    var chunks = [];
    for (var pos = 0; pos < b64.length; pos += CONFIG.MAX_SHEET_CELL) {
      chunks.push(b64.slice(pos, pos + CONFIG.MAX_SHEET_CELL));
    }
    if (!chunks.length) chunks.push('');

    var rowData = [cacheKey, Date.now(), flights.length].concat(chunks);
    var lastRow = sheet.getLastRow();
    var targetRow = -1;

    if (lastRow >= 2) {
      var keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (var i = 0; i < keys.length; i++) {
        if (String(keys[i][0]) === cacheKey) {
          targetRow = i + 2;
          break;
        }
      }
    }

    if (targetRow === -1) {
      sheet.appendRow(rowData);
    } else {
      var maxCols = Math.max(sheet.getLastColumn(), rowData.length);
      while (rowData.length < maxCols) rowData.push('');
      sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
    }
  } catch (err) {
    // Non-fatal
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

/* ============================================================================
 * USAGE LOGGING ("UsageLog" TAB)
 * ============================================================================ */

function logUsage(entry) {
  try {
    var sheet = getOrCreateSheet(CONFIG.USAGE_LOG_SHEET, [
      'Timestamp', 'Airport', 'Date', 'Direction', 'DestFilter', 'CacheSource', 'UnitsSpent', 'TotalCached', 'MatchedCount'
    ]);
    if (!sheet) return;
    sheet.appendRow([
      new Date().toISOString(),
      entry.airport,
      entry.date,
      entry.direction,
      entry.destFilter,
      entry.cacheSource,
      entry.unitsSpent,
      entry.totalCached,
      entry.matchedCount
    ]);
  } catch (err) {
    // Non-fatal
  }
}

/* ============================================================================
 * UTILITIES
 * ============================================================================ */

function parseIataList(raw) {
  if (!raw) return [];
  var parts = String(raw).toUpperCase().split(',');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var code = parts[i].trim();
    if (/^[A-Z]{3}$/.test(code)) out.push(code);
  }
  return out;
}

function jsonResponse(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
