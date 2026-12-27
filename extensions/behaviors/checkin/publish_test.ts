import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { emptyUsage } from "../_shared/usage.ts";
import { MOCK_ENDPOINTS } from "./fixtures.ts";
import { behavior, type PutObject } from "./publish.ts";
import { buildCheck } from "./report.ts";
import { SERVICE_NAMES } from "./types.ts";

const TO = "s3://swamp-data-111122223333/context/apis-and-mcp-servers.md";

const check = (mocked: boolean, day: number) => ({
  attributes: buildCheck(
    {
      regions: ["eu-west-1"],
      services: SERVICE_NAMES,
      count: 1,
      endpoints: [MOCK_ENDPOINTS[0]],
      gaps: [],
      fetchedAt: `2026-12-${day}T06:30:00.000Z`,
      usage: emptyUsage(mocked),
    },
    null,
    {
      ownerTag: "Owner",
      purposeTag: "Purpose",
      kindTag: "Kind",
      docsTag: "Docs",
    },
  ) as unknown,
});

async function publish(
  mock: string,
  records: { attributes: unknown }[],
  put: PutObject = () => Promise.resolve(),
  to = TO,
) {
  Deno.env.set("SWAMP_MOCK", mock);
  const written: Record<string, unknown>[] = [];
  try {
    const args = behavior.methods.publish.arguments.parse({ to });
    await behavior.methods.publish.execute({ ...args, _putObject: put }, {
      globalArgs: { reportBehavior: "checkin-report" },
      logger: { info: () => {} },
      readModelData: () => Promise.resolve(records),
      writeResource: (_spec, name, data) => {
        written.push(behavior.resources.published.schema.parse(data));
        return Promise.resolve({ name });
      },
    });
  } finally {
    Deno.env.delete("SWAMP_MOCK");
  }
  return written[0];
}

Deno.test("uploads the real page, never the mock one", async () => {
  const puts: Parameters<PutObject>[0][] = [];
  const result = await publish(
    "false",
    [{ attributes: { old: "format" } }, check(true, 23), check(false, 22)],
    (input) => {
      puts.push(input);
      return Promise.resolve();
    },
  );
  assertEquals(puts.length, 1);
  assertEquals(puts[0].Bucket, "swamp-data-111122223333");
  assertEquals(puts[0].Key, "context/apis-and-mcp-servers.md");
  assertStringIncludes(String(puts[0].Body), "Checked on 22 Dec 2026");
  assertEquals(result.uploaded, true);
  assertEquals(result.totals, {
    found: 1,
    checkedIn: 1,
    notCheckedIn: 0,
    added: 0,
    gone: 0,
    openToAnyone: 0,
  });
  assertEquals(result.usage, {
    ...emptyUsage(false),
    apiCalls: { "s3:PutObject": 1 },
  });
});

Deno.test("mock mode uploads nothing", async () => {
  const result = await publish("true", [check(true, 23)], () => {
    throw new Error("no upload in mock mode");
  });
  assertEquals(result.uploaded, false);
});

Deno.test("a refused upload fails the run and names the place", async () => {
  await assertRejects(
    () =>
      publish(
        "false",
        [check(false, 23)],
        () => Promise.reject(new Error("denied")),
      ),
    Error,
    `s3:PutObject failed in ${TO}`,
  );
});

Deno.test("needs a check, and an S3 address", async () => {
  await assertRejects(
    () => publish("false", [check(true, 23)]),
    Error,
    'No "check" data',
  );
  await assertRejects(
    () => publish("true", [check(true, 23)], undefined, "context.md"),
    Error,
    "must look like s3://",
  );
});
