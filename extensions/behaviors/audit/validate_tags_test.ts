import { assert, assertEquals, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior, findMissingTags } from "./validate_tags.ts";
import { MOCK_INSTANCES } from "./fixtures.ts";
import type { Instance } from "./types.ts";

const usage = { apiCalls: {}, bytesScanned: 0, mocked: true };
const inventory = (instances: readonly Instance[]) => ({
  regions: ["us-east-1"],
  count: instances.length,
  instances,
  fetchedAt: "2026-12-20T00:00:00.000Z",
  usage,
});

const inst = (
  id: string,
  tags: Record<string, string>,
  state = "running",
): Instance => ({
  id,
  region: "us-east-1",
  state,
  type: "t3.micro",
  privateIp: null,
  publicIp: null,
  tags,
  launchTime: null,
});

Deno.test("findMissingTags reports only non-compliant, non-terminated instances", () => {
  const result = findMissingTags([
    inst("i-ok", { env: "p", owner: "o", "cost-center": "c" }),
    inst("i-some", { env: "p", owner: "  " }),
    inst("i-none", {}),
    inst("i-gone", {}, "terminated"),
  ], ["env", "owner", "cost-center"]);
  assertEquals(Object.keys(result).sort(), ["i-none", "i-some"]);
  assertEquals(result["i-some"].missingTags, ["owner", "cost-center"]);
  assertEquals(result["i-some"].severity, "medium");
  assertEquals(result["i-none"].severity, "high");
});

Deno.test("findMissingTags does not mutate input", () => {
  const input = [inst("i-1", {})];
  const copy = structuredClone(input);
  findMissingTags(input, ["env"]);
  assertEquals(input, copy);
});

Deno.test("validate method reads audit-ec2 data and writes tagReport", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: {
      requiredTags: ["env", "owner", "cost-center"],
      ec2Behavior: "audit-ec2",
    },
  });
  const reads: string[] = [];
  const ctx = {
    ...context,
    readModelData: (name: string, spec?: string) => {
      reads.push(`${name}/${spec}`);
      return Promise.resolve([{ attributes: inventory(MOCK_INSTANCES) }]);
    },
  };
  await behavior.methods.validate.execute({}, ctx);
  assertEquals(reads, ["audit-ec2/instances"]);
  const [w] = getWrittenResources();
  assertEquals(w.specName, "tagReport");
  const data = w.data as {
    checked: number;
    missingTags: Record<string, unknown>;
    usage: { apiCalls: object };
  };
  assertEquals(data.checked, MOCK_INSTANCES.length);
  assertEquals(Object.keys(data.missingTags).sort(), [
    "i-0a1b2c3d4e5f60002",
    "i-0a1b2c3d4e5f60003",
    "i-0a1b2c3d4e5f60005",
  ]);
  assertEquals(data.usage.apiCalls, {});
});

Deno.test("validate method honours a custom requiredTags global argument", async () => {
  const globalArgs = behavior.globalArguments.parse({ requiredTags: ["Name"] });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const ctx = {
    ...context,
    readModelData: () =>
      Promise.resolve([{ attributes: inventory(MOCK_INSTANCES) }]),
  };
  await behavior.methods.validate.execute({}, ctx);
  assertEquals(
    (getWrittenResources()[0].data as { missingTags: object }).missingTags,
    {},
  );
});

Deno.test("validate method fails fast when the inventory is missing or malformed", async () => {
  const globalArgs = behavior.globalArguments.parse({});
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () => behavior.methods.validate.execute({}, context),
    Error,
    "audit-ec2",
  );
  const bad = {
    ...context,
    readModelData: () => Promise.resolve([{ attributes: { nope: 1 } }]),
  };
  await assertRejects(
    () => behavior.methods.validate.execute({}, bad),
    Error,
    "malformed",
  );
});

Deno.test("validate global args default and validate", () => {
  const g = behavior.globalArguments;
  assertEquals(g.parse({}).requiredTags, ["env", "owner", "cost-center"]);
  assert(!g.safeParse({ requiredTags: [] }).success);
});
