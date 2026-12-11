import { randomBytes, randomInt } from "node:crypto";
import dgram from "node:dgram";
import EventEmitter, { once } from "node:events";
import { isIPv4 } from "node:net";

import type Codec from "../codec.js";
import * as DTMF from "../dtmf.js";
import { type RtpHeader, type RtpPacket, SrtpSession } from "../rtp/index.js";
import type { DtmfChar, StreamerEventMap } from "../types.js";

const audioFrameDuration = 20;

const isAudioDtmfPayload = (payload: Buffer) =>
  payload.length === 4 &&
  payload[0] < DTMF.phoneChars.length &&
  payload.readUIntBE(1, 3) === 0x8a03c0;

type MediaEventMap = {
  rtpPacket: RtpPacket;
  dtmfPacket: RtpPacket;
  dtmf: DtmfChar;
  audioPacket: RtpPacket;
  audio: Buffer;
};

type EmitMediaEvent = <Event extends keyof MediaEventMap>(
  event: Event,
  value: MediaEventMap[Event],
) => void;

const parseSdp = (sdp: string) => {
  const remoteIP = sdp.match(/c=IN IP4 ([\d.]+)/)?.[1];
  const remotePort = Number(sdp.match(/m=audio (\d+) /)?.[1]);
  const remoteKey = sdp.match(/AES_CM_128_HMAC_SHA1_80 inline:([\w+/]+)/)?.[1];
  if (!remoteIP || !remotePort || !remoteKey) {
    throw new Error(
      "Failed to start media: negotiated SDP did not contain a remote IP, audio port, and SRTP key",
    );
  }
  return { remoteIP, remotePort, remoteKey };
};

const remoteDirections = (sdp: string) => {
  const streams = sdp
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join("\n")
    .split(/(?=^m=)/m);
  const session = streams[0].startsWith("m=") ? "" : streams[0];
  const audio = streams.find((stream) => /^m=audio\s/.test(stream)) ?? "";
  const directionIn = (scope: string) =>
    scope
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line));
  const mediaDirections = directionIn(audio);
  return mediaDirections.length ? mediaDirections : directionIn(session);
};

// Only the existing single audio stream and fixed codec/SRTP format can be updated.
const parseMediaUpdate = (sdp: string, codec: Codec) => {
  const lines = sdp
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const mediaIndex = lines.findIndex((line) => line.startsWith("m="));
  const session = lines.slice(0, mediaIndex);
  const media = lines.slice(mediaIndex);
  const audio = media[0]?.match(
    /^m=audio\s+(\d+)\s+RTP\/SAVP\s+(\d+(?:\s+\d+)*)$/,
  );
  const scoped = (prefix: string) => {
    const local = media.filter((line) => line.startsWith(prefix));
    return local.length
      ? local
      : session.filter((line) => line.startsWith(prefix));
  };
  const connections = scoped("c=");
  const remoteIP = connections[0]?.match(/^c=IN\s+IP4\s+(\S+)$/)?.[1];
  const remotePort = Number(audio?.[1]);
  const mappingsFor = (payloadType: number) =>
    media
      .filter((line) =>
        new RegExp(`^a=rtpmap:${payloadType}(?:\\s|$)`).test(line),
      )
      .map((line) =>
        line.split(/\s+/).slice(1).join(" ").toUpperCase().replace(/\/1$/, ""),
      );
  const mappings = mappingsFor(codec.id);
  const dtmfMappings = mappingsFor(101);
  const crypto = scoped("a=crypto:");
  const remoteKey = crypto[0]?.match(
    /^a=crypto:\d+\s+AES_CM_128_HMAC_SHA1_80\s+inline:([A-Za-z0-9+/]+={0,2})$/,
  )?.[1];
  const directions = remoteDirections(sdp);
  if (
    !audio ||
    media.filter((line) => line.startsWith("m=")).length !== 1 ||
    !audio[2].split(/\s+/).includes(String(codec.id)) ||
    mappings.length > 1 ||
    (mappings.length ? mappings[0] !== codec.name : codec.id !== 0) ||
    dtmfMappings.length > 1 ||
    dtmfMappings.some((mapping) => mapping !== "TELEPHONE-EVENT/8000") ||
    connections.length !== 1 ||
    !remoteIP ||
    !isIPv4(remoteIP) ||
    remoteIP === "0.0.0.0" ||
    remotePort < 1 ||
    remotePort > 65535 ||
    crypto.length !== 1 ||
    !remoteKey ||
    Buffer.from(remoteKey, "base64").length !== 30 ||
    directions.length > 1
  ) {
    throw new Error("Unsupported remote media offer");
  }
  return {
    remoteIP,
    remotePort,
    remoteKey,
    direction: directions[0] ?? "a=sendrecv",
  };
};

export class MediaTransport {
  public readonly localPort: number;
  public readonly localKey = randomBytes(30).toString("base64");

  private socket: dgram.Socket;
  private codec: Codec;
  private encoder: { encode: (pcm: Buffer) => Buffer };
  private decoder: { decode: (audio: Buffer) => Buffer };
  private remoteIP?: string;
  private remotePort?: number;
  private srtpSession?: SrtpSession;
  private sequenceNumber = randomInt(2 ** 16);
  private timestampOrigin = randomInt(2 ** 32);
  private presentationOrigin?: number;
  private ticksPerMillisecond?: number;
  private nextMediaTime?: number;
  private audioMarkerAfter?: number;
  private chainingExpiredAudio = false;
  private ssrc = randomInt(2 ** 32);
  private started = false;
  private remoteDirection = "a=sendrecv";
  private remoteKey?: string;
  private disposedState = false;
  private activeStreamer?: Streamer;

  private constructor(codec: Codec, socket: dgram.Socket, localPort: number) {
    this.codec = codec;
    this.socket = socket;
    this.localPort = localPort;
    this.encoder = codec.createEncoder();
    this.decoder = codec.createDecoder();
  }

  public static async bind(codec: Codec) {
    const socket = dgram.createSocket("udp4");
    try {
      const listening = once(socket, "listening");
      socket.bind(0);
      await listening;
      return new MediaTransport(codec, socket, socket.address().port);
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  public get packetSize() {
    return this.codec.packetSize;
  }

  public get disposed() {
    return this.disposedState;
  }

  public start(sdp: string, emit: EmitMediaEvent) {
    if (this.started) {
      throw new Error("Media transport has already started");
    }
    if (this.disposed) {
      throw new Error("Media transport is disposed");
    }

    try {
      const { remoteIP, remotePort, remoteKey } = parseSdp(sdp);
      const localKeyBuffer = Buffer.from(this.localKey, "base64");
      const remoteKeyBuffer = Buffer.from(remoteKey, "base64");
      this.remoteIP = remoteIP;
      this.remotePort = remotePort;
      this.srtpSession = new SrtpSession(localKeyBuffer, remoteKeyBuffer);
      this.started = true;
      this.remoteDirection = remoteDirections(sdp)[0] ?? "a=sendrecv";
      this.remoteKey = remoteKey;
      this.socket.on("message", (message) => {
        const packet = this.srtpSession!.decrypt(message);
        if (!packet) {
          return;
        }
        emit("rtpPacket", packet);
        if (packet.header.payloadType === 101) {
          emit("dtmfPacket", packet);
          const char = DTMF.payloadToChar(packet.payload);
          if (char) {
            emit("dtmf", char);
          }
        } else if (packet.header.payloadType === this.codec.id) {
          if (isAudioDtmfPayload(packet.payload)) {
            return; // DTMF is handled through RTP payload type 101
          }
          try {
            packet.payload = this.decoder.decode(packet.payload);
            emit("audioPacket", packet);
            emit("audio", packet.payload);
          } catch {
            console.error("Audio packet decode failed", packet);
          }
        }
      });
      this.send("hello");
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  public updateDestination(sdp: string): boolean {
    try {
      if (!this.started || this.disposed) {
        return false;
      }
      const offer = parseMediaUpdate(sdp, this.codec);
      if (
        offer.remoteKey !== this.remoteKey ||
        offer.direction !== this.remoteDirection
      ) {
        return false;
      }
      this.remoteIP = offer.remoteIP;
      this.remotePort = offer.remotePort;
      return true;
    } catch {
      return false;
    }
  }

  public sendDTMF(char: DtmfChar) {
    if (!this.ready()) {
      return;
    }
    const payloads = DTMF.charToPayloads(char);
    const now = performance.now();
    const presentationTime = Math.max(now, this.nextMediaTime ?? now);
    const timestamp = this.timestampAt(
      presentationTime,
      DTMF.ticksPerMillisecond,
    );
    for (const [index, payload] of payloads.entries()) {
      const header: RtpHeader = {
        marker: index === 0,
        payloadType: 101,
        sequenceNumber: this.sequenceNumber,
        timestamp,
        ssrc: this.ssrc,
      };
      this.send(this.srtpSession!.encrypt(payload, header));
      this.sequenceNumber = (this.sequenceNumber + 1) % 65536;
    }
    this.nextMediaTime = presentationTime + DTMF.duration;
    if (this.audioMarkerAfter === presentationTime) {
      this.audioMarkerAfter = this.nextMediaTime;
    }
    this.activeStreamer?.deferAudio(this.nextMediaTime, now);
  }

  public streamAudio(input: Buffer) {
    if (!this.disposed) {
      this.requireStarted();
    }
    const streamer = new Streamer(this, input);
    streamer.start();
    return streamer;
  }

  public claimStreamer(streamer: Streamer) {
    if (this.activeStreamer && this.activeStreamer !== streamer) {
      throw new Error("This call is already streaming audio");
    }
    this.activeStreamer = streamer;
  }

  public releaseStreamer(streamer: Streamer) {
    if (this.activeStreamer === streamer) {
      this.activeStreamer = undefined;
    }
  }

  public sendPacket(packet: RtpPacket) {
    if (this.ready()) {
      this.send(this.srtpSession!.encrypt(packet.payload, packet.header));
    }
  }

  public planAudioStart() {
    const now = performance.now();
    this.presentationOrigin ??= now;
    return {
      presentationTime: Math.max(now, this.nextMediaTime ?? now),
      marker:
        !this.chainingExpiredAudio &&
        this.audioMarkerAfter !== undefined &&
        now > this.audioMarkerAfter,
    };
  }

  public endExpiredAudio(endTime: number) {
    if (this.audioMarkerAfter !== undefined) {
      this.audioMarkerAfter = endTime;
    }
  }

  public chainExpiredAudio(emitFinished: () => void) {
    this.chainingExpiredAudio = true;
    try {
      emitFinished();
    } finally {
      this.chainingExpiredAudio = false;
    }
  }

  private timestampAt(presentationTime: number, ticksPerMillisecond: number) {
    this.presentationOrigin ??= presentationTime;
    this.ticksPerMillisecond ??= ticksPerMillisecond;
    const timestamp =
      this.timestampOrigin +
      (presentationTime - this.presentationOrigin) * this.ticksPerMillisecond;
    if (this.ticksPerMillisecond !== ticksPerMillisecond) {
      // Anchor the new payload clock using the previous rate at the switch.
      this.timestampOrigin = timestamp;
      this.presentationOrigin = presentationTime;
      this.ticksPerMillisecond = ticksPerMillisecond;
    }
    return Math.round(timestamp) >>> 0;
  }

  public sendAudio(
    pcm: Buffer,
    presentationTime = this.nextMediaTime ?? performance.now(),
    marker = false,
  ) {
    if (!this.ready()) {
      return;
    }
    const payload = this.encoder.encode(pcm);
    const timestamp = this.timestampAt(
      presentationTime,
      this.codec.timestampInterval / audioFrameDuration,
    );
    const header: RtpHeader = {
      marker,
      payloadType: this.codec.id,
      sequenceNumber: this.sequenceNumber,
      timestamp,
      ssrc: this.ssrc,
    };
    this.send(this.srtpSession!.encrypt(payload, header));
    this.sequenceNumber = (this.sequenceNumber + 1) % 65536;
    this.nextMediaTime = presentationTime + audioFrameDuration;
    this.audioMarkerAfter = this.nextMediaTime;
  }

  public dispose() {
    if (this.disposed) {
      return false;
    }
    this.disposedState = true;
    this.activeStreamer?.stop();
    this.socket.removeAllListeners();
    this.socket.close();
    return true;
  }

  private requireStarted() {
    if (!this.started) {
      throw new Error("Media transport has not started");
    }
  }

  private ready() {
    if (this.disposed) {
      return false;
    }
    this.requireStarted();
    return true;
  }

  private send(data: string | Buffer) {
    this.socket.send(data, this.remotePort!, this.remoteIP!);
  }
}

export class Streamer extends EventEmitter<StreamerEventMap> {
  public paused = false;
  private media: MediaTransport;
  private buffer: Buffer;
  private originalBuffer: Buffer;
  private pending?: {
    timeout: ReturnType<typeof setTimeout>;
    presentationTime: number;
    marker: boolean;
  };

  public constructor(media: MediaTransport, buffer: Buffer) {
    super();
    this.media = media;
    this.buffer = buffer;
    this.originalBuffer = buffer;
  }

  public start() {
    if (this.media.disposed) {
      return;
    }
    this.media.claimStreamer(this);
    this.cancelTimeout();
    this.buffer = this.originalBuffer;
    this.paused = false;
    this.beginPlayback();
  }

  public stop() {
    this.cancelTimeout();
    this.paused = false;
    this.buffer = Buffer.alloc(0);
    this.media.releaseStreamer(this);
  }

  public pause() {
    if (!this.pending) {
      return;
    }
    this.paused = true;
    this.cancelTimeout();
  }

  public resume() {
    if (!this.paused || this.media.disposed) {
      return;
    }
    this.paused = false;
    this.beginPlayback();
  }

  public get finished() {
    return this.media.disposed || this.buffer.length < this.media.packetSize;
  }

  private cancelTimeout() {
    clearTimeout(this.pending?.timeout);
    this.pending = undefined;
  }

  private beginPlayback() {
    if (this.finished) {
      this.schedulePacket(performance.now());
      return;
    }
    const { presentationTime, marker } = this.media.planAudioStart();
    this.schedulePacket(presentationTime, marker);
  }

  public deferAudio(presentationTime: number, now: number) {
    if (!this.pending || this.finished) {
      return;
    }

    const { presentationTime: pendingTime, marker } = this.pending;
    this.cancelTimeout();
    const expiredFrames = Math.max(
      0,
      Math.floor((now - pendingTime) / audioFrameDuration),
    );
    this.buffer = this.buffer.subarray(expiredFrames * this.media.packetSize);
    if (this.finished) {
      if (!marker) {
        this.media.endExpiredAudio(presentationTime);
      }
      this.schedulePacket(now);
      return;
    }
    this.schedulePacket(presentationTime, marker);
  }

  private schedulePacket(presentationTime: number, marker = false) {
    const delay = Math.ceil(presentationTime - performance.now());
    const timeout = setTimeout(
      () => {
        if (this.pending?.timeout !== timeout) {
          return;
        }
        this.pending = undefined;
        this.sendPacket(presentationTime, marker);
      },
      Math.max(0, delay),
    );
    this.pending = { timeout, presentationTime, marker };
  }

  private finish() {
    this.stop();
    this.emit("finished");
  }

  private sendPacket(presentationTime: number, marker: boolean) {
    if (this.paused || this.media.disposed) {
      return;
    }
    if (this.finished) {
      this.finish();
      return;
    }
    const elapsed = performance.now() - presentationTime;
    if (elapsed < 0) {
      this.schedulePacket(presentationTime, marker);
      return;
    }

    const expiredFrames = Math.max(0, Math.floor(elapsed / audioFrameDuration));
    const packetSize = this.media.packetSize;
    const frameTime = presentationTime + expiredFrames * audioFrameDuration;
    this.buffer = this.buffer.subarray(expiredFrames * packetSize);
    if (this.finished) {
      if (marker) {
        this.finish();
      } else {
        // A synchronous continuation belongs to the same delayed wakeup.
        this.media.chainExpiredAudio(() => this.finish());
      }
      return;
    }

    this.media.sendAudio(
      this.buffer.subarray(0, packetSize),
      frameTime,
      marker,
    );
    this.buffer = this.buffer.subarray(packetSize);
    if (this.media.disposed) {
      return;
    }
    if (this.finished) {
      this.finish();
    } else {
      this.schedulePacket(frameTime + audioFrameDuration);
    }
  }
}
