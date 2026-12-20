// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import type {
  ListHostedZonesCommandOutput,
  ListResourceRecordSetsCommandOutput,
  ResourceRecordSet,
} from "npm:@aws-sdk/client-route-53@3.1185.0";
import {
  behavior,
  listRecords,
  normalizeName,
  type Route53Port,
  toRecord,
} from "./list_dns_records.ts";
import { MOCK_RECORDS } from "./fixtures.ts";

const zonesPage = (marker?: string): ListHostedZonesCommandOutput => ({
  $metadata: {},
  HostedZones: marker
    ? [{
      Id: "/hostedzone/Z2",
      Name: "b.example.",
      CallerReference: "r",
      Config: { PrivateZone: true },
    }]
    : [{ Id: "/hostedzone/Z1", Name: "a.example.", CallerReference: "r" }],
  IsTruncated: !marker,
  NextMarker: marker ? undefined : "m1",
  Marker: marker ?? "",
  MaxItems: 100,
});

const rrPage = (
  name: string,
  truncated: boolean,
): ListResourceRecordSetsCommandOutput => ({
  $metadata: {},
  ResourceRecordSets: [{
    Name: name,
    Type: "A",
    TTL: 60,
    ResourceRecords: [{ Value: "1.2.3.4" }],
  }],
  IsTruncated: truncated,
  NextRecordName: truncated ? "next.a.example." : undefined,
  NextRecordType: truncated ? "A" : undefined,
  MaxItems: 300,
});

function stubPort(rrInputs: unknown[]): Route53Port {
  return {
    listHostedZones: (input) => Promise.resolve(zonesPage(input.Marker)),
    listResourceRecordSets: (input) => {
      rrInputs.push(input);
      return Promise.resolve(
        input.StartRecordName
          ? rrPage("next.a.example.", false)
          : rrPage(`www.${input.HostedZoneId}.`, input.HostedZoneId === "Z1"),
      );
    },
  };
}

Deno.test("normalizeName strips trailing dot and unescapes wildcard", () => {
  assertEquals(normalizeName("\\052.example.com."), "*.example.com");
  assertEquals(normalizeName("Example.COM"), "example.com");
});

Deno.test("toRecord handles plain and alias records", () => {
  const zone = { id: "Z1", name: "a.example", privateZone: false };
  const plain: ResourceRecordSet = {
    Name: "x.a.example.",
    Type: "A",
    TTL: 30,
    ResourceRecords: [{ Value: "1.1.1.1" }],
  };
  assertEquals(toRecord(plain, zone), {
    zoneId: "Z1",
    zoneName: "a.example",
    privateZone: false,
    name: "x.a.example",
    type: "A",
    ttl: 30,
    targets: ["1.1.1.1"],
    alias: false,
  });
  const alias = toRecord({
    Name: "lb.a.example.",
    Type: "A",
    AliasTarget: {
      DNSName: "elb.aws.",
      HostedZoneId: "Z",
      EvaluateTargetHealth: false,
    },
  }, zone);
  assertEquals(alias.alias, true);
  assertEquals(alias.targets, ["elb.aws"]);
  assertEquals(alias.ttl, null);
});

Deno.test("listRecords paginates zones and record sets and counts calls", async () => {
  const rrInputs: unknown[] = [];
  const result = await listRecords(stubPort(rrInputs), undefined, false);
  assertEquals(result.zones.map((z) => z.id), ["Z1", "Z2"]);
  assertEquals(result.zones[1].privateZone, true);
  assertEquals(result.records.map((r) => r.name), [
    "www.z1",
    "next.a.example",
    "www.z2",
  ]);
  assertEquals(rrInputs.length, 3);
  assertEquals(result.usage.apiCalls, {
    "route53:ListHostedZones": 2,
    "route53:ListResourceRecordSets": 3,
  });
});

Deno.test("listRecords filters to requested zones and fails on unknown ones", async () => {
  const result = await listRecords(stubPort([]), ["Z2"], false);
  assertEquals(result.zones.map((z) => z.id), ["Z2"]);
  await assertRejects(
    () => listRecords(stubPort([]), ["ZNOPE"], false),
    Error,
    "ZNOPE",
  );
});

Deno.test("listRecords wraps AWS errors fail-fast", async () => {
  const port: Route53Port = {
    listHostedZones: () =>
      Promise.reject(
        Object.assign(new Error("expired"), { name: "ExpiredTokenException" }),
      ),
    listResourceRecordSets: () => Promise.reject(new Error("unused")),
  };
  const err = await assertRejects(() => listRecords(port, undefined, false));
  assertStringIncludes(
    (err as Error).message,
    "route53:ListHostedZones failed",
  );
  assertStringIncludes((err as Error).message, "AWS_PROFILE");
});

Deno.test("list method in mock mode writes fixture records", async () => {
  const { context, getWrittenResources } = createModelTestContext();
  await behavior.methods.list.execute(
    behavior.methods.list.arguments.parse({}),
    context,
  );
  const [w] = getWrittenResources();
  assertEquals(w.specName, "records");
  const data = w.data as {
    count: number;
    usage: { mocked: boolean; apiCalls: Record<string, number> };
  };
  assertEquals(data.count, MOCK_RECORDS.length);
  assert(data.usage.mocked);
  assertEquals(data.usage.apiCalls["route53:ListResourceRecordSets"], 2);
});

Deno.test("list method mock mode honours hostedZoneIds filter", async () => {
  const { context, getWrittenResources } = createModelTestContext();
  await behavior.methods.list.execute(
    { hostedZoneIds: ["Z0EXAMPLEPRIVATE1"] },
    context,
  );
  const data = getWrittenResources()[0].data as {
    records: { privateZone: boolean }[];
  };
  assert(data.records.length > 0);
  assert(data.records.every((r) => r.privateZone));
});

Deno.test("list method uses injected port when SWAMP_MOCK=false", async () => {
  const prev = Deno.env.get("SWAMP_MOCK");
  Deno.env.set("SWAMP_MOCK", "false");
  try {
    const { context, getWrittenResources } = createModelTestContext();
    await behavior.methods.list.execute(
      { _route53Port: stubPort([]) },
      context,
    );
    assertEquals((getWrittenResources()[0].data as { count: number }).count, 3);
  } finally {
    prev === undefined
      ? Deno.env.delete("SWAMP_MOCK")
      : Deno.env.set("SWAMP_MOCK", prev);
  }
});

Deno.test("list arguments reject credentials and malformed zone ids", () => {
  const args = behavior.methods.list.arguments;
  assert(!args.safeParse({ secretAccessKey: "x" }).success);
  assert(!args.safeParse({ hostedZoneIds: ["not a zone"] }).success);
  assertEquals(
    args.parse({ hostedZoneIds: ["/hostedzone/Z123ABC"] }).hostedZoneIds,
    ["Z123ABC"],
  );
});
