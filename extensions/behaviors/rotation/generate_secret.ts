/**
 * generate-secret: creates a random password and stores it as the AWSPENDING
 * version of the Secrets Manager secret. Returns only ids and SHA-256 hashes;
 * the raw value never leaves this function.
 */
import { z } from "zod";
import { sha256Hex } from "../_shared/redact.ts";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { auditEntry } from "./audit.ts";
import { type InjectedDeps, mockEnabled, resolveStore } from "./deps.ts";
import {
  generatePassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "./password.ts";
import {
  parseCredentials,
  safeError,
  serializeCredentials,
} from "./secret_store.ts";
import {
  assertEnvironment,
  BEHAVIOR_VERSION,
  EnvironmentSchema,
  OP,
  ResourceBaseSchema,
  type RotationContext,
  type SecretGlobals,
  SecretGlobalsSchema,
  Sha256Schema,
  STAGE,
  TYPE_PREFIX,
} from "./types.ts";

const ArgsSchema = z.object({
  length: z.number().int().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH)
    .default(32),
  environment: EnvironmentSchema.optional().describe(
    "Workflow's environment; must match the instance",
  ),
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

const SecretResourceSchema = ResourceBaseSchema.extend({
  secretId: z.string(),
  versionId: z.string(),
  previousVersionId: z.string(),
  hash: Sha256Schema,
  previousHash: Sha256Schema,
  length: z.number().int(),
  environment: EnvironmentSchema,
  generatedAt: z.string(),
});

async function execute(args: Args, ctx: RotationContext<SecretGlobals>) {
  const g = ctx.globalArgs;
  assertEnvironment(args.environment, g.environment);
  const store = resolveStore(g, args._deps);
  const password = generatePassword(args.length ?? 32);
  const current = await store.getValue(g.secretId, { stage: STAGE.current });
  const creds = parseCredentials(current.secretString);
  const known = [password, creds.password];
  const put = await store.putPending(
    g.secretId,
    serializeCredentials({ username: creds.username, password }),
    crypto.randomUUID(),
  ).catch((err) => {
    throw safeError(err, "PutSecretValue failed", known);
  });
  const [hash, previousHash] = await Promise.all([
    sha256Hex(password),
    sha256Hex(creds.password),
  ]);
  const usage = recordCall(
    recordCall(emptyUsage(mockEnabled(args._deps)), OP.getValue),
    OP.putValue,
  );
  const summary = {
    secretId: g.secretId,
    versionId: put.versionId,
    previousVersionId: current.versionId,
  };
  ctx.logger.info(
    "Stored new AWSPENDING version {versionId} of {secretId} (sha256 {hash})",
    { ...summary, hash },
  );
  ctx.onEvent?.({ type: "rotation.secret.generated", ...summary, hash });
  const handle = await ctx.writeResource("secret", "pending-version", {
    ...summary,
    hash,
    previousHash,
    length: password.length,
    environment: g.environment,
    generatedAt: new Date().toISOString(),
    usage,
    audit: [
      auditEntry("GENERATE_SECRET", "completed", { ...summary, hash }, known),
    ],
  });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/generate-secret`,
  version: BEHAVIOR_VERSION,
  description:
    "Generate a random DB password and stage it as AWSPENDING in Secrets Manager",
  globalArguments: SecretGlobalsSchema,
  resources: {
    secret: {
      description:
        "Pending secret version ids and SHA-256 hashes (never the value)",
      schema: SecretResourceSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    generate: {
      description:
        "Generate a new secret and store it as the AWSPENDING version",
      arguments: ArgsSchema,
      execute,
    },
  },
};
