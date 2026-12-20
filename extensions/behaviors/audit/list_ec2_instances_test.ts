// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import type {
  DescribeInstancesCommandInput,
  DescribeInstancesCommandOutput,
} from "npm:@aws-sdk/client-ec2@3.1185.0";
import {
  behavior,
  type Ec2Port,
  listInstances,
  toInstance,
} from "./list_ec2_instances.ts";
import { MOCK_INSTANCES } from "./fixtures.ts";

const page = (
  ids: string[],
  next?: string,
): DescribeInstancesCommandOutput => ({
  $metadata: {},
  NextToken: next,
  Reservations: [{
    Instances: ids.map((id) => ({
      InstanceId: id,
      InstanceType: "t3.micro",
      State: { Name: "running" },
      PrivateIpAddress: "10.0.0.1",
      Tags: [{ Key: "env", Value: "prod" }],
    })),
  }],
});

function stubPort(calls: DescribeInstancesCommandInput[]): Ec2Port {
  return {
    describeInstances: (input) => {
      calls.push(input);
      return Promise.resolve(
        input.NextToken ? page(["i-2"]) : page(["i-1"], "tok"),
      );
    },
  };
}

Deno.test("toInstance maps SDK fields and tolerates missing ones", () => {
  const full = toInstance({
    InstanceId: "i-abc",
    InstanceType: "m5.large",
    State: { Name: "running" },
    PrivateIpAddress: "10.0.0.5",
    PublicIpAddress: "1.2.3.4",
    LaunchTime: new Date("2026-01-01T00:00:00Z"),
    Tags: [{ Key: "env", Value: "prod" }, { Key: undefined, Value: "x" }],
  }, "us-east-1");
  assertEquals(full, {
    id: "i-abc",
    region: "us-east-1",
    state: "running",
    type: "m5.large",
    privateIp: "10.0.0.5",
    publicIp: "1.2.3.4",
    ipv6Ips: [],
    privateIps: [],
    tags: { env: "prod" },
    launchTime: "2026-01-01T00:00:00.000Z",
  });
  const bare = toInstance({}, "eu-west-1");
  assertEquals(bare.id, "unknown");
  assertEquals(bare.publicIp, null);
  assertEquals(bare.launchTime, null);
});

Deno.test("toInstance captures IPv6 and secondary private IPs from every ENI", () => {
  const inst = toInstance({
    InstanceId: "i-v6",
    PrivateIpAddress: "10.0.0.5",
    NetworkInterfaces: [
      {
        Ipv6Addresses: [{ Ipv6Address: "2600:1f18::1" }, {}],
        PrivateIpAddresses: [
          { PrivateIpAddress: "10.0.0.5", Primary: true },
          { PrivateIpAddress: "10.0.0.6" },
        ],
      },
      {
        Ipv6Addresses: [{ Ipv6Address: "2600:1f18::2" }],
        PrivateIpAddresses: [{ PrivateIpAddress: "10.0.1.7" }],
      },
    ],
  }, "us-east-1");
  assertEquals(inst.ipv6Ips, ["2600:1f18::1", "2600:1f18::2"]);
  assertEquals(inst.privateIps, ["10.0.0.5", "10.0.0.6", "10.0.1.7"]);
  assertEquals(toInstance({}, "us-east-1").ipv6Ips, []);
});

Deno.test("listInstances paginates every region and records one call per page", async () => {
  const calls: DescribeInstancesCommandInput[] = [];
  const result = await listInstances(
    ["us-east-1", "us-west-2"],
    () => stubPort(calls),
    false,
  );
  assertEquals(result.instances.map((i) => `${i.region}/${i.id}`), [
    "us-east-1/i-1",
    "us-east-1/i-2",
    "us-west-2/i-1",
    "us-west-2/i-2",
  ]);
  assertEquals(calls.length, 4);
  assertEquals(result.usage, {
    apiCalls: { "ec2:DescribeInstances": 4 },
    bytesScanned: 0,
    mocked: false,
  });
});

Deno.test("listInstances wraps AWS errors with region, op and a credentials hint", async () => {
  const failing: Ec2Port = {
    describeInstances: () =>
      Promise.reject(
        Object.assign(new Error("not authorized AKIAABCDEFGHIJKLMNOP"), {
          name: "UnauthorizedOperation",
        }),
      ),
  };
  const err = await assertRejects(() =>
    listInstances(["eu-west-1"], () => failing, false)
  );
  const msg = (err as Error).message;
  assertStringIncludes(msg, "ec2:DescribeInstances failed in eu-west-1");
  assertStringIncludes(msg, "UnauthorizedOperation");
  assertStringIncludes(msg, "AWS_PROFILE");
  assert(!msg.includes("AKIAABCDEFGHIJKLMNOP"));
});

Deno.test("listInstances stops on a repeating page token", async () => {
  const looping: Ec2Port = {
    describeInstances: () => Promise.resolve(page(["i-1"], "same")),
  };
  await assertRejects(
    () => listInstances(["us-east-1"], () => looping, false),
    Error,
    "pagination",
  );
});

Deno.test("list method in mock mode returns fixtures for requested regions only", async () => {
  const { context, getWrittenResources } = createModelTestContext();
  const args = behavior.methods.list.arguments.parse({
    regions: ["us-west-2"],
  });
  await behavior.methods.list.execute(args, context);
  const [written] = getWrittenResources();
  assertEquals(written.specName, "instances");
  assertEquals(written.name, "instances");
  const data = written.data as {
    instances: { region: string }[];
    count: number;
    usage: { mocked: boolean };
  };
  assertEquals(
    data.count,
    MOCK_INSTANCES.filter((i) => i.region === "us-west-2").length,
  );
  assert(data.instances.every((i) => i.region === "us-west-2"));
  assert(data.usage.mocked);
});

Deno.test("list method uses the injected port when SWAMP_MOCK=false", async () => {
  const prev = Deno.env.get("SWAMP_MOCK");
  Deno.env.set("SWAMP_MOCK", "false");
  try {
    const { context, getWrittenResources } = createModelTestContext();
    const calls: DescribeInstancesCommandInput[] = [];
    await behavior.methods.list.execute(
      { regions: ["us-east-1"], _ec2PortFactory: () => stubPort(calls) },
      context,
    );
    const data = getWrittenResources()[0].data as {
      count: number;
      usage: { mocked: boolean };
    };
    assertEquals(data.count, 2);
    assertEquals(data.usage.mocked, false);
  } finally {
    prev === undefined
      ? Deno.env.delete("SWAMP_MOCK")
      : Deno.env.set("SWAMP_MOCK", prev);
  }
});

Deno.test("list arguments reject bad regions, duplicates and credential fields", () => {
  const args = behavior.methods.list.arguments;
  assert(!args.safeParse({ regions: ["US_EAST"] }).success);
  assert(!args.safeParse({ regions: [] }).success);
  assert(
    !args.safeParse({ regions: ["us-east-1"], accessKeyId: "AKIA..." }).success,
  );
  assertEquals(args.parse({}).regions, ["us-east-1", "us-west-2", "eu-west-1"]);
  assertEquals(args.parse({ regions: ["us-east-1", "us-east-1"] }).regions, [
    "us-east-1",
  ]);
});
