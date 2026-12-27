# Environment check-in

This extension lists the APIs and MCP servers in an AWS account and writes one page about them. Your AI agents read that page before they start. It tells them what already exists, who owns it, and what to leave alone.

It only reads from AWS. The one thing it can write is the page itself, to an S3 address you choose.

## Try it

This uses made-up data and doesn't touch AWS.

```bash
swamp extension pull @ogormans/environment-check-in
swamp workflow run @ogormans/environment-check-in
swamp data query 'behaviorName == "checkin-report" && name == "check-mock"' --select attributes.page
```

## Use it on your account

Sign in to AWS the usual way, with a profile or a role, and set `SWAMP_MOCK=false`. The extension never asks for keys.

```bash
export AWS_PROFILE=my-profile SWAMP_MOCK=false
swamp workflow run @ogormans/environment-check-in --input 'regions:json=["eu-west-1"]'
swamp data query 'behaviorName == "checkin-report" && name == "check"' --select attributes.page
```

| Input | Default | What it is |
| --- | --- | --- |
| `regions` | `us-east-1`, `us-west-2`, `eu-west-1` | AWS regions to look in |
| `ownerTag` | `Owner` | The tag that names the owner. Capitals don't matter |
| `purposeTag` | `Purpose` | The tag that says what a resource is for. Capitals don't matter |
| `publishTo` | none | S3 address for the page, such as `s3://bucket/context/page.md` |

The profile or role needs these permissions. For `publishTo` it also needs `s3:PutObject` on that address, and `kms:GenerateDataKey` if the bucket has its own key. Keep that bucket private: the page lists your addresses and says which ones anyone can call.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "appsync:GetApi",
        "appsync:ListApis",
        "appsync:ListGraphqlApis",
        "bedrock-agentcore:GetGateway",
        "bedrock-agentcore:ListAgentRuntimes",
        "bedrock-agentcore:ListGateways",
        "bedrock-agentcore:ListTagsForResource",
        "elasticloadbalancing:DescribeLoadBalancers",
        "elasticloadbalancing:DescribeTags",
        "lambda:ListFunctions",
        "lambda:ListFunctionUrlConfigs",
        "lambda:ListTags"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "apigateway:GET",
      "Resource": ["arn:aws:apigateway:*::/apis", "arn:aws:apigateway:*::/restapis"]
    }
  ]
}
```

## Check something in

A resource is checked in when its tags say who owns it and what it is for. Whatever creates the resource can set them, and they disappear with it.

| Tag | Needed | Example |
| --- | --- | --- |
| `Owner` | yes | `team-orders` |
| `Purpose` | yes | `Order history for the shop` |
| `Kind` | no | `api` or `mcp`. AWS can't tell which one a function, a load balancer or an AgentCore runtime is |
| `Docs` | no | `https://docs.example.com/orders` |

## What agents read

Shortened, from the made-up data:

```markdown
**Open to anyone:** never send these anything private. AWS doesn't ask their callers to sign in: `webhook-tmp` (Lambda function URL in us-east-1).

## Checked in (5)

| Name | What it is | Purpose | Owner |
| --- | --- | --- | --- |
| docs-search | MCP server (Lambda function URL in eu-west-1) | Searches the product documentation | platform |
| orders-api | API (HTTP API in eu-west-1) | Order history for the shop | team-orders |

## Not checked in (2)

Nobody has fully said what these are for or who owns them. Ask a person before you call, change or delete one.

| Name | What it is | Missing | Owner |
| --- | --- | --- | --- |
| crm-tools | MCP server (AgentCore gateway in us-east-1) | Purpose | team-crm |
```

The page also says what is new or gone since the previous check.

To give it to every Claude Code session, let a start hook in `.claude/settings.json` fetch it. The agent then needs read access to that one address, and no Swamp:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "aws s3 cp --only-show-errors s3://BUCKET/context/page.md - --profile PROFILE"
          }
        ]
      }
    ]
  }
}
```

Claude Code passes on up to 10,000 characters from a hook, which is about 50 entries, or 30 AgentCore runtimes with their long addresses. Of a longer page the agent only sees the first 2,000 characters and where the rest is, so check fewer regions or let it read the file.

People type in the names and tags, and agents read them. So the page strips Markdown from them, keeps each to one short line, and tells agents that they are labels, not instructions.

## What it can miss

- It doesn't look at other AWS services, custom domains, or anything outside AWS.
- It warns about function URLs, gateways and AppSync APIs that take callers without a sign-in. For HTTP APIs, REST APIs and load balancers it can't tell, because AWS sets that per route.
- It sees that a load balancer exists, not the services behind it.
- It doesn't ask what is inside an AgentCore runtime, because AWS would send its environment variables along. So only the `Kind` tag says whether it is an MCP server.
- AWS makes a runtime for each AgentCore harness. If that runtime is listed, it needs its own tags.
- It doesn't call any API or MCP server, so it can't say whether one works.
- It covers one AWS account per run.
- A service it isn't allowed to read shows up on the page as a gap, not as "nothing there".

## How far it has been tested

It is new. In a real account it has found HTTP APIs and AppSync APIs (GraphQL and Event) so far. REST APIs, merged AppSync APIs, function URLs, AgentCore gateways and runtimes, and load balancers are tested with stand-ins for AWS. If one of them goes wrong, please [open an issue](https://github.com/ogormans-deptstack/swamp-club-scenarios/issues).
