# Softphone SDK

The Softphone SDK places and receives phone calls while carrying their audio and DTMF media.

## Language

**Incoming invitation**:
A pending opportunity to answer or decline an incoming call, ending when it is answered, declined, or canceled. An invitation is not an established call session.

**Call session**:
A live inbound or outbound phone call that owns its per-call SIP policy, coordinates its media transport, and exposes call controls and call-level events.
_Avoid_: Media session

**Hold**:
A call state that isolates peer audio in both directions until unhold restores bidirectional peer audio. RingCentral-generated hold audio may be present but is not part of this SDK behavior contract.

**Media transport**:
The per-call channel that owns the bound UDP and SRTP lifecycle carrying audio and DTMF between the Softphone SDK and the remote peer.
_Avoid_: Media session

**RTP timeline**:
The media transport's schedule of when SDK-generated outbound audio frames and DTMF events are meant to play. Caller-supplied RTP packets carry timestamps set by the caller.

**Local SRTP key**:
Secret key material used to encrypt and authenticate outgoing audio and DTMF for a single call.

**SIP signaling connection**:
The TLS connection carrying registration and call-control messages for one Softphone instance, separately from per-call media.

**Dialog reconciliation**:
An unchanged-SDP re-INVITE that refreshes a pre-existing call session's SIP routing after its signaling connection is replaced.

**Re-INVITE**:
An INVITE associated with an established call session that requests a signaling refresh or media update without creating a new incoming call.

**SIP message**:
A mutable SIP request or response exchanged through the SIP signaling connection.

**Streamer**:
A controller that sends one codec-formatted audio buffer through a call's media transport at the required pace. A call has one streamer at a time, and a paused streamer keeps its place until it finishes or is stopped.
_Avoid_: Player
