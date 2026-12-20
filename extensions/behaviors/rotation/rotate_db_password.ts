/**
 * rotate-db-password: reads the pending secret version inside the method,
 * verifies it against the hashes generate-secret produced, and applies it to
 * the RDS PostgreSQL role with ALTER USER (sent as a SCRAM verifier).
 */
import { z } from "zod";
import { sha256Hex } from "../_shared/redact.ts";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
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
  type Credentials,
  parseCredentials,
  type SecretStore,
} from "./secret_store.ts";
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
  TYPE_PREFIX,
  VersionIdSchema,
} from "./types.ts";

const ArgsSchema = z.object({
  versionId: VersionIdSchema.describe(
    "Pending version id from generate-secret",
  ),
  previousVersionId: VersionIdSchema.describe(
    "Version that was AWSCURRENT before rotation",
  ),
  newHash: Sha256Schema.describe(
    "sha256 of the pending password, from generate-secret",
  ),
  oldHash: Sha256Schema.describe(
    "sha256 of the previous password, from generate-secret",
  ),
  environment: EnvironmentSchema.optional(),
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

const RotationResourceSchema = ResourceBaseSchema.extend({
  secretId: z.string(),
  dbHost: z.string(),
  dbName: z.string(),
  dbUser: z.string(),
  versionId: z.string(),
  oldHash: Sha256Schema,
  newHash: Sha256Schema,
  success: z.boolean(),
  timestamp: z.string(),
});

async function loadVerified(
  store: SecretStore,
  secretId: string,
  versionId: string,
  expectedHash: string,
  label: string,
): Promise<Credentials> {
  const creds = parseCredentials(
    (await store.getValue(secretId, { versionId })).secretString,
  );
  if ((await sha256Hex(creds.password)) !== expectedHash) {
    throw new Error(
      `${label} secret version ${versionId} does not match the expected hash; refusing to rotate`,
    );
  }
  return creds;
}

/** Reads both versions by id, checks hashes and role; returns the new creds. */
async function verifiedPending(
  store: SecretStore,
  g: AdminDbGlobals,
  args: Args,
): Promise<Credentials> {
  await loadVerified(
    store,
    g.secretId,
    args.previousVersionId,
    args.oldHash,
    "previous",
  );
  const next = await loadVerified(
    store,
    g.secretId,
    args.versionId,
    args.newHash,
    "pending",
  );
  if (next.username !== g.dbUser) {
    throw new Error(
      `secret username "${next.username}" does not match configured dbUser "${g.dbUser}"`,
    );
  }
  return next;
}

async function execute(args: Args, ctx: RotationContext<AdminDbGlobals>) {
  const g = ctx.globalArgs;
  assertEnvironment(args.environment, g.environment);
  const store = resolveStore(g, args._deps, adminLogin(g));
  const next = await verifiedPending(store, g, args);
  await resolveDb(args._deps).setPassword(
    dbTarget(g),
    adminLogin(g),
    g.dbUser,
    next.password,
  );
  const usage = recordCall(
    recordCall(emptyUsage(mockEnabled(args._deps)), OP.getValue, 2),
    OP.alterUser,
  );
  const summary = {
    secretId: g.secretId,
    dbHost: g.dbHost,
    dbName: g.dbName,
    dbUser: g.dbUser,
  };
  const timestamp = new Date().toISOString();
  ctx.logger.info(
    "Rotated password for role {dbUser} on {dbHost}/{dbName}",
    summary,
  );
  ctx.onEvent?.({
    type: "rotation.db.rotated",
    ...summary,
    newHash: args.newHash,
  });
  const handle = await ctx.writeResource("rotation", "db-rotation", {
    ...summary,
    versionId: args.versionId,
    oldHash: args.oldHash,
    newHash: args.newHash,
    success: true,
    timestamp,
    usage,
    audit: [
      auditEntry("ROTATE_PASSWORD", "completed", {
        ...summary,
        newHash: args.newHash,
      }),
    ],
  });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/rotate-db-password`,
  version: BEHAVIOR_VERSION,
  description:
    "Apply the AWSPENDING secret to the RDS PostgreSQL role via ALTER USER",
  globalArguments: AdminDbGlobalsSchema,
  resources: {
    rotation: {
      description: "DB password rotation record (hashes + timestamp only)",
      schema: RotationResourceSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    rotate: {
      description: "ALTER USER the app role to the pending secret value",
      arguments: ArgsSchema,
      execute,
    },
  },
};
