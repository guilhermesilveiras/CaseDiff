import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readDocument } from "@casediff/adapters";
import { fixtureSchema, suiteSchema } from "@casediff/contracts";
import { evaluate } from "@casediff/core";

/** @param {string} directory */
export async function readSuite(directory) {
  return suiteSchema.parse(await readDocument(join(directory, "suite.json")));
}

/**
 * Read recorded responses only after all plans for this suite have been frozen.
 * @param {string} directory
 * @param {import("@casediff/contracts").Suite} suite
 */
export async function recordedReference(directory, suite) {
  const recordings = await readDocument(join(directory, "recordings.json"));
  const fixture = fixtureSchema.parse({ suite, recordings });
  return evaluate(fixture, { runId: `fixture-r${suite.revision}` });
}

/**
 * @param {string | undefined} path
 * @param {unknown} data
 * @param {() => void} print
 */
export async function output(path, data, print) {
  if (path !== undefined) {
    const json = `${JSON.stringify(data, null, 2)}\n`;
    if (path === "-") {
      process.stdout.write(json);
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, json, { flag: "wx" });
    console.log(`Report: ${path}`);
  }
  print();
}
