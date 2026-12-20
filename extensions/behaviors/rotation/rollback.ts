/**
 * rollback: restores the pre-rotation password on the DB and the secret's
 * AWSCURRENT label. Order: DB password first, then labels, so a failed
 * ALTER USER never leaves the secret pointing at a password the DB lacks.
 * Idempotent: it plans from the live stage map and only moves labels that are
 * still wrong; re-applying the old password is harmless.
 */
import { z } from "zod";
import { sha256Hex } from "../_shared/redact.ts";
import { emptyUsage, recordCall, type Usage } from "../_shared/usage.ts";
import { auditEntry } from "./audit.ts";
import {
  adminLogin,
  dbTarget,
  type InjectedDeps,
  mockEnabled,
  resolveDb,
  resolveStore,
} from "./deps.ts";
import {
  parseCredentials,
  type SecretStore,
  type StageMap,
} from "./secret_store.ts";
import { holderOf, type StageAction } from "./update_app_config.ts";
import {
  type AdminDbGlobals,
  AdminDbGlobalsSchema,
  assertEnvironment,
  BEHAVIOR_VERSION,
  EnvironmentSchema,
  OP,
  ResourceBaseSchema,
  type RotationContext,
  Sha256Schema,
  STAGE,
  TYPE_PREFIX,
  VersionIdSchema,
} from "./types.ts";

const ArgsSchema = z.object({
  pendingVersionId: VersionIdSchema.describe(
    "The rotated-to version to back out",
  ),
  previousVersionId: VersionIdSchema.describe(
    "The pre-rotation version to restore",
  ),
  environment: EnvironmentSchema.optional(),
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

const RollbackResourceSchema = ResourceBaseSchema.extend({
  secretId: z.string(),
  dbUser: z.string(),
  restoredVersionId: z.string(),
  restoredHash: Sha256Schema,
  rolledBackVersionId: z.string(),
  actions: z.array(
    z.object({
      stage: z.string(),
      moveTo: z.string().optional(),
      removeFrom: z.string().optional(),
    }),
  ),
  alreadyRolledBack: z.boolean(),
  success: z.boolean(),
  timestamp: z.string(),
});

/** Pure plan: label moves that make `previous` current and clear `pending`. */
export function planRollback(
  stages: StageMap,
  pending: string,
  previous: string,
): readonly StageAction[] {
  if (!stages[previous]) {
    throw new Error(
      `previous version ${previous} no longer exists; manual recovery needed`,
    );
  }
  const current = holderOf(stages, STAGE.current);
  const restore: StageAction[] = current === previous
    ? []
    : [{ stage: STAGE.current, moveTo: previous, removeFrom: current }];
  const clearPending: StageAction[] = stages[pending]?.includes(STAGE.pending)
    ? [{ stage: STAGE.pending, removeFrom: pending }]
    : [];
  return [...restore, ...clearPending];
}

/** Plans the label moves and reads the credentials to restore. No writes. */
async function prepareRollback(
  store: SecretStore,
  secretId: string,
  args: Args,
) {
  const actions = planRollback(
    await store.listStages(secretId),
    args.pendingVersionId,
    args.previousVersionId,
  );
  const version = await store.getValue(secretId, {
    versionId: args.previousVersionId,
  });
  return { actions, restored: parseCredentials(version.secretString) };
}

async function applyStageMoves(
  store: SecretStore,
  secretId: string,
  actions: readonly StageAction[],
): Promise<void> {
  for (const a of actions) {
    await store.moveStage(secretId, a.stage, {
      moveTo: a.moveTo,
      removeFrom: a.removeFrom,
    });
  }
}

function rollbackUsage(mock: boolean, labelMoves: number): Usage {
  const reads = recordCall(
    recordCall(emptyUsage(mock), OP.describe),
    OP.getValue,
  );
  return recordCall(
    recordCall(reads, OP.alterUser),
    OP.updateStage,
    labelMoves,
  );
}

async function execute(args: Args, ctx: RotationContext<AdminDbGlobals>) {
  const g = ctx.globalArgs;
  assertEnvironment(args.environment, g.environment);
  const store = resolveStore(g, args._deps, adminLogin(g));
  const { actions, restored } = await prepareRollback(store, g.secretId, args);
  // DB first: if ALTER USER fails the secret still matches the DB's password.
  await resolveDb(args._deps).setPassword(
    dbTarget(g),
    adminLogin(g),
    g.dbUser,
    restored.password,
  );
  await applyStageMoves(store, g.secretId, actions);
  const usage = rollbackUsage(mockEnabled(args._deps), actions.length);
  const summary = {
    secretId: g.secretId,
    dbUser: g.dbUser,
    restoredVersionId: args.previousVersionId,
  };
  ctx.logger.warning(
    "Rolled back {secretId} to {restoredVersionId} ({count} label moves)",
    {
      ...summary,
      count: actions.length,
    },
  );
  ctx.onEvent?.({
    type: "rotation.rolled_back",
    ...summary,
    actions: actions.length,
  });
  const handle = await ctx.writeResource("rollback", "rollback-result", {
    ...summary,
    restoredHash: await sha256Hex(restored.password),
    rolledBackVersionId: args.pendingVersionId,
    actions: actions.map((a) => ({ ...a })),
    alreadyRolledBack: actions.length === 0,
    success: true,
    timestamp: new Date().toISOString(),
    usage,
    audit: [
      auditEntry("ROLLBACK_EXECUTED", "completed", {
        ...summary,
        actions: actions.length,
      }),
    ],
  });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/rollback`,
  version: BEHAVIOR_VERSION,
  description:
    "Restore the pre-rotation password on RDS and AWSCURRENT on the secret (idempotent)",
  globalArguments: AdminDbGlobalsSchema,
  resources: {
    rollback: {
      description: "Rollback record (version ids, hashes, label moves)",
      schema: RollbackResourceSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    rollback: {
      description:
        "Restore AWSPREVIOUS credentials on the DB and the secret's AWSCURRENT label",
      arguments: ArgsSchema,
      execute,
    },
  },
};
