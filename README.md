# VNY Airwatch — Van Nuys Flighttracker

A Van Nuys Airport traffic-monitoring board designed for a landscape iPad or desktop. The static site combines ADS-B position reports, short position history, an interactive map, a local aircraft registry snapshot interface, recent movement logging, and opt-in synthesized alerts.

## Architecture

- **Static frontend:** HTML, CSS and JavaScript hosted on GitHub Pages. No server, API key, or visitor-side registry download is required.
- **Live positions:** [ADSB.lol](https://adsb.lol/) documented `/v2/point/34.2098/-118.4897/250` endpoint ([API docs](https://api.adsb.lol/docs), [OpenAPI schema](https://api.adsb.lol/api/openapi.json)), polled every 10 minutes. The keyless API limit is 500 requests per day per IP; this cadence is about 144 requests per continuously open tab per day, leaving headroom for retries and other clients on the same IP. The limit is shared across tabs and devices using that IP. The client reads the v2 `ac` array and also accepts `aircraft` for compatibility. This is a geographically scoped position feed, not an airport arrival/departure feed and does not provide confirmed destinations. Its 250 NM coverage offers context beyond a tight airport radius; the interface only calls traffic inbound or outbound when movement across successive positions supports the classification. Other traffic is marked nearby/unconfirmed and shown in its own board section.
- **Map:** [Leaflet](https://leafletjs.com/) and OpenStreetMap tiles when the CDN is reachable, with an interactive built-in schematic map fallback so aircraft remain selectable if the map library cannot load.
- **Movement log and preferences:** local browser storage, capped to 100 events and a 24-hour retention window. They are per-device and are not synchronized.
- **Aircraft registry:** `data/registry.json` defines the static snapshot format. It currently contains no FAA records. No owner name/address is inferred or displayed; registry owner, operator and beneficial owner are distinct concepts, and no occupant inference is made.
- **Optional proxy:** `PROXY_FEED_URL` in `app.js` can point to a first-party HTTPS endpoint that returns the same ADSB.lol JSON response; it is blank by default and the client tries it before the direct feed. No proxy is included or deployed because ADSB.lol access terms and browser reachability could not be verified from this environment.

## Run locally

Serve this directory over HTTP (the browser blocks local JSON fetches from `file://`):

```sh
python3 -m http.server 8000
```

Open <http://localhost:8000>. The live feed and map tiles require network access. The live feed may be unavailable due to source outages, browser/network policy, or CORS; the dashboard reports the failure reason and retries with exponential backoff and jitter. A successful response resets the polling interval. After a missed poll, the last successful data is marked delayed until it is 30 minutes old, then marked stale. HTTP 429 responses honor `Retry-After` when exposed by CORS. The request timeout uses `AbortController` for compatibility with iPad Safari versions that do not support `AbortSignal.timeout()`. Aircraft history and classification start fresh after a page reload.

## Data sources and limitations

ADSB.lol supplies current positions and aircraft identifiers where broadcast. It is not authoritative for an airport destination. This implementation deliberately avoids inferring an airport association from a callsign or proximity alone. Arrival/departure determinations are conservative estimates from several observed positions and airport proximity; they are not flight-plan confirmations. Feed coverage, refresh cadence and availability depend on ADSB.lol.

The client uses a plain GET to `/v2/point/34.2098/-118.4897/250` with no custom request headers, so it should not require a CORS preflight. GitHub Pages does not proxy browser requests: the browser still requires ADSB.lol to return an `Access-Control-Allow-Origin` header for the site origin. A Fetch `TypeError` alone cannot distinguish a CORS rejection from DNS, TLS, offline, or extension/content-filter blocking. If a response is readable, the UI reports HTTP failures separately (including 429 and 5xx); 429 retries honor `Retry-After` when exposed by CORS. The API's keyless limit is 500 requests per day per IP, shared by every tab and device behind that IP; a 10-minute interval uses approximately 144 requests per tab per day.

### Browser DevTools check

1. Open the dashboard in Chrome, open **DevTools → Network**, enable **Preserve log**, and filter for `adsb.lol`; reload the page.
2. Inspect the GET request URL and status. If it shows **(blocked:cors)** or no status, check the Console for the browser's CORS message; if it shows `ERR_NAME_NOT_RESOLVED`, `ERR_CERT_*`, or `ERR_BLOCKED_BY_CLIENT`, investigate DNS/TLS or an extension/filter.
3. If an OPTIONS request appears, inspect its `Origin`, `Access-Control-Request-Method`, and `Access-Control-Request-Headers`, then verify the response has matching `Access-Control-Allow-Origin`, allowed method/header values, and a successful status. The app sends no custom headers, so an OPTIONS preflight is unexpected.
4. For a readable GET response, check the HTTP status, `Access-Control-Allow-Origin`, and JSON body. The client accepts the `ac` array and the legacy `aircraft` array. A 429 may include `Retry-After`; 5xx indicates an upstream service error.
5. Retry in a private window with extensions disabled. A successful `curl` request alone does not prove browser CORS works. For iPad Safari, use Safari's Web Inspector connected to the iPad.

### Optional same-source proxy

GitHub Pages cannot host a backend. If DevTools confirms that the browser's direct GET is blocked by CORS, a separately hosted first-party HTTPS endpoint could relay the same ADSB.lol response; set `PROXY_FEED_URL` only after verifying ADSB.lol's current terms and the proxy's access controls, caching and rate limits. No proxy service or deployment is included: the environment could not verify the live CORS behavior or ADSB.lol terms, so adding a specific proxy would be premature. The client can try a configured proxy first and then fall back to the direct source.

The FAA Releasable Aircraft Database is the intended primary registration source. The build environment used for this initial project could not resolve external hosts, so the FAA release format, download endpoint, redistribution terms and a reliable update process could not be verified. Consequently, this version does **not** download or publish FAA registry records and does not claim that registry enrichment is active. The empty `data/registry.json` keeps the UI honest. Do not populate it with private residential addresses or unsupported beneficial-owner claims. Before adding an importer, verify the current FAA file schema, terms, date/version, and licensing; then generate a minimal static snapshot in a scheduled server-side workflow rather than making visitors download FAA source files.

The static registry interface reads `data/registry.json` separately from the live feed. To populate it, replace the empty `records` array with vetted FAA-derived JSON records containing `registration`, `hex`, `manufacturer`, `model`, `category`, `year`, and `serial`. An owner name is shown only when its record also includes `source`, an HTTPS `sourceUrl`, `verifiedAt`, `confidence`, and `limitations`. Owner addresses are intentionally not part of this public-site format. A CSV must be converted to this JSON structure; no registry importer is currently configured. An empty/missing registry only limits registration enrichment and does not prevent live position polling.

ADSBDB and ADS-B Exchange are not used as automated enrichment providers in this version. Their production terms, access conditions and redistribution permissions have not been independently verified here. Public-record links are provided for manual follow-up.

## Deploy

1. Push the project to a GitHub repository with the default branch named `main`.
2. In **Settings → Pages**, select **GitHub Actions** as the build and deployment source if it is not selected automatically.
3. The workflow at `.github/workflows/pages.yml` publishes the repository on every push to `main` and supports manual dispatch.
4. The resulting URL is `https://<owner>.github.io/<repository>/`.

No secrets are required. The site is a static deployment; GitHub Pages cannot run a persistent API, SQLite database, scheduled backend or private-key service. Registry refresh automation and server-side persistence require a separately reviewed GitHub Actions data-generation workflow or another backend. Do not place API credentials in this frontend.

## Operation

- Sound starts **off**. Enable it from the board after a user gesture; preview and inbound/outbound tones use the Web Audio API. The new-traffic alert is optional, cooldowns are per aircraft, and the volume setting is stored locally.
- Reduced-motion preferences disable the character-flap animation.
- The default map shows Van Nuys and surrounding airspace; use the map controls to zoom or **Center on VNY**.
- Registration/ICAO lookup links open public records in a new tab.
