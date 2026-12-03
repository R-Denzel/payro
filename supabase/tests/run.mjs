import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { makeDb } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const db = await makeDb();
console.log("migrations applied OK");
let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log("  ok   " + name); }
  catch (e) { fail++; console.log("  FAIL " + name + "\n       " + (e.message || e).split("\n")[0]); }
};
for (const f of readdirSync(here).filter((f) => /^\d+.*\.pgtest\.mjs$/.test(f)).sort()) {
  console.log(f);
  await (await import(pathToFileURL(path.join(here, f)).href)).default({ db, t, assert });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
