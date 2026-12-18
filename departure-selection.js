(() => {
  "use strict";

  const HISTORY_WINDOW_MS = 24 * 60 * 60_000;

  function latestDeparture(events, now = Date.now()) {
    if (!Array.isArray(events)) return null;
    return events.reduce((latest, event) => {
      const time = Number(event?.time);
      if (event?.movement !== "RECENTLY DEPARTED" || !event.hex ||
        !Number.isFinite(time) || now - time < 0 || now - time >= HISTORY_WINDOW_MS) return latest;
      return !latest || time > latest.time ? { ...event, time } : latest;
    }, null);
  }

  function latestAvailableDeparture(events, availableHexes, now = Date.now()) {
    const departure = latestDeparture(events, now);
    if (!departure) return null;
    const available = new Set([...availableHexes].map((hex) => String(hex).trim().toLowerCase()));
    return available.has(String(departure.hex).trim().toLowerCase()) ? departure : null;
  }

  const api = { latestDeparture, latestAvailableDeparture };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else window.VNYDepartureSelection = api;
})();
