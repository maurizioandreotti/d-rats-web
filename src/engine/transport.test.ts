import { describe, it, expect, vi } from "vitest";
import { Transport } from "./transport";
import { ENCODED_HEADER, ENCODED_TRAILER, encodeFrame } from "./ddt2";
import type { DecodeFailure } from "./decode-failure";
import type { DDT2Frame } from "../types";
import type { RadioSerial } from "./serial";

// A fake RadioSerial that lets the test push raw bytes exactly as they'd
// arrive from a real USB-serial read loop — potentially split across
// multiple chunks mid-line, which is the scenario that was breaking raw
// text extraction.
function makeFakeSerial() {
  let handler: ((data: Uint8Array) => void) | null = null;
  const fake = {
    addDataCallback: (cb: (data: Uint8Array) => void) => {
      handler = cb;
    },
  } as unknown as RadioSerial;

  return {
    fake,
    push: (chunk: string) => handler?.(new TextEncoder().encode(chunk)),
    pushBytes: (chunk: Uint8Array) => handler?.(chunk),
  };
}

describe("Transport raw text extraction", () => {
  it("waits for a line terminator instead of dispatching a partial chunk", () => {
    const { fake, push } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const rawTexts: string[] = [];
    transport.setOnRawText((text) => rawTexts.push(text));

    // Only the first half of the line has arrived — a USB-serial read loop
    // commonly delivers whatever bytes happen to be available per read.
    push("IQ2LC4>A");
    expect(rawTexts).toEqual([]);

    // The rest of the line, including its terminator, arrives next.
    push("PI510,DSTAR*:prova\r");
    expect(rawTexts).toEqual(["IQ2LC4>API510,DSTAR*:prova"]);
  });

  it("dispatches a complete line delivered in one chunk", () => {
    const { fake, push } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const rawTexts: string[] = [];
    transport.setOnRawText((text) => rawTexts.push(text));

    push("IQ2LC4>API510,DSTAR*:prova\r");
    expect(rawTexts).toEqual(["IQ2LC4>API510,DSTAR*:prova"]);
  });

  it("does not mistake a still-assembling binary frame for text, even with an embedded CR", () => {
    const { fake, pushBytes } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const rawTexts: string[] = [];
    const gpsStrings: string[] = [];
    transport.setOnRawText((text) => rawTexts.push(text));
    transport.setOnGpsString((text) => gpsStrings.push(text));
    transport.setOnFrame(vi.fn());

    // [SOB] plus some in-progress frame bytes — including a stray CR, which
    // is exactly what let matchRawText steal a chunk of a real DDT2 frame
    // and misreport a substring of its binary payload as a callsign.
    const partialFrame = new Uint8Array([
      ...ENCODED_HEADER,
      ...new TextEncoder().encode("IQ2LC4~~IZ2LXI~~x\r*binarygarbageKWp"),
    ]);
    pushBytes(partialFrame);
    expect(rawTexts).toEqual([]);
    expect(gpsStrings).toEqual([]);

    // The rest of the frame, including its [EOB], arrives next.
    pushBytes(
      new Uint8Array([
        ...new TextEncoder().encode("moretrailingbytes"),
        ...ENCODED_TRAILER,
      ]),
    );
    expect(rawTexts).toEqual([]);
    expect(gpsStrings).toEqual([]);
  });

  // decodeAttempt is async, so the callbacks fire on the next tick.
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 0));

  it("keeps binary junk that lost its [SOB] out of the text paths", async () => {
    const { fake, pushBytes } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const rawTexts: string[] = [];
    const frames: DDT2Frame[] = [];
    transport.setOnRawText((text) => rawTexts.push(text));
    transport.setOnFrame((frame) => frames.push(frame));

    // Bytes of a data block whose [SOB] never arrived. A CR inside them looks like a
    // line end to the text matcher; matching it as text and re-encoding the buffer
    // would replace the invalid UTF-8 bytes with U+FFFD and change the data.
    pushBytes(
      new Uint8Array([0x61, 0x5a, 0x46, 0x34, 0x0d, 0x25, 0xc0, 0xdb, 0x84]),
    );
    await settle();
    expect(rawTexts).toEqual([]);

    // The next block arrives normally and still decodes.
    const good = await encodeFrame(
      {
        header: {
          magic: 0x22,
          seq: 0,
          sessionId: 3,
          type: 5,
          checksum: 0,
          length: 4,
          sourceStation: "IZ2LXI-P",
          destStation: "IZ2LXI-M",
        },
        data: new TextEncoder().encode("OK\r\n"),
      },
      false,
    );
    pushBytes(good);
    await settle();
    expect(frames.length).toBe(1);
    expect(rawTexts).toEqual([]);
  });

  it("reports and drops a span whose [SOB] never arrived, so the text paths keep working", async () => {
    const { fake, pushBytes } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const failures: DecodeFailure[] = [];
    const rawTexts: string[] = [];
    const gpsStrings: string[] = [];
    transport.setOnDecodeError((_span, failure) => failures.push(failure));
    transport.setOnRawText((text) => rawTexts.push(text));
    transport.setOnGpsString((text) => gpsStrings.push(text));

    // Content closed by an '[EOB]' with no '[SOB]': 17 of these in the 2026-11-29 capture.
    // While they stayed in the buffer every later read looked like frame data in progress, so
    // a line that arrived after them was never matched as text — one lost marker silenced chat
    // and position reports for the rest of the session. The reference's unpack() refuses these
    // spans too, so the only honest thing to do is report them and let them go.
    pushBytes(
      new Uint8Array([
        0x61,
        0x5a,
        0x46,
        0x34,
        0x0d,
        0x25,
        0xc0,
        0xdb,
        0x84,
        ...ENCODED_TRAILER,
      ]),
    );
    await settle();
    expect(failures.length).toBe(1);
    expect(failures[0]!.reason).toBe("lost-marker");
    expect(transport.bufferedLength).toBe(0);

    // Text that arrives after the dropped span is read as text again.
    pushBytes(new TextEncoder().encode("IQ2LC4>API510,DSTAR*:prova\r"));
    await settle();
    expect(rawTexts).toEqual(["IQ2LC4>API510,DSTAR*:prova"]);
    expect(failures.length).toBe(1);
  });

  it("reports that an undecodable span is the same content as an earlier one", async () => {
    const { fake, pushBytes } = makeFakeSerial();
    const transport = new Transport(fake);
    // Raw text is off by default (the reference's compat mode is a per-port setting), so these
    // tests turn it on to test the text path itself.
    transport.setRawMode(true);
    const failures: DecodeFailure[] = [];
    transport.setOnDecodeError((_frame, failure) => failures.push(failure));

    const damaged = await encodeFrame(
      {
        header: {
          magic: 0x22,
          seq: 0,
          sessionId: 4,
          type: 4,
          checksum: 0,
          length: 40,
          sourceStation: "IZ2LXI-M",
          destStation: "IZ2LXI-P",
        },
        data: new Uint8Array(40).fill(0x5c),
      },
      false,
    );
    damaged[damaged.length - 8] = (damaged[damaged.length - 8]! ^
      0x04) as number;

    pushBytes(damaged);
    await settle();
    expect(failures.length).toBe(1);
    expect(failures[0]!.reason).toBe("crc");
    expect(failures[0]!.sameContentAsEarlier).toBeUndefined();

    // The peer retransmits the same block: same tail, so this is the second attempt at
    // the same bytes, which is what tells a field log that retransmission is not helping.
    pushBytes(damaged);
    await settle();
    expect(failures.length).toBe(2);
    expect(failures[1]!.sameContentAsEarlier).toEqual({
      attempts: 2,
      tailBytes: 48,
    });
  });
});
