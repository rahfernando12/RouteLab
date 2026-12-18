# RouteLab — Multi-Hub Flight Explorer (v3 · Airline Staff / Non-Rev Edition)

A single-file Progressive Web App (PWA) for comparing **Direct vs. 1-Stop Hub Connections** and **Same-Country Nearby Escapes**, calibrated for airline staff / non-rev standby travelers.

## Key Features
- **Zero API Calls on Load:** Starts in Standby mode with a built-in Offline Demo Sample (`DOH → MIA` via `LHR` & `BCN`) plus UK, US, India, and Thailand Nearby Escape previews.
- **5-Pillar 100-Point Connection Score:** Evaluates **Safety Net (25)**, **Buffer vs. Effective MCT (25)**, **Border & Entry Ease (25)**, **Terminal & Carrier Seamlessness (10)**, and **Speed vs. Direct (15)** with travel-native tiers (`Seamless`, `Smooth`, `Moderate`, `Inconvenient`) and hard-gate caps (`Visa Required`, `Tight / Sub-MCT`, `Last Flight Today`).
- **Traveler Profile Drawer (`localStorage`):** Blank by default; supports Primary & Dual Passports (66 countries), 16 active visas/ETAs/residencies, Separate/Non-Rev vs. Protected ticket modes, Preferred Alliances (`oneworld`, `Star Alliance`, `SkyTeam`), and custom ZED carriers — recalculating instantly with 0 API calls.
- **Nearby Escape Mode:** Strictly opt-in reverse arrival lookup (`?direction=Arrival`) intersecting Haversine same-country airports (`150 / 350 / 800 km`) with live/cached destination arrivals.
- **Side-by-Side Comparison Matrix & Airline SVG Logos:** 148 carriers with multi-tier Soaring Symbols SVG + inline monogram fallback.

## Repository Structure
```text
RouteLab/
├── index.html                 # GitHub Pages PWA entrypoint (HTML/CSS/JS)
├── data/                      # Static JSON databases (0 paid API credits)
│   ├── airlines.json          # 148 carriers + SVG logo/fallback metadata
│   ├── airports-lite.json     # 320 commercial airports (lat/lon/country)
│   ├── alliances.json         # oneworld, Star Alliance, SkyTeam rosters
│   ├── hubs.json              # 105 global hub MCTs, borders & non-rev notes
│   ├── passports-visas.json   # 66 passports, 16 active credentials, 2026 rules
│   └── scoring-config.json    # Scoring weights, brackets & Nearby Escape config
└── backend/
    └── Code.gs                # Google Apps Script AeroDataBox v3 proxy
```

## Backend Setup (`backend/Code.gs`)
1. Open a Google Sheet → **Extensions → Apps Script** and paste `backend/Code.gs`.
2. In **Project Settings → Script Properties**, add `AERODATABOX_API_KEY` (your RapidAPI key for `aerodatabox.p.rapidapi.com`).
3. Click **Deploy → New deployment → Web app** (*Execute as: Me*, *Access: Anyone*).
4. Paste the `/exec` URL into RouteLab's **Backend** tab (stored locally in `localStorage`).
