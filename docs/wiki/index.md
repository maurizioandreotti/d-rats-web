# D-RATS Web Wiki

- [Features](features.md) — What's implemented: chat, stations, position requests, map, file transfer (local folder + remote RPC browsing), config, sniffer, event log
- [Radio Setup](radio-setup.md) — Serial port configuration, settings tables per ICOM model, GPS TX setup, ICF programming files, ratflector gateway
- [Technical Aspects](technical.md) — D-STAR RF layer vs serial data, Own Callsign 1/2, callsign suffixes (/P), ICOM GPS data format
- [Webapp Architecture](architecture.md) — how the PWA is built: no server, the three layers, where data goes, what works offline, where your data lives
- [Troubleshooting](troubleshooting.md) — No data from radio, GPS positions not appearing, ping not getting response

## Developer Docs

These are not in the app. What renders here is the operator pages listed above, and those are the pages that work offline on a field machine. The developer pages are the repo's own files, so they open on GitHub — which needs network, and since the repo is private it only opens in a GitHub session logged into the maintainer's account.

- [Architecture](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/architecture.md) — layered architecture, engine, stores, UI flows
- [Protocols](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/protocols.md) — DDT2, control, chat, file, RPC, GPS, ratflector wire formats
- [API Reference](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/api-reference.md) — symbol-level engine/store/hook/component API
- [Development](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/development.md) — setup, scripts, conventions
- [Deployment](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/deployment.md) — build, PWA install, static hosting, bridge
- [Testing](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/testing.md) — Vitest patterns & manual radio verification

See also: [README](https://github.com/maurizioandreotti/d-rats-web/blob/main/README.md) · [CONTRIBUTING](https://github.com/maurizioandreotti/d-rats-web/blob/main/CONTRIBUTING.md) · [SECURITY](https://github.com/maurizioandreotti/d-rats-web/blob/main/SECURITY.md)

## Quick Reference

| Topic | Page |
|-------|------|
| Browsing/pulling files from another station | [Features → File Transfer](features.md#file-transfer) |
| Sharing your own files with other stations | [Features → File Transfer → Local](features.md#local-left) |
| ID-51, IC-2820, ID-5100 serial settings | [Radio Setup → ICOM](radio-setup.md#icom-d-star-radios) |
| GPS position TX configuration | [Radio Setup → GPS](radio-setup.md#icom-id-51a--id-51e--id-51a) |
| ICF programming files (support-material/) | [Radio Setup → ICF](radio-setup.md#icf-programming-files) |
| No data / no GPS / no ping | [Troubleshooting](troubleshooting.md) |
| How the app is built / what works offline | [Webapp Architecture](architecture.md) |
| /P suffix not showing in app | [Technical → Callsign Suffixes](technical.md#callsign-suffixes-p-r-etc) |
| ICOM GPS NMEA + station ID format | [Technical → ICOM GPS Data Format](technical.md#icom-gps-data-format) |
