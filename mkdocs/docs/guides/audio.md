# Audio & DTMF

Call sessions emit received audio and can stream a `Buffer` to the remote peer.
The raw buffer format depends on the codec selected when constructing the
`Softphone`.

## Choose a codec

| Codec | Raw input and decoded output | Playback example |
| --- | --- | --- |
| `OPUS/16000` (default) | 16-bit signed little-endian PCM, 16 kHz, mono | `ffplay -autoexit -f s16le -ar 16000 -ac 1 audio.raw` |
| `OPUS/48000/2` | 16-bit signed little-endian PCM, 48 kHz, stereo | `ffplay -autoexit -f s16le -ar 48000 -ac 2 audio.raw` |
| `PCMU/8000` | 8-bit mu-law, 8 kHz, mono | `ffplay -autoexit -f mulaw -ar 8000 -ac 1 audio.raw` |

The SDK accepts and locally processes `OPUS/48000/2` as 16-bit signed
little-endian PCM, 48 kHz, interleaved stereo: every four-byte frame carries
one left sample followed by one right sample. RingCentral-hosted calls
currently downmix independent stereo content, so do not rely on end-to-end
left/right channel separation over a RingCentral call.

Set the codec during construction:

```ts
const softphone = new Softphone({
  // SIP credentials...
  codec: "PCMU/8000",
});
```

## Receive audio

For Opus codecs, the `audio` event provides decoded PCM. For PCMU, it provides
mu-law bytes. The event payload is a `Buffer`.

```ts
import fs from "node:fs";

const output = fs.createWriteStream(`${callSession.callId}.raw`);

callSession.on("audio", (audio) => {
  output.write(audio);
});

callSession.once("disposed", () => output.close());
```

## Stream audio

Pass a complete raw audio buffer in the selected codec's input format.
Streaming starts automatically at the first available audio slot. A `finished`
listener attached immediately after `streamAudio()` also observes short input.

```ts
import fs from "node:fs";

const streamer = callSession.streamAudio(fs.readFileSync("audio.raw"));
streamer.once("finished", () => console.log("Playback finished"));
```

A call allows one streamer at a time. A second `streamAudio()` or a `start()`
on another streamer throws synchronously while the current streamer is playing
or paused. Each call has its own playback slot.

`pause()` keeps both the current position and the playback slot, and `resume()`
continues the paused run. `stop()` ends playback and frees the slot without
emitting `finished`. `start()` restarts the original buffer.

The slot is free when `finished` is emitted, so the listener can start the next
clip:

```ts
const first = callSession.streamAudio(fs.readFileSync("first.raw"));
first.once("finished", () => {
  callSession.streamAudio(fs.readFileSync("second.raw"));
});
```

To replace the current clip immediately, call its `stop()` before calling
`streamAudio()` again. To play sounds simultaneously, mix the PCM in your
application and pass the mixed buffer in the selected codec's input format.

Call these synchronous controls later in response to application state; they
are not a sequence:

```ts
streamer.pause();
streamer.resume();
streamer.stop();
streamer.start(); // restart from the beginning
```

Pause streaming while the call is on hold, then resume after unholding.

Audio stays on the call’s RTP timeline across pauses and gaps between clips.
A frame sent late keeps its planned timestamp while its 20 ms slot is still
open. When the entire slot has passed, the SDK skips the frame so playback can
stay on schedule. The `finished` event covers the whole buffer, including any
frames skipped this way.

## Send DTMF

A digit reserves 100 ms on the call’s RTP timeline. If a clip is playing, it
continues from its next unsent frame after the digit.

DTMF characters are limited to `0-9`, `*`, and `#`. Send one character
immediately:

```ts
callSession.sendDTMF("1");
```

Send a sequence with a delay after each character. The default delay is 500
milliseconds:

```ts
await callSession.sendDTMFs("101#", 500);
```

## Receive DTMF

```ts
callSession.on("dtmf", (digit) => {
  console.log("DTMF:", digit);
});
```

For complete call flows, see the [Demos](../examples.md) page, including the
[meeting example](https://github.com/ringcentral/ringcentral-softphone-ts/blob/main/demos/join-rcv-meeting.ts).
