import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const oid = (value) => /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
export async function verified(env, tree, read) {
  const {
    GITHUB_SHA: sha,
    BEFORE: base,
    GITHUB_REPOSITORY: repo,
    DEFAULT_BRANCH: branch,
    GITHUB_REF: ref,
  } = env;
  const prefix = repo + "/.github/workflows/";
  const suffix = "@" + ref;
  const workflow = env.GITHUB_WORKFLOW_REF;
  if (
    env.GITHUB_EVENT_NAME !== "push" ||
    !branch ||
    ref !== "refs/heads/" + branch ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    env.FORCED !== "false" ||
    !oid(base) ||
    !oid(sha) ||
    !oid(tree) ||
    !workflow.startsWith(prefix) ||
    !workflow.endsWith(suffix)
  )
    return false;
  const file = workflow.slice(prefix.length, -suffix.length);
  if (!/^[\w.-]+\.ya?ml$/.test(file)) return false;
  const pulls = await read(`commits/${sha}/pulls`);
  if (pulls.length !== 1) return false;
  const [pr] = pulls;
  if (
    !pr.merged_at ||
    pr.merge_commit_sha !== sha ||
    pr.base.ref !== branch ||
    pr.base.repo.full_name !== repo ||
    pr.head.repo?.full_name !== repo ||
    !oid(pr.head.sha)
  )
    return false;
  const { workflow_runs: runs } = await read(
    `actions/workflows/${file}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=1`,
  );
  const run = runs[0];
  if (
    run?.conclusion !== "success" ||
    run.event !== "pull_request" ||
    run.path !== ".github/workflows/" + file ||
    run.head_sha !== pr.head.sha ||
    run.head_repository?.full_name !== repo ||
    run.display_title !== `PR #${pr.number} base ${base}`
  )
    return false;
  if ((await read(`git/commits/${pr.head.sha}`)).tree.sha !== tree)
    return false;
  const { jobs, total_count } = await read(
    `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (total_count !== jobs.length) return false;
  const matching = jobs.filter((j) => j.name === env.EXPECTED_JOB);
  if (matching.length !== 1 || matching[0].conclusion !== "success")
    return false;
  const steps = matching[0].steps.filter((s) => s.name === env.EXPECTED_STEP);
  return steps.length === 1 && steps[0].conclusion === "success";
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const env = process.env;
  let reuse = false;
  try {
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    reuse = await verified(env, tree, async (path) => {
      const response = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`,
        {
          headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!response.ok) throw new Error("Missing evidence");
      return response.json();
    });
  } catch {
    console.log("Missing evidence. Running all checks.");
  }
  appendFileSync(env.GITHUB_OUTPUT, `reuse=${reuse}\n`);
  console.log(reuse ? "Verified PR checks on this tree." : "Running checks.");
}
