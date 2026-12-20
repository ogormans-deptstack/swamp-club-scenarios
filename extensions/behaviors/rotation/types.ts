/**
 * Shared schemas, constants and context types for the credential-rotation
 * behaviors. Helper module: it exports no `behavior`, so swamp does not load
 * it as one.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";

export const BEHAVIOR_VERSION = "2026.12.20.1";
export const TYPE_PREFIX = "@swamp-club-scenarios/rotation";

/** Secrets Manager staging labels the rotation moves between versions. */
export const STAGE = {
  current: "AWSCURRENT",
  pending: "AWSPENDING",
  previous: "AWSPREVIOUS",
} as const;

/** Usage-meter operation keys ("service:Operation"). */
export const OP = {
  getValue: "secretsmanager:GetSecretValue",
  putValue: "secretsmanager:PutSecretValue",
  describe: "secretsmanager:DescribeSecret",
  updateStage: "secretsmanager:UpdateSecretVersionStage",
  alterUser: "rds-postgres:AlterUser",
  connect: "rds-postgres:Connect",
  slack: "slack:PostMessage",
} as const;

export const RegionSchema = z.string().regex(
  /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d{1,2}$/,
  "must be an AWS region code such as us-east-1",
);

/** Only secrets under the `swamp/` prefix may be rotated by these behaviors. */
export const SecretIdSchema = z.string().max(512).regex(
  /^swamp\/[A-Za-z0-9/_+=.@-]{1,500}$/,
  "secretId must be a Secrets Manager name under the swamp/ prefix",
);

/** Postgres role / database identifiers we accept (unquoted-identifier rules). */
export const PgIdentSchema = z.string().regex(
  /^[A-Za-z_][A-Za-z0-9_]{0,62}$/,
  "must be a plain Postgres identifier (letters, digits, underscore; max 63)",
);

export const EnvironmentSchema = z.enum([
  "development",
  "staging",
  "production",
]);
export type Environment = z.infer<typeof EnvironmentSchema>;

export const VersionIdSchema = z.string().regex(
  /^[A-Za-z0-9-]{8,64}$/,
  "must be a Secrets Manager version id",
);

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

/** Global arguments shared by every behavior that touches the secret. */
export const SecretGlobalsSchema = z.object({
  region: RegionSchema.default("us-east-1"),
  secretId: SecretIdSchema,
  environment: EnvironmentSchema,
  dbUser: PgIdentSchema.describe("Application DB role whose password rotates"),
});
export type SecretGlobals = z.infer<typeof SecretGlobalsSchema>;

export const SSL_MODES = [
  "verify-full",
  "require",
  "prefer",
  "disable",
] as const;
export type SslMode = (typeof SSL_MODES)[number];

/** Modes that do not verify the server certificate (MITM can relay SCRAM). */
const UNVERIFIED_SSL_MODES: ReadonlySet<SslMode> = new Set([
  "require",
  "prefer",
  "disable",
]);

/** RDS PostgreSQL endpoint fields, without the TLS policy refinement. */
export const DbGlobalsBaseSchema = SecretGlobalsSchema.extend({
  dbHost: z.string().min(1).max(255),
  dbPort: z.number().int().min(1).max(65535).default(5432),
  dbName: PgIdentSchema,
  sslMode: z.enum(SSL_MODES).default("verify-full").describe(
    "verify-full checks the cert chain and hostname; others only allowed in development",
  ),
  sslRootCertPath: z.string().min(1).max(4096).optional().describe(
    "PEM CA bundle for verify-full (RDS: https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem)",
  ),
});

/**
 * Applies the TLS policy: only `development` may use an sslMode that skips
 * certificate verification. Apply after any `.extend()` (zod refuses to
 * extend refined objects).
 */
export function withTlsPolicy<
  S extends z.ZodType<{ sslMode: SslMode; environment: Environment }>,
>(schema: S): S {
  return schema.refine(
    (g) =>
      g.environment === "development" || !UNVERIFIED_SSL_MODES.has(g.sslMode),
    {
      message:
        "sslMode must be verify-full outside development (require/prefer/disable do not verify the server certificate)",
      path: ["sslMode"],
    },
  );
}

/** Adds the RDS PostgreSQL endpoint. */
export const DbGlobalsSchema = withTlsPolicy(DbGlobalsBaseSchema);
export type DbGlobals = z.infer<typeof DbGlobalsSchema>;

/** Adds the privileged role used for ALTER USER. Password comes from a vault. */
export const AdminDbGlobalsSchema = withTlsPolicy(DbGlobalsBaseSchema.extend({
  adminUser: PgIdentSchema,
  adminPassword: z.string().min(1).meta({ sensitive: true }).describe(
    "Set to ${{ vault.get(<vault>, <key>) }}; never a literal",
  ),
}));
export type AdminDbGlobals = z.infer<typeof AdminDbGlobalsSchema>;

export const AuditEntrySchema = z.object({
  timestamp: z.string(),
  action: z.string(),
  status: z.enum(["started", "completed", "failed", "skipped"]),
  details: z.record(z.string(), z.unknown()),
  redacted: z.literal(true),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const ResourceBaseSchema = z.object({
  usage: UsageSchema,
  audit: z.array(AuditEntrySchema),
});

export interface Logger {
  info(msg: string, ...args: unknown[]): void;
  warning(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}

export interface DataHandleLike {
  readonly name: string;
}

/** The subset of swamp's MethodContext these behaviors use. */
export interface RotationContext<G> {
  globalArgs: G;
  logger: Logger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandleLike>;
  onEvent?: (event: { type: string; [key: string]: unknown }) => void;
}

/** Refuses to act when the workflow's environment differs from the instance's. */
export function assertEnvironment(
  requested: string | undefined,
  configured: Environment,
): void {
  if (requested !== undefined && requested !== configured) {
    throw new Error(
      `environment mismatch: workflow requested "${requested}" but this instance targets "${configured}"`,
    );
  }
}
