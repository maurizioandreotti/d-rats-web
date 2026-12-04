# Changelog

All notable changes to **D-RATS Web** are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
* Documentation overhaul: `docs/architecture.md`, `docs/protocols.md`, `docs/api-reference.md`, `docs/development.md`, `docs/deployment.md`, `docs/testing.md`, `CONTRIBUTING.md`, `SECURITY.md`.
* Config panel: every field now reaches the engine or is removed (#19). `src/store/config-coverage.test.ts` fails if an `AppConfig` field is read only by the panel that writes it.
* Per-port rows in the Ports panel (`components/SerialConnect.tsx`, serial ports only): `Sniff`, `Raw text`, `Flow control`, read live through `engine/port-flags.ts` so a change reaches a port that is already connected without a reconnect.
* Write-path pacing for serial ports (`src/engine/tx-pacing.ts`, #18): the write loop now gives the link time between pieces. `chunkBytes` (default 8, panel range 1–64) is how much is written at a time, `chunkPauseMs` (default 10, panel range 0–100) is the wait on top of the physical part, and that physical part is computed from the port's own framing — `bitsPerByte()` counts the start bit, so 8N1 is 10 bits/byte, and `chunkDrainMs(9600, 10, 8)` is 8 ms. The wait falls only **between** chunks: waiting after the last one would hold the send queue for a full drain with nothing left to send. A ratflector port has no drain (a TCP bridge delivers what the server sends), but the configured pause still applies. Persist version `7` carries the three fields and clamps them the way the panel clamps them.
* `ixany` (`src/engine/serial.ts:176`, default on, matching the reference): a character received while in XOFF state releases that state, and is still delivered as data — the flag is about the state, not about dropping bytes.
* Ports panel: Chunk / Pause / IXANY rows, and the total wait per port that the loop actually sleeps (drain + pause), which is the number the Files tab reports for the selected port.
* `utils/format.ts`: `formatTime(ts, showUtc)` used by EventLog, ChatPanel, PingPanel, StationsList and SnifferPanel; `displayName(callsign, myName)`.
* Attribution for where the protocol comes from (#21): a "Lineage and credit" section in `README.md`, a "Protocol lineage" row in the Info panel (`src/components/InfoPanel.tsx`), and one line in `CONTRIBUTING.md` stating that the credit lives there rather than in file headers. Attribution, not a copyright claim: no file, snippet or comment here comes from the reference source.
* The transfer row carries the failure cause (#22): `FileTransferItem.cause` is written by the engine's failure callback and by the paths that catch an error (Local-pane Upload, Remote-pane Download), and the Files tab shows it under the row. A Stop by the operator is recorded as `stopped by the operator`, so a red row does not read as a link failure. The clause goes on the row, the full engine sentence in `title`.
* Testing rule and tracker (#23): every feature gets its own test set at the same time as the feature (`AGENTS.md` → "Testing Rule"), and `docs/testing.md` now has a "Tests To Do" section listing the behaviours nothing asserts yet, so the gap list is readable instead of being a guess.
* Delete confirmation names the peer's allow list (#17): `deleteConfirmMessage()` in `src/components/RemoteBrowser.tsx`. The gate is not ours — the reference `rpc_file_delete()` checks its `delete_from` group *before* the password, so the operator has to be told what the peer will compare, and that is not always what the Config panel shows: the comparison is an exact `.upper()` match against the 8-byte header field with no space trimming, and an unconfigured install (the reference default is the empty string) denies every delete. The popup names the exact string the peer looks for, the 8-byte shape a longer callsign arrives as, and the case where nothing can be matched at all.
  * Test: `src/components/RemoteBrowser.test.tsx` asserts the four lines the operator reads — the list is the peer's, the exact entry, the 8-byte shape, the blank callsign — through the confirm spy, and the wording tests cancel the confirm so no delete reaches the air.
* CI workflow (`.github/workflows/ci.yml`, #23): `typecheck`, `test`, `lint` and `build` on every push and PR, which is what makes the gap list enforceable. `src/engine/rpc.test.ts` no longer patches the private `handleJob` through `any`, so lint runs clean (0 errors).

### Changed
* `units` removed from `AppConfig`: nothing read it, and the reference uses it only for GPS distances, which no panel here displays. Persist version `6` drops it from a stored config and fills in the per-port flags and the engine defaults.
* `raw` is off by default and gates only the text path in `Transport` (the reference's compat mode). A complete line is delivered as soon as the flag is in force; a partial line still waits for its terminator.
* `flowControl` decides whether `0x11`/`0x13` in the incoming stream are control bytes or data (`applyFlowControl()` in `engine/serial.ts`). Web Serial has no xonxoff option, so `open()` always gets `flowControl: 'none'` — the setting is an interpretation, not a driver mode.
* `signOffMessage` is sent as a status on disconnect, before the port closes.
* The Events TX line is printed after the bytes have been handed to the driver (`src/engine/session-mgr.ts:313`), not when the frame was queued. With write-side pacing the two can be seconds apart, and a field log that prints the line at queue time reads as "we sent it" while the link was still carrying the previous block.
* The Ports panel states that the app does not assert PTT itself: DTR/RTS are asserted once at connect and there is no per-burst key control. The reference's `compat_delay` flush is deliberately not ported — Web Serial exposes no such flush, and the configured pause is the part that actually applies here.
* The Files tab's pacing line reads the selected port, so it moved after the `rpc-store` reads: as first written it read `port` before that variable existed, which is a `ReferenceError` in the browser and the whole tab would not render. `src/components/FileTransfer.test.tsx` is the test that caught it.
* The Wiki panel embeds only the operator pages (#20): the six developer md files are no longer imported with `?raw`, so the bundle and the service-worker precache carry about 26 KB of markdown instead of about 142 KB. The developer pages are links to the repo, with the panel stating that they open on GitHub — private repo, so they need network and a logged-in session, which a field machine does not have. `isInternalHref()` lost its `./wiki/name.md` disambiguation because there is nothing left to disambiguate, and `docs/wiki/index.md` and `docs/wiki/architecture.md` now say which pages work offline. `src/components/WikiPanel.test.tsx` pins which link resolves in-app and which opens GitHub.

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
