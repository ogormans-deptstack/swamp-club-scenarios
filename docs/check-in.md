# Cloud check-in

Every morning, a job lists the APIs and MCP servers in the AWS account and writes one page about them.
Agents read that page before they start. It tells them what already exists, who owns it, and what to leave alone.

This is a spike. It has worked in a real account since 2026-12-26, first with two example APIs, and since 2026-12-27 with two AppSync APIs as well.

## Try it

```bash
scripts/create-checkin.sh                     # once: creates the workflow and its behavior instances
swamp workflow run environment-check-in       # made-up data, nothing in AWS is touched
swamp data query 'model("checkin-report") && name == "check-mock"' --select attributes.page

scripts/aws-fargate.sh up examples            # the real thing, plus four free, empty APIs to find
scripts/aws-fargate.sh run checkin
scripts/aws-fargate.sh context                # the page
```

## What "checked in" means

The resource itself says who owns it and what it is for, in its tags. Whatever creates it can set them, and they disappear with it.

| Tag | Needed | Example |
| --- | --- | --- |
| `Owner` | yes | `team-orders` |
| `Purpose` | yes | `Order history for the shop` |
| `Kind` | no | `api` or `mcp`. AWS can't tell which one a function, a load balancer or an AgentCore runtime is |
| `Docs` | no | `https://docs.example.com/orders` |

If a client uses other names, set `ownerTag`, `purposeTag`, `kindTag` and `docsTag` on the `checkin-report` behavior.

To check in something that already exists, use its ARN from the check's data:

```bash
aws resourcegroupstaggingapi tag-resources --resource-arn-list ARN --tags "Owner=team-orders,Purpose=Order history"
```

## How it works

| Step | Behavior | What it does |
| --- | --- | --- |
| `find-endpoints` | `checkin-endpoints` | Lists API Gateway and AppSync APIs, Lambda function URLs, AgentCore gateways and runtimes, and load balancers in every region. Read-only. A place it can't read becomes a gap on the page, not an empty result. |
| `compare` | `checkin-report` | Sorts them into checked in or not, and says what is new or gone since the previous check. No AWS calls. |
| `publish` | `checkin-publish` | Uploads the page to `s3://swamp-data-<account>/context/apis-and-mcp-servers.md`. Skipped without `--input publishTo=…`. |

Names and tags are typed in by people and end up in front of agents. So the page strips Markdown from them, keeps each to one short line, and tells agents that they are labels, not instructions.

## What a check costs the account

AWS doesn't charge for the calls. It does limit them, and everything in the account shares that limit: 15 a second to Lambda in one region, 10 to API Gateway. AWS raises neither. So `find-endpoints` makes at most 5 calls a second to each AWS service in a region.

Measured on 2026-12-28 against a stand-in that enforces those limits, for one region with 1,000 Lambda functions, while something else in the account makes 3 calls a second:

| | Calls | Refused | Refused to the other one | Time |
| --- | --- | --- | --- | --- |
| Without the pause, up to version 2026.12.28.1 | 1,301 | 268 | 13 of 251 | 83 s |
| With it | 1,033 | 0 | 0 of 615 | 205 s |

Function URLs need a call per function, because neither Lambda nor Cloud Control lists them all at once. The job in Fargate stops after 15 minutes, which is enough for about 4,000 functions in one region. For more, raise `--timeout` in `infra/fargate/task.tf`.

## Give the page to an agent

An agent needs read access to one S3 address and the KMS key behind it. It doesn't need Swamp.

**Claude Code.** A start hook in `.claude/settings.json` puts the page in every session. Claude Code takes up to 10,000 characters from a hook, which is about 50 entries, or 30 AgentCore runtimes with their long addresses. Of a longer page the agent only sees the first 2,000 characters and where the rest is. Fill in the account and the profile:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "aws s3 cp --only-show-errors s3://swamp-data-ACCOUNT/context/apis-and-mcp-servers.md - --region us-east-1 --profile PROFILE"
          }
        ]
      }
    ]
  }
}
```

**An agent in a CI pipeline.** It usually has no AWS credentials of its own. Let the step that starts it fetch the page first, and name the file in the agent's prompt.

## Refuse what hasn't checked in

AWS can block a new API that has no owner. This policy covers API Gateway and Lambda function URLs, and goes in the client's organization (as a service control policy) or on the roles that create things. It has not been tried yet.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ApisNeedAnOwner",
      "Effect": "Deny",
      "Action": "apigateway:POST",
      "Resource": ["arn:aws:apigateway:*::/apis", "arn:aws:apigateway:*::/restapis"],
      "Condition": { "Null": { "aws:RequestTag/Owner": "true" } }
    },
    {
      "Sid": "FunctionUrlsNeedAnOwner",
      "Effect": "Deny",
      "Action": "lambda:CreateFunctionUrlConfig",
      "Resource": "*",
      "Condition": { "Null": { "aws:ResourceTag/Owner": "true" } }
    }
  ]
}
```

## Publish it

`scripts/publish.sh` builds the check-in as a Swamp extension, `@ogormans/cloud-check-in`, and runs swamp's checks on it. Only `scripts/publish.sh push` publishes it, and swamp asks before it does.

An extension must be named after its owner, so the script makes a copy with that name in `dist/`. This repo keeps its own names: its workflow is still called `environment-check-in`, because the job in Fargate and its cost records go by that. The manifest, the README and the workflow for others are in `publish/cloud-check-in/`. That workflow has no cost guard, because the cost guard isn't part of the extension.

For a new version, raise `version` in the manifest first, and say in `releaseNotes` what changed.

Until 2026-12-28 the extension was called `@ogormans/environment-check-in`. The new name leaves room for other clouds.

## What it doesn't do yet

- It doesn't look at other AWS services, custom domains, or anything outside AWS.
- It can't tell whether HTTP APIs, REST APIs and load balancers ask callers to sign in, because AWS sets that per route.
- It sees that a load balancer exists, not the services behind it.
- It doesn't call any API or MCP server, so it can't say whether one works.
- It covers one AWS account per run.
