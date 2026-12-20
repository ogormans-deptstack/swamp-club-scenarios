// deno-lint-ignore-file no-import-prefix
/**
 * Real LogsInsightsClient backed by the AWS SDK. Only constructed when
 * SWAMP_MOCK=false; credentials come from the default AWS provider chain.
 */
// Pinned inline (deno.json is shared/owned elsewhere); swamp bundles npm deps.
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  StopQueryCommand,
} from "npm:@aws-sdk/client-cloudwatch-logs@3.1185.0";
import type {
  InsightsQuery,
  InsightsResults,
  LogsInsightsClient,
} from "./logs_query.ts";

/** The one SDK method used; injectable so tests never construct a real client. */
export interface CloudWatchSender {
  send(command: unknown): Promise<unknown>;
}

interface StartOut {
  queryId?: string;
}
interface ResultsOut {
  status?: string;
  results?: { field?: string; value?: string }[][];
  statistics?: { bytesScanned?: number };
}

export function createCloudWatchInsightsClient(
  region: string,
  sdk: CloudWatchSender = new CloudWatchLogsClient({
    region,
  }) as unknown as CloudWatchSender,
): LogsInsightsClient {
  return {
    async startQuery(q: InsightsQuery): Promise<string> {
      const out = (await sdk.send(
        new StartQueryCommand({
          logGroupNames: [...q.logGroupNames],
          startTime: q.startTime,
          endTime: q.endTime,
          queryString: q.queryString,
          limit: q.limit,
        }),
      )) as StartOut;
      if (!out.queryId) throw new Error("StartQuery returned no queryId");
      return out.queryId;
    },
    async getQueryResults(queryId: string): Promise<InsightsResults> {
      const out =
        (await sdk.send(new GetQueryResultsCommand({ queryId }))) as ResultsOut;
      const rows = (out.results ?? []).map((fields) =>
        Object.fromEntries(fields.map((f) => [f.field ?? "", f.value ?? ""]))
      );
      return {
        status: out.status ?? "Unknown",
        rows,
        bytesScanned: Math.round(out.statistics?.bytesScanned ?? 0),
      };
    },
    async stopQuery(queryId: string): Promise<void> {
      await sdk.send(new StopQueryCommand({ queryId }));
    },
  };
}
