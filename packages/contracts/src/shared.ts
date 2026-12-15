import { Buffer } from "node:buffer";
import { z } from "zod";

export const limits = {
  importBytes: 512 * 1024,
  inputBytes: 8 * 1024,
  expectedBytes: 8 * 1024,
  outputBytes: 8 * 1024,
  promptBytes: 4 * 1024,
  cases: 50,
  fields: 20,
} as const;

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "Invalid identifier");
export const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const version = {
  formatVersion: z.literal(1),
  suiteId: id,
  revision: z.int().positive(),
};

export function boundedText(maxBytes: number) {
  return z.string().refine((value) => Buffer.byteLength(value) <= maxBytes, {
    message: `Exceeds ${maxBytes} UTF-8 bytes`,
  });
}

export function uniqueKeys(keys: string[]) {
  return new Set(keys).size === keys.length;
}

export const fieldNames = z.array(id).max(limits.fields).refine(uniqueKeys, {
  message: "Duplicate field name",
});
