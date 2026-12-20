/**
 * validate-tags: checks every non-terminated instance from the EC2 inventory
 * for the required tags. Pure computation over stored data; no AWS calls.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage } from "../_shared/usage.ts";
import {
  type AuditContext,
  BEHAVIOR_VERSION,
  INACTIVE_STATES,
  type Instance,
  InstancesResourceSchema,
  readLatest,
  type Severity,
  type TagFinding,
  TagReportSchema,
  TYPE_PREFIX,
} from "./types.ts";

export const DEFAULT_REQUIRED_TAGS = ["env", "owner", "cost-center"];

const GlobalArgsSchema = z.object({
  requiredTags: z.array(z.string().min(1)).min(1).default(DEFAULT_REQUIRED_TAGS)
    .describe("Tag keys every instance must carry with a non-empty value"),
  ec2Behavior: z.string().min(1).default("audit-ec2")
    .describe("Name of the list-ec2-instances behavior instance to read"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

function severityFor(missing: number, required: number): Severity {
  return missing >= required ? "high" : "medium";
}

/** Map of instanceId -> finding for instances missing at least one required tag. */
export function findMissingTags(
  instances: readonly Instance[],
  requiredTags: readonly string[],
): Record<string, TagFinding> {
  const findings = instances
    .filter((i) => !INACTIVE_STATES.has(i.state))
    .map((i) => ({
      instanceId: i.id,
      region: i.region,
      missingTags: requiredTags.filter((t) => (i.tags[t] ?? "").trim() === ""),
    }))
    .filter((f) => f.missingTags.length > 0)
    .map((f) =>
      [f.instanceId, {
        ...f,
        severity: severityFor(f.missingTags.length, requiredTags.length),
      }] as const
    );
  return Object.fromEntries(findings);
}

export const behavior = {
  type: `${TYPE_PREFIX}/validate-tags`,
  version: BEHAVIOR_VERSION,
  globalArguments: GlobalArgsSchema,
  resources: {
    tagReport: {
      description: "Instances missing required tags, keyed by instance id",
      schema: TagReportSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    validate: {
      description:
        "Find instances missing required tags in the latest EC2 inventory",
      arguments: z.object({}), // swamp passes globalArgs through method args; unknown keys are stripped, never used
      execute: async (
        _args: Record<string, never>,
        context: AuditContext<GlobalArgs>,
      ) => {
        const { requiredTags, ec2Behavior } = context.globalArgs;
        const inventory = await readLatest(
          context.readModelData,
          ec2Behavior,
          "instances",
          InstancesResourceSchema,
        );
        const missingTags = findMissingTags(inventory.instances, requiredTags);
        context.logger.info(
          "{count} of {total} instances are missing required tags",
          {
            count: Object.keys(missingTags).length,
            total: inventory.instances.length,
          },
        );
        const handle = await context.writeResource("tagReport", "tagReport", {
          requiredTags,
          checked: inventory.instances.length,
          missingTags,
          generatedAt: new Date().toISOString(),
          usage: emptyUsage(isMockMode()),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
