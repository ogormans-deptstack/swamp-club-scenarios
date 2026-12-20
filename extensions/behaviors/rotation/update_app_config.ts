/**
 * update-app-config: the app reads the AWSCURRENT version of the secret, so
 * "updating app config" means promoting the pending version to AWSCURRENT
 * (Secrets Manager labels the old one AWSPREVIOUS). Idempotent.
 */
import { z } from "zod";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { auditEntry } from "./audit.ts";
import { type InjectedDeps, mockEnabled, resolveStore } from "./deps.ts";
import type { StageMap } from "./secret_store.ts";
import {
  assertEnvironment,
  BEHAVIOR_VERSION,
  EnvironmentSchema,
  OP,
  ResourceBaseSchema,
  type RotationContext,
  type SecretGlobals,
  SecretGlobalsSchema,
  STAGE,
  TYPE_PREFIX,
  VersionIdSchema,
} from "./types.ts";

const ArgsSchema = z.object({
  appName: z.string().min(1).max(128),
  versionId: VersionIdSchema.describe(
    "secretRef: the pending version id to promote",
  ),
  environment: EnvironmentSchema.optional(),
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

export interface StageAction {
  readonly stage: string;
  readonly moveTo?: string;
  readonly removeFrom?: string;
}

const ConfigResourceSchema = ResourceBaseSchema.extend({
  appName: z.string(),
  secretId: z.string(),
  currentVersionId: z.string(),
  previousVersionId: z.string().nullable(),
  actions: z.array(
    z.object({
      stage: z.string(),
      moveTo: z.string().optional(),
      removeFrom: z.string().optional(),
    }),
  ),
  success: z.boolean(),
  timestamp: z.string(),
});

export function holderOf(stages: StageMap, stage: string): string | undefined {
  return Object.keys(stages).find((id) => stages[id].includes(stage));
}

/** Pure plan: which label moves make `versionId` current and clear AWSPENDING. */
export function planPromote(
  stages: StageMap,
  versionId: string,
): readonly StageAction[] {
  const labels = stages[versionId];
  if (!labels) {
    throw new Error(`version ${versionId} does not exist on the secret`);
  }
  const current = holderOf(stages, STAGE.current);
  if (current !== versionId && !labels.includes(STAGE.pending)) {
    throw new Error(
      `version ${versionId} is neither AWSPENDING nor AWSCURRENT; refusing to promote`,
    );
  }
  const promote: StageAction[] = current === versionId
    ? []
    : [{ stage: STAGE.current, moveTo: versionId, removeFrom: current }];
  const clearPending: StageAction[] = labels.includes(STAGE.pending)
    ? [{ stage: STAGE.pending, removeFrom: versionId }]
    : [];
  return [...promote, ...clearPending];
}

async function execute(args: Args, ctx: RotationContext<SecretGlobals>) {
  const g = ctx.globalArgs;
  assertEnvironment(args.environment, g.environment);
  const store = resolveStore(g, args._deps);
  const before = await store.listStages(g.secretId);
  const actions = planPromote(before, args.versionId);
  for (const a of actions) {
    await store.moveStage(g.secretId, a.stage, {
      moveTo: a.moveTo,
      removeFrom: a.removeFrom,
    });
  }
  const previous = holderOf(before, STAGE.current) ?? null;
  const usage = recordCall(
    recordCall(emptyUsage(mockEnabled(args._deps)), OP.describe),
    OP.updateStage,
    actions.length,
  );
  const summary = {
    appName: args.appName,
    secretId: g.secretId,
    currentVersionId: args.versionId,
  };
  ctx.logger.info(
    "Promoted {currentVersionId} to AWSCURRENT for {appName}",
    summary,
  );
  ctx.onEvent?.({
    type: "rotation.config.promoted",
    ...summary,
    actions: actions.length,
  });
  const handle = await ctx.writeResource("config", "app-config", {
    ...summary,
    previousVersionId: previous === args.versionId ? null : previous,
    actions: actions.map((a) => ({ ...a })),
    success: true,
    timestamp: new Date().toISOString(),
    usage,
    audit: [
      auditEntry("PROMOTE_SECRET_VERSION", "completed", {
        ...summary,
        actions: actions.length,
      }),
    ],
  });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/update-app-config`,
  version: BEHAVIOR_VERSION,
  description:
    "Promote the AWSPENDING secret version to AWSCURRENT (what the app reads)",
  globalArguments: SecretGlobalsSchema,
  resources: {
    config: {
      description: "Secret version promotion record",
      schema: ConfigResourceSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    promote: {
      description: "UpdateSecretVersionStage AWSPENDING -> AWSCURRENT",
      arguments: ArgsSchema,
      execute,
    },
  },
};
