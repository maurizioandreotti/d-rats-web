# Testing Guide

## Toolchain

* **Vitest 4** (`vitest.config.ts:1`) — environment `node` by default; a component or store test that needs a DOM declares `// @testing-library/jest-dom` plus `// @vitest-environment jsdom` at the top of the file
* **Testing Library** (`@testing-library/react`, `jest-dom`) for component tests (if added)
* **TypeScript** project `tsc -b` as a correctness gate

## Running Tests

```bash
npm run test        # vitest run — single shot
npm run test:watch  # vitest watch mode
npm run typecheck   # tsc -b (no emit) — required in CI
```

## What's Covered

All protocol layers are tested **in-memory** without serial/WebSocket; the component rows are jsdom renders:

| Test file | What it proves | Pattern |
|-----------|----------------|---------|
| `ddt2.test.ts` | Encode→decode round-trip, `0xDD`/`0x22` magic, CRC corruption → `null`, compress toggle, station trim/pad `~` | Pure function calls to `encodeFrame`/`decodeFrame` (`src/engine/ddt2.ts:72`) |
| `transport.test.ts` | SOB/EOB framing across fragmented `addDataCallback` chunks, `hasBufferedData`, GPS/raw fast paths suppressed when SOB pending | In-memory `RadioSerial` stub → `Transport` (`src/engine/transport.ts:67`) |
| `session-mgr.test.ts` | `T_NEW`/`ACK`/`END` FSM, `local→remote` id rewrite (`session-mgr.ts:292`), dedup, teardown echo, retry via `setRetryTiming({newSessionRetryMsFirst:10,…})`, and that the retry window is counted **from the write** — a peer answering 4.31 s after the bytes went on the air does not get a second request, while a silent peer is still retried a full 5 s after that write. Plus the control-channel reporting (#28): one call per control frame in both directions, none for a frame addressed to a third station (its line would claim a request we never made), and that the pair an ack carries is the id the data frames are addressed with | Two `SessionManager` instances wired via `setOutgoingCallback`; the timing cases fake timers and make the outgoing callback take the gate's delay, so the window is measured from the moment the callback resolves |
| `file-transfer.test.ts` | Full handshake `NEW(5)` → offer `[u32LE size][name]` → auto `OK` → windowed `DAT/REQACK/ACK` → `inflate` & `endSession`; rejection & `cancelTransfer` paths. Each reported stall carries the **phase** it happened in, not only the sentence: `offer-unacked` when the offer block itself is the one lost on the air, `awaiting-block` when we answered and nothing came back, `transferring` when the link stopped carrying blocks after real progress — the same block number means a different fault on each side, and the same phase has to reach the caller that created the row through `FileTransferError`, which is what the Files tab reads. Plus the receive-side bound (#29): the idle window is armed from **progress**, not from an answer, so a peer that answers every request while never delivering a block still ends the transfer at the bound — measured from our answer, not from the last answer read — and the pass stays on a timer rather than resolving from an answer that already arrived, which is what a spin loop does not do (the request count stays bounded) | Two `SessionManager+FileTransferEngine` pairs wired callback-to-callback (no serial); the timing tests lower the floor and the rate estimate so several passes fit inside a short idle window, and cancel both sides so no worker outlives its test |
| `rpc.test.ts` | `FILE_LIST`/`PULL`/`DELETE` dict codec (`US/RS/GS`), pull fire-and-forget triggers peer `sendFile`, gates `allowRemoteFileTransfers` / `remoteDeletePassword` | Two `RPCEngine` instances sharing an in-memory `FileProvider` |
| `gps.test.ts` | NMEA `$GPGGA/$GPRMC/$GPGLL`, GPS-A `$$CRC` MIC tolerance, `APRS_DATA_TYPE_IDS`, `distance`/`bearing`/`toMaidenhead` | Fixture strings through `parseNmea`/`parseIcomGps` (`src/engine/gps.ts:42`) |
| `port-flags.test.ts` | Each per-port flag decides something the engine does (`sniff`, `raw`, `flowControl`, `ixany`, the pacing trio), and a config change reaches a transport that is already connected | `TransportManager.registerSerialTransport()` + `applyPortFlags()` against a serial stub — the production wiring, no test-only API |
| `tx-pacing.test.ts` | The wait is built from the **slower** of the two links: the serial drain (which counts the start bit, so 8N1 = 10 bits/byte) and the data-channel air time for the same piece (payload bits only, because the app never writes the TDAT header). The air part is what binds at the default and on a fast port, `airBitsPerSec = 0` falls back to the drain alone, a port without framing still gets the configured pause, the clamps match the ranges the panel offers, `totalMs` is the wait the loop actually sleeps, the wait falls **between** chunks and not after the last one, and with the pause at 0 the gap between chunks is still the air time — so the no-pause field test measures the link, not an idle gap the app added on top | Pure functions + `registerSerialTransport()` against a stub that records **when** each piece was written, so the gap is measured rather than the reported number |
| `sniffer-store.test.ts` | `addPacket` is gated by the port's `sniff` flag | Store + `currentPortFlags()` against the default config |
| `format.test.ts` | `formatTime()` prints the clock `showUtc` asks for; `displayName()` falls back to the callsign; `errorText()` keeps the message a component caught; `shortCause()` keeps the clause the row shows, and a parenthesis that is part of the fact (`block(s) [0]`) is not the evidence so the row keeps the block number; `rowState()` maps the engine's `failed` to the row's `error` and leaves a running phase its own name; `phaseHint()` names what each phase is waiting for and gives nothing for a phase that is not waiting; `stallLine()` puts the phase before the cause and does not invent a phase for a failure the engine could not report. And the control-channel line (#28): `controlTypeName()` turns a type number into the action it stands for and keeps the number for a session type this app does not have; `controlLine()` prints the pair an ack carries and flips the perspective between the asking and the answering side, and reports a payload that cannot be read as unreadable instead of printing `undefined` | Pure functions |
| `FileTransfer.test.tsx` | The transfer row carries its cause: the row shows the clause and keeps the engine's full sentence in `title`, and a Stop records `stopped by the operator` instead of reading as a peer that stopped answering. Two red rows with the **same** cause and different phases read as two different faults on screen (`stalled in phase offer-unacked` + the offer-block hint, `stalled in phase awaiting-block` + the "we answered" hint), the phase survives the clause being cut, and a failure the engine had no phase for shows its cause alone with no phase hint. The pacing paragraph prints the resolved numbers and names **which** of the two parts binds for that port (air at the default, drain at a fast assumed rate, none when the air rate is 0), and is not printed at all for a ratflector port | jsdom render of `FileTransfer` with stub engine refs, store seeded with one row and one port row per case |
| `StationsList.test.tsx` | Ping All and Request All Pos reach **every** connected port and nothing reaches a disconnected one; both "nothing was written" and a send failure land in the event log; own callsign stays pinned at the top marked `(me)` | jsdom render with stub engine refs (`sendPing`/`outgoing`), stores seeded, port statuses set per case |
| `RemoteBrowser.test.tsx` | The three outcomes of a remote delete read differently on screen: silence (timeout), a refusal worded by the peer, an accepted delete that refreshes the listing. A timeout is not read as a refusal, so the test asserts the pane asks the peer again and the line names which way it came out — gone (deleted without answering) or still there (not deleted) — and that the file row follows the refreshed listing; when the refresh itself cannot answer, the line has to say the listing may be stale instead of leaving the file on screen as if the peer had refused. Plus the confirmation the operator reads before a delete: it names the peer's allow list, the exact entry the peer compares, the 8-byte shape a longer callsign arrives as, and the blank callsign that no list can match | jsdom render with a stub RPC engine; `window.confirm` spied so the wording is asserted, and the wording tests answer "no" so no delete is written |
| `SharedFiles.test.tsx` | Which facts the Local pane writes for itself and which it leaves to the engine: a stall the engine reported is written once (the pane adds no second row and no second line, because it cannot know the phase), while what the engine could not report — a session that never started — is written by the pane with no phase invented, and a file that could not be read produces a line only, since no transfer row exists yet to mark | jsdom render with a stub engine and a stub folder handle; the pane's own callback path is recorded, so the assertion is on what was written, not on how the catch reads |
| `EventLog.test.tsx` | The rows a field test reads for a negotiation (#28): the peer's answer is on screen with the pair it carries, so "did the negotiation work" is answerable from Events rather than only from the Sniffer; an unanswered negotiation reads as a request still waiting; and one row per control frame — a data frame on the negotiated session does not reach the control writer, so the same negotiation is not counted twice | jsdom render driven through the real engine: `SessionManager` → `makeControlLineWriter()` → the event store, exactly as the hook wires it |
| `WikiPanel.test.tsx` | Which links resolve in-app and which open GitHub: only the operator pages are in the bundle, so a wiki link stays offline-readable while a developer link is a link out, and the panel says so | Pure `isInternalHref()` + jsdom render with `window.open` spied: click a developer nav button and a wiki link, assert which opened a tab and which changed the page |
| `config-coverage.test.ts` | No config field is write-only: each one is read outside the type and the store, `SerialConfig` fields included (`nestedInterfaceFields()`); the migration clamps the engine values and drops `units` | Reads `src/types/index.ts` and walks `src/` for each field name |

## Tests To Do

Tracked here and in issue #23. These are behaviours the app relies on that nothing asserts yet, so a change to them can regress unnoticed. Move a row from this list to "What's Covered" in the same commit as the test.

### Engine

| Module | What a test has to pin down |
|--------|-----------------------------|
| `chat.ts` | message/ping/status wire format, and that a chat message carried inside a GPS-A wrapper is read as chat rather than as unparsed GPS traffic |
| `control.ts` | new-session request/ack shapes, end-of-session frame, the peer's id mapping on the control channel (the decoders are asserted through `EventLog.test.tsx` and `format.test.ts`; the encoders and the id mapping are not) |
| `callsign.ts` | the shape a corrupted/garbled station name fails (checksum-mismatched frames), so a bad name never reaches station tracking |
| `serial.ts` | XON/XOFF filtering, IXANY releasing the XOFF state while the byte is still delivered as data, the read loop handing bytes to the transport |
| `transport-manager.ts` | multi-port management, the warm-up frame at connect, flags and gate options reaching a transport that is already connected |
| `authenticated-transport.ts` | authentication handshake, status transitions, the `ERROR:` frame meaning "bridge reached, target not" |
| `local-files.ts` | peer-supplied names rejected (slash, lone dot), name conflict not overwritten, permission that has to be re-granted after a reload |
| `crc.ts` / `yencode.ts` | asserted only through `reference-vectors.test.ts`; an own file for the escape/banned-byte edge cases |
| `index.ts` | the composition root: which engine gets which store |

### Stores

No test file for: `auth-store`, `chat-store`, `config-store` (only the coverage test), `event-store`, `file-store`, `local-files-store`, `ping-store`, `port-store`, `ratflector-store`, `rpc-store`, `station-store`. The tests should cover the decisions each store makes — gates, defaults, clamps, what survives a reload — not only the setters.

### Components

No test file for: `AuthPanel`, `ChatPanel`, `ConfigPanel`, `InfoPanel`, `Layout`, `MapPanel`, `PingPanel`, `RatflectorPanel`, `SerialConnect`, `SnifferPanel`. (`StationsList`, `RemoteBrowser`, `WikiPanel`, `SharedFiles`, `EventLog` and `FileTransfer` have one.)

The pattern that works is the one in `FileTransfer.test.tsx`: seed a store, render, assert the text the operator reads.

### Hooks

`hooks/useDratsEngine.ts` has no test: it is the wiring between engine and stores, so a callback that is not connected to the right store is invisible until a field test.

## Writing New Tests

Place `*.test.ts` next to the module under `src/` (Vitest `include: ['src/**/*.{test,spec}.{ts,tsx}']`). Prefer in-memory wiring over mocks:

```ts
// Example pattern from file-transfer.test.ts:1
const aSess = new SessionManager(); aSess.setStation('A');
const bSess = new SessionManager(); bSess.setStation('B');
// wire opposite directions
aSess.setOutgoingCallback(async (f) => { await bSess.incoming(f); });
bSess.setOutgoingCallback(async (f) => { await aSess.incoming(f); });
const aFile = new FileTransferEngine(aSess);
const bFile = new FileTransferEngine(bSess);
// drive the protocol, assert onProgress / getCompletedData
```

For `SessionManager` timing, use `setRetryTiming()` to avoid 15 s sleeps:

```ts
sess.setRetryTiming({ newSessionRetries: 2, newSessionRetryMsFirst: 5, newSessionRetryMsRest: 5 });
```

## Manual / Integration Tests

Real radios and ratflectors are not emulated in unit tests:

* **Serial**: connect an ICOM D-STAR (see `docs/wiki/radio-setup.md`), watch `Sniffer` (`src/components/SnifferPanel.tsx:1`) RX/TX hex and `Event Log` (`src/store/event-store.ts:3`), verify chat `CQCQCQ`, ping, and `$$CRC` GPS → station pin on the map.
* **Ratflector**: run `ratflector-bridge.py --port 9001`, configure a second port as `ratflector` type pointing at `ws://localhost:9001` (on WSL2 use `ws://<VM-IP>:9001` at `src/engine/ratflector.ts:40`), verify `onStatus` `connecting→connected`.
* **Bridge handshake**: `test_ratflector_bridge.py` (`python3 -m unittest test_ratflector_bridge`, also run in CI) covers the bridge without network: the accept value against the published RFC 6455 section 1.2 vector, the banner relayed over loopback, and the `ERROR:`-frame contract for an unreachable target. It pins the *published* constant on purpose — a self-consistent test once passed while the bridge's GUID was wrong and every browser rejected the 101.
* **File transfer to Python peer**: not yet verified (`AGENTS.md:132` — self-to-self is covered, real-peer interop is pending).

## CI (`.github/workflows/ci.yml`)

Live since #23. It runs the same gates the deploy rule requires:

```yaml
name: ci
on: [push, pull_request]
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci
      - run: npm run typecheck
      - run: npm run test
      - run: python3 -m unittest test_ratflector_bridge
      - run: npm run lint
      - run: npm run build
```

`lint` is in the run because the gate is clean (0 errors); the remaining 5 warnings are `react-hooks/exhaustive-deps` and one unused var, which do not fail the job. Component tests need `jsdom`, which `npm ci` installs from devDependencies.

This is what makes the "Tests To Do" list above mean something: without a run on every push, a regression only shows up when somebody remembers to launch the tests by hand.

## Coverage

Vitest coverage via `v8` is available (`vitest --coverage`). The goal is to keep `src/engine/` above 80% — it is the correctness boundary with the Python peer. Regressions in `ddt2`, `session-mgr`, `file`, or `rpc` should block merge.

## Debugging Failures

* Decode `null` → check CRC/YEnc/zlib: `Transport.setOnDecodeError` and `RatflectorConnection.setOnDecodeError` log to `useEventStore` (`src/engine/transport.ts:27`, `src/engine/ratflector.ts:28`).
* `Missing remote id` → `SessionManager.setOnMissingRemoteId` (`src/engine/session-mgr.ts:109`) fires when `outgoing` rewrites before `ACK` arrived.
* Dropped file frames → `FileTransferEngine.setOnDrop` (`src/engine/file.ts:108`).
* RPC silent failures → `RPCEngine.setOnJobError` / `setOnPullSendError` (`src/engine/rpc.ts:158`, `useDratsEngine.ts:239`).
