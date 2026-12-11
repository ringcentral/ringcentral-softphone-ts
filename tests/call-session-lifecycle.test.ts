import dgram from "node:dgram";
import EventEmitter from "node:events";

import { afterEach, describe, expect, test, vi } from "vitest";

const randomInt = vi.hoisted(() => vi.fn<(max: number) => number>());

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomInt: (max: number) => randomInt(max) ?? crypto.randomInt(max),
  };
});

vi.mock("node:timers/promises", () => ({
  setTimeout: (delay: number) =>
    new Promise<void>((resolve) => {
      globalThis.setTimeout(resolve, delay);
    }),
}));

import type InboundCallSession from "../src/call-session/inbound.js";
import type { SoftphoneOptions } from "../src/index.js";
import { type RtpPacket, SrtpSession } from "../src/rtp/index.js";
import {
  InboundMessage,
  type OutboundMessage,
  RequestMessage,
} from "../src/sip-message.js";
import { SipTransport } from "../src/sip-transport.js";
import {
  createSignaling,
  createSocket,
  createSoftphone,
  presentInvite,
  registerSoftphone,
  signalingMessage,
  useSocket,
} from "./call-session-fixture.js";

const remoteKey = Buffer.alloc(30, 1).toString("base64");
const sdp = (ip = "127.0.0.1", port = 4000) =>
  [
    "v=0",
    `c=IN IP4 ${ip}`,
    `m=audio ${port} RTP/SAVP 0`,
    `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${remoteKey}`,
  ].join("\r\n");

const invite = (body: string, callId = "call-123") =>
  new InboundMessage(
    "INVITE sip:1001@example.com SIP/2.0",
    {
      "Call-ID": callId,
      From: "<sip:1002@example.com>;tag=remote",
      To: "<sip:1001@example.com>;tag=local",
      Via: "SIP/2.0/TLS remote.example.com;branch=branch",
      CSeq: "1 INVITE",
    },
    body,
  );

const createRemoteSrtpSession = (sdp: string) => {
  const localKey = sdp.match(/inline:([A-Za-z0-9+/]+)/)![1];
  const localKeyBuffer = Buffer.from(localKey, "base64");
  const remoteKeyBuffer = Buffer.from(remoteKey, "base64");
  return new SrtpSession(remoteKeyBuffer, localKeyBuffer);
};

const flush = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};

const audioPacket: RtpPacket = {
  header: {
    marker: false,
    payloadType: 0,
    sequenceNumber: 0,
    timestamp: 0,
    ssrc: 0,
  },
  payload: Buffer.from("audio"),
};

const createAnsweredSession = async ({
  inviteSdp = sdp(),
  ackSdp = "",
  codec = "PCMU/8000" as SoftphoneOptions["codec"],
  request = vi.fn(async (_outbound: OutboundMessage) =>
    signalingMessage({
      subject: "ACK sip:1001@example.com SIP/2.0",
      cseq: "1 ACK",
      body: ackSdp,
    }),
  ),
} = {}) => {
  const signaling = createSignaling(request);
  const softphone = createSoftphone(signaling, { codec });
  const socket = createSocket();
  useSocket(socket);
  await registerSoftphone(softphone, signaling);
  const session = (await softphone.answer(
    presentInvite(signaling, invite(inviteSdp)),
  )) as InboundCallSession;
  signaling.send.mockClear();
  return { request, session, signaling, socket, softphone };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CallSession lifecycle", () => {
  test.each([
    ["unchanged", sdp(), "127.0.0.1", 4000],
    ["IP only", sdp("192.0.2.20"), "192.0.2.20", 4000],
    ["port only", sdp("127.0.0.1", 5000), "127.0.0.1", 5000],
    ["IP and port", sdp("192.0.2.20", 5000), "192.0.2.20", 5000],
    [
      "optional codecs",
      `${sdp().replace("RTP/SAVP 0", "RTP/SAVP 8 0 101")}\r\na=rtpmap:8 PCMA/8000\r\na=rtpmap:101 telephone-event/8000`,
      "127.0.0.1",
      4000,
    ],
    [
      "semantic equivalent",
      `v=0\no=- 999 10 IN IP4 192.0.2.1\nc=IN IP4 127.0.0.1\na=sendrecv\nm=audio  4000 RTP/SAVP 0\na=rtpmap:0\tpcmu/8000/1\na=crypto:9  AES_CM_128_HMAC_SHA1_80 inline:${remoteKey}`,
      "127.0.0.1",
      4000,
    ],
  ] as const)(
    "handles a compatible %s re-INVITE internally",
    async (_name, body, ip, port) => {
      const fixture = await createAnsweredSession();
      fixture.request.mockResolvedValue(signalingMessage());
      const incoming = vi.fn();
      fixture.softphone.on("invite", incoming);
      fixture.signaling.send.mockClear();
      const update = invite(body);
      update.headers.CSeq = "20 INVITE";
      update.headers.From = "<sip:1002@example.com>;tag=changed";
      update.headers.To = "<sip:1001@example.com>;tag=also-changed";

      fixture.signaling.emit("message", update);

      expect(incoming).not.toHaveBeenCalled();
      const responses = fixture.signaling.send.mock.calls.map(
        ([message]) => message,
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].statusCode).toBe(200);
      expect(responses[0].body.trim().replaceAll("\r", "")).toBe(
        fixture.session.sdp.trim(),
      );
      expect(responses[0].getHeader("CSeq")).toBe("20 INVITE");
      fixture.session.sendDTMF("5");
      expect(fixture.socket.send).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        port,
        ip,
      );
      expect(dgram.createSocket).toHaveBeenCalledOnce();
      expect(fixture.socket.close).not.toHaveBeenCalled();
      await fixture.session.hangup();
      const bye = fixture.signaling.send.mock.calls.at(-1)![0];
      expect(bye.getHeader("To")).toBe("<sip:1002@example.com>;tag=remote");
      expect(bye.getHeader("From")).toBe("<sip:1001@example.com>;tag=local");
      fixture.softphone.revoke();
    },
  );

  test.each([
    ["codec", sdp().replace("RTP/SAVP 0", "RTP/SAVP 8")],
    ["key", sdp().replace(remoteKey, Buffer.alloc(30, 2).toString("base64"))],
    ["cipher", sdp().replace("SHA1_80", "SHA1_32")],
    ["direction", `${sdp()}\r\na=sendonly`],
    ["offerless", ""],
    ["address", sdp("999.1.1.1")],
    ["zero port", sdp("127.0.0.1", 0)],
    ["oversized port", sdp("127.0.0.1", 65536)],
    ["transport", sdp().replace("RTP/SAVP", "RTP/AVP")],
    ["codec mapping", `${sdp()}\r\na=rtpmap:0 PCMA/8000`],
    ["tabbed codec mapping", `${sdp()}\r\na=rtpmap:0\tPCMA/8000`],
    ["empty codec mapping", `${sdp()}\r\na=rtpmap:0`],
    [
      "DTMF codec mapping",
      `${sdp().replace("RTP/SAVP 0", "RTP/SAVP 0 101")}\r\na=rtpmap:101 PCMA/8000`,
    ],
    [
      "DTMF clock mapping",
      `${sdp().replace("RTP/SAVP 0", "RTP/SAVP 0 101")}\r\na=rtpmap:101 telephone-event/16000`,
    ],
    ["empty DTMF mapping", `${sdp()}\r\na=rtpmap:101`],
    ["key options", `${sdp()}|2^20`],
    ["extra stream", `${sdp()}\r\nm=video 9000 RTP/SAVP 100`],
  ])(
    "rejects an incompatible %s update atomically and remains usable",
    async (_name, body) => {
      const fixture = await createAnsweredSession();
      fixture.request.mockResolvedValue(signalingMessage());
      const incoming = vi.fn();
      fixture.softphone.on("invite", incoming);
      fixture.signaling.send.mockClear();
      const originalSdp = fixture.session.sdp;
      fixture.signaling.emit(
        "message",
        invite(body.replace("127.0.0.1", "192.0.2.30").replace("4000", "6000")),
      );
      expect(incoming).not.toHaveBeenCalled();
      expect(fixture.signaling.send).toHaveBeenCalledOnce();
      expect(fixture.signaling.send.mock.calls[0][0].statusCode).toBe(488);
      fixture.session.sendDTMF("5");
      expect(fixture.socket.send).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        4000,
        "127.0.0.1",
      );
      expect(fixture.session.sdp).toBe(originalSdp);
      fixture.signaling.emit("message", invite(sdp("192.0.2.40", 7000)));
      expect(fixture.signaling.send.mock.calls[1][0].statusCode).toBe(200);
      fixture.session.sendDTMF("6");
      expect(fixture.socket.send).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        7000,
        "192.0.2.40",
      );
      expect(fixture.socket.close).not.toHaveBeenCalled();
      await fixture.session.hangup();
      fixture.softphone.revoke();
    },
  );

  test.each([
    ["default", "", "", ""],
    ["session", "a=recvonly\r\n", "", "a=recvonly"],
    ["media override", "a=sendonly\r\n", "\r\na=recvonly", "a=recvonly"],
  ])(
    "uses effective startup settings with extra crypto alternatives (%s direction)",
    async (_name, sessionDirection, mediaDirection, updateDirection) => {
      const negotiated =
        sdp().replace("m=audio", `${sessionDirection}m=audio`) +
        `\r\na=crypto:2 AES_CM_128_HMAC_SHA1_32 inline:${remoteKey}${mediaDirection}`;
      const fixture = await createAnsweredSession({ inviteSdp: negotiated });
      fixture.request.mockResolvedValue(signalingMessage());
      fixture.signaling.send.mockClear();
      const compatible = `${sdp("192.0.2.20", 5000)}\r\n${updateDirection}`;
      fixture.signaling.emit("message", invite(compatible));
      expect(fixture.signaling.send.mock.calls[0][0].statusCode).toBe(200);
      fixture.session.sendDTMF("5");
      expect(fixture.socket.send).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        5000,
        "192.0.2.20",
      );
      fixture.signaling.emit(
        "message",
        invite(`${sdp("192.0.2.30", 6000)}\r\na=inactive`),
      );
      expect(fixture.signaling.send.mock.calls[1][0].statusCode).toBe(488);
      fixture.session.sendDTMF("6");
      expect(fixture.socket.send).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        5000,
        "192.0.2.20",
      );
      const remote = createRemoteSrtpSession(fixture.session.sdp);
      const audio = vi.fn();
      fixture.session.on("audio", audio);
      fixture.socket.emit(
        "message",
        remote.encrypt(audioPacket.payload, audioPacket.header),
      );
      expect(audio).toHaveBeenCalledWith(audioPacket.payload);
      expect(dgram.createSocket).toHaveBeenCalledOnce();
      await fixture.session.hangup();
      fixture.softphone.revoke();
    },
  );

  test("uses ACK-negotiated key and direction for subsequent updates", async () => {
    const ackSdp = `${sdp().replace(remoteKey, Buffer.alloc(30, 2).toString("base64"))}\r\na=recvonly`;
    const fixture = await createAnsweredSession({ inviteSdp: "", ackSdp });
    fixture.request.mockResolvedValue(signalingMessage());
    fixture.signaling.send.mockClear();
    fixture.signaling.emit("message", invite(ackSdp.replace("4000", "5000")));
    expect(fixture.signaling.send.mock.calls[0][0].statusCode).toBe(200);
    fixture.session.sendDTMF("5");
    expect(fixture.socket.send).toHaveBeenLastCalledWith(
      expect.any(Buffer),
      5000,
      "127.0.0.1",
    );
    fixture.signaling.emit("message", invite(sdp()));
    expect(fixture.signaling.send.mock.calls[1][0].statusCode).toBe(488);
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test("compares offers with the SRTP key actually used at startup", async () => {
    const alternateKey = Buffer.alloc(30, 2).toString("base64");
    const negotiated = sdp()
      .replace(
        "m=audio",
        `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${remoteKey}\r\nm=audio`,
      )
      .replace(/inline:[^\r]+$/, `inline:${alternateKey}`);
    const fixture = await createAnsweredSession({ inviteSdp: negotiated });
    fixture.request.mockResolvedValue(signalingMessage());
    fixture.signaling.send.mockClear();
    fixture.signaling.emit(
      "message",
      invite(sdp("192.0.2.20", 5000).replace(remoteKey, alternateKey)),
    );
    expect(fixture.signaling.send.mock.calls[0][0].statusCode).toBe(488);
    fixture.signaling.emit("message", invite(sdp("192.0.2.20", 5000)));
    expect(fixture.signaling.send.mock.calls[1][0].statusCode).toBe(200);
    const remote = createRemoteSrtpSession(fixture.session.sdp);
    const audio = vi.fn();
    fixture.session.on("audio", audio);
    fixture.socket.emit(
      "message",
      remote.encrypt(audioPacket.payload, audioPacket.header),
    );
    expect(audio).toHaveBeenCalledWith(audioPacket.payload);
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test("allows only one streamer per call, including while paused", async () => {
    vi.useFakeTimers();
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const oldClip = Buffer.alloc(320, 1);
    const clip = Buffer.alloc(320, 2);
    socket.send.mockClear();
    const older = session.streamAudio(oldClip);

    await vi.advanceTimersByTimeAsync(5);
    older.stop();
    const current = session.streamAudio(clip);
    await vi.advanceTimersByTimeAsync(15);

    expect(
      socket.send.mock.calls.map(([packet]) => remote.decrypt(packet)?.payload),
    ).toEqual([oldClip.subarray(0, 160), clip.subarray(0, 160)]);
    expect(() => session.streamAudio(clip)).toThrow("already streaming audio");
    expect(() => older.start()).toThrow("already streaming audio");

    current.pause();
    expect(() => session.streamAudio(clip)).toThrow("already streaming audio");
    expect(() => older.start()).toThrow("already streaming audio");

    current.stop();
    expect(() => older.start()).not.toThrow();
    await session.hangup();
    softphone.revoke();
  });

  test("chains clips from finished and cancels pending audio on hangup", async () => {
    vi.useFakeTimers();
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const firstClip = Buffer.alloc(160, 1);
    const secondClip = Buffer.alloc(320, 2);
    socket.send.mockClear();
    const first = session.streamAudio(firstClip);
    const startSecond = vi.fn(() => {
      session.streamAudio(secondClip);
      first.stop();
      expect(() => session.streamAudio(firstClip)).toThrow(
        "already streaming audio",
      );
    });
    first.once("finished", startSecond);

    await vi.advanceTimersByTimeAsync(20);
    expect(startSecond).toHaveBeenCalledOnce();
    const [firstPacket, secondPacket] = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    expect(firstPacket.payload).toEqual(firstClip);
    expect(secondPacket.payload).toEqual(secondClip.subarray(0, 160));
    expect(secondPacket.header).toMatchObject({
      marker: false,
      timestamp: (firstPacket.header.timestamp + 160) % 2 ** 32,
    });
    await session.hangup();
    await vi.advanceTimersByTimeAsync(20);
    expect(socket.send).toHaveBeenCalledTimes(2);
    softphone.revoke();
  });

  test("reflects five minutes of idle time between completed clips in RTP", async () => {
    vi.useFakeTimers();
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    socket.send.mockClear();

    session.streamAudio(Buffer.alloc(160, 1));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300_000);
    session.streamAudio(Buffer.alloc(160, 2));
    await vi.advanceTimersByTimeAsync(0);

    const first = remote.decrypt(socket.send.mock.calls[0][0])!;
    const second = remote.decrypt(socket.send.mock.calls[1][0])!;
    expect(first.header.marker).toBe(false);
    expect(second.header).toMatchObject({
      marker: true,
      timestamp: (first.header.timestamp + 2_400_000) % 2 ** 32,
      sequenceNumber: (first.header.sequenceNumber + 1) % 65536,
    });

    await session.hangup();
    softphone.revoke();
  });

  test("resumes with the next unsent frame and marks only the idle boundary", async () => {
    vi.useFakeTimers();
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const frames = [1, 2, 3].map((value) => Buffer.alloc(160, value));
    socket.send.mockClear();

    const streamer = session.streamAudio(Buffer.concat(frames));
    await vi.advanceTimersByTimeAsync(0);
    streamer.pause();
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.send).toHaveBeenCalledTimes(1);

    streamer.resume();
    await vi.advanceTimersByTimeAsync(20);

    const packets = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    expect(packets.map(({ payload }) => payload)).toEqual(frames);
    expect(packets.map(({ header }) => header.marker)).toEqual([
      false,
      true,
      false,
    ]);
    expect(
      packets.map(
        ({ header }) => (header.timestamp - packets[0].header.timestamp) >>> 0,
      ),
    ).toEqual([0, 800, 960]);

    await session.hangup();
    softphone.revoke();
  });

  test.each([
    ["chains inside finished", false],
    ["starts independently after finished", true],
  ] as const)(
    "distinguishes idle gaps when playback %s",
    async (_name, marker) => {
      vi.useFakeTimers();
      const epoch = Date.now();
      let clockAdvance = 0;
      vi.spyOn(performance, "now").mockImplementation(
        () => Date.now() - epoch + clockAdvance,
      );
      const { session, request, socket, softphone } =
        await createAnsweredSession();
      request.mockResolvedValue(signalingMessage());
      const remote = createRemoteSrtpSession(session.sdp);
      socket.send.mockClear();

      const nextClip = Buffer.alloc(160, 2);
      const streamer = session.streamAudio(Buffer.alloc(320, 1));
      const finished = vi.fn(() => {
        if (!marker) {
          clockAdvance += 1;
          session.streamAudio(nextClip);
        }
      });
      streamer.once("finished", finished);
      await vi.advanceTimersByTimeAsync(0);
      clockAdvance = 80;
      await vi.advanceTimersByTimeAsync(20);
      expect(finished).toHaveBeenCalledOnce();
      if (marker) {
        await vi.advanceTimersByTimeAsync(10);
        session.streamAudio(nextClip);
      }
      await vi.advanceTimersByTimeAsync(1);

      const packets = socket.send.mock.calls.map(
        ([packet]) => remote.decrypt(packet)!,
      );
      expect(packets.map(({ header }) => header.marker)).toEqual([
        false,
        marker,
      ]);
      expect(
        (packets[1].header.timestamp - packets[0].header.timestamp) >>> 0,
      ).toBe(marker ? 880 : 808);
      expect(packets[1].payload).toEqual(nextClip);
      await session.hangup();
      softphone.revoke();
    },
  );

  test("retains planned time through jitter and skips expired audio slots", async () => {
    vi.useFakeTimers();
    // Advance the presentation clock while timer callbacks are held.
    const epoch = Date.now();
    let clockAdvance = 0;
    vi.spyOn(performance, "now").mockImplementation(
      () => Date.now() - epoch + clockAdvance,
    );
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const frames = [1, 2, 3, 4, 5, 6].map((value) => Buffer.alloc(160, value));
    socket.send.mockClear();

    const streamer = session.streamAudio(Buffer.concat(frames));
    const followUp = Buffer.alloc(160, 7);
    const finished = vi.fn(() => session.streamAudio(followUp));
    streamer.once("finished", finished);
    await vi.advanceTimersByTimeAsync(0);

    clockAdvance = 7;
    await vi.advanceTimersByTimeAsync(20);
    expect(socket.send).toHaveBeenCalledTimes(2);

    clockAdvance = 47;
    await vi.advanceTimersByTimeAsync(13);
    expect(socket.send).toHaveBeenCalledTimes(3);

    clockAdvance = 67;
    await vi.advanceTimersByTimeAsync(20);
    expect(finished).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    const packets = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    expect(packets.map(({ payload }) => payload)).toEqual([
      frames[0],
      frames[1],
      frames[4],
      followUp,
    ]);
    const first = packets[0].header;
    expect(
      packets.map(({ header }) => (header.timestamp - first.timestamp) >>> 0),
    ).toEqual([0, 160, 640, 960]);
    expect(
      packets.map(
        ({ header }) => (header.sequenceNumber - first.sequenceNumber) & 0xffff,
      ),
    ).toEqual([0, 1, 2, 3]);
    expect(packets.map(({ header }) => header.marker)).toEqual([
      false,
      false,
      false,
      false,
    ]);

    await session.hangup();
    softphone.revoke();
  });

  test.each([
    ["PCMU/8000", 0, 160, 160],
    ["OPUS/16000", 109, 640, 320],
    ["OPUS/48000/2", 111, 3840, 960],
  ] as const)(
    "advances and wraps the %s RTP clock",
    async (codec, payloadType, packetSize, ticks) => {
      vi.useFakeTimers();
      randomInt
        .mockReturnValueOnce(65535)
        .mockReturnValueOnce(2 ** 32 - ticks)
        .mockReturnValueOnce(123);
      const inviteSdp = sdp().replace("RTP/SAVP 0", `RTP/SAVP ${payloadType}`);
      const { session, request, socket, softphone } =
        await createAnsweredSession({ codec, inviteSdp });
      request.mockResolvedValue(signalingMessage());
      const remote = createRemoteSrtpSession(session.sdp);
      socket.send.mockClear();

      session.streamAudio(Buffer.alloc(3 * packetSize));
      await vi.advanceTimersByTimeAsync(40);

      const packets = socket.send.mock.calls.map(
        ([packet]) => remote.decrypt(packet)!,
      );
      expect(packets.map(({ header }) => header.payloadType)).toEqual([
        payloadType,
        payloadType,
        payloadType,
      ]);
      expect(packets.map(({ header }) => header.timestamp)).toEqual([
        2 ** 32 - ticks,
        0,
        ticks,
      ]);
      expect(packets.map(({ header }) => header.sequenceNumber)).toEqual([
        65535, 0, 1,
      ]);

      await session.hangup();
      softphone.revoke();
    },
  );

  test("keeps a fixed RTP clock origin when the first scheduled slot expires", async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    randomInt
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(123)
      .mockReturnValueOnce(456);
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const expired = Buffer.alloc(160, 1);
    const current = Buffer.alloc(160, 2);
    socket.send.mockClear();

    session.streamAudio(Buffer.concat([expired, current]));
    clock.mockReturnValue(20);
    await vi.advanceTimersByTimeAsync(0);

    const [packet] = socket.send.mock.calls.map(
      ([data]) => remote.decrypt(data)!,
    );
    expect(packet.header).toMatchObject({
      marker: false,
      sequenceNumber: 1,
      timestamp: 283,
    });
    expect(packet.payload).toEqual(current);

    await session.hangup();
    softphone.revoke();
  });

  test("quantizes fractional clip starts from one clock origin", async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    socket.send.mockClear();

    for (const time of [0, 20.06, 40.12]) {
      clock.mockReturnValue(time);
      session.streamAudio(Buffer.alloc(160));
      await vi.advanceTimersByTimeAsync(0);
    }

    const packets = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    const firstTimestamp = packets[0].header.timestamp;
    expect(
      packets.map(({ header }) => (header.timestamp - firstTimestamp) >>> 0),
    ).toEqual([0, 160, 321]);

    await session.hangup();
    softphone.revoke();
  });

  test.each([
    ["PCMU/8000", 0, 160, 160],
    ["OPUS/16000", 109, 640, 320],
    ["OPUS/48000/2", 111, 3840, 960],
  ] as const)(
    "reserves a digit on the %s timeline and resumes the next audio frame",
    async (codec, payloadType, packetSize, frameTicks) => {
      vi.useFakeTimers();
      randomInt
        .mockReturnValueOnce(65535)
        .mockReturnValueOnce(2 ** 32 - frameTicks)
        .mockReturnValueOnce(123);
      const inviteSdp = sdp().replace("RTP/SAVP 0", `RTP/SAVP ${payloadType}`);
      const { session, request, socket, softphone } =
        await createAnsweredSession({ codec, inviteSdp });
      request.mockResolvedValue(signalingMessage());
      const remote = createRemoteSrtpSession(session.sdp);
      const frames = [1, 2, 3].map((value) => Buffer.alloc(packetSize, value));
      socket.send.mockClear();

      const streamer = session.streamAudio(Buffer.concat(frames));
      const finished = vi.fn();
      streamer.once("finished", finished);
      await vi.advanceTimersByTimeAsync(5);
      session.sendDTMF("5");
      const supplied: RtpPacket = {
        header: {
          marker: true,
          payloadType: 110,
          sequenceNumber: 400,
          timestamp: 912_345,
          ssrc: 456,
        },
        payload: Buffer.from("caller RTP"),
      };
      session.sendPacket(supplied);
      await vi.advanceTimersByTimeAsync(114);
      expect(socket.send).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(21);

      const calls = socket.send.mock.calls;
      const packets = calls.map(([packet]) => remote.decrypt(packet)!);
      expect(packets[7]).toEqual(supplied);
      const generated = [...packets.slice(0, 7), ...packets.slice(8)];
      expect(generated.map(({ header }) => header.timestamp)).toEqual([
        2 ** 32 - frameTicks,
        ...Array<number>(6).fill(0),
        800,
        800 + frameTicks,
      ]);
      expect(generated.map(({ header }) => header.sequenceNumber)).toEqual([
        65535, 0, 1, 2, 3, 4, 5, 6, 7,
      ]);
      expect(
        generated.slice(1, 7).map(({ header }) => header.payloadType),
      ).toEqual(Array<number>(6).fill(101));
      if (codec === "PCMU/8000") {
        expect(
          [generated[0], ...generated.slice(7)].map(({ payload }) => payload),
        ).toEqual(frames);
      }
      expect(finished).toHaveBeenCalledOnce();

      await session.hangup();
      softphone.revoke();
    },
  );

  test("skips expired audio when a digit arrives before the playback callback", async () => {
    vi.useFakeTimers();
    const epoch = Date.now();
    let clockAdvance = 0;
    vi.spyOn(performance, "now").mockImplementation(
      () => Date.now() - epoch + clockAdvance,
    );
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    const frames = [1, 2, 3, 4, 5].map((value) => Buffer.alloc(160, value));
    socket.send.mockClear();

    session.streamAudio(Buffer.concat(frames));
    await vi.advanceTimersByTimeAsync(5);
    clockAdvance = 60;
    session.sendDTMF("5");
    await vi.advanceTimersByTimeAsync(140);

    const packets = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    const audio = packets.filter(({ header }) => header.payloadType === 0);
    expect(audio.map(({ payload }) => payload)).toEqual([
      frames[0],
      frames[3],
      frames[4],
    ]);
    expect(
      audio.map(
        ({ header }) => (header.timestamp - audio[0].header.timestamp) >>> 0,
      ),
    ).toEqual([0, 1320, 1480]);

    await session.hangup();
    softphone.revoke();
  });

  test("accounts for idle before consecutive DTMF digits and reserves each slot once", async () => {
    vi.useFakeTimers();
    const { session, request, socket, softphone } =
      await createAnsweredSession();
    request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(session.sdp);
    socket.send.mockClear();

    session.streamAudio(Buffer.alloc(160, 1));
    await vi.advanceTimersByTimeAsync(1_000);
    session.sendDTMF("5");
    session.sendDTMF("6");
    session.streamAudio(Buffer.alloc(160, 2));
    await vi.advanceTimersByTimeAsync(199);
    expect(socket.send).toHaveBeenCalledTimes(13);
    await vi.advanceTimersByTimeAsync(1);

    const packets = socket.send.mock.calls.map(
      ([packet]) => remote.decrypt(packet)!,
    );
    expect(
      packets.map(
        ({ header }) => (header.timestamp - packets[0].header.timestamp) >>> 0,
      ),
    ).toEqual([
      0,
      ...Array<number>(6).fill(8_000),
      ...Array<number>(6).fill(8_800),
      9_600,
    ]);
    expect(packets.at(-1)?.payload).toEqual(Buffer.alloc(160, 2));
    await session.hangup();
    softphone.revoke();
  });

  test("keeps encrypted media counters and local hold across an update", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    fixture.request.mockResolvedValue(signalingMessage());
    const remote = createRemoteSrtpSession(fixture.session.sdp);
    fixture.socket.send.mockClear();
    fixture.session.streamAudio(Buffer.alloc(160));
    await vi.advanceTimersByTimeAsync(0);
    const before = remote.decrypt(fixture.socket.send.mock.calls[0][0]);
    expect(before?.payload).toEqual(Buffer.alloc(160));
    await fixture.session.hold();
    const heldSdp = fixture.session.sdp;
    expect(heldSdp).toContain("a=sendonly");
    fixture.signaling.send.mockClear();
    fixture.signaling.emit("message", invite(sdp("192.0.2.20", 5000)));
    expect(fixture.signaling.send.mock.calls[0][0].body).toContain(
      "a=sendonly",
    );
    expect(fixture.session.sdp).toBe(heldSdp);
    fixture.session.streamAudio(Buffer.alloc(160, 1));
    await vi.advanceTimersByTimeAsync(20);
    const after = remote.decrypt(fixture.socket.send.mock.calls[1][0]);
    expect(after?.payload).toEqual(Buffer.alloc(160, 1));
    expect(after?.header).toMatchObject({
      ssrc: before!.header.ssrc,
      sequenceNumber: (before!.header.sequenceNumber + 1) % 65536,
      timestamp: (before!.header.timestamp + 160) % 2 ** 32,
    });
    fixture.session.sendDTMF("5");
    const dtmf = remote.decrypt(fixture.socket.send.mock.calls[2][0]);
    expect(dtmf?.header).toMatchObject({
      ssrc: before!.header.ssrc,
      sequenceNumber: (before!.header.sequenceNumber + 2) % 65536,
      timestamp: (before!.header.timestamp + 320) % 2 ** 32,
      payloadType: 101,
    });
    expect(
      fixture.socket.send.mock.calls
        .slice(1)
        .every(([, port, ip]) => port === 5000 && ip === "192.0.2.20"),
    ).toBe(true);
    const received = vi.fn();
    fixture.session.on("audio", received);
    fixture.socket.emit(
      "message",
      remote.encrypt(Buffer.from("still encrypted"), audioPacket.header),
    );
    expect(received).toHaveBeenCalledWith(Buffer.from("still encrypted"));
    expect(dgram.createSocket).toHaveBeenCalledOnce();
    expect(fixture.socket.bind).toHaveBeenCalledOnce();
    await fixture.session.unhold();
    expect(fixture.session.sdp).toContain("a=sendrecv");
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test("routes established outbound calls separately and preserves unmatched incoming calls", async () => {
    const request = vi.fn(async (message: OutboundMessage) => {
      if (message.method === "REGISTER") return signalingMessage();
      if (message.method === "INVITE") {
        return signalingMessage({
          subject: message.getHeader("Proxy-Authorization")
            ? "SIP/2.0 183 Session Progress"
            : "SIP/2.0 407 Proxy Authentication Required",
          callId: message.callId,
          cseq: message.getHeader("CSeq"),
          body: sdp(),
          headers: {
            "Proxy-Authenticate": 'Digest realm="example.com", nonce="nonce"',
          },
        });
      }
      return signalingMessage({
        subject: "ACK sip:1001@example.com SIP/2.0",
        cseq: "1 ACK",
      });
    });
    const signaling = createSignaling(request);
    const softphone = createSoftphone(signaling);
    const firstSocket = createSocket(4321);
    const secondSocket = createSocket(4322);
    useSocket(firstSocket)
      .mockReturnValueOnce(firstSocket as unknown as dgram.Socket)
      .mockReturnValueOnce(secondSocket as unknown as dgram.Socket);
    await softphone.register();
    const outgoing = await softphone.call("1002");
    const answered = vi.fn();
    outgoing.on("answered", answered);
    const progress = request.mock.calls.at(-1)![0];
    signaling.emit(
      "message",
      signalingMessage({
        callId: outgoing.callId,
        cseq: progress.getHeader("CSeq"),
      }),
    );
    expect(answered).toHaveBeenCalledOnce();
    const inbound = await softphone.answer(
      presentInvite(signaling, invite(sdp(), "other-call")),
    );
    const incoming = vi.fn();
    softphone.on("invite", incoming);
    signaling.send.mockClear();
    firstSocket.send.mockClear();
    secondSocket.send.mockClear();
    signaling.emit("message", invite(sdp("192.0.2.20", 5000), outgoing.callId));
    expect(signaling.send.mock.calls[0][0].statusCode).toBe(200);
    expect(incoming).not.toHaveBeenCalled();
    expect(answered).toHaveBeenCalledOnce();
    outgoing.sendDTMF("5");
    inbound.sendDTMF("6");
    expect(firstSocket.send).toHaveBeenLastCalledWith(
      expect.any(Buffer),
      5000,
      "192.0.2.20",
    );
    expect(secondSocket.send).toHaveBeenLastCalledWith(
      expect.any(Buffer),
      4000,
      "127.0.0.1",
    );
    const unmatched = invite(sdp(), "new-call");
    signaling.emit("message", unmatched);
    expect(incoming).toHaveBeenCalledExactlyOnceWith(unmatched);
    expect(signaling.send.mock.calls.at(-1)![0].statusCode).toBe(100);
    expect(dgram.createSocket).toHaveBeenCalledTimes(2);
    await outgoing.hangup();
    await inbound.hangup();
    softphone.revoke();
  });

  test("creates the shared SDP body", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1234);
    const signaling = createSignaling();
    const softphone = createSoftphone(signaling, { codec: "OPUS/16000" });

    expect(softphone.createSdp(4000, remoteKey)).toBe(
      [
        "v=0",
        "o=- 1234 0 IN IP4 192.0.2.1",
        "s=rc-softphone-ts",
        "c=IN IP4 192.0.2.1",
        "t=0 0",
        "m=audio 4000 RTP/SAVP 109 101",
        "a=rtpmap:109 OPUS/16000",
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-15",
        "a=sendrecv",
        `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${remoteKey}`,
      ].join("\n"),
    );
  });

  test("disposes media before emitting disposed and removes signaling", async () => {
    const fixture = await createAnsweredSession();
    const disposed = vi.fn(() => {
      expect(fixture.session.media.disposed).toBe(true);
      expect(fixture.socket.close).toHaveBeenCalledOnce();
    });
    fixture.session.on("disposed", disposed);

    expect(fixture.session).toBeInstanceOf(EventEmitter);
    expect(fixture.softphone.listenerCount("message")).toBe(2);
    await fixture.session.hangup();
    await fixture.session.hangup();

    expect(fixture.signaling.send.mock.calls[0][0].subject).toMatch(/^BYE /);
    expect(disposed).toHaveBeenCalledOnce();
    expect(fixture.socket.close).toHaveBeenCalledOnce();
    expect(fixture.softphone.listenerCount("message")).toBe(1);
  });

  test("replies to remote BYE before disposal can revoke signaling", async () => {
    const fixture = await createAnsweredSession();
    fixture.request.mockResolvedValue(signalingMessage());
    fixture.signaling.send.mockClear();
    const bye = signalingMessage({
      subject: "BYE sip:1001@example.com SIP/2.0",
      cseq: "42 BYE",
    });
    const disposed = vi.fn(() => {
      expect(fixture.signaling.send).toHaveBeenCalledOnce();
      const reply = fixture.signaling.send.mock.calls[0][0];
      expect(reply.subject).toBe("SIP/2.0 200 OK");
      for (const header of ["Via", "From", "To", "Call-ID", "CSeq"]) {
        expect(reply.getHeader(header)).toBe(bye.getHeader(header));
      }
      expect(fixture.socket.close).toHaveBeenCalledOnce();
      fixture.softphone.revoke();
    });
    fixture.session.on("disposed", disposed);

    fixture.signaling.emit("message", bye);

    expect(disposed).toHaveBeenCalledOnce();
    expect(fixture.session.media.disposed).toBe(true);
    expect(fixture.session.listenerCount("disposed")).toBe(0);
    expect(fixture.softphone.listenerCount("message")).toBe(0);
  });

  test("ignores BYE responses and unrelated messages without ending the call", async () => {
    const fixture = await createAnsweredSession();
    const disposed = vi.fn();
    fixture.session.on("disposed", disposed);
    for (const message of [
      signalingMessage({ cseq: "42 BYE" }),
      signalingMessage({
        subject: "ACK sip:1001@example.com SIP/2.0",
        cseq: "42 ACK",
      }),
      signalingMessage({
        subject: "OPTIONS sip:1001@example.com SIP/2.0",
        cseq: "42 OPTIONS",
      }),
    ]) {
      fixture.signaling.emit("message", message);
    }
    expect(fixture.signaling.send).not.toHaveBeenCalled();
    expect(disposed).not.toHaveBeenCalled();
    expect(fixture.socket.close).not.toHaveBeenCalled();
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test.each(["another-call", ""])(
    "replies 481 for BYE without call context (%s)",
    async (callId) => {
      const fixture = await createAnsweredSession();
      const bye = signalingMessage({
        subject: "BYE sip:1001@example.com SIP/2.0",
        cseq: "42 BYE",
        callId,
      });
      fixture.signaling.emit("message", bye);
      expect(fixture.signaling.send).toHaveBeenCalledOnce();
      const reply = fixture.signaling.send.mock.calls[0][0];
      expect(reply.subject).toBe("SIP/2.0 481 Call/Transaction Does Not Exist");
      for (const header of ["Via", "From", "To", "Call-ID", "CSeq"]) {
        expect(reply.getHeader(header)).toBe(bye.getHeader(header));
      }
      expect(fixture.socket.close).not.toHaveBeenCalled();
      await fixture.session.hangup();
      fixture.softphone.revoke();
    },
  );

  test("releases remote-ended call resources even when its reply send throws", async () => {
    const fixture = await createAnsweredSession();
    const error = new Error("send failed");
    const errors = vi.fn();
    const disposed = vi.fn();
    fixture.softphone.on("signalingError", errors);
    fixture.session.on("disposed", disposed);
    const transfer = expect(fixture.session.transfer("1003")).rejects.toThrow(
      "Call session was disposed",
    );
    fixture.signaling.send.mockImplementationOnce(() => {
      throw error;
    });

    fixture.signaling.emit(
      "message",
      signalingMessage({
        subject: "BYE sip:1001@example.com SIP/2.0",
        cseq: "42 BYE",
      }),
    );

    await transfer;
    expect(errors).toHaveBeenCalledExactlyOnceWith(error);
    expect(disposed).toHaveBeenCalledOnce();
    expect(fixture.socket.close).toHaveBeenCalledOnce();
    expect(fixture.softphone.listenerCount("message")).toBe(1);
    expect(fixture.session.listenerCount("disposed")).toBe(0);
    fixture.softphone.revoke();
  });

  test("recognizes a session owning BYE before the inbound answer receives ACK", async () => {
    let acknowledge!: (message: InboundMessage) => void;
    const request = vi.fn(
      () =>
        new Promise<InboundMessage>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const signaling = createSignaling(request);
    const softphone = createSoftphone(signaling);
    const socket = createSocket();
    useSocket(socket);
    await registerSoftphone(softphone, signaling);
    const answering = softphone.answer(presentInvite(signaling, invite(sdp())));
    signaling.send.mockClear();
    const rejected = expect(answering).rejects.toThrow("disposed");
    await flush();

    signaling.emit(
      "message",
      signalingMessage({
        subject: "BYE sip:1001@example.com SIP/2.0",
        cseq: "42 BYE",
      }),
    );

    expect(signaling.send).toHaveBeenCalledOnce();
    expect(signaling.send.mock.calls[0][0].subject).toBe("SIP/2.0 200 OK");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(softphone.listenerCount("message")).toBe(1);
    acknowledge(
      signalingMessage({
        subject: "ACK sip:1001@example.com SIP/2.0",
        cseq: "1 ACK",
      }),
    );
    await rejected;
    softphone.revoke();
  });

  test("does not dispose when the local hangup request fails", async () => {
    const fixture = await createAnsweredSession();
    fixture.signaling.send.mockImplementationOnce(() => {
      throw new Error("send failed");
    });

    await expect(fixture.session.hangup()).rejects.toThrow("send failed");
    expect(fixture.session.media.disposed).toBe(false);
    expect(fixture.softphone.listenerCount("message")).toBe(2);
  });

  test("keeps the delay after each DTMF character", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    const sendDTMF = vi
      .spyOn(fixture.session, "sendDTMF")
      .mockImplementation(() => {});

    const sending = fixture.session.sendDTMFs("12", 500);
    expect(sendDTMF).toHaveBeenNthCalledWith(1, "1");

    await vi.advanceTimersByTimeAsync(500);
    expect(sendDTMF).toHaveBeenNthCalledWith(2, "2");

    let finished = false;
    void sending.then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await sending;
    expect(finished).toBe(true);
  });

  test("forwards media events through the real call session", async () => {
    const fixture = await createAnsweredSession();
    const remoteSrtp = createRemoteSrtpSession(fixture.session.sdp);
    const raw = vi.fn();
    const audio = vi.fn();
    fixture.session.on("rtpPacket", raw);
    fixture.session.on("audio", audio);

    fixture.socket.emit(
      "message",
      remoteSrtp.encrypt(audioPacket.payload, audioPacket.header),
    );

    expect(raw).toHaveBeenCalledOnce();
    expect(audio).toHaveBeenCalledWith(Buffer.from("audio"));
  });

  test("handles remote BYE from a replacement transport without stopping media", async () => {
    const request = vi.fn(async () =>
      request.mock.calls.length === 1
        ? signalingMessage({
            subject: "ACK sip:1001@example.com SIP/2.0",
            cseq: "1 ACK",
          })
        : signalingMessage(),
    );
    const fixture = await createAnsweredSession({ request });
    const replacement = createSignaling(vi.fn(async () => signalingMessage()));
    const disposed = vi.fn();
    fixture.session.on("disposed", disposed);
    fixture.softphone.on("signalingError", () => {});
    vi.mocked(SipTransport.connect).mockReturnValueOnce(replacement as never);

    fixture.signaling.emit(
      "disconnected",
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    );
    expect(fixture.session.media.disposed).toBe(false);
    await vi.waitFor(() =>
      expect(fixture.softphone.signaling).toBe(replacement),
    );
    expect(fixture.softphone.listenerCount("message")).toBe(2);

    replacement.emit(
      "message",
      signalingMessage({
        subject: "BYE sip:1001@example.com SIP/2.0",
        cseq: "2 BYE",
      }),
    );

    expect(disposed).toHaveBeenCalledOnce();
    expect(fixture.session.media.disposed).toBe(true);
    expect(fixture.softphone.listenerCount("message")).toBe(1);
  });

  test("disposes a pre-existing call after five minutes without recovery", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    const replacement = createSignaling();
    replacement.ready.mockImplementation(() => new Promise<void>(() => {}));
    vi.mocked(SipTransport.connect).mockReturnValueOnce(replacement as never);
    fixture.request.mockResolvedValue(signalingMessage());

    fixture.signaling.emit("disconnected", new Error("disconnected"));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(fixture.session.media.disposed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.session.media.disposed).toBe(true);
    fixture.softphone.revoke();
  });

  test("disposes a call after reconciliation receives a non-2xx response", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    const replacement = createSignaling(
      vi
        .fn()
        .mockResolvedValueOnce(signalingMessage())
        .mockImplementationOnce(async (outbound: OutboundMessage) =>
          signalingMessage({
            subject: "SIP/2.0 503 Service Unavailable",
            callId: fixture.session.callId,
            cseq: outbound.headers.CSeq,
          }),
        ),
    );
    vi.mocked(SipTransport.connect).mockReturnValueOnce(replacement as never);
    fixture.request.mockResolvedValue(signalingMessage());

    fixture.signaling.emit("disconnected", new Error("disconnected"));
    await flush();

    expect(fixture.session.media.disposed).toBe(true);
    expect(replacement.send).toHaveBeenCalledOnce();
    fixture.softphone.revoke();
  });

  test("gives reconciliation 32 seconds after registration succeeds", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    const replacement = createSignaling(
      vi
        .fn(async () => signalingMessage())
        .mockResolvedValueOnce(signalingMessage())
        .mockReturnValueOnce(new Promise<InboundMessage>(() => {})),
    );
    vi.mocked(SipTransport.connect).mockReturnValueOnce(replacement as never);
    fixture.request.mockResolvedValue(signalingMessage());

    fixture.signaling.emit("disconnected", new Error("disconnected"));
    await flush();
    expect(replacement.request).toHaveBeenCalledTimes(2);
    const newSession = (await fixture.softphone.answer(
      presentInvite(replacement, invite(sdp(), "call-after-recovery")),
    )) as InboundCallSession;
    expect(
      replacement.request.mock.calls.filter(([message]) =>
        message.subject.startsWith("INVITE "),
      ),
    ).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(31_999);
    expect(fixture.session.media.disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.session.media.disposed).toBe(true);
    expect(newSession.media.disposed).toBe(false);
    fixture.softphone.revoke();
  });

  test("reconciles affected calls independently with unchanged SDP", async () => {
    vi.useFakeTimers();
    const fixture = await createAnsweredSession();
    const secondSession = (await fixture.softphone.answer(
      presentInvite(fixture.signaling, invite(sdp(), "call-456")),
    )) as InboundCallSession;
    fixture.request.mockResolvedValue(signalingMessage());
    await secondSession.hold();
    const firstSdp = fixture.session.sdp;
    const secondSdp = secondSession.sdp;
    const replacement = createSignaling(
      vi.fn(async (outbound: OutboundMessage) => {
        if (outbound.subject.startsWith("REGISTER ")) {
          return signalingMessage();
        }
        if (outbound.callId === fixture.session.callId) {
          return new Promise<InboundMessage>(() => {});
        }
        return signalingMessage({
          callId: secondSession.callId,
          cseq: outbound.headers.CSeq,
        });
      }),
    );
    vi.mocked(SipTransport.connect).mockReturnValueOnce(replacement as never);

    fixture.signaling.emit("disconnected", new Error("disconnected"));
    await flush();

    const reInvites = replacement.request.mock.calls
      .map(([message]) => message)
      .filter((message) => message.subject.startsWith("INVITE "));
    expect(reInvites).toHaveLength(2);
    expect(
      reInvites.find((message) => message.callId === fixture.session.callId)
        ?.body,
    ).toBe(new RequestMessage("INVITE sip:test SIP/2.0", {}, firstSdp).body);
    expect(
      reInvites.find((message) => message.callId === secondSession.callId)
        ?.body,
    ).toBe(new RequestMessage("INVITE sip:test SIP/2.0", {}, secondSdp).body);
    expect(secondSession.media.disposed).toBe(false);

    await vi.advanceTimersByTimeAsync(32_000);
    expect(fixture.session.media.disposed).toBe(true);
    expect(secondSession.media.disposed).toBe(false);
    fixture.softphone.revoke();
  });

  test("ignores signaling for another call through the Softphone", async () => {
    const fixture = await createAnsweredSession();
    const disposed = vi.fn();
    fixture.session.on("disposed", disposed);

    fixture.softphone.emit(
      "message",
      signalingMessage({
        subject: "BYE sip:1001@example.com SIP/2.0",
        callId: "another-call",
        cseq: "2 BYE",
      }),
    );

    expect(disposed).not.toHaveBeenCalled();
  });

  test("matches transfer NOTIFY by call and rejects overlapping transfers", async () => {
    const fixture = await createAnsweredSession();
    const transfer = fixture.session.transfer("1003");

    await expect(fixture.session.transfer("1004")).rejects.toThrow(
      "A call transfer is already pending",
    );
    expect(fixture.signaling.send.mock.calls[0][0].subject).toMatch(/^REFER /);

    fixture.signaling.emit(
      "message",
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        callId: "another-call",
        cseq: "2 NOTIFY",
        body: "SIP/2.0 200 Transfer completed\r\nContact: <sip:1003@example.com>",
      }),
    );
    expect(fixture.signaling.send).toHaveBeenCalledOnce();

    fixture.signaling.emit(
      "message",
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "2 NOTIFY",
        body: "SIP/2.0 200 Transfer completed\r\nContact: <sip:1003@example.com>",
      }),
    );
    await transfer;

    expect(fixture.signaling.send).toHaveBeenCalledTimes(2);
    expect(fixture.signaling.send.mock.calls[1][0].subject).toBe(
      "SIP/2.0 200 OK",
    );
  });

  test("rejects only the matching final REFER response and permits another transfer", async () => {
    const fixture = await createAnsweredSession();
    const transfer = fixture.session.transfer("1003");
    const rejected = expect(transfer).rejects.toThrow(
      "Transfer failed: SIP/2.0 403 Forbidden",
    );
    const refer = fixture.signaling.send.mock.calls[0][0];
    fixture.signaling.emit(
      "message",
      signalingMessage({
        subject: "SIP/2.0 403 Forbidden",
        cseq: ` \t${refer.cseqNumber}\tREFER `,
      }),
    );
    await rejected;
    expect(fixture.socket.close).not.toHaveBeenCalled();
    const retry = fixture.session.transfer("1004");
    const disposed = expect(retry).rejects.toThrow("Call session was disposed");
    await fixture.session.hangup();
    await disposed;
    fixture.softphone.revoke();
  });

  test.each([
    ["SIP/2.0 202 Accepted", false],
    ["SIP/2.0 486 Busy Here", true],
    ["SIP/2.0 603 Decline\r\nContent-Length: 0", true],
  ])(
    "replies before settling transfer outcome %s and preserves the call",
    async (body, fails) => {
      const fixture = await createAnsweredSession();
      const transfer = fixture.session.transfer("1003");
      const refer = fixture.signaling.send.mock.calls[0][0];
      const notify = signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "928 NOTIFY",
        body,
        headers: { Event: `refer;id=${refer.cseqNumber}` },
      });
      const outcome = transfer.then(
        () => {
          expect(fixture.signaling.send.mock.calls.at(-1)![0].statusCode).toBe(
            200,
          );
          return "success";
        },
        () => {
          expect(fixture.signaling.send.mock.calls.at(-1)![0].statusCode).toBe(
            200,
          );
          return "failure";
        },
      );

      // A valid NOTIFY can arrive before the REFER response.
      fixture.signaling.emit("message", notify);
      expect(await outcome).toBe(fails ? "failure" : "success");
      const reply = fixture.signaling.send.mock.calls.at(-1)![0];
      for (const header of ["Call-ID", "From", "To", "Via", "CSeq"]) {
        expect(reply.getHeader(header)).toBe(notify.getHeader(header));
      }
      expect(reply.getHeader("CSeq")).toBe("928 NOTIFY");
      expect(fixture.socket.close).not.toHaveBeenCalled();
      fixture.session.sendDTMF("1");
      expect(fixture.socket.send).toHaveBeenCalled();
      const retry = fixture.session.transfer("1004");
      const disposed = expect(retry).rejects.toThrow(
        "Call session was disposed",
      );
      await fixture.session.hangup();
      await disposed;
      fixture.softphone.revoke();
    },
  );

  test("keeps transfer pending on progress, acceptance, malformed status and unrelated signaling", async () => {
    const fixture = await createAnsweredSession();
    const transfer = fixture.session.transfer("1003");
    const settled = vi.fn();
    const outcome = transfer.then(settled);
    const refer = fixture.signaling.send.mock.calls[0][0];
    for (const message of [
      signalingMessage({
        subject: "SIP/2.0 100 Trying",
        cseq: refer.getHeader("CSeq"),
      }),
      signalingMessage({
        subject: "SIP/2.0 202 Accepted",
        cseq: refer.getHeader("CSeq"),
      }),
      signalingMessage({
        subject: "SIP/2.0 403 Forbidden",
        cseq: `${refer.cseqNumber} INVITE`,
      }),
      signalingMessage({
        subject: "SIP/2.0 403 Forbidden",
        cseq: `${Number(refer.cseqNumber) + 1} REFER`,
      }),
      signalingMessage({
        subject: "SIP/2.0 403 Forbidden",
        cseq: refer.getHeader("CSeq"),
        callId: "other-call",
      }),
      signalingMessage({
        subject: "REFER sip:1001@example.com SIP/2.0",
        cseq: refer.getHeader("CSeq"),
      }),
      signalingMessage({
        subject: "SIP/2.0 200 OK",
        cseq: "928 NOTIFY",
        body: "SIP/2.0 200 OK",
      }),
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "928 NOTIFY",
        body: "SIP/2.0 200 OK",
        headers: { Event: "presence" },
      }),
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "929 NOTIFY",
        body: "SIP/2.0 200 OK",
        headers: { Event: `refer;id=${Number(refer.cseqNumber) + 1}` },
      }),
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "930 NOTIFY",
        body: "SIP/2.0 180 Ringing",
        headers: { Event: "refer" },
      }),
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "931 NOTIFY",
        body: "not a sipfrag status",
        headers: { Event: "refer" },
      }),
    ]) {
      fixture.signaling.emit("message", message);
      await flush();
      expect(settled).not.toHaveBeenCalled();
    }
    expect(
      fixture.signaling.send.mock.calls
        .slice(1)
        .map(([message]) => [message.statusCode, message.getHeader("CSeq")]),
    ).toEqual([
      [481, "929 NOTIFY"],
      [200, "930 NOTIFY"],
      [200, "931 NOTIFY"],
    ]);
    fixture.signaling.emit(
      "message",
      signalingMessage({
        subject: "NOTIFY sip:1001@example.com SIP/2.0",
        cseq: "932 NOTIFY",
        body: "SIP/2.0 200 Completed",
        headers: { Event: `Refer; id="${refer.cseqNumber}"` },
      }),
    );
    await outcome;
    expect(settled).toHaveBeenCalledOnce();
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test("keeps disposal rejection when an outbound NOTIFY reply callback hangs up", async () => {
    const fixture = await createAnsweredSession();
    const transfer = fixture.session.transfer("1003");
    const rejected = expect(transfer).rejects.toThrow(
      "Call session was disposed",
    );
    fixture.signaling.send.mockImplementationOnce(() => {
      void fixture.session.hangup();
    });
    expect(() =>
      fixture.signaling.emit(
        "message",
        signalingMessage({
          subject: "NOTIFY sip:1001@example.com SIP/2.0",
          cseq: "928 NOTIFY",
          body: "SIP/2.0 200 OK",
          headers: { Event: "refer" },
        }),
      ),
    ).not.toThrow();
    expect(fixture.signaling.send.mock.calls[1][0].statusCode).toBe(200);
    expect(fixture.signaling.send.mock.calls[2][0].method).toBe("BYE");
    await rejected;
    fixture.softphone.revoke();
  });

  test("clears transfer after an immediate send failure", async () => {
    const fixture = await createAnsweredSession();
    fixture.signaling.send.mockImplementationOnce(() => {
      throw new Error("send failed");
    });
    await expect(fixture.session.transfer("1003")).rejects.toThrow(
      "send failed",
    );
    const retry = fixture.session.transfer("1004");
    const disposed = expect(retry).rejects.toThrow("Call session was disposed");
    await fixture.session.hangup();
    await disposed;
    fixture.softphone.revoke();
  });

  test("replies 481 to scoped transfer notifications without a call or pending transfer", async () => {
    const fixture = await createAnsweredSession();
    fixture.request.mockResolvedValue(signalingMessage());
    await fixture.softphone.register();
    fixture.signaling.send.mockClear();
    for (const callId of ["call-123", "unknown-call"]) {
      fixture.signaling.emit(
        "message",
        signalingMessage({
          subject: "NOTIFY sip:1001@example.com SIP/2.0",
          callId,
          cseq: "928 NOTIFY",
          body: "SIP/2.0 200 OK",
          headers: { Event: "refer" },
        }),
      );
      const reply = fixture.signaling.send.mock.calls.at(-1)![0];
      expect(reply.statusCode).toBe(481);
      expect(reply.callId).toBe(callId);
      expect(reply.getHeader("CSeq")).toBe("928 NOTIFY");
    }
    expect(fixture.signaling.send).toHaveBeenCalledTimes(2);
    await fixture.session.hangup();
    fixture.softphone.revoke();
  });

  test("rejects a pending transfer when the call is disposed", async () => {
    const fixture = await createAnsweredSession();
    const transfer = fixture.session.transfer("1003");
    const rejected = expect(transfer).rejects.toThrow(
      "Call session was disposed",
    );

    await fixture.session.hangup();
    await rejected;
  });

  test("sends re-INVITE and ACK for hold and unhold", async () => {
    const request = vi.fn(async (outbound: OutboundMessage) => {
      if (request.mock.calls.length === 1) {
        return signalingMessage({
          subject: "ACK sip:1001@example.com SIP/2.0",
          cseq: "1 ACK",
        });
      }
      return signalingMessage({ cseq: outbound.headers.CSeq });
    });
    const fixture = await createAnsweredSession({ request });

    await fixture.session.hold();
    expect(fixture.session.sdp).toContain("a=sendonly");
    await fixture.session.unhold();
    expect(fixture.session.sdp).toContain("a=sendrecv");

    expect(request.mock.calls[1][0].body).toContain("a=sendonly");
    expect(request.mock.calls[2][0].body).toContain("a=sendrecv");
    expect(fixture.signaling.send).toHaveBeenCalledTimes(2);
    expect(fixture.signaling.send.mock.calls[0][0].subject).toMatch(/^ACK /);
    expect(fixture.signaling.send.mock.calls[1][0].subject).toMatch(/^ACK /);
    expect(fixture.signaling.send.mock.calls[0][0].getHeader("Via")).toMatch(
      /^SIP\/2\.0\/TLS 192\.0\.2\.1:5061;rport;branch=.+;alias$/,
    );
  });

  test("rejects a non-successful final response without changing SDP", async () => {
    const subject = "SIP/2.0 503 Service Unavailable";
    const request = vi.fn(async (outbound: OutboundMessage) => {
      if (request.mock.calls.length === 1) {
        return signalingMessage({
          subject: "ACK sip:1001@example.com SIP/2.0",
          cseq: "1 ACK",
        });
      }
      return signalingMessage({
        subject,
        cseq: outbound.headers.CSeq,
      });
    });
    const fixture = await createAnsweredSession({ request });
    const currentSdp = fixture.session.sdp;

    await expect(fixture.session.hold()).rejects.toThrow(
      `re-INVITE failed: ${subject}`,
    );

    expect(fixture.session.sdp).toBe(currentSdp);
    expect(fixture.signaling.send).toHaveBeenCalledOnce();
    expect(fixture.signaling.send.mock.calls[0][0].subject).toMatch(/^ACK /);
    expect(fixture.signaling.send.mock.calls[0][0].getHeader("Via")).toBe(
      request.mock.calls[1][0].getHeader("Via"),
    );
  });

  test("leaves SDP unchanged when a re-INVITE request fails", async () => {
    const request = vi.fn(async () => {
      if (request.mock.calls.length === 1) {
        return signalingMessage({
          subject: "ACK sip:1001@example.com SIP/2.0",
          cseq: "1 ACK",
        });
      }
      throw new Error("transport failed");
    });
    const fixture = await createAnsweredSession({ request });
    const currentSdp = fixture.session.sdp;

    await expect(fixture.session.hold()).rejects.toThrow("transport failed");

    expect(fixture.session.sdp).toBe(currentSdp);
    expect(fixture.signaling.send).not.toHaveBeenCalled();
  });
});

describe("inbound media setup", () => {
  test.each([
    {
      name: "uses ACK SDP when present",
      inviteSdp: sdp("192.0.2.10", 4000),
      ackSdp: sdp("192.0.2.20", 5000),
      expectedIP: "192.0.2.20",
      expectedPort: 5000,
    },
    {
      name: "falls back to INVITE SDP",
      inviteSdp: sdp("192.0.2.10", 4000),
      ackSdp: "",
      expectedIP: "192.0.2.10",
      expectedPort: 4000,
    },
  ])("$name", async ({ inviteSdp, ackSdp, expectedIP, expectedPort }) => {
    const fixture = await createAnsweredSession({ inviteSdp, ackSdp });

    expect(fixture.socket.send).toHaveBeenCalledWith(
      "hello",
      expectedPort,
      expectedIP,
    );
  });

  test("closes media and signaling listener when inbound setup fails", async () => {
    const signaling = createSignaling(
      vi.fn(async () =>
        signalingMessage({
          subject: "ACK sip:1001@example.com SIP/2.0",
          cseq: "1 ACK",
        }),
      ),
    );
    const softphone = createSoftphone(signaling);
    const socket = createSocket();
    useSocket(socket);

    await registerSoftphone(softphone, signaling);
    await expect(
      softphone.answer(presentInvite(signaling, invite(""))),
    ).rejects.toThrow("negotiated SDP did not contain");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(signaling.listenerCount("message")).toBe(1);
  });
});
