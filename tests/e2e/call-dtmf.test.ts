import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, test } from "vitest";

import Softphone, {
  type CallSession,
  type InboundInvite,
  type OutboundCallSession,
  type SoftphoneOptions,
} from "../../src/index.js";
import {
  analyzeTone,
  expectRecognizedTone,
  generateTone,
  minNonSilentSeconds,
} from "./tone.js";

const requiredEnv = (key: string) => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing env var: ${key}`);
  }
  return value;
};

const sipConfigFromPrefix = (prefix: "SIP_A" | "SIP_B"): SoftphoneOptions => ({
  outboundProxy: requiredEnv(`${prefix}_OUTBOUND_PROXY`),
  username: requiredEnv(`${prefix}_USERNAME`),
  password: requiredEnv(`${prefix}_PASSWORD`),
  authorizationId: requiredEnv(`${prefix}_AUTHORIZATION_ID`),
  domain: requiredEnv(`${prefix}_DOMAIN`),
});

const CALLER_SEQUENCE = "12#";
const CALLEE_SEQUENCE = "90*";
const INTER_CHARACTER_DELAY_MS = 500;
const EXCHANGE_DEADLINE_MS = 30_000;

const withinDeadline = async <T>(
  phase: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
) => {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${phase} exceeded its ${timeoutMs} ms deadline`)),
      timeoutMs,
    );
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};

const hangUpBestEffort = async (session: CallSession | undefined) => {
  if (session === undefined) {
    return;
  }
  try {
    await session.hangup();
  } catch {
    return;
  }
};

const onLiveCall = async (
  verify: (
    outbound: OutboundCallSession,
    inbound: CallSession,
  ) => Promise<void>,
) => {
  const callerOptions = sipConfigFromPrefix("SIP_A");
  const calleeOptions = sipConfigFromPrefix("SIP_B");
  const caller = new Softphone(callerOptions);
  const callee = new Softphone(calleeOptions);
  let outboundSession: OutboundCallSession | undefined;
  let inboundSession: CallSession | undefined;
  let callFinished = false;

  try {
    const [inbound, outbound] = await withinDeadline(
      "Softphone registration and call setup",
      EXCHANGE_DEADLINE_MS,
      async (signal) => {
        await Promise.all([caller.register(), callee.register()]);
        signal.throwIfAborted();

        const inboundAnswered = async () => {
          const [invite] = (await once(callee, "invite", { signal })) as [
            InboundInvite,
          ];
          signal.throwIfAborted();
          inboundSession = await callee.answer(invite);
          return inboundSession;
        };
        const outboundAnswered = async () => {
          outboundSession = await caller.call(calleeOptions.username);
          await once(outboundSession, "answered", { signal });
          return outboundSession;
        };
        return Promise.all([inboundAnswered(), outboundAnswered()]);
      },
    );

    // Leave time for the disposal wait and cleanup within the test deadline.
    await withinDeadline("DTMF and audio verification", 45_000, () =>
      verify(outbound, inbound),
    );

    const disposalSignal = AbortSignal.timeout(EXCHANGE_DEADLINE_MS);
    await Promise.all([
      once(outbound, "disposed", { signal: disposalSignal }),
      once(inbound, "disposed", { signal: disposalSignal }),
      outbound.hangup(),
    ]);
    callFinished = true;
  } finally {
    if (!callFinished) {
      await hangUpBestEffort(outboundSession);
      await hangUpBestEffort(inboundSession);
    }
    caller.revoke();
    callee.revoke();
  }
};

describe("E2E call DTMF", () => {
  test("caller and callee exchange simultaneous DTMF in a real call", async () => {
    await onLiveCall(async (outbound, inbound) => {
      let callerReceived = "";
      let calleeReceived = "";
      let callerSequenceReceived = false;
      let calleeSequenceReceived = false;
      const callerSequenceComplete = new Promise<void>((resolve) => {
        outbound.on("dtmf", (char) => {
          callerReceived += char;
          if (callerReceived === CALLEE_SEQUENCE) {
            callerSequenceReceived = true;
            resolve();
          }
        });
      });
      const calleeSequenceComplete = new Promise<void>((resolve) => {
        inbound.on("dtmf", (char) => {
          calleeReceived += char;
          if (calleeReceived === CALLER_SEQUENCE) {
            calleeSequenceReceived = true;
            resolve();
          }
        });
      });

      let callerSendFinished = false;
      let calleeSendFinished = false;
      const exchange = (async () => {
        await Promise.all([
          outbound
            .sendDTMFs(CALLER_SEQUENCE, INTER_CHARACTER_DELAY_MS)
            .then(() => {
              callerSendFinished = true;
            }),
          inbound
            .sendDTMFs(CALLEE_SEQUENCE, INTER_CHARACTER_DELAY_MS)
            .then(() => {
              calleeSendFinished = true;
            }),
        ]);
        await Promise.all([callerSequenceComplete, calleeSequenceComplete]);
        expect(callerReceived).toBe(CALLEE_SEQUENCE);
        expect(calleeReceived).toBe(CALLER_SEQUENCE);
      })();

      let deadlineTimer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(() => {
          reject(
            new Error(
              `simultaneous DTMF exchange did not complete within ${EXCHANGE_DEADLINE_MS} ms (caller send finished: ${callerSendFinished}, callee send finished: ${calleeSendFinished}, caller sequence received: ${callerSequenceReceived}, callee sequence received: ${calleeSequenceReceived}, caller received: "${callerReceived || "none"}" of expected "${CALLEE_SEQUENCE}", callee received: "${calleeReceived || "none"}" of expected "${CALLER_SEQUENCE}")`,
            ),
          );
        }, EXCHANGE_DEADLINE_MS);
      });
      try {
        await Promise.race([exchange, deadline]);
      } finally {
        clearTimeout(deadlineTimer);
      }
    });
  }, 120000);

  test("exchanges DTMF before, during and after playback on a real call", async () => {
    await onLiveCall(async (outbound, inbound) => {
      let receivedAudio: Buffer[] = [];
      inbound.on("audio", (audio) => receivedAudio.push(audio));
      let calleeReceived = "";
      let chunksAtDuringDigit: number | undefined;
      inbound.on("dtmf", (digit) => {
        calleeReceived += digit;
        if (digit === "1") {
          chunksAtDuringDigit = receivedAudio.length;
        }
      });
      const expectDigits = async (digits: string) => {
        await expect
          .poll(() => calleeReceived, { timeout: EXCHANGE_DEADLINE_MS })
          .toBe(digits);
      };

      outbound.sendDTMF("3");
      await expectDigits("3");
      await sleep(250);
      const firstTone = generateTone(440);
      let firstClipFinished = false;
      outbound
        .streamAudio(Buffer.concat([firstTone, firstTone]))
        .once("finished", () => {
          firstClipFinished = true;
        });
      await expect
        .poll(() => analyzeTone(receivedAudio).nonSilentSeconds, {
          timeout: EXCHANGE_DEADLINE_MS,
        })
        .toBeGreaterThan(0);
      expect(firstClipFinished).toBe(false);
      outbound.sendDTMF("1");
      await expectDigits("31");
      expect(chunksAtDuringDigit).toBeGreaterThan(0);
      const chunksBeforeDigit = chunksAtDuringDigit!;
      await expect
        .poll(
          () =>
            analyzeTone(receivedAudio.slice(chunksBeforeDigit))
              .nonSilentSeconds,
          { timeout: EXCHANGE_DEADLINE_MS },
        )
        .toBeGreaterThanOrEqual(minNonSilentSeconds);
      expectRecognizedTone(
        analyzeTone(receivedAudio.slice(chunksBeforeDigit)),
        440,
      );
      await expect
        .poll(() => firstClipFinished, { timeout: EXCHANGE_DEADLINE_MS })
        .toBe(true);
      expectRecognizedTone(analyzeTone(receivedAudio), 440);

      await sleep(500);
      outbound.sendDTMF("#");
      await expectDigits("31#");
      receivedAudio = [];
      let secondClipFinished = false;
      outbound.streamAudio(generateTone(880)).once("finished", () => {
        secondClipFinished = true;
      });
      await expect
        .poll(() => secondClipFinished, { timeout: EXCHANGE_DEADLINE_MS })
        .toBe(true);
      await expect
        .poll(() => analyzeTone(receivedAudio).nonSilentSeconds, {
          timeout: EXCHANGE_DEADLINE_MS,
        })
        .toBeGreaterThanOrEqual(minNonSilentSeconds);
      expectRecognizedTone(analyzeTone(receivedAudio), 880);
      expect(calleeReceived).toBe("31#");
    });
  }, 120000);
});
