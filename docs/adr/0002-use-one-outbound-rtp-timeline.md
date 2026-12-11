---
status: accepted
---

# Use one outbound RTP timeline per call

In [#115](https://github.com/ringcentral/ringcentral-softphone-ts/issues/115), two files played minutes apart appeared adjacent in RTP because the media transport advanced its timestamp only when it sent media. Use one monotonic presentation timeline per call to derive audio send deadlines and RTP timestamps. Allow one streamer at a time because interleaving frames from two files interrupts both clips.

## Implementation plan

1. Anchor the media transport's timeline to a monotonic clock with a random initial RTP timestamp. Schedule each audio frame at its planned presentation time, using the codec's frame duration. On a new start or resume, take the later of the current timeline position and the next available media slot. Mark the first audio packet after an intentional gap. Convert planned times to ticks at the advertised payload clock rates and wrap timestamps to 32 bits when writing RTP headers.
2. Schedule from planned deadlines so callback jitter cannot change the RTP timestamp. If a timer wakes during a frame's slot, send the frame with its planned timestamp. If the entire slot has passed, skip that frame and use the next eligible slot. Advance the RTP sequence number only when sending a packet.
3. Give one streamer exclusive playback ownership, including while paused. Reject a second `streamAudio()` call or a `start()` on another streamer synchronously while the slot is occupied. Release ownership on `stop()`, completion, or media disposal. Release it before emitting `finished` so a listener can start the next clip immediately.
4. Schedule DTMF on the same timeline. Account for idle time before a digit, reserve its 100 ms duration before subsequent media, and retain the existing packet burst with a shared start timestamp for the digit. Handle audio and DTMF clock-rate transitions using the existing SDP mappings. Forward caller-supplied RTP headers through the existing SRTP path and keep them outside SDK timestamp assignment.
5. Update the streaming documentation to explain the synchronous error, how to start the next clip, and how expired frame slots are handled.

## Verification

- Inspect outgoing RTP with a fake monotonic clock for all advertised audio codec configurations. Cover contiguous frames, back-to-back clips, a five-minute idle gap, pause and resume, timer jitter within a slot, expired slots, marker bits, sequence continuity, and timestamp wraparound.
- Exercise playback ownership through the public streamer controls. Cover a second clip during playback or pause, an older streamer attempting to restart, stop and restart, starting a clip from `finished`, and call disposal with a callback pending.
- Check DTMF after idle, consecutive digits, and audio–DTMF–audio transitions for matching and differing clock rates. Confirm every packet for one digit shares its timestamp, its duration is counted once, and caller-supplied RTP retains its headers and leaves the SDK timeline unaffected.
- Run `pnpm run validate` and verify on a live RingCentral call that the second clip is audible after an idle gap and DTMF is received before, during, and after playback.
