/**
 * Usage metering contract. Every behavior that calls a billable API includes a
 * `usage` object in the resource it writes, so the cost-guard post-run meter can
 * read it with context.readModelData / CEL and attribute spend per run.
 */
import { z } from "zod";

export const UsageSchema = z.object({
  /** Billable API calls made, keyed by "service:Operation", e.g. "ce:GetCostAndUsage". */
  apiCalls: z.record(z.string(), z.number().int().nonnegative()),
  /** Bytes scanned by query APIs (CloudWatch Logs Insights etc.). */
  bytesScanned: z.number().int().nonnegative().default(0),
  /** True when the numbers come from mocks rather than real calls. */
  mocked: z.boolean(),
});

export type Usage = z.infer<typeof UsageSchema>;

export function emptyUsage(mocked: boolean): Usage {
  return { apiCalls: {}, bytesScanned: 0, mocked };
}

/** Returns a new Usage with one more call recorded (immutable). */
export function recordCall(usage: Usage, op: string, count = 1): Usage {
  return {
    ...usage,
    apiCalls: { ...usage.apiCalls, [op]: (usage.apiCalls[op] ?? 0) + count },
  };
}

export function recordBytes(usage: Usage, bytes: number): Usage {
  return { ...usage, bytesScanned: usage.bytesScanned + Math.max(0, bytes) };
}

export function mergeUsage(a: Usage, b: Usage): Usage {
  const ops = new Set([...Object.keys(a.apiCalls), ...Object.keys(b.apiCalls)]);
  return {
    apiCalls: Object.fromEntries(
      [...ops].map((op) => [op, (a.apiCalls[op] ?? 0) + (b.apiCalls[op] ?? 0)]),
    ),
    bytesScanned: a.bytesScanned + b.bytesScanned,
    mocked: a.mocked && b.mocked,
  };
}
