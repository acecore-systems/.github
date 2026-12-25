import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseDocument } from "yaml";

export function inspect(source) {
  const issues = new Set();
  const flag = (code) => issues.add(code);
  try {
    const doc = parseDocument(source, {
      uniqueKeys: true,
      merge: true,
      prettyErrors: false,
    });
    if (doc.errors.length || doc.warnings.length) return ["invalid-yaml"];
    const wf = doc.toJS({ maxAliasCount: 50 });
    if (
      !wf?.on ||
      !wf.jobs ||
      typeof wf.jobs !== "object" ||
      Array.isArray(wf.jobs) ||
      !Object.keys(wf.jobs).length
    )
      return ["invalid-workflow"];
    const events =
      typeof wf.on === "string"
        ? { [wf.on]: null }
        : Array.isArray(wf.on)
          ? Object.fromEntries(wf.on.map((x) => [x, null]))
          : wf.on;
    const pr = Object.hasOwn(events, "pull_request");
    const push = events.push ?? {};
    if (pr && Object.hasOwn(events, "push")) {
      if (
        (!push.branches &&
          !push.tags &&
          !push["tags-ignore"] &&
          !push["branches-ignore"]?.includes("**")) ||
        push.branches?.some((b) => b === "**" || b === "*")
      )
        flag("branch-overlap");
      if (
        !Object.values(wf.jobs).some(
          (job) =>
            job.steps?.some(
              (step) =>
                step.uses?.includes("/verified-merge") ||
                String(step.run).includes("verified-merge") ||
                String(step.if).includes("reuse"),
            ) || String(job.if).includes("reuse"),
        )
      )
        flag("review-merge");
    }
    const jobs = Object.values(wf.jobs);
    if (pr && ![wf, ...jobs].some((x) => x.concurrency?.["cancel-in-progress"]))
      flag("review-cancellation");
    for (const job of jobs) {
      if (job.uses) continue;
      if (!job["timeout-minutes"] || Number(job["timeout-minutes"]) <= 0)
        flag("missing-timeout");
      if (/(windows|macos)-/.test(String(job["runs-on"])))
        flag("review-runner");
      for (const step of job.steps ?? [])
        if (
          /^actions\/upload-artifact@/.test(step.uses) &&
          !step.with?.["retention-days"]
        )
          flag("review-retention");
    }
    for (const item of events.schedule ?? []) {
      const [minute, hour] = item.cron.trim().split(/\s+/);
      if (
        hour === "*" &&
        (minute === "*" ||
          minute.includes(",") ||
          minute.includes("-") ||
          Number(minute.split("/")[1]) < 60)
      )
        flag("review-frequency");
    }
  } catch {
    return ["invalid-workflow"];
  }
  return [...issues].sort();
}
export const blocking = (code) =>
  [
    "invalid-yaml",
    "invalid-workflow",
    "branch-overlap",
    "missing-timeout",
  ].includes(code);
export function checkLocal(dir) {
  for (const path of [".github", dir])
    if (lstatSync(path).isSymbolicLink()) throw new Error("Unexpected symlink");
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name));
  if (!files.length) throw new Error("No workflows found");
  let failed = false;
  for (const name of files) {
    const file = join(dir, name);
    if (!lstatSync(file).isFile()) throw new Error("Expected a workflow file");
    for (const code of inspect(readFileSync(file, "utf8"))) {
      console.log(JSON.stringify({ name, code, blocking: blocking(code) }));
      if (blocking(code)) failed = true;
    }
  }
  return failed;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (checkLocal(".github/workflows")) process.exitCode = 1;
}
