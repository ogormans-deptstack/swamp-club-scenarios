// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * publish: puts the page from the latest check in S3, always at the same
 * address. An agent then needs one read permission and no Swamp.
 */
import { z } from "zod";
import {
  PutObjectCommand,
  type PutObjectCommandInput,
  S3Client,
} from "npm:@aws-sdk/client-s3@3.1185.0";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage, recordCall, UsageSchema } from "../_shared/usage.ts";
import { awsError } from "../audit/aws.ts";
import type { AuditContext } from "../audit/types.ts";
import { checkName, CheckSchema } from "./types.ts";

const OP = "s3:PutObject";
const S3_ADDRESS = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\/([\w./-]+)$/;

/** The one S3 call this behavior makes; tests inject a stub. */
export type PutObject = (input: PutObjectCommandInput) => Promise<unknown>;

// Fargate sets AWS_REGION. If the bucket is elsewhere, the client follows S3 there.
const putObject: PutObject = (input) =>
  new S3Client({
    region: Deno.env.get("AWS_REGION") ?? "us-east-1",
    followRegionRedirects: true,
  }).send(new PutObjectCommand(input));

const GlobalArgsSchema = z.object({
  reportBehavior: z.string().min(1).default("checkin-report")
    .describe("Name of the report instance whose page to upload"),
});

// Not strict: swamp passes the global arguments along with these.
const PublishArgsSchema = z.object({
  to: z.string().regex(S3_ADDRESS, "must look like s3://bucket/folder/page.md")
    .describe("Where to put the page, for example s3://bucket/context/page.md"),
});
type PublishArgs = z.infer<typeof PublishArgsSchema> & {
  _putObject?: PutObject;
};

/** Uploads the page: the only thing the check-in writes to AWS. */
export const behavior = {
  type: "@swamp-club-scenarios/checkin/publish",
  version: "2026.12.23.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    published: {
      description: "Where the page went, and which check it came from",
      schema: z.object({
        to: z.string(),
        checkedAt: z.string(),
        totals: CheckSchema.shape.totals,
        uploaded: z.boolean(),
        usage: UsageSchema,
      }),
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    publish: {
      description:
        "Upload the page from the latest check to S3 (mock mode uploads nothing)",
      arguments: PublishArgsSchema,
      execute: async (
        args: PublishArgs,
        context: AuditContext<z.infer<typeof GlobalArgsSchema>>,
      ) => {
        const mocked = isMockMode();
        const { reportBehavior } = context.globalArgs;
        const records = await context.readModelData?.(reportBehavior, "check");
        // Mock and real checks are two separate results of the same behavior.
        const check = (records ?? [])
          .map((r) => CheckSchema.safeParse(r.attributes).data)
          .find((c) => c?.usage.mocked === mocked);
        if (!check) {
          throw new Error(
            `No "${
              checkName(mocked)
            }" data from "${reportBehavior}". Run it first (workflow environment-check-in does this).`,
          );
        }
        if (!mocked) {
          const [, Bucket, Key] = args.to.match(S3_ADDRESS)!;
          await (args._putObject ?? putObject)({
            Bucket,
            Key,
            Body: check.page,
            ContentType: "text/markdown; charset=utf-8",
          }).catch((err) => Promise.reject(awsError(OP, args.to, err)));
        }
        context.logger.info(
          mocked ? "Mock run: not uploaded to {to}" : "Page is at {to}",
          { to: args.to },
        );
        const usage = emptyUsage(mocked);
        const handle = await context.writeResource("published", "published", {
          to: args.to,
          checkedAt: check.checkedAt,
          totals: check.totals,
          uploaded: !mocked,
          usage: mocked ? usage : recordCall(usage, OP),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
