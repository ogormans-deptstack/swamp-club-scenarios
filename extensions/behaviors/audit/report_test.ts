import { assert, assertEquals, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior, buildSummary } from "./report.ts";
import { compareDns } from "./compare_dns.ts";
import { findMissingTags } from "./validate_tags.ts";
import { MOCK_INSTANCES, MOCK_RECORDS, MOCK_ZONES } from "./fixtures.ts";

const at = "2026-12-20T00:00:00.000Z";
const u = (calls: Record<string, number>) => ({
  apiCalls: calls,
  bytesScanned: 0,
  mocked: true,
});
const ec2 = {
  regions: ["us-east-1", "us-west-2", "eu-west-1"],
  count: 6,
  instances: [...MOCK_INSTANCES],
  fetchedAt: at,
  usage: u({ "ec2:DescribeInstances": 3 }),
};
const dns = {
  zones: [...MOCK_ZONES],
  count: MOCK_RECORDS.length,
  records: [...MOCK_RECORDS],
  fetchedAt: at,
  usage: u({ "route53:ListHostedZones": 1 }),
};
const orphaned = compareDns(MOCK_INSTANCES, MOCK_RECORDS);
const tags = {
  requiredTags: ["env", "owner", "cost-center"],
  checked: 6,
  missingTags: findMissingTags(MOCK_INSTANCES, ["env", "owner", "cost-center"]),
  generatedAt: at,
  usage: u({}),
};
const cmp = {
  orphaned,
  dnsWithoutInstance: 2,
  instancesWithoutDns: 1,
  generatedAt: at,
  usage: u({}),
};

Deno.test("buildSummary totals, findings and score", () => {
  const s = buildSummary({ ec2, dns, tags, comparison: cmp });
  assertEquals(s.totals, {
    instances: 6,
    liveInstances: 6,
    dnsRecords: MOCK_RECORDS.length,
    hostedZones: 2,
    instancesWithMissingTags: 3,
    orphaned: 3,
    dnsWithoutInstance: 2,
    instancesWithoutDns: 1,
  });
  assert(s.complianceScore > 0 && s.complianceScore < 100);
  const severities = s.findings.map((f) => f.severity);
  assert(severities.includes("high"));
  assert(severities.includes("low"));
  assertEquals(s.recommendations.length, s.findings.length);
  assertEquals(s.sourceUsage.apiCalls, {
    "ec2:DescribeInstances": 3,
    "route53:ListHostedZones": 1,
  });
  const publicDangling = s.findings.find((f) =>
    f.resourceIds.includes("legacy-app.swampclub.example")
  );
  assertEquals(publicDangling?.severity, "high");
  const privateDangling = s.findings.find((f) =>
    f.resourceIds.includes("old-db.swampclub.internal")
  );
  assertEquals(privateDangling?.severity, "medium");
});

Deno.test("buildSummary of a clean estate scores 100 with no findings", () => {
  const s = buildSummary({
    ec2: { ...ec2, instances: [], count: 0 },
    dns: { ...dns, records: [], count: 0 },
    tags: { ...tags, missingTags: {} },
    comparison: { ...cmp, orphaned: [] },
  });
  assertEquals(s.complianceScore, 100);
  assertEquals(s.findings, []);
});

Deno.test("report method reads all four behaviors and writes summary", async () => {
  const globalArgs = behavior.globalArguments.parse({});
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const bySpec: Record<string, unknown> = {
    instances: ec2,
    records: dns,
    tagReport: tags,
    comparison: cmp,
  };
  const reads: string[] = [];
  const ctx = {
    ...context,
    readModelData: (name: string, spec?: string) => {
      reads.push(`${name}/${spec}`);
      return Promise.resolve([{ attributes: bySpec[spec ?? ""] }]);
    },
  };
  await behavior.methods.generate.execute({}, ctx);
  assertEquals(reads.sort(), [
    "audit-compare/comparison",
    "audit-dns/records",
    "audit-ec2/instances",
    "audit-tags/tagReport",
  ]);
  const [w] = getWrittenResources();
  assertEquals([w.specName, w.name], ["summary", "summary"]);
  assert(behavior.resources.summary.schema.safeParse(w.data).success);
});

Deno.test("report method fails fast on missing upstream data", async () => {
  const { context } = createModelTestContext({
    globalArgs: behavior.globalArguments.parse({}),
  });
  await assertRejects(
    () => behavior.methods.generate.execute({}, context),
    Error,
    "No ",
  );
});
