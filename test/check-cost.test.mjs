import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkUsage, scanDiff } from "../scripts/check-cost.mjs";

const budget = () => ({
  maxRunsPerMonth: 100,
  metrics: {
    rowsRead: { monthlyLimit: 20000, maxGrowthFactor: 2 },
    apiAttempts: { monthlyLimit: 500, maxGrowthFactor: 2 },
  },
});

const report = () => ({
  current: { historySize: 100, metrics: { rowsRead: 80, apiAttempts: 2 } },
  history10x: { historySize: 1000, metrics: { rowsRead: 120, apiAttempts: 3 } },
});

test("checks both projections and the allowed amplification", () => {
  const valid = checkUsage(budget(), report());
  assert.deepEqual(valid.errors, []);
  assert.ok(
    valid.projections.includes("rowsRead history10x: 12000 / 20000 per month"),
  );

  const higher = report();
  higher.current.metrics.apiAttempts = 6;
  higher.history10x.metrics.rowsRead = 201;
  const { errors } = checkUsage(budget(), higher);
  assert.equal(errors.length, 3);
  assert.match(
    errors.join("\n"),
    /rowsRead history10x: monthly projection 20100 exceeds 20000/,
  );
  assert.match(
    errors.join("\n"),
    /rowsRead: 10× history measured 201, exceeding 2×/,
  );
  assert.match(
    errors.join("\n"),
    /apiAttempts current: monthly projection 600 exceeds 500/,
  );
});

test("checks growth with a zero baseline and exact integer products", () => {
  const zero = report();
  zero.current.metrics.apiAttempts = 0;
  assert.match(checkUsage(budget(), zero).errors[0], /current count of 0/);

  const huge = budget();
  huge.maxRunsPerMonth = Number.MAX_SAFE_INTEGER;
  assert.ok(
    checkUsage(huge, report()).projections.includes(
      "apiAttempts history10x: 27021597764222973 / 500 per month",
    ),
  );
});

test("rejects missing or unbudgeted metrics and fixtures smaller than 10×", () => {
  const wrongSize = report();
  wrongSize.history10x.historySize = 999;
  assert.throws(() => checkUsage(budget(), wrongSize), /at least 10× history/);

  const missing = report();
  delete missing.current.metrics.apiAttempts;
  assert.throws(() => checkUsage(budget(), missing), /both measured counts/);

  const extra = report();
  extra.current.metrics.requests = 1;
  assert.throws(() => checkUsage(budget(), extra), /must have limits/);

  const invalid = budget();
  invalid.maxRunsPerMonth = 0;
  assert.throws(() => checkUsage(invalid, report()), /maxRunsPerMonth/);
  const invalidMetric = budget();
  invalidMetric.metrics.rowsRead.monthlyLimit = 2.5;
  assert.throws(() => checkUsage(invalidMetric, report()), /must be integers/);
});

test("checks changed code and uses nearby context without reporting unchanged hazards", () => {
  const findings = scanDiff(
    [
      "diff --git a/tasks.ts b/tasks.ts",
      "--- a/tasks.ts",
      "+++ b/tasks.ts",
      "@@ -20,3 +20,15 @@",
      ' const earlier = "SELECT * FROM untouched";',
      ' const page = "SELECT * FROM records WHERE team = ? LIMIT 20";',
      " for (const row of recentRows) {",
      '+  await db.prepare("SELECT * FROM events");',
      "+}",
      "+await store.list({ prefix });",
      "+await store.list({ limit: 20 });",
      "+await db.items.insertMany(nextItems);",
      '+db.exec("UPDATE sample SET status = 0");',
      '+db.exec("UPDATE sample SET status = 0 WHERE id = ?");',
      '+db.exec("SELECT id FROM sample WHERE type = ? LIMIT 20 OFFSET 500");',
      "+while (true) {",
      "+  try {",
      "+    await fetch(url);",
      "+  }",
      "+}",
    ].join("\n"),
  );
  for (const [rule, line] of [
    ["sql-scan", 23],
    ["operation-in-loop", 23],
    ["list-without-limit", 25],
    ["bulk-write", 27],
    ["bulk-write", 28],
    ["sql-offset", 30],
    ["retry-loop", 31],
  ]) {
    assert.ok(
      findings.some((finding) =>
        finding.startsWith(`tasks.ts:${line} [${rule}]`),
      ),
    );
  }
  assert.equal(findings.length, 7);
  assert.ok(findings.every((finding) => !finding.includes("SELECT * FROM")));
});

test("CLI scans the committed diff and fails for a measured regression", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "acecore-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const save = (name, value) => writeFileSync(path.join(root, name), value);
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/check-cost.mjs", import.meta.url)),
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    );
  git("init", "--quiet");
  git("config", "user.name", "Cost test");
  git("config", "user.email", "cost-test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  save("legacy.sql", "SELECT * FROM already_present;\n");
  git("add", "legacy.sql");
  git("commit", "--quiet", "-m", "Initial");
  const base = git("rev-parse", "HEAD");
  git("mv", "legacy.sql", "renamed.sql");
  save("daily.sql", "SELECT COUNT(*) FROM sample LIMIT 10;\n");
  git("add", "daily.sql");
  git("commit", "--quiet", "-m", "Add daily job");

  // The same synthetic operation is exercised against increasing history sizes.
  function measure(historySize, indexed) {
    const history = Array.from({ length: historySize }, (_, id) => id);
    const target = historySize - 1;
    if (indexed) {
      const matches = new Set(history).has(target);
      return { historySize, metrics: { rowsRead: Number(matches) } };
    }
    let rowsRead = 0;
    for (const id of history) {
      rowsRead += 1;
      if (id === target) break;
    }
    return { historySize, metrics: { rowsRead } };
  }
  const measured = { current: measure(100), history10x: measure(1000) };
  save(
    "budget.json",
    JSON.stringify({
      maxRunsPerMonth: 100,
      metrics: { rowsRead: { monthlyLimit: 200000, maxGrowthFactor: 2 } },
    }),
  );
  save("report.json", JSON.stringify(measured));

  const scan = cli("--base", base);
  assert.equal(scan.status, 0, scan.stderr);
  assert.match(scan.stderr, /daily\.sql:1 \[sql-scan\]/);
  assert.doesNotMatch(scan.stderr, /renamed\.sql/);
  assert.equal(cli("--base", "main").status, 1);
  assert.equal(cli("--base", base, "--budget", "budget.json").status, 1);

  const regression = cli(
    "--base",
    base,
    "--budget",
    "budget.json",
    "--report",
    "report.json",
  );
  assert.equal(regression.status, 1, regression.stderr);
  assert.match(regression.stderr, /exceeding 2× the current count of 100/);

  save(
    "report.json",
    JSON.stringify({
      current: measure(100, true),
      history10x: measure(1000, true),
    }),
  );
  const success = cli(
    "--base",
    base,
    "--budget",
    "budget.json",
    "--report",
    "report.json",
  );
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /rowsRead history10x: 100 \/ 200000 per month/);
});
