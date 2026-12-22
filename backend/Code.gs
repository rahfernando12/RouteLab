/**
 * ============================================================================
 * RouteLab v4 — Unified Bucket Cache Proxy for AeroDataBox (RapidAPI)
 * ============================================================================
 * Features:
 *   - 12-hour AM (00:00–11:59) / PM (12:00–23:59) bucket caching:
 *       DEP_{IATA}_{DATE}_{AM|PM}
 *       ARR_{IATA}_{DATE}_{AM|PM}
 *       ROUTES_{IATA}
 *     with automatic legacy v2/v3 full-day key fallback ({IATA}_{DATE}, ARR_{IATA}_{DATE})
 *   - Tiered TTLs:
 *       <= 1 day ahead :  6h (21,600s)
 *       2–3 days ahead : 48h (172,800s)
 *       4+ days ahead  : 144h (6 days)
 *       ROUTES_{IATA}  : 168h (7 days)
 *   - ?action=routes&airport={IATA}           (Tier 3 daily route stats, 6u, 7d cache)
 *   - ?action=backToBase&current=...&base=... (Meet-in-the-Middle DEP_CUR ∩ ARR_BASE)
 *   - ?action=cacheStatus&keys=...            (0-unit cache inspection)
 *   - direction=Both with MEGA_HUBS truncation guard (< 265 flights)
 *   - Exact 9-column UsageLog & 4-column FlightCache schema compatibility
 *
 * Setup:
 *   1. Open Extensions -> Apps Script in your Google Sheet.
 *   2. Paste this file into Code.gs.
 *   3. Project Settings -> Script Properties -> AERODATABOX_API_KEY.
 *   4. Deploy -> Manage deployments -> New version (Execute as: Me, Access: Anyone).
 * ============================================================================
 */

var CONFIG = {
  VERSION: '4.0',
  RAPIDAPI_HOST: 'aerodatabox.p.rapidapi.com',
  MEM_MAX_TTL_SEC: 6 * 60 * 60,        // CacheService hard max is 6h (21600s)
  TTL_NEAR_MS: 6 * 60 * 60 * 1000,     // <= 1 day ahead: 6h
  TTL_MID_MS: 48 * 60 * 60 * 1000,     // 2–3 days ahead: 48h
  TTL_FAR_MS: 144 * 60 * 60 * 1000,    // 4+ days ahead: 144h (6d)
  TTL_ROUTES_MS: 168 * 60 * 60 * 1000, // ROUTES_{IATA}: 168h (7d)
  MAX_CACHE_CHUNK: 85000,              // safe under CacheService 100KB limit
  MAX_SHEET_CELL: 45000,               // safe under Google Sheets 50k char limit
  FLIGHT_CACHE_SHEET: 'FlightCache',
  USAGE_LOG_SHEET: 'UsageLog',
  UNITS_PER_WINDOW: 2,                 // AeroDataBox: 2 units per 12h FIDS window
  UNITS_ROUTES: 6,                     // AeroDataBox: 6 units for Tier 3 daily routes stats
  BOTH_TRUNCATION_LIMIT: 265           // If direction=Both returns >= 265 flights, split DEP/ARR
};

var MEGA_HUBS = {
  ATL: 1, DXB: 1, DFW: 1, LHR: 1, HND: 1, DEN: 1, IST: 1, LAX: 1, ORD: 1, DEL: 1,
  CDG: 1, CAN: 1, JFK: 1, AMS: 1, MAD: 1, FRA: 1, SIN: 1, ICN: 1, PVG: 1, CLT: 1,
  LAS: 1, MCO: 1, MIA: 1, PHX: 1, SEA: 1, SFO: 1, EWR: 1, DOH: 1, BKK: 1, BOM: 1,
  PEK: 1, HKG: 1, YYZ: 1, MEX: 1, CGK: 1, KUL: 1, MUC: 1, BCN: 1, FCO: 1, LGW: 1
};

/**
 * Web App GET entrypoint.
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var action = String(params.action || '').trim().toLowerCase();

    if (action === 'cachestatus') {
      return handleCacheStatus(params);
    }
    if (action === 'routes') {
      return handleRoutesAction(params);
    }
    if (action === 'backtobase') {
      return handleBackToBaseAction(params);
    }

    return handleScheduleRequest(params);
  } catch (err) {
    return jsonResponse({
      status: 'error',
      version: CONFIG.VERSION,
      message: err && err.message ? err.message : String(err)
    });
  }
}

/* ============================================================================
 * ACTION 1: STANDARD SCHEDULE REQUEST (AM/PM BUCKETS + direction=Both GUARD)
 * ============================================================================ */

function handleScheduleRequest(params) {
  var airport = String(params.airport || '').trim().toUpperCase();
  var date = String(params.date || '').trim();
  var rawDir = String(params.direction || 'Departure').trim().toLowerCase();
  var direction = (rawDir === 'arrival' || rawDir === 'arr')
    ? 'Arrival'
    : ((rawDir === 'both') ? 'Both' : 'Departure');
  var forceRefresh = (params.refresh === '1' || params.refresh === 'true');

  if (!/^[A-Z]{3}$/.test(airport)) {
    return jsonResponse({ status: 'error', message: 'Invalid or missing 3-letter airport IATA code.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({ status: 'error', message: 'Invalid or missing date (expected YYYY-MM-DD).' });
  }

  var buckets = resolveRequestedBuckets(params.bucket, params.fromTime, params.toTime);
  var toFilter = parseIataList(params.to);
  var fromFilter = parseIataList(params.from);
  var fromTime = normalizeHHMM(params.fromTime);
  var toTime = normalizeHHMM(params.toTime);

  var depFlights = [];
  var arrFlights = [];
  var totalUnits = 0;
  var sources = {};
  var totalCached = 0;

  for (var i = 0; i < buckets.length; i++) {
    var b = buckets[i];
    if (direction === 'Both') {
      var bothRes = getBothBucketFlights(airport, date, b, forceRefresh);
      depFlights = depFlights.concat(bothRes.departures);
      arrFlights = arrFlights.concat(bothRes.arrivals);
      totalUnits += bothRes.unitsSpent;
      sources[bothRes.cacheSource] = true;
      totalCached += bothRes.departures.length + bothRes.arrivals.length;
    } else {
      var res = getBucketFlights(airport, date, direction, b, forceRefresh);
      if (direction === 'Arrival') arrFlights = arrFlights.concat(res.flights);
      else depFlights = depFlights.concat(res.flights);
      totalUnits += res.unitsSpent;
      sources[res.cacheSource] = true;
      totalCached += res.flights.length;
    }
  }

  depFlights = dedupeAndSortFlights(depFlights);
  arrFlights = dedupeAndSortFlights(arrFlights);

  var matchedDep = applyPostFilters(depFlights, 'Departure', toFilter, fromFilter, fromTime, toTime);
  var matchedArr = applyPostFilters(arrFlights, 'Arrival', toFilter, fromFilter, fromTime, toTime);

  var cacheSourceLabel = Object.keys(sources).join('/') || 'live';
  var bucketTag = buckets.join('+');

  if (direction === 'Both') {
    logUsage({
      airport: airport,
      date: date,
      direction: 'Both',
      destFilter: 'ALL BOTH [' + bucketTag + '] cached (' + (matchedDep.length + matchedArr.length) + ' matched)',
      cacheSource: cacheSourceLabel,
      unitsSpent: totalUnits,
      totalCached: totalCached,
      matchedCount: matchedDep.length + matchedArr.length
    });

    return jsonResponse({
      status: 'ok',
      version: CONFIG.VERSION,
      airport: airport,
      date: date,
      direction: 'Both',
      buckets: buckets,
      cached: totalUnits === 0,
      cacheSource: cacheSourceLabel,
      unitsSpent: totalUnits,
      totalCached: totalCached,
      count: matchedDep.length + matchedArr.length,
      departures: matchedDep,
      arrivals: matchedArr,
      flights: matchedDep
    });
  }

  var matched = (direction === 'Arrival') ? matchedArr : matchedDep;
  var dirTag = (direction === 'Arrival') ? 'ARR' : 'DEP';

  logUsage({
    airport: airport,
    date: date,
    direction: direction,
    destFilter: 'ALL ' + dirTag + ' [' + bucketTag + '] cached (' + matched.length + ' matched)',
    cacheSource: cacheSourceLabel,
    unitsSpent: totalUnits,
    totalCached: totalCached,
    matchedCount: matched.length
  });

  return jsonResponse({
    status: 'ok',
    version: CONFIG.VERSION,
    airport: airport,
    date: date,
    direction: direction,
    buckets: buckets,
    cached: totalUnits === 0,
    cacheSource: cacheSourceLabel,
    unitsSpent: totalUnits,
    totalCached: totalCached,
    count: matched.length,
    flights: matched
  });
}

/* ============================================================================
 * ACTION 2: DAILY ROUTES STATS (?action=routes&airport={IATA}) — 6 UNITS, 7D TTL
 * ============================================================================ */

function handleRoutesAction(params) {
  var airport = String(params.airport || '').trim().toUpperCase();
  var forceRefresh = (params.refresh === '1' || params.refresh === 'true');

  if (!/^[A-Z]{3}$/.test(airport)) {
    return jsonResponse({ status: 'error', message: 'Invalid or missing 3-letter airport IATA code.' });
  }

  var cacheKey = 'ROUTES_' + airport;
  var payload = null;
  var cacheSource = 'live';
  var unitsSpent = 0;

  if (!forceRefresh) {
    payload = readMemoryCache(cacheKey);
    if (payload !== null) {
      cacheSource = 'memory';
    } else {
      payload = readSheetCache(cacheKey, CONFIG.TTL_ROUTES_MS);
      if (payload !== null) {
        cacheSource = 'sheet';
        writeMemoryCache(cacheKey, payload, CONFIG.TTL_ROUTES_MS);
      }
    }
  }

  if (payload === null) {
    payload = fetchAeroDataBoxRoutes(airport);
    unitsSpent = CONFIG.UNITS_ROUTES;
    cacheSource = 'live';
    writeMemoryCache(cacheKey, payload, CONFIG.TTL_ROUTES_MS);
    writeSheetCache(cacheKey, payload, (payload.routes || []).length);
  }

  var routeCount = (payload && payload.routes) ? payload.routes.length : 0;
  logUsage({
    airport: airport,
    date: new Date().toISOString().slice(0, 10),
    direction: 'Routes',
    destFilter: 'ROUTES_' + airport + ' (' + routeCount + ' destinations)',
    cacheSource: cacheSource,
    unitsSpent: unitsSpent,
    totalCached: routeCount,
    matchedCount: routeCount
  });

  return jsonResponse({
    status: 'ok',
    version: CONFIG.VERSION,
    action: 'routes',
    airport: airport,
    cached: cacheSource !== 'live',
    cacheSource: cacheSource,
    unitsSpent: unitsSpent,
    count: routeCount,
    routes: payload.routes || [],
    byTo: payload.byTo || {}
  });
}

function fetchAeroDataBoxRoutes(airport) {
  var apiKey = getApiKey();
  var url = 'https://' + CONFIG.RAPIDAPI_HOST +
    '/flights/airports/iata/' + encodeURIComponent(airport) +
    '/stats/routes/daily';

  var resp = UrlFetchApp.fetch(url, {
    method: 'get',
    muteHttpExceptions: true,
    headers: {
      'X-RapidAPI-Key': apiKey,
      'X-RapidAPI-Host': CONFIG.RAPIDAPI_HOST
    }
  });

  var code = resp.getResponseCode();
  if (code === 204) {
    return { routes: [], byTo: {} };
  }
  if (code < 200 || code >= 300) {
    throw new Error('AeroDataBox Routes HTTP ' + code + ' (' + airport + '): ' + resp.getContentText().slice(0, 200));
  }

  var body = resp.getContentText();
  var data = body ? JSON.parse(body) : {};
  var rawRoutes = data.routes || [];
  var routes = [];
  var byTo = {};

  for (var i = 0; i < rawRoutes.length; i++) {
    var r = rawRoutes[i];
    if (!r || !r.destination) continue;
    var destIata = String(r.destination.iata || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(destIata)) continue;

    var avgDaily = Number(r.averageDailyFlights || r.dailyFlights || 0);
    var ops = [];
    if (Array.isArray(r.operators)) {
      for (var j = 0; j < r.operators.length; j++) {
        var op = r.operators[j];
        if (!op) continue;
        ops.push({
          iata: String(op.iata || '').toUpperCase(),
          name: String(op.name || op.iata || '').trim()
        });
      }
    }

    var item = {
      to: destIata,
      name: String(r.destination.name || destIata),
      city: String(r.destination.municipalityName || r.destination.shortName || ''),
      country: String(r.destination.countryCode || '').toUpperCase(),
      avgDailyFlights: Math.round(avgDaily * 100) / 100,
      operators: ops
    };
    routes.push(item);
    byTo[destIata] = item;
  }

  return { routes: routes, byTo: byTo };
}

/* ============================================================================
 * ACTION 3: BACK TO BASE (?action=backToBase) — MEET-IN-THE-MIDDLE INTERSECTION
 * ============================================================================ */

function handleBackToBaseAction(params) {
  var current = String(params.current || '').trim().toUpperCase();
  var base = String(params.base || '').trim().toUpperCase();
  var deadlineDate = String(params.deadlineDate || '').trim();
  var deadlineTime = normalizeHHMM(params.deadlineTime) || '23:59';
  var includeAllArrivals = (params.includeAllArrivals === '1' || params.includeAllArrivals === 'true');
  var forceRefresh = (params.refresh === '1' || params.refresh === 'true');

  if (!/^[A-Z]{3}$/.test(current) || !/^[A-Z]{3}$/.test(base) || current === base) {
    return jsonResponse({ status: 'error', message: 'Valid distinct 3-letter current and base IATA codes are required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deadlineDate)) {
    return jsonResponse({ status: 'error', message: 'Valid deadlineDate (YYYY-MM-DD) is required.' });
  }

  var depSpecs = parseBucketSpecs(params.depBuckets);
  var arrSpecs = parseBucketSpecs(params.arrBuckets);

  if (!arrSpecs.length) {
    arrSpecs = [{ date: deadlineDate, bucket: 'AM' }, { date: deadlineDate, bucket: 'PM' }];
  }
  if (!depSpecs.length) {
    var prevDate = addDaysISO(deadlineDate, -1);
    depSpecs = [{ date: prevDate, bucket: 'PM' }, { date: deadlineDate, bucket: 'AM' }];
  }

  var depFlights = [];
  var arrFlights = [];
  var totalUnits = 0;
  var sources = {};

  for (var i = 0; i < depSpecs.length; i++) {
    var ds = depSpecs[i];
    var dRes = getBucketFlights(current, ds.date, 'Departure', ds.bucket, forceRefresh);
    depFlights = depFlights.concat(dRes.flights);
    totalUnits += dRes.unitsSpent;
    sources[dRes.cacheSource] = true;
  }

  for (var j = 0; j < arrSpecs.length; j++) {
    var as = arrSpecs[j];
    var aRes = getBucketFlights(base, as.date, 'Arrival', as.bucket, forceRefresh);
    arrFlights = arrFlights.concat(aRes.flights);
    totalUnits += aRes.unitsSpent;
    sources[aRes.cacheSource] = true;
  }

  depFlights = dedupeAndSortFlights(depFlights);
  arrFlights = dedupeAndSortFlights(arrFlights);

  // Filter arrivals to those landing on or before deadlineDate + deadlineTime (local base time)
  var deadlineStamp = deadlineDate + ' ' + deadlineTime;
  var onTimeArrivals = arrFlights.filter(function (f) {
    var arrLocalStamp = extractDateTimeStamp(f.arrLocal);
    if (!arrLocalStamp) return true;
    return arrLocalStamp <= deadlineStamp;
  });

  // Direct flights: current -> base landing on or before deadline
  var directById = {};
  var directFlights = [];
  for (var k = 0; k < onTimeArrivals.length; k++) {
    var af = onTimeArrivals[k];
    if (af.from === current && af.to === base && !directById[af.id]) {
      directById[af.id] = true;
      directFlights.push(af);
    }
  }
  for (var d = 0; d < depFlights.length; d++) {
    var df = depFlights[d];
    if (df.from === current && df.to === base && !directById[df.id]) {
      var st = extractDateTimeStamp(df.arrLocal);
      if (!st || st <= deadlineStamp) {
        directById[df.id] = true;
        directFlights.push(df);
      }
    }
  }

  // Meet-in-the-middle hub intersection: DEP_CUR.to === ARR_BASE.from
  var depByDest = {};
  for (var m = 0; m < depFlights.length; m++) {
    var f1 = depFlights[m];
    if (f1.to === base || f1.to === current) continue;
    if (!depByDest[f1.to]) depByDest[f1.to] = [];
    depByDest[f1.to].push(f1);
  }

  var arrByOrigin = {};
  for (var n = 0; n < onTimeArrivals.length; n++) {
    var f2 = onTimeArrivals[n];
    if (f2.from === current || f2.from === base) continue;
    if (!arrByOrigin[f2.from]) arrByOrigin[f2.from] = [];
    arrByOrigin[f2.from].push(f2);
  }

  var discoveredHubs = [];
  var matchedDepFlights = [];
  var matchedArrFlights = [];
  var hubKeys = Object.keys(depByDest);

  for (var h = 0; h < hubKeys.length; h++) {
    var hub = hubKeys[h];
    if (!arrByOrigin[hub]) continue;
    var leg1List = depByDest[hub];
    var leg2List = arrByOrigin[hub];
    var pairCount = 0;

    for (var p = 0; p < leg1List.length; p++) {
      var l1ArrMs = parseUtcMs(leg1List[p].arrUtc);
      if (!l1ArrMs) continue;
      for (var q = 0; q < leg2List.length; q++) {
        var l2DepMs = parseUtcMs(leg2List[q].depUtc);
        if (!l2DepMs) continue;
        var layMin = Math.round((l2DepMs - l1ArrMs) / 60000);
        if (layMin >= 40 && layMin <= 1440) {
          pairCount++;
        }
      }
    }

    if (pairCount > 0) {
      discoveredHubs.push({
        hub: hub,
        leg1Count: leg1List.length,
        leg2Count: leg2List.length,
        viablePairs: pairCount
      });
      matchedDepFlights = matchedDepFlights.concat(leg1List);
      matchedArrFlights = matchedArrFlights.concat(leg2List);
    }
  }

  discoveredHubs.sort(function (a, b) { return b.viablePairs - a.viablePairs; });

  var cacheSourceLabel = Object.keys(sources).join('/') || 'live';
  logUsage({
    airport: current + '->' + base,
    date: deadlineDate,
    direction: 'BackToBase',
    destFilter: 'MITM ' + discoveredHubs.length + ' hubs / ' + directFlights.length + ' direct (by ' + deadlineTime + ')',
    cacheSource: cacheSourceLabel,
    unitsSpent: totalUnits,
    totalCached: depFlights.length + arrFlights.length,
    matchedCount: matchedDepFlights.length + matchedArrFlights.length + directFlights.length
  });

  var responseObj = {
    status: 'ok',
    version: CONFIG.VERSION,
    action: 'backToBase',
    current: current,
    base: base,
    deadlineDate: deadlineDate,
    deadlineTime: deadlineTime,
    cached: totalUnits === 0,
    cacheSource: cacheSourceLabel,
    unitsSpent: totalUnits,
    directFlights: dedupeAndSortFlights(directFlights),
    discoveredHubs: discoveredHubs,
    depFlights: dedupeAndSortFlights(matchedDepFlights),
    arrFlights: dedupeAndSortFlights(matchedArrFlights)
  };

  if (includeAllArrivals) {
    responseObj.allBaseArrivals = onTimeArrivals;
  }

  return jsonResponse(responseObj);
}

/* ============================================================================
 * ACTION 4: CACHE STATUS (?action=cacheStatus&keys=...) — 0 UNITS
 * ============================================================================ */

function handleCacheStatus(params) {
  var rawKeys = String(params.keys || '').split(',');
  var result = {};

  for (var i = 0; i < rawKeys.length; i++) {
    var key = rawKeys[i].trim().toUpperCase();
    if (!key) continue;

    var ttlMs = inferTtlForKey(key);
    if (readMemoryCache(key) !== null) {
      result[key] = { cached: true, source: 'memory' };
      continue;
    }
    if (readSheetCache(key, ttlMs) !== null) {
      result[key] = { cached: true, source: 'sheet' };
      continue;
    }

    // Legacy fallback check for DEP_/ARR_ bucket keys
    var legacyKey = getLegacyKeyForBucketKey(key);
    if (legacyKey) {
      if (readMemoryCache(legacyKey) !== null || readSheetCache(legacyKey, ttlMs) !== null) {
        result[key] = { cached: true, source: 'legacy' };
        continue;
      }
    }

    result[key] = { cached: false, source: null };
  }

  return jsonResponse({
    status: 'ok',
    version: CONFIG.VERSION,
    action: 'cacheStatus',
    unitsSpent: 0,
    keys: result
  });
}

/* ============================================================================
 * BUCKET FETCHING, LEGACY FALLBACK & MEGA-HUB TRUNCATION GUARD
 * ============================================================================ */

function getBucketFlights(airport, date, direction, bucket, forceRefresh) {
  var dirPrefix = (direction === 'Arrival') ? 'ARR' : 'DEP';
  var cacheKey = dirPrefix + '_' + airport + '_' + date + '_' + bucket;
  var ttlMs = computeScheduleTtlMs(date);

  if (!forceRefresh) {
    var mem = readMemoryCache(cacheKey);
    if (mem !== null) {
      return { flights: mem, cacheSource: 'memory', unitsSpent: 0 };
    }
    var sht = readSheetCache(cacheKey, ttlMs);
    if (sht !== null) {
      writeMemoryCache(cacheKey, sht, ttlMs);
      return { flights: sht, cacheSource: 'sheet', unitsSpent: 0 };
    }

    // Legacy v2/v3 full-day key fallback
    var legacyKey = (direction === 'Arrival') ? ('ARR_' + airport + '_' + date) : (airport + '_' + date);
    var legacyData = readMemoryCache(legacyKey);
    var legacySrc = 'legacy-memory';
    if (legacyData === null) {
      legacyData = readSheetCache(legacyKey, ttlMs);
      legacySrc = 'legacy-sheet';
    }
    if (legacyData !== null) {
      var sliced = sliceFlightsForBucket(legacyData, direction, bucket);
      writeMemoryCache(cacheKey, sliced, ttlMs);
      return { flights: sliced, cacheSource: legacySrc, unitsSpent: 0 };
    }
  }

  var fetched = fetchAeroDataBoxBucket(airport, date, direction, bucket);
  writeMemoryCache(cacheKey, fetched.flights, ttlMs);
  writeSheetCache(cacheKey, fetched.flights, fetched.flights.length);
  return { flights: fetched.flights, cacheSource: 'live', unitsSpent: fetched.unitsSpent };
}

function getBothBucketFlights(airport, date, bucket, forceRefresh) {
  var depKey = 'DEP_' + airport + '_' + date + '_' + bucket;
  var arrKey = 'ARR_' + airport + '_' + date + '_' + bucket;
  var ttlMs = computeScheduleTtlMs(date);

  if (!forceRefresh) {
    var cachedDep = readMemoryCache(depKey) || readSheetCache(depKey, ttlMs);
    var cachedArr = readMemoryCache(arrKey) || readSheetCache(arrKey, ttlMs);
    if (cachedDep !== null && cachedArr !== null) {
      return { departures: cachedDep, arrivals: cachedArr, cacheSource: 'cache', unitsSpent: 0 };
    }
  }

  // MEGA_HUBS truncation guard: always split DEP & ARR for busy hubs
  if (MEGA_HUBS[airport]) {
    var dRes = getBucketFlights(airport, date, 'Departure', bucket, forceRefresh);
    var aRes = getBucketFlights(airport, date, 'Arrival', bucket, forceRefresh);
    return {
      departures: dRes.flights,
      arrivals: aRes.flights,
      cacheSource: (dRes.unitsSpent + aRes.unitsSpent) > 0 ? 'live' : 'cache',
      unitsSpent: dRes.unitsSpent + aRes.unitsSpent
    };
  }

  // Non-mega hub: attempt single direction=Both call (2 units)
  var both = fetchAeroDataBoxBothBucket(airport, date, bucket);
  var totalCount = both.departures.length + both.arrivals.length;

  // Truncation guard: if >= 265 total flights, re-fetch separately so nothing is lost
  if (totalCount >= CONFIG.BOTH_TRUNCATION_LIMIT) {
    var splitDep = fetchAeroDataBoxBucket(airport, date, 'Departure', bucket);
    var splitArr = fetchAeroDataBoxBucket(airport, date, 'Arrival', bucket);
    writeMemoryCache(depKey, splitDep.flights, ttlMs);
    writeSheetCache(depKey, splitDep.flights, splitDep.flights.length);
    writeMemoryCache(arrKey, splitArr.flights, ttlMs);
    writeSheetCache(arrKey, splitArr.flights, splitArr.flights.length);
    return {
      departures: splitDep.flights,
      arrivals: splitArr.flights,
      cacheSource: 'live-split',
      unitsSpent: both.unitsSpent + splitDep.unitsSpent + splitArr.unitsSpent
    };
  }

  writeMemoryCache(depKey, both.departures, ttlMs);
  writeSheetCache(depKey, both.departures, both.departures.length);
  writeMemoryCache(arrKey, both.arrivals, ttlMs);
  writeSheetCache(arrKey, both.arrivals, both.arrivals.length);

  return {
    departures: both.departures,
    arrivals: both.arrivals,
    cacheSource: 'live-both',
    unitsSpent: both.unitsSpent
  };
}

function fetchAeroDataBoxBucket(airport, date, direction, bucket) {
  var apiKey = getApiKey();
  var win = (bucket === 'PM')
    ? { from: date + 'T12:00', to: date + 'T23:59' }
    : { from: date + 'T00:00', to: date + 'T11:59' };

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
    return { flights: [], unitsSpent: CONFIG.UNITS_PER_WINDOW };
  }
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error('AeroDataBox HTTP ' + statusCode + ' (' + airport + ' ' + direction + ' ' + bucket + '): ' + resp.getContentText().slice(0, 200));
  }

  var body = resp.getContentText();
  if (!body) return { flights: [], unitsSpent: CONFIG.UNITS_PER_WINDOW };

  var data = JSON.parse(body);
  var items = (direction === 'Arrival') ? (data.arrivals || []) : (data.departures || []);
  var list = [];
  for (var i = 0; i < items.length; i++) {
    var norm = normalizeFlight(items[i], airport, direction);
    if (norm) list.push(norm);
  }

  return {
    flights: dedupeAndSortFlights(list),
    unitsSpent: CONFIG.UNITS_PER_WINDOW
  };
}

function fetchAeroDataBoxBothBucket(airport, date, bucket) {
  var apiKey = getApiKey();
  var win = (bucket === 'PM')
    ? { from: date + 'T12:00', to: date + 'T23:59' }
    : { from: date + 'T00:00', to: date + 'T11:59' };

  var url = 'https://' + CONFIG.RAPIDAPI_HOST +
    '/flights/airports/iata/' + encodeURIComponent(airport) +
    '/' + encodeURIComponent(win.from) +
    '/' + encodeURIComponent(win.to) +
    '?withLeg=true' +
    '&direction=Both' +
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
    return { departures: [], arrivals: [], unitsSpent: CONFIG.UNITS_PER_WINDOW };
  }
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error('AeroDataBox HTTP ' + statusCode + ' (' + airport + ' Both ' + bucket + '): ' + resp.getContentText().slice(0, 200));
  }

  var body = resp.getContentText();
  if (!body) return { departures: [], arrivals: [], unitsSpent: CONFIG.UNITS_PER_WINDOW };

  var data = JSON.parse(body);
  var rawDeps = data.departures || [];
  var rawArrs = data.arrivals || [];
  var deps = [];
  var arrs = [];

  for (var i = 0; i < rawDeps.length; i++) {
    var nd = normalizeFlight(rawDeps[i], airport, 'Departure');
    if (nd) deps.push(nd);
  }
  for (var j = 0; j < rawArrs.length; j++) {
    var na = normalizeFlight(rawArrs[j], airport, 'Arrival');
    if (na) arrs.push(na);
  }

  return {
    departures: dedupeAndSortFlights(deps),
    arrivals: dedupeAndSortFlights(arrs),
    unitsSpent: CONFIG.UNITS_PER_WINDOW
  };
}

/* ============================================================================
 * NORMALIZATION, FILTERING & TIERED TTL HELPERS
 * ============================================================================ */

function getApiKey() {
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
  return apiKey;
}

function computeScheduleTtlMs(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return CONFIG.TTL_NEAR_MS;
  var now = new Date();
  var todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  var parts = dateStr.split('-');
  var targetUtc = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var daysAhead = Math.round((targetUtc - todayUtc) / 86400000);
  if (daysAhead <= 1) return CONFIG.TTL_NEAR_MS;
  if (daysAhead <= 3) return CONFIG.TTL_MID_MS;
  return CONFIG.TTL_FAR_MS;
}

function inferTtlForKey(cacheKey) {
  if (cacheKey.indexOf('ROUTES_') === 0) return CONFIG.TTL_ROUTES_MS;
  var m = cacheKey.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? computeScheduleTtlMs(m[1]) : CONFIG.TTL_NEAR_MS;
}

function getLegacyKeyForBucketKey(cacheKey) {
  var m = cacheKey.match(/^(DEP|ARR)_([A-Z]{3})_(\d{4}-\d{2}-\d{2})_(AM|PM)$/);
  if (!m) return null;
  return (m[1] === 'ARR') ? ('ARR_' + m[2] + '_' + m[3]) : (m[2] + '_' + m[3]);
}

function resolveRequestedBuckets(bucketParam, fromTimeParam, toTimeParam) {
  var b = String(bucketParam || '').trim().toUpperCase();
  if (b === 'AM') return ['AM'];
  if (b === 'PM') return ['PM'];
  if (b === 'ALL' || b === 'BOTH') return ['AM', 'PM'];

  var ft = normalizeHHMM(fromTimeParam);
  var tt = normalizeHHMM(toTimeParam);
  if (ft || tt) {
    var fHour = ft ? Number(ft.slice(0, 2)) : 0;
    var tHour = tt ? Number(tt.slice(0, 2)) : 23;
    var out = [];
    if (fHour < 12) out.push('AM');
    if (tHour >= 12) out.push('PM');
    return out.length ? out : ['AM', 'PM'];
  }
  return ['AM', 'PM'];
}

function sliceFlightsForBucket(flights, direction, bucket) {
  return (flights || []).filter(function (f) {
    var localStr = (direction === 'Arrival') ? f.arrLocal : f.depLocal;
    var hhmm = extractHHMM(localStr);
    if (!hhmm) return true;
    var hr = Number(hhmm.slice(0, 2));
    return (bucket === 'PM') ? (hr >= 12) : (hr < 12);
  });
}

function applyPostFilters(flights, direction, toFilter, fromFilter, fromTime, toTime) {
  var list = flights || [];
  if (direction === 'Departure' && toFilter.length > 0) {
    var toSet = {};
    for (var i = 0; i < toFilter.length; i++) toSet[toFilter[i]] = true;
    list = list.filter(function (f) { return !!toSet[f.to]; });
  } else if (direction === 'Arrival' && fromFilter.length > 0) {
    var fromSet = {};
    for (var j = 0; j < fromFilter.length; j++) fromSet[fromFilter[j]] = true;
    list = list.filter(function (f) { return !!fromSet[f.from]; });
  }
  if (fromTime || toTime) {
    list = list.filter(function (f) {
      var localStr = (direction === 'Arrival') ? f.arrLocal : f.depLocal;
      var hhmm = extractHHMM(localStr);
      if (!hhmm) return true;
      if (fromTime && hhmm < fromTime) return false;
      if (toTime && hhmm > toTime) return false;
      return true;
    });
  }
  return list;
}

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

function dedupeAndSortFlights(list) {
  var seen = {};
  var deduped = [];
  for (var i = 0; i < list.length; i++) {
    var f = list[i];
    if (f && f.id && !seen[f.id]) {
      seen[f.id] = true;
      deduped.push(f);
    }
  }
  deduped.sort(function (a, b) {
    return String(a.depUtc || a.depLocal || '').localeCompare(String(b.depUtc || b.depLocal || ''));
  });
  return deduped;
}

function computeDurationMin(depUtc, arrUtc) {
  var d1 = parseUtcMs(depUtc);
  var d2 = parseUtcMs(arrUtc);
  if (!d1 || !d2 || d2 <= d1) return null;
  return Math.round((d2 - d1) / 60000);
}

function parseUtcMs(str) {
  if (!str) return null;
  var s = String(str).trim().replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  var ms = Date.parse(s);
  return isNaN(ms) ? null : ms;
}

function normalizeHHMM(val) {
  if (!val) return '';
  var m = String(val).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return '';
  var h = Number(m[1]);
  var mn = Number(m[2]);
  if (h < 0 || h > 23 || mn < 0 || mn > 59) return '';
  return (h < 10 ? '0' + h : '' + h) + ':' + (mn < 10 ? '0' + mn : '' + mn);
}

function extractHHMM(localStr) {
  if (!localStr) return '';
  var m = String(localStr).match(/(\d{2}:\d{2})/);
  return m ? m[1] : '';
}

function extractDateTimeStamp(localStr) {
  if (!localStr) return '';
  var m = String(localStr).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return m ? (m[1] + ' ' + m[2]) : '';
}

function parseBucketSpecs(raw) {
  if (!raw) return [];
  var parts = String(raw).split(',');
  var out = [];
  var seen = {};
  for (var i = 0; i < parts.length; i++) {
    var m = parts[i].trim().toUpperCase().match(/^(\d{4}-\d{2}-\d{2}):(AM|PM)$/);
    if (!m) continue;
    var k = m[1] + ':' + m[2];
    if (!seen[k]) {
      seen[k] = true;
      out.push({ date: m[1], bucket: m[2] });
    }
  }
  return out;
}

function addDaysISO(iso, days) {
  var p = iso.split('-');
  var d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + days));
  return d.toISOString().slice(0, 10);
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
 * TIER 1: CACHE SERVICE (MEMORY CACHE, MAX 6H TTL)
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

function writeMemoryCache(cacheKey, payload, ttlMs) {
  try {
    var cache = CacheService.getScriptCache();
    var b64 = compressJson(payload);
    var chunkSize = CONFIG.MAX_CACHE_CHUNK;
    var count = Math.ceil(b64.length / chunkSize) || 1;
    var toPut = {};

    for (var i = 0; i < count; i++) {
      toPut[cacheKey + '__' + i] = b64.slice(i * chunkSize, (i + 1) * chunkSize);
    }
    toPut[cacheKey + '__meta'] = JSON.stringify({ chunks: count, savedAt: Date.now() });
    var ttlSec = Math.min(CONFIG.MEM_MAX_TTL_SEC, Math.max(60, Math.floor((ttlMs || CONFIG.TTL_NEAR_MS) / 1000)));
    cache.putAll(toPut, ttlSec);
  } catch (err) {
    // Non-fatal: Sheet cache still persists
  }
}

/* ============================================================================
 * TIER 2: GOOGLE SHEET CACHE ("FlightCache" TAB — 4-COLUMN COMPATIBLE)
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

function readSheetCache(cacheKey, ttlMs) {
  try {
    var sheet = getOrCreateSheet(CONFIG.FLIGHT_CACHE_SHEET, [
      'CacheKey', 'UpdatedAt', 'FlightCount', 'PayloadChunk1'
    ]);
    if (!sheet) return null;

    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return null;

    var values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues();
    var now = Date.now();
    var maxAge = ttlMs || CONFIG.TTL_NEAR_MS;

    for (var i = values.length - 1; i >= 0; i--) {
      if (String(values[i][0]) === cacheKey) {
        var updatedAt = Number(values[i][1] || 0);
        if (now - updatedAt > maxAge) {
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

function writeSheetCache(cacheKey, payload, itemCount) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
    var sheet = getOrCreateSheet(CONFIG.FLIGHT_CACHE_SHEET, [
      'CacheKey', 'UpdatedAt', 'FlightCount', 'PayloadChunk1'
    ]);
    if (!sheet) return;

    var b64 = compressJson(payload);
    var chunks = [];
    for (var pos = 0; pos < b64.length; pos += CONFIG.MAX_SHEET_CELL) {
      chunks.push(b64.slice(pos, pos + CONFIG.MAX_SHEET_CELL));
    }
    if (!chunks.length) chunks.push('');

    var countVal = (itemCount != null) ? itemCount : (Array.isArray(payload) ? payload.length : 0);
    var rowData = [cacheKey, Date.now(), countVal].concat(chunks);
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
 * USAGE LOGGING ("UsageLog" TAB — EXACT 9-COLUMN COMPATIBILITY)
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
