/**
 * Deterministic mock data for the audit behaviors (used when isMockMode()).
 * The set is built so every audit finding appears at least once:
 * - full tags, partial tags, no tags
 * - an A record whose IP no instance owns (dns-without-instance)
 * - a running instance with a public IP and no DNS (instance-without-dns)
 * - an AAAA record owned by an instance's IPv6 (must NOT be orphaned)
 * Helper module: no `behavior` export.
 */
import type { DnsRecord, HostedZone, Instance } from "./types.ts";

const FULL_TAGS = {
  env: "production",
  owner: "platform-team",
  "cost-center": "cc-100",
};

export const MOCK_INSTANCES: readonly Instance[] = [
  {
    id: "i-0a1b2c3d4e5f60001",
    region: "us-east-1",
    state: "running",
    type: "t3.medium",
    privateIp: "10.0.1.50",
    publicIp: "54.89.123.45",
    ipv6Ips: ["2600:1f18:4e2:a100::50"],
    privateIps: ["10.0.1.50"],
    tags: { Name: "web-prod-01", ...FULL_TAGS },
    launchTime: "2026-01-15T08:30:00.000Z",
  },
  {
    id: "i-0a1b2c3d4e5f60002",
    region: "us-east-1",
    state: "running",
    type: "m5.large",
    privateIp: "10.0.1.51",
    publicIp: "54.89.123.46",
    tags: { Name: "api-prod-01", env: "production", owner: "api-team" },
    launchTime: "2026-02-01T10:00:00.000Z",
  },
  {
    id: "i-0a1b2c3d4e5f60003",
    region: "us-east-1",
    state: "running",
    type: "c5.xlarge",
    privateIp: "10.0.2.10",
    publicIp: null,
    tags: { Name: "batch-worker-01" },
    launchTime: "2026-03-10T12:00:00.000Z",
  },
  {
    id: "i-0a1b2c3d4e5f60004",
    region: "us-west-2",
    state: "running",
    type: "t3.small",
    privateIp: "10.1.1.20",
    publicIp: "34.210.10.20",
    tags: { Name: "web-staging-01", ...FULL_TAGS, env: "staging" },
    launchTime: "2026-04-05T09:15:00.000Z",
  },
  {
    id: "i-0a1b2c3d4e5f60005",
    region: "us-west-2",
    state: "stopped",
    type: "t3.micro",
    privateIp: "10.1.2.30",
    publicIp: null,
    tags: { Name: "scratch-box", env: "dev", "cost-center": "cc-200" },
    launchTime: "2025-11-20T16:45:00.000Z",
  },
  {
    id: "i-0a1b2c3d4e5f60006",
    region: "eu-west-1",
    state: "running",
    type: "t3.medium",
    privateIp: "10.2.1.40",
    publicIp: "52.16.1.1",
    tags: { Name: "web-eu-01", ...FULL_TAGS },
    launchTime: "2026-05-12T07:00:00.000Z",
  },
];

export const MOCK_ZONES: readonly HostedZone[] = [
  { id: "Z0EXAMPLEPUBLIC1", name: "swampclub.example", privateZone: false },
  { id: "Z0EXAMPLEPRIVATE1", name: "swampclub.internal", privateZone: true },
];

const pub = {
  zoneId: "Z0EXAMPLEPUBLIC1",
  zoneName: "swampclub.example",
  privateZone: false,
};
const priv = {
  zoneId: "Z0EXAMPLEPRIVATE1",
  zoneName: "swampclub.internal",
  privateZone: true,
};

export const MOCK_RECORDS: readonly DnsRecord[] = [
  {
    ...pub,
    name: "swampclub.example",
    type: "NS",
    ttl: 172800,
    targets: ["ns-1.awsdns-01.org"],
    alias: false,
  },
  {
    ...pub,
    name: "web-prod-01.swampclub.example",
    type: "A",
    ttl: 300,
    targets: ["54.89.123.45"],
    alias: false,
  },
  {
    ...pub,
    name: "web-prod-01.swampclub.example",
    type: "AAAA",
    ttl: 300,
    targets: ["2600:1f18:4e2:a100::50"],
    alias: false,
  },
  {
    ...pub,
    name: "web-staging.swampclub.example",
    type: "A",
    ttl: 300,
    targets: ["34.210.10.20"],
    alias: false,
  },
  {
    ...pub,
    name: "web-eu.swampclub.example",
    type: "A",
    ttl: 300,
    targets: ["52.16.1.1"],
    alias: false,
  },
  {
    ...pub,
    name: "legacy-app.swampclub.example",
    type: "A",
    ttl: 300,
    targets: ["54.200.1.99"],
    alias: false,
  },
  {
    ...pub,
    name: "www.swampclub.example",
    type: "CNAME",
    ttl: 300,
    targets: ["web-prod-01.swampclub.example"],
    alias: false,
  },
  {
    ...pub,
    name: "lb.swampclub.example",
    type: "A",
    ttl: null,
    targets: ["dualstack.my-alb-123.us-east-1.elb.amazonaws.com"],
    alias: true,
  },
  {
    ...priv,
    name: "batch.swampclub.internal",
    type: "A",
    ttl: 60,
    targets: ["10.0.2.10"],
    alias: false,
  },
  {
    ...priv,
    name: "old-db.swampclub.internal",
    type: "A",
    ttl: 60,
    targets: ["10.0.9.9"],
    alias: false,
  },
];
