import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadFixture } from "@casediff/adapters";

const paths = process.argv.slice(2);
if (!paths.length) {
  const examples = await readdir("examples", { withFileTypes: true });
  for (const entry of examples) {
    if (entry.isDirectory()) paths.push(join("examples", entry.name));
  }
}
if (!paths.length) throw new Error("No example directories found");

for (const path of paths) {
  try {
    const { suite, recordings } = await loadFixture(path);
    console.log(
      `OK  ${suite.name} (r${suite.revision}) · ${suite.cases.length} cases · ${recordings.pairs.length} A/B pairs`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
