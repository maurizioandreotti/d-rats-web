# Features

## What's Not Working

- **File transfer over a real RF link** — pulling a file from a real D-RATS station has been confirmed working end-to-end. Pushing (uploading) a file to a real D-RATS station has not: in testing, the session negotiation succeeds but the offer/ack exchange afterward gets no response at all. Suspected cause is channel contention on a shared half-duplex RF link (no collision avoidance in the protocol), not yet confirmed — see [Troubleshooting](troubleshooting.md).
- **Ratflector connections** — blocked under WSL2 by a localhost-proxy/WebSocket upgrade issue; not yet workable from a WSL2 dev environment.
- **Email & Winlink** — D-RATS's email-over-Winlink-gateway feature is not implemented in this port at all.

## Introduction

What's implemented in D-RATS Web today, organized by tab.

## Chat

- Multi-port chat: broadcast (`CQCQCQ`) or directed to a specific callsign, picking which connected port a message goes out on
- Ping / Ping All and echo request/response, logged in the [Pings](#pings--position-requests) panel
- Sign-on/sign-off status broadcasts (configurable in [Config](#config))
- Incoming messages get a blue left border, outgoing green, so a busy channel stays readable
- Free-text messages carried inside a radio's GPS-A wrapper (the same `$$CRC...` framing used for position beacons) are recognized as chat, not just logged as unparsed GPS traffic — see [Technical Aspects](technical.md) for the wrapper format

## Stations

- Heard-stations list, populated automatically from the source callsign of any successfully decoded frame (chat, GPS, ping, file transfer, RPC — anything)
- GPS position tracking from NMEA and APRS/GPS-A sentences
- Right-click a station for: Ping, Request Position, Show on Map (if it has a position), Lookup on QRZ, Remove from list
- "Ping All" and "Request All Pos" broadcast `CQCQCQ` on every connected port. The toolbar shows how many ports are connected, and a request that sent nothing — no connected port, engine not connected, a write failure on one port — is written to the Event Log rather than only to the console.

## Pings & Position Requests

The Pings tab shows both:
- Regular chat pings (request/response/echo)
- Position requests — "Request Position"/"Request All Pos" (sent), and any `position?` request or position-bearing reply heard on the wire (received), logged as `position_request`/`position_response`

Position requests use a fixed, ad-hoc session slot (not negotiated over the control channel) — same convention D-RATS uses. There's currently no auto-reply when *you're* asked for your position; a request is logged but not answered automatically.

## Map

- Leaflet map showing your own position (draggable marker) and every heard station with a known position
- 📍 button to use the browser's geolocation API for your own position
- Remembers the last pan/zoom position across visits to the tab
- **Map layer** picker with three keyless layers: OpenStreetMap, OpenTopoMap, ESRI World Imagery. OpenCycleMap is not offered because Thunderforest needs an API key, and a test machine has none. The choice is saved in config, and each layer has the max zoom its host actually serves.
- **Offline tile cache**: set a zoom range and press *Cache current view* to store the tiles for the area currently on screen, then the map can show that area without a connection. Stored tiles go into the same cache as the service worker's tile route, so a tile the map happened to browse and a tile cached on purpose are one entry. Already-cached tiles are not re-fetched, failures are counted rather than thrown, a long run can be stopped, one area is capped at 10000 tiles, and the panel shows the estimated size before downloading anything. Tile requests are made in CORS mode, because an opaque cross-origin response cannot be written to the Cache API. Needs a secure context (the deployed HTTPS page) and the service worker installed.
- **GPX track**: a `.gpx` file is parsed (tracks, segments, waypoints) and drawn on the map, which centers on the bounds of everything the file contains. A point with a missing or unparseable coordinate is skipped — an empty `lat` attribute would otherwise read as 0, a real coordinate at the equator. The track is held only for the session and **Clear track** removes it.

## File Transfer

The Files tab is a two-pane explorer, matching D-RATS's own layout:

### Local (left)

- Backed by a real folder on disk, picked once via **Choose Folder…** (File System Access API — Chromium-only, same requirement as Web Serial). This is the folder listed here *and* served to other stations' RPC file-list/pull requests — D-RATS's `download_dir` / "File Transfer Path" equivalent.
- **Refresh** re-scans the folder. **Delete** removes selected file(s) from it. **Upload** pushes the single selected file to whichever station is currently selected in the Remote pane — this is a direct push (`FileTransferSession`), not related to RPC.
- A small "+ Add file to folder" link writes a picked file into the folder from within the browser, since a web page can't otherwise drop files into it the way a desktop file manager can.
- The folder handle is remembered across reloads (IndexedDB), but Chromium requires a fresh click to reconfirm permission each time you reload — a browser security requirement, not a bug.

### Remote (right)

- **Station** dropdown is restricted to already-heard stations — you can't browse a station you haven't heard from.
- **Connect** lists that station's shared files via RPC; once connected it becomes **Refresh** to re-fetch the same listing without disconnecting first.
- **Download** pulls the selected remote file (RPC pull → triggers a real file transfer back to you, which shows up in the Transfers list above once it arrives).
- **Delete** removes a file from the *remote* station, after a confirmation and the password prompt. It works only if that station has your callsign on its "Allow file deletes from" list — that list is checked before the password (see [Config](#config)). Whatever the peer answers is written to the Event Log, including a refusal and a 30 s timeout with no answer.
- The station/port selection and current listing persist across tab switches (they live in a store, not component state).

### Wire protocol notes

- File content is compressed **once, as a whole file**, before being sliced into transport blocks — matching D-RATS exactly (`zlib.compress()` over the whole file up front; the receiver concatenates every block first and inflates once at the end). This is *not* the same as the generic per-frame DDT2 compression flag.
- Every incoming file offer is auto-accepted immediately — D-RATS has no manual accept/reject gate at all, and waiting on a human click was actually racing the sender's own timeout.
- Any transfer in progress can be cancelled with the **Abort** button, which takes effect immediately rather than waiting out whatever retry/timeout is currently in flight.
- Remote file listing/pull/delete is `RPCFileListJob`/`RPCPullFileJob`/`RPCDeleteFileJob` over a fixed RPC session slot (no control-channel negotiation needed). Pulls are gated by the "Remote file transfers" checkbox; deletes by the allow list first and only then by the password. Every branch of the peer's delete handler answers, so a timeout is not a refusal — it means no answer arrived.

## Config

- **Station**: callsign, name, sign-on/off messages, ping reply text, auto-connect at launch
- **Map**: your position (lat/lon, or pick it on an inline map), default zoom
- **File Transfer**: shared folder picker, "Remote file transfers" toggle (gates other stations pulling from you), "Allow file deletes from" list, remote delete password. A blank password does not disable delete, it skips the password check — so the allow list is the only guard when the password is blank, and a blank allow list denies every remote delete.
- **Apply** button gives a "✓ Saved" confirmation — every field actually saves instantly as you type; this just confirms it, it isn't a separate commit step
- Export/Import config as JSON, or reset to defaults

## Sniffer

Real-time hex/ASCII view of raw RX/TX bytes on a connected port, for debugging what's actually on the wire below the frame-decoding layer.

## Event Log

Unified, timestamped log across every subsystem: decoded frames (both directions, with session/type/seq), chat, RPC calls, file transfer state changes, GPS parses, pings, and decode failures (CRC/yEnc/zlib mismatches, dropped frames for an unknown session) that would otherwise be invisible. Also records a click that sent nothing — no connected port, engine not connected, a per-port write failure — which is the difference between an app-side no-op and a radio that never keyed up, plus cache runs. Exportable to a text file.

## Known limitations

- File System Access API features (Local file pane, folder picker) require a Chromium-based browser
- No auto-reply to position requests yet — answering one would need your own position wired up as a responder
- No collision avoidance on shared half-duplex RF links — two stations retrying at once can step on each other, which looks like "no response at all" rather than a protocol error
- Ratflector (TCP bridge) connectivity is blocked under WSL2 by a localhost-proxy/WebSocket issue — see [Troubleshooting](troubleshooting.md)
