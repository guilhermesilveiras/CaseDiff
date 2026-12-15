import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixture, readDocument } from "@casediff/adapters";
import { reportSchema } from "@casediff/contracts";
import { evaluate } from "@casediff/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

it.each(["job-listings", "meeting-notes"])(
  "loads the %s examples without a provider",
  async (id) => {
    const { suite, recordings } = await loadFixture(join("examples", id));
    expect(suite.suiteId).toBe(id);
    expect(suite.cases.length).toBeGreaterThanOrEqual(3);
    expect(recordings.pairs).toHaveLength(suite.cases.length);
  },
);

it("reproduces the published report from the recorded examples", async () => {
  const example = await readDocument("docs/report.example.json");
  expect(reportSchema.parse(example)).toEqual(example);
  const fixture = await loadFixture("examples/job-listings");
  expect(evaluate(fixture, { runId: "example-selected-run", caseIds: ["canada-only"] })).toEqual(
    example,
  );
});

describe("local JSON import", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "casediff-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("includes whitespace in the 512 KiB file limit", async () => {
    const path = join(directory, "suite.json");
    const boundary = "{}".padEnd(512 * 1024);
    await writeFile(path, boundary);
    await expect(readDocument(path)).resolves.toEqual({});
    await writeFile(path, `${boundary} `);
    await expect(readDocument(path)).rejects.toThrow("512 KiB");
  });

  it("rejects malformed JSON and invalid UTF-8", async () => {
    const path = join(directory, "input.json");
    for (const content of ['{"key":', Buffer.from([34, 255, 34])]) {
      await writeFile(path, content);
      await expect(readDocument(path)).rejects.toThrow("UTF-8 JSON");
    }
  });

  it("returns the failing field path for a malformed reference", async () => {
    const { suite, recordings } = await loadFixture("examples/job-listings");
    const cases = suite.cases.map((c) => ({ ...c, expected: { ...c.expected, remote: "yes" } }));
    await writeFile(join(directory, "suite.json"), JSON.stringify({ ...suite, cases }));
    await writeFile(join(directory, "recordings.json"), JSON.stringify(recordings));
    await expect(loadFixture(directory)).rejects.toThrow("suite.cases.0.expected.remote");
  });
});
