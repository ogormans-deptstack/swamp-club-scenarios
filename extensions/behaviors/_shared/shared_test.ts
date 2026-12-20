import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import { isMockMode } from "./mock.ts";
import { redactDeep, REDACTED, redactText, sha256Hex } from "./redact.ts";
import { emptyUsage, mergeUsage, recordBytes, recordCall } from "./usage.ts";
import { postSlack } from "./slack.ts";

Deno.test("isMockMode defaults to mock unless explicitly false", () => {
  assert(isMockMode(() => undefined));
  assert(isMockMode(() => "true"));
  assert(isMockMode(() => "flase"));
  assertFalse(isMockMode(() => "false"));
  assertFalse(isMockMode(() => " FALSE "));
});

Deno.test("sha256Hex is stable hex", async () => {
  assertEquals(
    await sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

Deno.test("redactText scrubs known secrets and secret shapes", () => {
  const out = redactText(
    "pw=hunter22 key AKIAABCDEFGHIJKLMNOP url postgres://u:p4ss@db",
    ["hunter22"],
  );
  assertFalse(out.includes("hunter22"));
  assertFalse(out.includes("AKIAABCDEFGHIJKLMNOP"));
  assertFalse(out.includes("p4ss"));
  assertStringIncludes(out, REDACTED);
});

Deno.test("redactDeep redacts sensitive keys without mutating input", () => {
  const input = {
    user: "app",
    password: "x1",
    nested: [{ apiKey: "k" }],
    n: 3,
  };
  const out = redactDeep(input);
  assertEquals(out, {
    user: "app",
    password: REDACTED,
    nested: [{ apiKey: REDACTED }],
    n: 3,
  });
  assertEquals(input.password, "x1");
});

Deno.test("usage helpers are immutable and merge", () => {
  const a = recordCall(emptyUsage(true), "ce:GetCostAndUsage");
  const b = recordBytes(recordCall(a, "ce:GetCostAndUsage"), 100);
  assertEquals(a.apiCalls["ce:GetCostAndUsage"], 1);
  assertEquals(b.apiCalls["ce:GetCostAndUsage"], 2);
  const m = mergeUsage(b, recordCall(emptyUsage(false), "logs:StartQuery"));
  assertEquals(m, {
    apiCalls: { "ce:GetCostAndUsage": 2, "logs:StartQuery": 1 },
    bytesScanned: 100,
    mocked: false,
  });
});

Deno.test("postSlack mocks without sending and redacts", async () => {
  const r = await postSlack({
    text: "secret s3cr3tval",
    mock: true,
    knownSecrets: ["s3cr3tval"],
  });
  assertEquals(r.sent, false);
  assert(r.mocked);
  assertFalse(r.text.includes("s3cr3tval"));
});

Deno.test("postSlack rejects non-slack URLs and reports HTTP errors", async () => {
  const bad = await postSlack({
    webhookUrl: "https://evil.example",
    text: "t",
    mock: false,
  });
  assertStringIncludes(bad.error ?? "", "hooks.slack.com");
  const fail = await postSlack({
    webhookUrl: "https://hooks.slack.com/services/x",
    text: "t",
    mock: false,
    fetchFn: () => Promise.resolve(new Response("no", { status: 500 })),
  });
  assertStringIncludes(fail.error ?? "", "500");
  const ok = await postSlack({
    webhookUrl: "https://hooks.slack.com/services/x",
    text: "t",
    mock: false,
    fetchFn: () => Promise.resolve(new Response("ok")),
  });
  assert(ok.sent);
});
