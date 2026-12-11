import { expect } from "vitest";

const defaultSampleRate = 16_000;
export const toneSeconds = 1;
export const toneAmplitude = Math.round(0.25 * (2 ** 15 - 1));
export const frequencyTolerance = 0.2;
export const minNonSilentSeconds = 0.5;
const silenceThreshold = 1000;

export const generateTone = (
  frequencyHz: number,
  sampleRate: number = defaultSampleRate,
) => {
  const sampleCount = sampleRate * toneSeconds;
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index++) {
    pcm.writeInt16LE(
      Math.round(
        toneAmplitude *
          Math.sin((2 * Math.PI * frequencyHz * index) / sampleRate),
      ),
      index * 2,
    );
  }
  return pcm;
};

export type ToneAnalysis = {
  medianFrequencyHz: number;
  nonSilentSeconds: number;
};

export const analyzeTone = (
  chunks: Buffer[],
  sampleRate: number = defaultSampleRate,
): ToneAnalysis => {
  const loudFrames: { samples: number; crossings: number }[] = [];
  for (const chunk of chunks) {
    const sampleCount = Math.floor(chunk.length / 2);
    let peak = 0;
    let crossings = 0;
    let previous = 0;
    for (let index = 0; index < sampleCount; index++) {
      const value = chunk.readInt16LE(index * 2);
      peak = Math.max(peak, Math.abs(value));
      if (value > 0 && previous <= 0) {
        crossings += 1;
      }
      previous = value;
    }
    if (sampleCount > 0 && peak > silenceThreshold) {
      loudFrames.push({ samples: sampleCount, crossings });
    }
  }
  const nonSilentSeconds = loudFrames.reduce(
    (total, frame) => total + frame.samples / sampleRate,
    0,
  );
  const estimates = loudFrames
    .map((frame) => frame.crossings / (frame.samples / sampleRate))
    .sort((left, right) => left - right);
  const middle = Math.floor(estimates.length / 2);
  const medianFrequencyHz =
    estimates.length === 0
      ? 0
      : estimates.length % 2 === 1
        ? estimates[middle]
        : (estimates[middle - 1] + estimates[middle]) / 2;
  return { medianFrequencyHz, nonSilentSeconds };
};

export const expectRecognizedTone = (
  analysis: ToneAnalysis,
  expectedHz: number,
  evidence?: string,
) => {
  const message =
    evidence ??
    `expected remote tone ${expectedHz} Hz, observed median ${analysis.medianFrequencyHz.toFixed(1)} Hz over ${Math.round(analysis.nonSilentSeconds * 1000)} ms of non-silent audio`;
  expect(analysis.nonSilentSeconds >= minNonSilentSeconds, message).toBe(true);
  expect(
    Math.abs(analysis.medianFrequencyHz - expectedHz) <=
      expectedHz * frequencyTolerance,
    message,
  ).toBe(true);
};
