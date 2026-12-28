import { assert, assertEquals } from "@std/assert";
import { setupSql } from "./demo-db.ts";

Deno.test("setupSql creates both roles and never contains a password", async () => {
  const statements = await setupSql(
    { username: "app_user", password: "app-plaintext" },
    { username: "health_monitor", password: "monitor-plaintext" },
  );
  const all = statements.join("\n");
  assert(!all.includes("plaintext"));
  assertEquals(all.match(/CREATE ROLE/g)?.length, 2);
  assertEquals(all.match(/SCRAM-SHA-256\$/g)?.length, 2);
  assertEquals(statements.at(-1), 'GRANT pg_monitor TO "health_monitor"');
});
