/** Context typing, global-argument schemas and I/O helpers shared by both behaviors. */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { type FetchFn, postSlack, type SlackResult } from "../_shared/slack.ts";
import { type CostLimits, loadCostLimits, type ReadText } from "./config.ts";

export const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const ConfigPath = z.string().default("config/cost-limits.yaml").refine(
  (p) => !p.startsWith("/") && !p.split(/[\\/]/).includes(".."),
  "configPath must be relative to the repo root and must not contain '..'",
);
export const Region = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d+$/).default(
  "us-east-1",
);
export const SlackWebhook = z.url().startsWith("https://hooks.slack.com/")
  .optional();

export interface Logger {
  info(msg: string, ...args: unknown[]): void;
  warning(msg: string, ...args: unknown[]): void;
}

export interface DataRecord {
  readonly name: string;
  readonly version: number;
  readonly specName?: string;
  readonly dataType?: string;
  readonly attributes: Record<string, unknown>;
}

export interface MethodContext<G> {
  readonly repoDir: string;
  readonly globalArgs: G;
  readonly logger: Logger;
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<{ name: string }>;
  readResource(
    name: string,
    version?: number,
  ): Promise<Record<string, unknown> | null>;
  readModelData?(modelName: string, specName?: string): Promise<DataRecord[]>;
}

/** Test seams. Never settable from a workflow: swamp validates args with zod first. */
export interface BaseDeps {
  readonly now: () => Date;
  readonly mock: boolean;
  readonly readText: ReadText;
  readonly fetchFn?: FetchFn;
}

export function baseDeps(over: Partial<BaseDeps> | undefined): BaseDeps {
  return {
    now: over?.now ?? (() => new Date()),
    mock: over?.mock ?? isMockMode(),
    readText: over?.readText ?? Deno.readTextFile,
    fetchFn: over?.fetchFn,
  };
}

export function loadConfig(
  ctx: MethodContext<{ configPath: string }>,
  deps: BaseDeps,
): Promise<CostLimits> {
  return loadCostLimits(
    `${ctx.repoDir}/${ctx.globalArgs.configPath}`,
    deps.readText,
  );
}

export function readRecords(
  ctx: MethodContext<unknown>,
  behavior: string,
  spec?: string,
): Promise<DataRecord[]> {
  if (!ctx.readModelData) {
    throw new Error(
      "context.readModelData is unavailable; cannot read behavior data",
    );
  }
  return ctx.readModelData(behavior, spec);
}

export async function notify(
  text: string,
  webhookUrl: string | undefined,
  deps: BaseDeps,
): Promise<SlackResult> {
  return await postSlack({
    webhookUrl,
    text,
    mock: deps.mock,
    knownSecrets: webhookUrl ? [webhookUrl] : [],
    fetchFn: deps.fetchFn,
  });
}
