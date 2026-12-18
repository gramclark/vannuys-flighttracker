# VNY Airwatch — Van Nuys Flighttracker

A Van Nuys Airport traffic-monitoring board designed for a landscape iPad or desktop. The static site combines ADS-B position reports, short position history, an interactive map, a local aircraft registry snapshot interface, recent movement logging, and opt-in synthesized alerts.

## Architecture

- **Static frontend:** HTML, CSS and JavaScript hosted on GitHub Pages. No backend, API key, or visitor-side registry download is required.
- **Live positions:** The Pages workflow retrieves and validates ADSB.lol's documented [`/v2/point/34.2098/-118.4897/3` endpoint](https://api.adsb.lol/docs) ([OpenAPI schema](https://api.adsb.lol/api/openapi.json), 3 NM radius centered on KVNY) on each site publish, then publishes a timestamped JSON snapshot at the site's origin. The browser reads that snapshot every 10 minutes and never calls ADSB.lol directly. The automatic 10-minute workflow schedule is currently paused, so snapshots refresh only on site publishes or manual workflow runs; restoring the schedule resumes automatic refreshes. The keyless upstream limit is 500 requests per day per IP. The snapshot contains the response's `ac` array (and the client also accepts `aircraft` for compatibility). It is a geographically scoped position feed, not an airport arrival/departure feed and does not provide confirmed destinations. The interface only calls traffic inbound or outbound when movement across successive positions supports the classification; other traffic is marked nearby/unconfirmed and shown in its own board section.
- **Map:** [Leaflet](https://leafletjs.com/) and OpenStreetMap tiles when the CDN is reachable, with an interactive built-in schematic map fallback so aircraft remain selectable if the map library cannot load.
- **Aircraft photos:** Selecting an aircraft requests its photo on demand from the [Planespotters Photo API](https://www.planespotters.net/photo/api). The selected flight strip displays the returned thumbnail directly from Planespotters, links it to the API's original photo page, and visibly credits the photographer, as required by the API terms. The app does not intentionally persist or re-host photos or photo responses. The API requires a browser request with a site `Origin` or `Referer`, so serve the site over HTTP(S); photos show a clear fallback when the aircraft has no usable ICAO hex, no photo, or the service is unavailable.
- **Movement log and preferences:** local browser storage, capped to 100 events and a 24-hour retention window. They are per-device and are not synchronized.
- **Aircraft registry:** `data/registry.json` defines the static snapshot format. It currently contains no FAA records. No owner name/address is inferred or displayed; registry owner, operator and beneficial owner are distinct concepts, and no occupant inference is made.

## Run locally

Serve this directory over HTTP (the browser blocks local JSON fetches from `file://`):

```sh
python3 .github/scripts/fetch_adsb_snapshot.py --output data/adsb-snapshot.json
python3 -m http.server 8000
```

Open <http://localhost:8000>. The snapshot script requires network access to ADSB.lol; map tiles require network access to OpenStreetMap. The browser refreshes the same-origin snapshot every 10 minutes. If a local snapshot request fails, the dashboard reports the HTTP/network error, keeps the last displayed data, and retries with exponential backoff. Snapshot age is based on its upstream fetch timestamp: it is marked delayed after 20 minutes and stale after 30 minutes. The request timeout uses `AbortController` for compatibility with iPad Safari versions that do not support `AbortSignal.timeout()`. Aircraft history and classification start fresh after a page reload.

## Data sources and limitations

ADSB.lol supplies current positions and aircraft identifiers where broadcast. It is not authoritative for an airport destination. This implementation deliberately avoids inferring an airport association from a callsign or proximity alone. Arrival/departure determinations are conservative estimates from several observed positions and airport proximity; they are not flight-plan confirmations. Feed coverage, refresh cadence and availability depend on ADSB.lol.

The workflow publishes `data/adsb-snapshot.json` with a `fetchedAt` timestamp and an `ac` array. The browser requests this same-origin file, so browser access does not depend on ADSB.lol CORS headers. Every Pages publish (a push to `main` or manual dispatch) fetches and validates the upstream response before deployment. The automatic 10-minute schedule is paused; restore the schedule trigger in `.github/workflows/pages.yml` to resume automatic snapshot refreshes. If ADSB.lol is unavailable or returns invalid data, the build fails before deployment and the previously published site/snapshot remains available. The UI uses the snapshot timestamp to show live, delayed, or stale data.

### Snapshot diagnostics

In browser DevTools, filter Network requests for `adsb-snapshot.json` and confirm the same-origin response has a recent `fetchedAt` timestamp and an `ac` array. For upstream failures or invalid response data, inspect the Pages workflow's **Fetch and validate ADSB.lol snapshot** step. No browser-to-ADSB.lol request or third-party proxy is used.

The FAA Releasable Aircraft Database is the intended primary registration source. The build environment used for this initial project could not resolve external hosts, so the FAA release format, download endpoint, redistribution terms and a reliable update process could not be verified. Consequently, this version does **not** download or publish FAA registry records and does not claim that registry enrichment is active. The empty `data/registry.json` keeps the UI honest. Do not populate it with private residential addresses or unsupported beneficial-owner claims. Before adding an importer, verify the current FAA file schema, terms, date/version, and licensing; then generate a minimal static snapshot in a scheduled server-side workflow rather than making visitors download FAA source files.

The static registry interface reads `data/registry.json` separately from the live feed. To populate it, replace the empty `records` array with vetted FAA-derived JSON records containing `registration`, `hex`, `manufacturer`, `model`, `category`, `year`, and `serial`. An owner name is shown only when its record also includes `source`, an HTTPS `sourceUrl`, `verifiedAt`, `confidence`, and `limitations`. Owner addresses are intentionally not part of this public-site format. A CSV must be converted to this JSON structure; no registry importer is currently configured. An empty/missing registry only limits registration enrichment and does not prevent live position polling.

ADSBDB and ADS-B Exchange are not used as automated enrichment providers in this version. Their production terms, access conditions and redistribution permissions have not been independently verified here. Public-record links are provided for manual follow-up.

## Deploy

1. Push the project to a GitHub repository with the default branch named `main`.
2. In **Settings → Pages**, select **GitHub Actions** as the build and deployment source if it is not selected automatically.
3. The workflow at `.github/workflows/pages.yml` publishes the site on every push to `main` and on manual dispatch. The automatic 10-minute schedule is paused and can be resumed by restoring its schedule trigger. Each run validates a fresh upstream snapshot before deployment.
4. The resulting URL is `https://<owner>.github.io/<repository>/`.

No secrets or API keys are required. The site is a static deployment; GitHub Pages cannot run a persistent API or SQLite database. The GitHub Actions workflow generates the ADSB.lol snapshot without committing it to the repository when triggered by a push or manual dispatch; automatic scheduled runs are paused. Do not place API credentials in the frontend.

## Operation

- Sound starts **off**. Enable it from the board after a user gesture; preview and inbound/outbound tones use the Web Audio API. The new-traffic alert is optional, cooldowns are per aircraft, and the volume setting is stored locally.
- Reduced-motion preferences disable the character-flap animation.
- The default map shows a close view of Van Nuys within the feed's 3 NM radius; use the map controls to zoom or **Focus on VNY**.
- Registration/ICAO lookup links open public records in a new tab.
