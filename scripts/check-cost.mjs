import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const rules = [
  {
    id: "sql-scan",
    pattern: /\bSELECT\b[^;'"\x60]{1,600}?\bFROM\s+[^;'"\x60]{1,600}/gi,
    applies: (query) =>
      !/\b(?:WHERE|JOIN)\b/i.test(query) &&
      (!/\bLIMIT\b/i.test(query) || /\b(?:COUNT|SUM|AVG)\s*\(/i.test(query)),
    message: "Check scanned rows and the query plan for an unfiltered SELECT.",
  },
  {
    id: "sql-offset",
    pattern: /\bOFFSET\s+(?:[$?:]|\d)/gi,
    message: "Check scanned rows at later pages and consider a cursor.",
  },
  {
    id: "list-without-limit",
    pattern: /\.list\s*\(\s*(?:\)|\{[^{}]{0,400}\}\s*\))/g,
    applies: (call) => !/\blimit\s*:/i.test(call),
    message: "Check page size and the maximum total number of pages.",
  },
  {
    id: "bulk-write",
    pattern:
      /\.(?:bulkWrite|insertMany|createMany|updateMany|deleteMany)\s*\(|\b(?:DELETE\s+FROM\s+[\w.]+|UPDATE\s+[\w.]+\s+SET)\b[^;'"\x60]{0,500}/gi,
    applies: (call) => call.startsWith(".") || !/\bWHERE\b/i.test(call),
    message: "Check the maximum rows changed per run and batch size.",
  },
  {
    id: "operation-in-loop",
    pattern:
      /(?:\b(?:for|while)\s*\([^{}]{0,180}\)\s*|\.forEach\s*\([^{}]{0,100}=>\s*)\{[^{}]{0,600}\.(?:prepare|exec|query|batch|list|put|bulkWrite)\s*\(/g,
    message: "Measure operations per run, including rows read or written.",
  },
  {
    id: "retry-loop",
    pattern:
      /\b(?:retry|maxRetries|retries)\s*:\s*Infinity\b|\bwhile\s*\(\s*true\s*\)\s*\{[\s\S]{0,300}?\bfetch\s*\(/g,
    message: "Check the maximum attempts, wait time and timeout.",
  },
];

export function scanDiff(diff) {
  const findings = new Set();
  let file;
  let number = 0;
  let lines = [];

  function scanHunk() {
    const source = lines.map(({ text }) => text).join("\n");
    for (const { pattern, id, applies, message } of rules) {
      for (const match of source.matchAll(pattern)) {
        if (applies && !applies(match[0])) continue;
        const startLine = source.slice(0, match.index).split("\n").length - 1;
        const length = match[0].split("\n").length;
        const changed = lines
          .slice(startLine, startLine + length)
          .find((line) => line.added);
        if (changed)
          findings.add(`${file}:${changed.number} [${id}] ${message}`);
      }
    }
    lines = [];
  }

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      scanHunk();
      file = undefined;
      number = 0;
    } else if (!number && line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
    } else if (line.startsWith("@@ ")) {
      scanHunk();
      number = Number(line.match(/\+(\d+)(?:,\d+)? @@/)?.[1]);
    } else if (file && number && /^[ +]/.test(line)) {
      lines.push({ number, added: line[0] === "+", text: line.slice(1) });
      number += 1;
    }
  }
  scanHunk();
  return [...findings];
}

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value, minimum = 0) =>
  Number.isSafeInteger(value) && value >= minimum;

export function checkUsage(budget, report) {
  if (
    !isRecord(budget) ||
    !isCount(budget.maxRunsPerMonth, 1) ||
    !isRecord(budget.metrics) ||
    !Object.keys(budget.metrics).length
  ) {
    throw new Error(
      "Budget requires maxRunsPerMonth > 0 and at least one metric.",
    );
  }
  const current = report?.current;
  const history = report?.history10x;
  if (
    !isCount(current?.historySize, 1) ||
    !isCount(history?.historySize, 1) ||
    BigInt(history.historySize) < BigInt(current.historySize) * 10n ||
    !isRecord(current.metrics) ||
    !isRecord(history.metrics)
  ) {
    throw new Error(
      "Report requires measurements with current and at least 10× history.",
    );
  }

  const errors = [];
  const projections = [];
  for (const [name, limit] of Object.entries(budget.metrics)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(name)) {
      throw new Error("Invalid budget metric name.");
    }
    if (!isCount(limit?.monthlyLimit) || !isCount(limit?.maxGrowthFactor, 1)) {
      throw new Error(
        `${name}: monthlyLimit and maxGrowthFactor must be integers >= 0 and >= 1, respectively.`,
      );
    }
    if (
      !Object.hasOwn(current.metrics, name) ||
      !Object.hasOwn(history.metrics, name) ||
      !isCount(current.metrics[name]) ||
      !isCount(history.metrics[name])
    ) {
      throw new Error(
        `${name}: both measured counts must be nonnegative integers.`,
      );
    }
    const currentCount = BigInt(current.metrics[name]);
    const historyCount = BigInt(history.metrics[name]);
    const runs = BigInt(budget.maxRunsPerMonth);
    for (const [scenario, count] of [
      ["current", currentCount],
      ["history10x", historyCount],
    ]) {
      const monthly = count * runs;
      projections.push(
        `${name} ${scenario}: ${monthly} / ${limit.monthlyLimit} per month`,
      );
      if (monthly > BigInt(limit.monthlyLimit)) {
        errors.push(
          `${name} ${scenario}: monthly projection ${monthly} exceeds ${limit.monthlyLimit}.`,
        );
      }
    }
    if (historyCount > currentCount * BigInt(limit.maxGrowthFactor)) {
      errors.push(
        `${name}: 10× history measured ${historyCount}, exceeding ${limit.maxGrowthFactor}× the current count of ${currentCount}.`,
      );
    }
  }
  if (
    [...Object.keys(current.metrics), ...Object.keys(history.metrics)].some(
      (name) => !Object.hasOwn(budget.metrics, name),
    )
  ) {
    throw new Error("All reported metrics must have limits in the budget.");
  }
  return { errors, projections };
}

function readJson(file, option) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Could not read valid JSON from --${option}.`);
  }
}

function scanChanges(base) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base ?? "")) {
    throw new Error("--base requires a full Git commit SHA.");
  }
  const extensions = [
    "cjs",
    "go",
    "js",
    "jsx",
    "mjs",
    "php",
    "py",
    "rb",
    "rs",
    "sql",
    "ts",
    "tsx",
  ];
  let diff;
  try {
    diff = execFileSync(
      "git",
      [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=8",
        "--find-renames",
        "--diff-filter=AMR",
        `${base}...HEAD`,
        "--",
        ...extensions.map((extension) => `:(glob)**/*.${extension}`),
      ],
      {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    throw new Error(
      "Could not read the diff. Ensure Git is available and the checkout contains the base commit.",
    );
  }
  return scanDiff(diff);
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      budget: { type: "string" },
      report: { type: "string" },
    },
  });
  if (Boolean(values.budget) !== Boolean(values.report)) {
    throw new Error("--budget and --report must be supplied together.");
  }
  for (const finding of scanChanges(values.base)) {
    console.warn(`Review: ${finding}`);
  }
  if (!values.budget) {
    console.log("Diff scan complete. No usage budget was configured.");
    return;
  }
  const { errors, projections } = checkUsage(
    readJson(values.budget, "budget"),
    readJson(values.report, "report"),
  );
  console.log(projections.join("\n"));
  if (errors.length) throw new Error(errors.join("\n"));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
