#!/usr/bin/env python3
"""Tests for the WebSocket handshake in ratflector-bridge.py (and the GUID wstest-server.py shares).

The bridge shipped with a GUID that was not the RFC 6455 one: the accept value was computed
consistently with the wrong GUID, so any test that recomputed it with the same formula passed,
while every strict client — browsers, Node — rejected the 101 with "Incorrect
'Sec-WebSocket-Accept' header value". That is what the local ratflector test hit on 2026-12-17:
the app could not connect to any ratflector through the bridge at all.

The trap this file exists to close: the accept value is pinned to the **published** RFC 6455
section 1.3 vector — an external constant, not this repo's code — and the handshake runs
end-to-end against a fake TCP ratflector on loopback, with the expected accept computed here
from the GUID as printed in the RFC text. A wrong GUID fails these tests even though the
bridge stays self-consistent.

Run: python3 -m unittest test_ratflector_bridge -v
"""

import asyncio
import base64
import hashlib
import importlib.util
import os
import unittest
from pathlib import Path

HERE = Path(__file__).parent


def _load(module_name: str, filename: str):
    # The filenames contain hyphens, so they cannot be imported by name.
    spec = importlib.util.spec_from_file_location(module_name, HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bridge = _load('ratflector_bridge', 'ratflector-bridge.py')
wstest = _load('wstest_server', 'wstest-server.py')

# RFC 6455 section 1.3, as printed in the RFC text. These literals are the only
# authority this test trusts; nothing here is computed from the code under test.
RFC_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
RFC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
RFC_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
BANNER = b'100 Authentication not required\r\n'


def rfc_accept(key: str) -> str:
    # The formula as the RFC states it: SHA-1 of the key concatenated with the GUID, base64.
    return base64.b64encode(hashlib.sha1((key + RFC_GUID).encode()).digest()).decode()


class AcceptKeyTest(unittest.TestCase):
    def test_published_rfc_vector(self):
        self.assertEqual(bridge.create_accept_key(RFC_KEY), RFC_ACCEPT)

    def test_guid_is_the_rfc_guid(self):
        self.assertEqual(bridge.WEBSOCKET_GUID.decode(), RFC_GUID)

    def test_wstest_server_shares_the_same_vector(self):
        self.assertEqual(wstest.accept_key(RFC_KEY), RFC_ACCEPT)


class HandshakeTest(unittest.IsolatedAsyncioTestCase):
    async def _handshake(self, target_host: str, target_port: int):
        # Starts the bridge under test on an ephemeral loopback port and performs a raw
        # RFC handshake against it. Returns the client stream and the sent key.
        bridge_srv = await asyncio.start_server(bridge.handle_client, '127.0.0.1', 0)
        bridge_port = bridge_srv.sockets[0].getsockname()[1]

        key = base64.b64encode(os.urandom(16)).decode()
        request = (
            f'GET /?host={target_host}&port={target_port} HTTP/1.1\r\n'
            f'Host: 127.0.0.1:{bridge_port}\r\n'
            'Upgrade: websocket\r\n'
            'Connection: Upgrade\r\n'
            f'Sec-WebSocket-Key: {key}\r\n'
            'Sec-WebSocket-Version: 13\r\n'
            '\r\n'
        ).encode()

        reader, writer = await asyncio.open_connection('127.0.0.1', bridge_port)
        writer.write(request)
        await writer.drain()
        return reader, writer, key, bridge_srv

    async def _read_handshake(self, reader):
        head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), timeout=10)
        status = head.split(b'\r\n')[0]
        headers = {}
        for line in head.split(b'\r\n')[1:]:
            if b':' in line:
                k, v = line.split(b':', 1)
                headers[k.strip().lower().decode()] = v.strip().decode()
        return status, headers

    async def _read_frame(self, reader):
        b1 = await asyncio.wait_for(reader.readexactly(1), timeout=10)
        b2 = await asyncio.wait_for(reader.readexactly(1), timeout=10)
        n = b2[0] & 0x7F
        if n == 126:
            n = int.from_bytes(await reader.readexactly(2), 'big')
        elif n == 127:
            n = int.from_bytes(await reader.readexactly(8), 'big')
        payload = await asyncio.wait_for(reader.readexactly(n), timeout=10) if n else b''
        return b1[0], payload

    async def _cleanup(self, writer, servers):
        writer.close()
        for srv in servers:
            srv.close()
        await asyncio.wait_for(
            asyncio.gather(*(s.wait_closed() for s in servers), return_exceptions=True),
            timeout=5,
        )

    async def test_101_carries_the_rfc_accept_and_relays_the_banner(self):
        async def fake_ratflector(reader, writer):
            # What a real ratflector sends right after the TCP connection: the auth banner.
            writer.write(BANNER)
            await writer.drain()
            try:
                await reader.read(1)  # until the bridge closes its side
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            writer.close()

        fake = await asyncio.start_server(fake_ratflector, '127.0.0.1', 0)
        fake_port = fake.sockets[0].getsockname()[1]
        reader, writer, key, bridge_srv = await self._handshake('127.0.0.1', fake_port)
        try:
            status, headers = await self._read_handshake(reader)
            self.assertIn(b'101', status)
            # Computed here from the RFC literal — the bridge's own constants are not the reference.
            self.assertEqual(headers.get('sec-websocket-accept'), rfc_accept(key))

            # First frame: the banner relayed from the target, unmasked binary.
            opcode, payload = await self._read_frame(reader)
            self.assertEqual(opcode, 0x82)  # FIN + binary
            self.assertEqual(payload, BANNER)
        finally:
            await self._cleanup(writer, [fake, bridge_srv])

    async def test_unreachable_target_reads_as_an_error_frame(self):
        # The contract ratflector.ts depends on: the bridge is up, the target is not —
        # a text frame starting with ERROR:, never a silent close that would read as success.
        # 127.0.0.1:1 has nothing listening, so the TCP connect is refused immediately.
        reader, writer, _key, bridge_srv = await self._handshake('127.0.0.1', 1)
        try:
            status, _headers = await self._read_handshake(reader)
            self.assertIn(b'101', status)  # the upgrade happens before the TCP connect

            opcode, payload = await self._read_frame(reader)
            self.assertEqual(opcode, 0x81)  # text
            self.assertTrue(payload.startswith(b'ERROR:'), payload)
            self.assertIn(b'127.0.0.1:1', payload)

            opcode, _payload = await self._read_frame(reader)
            self.assertEqual(opcode, 0x88)  # close, right after the error
        finally:
            await self._cleanup(writer, [bridge_srv])


if __name__ == '__main__':
    unittest.main()