# Webapp Architecture

How the D-RATS Web app is built and why it behaves the way it does: what runs where, why it works offline, and where your settings live. For the full developer-level documentation (with symbol references) see the [Architecture](https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/architecture.md) and the other developer docs in the [GitHub repository](https://github.com/maurizioandreotti/d-rats-web).

## No server — everything runs in your browser

D-RATS Web is a PWA (Progressive Web App). After the page is downloaded once, **all** logic runs on your machine's browser — the radio protocol, chat, GPS, file transfer, map. There is no backend server and no internet connection is required:

- what the radio receives is decoded by your browser, not by any remote server; nothing you exchange ever passes through a server
- your settings (callsign, ports, file-transfer passwords) live only in your browser's local storage. They are never sent anywhere, and they do not move when you change machine or browser — each station keeps its own copy
- once installed, the app starts from the service worker's cache: a full install works with no network at all

## The three layers

```
Radio ── USB serial ─▶ ┌─────────┐   ┌────────┐   ┌──────────────┐
                        │ Engine  │──▶│ Stores │──▶│ UI tabs      │
                        └─────────┘   └────────┘   └──────────────┘
                              ▲                            │
                              └──────── your actions ──────┘
```

1. **UI (the tabs)** — Chat, Stations, Map, Files, Config, Sniffer, Pings, Wiki. The UI only displays state and collects your actions; it holds no protocol state at all, so switching tabs or closing the window never disturbs what is on the air.
2. **State (the stores)** — the middle layer that is the system of record for the screen: heard stations, chat history, transfers in progress, settings. Each tab subscribes only to the slice it displays.
3. **Engine** — the protocol layer: it talks to the radio over the serial port (or to a ratflector gateway over a WebSocket bridge), assembles and decodes DDT2 frames, and implements chat, pings, GPS parsing, file transfer and remote file browsing. The engine is independent of the UI — the same engine code is what the tests run without any radio.

## Where the data goes

- **Inbound**: radio bytes → serial port → engine (frame decode, GPS parse) → stores → the UI updates itself.
- **Outbound**: your action (send a message, request a file, pull from a station) → engine → serial port → radio.

Both directions are written to the event log, and the Sniffer tab shows the raw bytes in and out, so you can always verify what actually went on the wire.

## Why only Chrome or Edge

Two browser APIs are essential and only exist in Chromium:

- **Web Serial** — talking to the radio's USB port;
- **File System Access** — the shared folder behind the Files tab.

Both also require a *secure context*: `https://` or `http://localhost`, never `file://`. That is why Firefox and Safari cannot be used, and why installing from a file on disk does not work — see the install section in the [README](https://github.com/maurizioandreotti/d-rats-web/blob/main/README.md).

## What works offline

| Fully offline | Needs a network |
|---------------|-----------------|
| Chat, pings, station tracking | Map tiles (first view of a new area) |
| GPS position receive and parsing | Ratflector (it is a remote gateway by definition) |
| File transfer + shared folder | |

Map tiles you have already viewed are cached for 30 days, so previously-used map areas work offline too.

## Where your data lives

| Data | Stored in | Survives reload? | Notes |
|------|-----------|------------------|-------|
| Settings (callsign, ports, passwords, map) | browser local storage | yes | per browser profile; never leaves the machine |
| Shared folder selection | IndexedDB | yes, but… | the browser requires you to re-confirm the folder with **Reconnect** after each reload — a browser security rule, not an app bug |
| Chat history | browser local storage | yes | |
| Transfers in progress | memory only | no | a reload drops them; finished downloads already sit in your shared folder |

## Developer documentation

Not in the app: this page is the operator view, and it is the one that still reads offline. The developer-level documentation (with symbol references) lives in the GitHub repository as its own files — Architecture, Protocols, API Reference, Development, Deployment, Testing — linked from the [Wiki home](index.md). Those links open on GitHub, so they need network, and because the repo is private they only open in a GitHub session logged into the maintainer's account.
