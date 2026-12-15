import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Fixture, fixtureSchema, limits } from "@casediff/contracts";

export async function readDocument(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limits.importBytes) {
    throw new Error(`${path}: expected a regular file up to 512 KiB`);
  }
  const bytes = await readFile(path);
  if (bytes.length > limits.importBytes) {
    throw new Error(`${path}: file exceeds 512 KiB`);
  }
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(json, (key, value: unknown) => {
      if (key === "__proto__") throw new Error("Unsupported property name");
      return value;
    });
  } catch (error) {
    throw new Error(`${path}: expected valid UTF-8 JSON`, { cause: error });
  }
}

export async function loadFixture(directory: string): Promise<Fixture> {
  const [suite, recordings] = await Promise.all([
    readDocument(join(directory, "suite.json")),
    readDocument(join(directory, "recordings.json")),
  ]);
  const parsed = fixtureSchema.safeParse({ suite, recordings });
  if (!parsed.success) {
    const messages = parsed.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error([directory, ...messages].join("\n"));
  }
  return parsed.data;
}
