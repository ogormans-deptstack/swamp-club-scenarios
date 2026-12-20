/**
 * notify-slack: derives the rotation outcome from upstream step statuses and
 * posts a redacted status message via _shared/slack.ts. A Slack failure is
 * recorded and logged but never fails the step (notification only).
 */
import { z } from "zod";
import { postSlack } from "../_shared/slack.ts";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { auditEntry } from "./audit.ts";
import { type InjectedDeps, mockEnabled } from "./deps.ts";
import {
  BEHAVIOR_VERSION,
  EnvironmentSchema,
  OP,
  ResourceBaseSchema,
  type RotationContext,
  TYPE_PREFIX,
} from "./types.ts";

const StatusSchema = z.enum(["success", "failure", "warning", "info"]);
type Status = z.infer<typeof StatusSchema>;
const StepStatusSchema = z.string().max(32).optional().describe(
  "succeeded|failed|skipped|not_run",
);

const GlobalsSchema = z.object({
  environment: EnvironmentSchema,
  appName: z.string().min(1).max(128),
  slackWebhookUrl: z.string().url().optional().meta({ sensitive: true })
    .describe(
      "Set to ${{ vault.get(<vault>, SLACK_WEBHOOK_URL) }}; omit to only record the message",
    ),
});
type Globals = z.infer<typeof GlobalsSchema>;

const ArgsSchema = z.object({
  status: StatusSchema.optional().describe("Override the derived status"),
  message: z.string().min(1).max(4000).optional().describe(
    "Extra context appended to the message",
  ),
  costDecision: z.string().max(32).optional(),
  generateStatus: StepStatusSchema,
  testStatus: StepStatusSchema,
  rollbackStatus: StepStatusSchema,
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

const NotificationResourceSchema = ResourceBaseSchema.extend({
  status: StatusSchema,
  text: z.string(),
  sent: z.boolean(),
  mocked: z.boolean(),
  error: z.string().optional(),
  timestamp: z.string(),
});

export interface Outcome {
  readonly status: Status;
  readonly headline: string;
}

/** Pure decision table from upstream statuses to a Slack status/headline. */
export function deriveOutcome(a: Omit<Args, "_deps">): Outcome {
  if (a.costDecision === "block") {
    return {
      status: "warning",
      headline: "skipped: cost-guard blocked the run",
    };
  }
  if (a.rollbackStatus === "failed") {
    return {
      status: "failure",
      headline:
        "ROLLBACK FAILED - manual intervention required (see rotation runbook)",
    };
  }
  if (a.rollbackStatus === "succeeded") {
    return {
      status: "failure",
      headline: "verification failed; rolled back to previous credentials",
    };
  }
  if (a.testStatus === "succeeded") {
    return { status: "success", headline: "new credentials verified" };
  }
  if (a.generateStatus === "skipped" || a.generateStatus === "not_run") {
    return {
      status: "warning",
      headline: "not started (approval missing or rejected)",
    };
  }
  if (a.testStatus === undefined && a.generateStatus === undefined) {
    return { status: "info", headline: "status update" };
  }
  return { status: "failure", headline: "rotation did not complete" };
}

export function formatMessage(
  env: string,
  app: string,
  outcome: Outcome,
  extra?: string,
): string {
  const head =
    `[${env}] Credential rotation for ${app}: ${outcome.status.toUpperCase()} - ${outcome.headline}`;
  return extra ? `${head}\n${extra}` : head;
}

async function execute(args: Args, ctx: RotationContext<Globals>) {
  const g = ctx.globalArgs;
  const derived = deriveOutcome(args);
  const outcome = { ...derived, status: args.status ?? derived.status };
  const mock = mockEnabled(args._deps);
  const result = await postSlack({
    webhookUrl: g.slackWebhookUrl,
    text: formatMessage(g.environment, g.appName, outcome, args.message),
    mock,
    knownSecrets: g.slackWebhookUrl ? [g.slackWebhookUrl] : [],
    fetchFn: args._deps?.fetchFn,
  });
  if (result.error) {
    ctx.logger.warning("Slack notification not delivered: {error}", {
      error: result.error,
    });
  }
  const usage = result.mocked
    ? emptyUsage(true)
    : recordCall(emptyUsage(false), OP.slack);
  ctx.onEvent?.({
    type: "rotation.notified",
    status: outcome.status,
    sent: result.sent,
  });
  const handle = await ctx.writeResource("notification", "slack-notification", {
    status: outcome.status,
    text: result.text,
    sent: result.sent,
    mocked: result.mocked || mock,
    ...(result.error ? { error: result.error } : {}),
    timestamp: result.timestamp,
    usage,
    audit: [
      auditEntry("SLACK_NOTIFY", result.error ? "failed" : "completed", {
        status: outcome.status,
      }),
    ],
  });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/notify-slack`,
  version: BEHAVIOR_VERSION,
  description: "Post a redacted credential-rotation status message to Slack",
  globalArguments: GlobalsSchema,
  resources: {
    notification: {
      description: "The redacted message and delivery result",
      schema: NotificationResourceSchema,
      lifetime: "30d",
      garbageCollection: 50,
    },
  },
  methods: {
    notify: {
      description:
        "Send the rotation status to Slack (never fails the run on Slack errors)",
      arguments: ArgsSchema,
      execute,
    },
  },
};
