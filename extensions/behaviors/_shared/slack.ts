/**
 * Minimal Slack poster shared by rotation, health and cost-guard.
 * In mock mode (or with no webhook URL) it records the message instead of sending.
 * The text is always redacted before it leaves the process.
 */
import { redactText } from "./redact.ts";

export interface SlackResult {
  readonly sent: boolean;
  readonly mocked: boolean;
  readonly text: string;
  readonly timestamp: string;
  readonly error?: string;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export async function postSlack(
  opts: {
    readonly webhookUrl?: string;
    readonly text: string;
    readonly mock: boolean;
    readonly knownSecrets?: readonly string[];
    readonly fetchFn?: FetchFn;
  },
): Promise<SlackResult> {
  const text = redactText(opts.text, opts.knownSecrets ?? []);
  const timestamp = new Date().toISOString();
  if (opts.mock || !opts.webhookUrl) {
    return { sent: false, mocked: true, text, timestamp };
  }
  if (!opts.webhookUrl.startsWith("https://hooks.slack.com/")) {
    return {
      sent: false,
      mocked: false,
      text,
      timestamp,
      error: "webhookUrl must be a https://hooks.slack.com/ URL",
    };
  }
  const doFetch = opts.fetchFn ?? fetch;
  try {
    const res = await doFetch(opts.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return {
        sent: false,
        mocked: false,
        text,
        timestamp,
        error: `Slack responded ${res.status}`,
      };
    }
    return { sent: true, mocked: false, text, timestamp };
  } catch (err) {
    return {
      sent: false,
      mocked: false,
      text,
      timestamp,
      error: `Slack request failed: ${(err as Error).message}`,
    };
  }
}
