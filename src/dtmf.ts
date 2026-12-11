export const phoneChars = [
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "*",
  "#",
] as const;
export type DtmfChar = (typeof phoneChars)[number];

export const duration = 100;
export const ticksPerMillisecond = 8;

const endPayload = 0x00860000 | (duration * ticksPerMillisecond);
const payloads = [
  0x00060000,
  0x000600a0,
  0x00060140,
  endPayload,
  endPayload,
  endPayload,
];

export const charToPayloads = (char: string) => {
  const index = phoneChars.indexOf(char[0] as (typeof phoneChars)[number]);
  if (index === -1) {
    throw new Error("invalid phone char");
  }
  return payloads.map((payload) => {
    const buffer = Buffer.alloc(4);
    buffer.writeIntBE(payload + index * 0x01000000, 0, 4);
    return buffer;
  });
};

export const payloadToChar = (payload: Buffer) => {
  const intBE = payload.readIntBE(0, 4);
  const index = (intBE - 0x00060000) / 0x01000000;
  return phoneChars[index];
};
