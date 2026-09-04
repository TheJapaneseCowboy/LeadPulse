/**
 * Deployment drift guard (2026-08-26): four lambdas (ingest, escalation,
 * nurture, routing) imported `twilio` without declaring it in package.json.
 * `npm install` therefore installed nothing, archive_file zipped no
 * node_modules, and every cold start died with ERR_MODULE_NOT_FOUND — in dev
 * AND prod. Unit tests never caught it because they exercise pure modules,
 * not deployed zips. This test statically checks every lambda directory:
 * each bare (non-builtin, non-@aws-sdk, non-relative) import must appear in
 * that directory's package.json dependencies. @aws-sdk/* is provided by the
 * Node 20 Lambda runtime.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "lambda_src");
const BUILTINS = new Set(builtinModules);

function* lambdaDirs(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (!statSync(p).isDirectory() || e === "node_modules") continue;
    if (readdirSync(p).some((f) => f.endsWith(".mjs"))) yield p;
    yield* lambdaDirs(p); // nested lambdas (calendar/oauth, conversation/…)
  }
}

// Real import statements only (top of file), not arbitrary strings/comments.
const IMPORT_RE = /^\s*import\s[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;

test("every lambda's bare imports are declared in its package.json", () => {
  const failures = [];
  for (const dir of lambdaDirs(ROOT)) {
    const bare = new Set();
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) {
      const src = readFileSync(join(dir, f), "utf8");
      for (const m of src.matchAll(IMPORT_RE)) {
        const spec = m[1] ?? m[2];
        if (!spec || spec.startsWith(".") || spec.startsWith("node:")) continue;
        if (spec.startsWith("@aws-sdk/")) continue;           // Lambda runtime provides
        const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        if (BUILTINS.has(pkg)) continue;                      // bare builtins ("crypto")
        bare.add(pkg);
      }
    }
    if (!bare.size) continue;
    const pj = join(dir, "package.json");
    const deps = existsSync(pj)
      ? new Set(Object.keys(JSON.parse(readFileSync(pj, "utf8")).dependencies ?? {}))
      : new Set();
    for (const pkg of bare) if (!deps.has(pkg)) failures.push(`${dir}: '${pkg}' imported but not in dependencies`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});
