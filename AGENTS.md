# D-RATS Web - Agent Instructions

## Project Goal
Port the D-RATS GTK desktop application to a browser-based PWA using React + TypeScript and Web Serial API. No backend server — runs entirely in the browser for emergency/deployed scenarios without internet.

## Repository
- **GitHub**: `github.com/maurizioandreotti/d-rats-web` (public)
- The original Python D-RATS codebase (`../d-rats/`) is used for **reference/inspiration only**
- **No file, no snippet, no comment** from the original codebase is to be committed to this repo
- All TypeScript implementation is a clean-sheet rewrite based on understanding of the protocol, not translation of the Python source

## Naming Convention
- **`innwww`** is the agreed short name for the production site `www.innovationengineering.it`. Use `innwww` in docs, notes, commit messages and scripts from now on.
  - Hosting: Aruba shared hosting; FTPS `ftp.innovationengineering.it:990` (implicit TLS); document root is the folder `/www.innovationengineering.it`
  - The PWA is deployed on `innwww` as the `d-rats-web` subfolder → `https://www.innovationengineering.it/d-rats-web/`, which is why `vite.config.ts` sets `base: '/d-rats-web/'`
  - Deploy script (outside the repo): `/Users/maurizio/Documents/lavoro/sito innovation engineering/deploy_d_rat.py` — creates the `d-rats-web/` folder and uploads `dist/` only; never use `deploy_ftp.py`, which wipes the whole remote site. Before uploading it removes remote files that the current `dist/` does not contain (`assets/`, plus `workbox-*.js` in the subfolder root), because upload-only leaves every previous bundle in the folder — 16 stale files, ~8.3 MB, as of 2026-11-30. Deletion is limited to `d-rats-web/`; the site root is never touched. `--no-clean` skips the step, `--dry-run` lists what would be removed without removing anything.
  - **Version**: the patch number in `package.json` is increased for **every upload to innwww** (`0.1.2` → `0.1.3` …), because the only way to know which build a test machine is running is the number the Info panel shows — and it comes from `package.json`, so the number on screen is the number committed for that build. The rule is enforced by the deploy script rather than remembered: it refuses an upload whose number equals the last one uploaded (`<script folder>/.last_deployed_version`), and it refuses a `dist/` whose bundle does not contain the number in `package.json`. Flags: `--bump` (increment the patch), `--build` (recompile), `--commit` (`chore(release): <version>`), `--dry-run`, `--force`.
  - **FTP credentials**: `ftp_credentials.json` at the repo root (gitignored, never committed) holds host, port, user, password, site root and subfolder; `deploy_d_rat.py` reads it, with `FTP_USER`/`FTP_PASS` overriding it. The values also live in `accessi FTP.rtf` outside the repo. The last deployed version is tracked in `.last_deployed_version` next to the deploy script, outside the repo.
  - `public/.htaccess` sets `Cache-Control: no-cache` for `index.html` on innwww. Apache sends no cache header for the document by default, so Chrome keeps serving the previous `index.html` from its disk cache and a plain reload runs the old bundle even when the deploy is live (observed on both test machines on 2026-11-28).
  - `index.html` is **not** precached and the document route is `NetworkFirst` in `vite.config.ts`: a cached document is the other half of the same problem, and it is the half a normal reload cannot escape. Offline still works through the runtime cache.

## Architecture

### Engine Layer (`src/engine/`)
- `serial.ts` — Web Serial API wrapper, XON/XOFF filtering, read loop
- `ddt2.ts` — DDT2 frame encode/decode (25-byte header, yEnc, zlib)
- `transport.ts` — Frame accumulation from serial, SOB/EOB parsing
- `transport-manager.ts` — Multi-port management, warmup frame logic
- `session-mgr.ts` — Session routing, heard station tracking, control-channel session negotiation (remote id mapping, teardown)
- `control.ts` — Control-channel (session 0) wire format: new-session request/ack, end-of-session
- `chat.ts` — Chat protocol (message, ping, status, GPS parsing)
- `file.ts` — File transfer engine: control-channel handshake, offer/accept over the data channel, windowed REQACK/ACK block transfer
- `rpc.ts` — RPC session (fixed session id 2, no control-channel negotiation): file-list/pull-file/delete-file request-ack, GS/RS/US dict encoding; a successful pull kicks off a real `FileTransferEngine.sendFile()` as a side effect. Pull is gated by `allowRemoteFileTransfers` (config), delete by a configured password (`remoteDeletePassword`) — both matching D-RATS's `prefs.allow_remote_files`/`remote_admin_passwd`
- `local-files.ts` — File System Access API wrapper backing the "Local" file pane with a real picked folder (matches D-RATS's `download_dir`/"File Transfer Path"), plus IndexedDB persistence of the folder handle across reloads (a `FileSystemDirectoryHandle` can't go through config-store's localStorage-based persist)
- `callsign.ts` — Shared callsign-shape validator; rejects corrupted/garbled station names (e.g. from a checksum-mismatched frame) before they reach station tracking
- `ratflector.ts` — WebSocket bridge to ratflector (TCP proxy)
- `gps.ts` — NMEA/APRS/GPS-A parsing
- `crc.ts` — CRC-CCITT (0x1021) implementation
- `yencode.ts` — yEnc codec (banned bytes + escape handling), plus `illegalYencPositions()`: the positions valid encoder output cannot contain (a banned byte unescaped, or an `=` followed by something that is not one of its escape bodies). A span with one of those is provably not what the peer wrote — this is what proves air damage from a single capture without the sender's log.
- `span-history.ts` — tail key (48 bytes) of failed spans, so twenty readings of the same block read as retransmission of one damaged block rather than twenty different damaged blocks. The field spans agreed on their last 62 bytes (69 among the 8 anchored by a `[SOB]`) and differed before that, so the key has to sit inside the part known to survive every attempt.
- `transmit-gate.ts` — the reference's two transmit-side rules: a wait before each burst (`settings.force_delay`, UI -32..32, configured default **-2** = random 0.5–2 s; positive = exactly that long, 0 = none, applied once per burst) and the idle warm-up (`settings.warmup_timeout` 0..16 default 0, `settings.warmup_length` 0..64 steps of 8 default 16). Neither is a wire rule; both exist because the transmitter needs time from key-up before its data channel carries the first bytes, which is exactly the shape of the 2026-11-29 failure (block tails identical across attempts, block heads lost on every attempt). Applied to serial ports only: a TCP bridge has no key-up.
- `decode-failure.ts` — why a `[SOB]...[EOB]` span could not be decoded, as one readable event-log line: the reason (`crc` / `truncated` / `inflate` / `lost-marker`), what the header claimed, how many payload bytes actually arrived, the illegal-yEnc positions, whether the tail matches an earlier failed span, and the span as received in hex

### UI Layer (`src/components/`)
- `Layout.tsx` — Tab-based layout with station sidebar
- `ChatPanel.tsx` — Multi-port chat with channel badges; incoming messages have blue left border, outgoing have green left border
- `StationsList.tsx` — Heard stations with Ping All, Request Position/All
- `MapPanel.tsx` — Leaflet.js map with station markers
- `SnifferPanel.tsx` — Real-time hex/ASCII view of RX/TX data
- `ConfigPanel.tsx` — Multi-port configuration (serial/ratflector), file transfer settings
- `SerialConnect.tsx` — Port selection and connection UI
- `FileTransfer.tsx` — Transfers list + two-pane Local/Remote file explorer (station/port selector shared between both panes)
- `SharedFiles.tsx` — "Local" pane: real folder (via `local-files.ts`), Refresh/Delete/Upload toolbar — Upload pushes the selected file to the station selected in the Remote pane, matching D-RATS's `_upload` target logic
- `RemoteBrowser.tsx` — "Remote" pane: station picker restricted to already-heard stations + port selector + Connect/Disconnect/Download/Delete on one row, matching D-RATS's `main_files.py` `RemoteFileView`

### State (`src/store/`)
- `config-store.ts` — AppConfig with ports, callsign, preferences
- `station-store.ts` — Heard stations with GPS positions
- `chat-store.ts` — Chat message history
- `port-store.ts` — Port connection status
- `ratflector-store.ts` — Ratflector-specific state
- `ratflector-list-store.ts` — server list for the ratflector picker: upstream YAML plus a built-in offline fallback annotated with a TCP probe of 2026-11-28
- `ping-store.ts` — Ping request/response log (chat pings + position requests)
- `sniffer-store.ts` — Raw data capture for debugging
- `local-files-store.ts` — Local file pane state (picked folder, cached listing) backed by `local-files.ts`
- `rpc-store.ts` — Per-station remote file listing state (connect/disconnect/error) for the Remote pane

### Types (`src/types/`)
- `index.ts` — All TypeScript interfaces and enums

## Commands
```bash
npm run dev        # Start dev server (Vite)
npm run build      # Production build (tsc + vite)
npm run test       # Run tests (vitest run)
npm run test:watch # Run tests in watch mode
npm run lint       # ESLint
npm run lint:fix   # ESLint with auto-fix
npm run format     # Prettier format
npm run format:check # Prettier check
npm run typecheck  # tsc --noEmit
```

## Testing Rule

**Every feature ships with its own test set, written at the same time as the feature.** A feature with no test is a behaviour nothing pins down: the next change can break it and no gate notices. The test has to assert what the feature *does*, not restate how it is written — it must fail when the behaviour changes.

- **Engine**: test what a real peer depends on — wire format, state machine, timeout and retry timings, gates. In-memory, no serial or radio.
- **Stores**: test the decisions (gates, defaults, clamps, what survives a reload), not only the reads and writes.
- **Components**: test the line the operator reads for a given state, with `// @vitest-environment jsdom`. `src/components/FileTransfer.test.tsx` is the model: it asserts the text on the row.
- A field failure that was diagnosed by reasoning alone gets a test that reproduces the shape of it (see `file-transfer.test.ts` and `tx-pacing.test.ts`).
- The gap list lives in `docs/testing.md` → "Tests To Do". When a gap is closed, its row moves from that list to "What's Covered" **in the same commit as the test**, so the list stays the tracker rather than a snapshot.
- `npm run test` must be green before an upload to innwww.

## Deploy su innwww
Lo script di deploy vive **fuori dal repo** in `/Users/maurizio/Documents/lavoro/sito innovation engineering/deploy_d_rat.py` (non nel gitignore perché non è nel repo). Lo spazio nel path richiede le virgolette:

```bash
# Deploy completo: incrementa version, build, upload FTP, aggiorna .last_deployed_version
python3 "/Users/maurizio/Documents/lavoro/sito innovation engineering/deploy_d_rat.py" --bump --build

# Opzioni:
#   --bump     → incrementa il patch number in package.json (0.1.x → 0.1.x+1)
#   --build    → compila prima di uploadare (necessario se non hai già fatto npm run build)
#   --commit   → committa la nuova versione (opzionale, lo script fa anche git add/commit)
#   --force    → forza l'upload anche se la version è già stata caricata
#   --dry-run  → mostra cosa farebbe senza fare nulla
#   --no-clean → non rimuove i file obsoleti remoti (default: rimuove)
```

**Regole deploy:**
- Il patch number in `package.json` **deve cambiare a ogni upload** — è l'unico modo per sapere che build gira su una macchina di test. Lo script verifica questo automaticamente e rifiuta se il numero non cambia.
- `.last_deployed_version` tiene traccia dell'ultima versione caricata (vicino allo script, non nel repo).
- Il deploy rimuove automaticamente gli asset obsoleti da `d-rats-web/assets/` e i chunk workbox nella root del subfolder, così la cartella contiene solo i file della build corrente.
- Prima di uploadare: assicurati che tutti i test siano green (`npm run test`).

**Versione sul sito:** il numero che il PWA mostra nel pannello Info viene da `package.json`, impresso nel bundle al momento della compilazione. Se vedi un numero diverso dal commit, significa che c'è una build più vecchia in cache o non ancora aggiornata.

## Key Implementation Details

### DDT2 Frame Format
```
[SOB] yencode(raw_frame) [EOB]
Raw frame: struct.pack("!BHBBHH8s8s", magic, seq, session, type, checksum, length, s_station, d_station) + data
- magic: 0xDD (compressed), 0x22 (uncompressed)
- session IDs: 0=control, 1=chat/broadcast, 2+=stateful
- s_station/d_station: 8 bytes, tilde-padded (0x7E)
- checksum: CRC-CCITT (0x1021), MSB-first, zero-initialised, over header-with-zeroed-checksum + payload; only the checksum field is zeroed, the length field stays in the CRC input, and the `crc & 0x8000` test is taken **before** each shift (`_update_crc`). A version that tests it after the shift agrees with itself but every real peer rejects its frames.
- yEnc is a pass-through: only the banned bytes (plus `=`) are escaped as `'=' + (byte + 64)`, so callsigns and the zlib header stay readable in a raw capture.
- File-transfer blocks are compressed twice: the file layer compresses the file, the frame layer compresses the payload. The receiver inflates twice.
- `src/engine/reference-vectors.test.ts` holds hard-coded wire vectors from the reference algorithms; they are what keep these three details pinned.
- The encoder was checked against those algorithms directly (reference `calc_checksum` + `yencode_buffer` run over the frames our `encodeFrame()` produces): the checksum verifies byte-for-byte, so **a peer that rejects our frame is not seeing our codec's output** — it is seeing different bytes. A field log therefore has to say *how* a span failed, and `src/engine/decode-failure.ts` does that: `crc` (payload as long as the header claims, so a bit flip), `truncated` (fewer payload bytes than the header claims, so bytes lost or the span closed at a `[EOB]` that the payload happened to contain — yEnc bans `0xC0`/`0xDB`, not the marker bytes, so this is possible and the reference's `parse_blocks` cuts at the first EOB too), `inflate` (checksum right, zlib wrong). The log line prints the span as received, yEnc-escaped.
- yEnc escaping means the wire stream never contains `0x11`/`0x13`, so XON/XOFF byte loss was never a candidate for the field stall; and a false `[EOB]` in a compressed payload is about 1 frame in 1e10, so it is not what the 2026-11-29 stall was — the small REQACK frames were accepted 22/22 while the ~71-73-byte data block failed 23/23, which is damage on the air path.
```

### Serial Connection
- Web Serial API with XON/XOFF flow control
- DTR/RTS assertion required for ICOM radios
- Warmup frame sent after connect (type 254, session 0)
- Read loop filters XON/XOFF bytes, passes rest to transport
- Sending goes through `TransmitGate`: the configured wait once per burst, then the warm-up frame
  when the gate has been idle longer than `warmupIdleSeconds`. A burst is a run of frames written
  back to back (the reference applies its delay once per pass over its output queue), so the flag
  resets after a quiet gap longer than one frame's worth of air time. Config changes reach the
  connected ports without a reconnect (`TransportManager.applyTransmitGateOptions()`), and the Files
  tab shows the values in use. The gate is not applied to ratflector ports: a TCP bridge has no
  key-up.
- Between chunks the write loop waits for the **slower** of the two links, not for the serial port alone:
  `max(serial drain for the chunk at its framing, air time for the same bytes at the configured data-channel
  rate) + the configured pause`. The baud rate only says how fast the PC hands bytes to the driver; the radio
  puts them on the air at its own rate, so for 8 bytes the drain is 8 ms at 9600 while the air needs ~53 ms
  at 1200 bit/s. The 2026-12-04 capture is the evidence for the rule: with the pause at 0 the chunks went out
  ~9 ms apart and the radio answered with XOFF after almost every piece (XOFF→XON median 596 ms), and nothing
  reached the peer after the control-channel ack — whereas in the 19 ms-gap run the peer answered the REQACKs.
  `airBitsPerSec` is a configured assumption, not a measurement (the app cannot see the TDAT framing, only the
  flow bytes the radio sends back), clamped 0..128000; 0 turns the air part off, and the air part applies to
  serial ports only. `src/engine/tx-pacing.ts` pins it, including that the air part still binds on a 115200
  port, and `tx-pacing.test.ts` measures the gaps between writes rather than the reported number.
- A binary span closed by an `[EOB]` with no `[SOB]` can never become a frame — the reference's
  `unpack()` refuses it too ("Block has no header/trailer") — so `transport.ts` reports it as
  `lost-marker` and drops it instead of keeping it as frame data in progress. The text paths only
  look at bytes text can contain, because decoding binary bytes as text turns every invalid UTF-8
  sequence into U+FFFD and changes the span; keeping such a span in the buffer is what silenced
  chat and GPS for the rest of the field session (17 of them in the 4180-byte capture).

### Session Establishment & File Transfer
- Session ids are directional: outgoing frames for a negotiated session (file transfer) are addressed using the *peer's* chosen id, not your own — `session-mgr.ts`'s `outgoing()` rewrites `sessionId` from local to remote automatically. Chat (id 1) and control (id 0) are fixed/reserved and skip this rewrite.
- New session: requester sends a control-channel frame (type = 3 + session type, e.g. 8 for file transfer) with `[localId, name...]`; the peer auto-accepts, registers its own local id, and acks back `[requesterId, peerId]`. No user-facing accept/reject happens at this layer.
- File offer/accept travels over the *data* channel as ordinary blocks, not a distinct frame type: sender's first block is `[u32 LE size][filename]`; receiver replies with `"OK"` or `"RESUME:<offset>"` (resume is implemented: a `<name>.part` left by an earlier session is the offset, the part file holds the compressed prefix, and the sender streams only the missing bytes — `file.ts` `acceptOffer()`/`persistPartial()`, tested in `file-transfer.test.ts`) before the sender starts streaming real data. Matching the reference (`file.py`'s `recv_file()` has no accept/reject gate either), the receiver auto-acks every offer immediately — there's no manual Accept/Reject step, and a slow manual click was actually racing the sender's `FILE_OFFER_RESPONSE_TIMEOUT_MS` wait and causing stuck-at-0% transfers. `FileTransferEngine.cancelTransfer(sessionId)` (wired to a "Stop" button) is the only user-facing control, for either direction.
- Data blocks use DDT2 header `type` 4 (DAT), 1 (ACK), 5 (REQACK); block numbers wrap mod 256. Sender pushes a window (`min(pipelineBlocks, floor(4096/blockSize))`, floor 2 — 4 blocks at the default 512-byte block size, which is D-RATS's 4 KB hard cap), requests ack via REQACK, and retries up to `FILE_MAX_RETRIES` (10) times before giving up. Per-attempt wait grows as `FILE_MIN_TIMEOUT_MS * (attempt+1)` (4s, 8s, 12s...), approximating D-RATS's own `4 + attempts*4` schedule (`stateful.py`) — not the fully adaptive RTT/rate-based timeout D-RATS also has (floor 12s, scales with measured link speed), which isn't ported.
- Block size and pipeline are configurable (`AppConfig.blockSizeBytes` / `pipelineBlocks`, clamped to the reference config UI's ranges: 32–4096 in steps of 32, default 512; 1–32, default 4 — `ddt_block_size` / `ddt_block_outlimit`). The size is **not negotiated on the wire**: a block is an opaque slice of one zlib stream with no size field, so both ends have to be configured with the same number, and `setBlockParams()` is applied from config at engine init and again whenever the config changes. The DDT2 format does not cap it (the header's `length` is 16-bit); the D-STAR data channel does, because the app writes a byte stream that the link layer splits into TDAT frames carrying ~29 payload bytes each — a 1024-byte block is ~35 frames that all have to arrive for the CRC over the whole block to verify. The 2026-11-29 field stall is the case this is for: the link delivered ~120 bytes per attempt, so 1024 could never complete. The Files tab shows the values in use, because the failure line tells the operator to check the peer's block size.
- Retransmission follows `send_blocks()` exactly: while the first ACK of a window is still outstanding it only **re-requests** the ack (`"Didn't get last ack, asking again"`), and it re-sends the data blocks only after an ACK frame has actually arrived. `T_NAK` (2) exists in the reference but is never put on the wire (`send_ack()` acks only the blocks the receiver already has), so a peer cannot ack a block it never received — a block lost on the air is recovered only if the REQACK itself gets through. That is the "stuck at 0%" seen on a real link, where the receiver reported a CRC-corrupt frame and answered with empty ACKs. The ACK wait resolves as soon as a frame arrives (the reference waits on `block.ackd_event`), not at the end of the timeout. Any reply — even an empty ACK — clears `waiting_for_ack` and resets the attempt counter, so the unacked blocks go out on the next pass; only continued silence keeps counting and backing off.
- A wait resolves on **progress or its own timeout**, never on any frame. An answer that acks nothing is an answer, not progress: `recv_blocks()` clears `waiting_for_ack` and zeros `__attempts`, and `send_blocks()` acts again only when `is_timeout()` elapses. Resolving the wait on every empty ACK instead makes the promise chain never yield to the timer queue, so the backoff never applies and the worker spins — observed as a vitest process pinned at 100% CPU for 45 minutes that reported nothing (`src/engine/file-transfer.test.ts`, "retransmits a block lost on the air once per backoff, not once per answer"). The retransmission loop has no attempt cap while the peer keeps answering, exactly like the reference; what bounds it is `FILE_IDLE_TIMEOUT_MS`, and it reports the cause as "answered N times without ever receiving the block".
- Cause wording has to quote what the wire actually did, not what a timeout implies: "the peer stopped answering" is only true when nothing answered, and on the field link the peer kept answering while its blocks arrived undecodable. Each transfer records `framesSeen`, `undecodable` (counted per reason) and `lastAnswer` as they happen — `noteDecodeFailure()` is fed from the transport's decode-error callback through `TransportManager.setOnDecodeFailure()`, and a span is attributed to a transfer only when its header is readable — so a receive-side failure reads e.g. `no data block from IW2HJT within 90s of our answer (spans attributed to this session could not be read (frame arrived cut short), so the link is not carrying whole blocks — lower the block size on both sides; what arrived here: 3 frame(s) arrived on this session, 1 could not be read (truncated x1); we read blocks of 512 bytes, so the peer has to be configured with the same value)`. Silence, an ACK that covers nothing, and a decodable block are three different facts and are reported as three different causes; `file-transfer.test.ts` asserts the wording so a field log can be read from one line. RPC and control-channel timeouts say the same thing plainly (only the addressed station can answer, RPC has no retransmission), and `decode-failure.ts` names `magic` as "the span does not start at a frame boundary" rather than only quoting the first byte.
- The sender's two handshake states must be reported separately, because both show 0% and a field test has to tell them apart: `offer-unacked` is the offer block itself not being acknowledged (a block lost on the air, recovered by retransmission), `awaiting-response` is the peer's `"OK"` not arriving after the offer was acked. The engine exposes `setOnPhase()` for this and the UI must not claim `awaiting-response` before anything is acknowledged — the transfer row's own `state` was previously set at session establishment, which is why a stuck upload said "awaiting response" while it was still waiting for the first ack. Every phase change now goes through `setPhase()`, so the row mirrors the engine (`failed` is shown as `error`), including `awaiting-block` on the receive side.
- The receive side's `"OK"` is one block numbered **0** (`acceptOffer` must capture `oseq` before it advances, or the answer would go out as block 1 and the peer's ack for block 0 could never match it), and `stateful.py`'s `write("OK", timeout=0)` only does `ackd_event.wait(0)` — hence its `"No ACK received (probably canceled)"` log — so all retrying is the worker thread's job. That worker is ported as a **detached** task (`awaitFirstBlock()`): it cannot be awaited from `handleIncoming`, because the routing chain awaits `handleIncoming`, so blocking there deadlocks the very frame it waits for. It re-sends the answer on a pass whose wait elapsed with an ACK that does not cover it, repeats only the REQACK on silence with the same `FILE_MIN_TIMEOUT_MS * (attempt+1)` backoff, stops re-requesting once the answer is acked (a request on every reply is a spin loop against a peer that answers immediately), and reports a named cause through `setOnFailure()` at `FILE_IDLE_TIMEOUT_MS = 90000`, which is the reference's own `IDLE_TIMEOUT` deep-sleep bound.
- Every wait in `file.ts` (ack, reply, activity) must **disarm its own timer when the other side wins**. A watchdog armed for 90 s that resolves early keeps the event loop alive for the whole window — in the browser that is only untidy, but it is what made a test run hang for minutes after the transfer had already finished.
- A completed download is written to the picked shared folder on its own, matching D-RATS's `download_dir`; a row stuck at 100% that needs a click is not a finished download. A name conflict is not overwritten without asking (the Save button asks), and permission that has to be re-granted after a reload is reported instead of failing silently. The row carries `savedTo` so it can say where the bytes landed. Peer-supplied file names are not trusted input: `local-files.ts` rejects names with a slash or a lone dot before the write.
- The receiver must skip a block it already has (`if b_block.seq not in self.recv_list` in `stateful.py`), and `recv_list` is reset when a block 0 follows a block 255 (a new window after the mod-256 wrap). Progress counts data bytes only; the reference's `total_size` includes the offer bytes on the send side, so its bar moves during the handshake — ours deliberately stays at 0% so a receiver's percentage can't exceed 100%.
- `recv_list` must be filled on the **send** side too: `stateful.py` records every received data block regardless of which direction the session is running in, so a REQACK for the peer's `"OK"` block is answered with a real ACK. A sender that treats that block only as a reply and never records it answers with an empty ACK, and a real Python peer then retransmits its answer 10 times and closes the session ("Too many retries").
- Control-channel new-session retries also matter for real-link timing: `session-mgr.ts`'s `startSession()` retries 10 times at 5s then 15s (matches `control.py`'s `new_session()`) — the original 5×3s was fast enough to resend a `T_NEW` before a real peer's ack could arrive, which shows up on the peer's side as the same request appearing 2-3 times.
- Session teardown sends a control-channel end-of-session frame and waits for the peer's echo (bounded retries) before deregistering.
- `src/engine/file-transfer.test.ts` exercises the full handshake + windowed transfer + rejection path with two in-memory `SessionManager`/`FileTransferEngine` pairs wired directly together (no serial/radio needed).

### Ratflector Bridge
- `ratflector-bridge.py` — asyncio WebSocket-to-TCP proxy
- The handshake is pinned by `test_ratflector_bridge.py` (`python3 -m unittest test_ratflector_bridge`, run in CI too): the accept value against the published RFC 6455 section 1.2 vector, the banner relay, and the `ERROR:`-frame contract. The bridge once shipped with a wrong GUID constant — the mistake is self-concealing, because a test that recomputes the expected accept with the same constant agrees with the bridge while every strict client (browser, Node) rejects the 101 — which is why the test trusts the published vector, not a recomputation.
- Connects to ratflector server (TCP) from browser via WebSocket
- WSL2 issue: localhost proxy breaks WebSocket upgrades — use WSL2 VM IP directly
- `connect()` rejects with the actual cause rather than a generic "bridge not reachable":
  a `ws://` bridge is refused up front when the page is served over HTTPS (mixed content),
  the bridge's `ERROR:` frame means the bridge was reached but the target is not, and a
  close or a silent-but-closed socket before authentication is a failure, not "connected".
  The browser never exposes why a WebSocket failed, so `onerror` can only name candidate causes.
- Server list for the picker: upstream YAML (`ham-radio-software/ratflectors`, last commit 2023-06-20,
  largely stale) with a built-in offline fallback carrying a TCP probe of 2026-11-28 — 4 of 7 hosts
  answered on 9000, 2 timed out, 1 no longer resolves. `ref.d-rats.com`, the historical world-wide
  ratflector, does not resolve, so it is no longer the default host (`sewx.ratflector.com` is).
  Reachability shown in the UI is that point-in-time probe: a browser page cannot re-check it over TCP.
- **Verified end-to-end on 2026-12-17** against the live hub `sttammany.ratflector.com:9000` from a real browser through a local bridge: connect/auth, PING ALL, heard stations, chat, and a 4190-byte file received **byte-identical (sha256)** from a headless peer running the reference D-RATS 0.4.2 stack (control session + offer + windowed REQACK/ACK). The reverse direction (app sending to a reference peer) is unit-tested against itself but not yet exercised over ratflector against the reference stack.
- The hub **closes idle connections** (~35 min observed): the port reads `Connection closed (remote)` and needs a manual **Connect** — not an app or bridge fault. The runbook and this failure mode live in `docs/deployment.md` → "Ratflector Bridge Deployment" and `docs/wiki/troubleshooting.md`.

### Station Name Handling
- `trimCallsign()` strips only tilde padding (0x7E) from 8-byte fields, matching the Python D-RATS decoder exactly — nulls/spaces are intentionally left untouched so a field that legitimately contains one isn't mangled
- Callsigns stored as strings in station-store Record<string, Station>

### Protocol Reference (read-only, sibling directory)
The Python project lives at `../d-rats/` for reference only:
- `d_rats/comm.py` → serial communication concepts
- `d_rats/ddt2.py` → DDT2 frame structure
- `d_rats/transport.py` → frame parsing
- `d_rats/sessions/chat.py` → chat protocol
- `d_rats/sessions/file.py` → file transfer protocol
- `d_rats/gps.py` → NMEA/APRS/GPS-A parsing
- `d_rats/yencode.py` → yEnc codec
- `d_rats/crc_checksum.py` → 16-bit CRC

### Wiki (project-specific documentation)
- `docs/wiki/radio-setup.md` — Radio configuration for ICOM D-STAR models (ID-51, IC-2820, ID-5100, ID-880, etc.), ICF programming files, troubleshooting

### External References
- `https://github.com/sarahroselives/inmarscope` — D-STAR packet format reference

## Current Implementation Status
- ✅ Serial connection (one-way: app→radio confirmed)
- ✅ DDT2 frame encoding/decoding
- ✅ Multi-port architecture (serial + ratflector)
- ✅ Chat (broadcast, ping, status)
- ✅ Station monitoring with GPS
- ✅ Map with Leaflet
- ✅ Data sniffer for debugging
- ✅ Raw GPS data (APRS/GPS-A) parsed → stations + positions discovered
- ✅ Ping All broadcasts CQCQCQ on each connected port
- ✅ File transfer: control-channel session handshake, auto-accepted offer (no manual gate, matching D-RATS), windowed REQACK/ACK block transfer, teardown, user-cancellable via a Stop button (tested against itself via `file-transfer.test.ts`; not yet tested against a real radio or a real D-RATS Python peer)
- ✅ RPC file list/pull/delete: two-pane Local/Remote file explorer matching D-RATS's `main_files.py` layout — Local pane lists a real picked folder (File System Access API, `local-files.ts`), Remote pane browses/pulls/deletes a heard station's shared files via RPC (tested against itself via `rpc.test.ts`; not yet tested against a real D-RATS Python peer). `RPCFileListJob`/`RPCPullFileJob`/`RPCDeleteFileJob` are implemented — form list/pull, position report, get-version, and check-mail RPC jobs are not. The `delete_from` callsign allow-list is ported (`remoteDeleteAllowList` config, `rpc.ts` `setDeleteAllowList()`, tested in `rpc.test.ts`) on top of the shared password. Not ported from D-RATS: jpg/png `send_image()` preprocessing on upload
- ✅ Position requests: "Request Position"/"Request All Pos" and any incoming position request/response now show up in the Pings panel (session id 7, ad-hoc — not part of the control-channel handshake). No auto-reply yet: sending a request currently just logs it — replying with `config.myPosition` would need to be wired up
- ⏳ DDT2 frame receive from radio (needs testing with actual DDT2 data)
- ⏳ Ratflector connectivity (WSL2 localhost-proxy issue; from the deployed HTTPS page a public `wss://` bridge is needed — the app now states that instead of "bridge not reachable")
- ✅ File transfer resume (`RESUME:<offset>`) — `<name>.part` persists the compressed prefix across sessions (`PartialFileStore`), the next offer for the same name resumes from it; a file finishes across two sessions when the first one stalls (`file-transfer.test.ts` "a resumed download (.part)")
- ⏳ Shared-files list backing RPC file-list/pull is in-memory only — cleared on reload, unlike D-RATS's persisted folder

## Known Issues
- Radio receive: station names may not decode if padding is not tilde (0x7E) — matches Python's own limitation, not TS-specific
- WSL2 localhost proxy breaks WebSocket upgrades — use VM IP directly
- From an HTTPS page an insecure `ws://` bridge is blocked as mixed content, and `localhost` is the visitor's machine: a real deploy needs a public `wss://` bridge (`ratflector-bridge.py` has no TLS)
- Multi-byte UTF-8 truncation risk in padCallsign (unlikely for amateur callsigns)
- The Local file pane's folder handle is remembered across reloads (IndexedDB), but Chromium requires a fresh user gesture ("Reconnect") to reconfirm permission after each reload — this is a browser security requirement, not something to work around
