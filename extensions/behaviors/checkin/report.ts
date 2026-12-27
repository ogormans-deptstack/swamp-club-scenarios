/**
 * report: sorts the endpoints into checked in or not, compares them with the
 * previous check, and writes the page agents read. No AWS calls.
 *
 * Checking in means that the resource itself says who owns it and what it is
 * for, in its tags. Whatever creates the resource can set them, and they
 * disappear with it.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage } from "../_shared/usage.ts";
import type { AuditContext } from "../audit/types.ts";
import { renderPage, type TagNames } from "./page.ts";
import {
  type Check,
  checkName,
  CheckSchema,
  type Endpoint,
  type EndpointsResource,
  EndpointsResourceSchema,
  type Item,
  type Service,
} from "./types.ts";

const GlobalArgsSchema = z.object({
  endpointsBehavior: z.string().min(1).default("checkin-endpoints")
    .describe("Name of the find-endpoints instance whose data to read"),
  ownerTag: z.string().min(1).default("Owner")
    .describe("The tag that says who owns a resource"),
  purposeTag: z.string().min(1).default("Purpose")
    .describe("The tag that says what a resource is for"),
  kindTag: z.string().min(1).default("Kind")
    .describe("The tag that says what a resource is: api or mcp"),
  docsTag: z.string().min(1).default("Docs")
    .describe("The tag with a link to the documentation"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Finds a tag whatever its capitals: teams write owner, Owner and OWNER. */
function tag(tags: Record<string, string>, name: string): string | null {
  const key = Object.keys(tags).find((k) =>
    k.toLowerCase() === name.toLowerCase()
  );
  return (key && tags[key].trim()) || null;
}

/** The others can be either, or neither: a website, or an agent. */
const KINDS: Partial<Record<Service, Item["kind"]>> = {
  "http-api": "api",
  "rest-api": "api",
  "appsync": "api",
  "agentcore-gateway": "mcp",
};

function kindOf(service: Service, declared: string | null): Item["kind"] {
  const kind = declared?.toLowerCase();
  if (kind === "api" || kind === "mcp") return kind;
  return KINDS[service] ?? "unknown";
}

function toItem({ tags, ...endpoint }: Endpoint, names: TagNames): Item {
  const owner = tag(tags, names.ownerTag);
  const purpose = tag(tags, names.purposeTag);
  const docs = tag(tags, names.docsTag);
  return {
    ...endpoint,
    kind: kindOf(endpoint.service, tag(tags, names.kindTag)),
    owner,
    purpose,
    docs: docs?.startsWith("https://") ? docs : null,
    checkedIn: owner !== null && purpose !== null,
  };
}

/** Items of `a` that are not in `b`, leaving out what `b` never looked for. */
function missingFrom(
  b: Pick<Check, "items" | "regions" | "services" | "gaps">,
  a: readonly Item[],
): Item[] {
  const ids = new Set(b.items.map((i) => i.id));
  const looked = (i: Item) =>
    b.regions.includes(i.region) &&
    b.services.includes(i.service) &&
    !b.gaps.some((g) => g.service === i.service && g.region === i.region);
  return a.filter((i) => !ids.has(i.id) && looked(i));
}

/** Pure: builds the check from what was found and the previous check. */
export function buildCheck(
  found: EndpointsResource,
  previous: Check | null,
  names: TagNames,
): Check {
  const items = found.endpoints.map((e) => toItem(e, names))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const { regions, services, gaps } = found;
  const now = { items, regions, services, gaps };
  const added = previous ? missingFrom(previous, items) : [];
  const gone = previous ? missingFrom(now, previous.items) : [];
  const count = (test: (i: Item) => boolean) => items.filter(test).length;
  const check = {
    ...now,
    checkedAt: found.fetchedAt,
    comparedWith: previous?.checkedAt ?? null,
    totals: {
      found: items.length,
      checkedIn: count((i) => i.checkedIn),
      notCheckedIn: count((i) => !i.checkedIn),
      added: added.length,
      gone: gone.length,
      openToAnyone: count((i) => i.signIn === "none"),
    },
    added,
    gone,
    sourceUsage: found.usage,
    usage: emptyUsage(found.usage.mocked),
  };
  return { ...check, page: renderPage(check, names) };
}

interface ReportContext extends AuditContext<GlobalArgs> {
  /** The latest version of this behavior's own data. */
  readonly readResource?: (
    name: string,
  ) => Promise<Record<string, unknown> | null>;
}

/** Sorts what find-endpoints found, and writes the page. */
export const behavior = {
  type: "@swamp-club-scenarios/checkin/report",
  version: "2026.12.23.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    check: {
      description:
        "Which APIs and MCP servers have checked in, what changed, and the page agents read",
      schema: CheckSchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
  },
  methods: {
    check: {
      description:
        "Compare the latest endpoints with their tags and with the previous check",
      arguments: z.object({}), // swamp passes globalArgs through method args; unknown keys are stripped, never used
      execute: async (
        _args: Record<string, never>,
        context: ReportContext,
      ) => {
        const { endpointsBehavior, ...names } = context.globalArgs;
        const records = await context.readModelData?.(
          endpointsBehavior,
          "endpoints",
        );
        if (!records?.length) {
          throw new Error(
            `No data from "${endpointsBehavior}". Run it first (workflow environment-check-in does this).`,
          );
        }
        const found = EndpointsResourceSchema.parse(records[0].attributes);
        const name = checkName(isMockMode());
        // An older check that no longer fits the schema counts as no check.
        const previous = CheckSchema.safeParse(
          await context.readResource?.(name),
        );
        const check = buildCheck(
          found,
          previous.success ? previous.data : null,
          names,
        );
        context.logger.info(
          "{found} found: {checkedIn} checked in, {notCheckedIn} not. {added} new, {gone} gone, {openToAnyone} open to anyone",
          check.totals,
        );
        const handle = await context.writeResource("check", name, check);
        return { dataHandles: [handle] };
      },
    },
  },
};
