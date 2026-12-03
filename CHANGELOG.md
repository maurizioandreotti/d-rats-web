# Changelog

All notable changes to **D-RATS Web** are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
* Documentation overhaul: `docs/architecture.md`, `docs/protocols.md`, `docs/api-reference.md`, `docs/development.md`, `docs/deployment.md`, `docs/testing.md`, `CONTRIBUTING.md`, `SECURITY.md`.
* Config panel: every field now reaches the engine or is removed (#19). `src/store/config-coverage.test.ts` fails if an `AppConfig` field is read only by the panel that writes it.
* Per-port rows in the Ports panel (`components/SerialConnect.tsx`, serial ports only): `Sniff`, `Raw text`, `Flow control`, read live through `engine/port-flags.ts` so a change reaches a port that is already connected without a reconnect.
* `utils/format.ts`: `formatTime(ts, showUtc)` used by EventLog, ChatPanel, PingPanel, StationsList and SnifferPanel; `displayName(callsign, myName)`.

### Changed
* `units` removed from `AppConfig`: nothing read it, and the reference uses it only for GPS distances, which no panel here displays. Persist version `6` drops it from a stored config and fills in the per-port flags and the engine defaults.
* `raw` is off by default and gates only the text path in `Transport` (the reference's compat mode). A complete line is delivered as soon as the flag is in force; a partial line still waits for its terminator.
* `flowControl` decides whether `0x11`/`0x13` in the incoming stream are control bytes or data (`applyFlowControl()` in `engine/serial.ts`). Web Serial has no xonxoff option, so `open()` always gets `flowControl: 'none'` — the setting is an interpretation, not a driver mode.
* `signOffMessage` is sent as a status on disconnect, before the port closes.

## [0.1.2] — 2026-05-11
* PWA: `vite-plugin-pwa` `autoUpdate`, workbox cache for `**/*.{js,css,html,svg,png,ico,json}` and OSM tiles `CacheFirst` 30 d (`vite.config.ts:8`).
* File transfer: windowed `DAT/REQACK/ACK` with id rewrite fix, auto-accept `OK`, `cancelTransfer`, file-level single-shot `deflate` before chunking (`src/engine/file.ts:6`).
* RPC: `FILE_LIST`/`PULL`/`DELETE` on fixed session `2`, `US/RS/GS` dict codec, gated by `allowRemoteFileTransfers`/`remoteDeletePassword` (`src/engine/rpc.ts:9`).
* GPS: NMEA + GPS-A/APRS `$$CRC` MIC-tolerant parsing, `distance`/`bearing`/`toMaidenhead` (`src/engine/gps.ts:5`).
* Stores: `useConfigStore` `drats-config` v3 (`src/store/config-store.ts:14`), `IndexedDB` `drats-web/handles` for folder handle (`src/engine/local-files.ts:10`).

## [0.1.0] — Initial PWA port
* Web Serial with XON/XOFF, DTR/RTS, 8-B chunked writes (`src/engine/serial.ts:56`), `Transport` SOB/EOB (`src/engine/transport.ts:5`), multi-port `TransportManager` (`src/engine/transport-manager.ts:13`).
* DDT2 codec `0xDD`/`0x22`, header `25 B`, `~` padding, `yEnc` + CRC-CCITT `0x1021` (`src/engine/ddt2.ts:5`, `src/engine/crc.ts:1`, `src/engine/yencode.ts:1`).
* Sessions: control-channel negotiation `T_NEW/T_ACK/T_END` on session `0` with `10 × 5 s/15 s` retries (`src/engine/session-mgr.ts:41`).
* Chat on session `1`: `DEF/PING_REQ/PING_RSP/PING_ERQ/PING_ERS/STATUS` (`src/engine/chat.ts:11`), `useDratsEngine` wiring (`src/hooks/useDratsEngine.ts:23`).

[Unreleased]: https://github.com/maurizioandreotti/d-rats-web/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/maurizioandreotti/d-rats-web/releases/tag/v0.1.2
[0.1.0]: https://github.com/maurizioandreotti/d-rats-web/releases/tag/v0.1.0
