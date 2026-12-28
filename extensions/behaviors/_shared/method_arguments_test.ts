import { assert, assertEquals } from "@std/assert";
import type { z } from "zod";

interface Behavior {
  readonly type: string;
  readonly globalArguments: z.ZodType;
  readonly methods: Record<string, { readonly arguments: z.ZodType }>;
}

const ROOT = new URL("../", import.meta.url);

async function allBehaviors(): Promise<Behavior[]> {
  const found: Behavior[] = [];
  for (const dir of Deno.readDirSync(ROOT)) {
    if (!dir.isDirectory) continue;
    const folder = new URL(`${dir.name}/`, ROOT);
    for (const { name } of Deno.readDirSync(folder)) {
      if (!name.endsWith(".ts") || name.endsWith("_test.ts")) continue;
      const { behavior } = await import(new URL(name, folder).href);
      if (behavior) found.push(behavior);
    }
  }
  return found;
}

// Swamp checks a method's inputs together with the behavior's global arguments.
// A method that refuses unknown keys would then refuse every run.
Deno.test("every method accepts its behavior's global arguments", async () => {
  const behaviors = await allBehaviors();
  assert(behaviors.length >= 21, `found only ${behaviors.length} behaviors`);
  const refusals = behaviors.flatMap(({ type, globalArguments, methods }) => {
    const names = Object.keys((globalArguments as z.ZodObject).shape ?? {});
    const settings = Object.fromEntries(names.map((name) => [name, "x"]));
    return Object.entries(methods)
      .filter(([, method]) =>
        method.arguments.safeParse(settings).error?.issues
          .some((issue) => issue.code === "unrecognized_keys")
      )
      .map(([name]) => `${type} ${name}`);
  });
  assertEquals(refusals, []);
});
