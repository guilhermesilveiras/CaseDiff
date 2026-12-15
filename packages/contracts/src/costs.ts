import { z } from "zod";
import { id, limits, version } from "./shared.js";

// Amounts include both sides of a case. A known free pair and an unknown cost differ.
export const costsSchema = z.strictObject({
  ...version,
  runId: id,
  source: z.enum(["SIMULATED", "ESTIMATED"]),
  pairMicrosUsd: z.record(
    id,
    z
      .int()
      .min(0)
      .max(Math.floor(Number.MAX_SAFE_INTEGER / limits.cases))
      .nullable(),
  ),
});
export type Costs = z.infer<typeof costsSchema>;
