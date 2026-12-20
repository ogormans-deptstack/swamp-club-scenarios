/**
 * @swamp-club-scenarios/health/route-alert
 * Routes a severity to the channels in correlation-rules.json
 * severity_escalation, deduplicating per fingerprint against the send history
 * stored in this behavior's own `alert` resource (notification_frequency_ms
 * window) so neither a 5-minute schedule nor severity flapping
 * (CRITICAL -> HIGH -> CRITICAL) can cause an alert storm.
 * Slack: real or mock via _shared/slack.ts. PagerDuty: mock only.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { redactText } from "../_shared/redact.ts";
import { type FetchFn, postSlack } from "../_shared/slack.ts";
import {
  emptyUsage,
  recordCall,
  type Usage,
  UsageSchema,
} from "../_shared/usage.ts";
import {
  createMockPagerDuty,
  decideDedupe,
  type DedupeDecision,
  fingerprintOf,
  formatMessage,
  historyOf,
  type PagerDutyClient,
  PD_SEVERITY,
  pruneHistory,
  type SentHistory,
} from "./alerting.ts";
import {
  ALERT_CHANNELS,
  type AlertChannel,
  SEVERITY_ESCALATION,
} from "./rules.ts";
import {
  BEHAVIOR_VERSION,
  type HealthLogger,
  INSTANCE,
  type Severity,
  SeveritySchema,
  TYPE_PREFIX,
  type WriteResourceFn,
} from "./types.ts";

export const RouteAlertGlobalArgsSchema = z.object({
  slackWebhookUrl: z.string().url().meta({ sensitive: true }).optional()
    .describe(
      "https://hooks.slack.com/... from a vault; absent => Slack is mocked",
    ),
  pagerdutyRoutingKey: z.string().min(1).meta({ sensitive: true }).optional()
    .describe(
      "Events API v2 routing key; PagerDuty is mocked in this scenario",
    ),
  source: z.string().min(1).default("swamp-club-health"),
});
type GlobalArgs = z.infer<typeof RouteAlertGlobalArgsSchema>;

const RouteArgsSchema = z.object({
  severity: SeveritySchema,
  reason: z.string().min(1).max(1_000),
  ruleId: z.string().min(1).max(100).optional(),
  details: z.record(z.string(), z.unknown()).default({}),
});
type RouteArgs = z.input<typeof RouteArgsSchema>;

const DeliverySchema = z.object({
  channel: z.enum(ALERT_CHANNELS),
  ok: z.boolean(),
  mocked: z.boolean(),
  error: z.string().nullable(),
});
type Delivery = z.infer<typeof DeliverySchema>;

export const LastAlertSchema = z.object({
  severity: SeveritySchema,
  reason: z.string(),
  ruleId: z.string().nullable(),
  fingerprint: z.string(),
  attemptedChannels: z.array(z.enum(ALERT_CHANNELS)),
  channels: z.array(z.enum(ALERT_CHANNELS)),
  deliveries: z.array(DeliverySchema),
  message: z.string(),
  suppressed: z.boolean(),
  suppressionReason: z.string().nullable(),
  lastSentAt: z.string().nullable(),
  /** fingerprint -> last delivery time; optional so older stored alerts still parse. */
  sentFingerprints: z.record(z.string(), z.string()).optional(),
  evaluatedAt: z.string(),
  usage: UsageSchema,
});
export type LastAlert = z.infer<typeof LastAlertSchema>;

export interface RouteDeps {
  readonly mock: () => boolean;
  readonly now: () => Date;
  readonly pagerDuty: PagerDutyClient;
  readonly fetchFn?: FetchFn;
}

interface Delivered {
  readonly deliveries: Delivery[];
  readonly usage: Usage;
}

interface AlertInput {
  readonly severity: Severity;
  readonly fingerprint: string;
  readonly message: string;
}

async function deliverOne(
  channel: AlertChannel,
  a: AlertInput,
  g: GlobalArgs,
  deps: RouteDeps,
): Promise<Delivery> {
  const mock = deps.mock();
  if (channel === "slack") {
    const knownSecrets = [g.slackWebhookUrl, g.pagerdutyRoutingKey].filter((
      s,
    ): s is string => !!s);
    const r = await postSlack({
      webhookUrl: g.slackWebhookUrl,
      text: a.message,
      mock,
      knownSecrets,
      fetchFn: deps.fetchFn,
    });
    return { channel, ok: !r.error, mocked: r.mocked, error: r.error ?? null };
  }
  if (channel === "pagerduty") {
    const r = await deps.pagerDuty.enqueue({
      routingKey: g.pagerdutyRoutingKey,
      dedupKey: a.fingerprint,
      severity: PD_SEVERITY[a.severity],
      summary: a.message.split("\n").slice(0, 2).join(" - "),
      source: g.source,
    });
    return {
      channel,
      ok: r.status === "success",
      mocked: r.mocked,
      error: null,
    };
  }
  return {
    channel,
    ok: false,
    mocked: false,
    error: "channel not implemented",
  };
}

const USAGE_OP: Partial<Record<AlertChannel, string>> = {
  slack: "slack:PostMessage",
  pagerduty: "pagerduty:Enqueue",
};

async function deliverAll(
  channels: readonly AlertChannel[],
  a: AlertInput,
  g: GlobalArgs,
  deps: RouteDeps,
): Promise<Delivered> {
  const deliveries = await Promise.all(
    channels.map((c) => deliverOne(c, a, g, deps)),
  );
  const usage = deliveries
    .filter((d) => d.ok && USAGE_OP[d.channel])
    .reduce(
      (u, d) => recordCall(u, USAGE_OP[d.channel] as string),
      emptyUsage(deps.mock()),
    );
  return { deliveries, usage };
}

/** Throw (before any write) when a real channel failed, so the next run retries. */
function assertDelivered(deliveries: readonly Delivery[]): void {
  const failed = deliveries.filter((d) =>
    d.error && d.error !== "channel not implemented"
  );
  if (failed.length > 0) {
    const detail = failed.map((d) => `${d.channel}: ${d.error}`).join("; ");
    throw new Error(`Alert delivery failed: ${detail}`);
  }
}

interface DedupeState {
  readonly decision: DedupeDecision;
  readonly sentFingerprints: SentHistory;
}

/** Dedupes per fingerprint against the stored history (not just the last alert). */
function dedupeState(
  previous: unknown,
  fingerprint: string,
  severity: Severity,
  nowMs: number,
): DedupeState {
  const prev = LastAlertSchema.safeParse(previous);
  const history = historyOf(prev.success ? prev.data : null);
  const decision = decideDedupe(
    { fingerprint, lastSentAt: history[fingerprint] ?? null },
    fingerprint,
    severity,
    nowMs,
  );
  const next = decision.suppress
    ? history
    : { ...history, [fingerprint]: new Date(nowMs).toISOString() };
  return { decision, sentFingerprints: pruneHistory(next, nowMs) };
}

async function route(
  args: RouteArgs,
  g: GlobalArgs,
  previous: unknown,
  deps: RouteDeps,
): Promise<LastAlert> {
  const { severity, reason, ruleId, details } = RouteArgsSchema.parse(args);
  const now = deps.now();
  const fingerprint = fingerprintOf(severity, ruleId ?? reason);
  const { decision, sentFingerprints } = dedupeState(
    previous,
    fingerprint,
    severity,
    now.getTime(),
  );
  const secrets = [g.slackWebhookUrl, g.pagerdutyRoutingKey].filter((
    s,
  ): s is string => !!s);
  const message = redactText(
    formatMessage(severity, reason, ruleId, details),
    secrets,
  );
  const attempted = [...SEVERITY_ESCALATION[severity].alert_channels];
  const { deliveries, usage } = decision.suppress
    ? { deliveries: [], usage: emptyUsage(deps.mock()) }
    : await deliverAll(attempted, { severity, fingerprint, message }, g, deps);
  assertDelivered(deliveries);
  return {
    severity,
    reason,
    ruleId: ruleId ?? null,
    fingerprint,
    attemptedChannels: attempted,
    channels: deliveries.filter((d) => d.ok).map((d) => d.channel),
    deliveries,
    message,
    suppressed: decision.suppress,
    suppressionReason: decision.reason,
    lastSentAt: decision.suppress ? decision.lastSentAt : now.toISOString(),
    sentFingerprints,
    evaluatedAt: now.toISOString(),
    usage,
  };
}

export function createRouteAlertBehavior(overrides: Partial<RouteDeps> = {}) {
  const deps: RouteDeps = {
    mock: () => isMockMode(),
    now: () => new Date(),
    pagerDuty: createMockPagerDuty(),
    ...overrides,
  };
  return {
    type: `${TYPE_PREFIX}/route-alert`,
    version: BEHAVIOR_VERSION,
    globalArguments: RouteAlertGlobalArgsSchema,
    resources: {
      alert: {
        description:
          "Last routed alert (channels, message) and its dedupe state",
        schema: LastAlertSchema,
        lifetime: "30d",
        garbageCollection: 200,
      },
    },
    methods: {
      route: {
        description:
          "Send the alert to the severity's channels unless a duplicate was sent within notification_frequency_ms",
        arguments: RouteArgsSchema,
        execute: async (
          args: RouteArgs,
          context: {
            globalArgs: GlobalArgs;
            logger: HealthLogger;
            writeResource: WriteResourceFn;
            readResource: (
              name: string,
            ) => Promise<Record<string, unknown> | null>;
          },
        ) => {
          const previous = await context.readResource(INSTANCE.lastAlert);
          const result = await route(args, context.globalArgs, previous, deps);
          context.logger.info(
            "Alert {severity}: suppressed={suppressed} channels={channels}",
            {
              severity: result.severity,
              suppressed: result.suppressed,
              channels: result.channels.join(","),
            },
          );
          const handle = await context.writeResource(
            "alert",
            INSTANCE.lastAlert,
            result,
          );
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

export const behavior = createRouteAlertBehavior();
