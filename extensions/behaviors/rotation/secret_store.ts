// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * Narrow port over AWS Secrets Manager, plus the real SDK-backed adapter.
 * The SDK client is only constructed in real mode, so mock mode and tests never
 * touch the network. Credentials come only from the SDK default provider chain.
 */
import * as sdk from "npm:@aws-sdk/client-secrets-manager@3.1185.0";
import { redactText } from "../_shared/redact.ts";

export interface SecretVersionValue {
  readonly versionId: string;
  readonly secretString: string;
}

export interface SecretRef {
  readonly versionId?: string;
  readonly stage?: string;
}

/** versionId -> staging labels */
export type StageMap = Readonly<Record<string, readonly string[]>>;

export interface SecretStore {
  getValue(secretId: string, ref: SecretRef): Promise<SecretVersionValue>;
  putPending(
    secretId: string,
    secretString: string,
    token: string,
  ): Promise<{ versionId: string }>;
  listStages(secretId: string): Promise<StageMap>;
  moveStage(
    secretId: string,
    stage: string,
    opts: { readonly moveTo?: string; readonly removeFrom?: string },
  ): Promise<void>;
}

export interface Credentials {
  readonly username: string;
  readonly password: string;
}

export function serializeCredentials(creds: Credentials): string {
  return JSON.stringify({ username: creds.username, password: creds.password });
}

/** Parses the secret JSON. Errors never echo the secret content. */
export function parseCredentials(secretString: string): Credentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secretString);
  } catch {
    throw new Error("secret value is not JSON (expected {username, password})");
  }
  const obj = parsed as Record<string, unknown> | null;
  if (
    typeof obj?.username !== "string" || typeof obj?.password !== "string" ||
    !obj.password
  ) {
    throw new Error(
      "secret value must be JSON with string username and password",
    );
  }
  return { username: obj.username, password: obj.password };
}

/** Wraps any thrown value into an Error whose message has secrets scrubbed. */
export function safeError(
  err: unknown,
  context: string,
  knownSecrets: readonly string[],
): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(redactText(`${context}: ${msg}`, knownSecrets));
}

/** Minimal shape of the SDK client and command constructors we use. */
export interface SdkClient {
  send(command: unknown): Promise<Record<string, unknown>>;
}
type Ctor = new (input: Record<string, unknown>) => unknown;
export interface SdkCommands {
  readonly GetSecretValueCommand: Ctor;
  readonly PutSecretValueCommand: Ctor;
  readonly DescribeSecretCommand: Ctor;
  readonly UpdateSecretVersionStageCommand: Ctor;
}

function awsGetValue(client: SdkClient, cmd: SdkCommands) {
  return async (
    secretId: string,
    ref: SecretRef,
  ): Promise<SecretVersionValue> => {
    const out = await client.send(
      new cmd.GetSecretValueCommand({
        SecretId: secretId,
        VersionId: ref.versionId,
        VersionStage: ref.stage,
      }),
    );
    if (
      typeof out.SecretString !== "string" || typeof out.VersionId !== "string"
    ) {
      throw new Error(
        `secret ${secretId} has no SecretString for the requested version`,
      );
    }
    return { versionId: out.VersionId, secretString: out.SecretString };
  };
}

export function awsSecretStore(
  client: SdkClient,
  cmd: SdkCommands,
): SecretStore {
  return {
    getValue: awsGetValue(client, cmd),
    async putPending(secretId, secretString, token) {
      const out = await client.send(
        new cmd.PutSecretValueCommand({
          SecretId: secretId,
          ClientRequestToken: token,
          SecretString: secretString,
          VersionStages: ["AWSPENDING"],
        }),
      );
      return { versionId: String(out.VersionId ?? token) };
    },
    async listStages(secretId) {
      const out = await client.send(
        new cmd.DescribeSecretCommand({ SecretId: secretId }),
      );
      return (out.VersionIdsToStages ?? {}) as StageMap;
    },
    async moveStage(secretId, stage, opts) {
      await client.send(
        new cmd.UpdateSecretVersionStageCommand({
          SecretId: secretId,
          VersionStage: stage,
          MoveToVersionId: opts.moveTo,
          RemoveFromVersionId: opts.removeFrom,
        }),
      );
    },
  };
}

/** Real adapter. Not used in mock mode; never accepts AWS keys as input. */
export function loadAwsSecretStore(region: string): SecretStore {
  const client = new sdk.SecretsManagerClient({ region, maxAttempts: 3 });
  return awsSecretStore(
    client as unknown as SdkClient,
    sdk as unknown as SdkCommands,
  );
}
