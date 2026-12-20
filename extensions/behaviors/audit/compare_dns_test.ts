import { assertEquals, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior, compareDns } from "./compare_dns.ts";
import { MOCK_INSTANCES, MOCK_RECORDS, MOCK_ZONES } from "./fixtures.ts";

const usage = { apiCalls: {}, bytesScanned: 0, mocked: true };
const at = "2026-12-20T00:00:00.000Z";
const ec2Data = {
  regions: ["us-east-1"],
  count: MOCK_INSTANCES.length,
  instances: MOCK_INSTANCES,
  fetchedAt: at,
  usage,
};
const dnsData = {
  zones: MOCK_ZONES,
  count: MOCK_RECORDS.length,
  records: MOCK_RECORDS,
  fetchedAt: at,
  usage,
};

Deno.test("compareDns finds dangling records and public instances without DNS", () => {
  const orphaned = compareDns(MOCK_INSTANCES, MOCK_RECORDS);
  const byKind = (k: string) =>
    orphaned.filter((o) => o.kind === k).map((o) => o.resourceId).sort();
  assertEquals(byKind("dns-without-instance"), [
    "legacy-app.swampclub.example",
    "old-db.swampclub.internal",
  ]);
  assertEquals(byKind("instance-without-dns"), ["i-0a1b2c3d4e5f60002"]);
});

Deno.test("compareDns ignores alias, non-IP and terminated-instance matches", () => {
  const terminated = { ...MOCK_INSTANCES[0], state: "terminated" };
  const orphaned = compareDns(
    [terminated],
    MOCK_RECORDS.filter((r) =>
      r.name.startsWith("web-prod") || r.alias || r.type === "CNAME"
    ),
  );
  assertEquals(orphaned.map((o) => o.resourceId), [
    "web-prod-01.swampclub.example",
    "web-prod-01.swampclub.example",
  ]);
  assertEquals(orphaned.map((o) => o.details.targets), [
    ["54.89.123.45"],
    ["2600:1f18:4e2:a100::50"],
  ]);
});

Deno.test("compareDns treats a record pointing at a private IP as owned", () => {
  const inst = { ...MOCK_INSTANCES[0], publicIp: "9.9.9.9" };
  const rec = { ...MOCK_RECORDS[1], targets: [inst.privateIp as string] };
  assertEquals(compareDns([inst], [rec]), []);
});

Deno.test("compareDns treats an AAAA record pointing at a live instance IPv6 as owned", () => {
  const inst = { ...MOCK_INSTANCES[0], ipv6Ips: ["2600:1f18:abc::10"] };
  const rec = {
    ...MOCK_RECORDS[1],
    name: "web-prod-01-v6.swampclub.example",
    type: "AAAA",
    targets: ["2600:1f18:abc::10"],
  };
  assertEquals(compareDns([inst], [rec, MOCK_RECORDS[1]]), []);
});

Deno.test("compareDns treats a record pointing at a secondary private IP as owned", () => {
  const inst = { ...MOCK_INSTANCES[2], privateIps: ["10.0.2.10", "10.0.2.11"] };
  const batch = MOCK_RECORDS.find((r) => r.name.startsWith("batch."));
  const rec = { ...batch!, targets: ["10.0.2.11"] };
  assertEquals(compareDns([inst], [rec]), []);
});

Deno.test("compareDns accepts stored instances without the optional IP arrays", () => {
  const { ipv6Ips: _v6, privateIps: _p, ...legacy } = {
    ...MOCK_INSTANCES[0],
    ipv6Ips: [],
    privateIps: [],
  };
  assertEquals(compareDns([legacy], [MOCK_RECORDS[1]]), []);
});

Deno.test("mock fixtures include an AAAA record owned by an instance IPv6", () => {
  const aaaa = MOCK_RECORDS.filter((r) => r.type === "AAAA");
  assertEquals(aaaa.length > 0, true);
  const orphaned = compareDns(MOCK_INSTANCES, aaaa);
  assertEquals(orphaned.filter((o) => o.kind === "dns-without-instance"), []);
});

Deno.test("compare method reads both behaviors and writes comparison", async () => {
  const globalArgs = behavior.globalArguments.parse({});
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const reads: string[] = [];
  const ctx = {
    ...context,
    readModelData: (name: string, spec?: string) => {
      reads.push(`${name}/${spec}`);
      return Promise.resolve([{
        attributes: spec === "instances" ? ec2Data : dnsData,
      }]);
    },
  };
  await behavior.methods.compare.execute({}, ctx);
  assertEquals(reads.sort(), ["audit-dns/records", "audit-ec2/instances"]);
  const [w] = getWrittenResources();
  assertEquals(w.specName, "comparison");
  const data = w.data as {
    dnsWithoutInstance: number;
    instancesWithoutDns: number;
    orphaned: unknown[];
  };
  assertEquals([
    data.dnsWithoutInstance,
    data.instancesWithoutDns,
    data.orphaned.length,
  ], [2, 1, 3]);
});

Deno.test("compare method fails fast when DNS data is missing", async () => {
  const globalArgs = behavior.globalArguments.parse({ dnsBehavior: "my-dns" });
  const { context } = createModelTestContext({ globalArgs });
  const ctx = {
    ...context,
    readModelData: (_n: string, spec?: string) =>
      Promise.resolve(spec === "instances" ? [{ attributes: ec2Data }] : []),
  };
  await assertRejects(
    () => behavior.methods.compare.execute({}, ctx),
    Error,
    "my-dns",
  );
});
