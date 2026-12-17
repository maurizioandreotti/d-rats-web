# Troubleshooting

## No data from radio

1. Check DTR/RTS: the app logs `[RadioSerial] setSignals(DTR=1, RTS=1) OK` in console. If it fails, the USB dongle may not need DTR — connect should still work.
2. Verify DV Data TX = AUTO in radio menu
3. Power-cycle the radio after connecting USB — some ICOM radios need a cold start to enable the data port
4. Check the sniffer panel for RX packets. If only XOFF (0x13) and XON (0x11) bytes appear, the radio serial link is alive but no data frames are arriving.

## GPS positions not appearing

1. The transmitting station must have GPS enabled and GPS TX set to DV-G
2. GPS-A (DV-A) format is D-PRS — not currently parsed by the app
3. Raw `$$CRC` frames will appear in the sniffer as RX packets if they arrive

## Ping not getting response

1. The target station must be running D-RATS (or this web app) on their radio
2. D-RATS ping is an application-level protocol over DDT2 frames, not a radio feature
3. Verify the target radio is configured with DV Data TX = AUTO to pass DDT2 frames

## Ratflector port: "Connection closed (remote)" or never connects

1. `Connection closed (remote)` after a stretch without traffic is the **hub's idle timeout**, not a fault: click **Connect** again. Observed on sttammany after ~35 min idle (2026-12-17).
2. From an **HTTPS** page a `ws://` bridge is blocked by the browser as mixed content — and `localhost` would then be the visitor's machine, not the bridge host. The port's error names these candidate causes; the fix is a local bridge on a plain-HTTP origin (`http://localhost`) or a public `wss://` bridge.
3. The bridge itself: check it is running (`python3 ratflector-bridge.py --host 127.0.0.1 --port 9001`) and that the port's `bridgeUrl` matches. The bridge log prints every frame in both directions. An `ERROR:` frame from the bridge means the bridge was reached but the ratflector target was not — two different failures, named separately.
4. WSL2: the localhost proxy breaks the WebSocket upgrade — use `ws://<WSL-VM-IP>:9001`.
5. File transfers over ratflector need the **same block size on both ends** (it is not negotiated on the wire); the Files tab shows the value in use.

## Remote delete does nothing

1. The peer checks its "Allow file deletes from" list **before** the password, and the shipped default is blank — a blank list matches no callsign, so nothing is deleted even with the right password. Put your callsign on the peer's list.
2. Entries are compared exactly as written: `IW2HJT, IW3ABC` matches only `IW2HJT`, because the space after the comma belongs to the entry.
3. A blank password on the peer does not disable delete, it skips the check — so the allow list is the only gate. This applies to the app's own side too, and it is the reference's behaviour.
4. The Event Log line separates the two facts: a refusal means the request reached the peer, "timed out after 30s" means nobody answered (RPC has no retransmission, so one lost request ends it). Both now write a line; before this a timeout produced nothing in the pane at all.
5. `allow_remote_files` gates pulls only, not deletes — so a listing that works while a delete is refused is consistent, not a contradiction.
