(() => {
  "use strict";

  const AIRPORT = { lat: 34.2098, lon: -118.4897 };
  const COVERAGE_RADIUS_NM = 3;
  const DEFAULT_MAP_ZOOM = 12;
  const DEFAULT_FALLBACK_SCALE = 83;
  const MAP_AIRPORT_POSITION = { x: 0.58, y: 0.44 };
  const SNAPSHOT_URL = "data/adsb-snapshot.json";
  const REFRESH_MS = 10 * 60_000;
  const MAX_RETRY_MS = 60 * 60_000;
  const DELAYED_MS = REFRESH_MS * 2;
  const STALE_MS = REFRESH_MS * 3;
  const HISTORY_KEY = "vny-airwatch-history-v1";
  const PREFS_KEY = "vny-airwatch-audio-v1";
  const nm = 3440.065;
  const tracked = new Map();
  const markers = new Map();
  const trails = new Map();
  const rowValues = new Map();
  const mapLayers = [];
  let selectedHex = null;
  let latestDepartureTime = null;
  let photoRequestId = 0;
  let photoController = null;
  let feedInitialized = false;
  let registry = [];
  let activeCategory = "all";
  let map;
  let lastSuccessfulFetch = 0;
  let consecutiveFailures = 0;
  let refreshTimer = null;
  let audioContext;
  let fallbackScale = DEFAULT_FALLBACK_SCALE;
  let prefs = { enabled: false, volume: 0.35, newAircraft: false, cooldownMs: 120_000 };

  const $ = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
  const validNumber = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
  const coords = (a) => [Number(a.lat), Number(a.lon)];
  const distanceNm = (a, b) => {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLon = (b.lon - a.lon) * rad;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(x)) / 1.852;
  };
  const fmt = (n, suffix = "") => validNumber(n) ? `${Math.round(Number(n)).toLocaleString()}${suffix}` : "—";
  const ageText = (seconds) => !validNumber(seconds) ? "—" : `${Math.max(0, Math.round(seconds))} SEC`;
  const normalizeHex = (hex) => String(hex || "").trim().toLowerCase();
  const httpsUrl = (value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : null;
    } catch { return null; }
  };
  const registryRecord = (ac) => registry.find((entry) =>
    (ac.hex && normalizeHex(entry.hex) === ac.hex) ||
    (entry.registration && entry.registration.toUpperCase() === ac.r?.toUpperCase()));
  const verifiedOwner = (entry) => Boolean(entry?.owner && entry.source && httpsUrl(entry.sourceUrl) && entry.verifiedAt && entry.confidence &&
    entry.limitations);
  const safeStorage = {
    read(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
    },
    write(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (error) { console.warn("Local storage unavailable", error); }
    }
  };

  function classify(ac, previous, now) {
    const dist = distanceNm(AIRPORT, { lat: ac.lat, lon: ac.lon });
    const speed = Number(ac.gs) || 0;
    const groundEvidence = ac.on_ground === true ||
      (validNumber(ac.gs) && speed < 40 &&
        (ac.alt_baro === "ground" || (validNumber(ac.alt_baro) && Number(ac.alt_baro) < 200)));
    if (dist < 1.3 && groundEvidence) return { status: "ON GROUND", key: "ground", dist };
    if (previous?.samples?.length >= 2) {
      const history = previous.samples;
      const old = history[0];
      const deltaNm = old.distance - dist;
      const elapsedMin = (now - old.time) / 60_000;
      const meaningful = elapsedMin > 0 && elapsedMin < 8 && Math.abs(deltaNm) > 0.25;
      const heading = Number(ac.track);
      if (meaningful && deltaNm > 0 && dist < 45 && speed > 35) {
        const toward = headingToAirport(ac, heading);
        if (toward) return { status: "INBOUND", key: "inbound", dist };
      }
      if (meaningful && deltaNm < 0 && dist < 35 && speed > 35 && (old.distance < 7 || previous.wasOnField)) {
        return { status: "OUTBOUND", key: "outbound", dist };
      }
    }
    return { status: "NEARBY / UNCONFIRMED", key: "nearby", dist };
  }

  function headingToAirport(ac, heading) {
    if (!validNumber(heading)) return false;
    const bearing = bearingTo(ac, AIRPORT);
    const difference = Math.abs(((Number(heading) - bearing + 540) % 360) - 180);
    return difference < 55;
  }

  function bearingTo(from, to) {
    const rad = Math.PI / 180;
    const y = Math.sin((to.lon - from.lon) * rad) * Math.cos(to.lat * rad);
    const x = Math.cos(from.lat * rad) * Math.sin(to.lat * rad) -
      Math.sin(from.lat * rad) * Math.cos(to.lat * rad) * Math.cos((to.lon - from.lon) * rad);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  function classifyTraffic(raw, now) {
    const seen = new Set();
    const result = [];
    for (const ac of raw) {
      const hex = normalizeHex(ac.hex);
      if (!hex || !validNumber(ac.lat) || !validNumber(ac.lon)) continue;
      seen.add(hex);
      const previous = tracked.get(hex);
      const current = {
        ...ac, hex, lat: Number(ac.lat), lon: Number(ac.lon),
        samples: previous?.samples || [],
        firstSeen: previous?.firstSeen || now,
        lastSeen: now
      };
      const dist = distanceNm(AIRPORT, current);
      current.samples = [...current.samples, { lat: current.lat, lon: current.lon, distance: dist, time: now }].slice(-5);
      const onVnyGround = dist < 1.3 && (ac.on_ground === true ||
        (validNumber(ac.gs) && Number(ac.gs) < 40 &&
          (ac.alt_baro === "ground" || (validNumber(ac.alt_baro) && Number(ac.alt_baro) < 200))));
      current.wasOnField = Boolean(previous?.wasOnField || onVnyGround);
      const classification = classify(current, previous, now);
      current.status = classification.status;
      current.statusKey = classification.key;
      current.distance = classification.dist;
      if (previous && previous.statusKey !== current.statusKey) recordMovement(previous, current, now);
      else if (!previous && current.statusKey === "ground") recordMovement(null, current, now);
      else if (!previous && feedInitialized && prefs.enabled && prefs.newAircraft && !lastAlert.has(hex)) {
        playTone("new");
        lastAlert.set(hex, now);
      }
      tracked.set(hex, current);
      result.push(current);
    }
    for (const [hex, ac] of tracked) {
      if (!seen.has(hex) && now - ac.lastSeen > STALE_MS) tracked.delete(hex);
    }
    feedInitialized = true;
    return result;
  }

  function recordMovement(previous, current, now) {
    const previousKey = previous?.statusKey;
    const isArrival = current.statusKey === "ground" && previous && ["inbound", "nearby"].includes(previousKey) && previous.distance < 2;
    const isDeparture = current.statusKey === "outbound" && previous && previous.wasOnField;
    if (!isArrival && !isDeparture) return;
    const events = safeStorage.read(HISTORY_KEY, []).filter((entry) => now - entry.time < 86_400_000);
    const last = events.find((entry) => entry.hex === current.hex);
    if (last && now - last.time < 15 * 60_000) return;
    events.unshift({
      hex: current.hex, registration: current.r || "UNKNOWN", callsign: current.flight?.trim() || "—",
      time: now, movement: isArrival ? "RECENTLY ARRIVED" : "RECENTLY DEPARTED",
      altitude: current.alt_baro, speed: current.gs
    });
    safeStorage.write(HISTORY_KEY, events.slice(0, 100));
    if (prefs.enabled && now - (lastAlert.get(current.hex) || 0) > prefs.cooldownMs) {
      playTone(isArrival ? "arrival" : "departure");
      lastAlert.set(current.hex, now);
    }
  }

  const lastAlert = new Map();

  function flap(text, key) {
    const value = String(text || "—").toUpperCase().slice(0, 20);
    const previous = rowValues.get(key) || "";
    rowValues.set(key, value);
    return `<span class="flap-value">${[...value].map((char, index) => {
      const changed = previous && previous[index] !== char;
      return `<span class="flap-char${changed ? " changed" : ""}"${changed ? ` style="animation-delay:${index * 24}ms"` : ""}>${char === " " ? "&nbsp;" : esc(char)}</span>`;
    }).join("")}</span>`;
  }

  function aircraftType(ac) {
    const info = registryRecord(ac);
    if (info) return `${info.manufacturer || ""} ${info.model || ""}`.trim();
    return ac.t || ac.desc || (ac.category ? `CATEGORY ${ac.category}` : "TYPE UNKNOWN");
  }

  function renderBoard(items) {
    const arrivals = items.filter((a) => a.statusKey === "inbound");
    const departures = items.filter((a) => a.statusKey === "outbound");
    const nearby = items.filter((a) => ["nearby", "ground"].includes(a.statusKey));
    arrivals.sort((a, b) => a.distance - b.distance);
    departures.sort((a, b) => a.distance - b.distance);
    nearby.sort((a, b) => a.distance - b.distance);
    $("#arrival-count").innerHTML = flap(String(arrivals.length).padStart(2, "0"), "arrival-count");
    $("#departure-count").innerHTML = flap(String(departures.length).padStart(2, "0"), "departure-count");
    $("#nearby-count").innerHTML = flap(String(nearby.length).padStart(2, "0"), "nearby-count");
    renderRows("#arrivals-list", "#arrivals-empty", arrivals, "arrivals");
    renderRows("#departures-list", "#departures-empty", departures, "departures");
    renderRows("#nearby-list", "#nearby-empty", nearby, "nearby");
  }

  function renderRows(selector, emptySelector, items, listKey) {
    const container = $(selector);
    $(emptySelector).hidden = items.length > 0;
    container.innerHTML = items.slice(0, 10).map((ac) => `
      <article class="traffic-row ${ac.statusKey === "nearby" ? "nearby" : ""} ${ac.statusKey === "ground" ? "status-ground" : ""}" tabindex="0" role="button" data-hex="${esc(ac.hex)}" aria-label="Select ${esc(ac.r || ac.hex)}">
        <div class="reg-and-type"><span class="row-reg">${flap(ac.r || ac.hex, `${listKey}-${ac.hex}-reg`)}</span><span class="row-type">${esc(aircraftType(ac))}</span></div>
        <span class="row-callsign">${flap(ac.flight?.trim() || "—", `${listKey}-${ac.hex}-flight`)}</span>
        <span class="row-altitude">${flap(fmt(ac.alt_baro, " FT"), `${listKey}-${ac.hex}-alt`)}<br>${flap(fmt(ac.gs, " KT"), `${listKey}-${ac.hex}-speed`)}</span>
        <span class="row-status">${flap(ac.status, `${listKey}-${ac.hex}-status`)}</span>
      </article>`).join("");
    container.querySelectorAll(".traffic-row").forEach((row) => {
      row.addEventListener("click", () => selectAircraft(row.dataset.hex));
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectAircraft(row.dataset.hex); }
      });
    });
  }

  function addRunway() {
    const center = AIRPORT;
    const heading = 160 * Math.PI / 180;
    const halfLengthKm = 1.85;
    const dLat = (halfLengthKm * Math.cos(heading)) / 111.32;
    const dLon = (halfLengthKm * Math.sin(heading)) / (111.32 * Math.cos(center.lat * Math.PI / 180));
    L.polyline([[center.lat - dLat, center.lon - dLon], [center.lat + dLat, center.lon + dLon]], {
      color: "#b1ab8d", weight: 8, opacity: 0.72
    }).addTo(map);
    L.polyline([[center.lat - dLat, center.lon - dLon], [center.lat + dLat, center.lon + dLon]], {
      color: "#272a26", weight: 1, dashArray: "7 5", opacity: 0.9
    }).addTo(map);
  }

  function addCoverageBoundary() {
    L.circle([AIRPORT.lat, AIRPORT.lon], {
      radius: COVERAGE_RADIUS_NM * 1852,
      color: "#e5b963",
      weight: 1,
      opacity: 0.65,
      fillOpacity: 0.04,
      dashArray: "4 5"
    }).addTo(map);
  }

  function centerMapOnAirport(zoom = DEFAULT_MAP_ZOOM) {
    map.setView([AIRPORT.lat, AIRPORT.lon], zoom, { animate: false });
    const size = map.getSize();
    map.panBy([
      (0.5 - MAP_AIRPORT_POSITION.x) * size.x,
      (0.5 - MAP_AIRPORT_POSITION.y) * size.y
    ], { animate: false });
  }

  function setupMap() {
    $("#recenter-map").addEventListener("click", () => {
      if (map) centerMapOnAirport();
      else {
        fallbackScale = DEFAULT_FALLBACK_SCALE;
        renderFallbackMap([...tracked.values()]);
      }
    });
    if (!window.L) {
      setupFallbackMap();
      return;
    }
    map = L.map("map", { zoomControl: true, scrollWheelZoom: false, preferCanvas: true });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    addCoverageBoundary();
    addRunway();
    centerMapOnAirport();
    map.on("resize", () => centerMapOnAirport(map.getZoom()));
  }

  function setupFallbackMap() {
    const container = $("#map");
    container.classList.add("map-fallback");
    container.innerHTML = `<div class="fallback-map-controls" aria-label="Map zoom controls"><button type="button" data-map-zoom="out" aria-label="Zoom out">−</button><button type="button" data-map-zoom="in" aria-label="Zoom in">+</button></div><svg id="fallback-map-svg" viewBox="0 0 1000 500" role="img" aria-label="Schematic map centered on Van Nuys Airport"></svg>`;
    container.addEventListener("click", (event) => {
      const zoom = event.target.closest("[data-map-zoom]");
      if (zoom) {
        fallbackScale = Math.max(30, Math.min(200, fallbackScale * (zoom.dataset.mapZoom === "in" ? 1.35 : 1 / 1.35)));
        renderFallbackMap([...tracked.values()]);
        return;
      }
      const aircraft = event.target.closest("[data-hex]");
      if (aircraft) selectAircraft(aircraft.dataset.hex);
    });
    renderFallbackMap([...tracked.values()]);
  }

  function renderFallbackMap(items) {
    const svg = $("#fallback-map-svg");
    if (!svg) return;
    const scale = fallbackScale;
    const centerX = 1000 * MAP_AIRPORT_POSITION.x;
    const centerY = 500 * MAP_AIRPORT_POSITION.y;
    const project = (point) => ({
      x: centerX + (point.lon - AIRPORT.lon) * 60 * Math.cos(AIRPORT.lat * Math.PI / 180) * scale,
      y: centerY - (point.lat - AIRPORT.lat) * 60 * scale
    });
    const grid = [];
    for (const offset of [-2, -1, 1, 2]) {
      const x = centerX + offset * scale;
      const y = centerY + offset * scale;
      if (x > 0 && x < 1000) grid.push(`<path d="M${x} 0V500"/>`);
      if (y > 0 && y < 500) grid.push(`<path d="M0 ${y}H1000"/>`);
    }
    const runwayHalf = 0.68;
    const runwayHeading = 160 * Math.PI / 180;
    const runwayEast = Math.sin(runwayHeading) * runwayHalf;
    const runwayNorth = Math.cos(runwayHeading) * runwayHalf;
    const runway = `<line class="fallback-runway" x1="${centerX - runwayEast * scale}" y1="${centerY + runwayNorth * scale}" x2="${centerX + runwayEast * scale}" y2="${centerY - runwayNorth * scale}"/><text class="fallback-runway-label" x="${centerX - runwayEast * scale - 18}" y="${centerY + runwayNorth * scale + 16}">16</text><text class="fallback-runway-label" x="${centerX + runwayEast * scale + 8}" y="${centerY - runwayNorth * scale - 8}">34</text>`;
    const aircraft = items.map((ac) => {
      const point = project(ac);
      if (point.x < 0 || point.x > 1000 || point.y < 0 || point.y > 500) return "";
      const color = ac.statusKey === "inbound" ? "#81a17a" : ac.statusKey === "outbound" ? "#c87560" : "#e5b963";
      const trail = ac.samples.map(project).filter((p) => p.x >= 0 && p.x <= 1000 && p.y >= 0 && p.y <= 500).map((p) => `${p.x},${p.y}`).join(" ");
      return `${trail ? `<polyline class="fallback-trail" points="${trail}" stroke="${color}"/>` : ""}<g class="fallback-aircraft" data-hex="${esc(ac.hex)}" tabindex="0" role="button" aria-label="Select ${esc(ac.r || ac.hex)}" transform="translate(${point.x} ${point.y})"><path d="M0 -7 L5 7 L0 4 L-5 7 Z" fill="${color}" transform="rotate(${Number(ac.track) || 0})"/><text x="9" y="4">${esc(ac.r || ac.hex)}</text></g>`;
    }).join("");
    svg.innerHTML = `<rect width="1000" height="500" fill="#171d1c"/><g class="fallback-grid">${grid.join("")}</g><g class="fallback-rings"><circle cx="${centerX}" cy="${centerY}" r="${scale}"/><circle cx="${centerX}" cy="${centerY}" r="${2 * scale}"/><circle cx="${centerX}" cy="${centerY}" r="${COVERAGE_RADIUS_NM * scale}"/></g>${runway}<text class="fallback-airport-label" x="${centerX + 10}" y="${centerY - 6}">VAN NUYS · KVNY</text>${aircraft || `<text class="fallback-empty" x="500" y="310">NO LIVE POSITIONS IN VIEW</text>`}<text class="fallback-scale" x="20" y="478">SCHEMATIC AIRSPACE · ±${(250 / scale).toFixed(1)} NM FROM KVNY · ${COVERAGE_RADIUS_NM} NM FEED RADIUS</text>`;
  }

  function updateMap(items) {
    if (!map) {
      renderFallbackMap(items);
      return;
    }
    for (const ac of items) {
      const color = ac.statusKey === "inbound" ? "inbound" : ac.statusKey === "outbound" ? "outbound" : "nearby";
      const html = `<div class="aircraft-marker ${color}" style="transform:rotate(${Number(ac.track) || 0}deg)">▲</div><span class="aircraft-label">${esc(ac.r || ac.hex)}</span>`;
      const icon = L.divIcon({ className: "", html, iconSize: [100, 25], iconAnchor: [10, 12] });
      let marker = markers.get(ac.hex);
      if (!marker) {
        marker = L.marker(coords(ac), { icon, keyboard: true, title: ac.r || ac.hex }).addTo(map);
        marker.on("click", () => selectAircraft(ac.hex));
        markers.set(ac.hex, marker);
      } else {
        marker.setLatLng(coords(ac)).setIcon(icon);
      }
      if (ac.samples.length > 1) {
        let line = trails.get(ac.hex);
        const points = ac.samples.map((p) => [p.lat, p.lon]);
        if (!line) {
          line = L.polyline(points, { color: ac.statusKey === "inbound" ? "#81a17a" : "#c87560", weight: 1.5, opacity: 0.6 }).addTo(map);
          trails.set(ac.hex, line);
        } else line.setLatLngs(points);
      }
    }
    for (const [hex, marker] of markers) {
      if (!items.some((aircraft) => aircraft.hex === hex)) {
        map.removeLayer(marker);
        markers.delete(hex);
        if (trails.has(hex)) { map.removeLayer(trails.get(hex)); trails.delete(hex); }
      }
    }
  }

  function selectAircraft(hex) {
    const ac = tracked.get(normalizeHex(hex));
    if (!ac) return;
    selectedHex = ac.hex;
    loadAircraftPhoto(ac);
    const info = registryRecord(ac);
    $("#detail-status").textContent = ac.status;
    $("#selected-identity").innerHTML = `<span class="registration-large">${esc(ac.r || "REGISTRATION UNKNOWN")}</span><span class="aircraft-subtitle">${esc(aircraftType(ac))}${ac.t ? ` · ${esc(ac.t)}` : ""}</span>`;
    const owner = verifiedOwner(info) ? info.owner : info?.owner ? "OWNER RECORD UNVERIFIED" : "NOT IN LOCAL REGISTRY";
    const ownerProvenance = verifiedOwner(info) ?
      `${info.source} · ${info.verifiedAt} · ${info.confidence} · ${info.limitations}` :
      info?.owner ? "SOURCE / VERIFICATION DETAILS REQUIRED" : "NO ENRICHMENT RECORD";
    const data = [
      ["ICAO HEX", ac.hex], ["CALLSIGN", ac.flight?.trim() || "—"], ["ALTITUDE", fmt(ac.alt_baro, " FT")],
      ["GROUND SPEED", fmt(ac.gs, " KT")], ["HEADING", fmt(ac.track, "°")], ["VERTICAL RATE", fmt(ac.baro_rate, " FT/MIN")],
      ["SQUAWK", ac.squawk || "—"], ["POSITION AGE", ageText(ac.seen_pos)],
      ["CATEGORY", info?.category || ac.category || "UNAVAILABLE"], ["YEAR BUILT", info?.year || "UNAVAILABLE"],
      ["SERIAL NUMBER", info?.serial || "UNAVAILABLE"],
      ["POSITION", `${ac.lat.toFixed(5)}, ${ac.lon.toFixed(5)}`],
      ["VNY RELATION", `${ac.status} · ${ac.distance.toFixed(1)} NM FROM FIELD`],
      ["REGISTERED OWNER", owner], ["OWNER RECORD", ownerProvenance]
    ];
    $("#aircraft-details").innerHTML = data.map(([label, value], i) => `<div${i > 7 ? ' class="wide"' : ""}><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("");
    if (verifiedOwner(info)) {
      $("#source-links").innerHTML = `<span>PUBLIC RECORDS</span><a href="https://registry.faa.gov/aircraftinquiry/Search/NNumberResult?nNumberTxt=${encodeURIComponent((ac.r || "").replace(/^N/i, ""))}" target="_blank" rel="noopener noreferrer">FAA REGISTRY</a><a href="${esc(httpsUrl(info.sourceUrl))}" target="_blank" rel="noopener noreferrer">${esc(info.source)}</a><a href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(ac.hex)}" target="_blank" rel="noopener noreferrer">ADSB EXCHANGE</a>`;
    } else {
      $("#source-links").innerHTML = `<span>PUBLIC RECORDS</span><a href="https://registry.faa.gov/aircraftinquiry/Search/NNumberResult?nNumberTxt=${encodeURIComponent((ac.r || "").replace(/^N/i, ""))}" target="_blank" rel="noopener noreferrer">FAA REGISTRY</a><a href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(ac.hex)}" target="_blank" rel="noopener noreferrer">ADSB EXCHANGE</a>`;
    }

    const marker = markers.get(ac.hex);
    if (marker && map) map.panTo(marker.getLatLng(), { animate: true });
  }

  function selectLatestDeparture(items) {
    const events = safeStorage.read(HISTORY_KEY, []);
    const departure = VNYDepartureSelection.latestDeparture(events, Date.now());
    if (!departure) return;
    const isInitialDeparture = latestDepartureTime === null;
    const isNewerDeparture = !isInitialDeparture && departure.time > latestDepartureTime;
    latestDepartureTime = departure.time;
    const availableDeparture = VNYDepartureSelection.latestAvailableDeparture(
      events, items.map((aircraft) => aircraft.hex), Date.now()
    );
    if (!availableDeparture) return;
    if ((isInitialDeparture && selectedHex === null) || isNewerDeparture) {
      selectAircraft(availableDeparture.hex);
    }
  }

  async function loadAircraftPhoto(ac) {
    if (photoController) photoController.abort();
    photoController = null;
    const requestId = ++photoRequestId;
    const photoPanel = $("#aircraft-photo");
    if (!/^[0-9a-f]{6}$/i.test(ac.hex)) {
      photoPanel.innerHTML = VNYAircraftPhoto.renderStatus("PHOTO LOOKUP REQUIRES AN ICAO HEX");
      return;
    }

    photoPanel.innerHTML = VNYAircraftPhoto.renderStatus("LOADING AIRCRAFT PHOTO…");
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    photoController = controller;
    const timeout = controller ? setTimeout(() => controller.abort(), 12_000) : null;
    try {
      const response = await fetch(`https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(ac.hex)}`, {
        signal: controller?.signal
      });
      if (!response.ok) throw new Error(`Photo service returned HTTP ${response.status}`);
      const photo = VNYAircraftPhoto.parse(await response.json());
      if (requestId !== photoRequestId || selectedHex !== ac.hex) return;
      if (!photo) {
        photoPanel.innerHTML = VNYAircraftPhoto.renderStatus("NO AIRCRAFT PHOTO AVAILABLE");
        return;
      }
      photoPanel.innerHTML = VNYAircraftPhoto.render(photo, ac.r || ac.hex);
      photoPanel.querySelector("img").addEventListener("error", () => {
        if (requestId === photoRequestId && selectedHex === ac.hex) {
          photoPanel.innerHTML = VNYAircraftPhoto.renderStatus("AIRCRAFT PHOTO COULD NOT BE LOADED");
        }
      }, { once: true });
    } catch (error) {
      if (requestId !== photoRequestId || selectedHex !== ac.hex) return;
      const message = error.name === "AbortError" ? "PHOTO LOOKUP TIMED OUT" : "PHOTO SERVICE UNAVAILABLE";
      photoPanel.innerHTML = VNYAircraftPhoto.renderStatus(message);
      console.warn("Aircraft photo lookup failed", error);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (photoController === controller) photoController = null;
    }
  }

  function renderHistory() {
    const events = safeStorage.read(HISTORY_KEY, []).filter((entry) => Date.now() - entry.time < 86_400_000).slice(0, 40);
    $("#history-empty").hidden = events.length > 0;
    $("#history-list").innerHTML = events.map((e) => {
      const time = new Date(e.time).toISOString().slice(11, 16);
      const isDeparture = e.movement.includes("DEPARTED");
      return `<div class="history-row ${isDeparture ? "departure-event" : ""}" data-hex="${esc(e.hex)}" tabindex="0" role="button"><span>${time}</span><span class="history-reg">${esc(e.registration)}</span><span>${esc(e.callsign)} / ${esc(aircraftType({ hex: e.hex, r: e.registration }))}</span><span class="history-movement">${esc(e.movement)}</span><span>${fmt(e.altitude, " FT")} / ${fmt(e.speed, " KT")}</span></div>`;
    }).join("");
    $("#history-list").querySelectorAll(".history-row").forEach((row) => row.addEventListener("click", () => {
      const marker = markers.get(row.dataset.hex);
      if (tracked.has(row.dataset.hex)) selectAircraft(row.dataset.hex);
      else if (marker && map) map.panTo(marker.getLatLng());
    }));
  }

  async function loadRegistry() {
    try {
      const response = await fetch("data/registry.json", { cache: "no-cache" });
      if (!response.ok) throw new Error(`Registry request failed: ${response.status}`);
      const data = await response.json();
      registry = Array.isArray(data.records) ? data.records : [];
      $("#registry-state").textContent = registry.length ?
        `LOCAL REGISTRY · ${registry.length.toLocaleString()} RECORDS` :
        "REGISTRY EMPTY · LIVE FEED IS SEPARATE";
      renderDirectory();
    } catch (error) {
      $("#registry-state").textContent = "FAA REGISTRY SNAPSHOT UNAVAILABLE";
      console.warn("Optional registry snapshot unavailable", error);
    }
  }

  function renderDirectory() {
    const query = $("#aircraft-search").value.trim().toLowerCase();
    const records = registry.filter((record) => {
      const category = String(record.category || "").toLowerCase();
      const categoryMatches = activeCategory === "all" || category.includes(activeCategory);
      const textMatches = !query || [record.registration, record.hex, record.manufacturer, record.model, record.owner]
        .some((value) => String(value || "").toLowerCase().includes(query));
      return categoryMatches && textMatches;
    }).slice(0, 30);
    $("#directory-results").innerHTML = records.length ? records.map((record) => `
      <div class="directory-entry" tabindex="0" data-hex="${esc(record.hex || "")}">
      <strong>${esc(record.registration || "—")}</strong><span>${esc(`${record.manufacturer || ""} ${record.model || ""}`.trim() || "TYPE UNKNOWN")}</span><span>${esc(verifiedOwner(record) ? record.owner : "OWNER UNVERIFIED / NOT LISTED")}</span>
      </div>`).join("") : `<p class="directory-note">${registry.length ? "NO MATCHING AIRCRAFT" : "FAA SNAPSHOT EMPTY · THIS ONLY LIMITS REGISTRATION ENRICHMENT, NOT LIVE POSITION FETCHING."}</p>`;
    $("#directory-results").querySelectorAll(".directory-entry").forEach((entry) => entry.addEventListener("click", () => {
      if (tracked.has(entry.dataset.hex)) selectAircraft(entry.dataset.hex);
    }));
  }

  function retryAfterMs(value) {
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
  }

  async function fetchAircraft() {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 12_000) : null;
    const endpoint = new URL(SNAPSHOT_URL, document.baseURI);
    endpoint.searchParams.set("refresh", String(Date.now()));
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal: controller?.signal });
      if (!response.ok) {
        const error = new Error(`Feed returned HTTP ${response.status}`);
        error.endpoint = endpoint.href;
        error.status = response.status;
        error.retryAfterMs = retryAfterMs(response.headers.get("Retry-After"));
        throw error;
      }
      const payload = await response.json();
      const list = payload && Array.isArray(payload.ac) ? payload.ac :
        payload && Array.isArray(payload.aircraft) ? payload.aircraft : null;
      const fetchedAt = payload && typeof payload.fetchedAt === "string" ? Date.parse(payload.fetchedAt) : NaN;
      if (!list || !Number.isFinite(fetchedAt)) {
        const error = new Error("Snapshot response did not contain a valid fetchedAt timestamp and aircraft array");
        error.code = "INVALID_RESPONSE";
        throw error;
      }
      return { list, fetchedAt };
    } catch (cause) {
      if (cause instanceof Error && !cause.endpoint) cause.endpoint = endpoint.href;
      if (cause instanceof SyntaxError) {
        const error = new Error("Snapshot returned invalid JSON");
        error.code = "INVALID_JSON";
        error.cause = cause;
        throw error;
      }
      throw cause;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  function describeFeedFailure(error) {
    if (error.name === "AbortError") return "SNAPSHOT REQUEST TIMED OUT";
    let source = "FEED";
    try {
      if (error.endpoint) source = new URL(error.endpoint).hostname.toUpperCase();
    } catch {}
    if (error.status === 429) return `${source} SNAPSHOT RATE LIMITED · HTTP 429`;
    if (error.status >= 500) return `${source} SNAPSHOT SERVER ERROR · HTTP ${error.status}`;
    if (error.status) return `${source} SNAPSHOT HTTP ${error.status}`;
    if (["INVALID_RESPONSE", "INVALID_JSON"].includes(error.code)) return "UNEXPECTED SNAPSHOT RESPONSE";
    if (error instanceof TypeError) return "SNAPSHOT FETCH FAILED · CHECK SITE / NETWORK";
    return "SNAPSHOT RESPONSE ERROR";
  }

  function nextRetryDelay(error) {
    consecutiveFailures += 1;
    const exponent = Math.min(consecutiveFailures - 1, 4);
    const backoff = Math.min(MAX_RETRY_MS, REFRESH_MS * (2 ** exponent));
    const base = Number.isFinite(error.retryAfterMs) ? Math.max(REFRESH_MS, error.retryAfterMs) : backoff;
    const factor = Number.isFinite(error.retryAfterMs) ? 1 + Math.random() * 0.2 : 0.8 + Math.random() * 0.4;
    return Math.round(base * factor);
  }

  function scheduleRefresh(delay, jitter = true) {
    if (refreshTimer) clearTimeout(refreshTimer);
    const scheduledDelay = jitter ? Math.round(delay * (0.9 + Math.random() * 0.2)) : delay;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, scheduledDelay);
    return scheduledDelay;
  }

  async function refresh() {
    const status = $("#feed-status");
    let nextDelay = REFRESH_MS;
    let jitterScheduled = true;
    try {
      const snapshot = await fetchAircraft();
      const items = classifyTraffic(snapshot.list, Date.now());
      consecutiveFailures = 0;
      lastSuccessfulFetch = snapshot.fetchedAt;
      renderBoard(items);
      updateMap(items);
      renderHistory();
      selectLatestDeparture(items);
      $("#last-update").textContent = new Date(lastSuccessfulFetch).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      const ageSeconds = Math.max(0, Math.floor((Date.now() - lastSuccessfulFetch) / 1000));
      const delayed = ageSeconds > DELAYED_MS / 1000;
      const stale = ageSeconds > STALE_MS / 1000;
      $("#live-dot").className = stale ? "live-dot error" : delayed ? "live-dot" : "live-dot online";
      status.textContent = stale ? "FEED STALE" : delayed ? "FEED DELAYED" : `${items.length} AIRCRAFT · LIVE`;
      const freshness = ageSeconds ? ` · SNAPSHOT ${ageSeconds}s OLD` : "";
      $("#status-ticker").textContent = `${COVERAGE_RADIUS_NM} NM POSITION COVERAGE AROUND KVNY${freshness} · AIRPORT RELATION INFERRED ONLY WHEN MOVEMENT SUPPORTS IT · NEARBY TRAFFIC REMAINS UNCONFIRMED`;
    } catch (error) {
      $("#live-dot").className = "live-dot error";
      const reason = describeFeedFailure(error);
      nextDelay = nextRetryDelay(error);
      jitterScheduled = false;
      const ageSeconds = lastSuccessfulFetch ? Math.floor((Date.now() - lastSuccessfulFetch) / 1000) : null;
      status.textContent = lastSuccessfulFetch && ageSeconds > STALE_MS / 1000 ? "FEED STALE" :
        lastSuccessfulFetch ? "FEED DELAYED" : reason;
      const lastData = ageSeconds === null ? "" : ` · LAST DATA ${ageSeconds}s OLD`;
      const retryHeader = Number.isFinite(error.retryAfterMs) ? " · RETRY-AFTER HONORED" : "";
      $("#status-ticker").textContent = `${reason}${lastData}${retryHeader} · RETRY IN ${Math.round(nextDelay / 1000)}s`;
      console.warn("ADS-B refresh failed", error);
    } finally {
      scheduleRefresh(nextDelay, jitterScheduled);
    }
  }

  function playTone(kind) {
    if (!prefs.enabled && kind !== "preview") return;
    try {
      audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state === "suspended") audioContext.resume();
      const now = audioContext.currentTime;
      const notes = kind === "arrival" ? [740, 520] : kind === "departure" ? [520, 740] : [660];
      notes.forEach((frequency, index) => {
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();
        oscillator.type = "square";
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0, now + index * 0.13);
        gain.gain.linearRampToValueAtTime(Math.max(.001, prefs.volume * .09), now + index * .13 + .012);
        gain.gain.exponentialRampToValueAtTime(.001, now + index * .13 + .1);
        oscillator.connect(gain).connect(audioContext.destination);
        oscillator.start(now + index * 0.13);
        oscillator.stop(now + index * 0.13 + .12);
      });
    } catch (error) {
      console.warn("Audio is unavailable in this browser", error);
    }
  }

  function setupControls() {
    prefs = { ...prefs, ...safeStorage.read(PREFS_KEY, {}) };
    $("#sound-toggle").setAttribute("aria-pressed", String(prefs.enabled));
    $("#sound-label").textContent = prefs.enabled ? "SOUND ON" : "SOUND OFF";
    $("#volume").value = String(Math.round(prefs.volume * 100));
    $("#new-aircraft-alert").checked = Boolean(prefs.newAircraft);
    $("#cooldown").value = String(prefs.cooldownMs);
    $("#sound-toggle").addEventListener("click", async () => {
      prefs.enabled = !prefs.enabled;
      $("#sound-toggle").setAttribute("aria-pressed", String(prefs.enabled));
      $("#sound-label").textContent = prefs.enabled ? "SOUND ON" : "SOUND OFF";
      safeStorage.write(PREFS_KEY, prefs);
      if (prefs.enabled) {
        for (const hex of tracked.keys()) lastAlert.set(hex, Date.now());
        playTone("preview");
      }
    });
    $("#preview-sound").addEventListener("click", () => playTone("preview"));
    $("#volume").addEventListener("input", (event) => {
      prefs.volume = Number(event.target.value) / 100;
      safeStorage.write(PREFS_KEY, prefs);
    });
    $("#new-aircraft-alert").addEventListener("change", (event) => {
      prefs.newAircraft = event.target.checked;
      safeStorage.write(PREFS_KEY, prefs);
    });
    $("#cooldown").addEventListener("change", (event) => {
      prefs.cooldownMs = Number(event.target.value);
      safeStorage.write(PREFS_KEY, prefs);
    });
    $("#aircraft-search").addEventListener("input", renderDirectory);
    document.querySelectorAll(".filter-button").forEach((button) => button.addEventListener("click", () => {
      activeCategory = button.dataset.category;
      document.querySelectorAll(".filter-button").forEach((b) => b.classList.toggle("active", b === button));
      renderDirectory();
    }));
  }

  function updateClock() {
    $("#utc-clock").textContent = `UTC ${new Date().toISOString().slice(11, 19)}`;
  }

  function start() {
    setupControls();
    setupMap();
    loadRegistry();
    renderHistory();
    updateClock();
    setInterval(updateClock, 1000);
    refresh();
  }

  if (window.L) start();
  else window.addEventListener("load", start, { once: true });
})();
