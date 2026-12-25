import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { inspect, blocking, checkLocal } from "../scripts/ci-policy.mjs";
import { audit, regressions } from "../scripts/audit-ci.mjs";
import { verified } from "../actions/verified-merge/verify.mjs";

const jobs =
  "jobs:\n  check:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps: [{run: echo}]\n";
test("detects broad triggers, not tag-only pushes or a bounded main", () => {
  for (const on of [
    "[push, pull_request]",
    "\n  push:\n  pull_request:",
    "\n  push: {branches: ['**']}\n  pull_request:",
  ])
    assert.deepEqual(inspect("on: " + on + "\n" + jobs).filter(blocking), [
      "branch-overlap",
    ]);
  for (const on of [
    "pull_request",
    "[pull_request, workflow_dispatch]",
    "{push: {tags: ['v*']}, pull_request: null}",
    "{push: {branches: [main]}, pull_request: null}",
  ])
    assert.deepEqual(inspect("on: " + on + "\n" + jobs).filter(blocking), []);
});
test("distinguishes mandatory checks and review hints", () => {
  assert.deepEqual(inspect("on: push\non: push\n" + jobs), ["invalid-yaml"]);
  assert.deepEqual(inspect("on: push\n"), ["invalid-workflow"]);
  assert.deepEqual(
    inspect("on: workflow_call\njobs:\n  child:\n    uses: ./reusable.yml"),
    [],
  );
  assert.deepEqual(
    inspect(
      "on: {schedule: [{cron: '*/10 * * * *'}]}\njobs:\n  check:\n    runs-on: windows-latest\n    steps: [{uses: actions/upload-artifact@v7}]",
    ),
    [
      "missing-timeout",
      "review-frequency",
      "review-retention",
      "review-runner",
    ],
  );
  assert.deepEqual(
    inspect("on: {push: {branches: [main]}, pull_request: null}\n" + jobs),
    ["review-cancellation", "review-merge"],
  );
});
test("starter and shared workflow pass the policy", () => {
  assert.equal(checkLocal(".github/workflows"), false);
  assert.deepEqual(
    inspect(readFileSync("workflow-templates/acecore-node.yml", "utf8")),
    [],
  );
  assert.ok(
    JSON.parse(readFileSync("workflow-templates/acecore-node.properties.json"))
      .name,
  );
});
test("organization audit handles pagination and does not print code", () => {
  const page = (cursor) => ({
    totalCount: 2,
    pageInfo: { hasNextPage: !cursor, endCursor: "next" },
    nodes: [
      cursor
        ? { name: "empty", isEmpty: true }
        : {
            name: "a",
            root: { entries: [] },
            gh: { entries: [{ name: "Pull_Request_Template.md" }] },
            defaultBranchRef: { target: { oid: "id" } },
            workflows: {
              entries: [
                {
                  name: "ci.yml",
                  type: "blob",
                  object: { text: "on: push\n" + jobs },
                },
              ],
            },
          },
    ],
  });
  const rows = audit(page);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].localTemplate, true);
  assert.equal(JSON.stringify(rows).includes("echo"), false);
  assert.throws(() => audit(() => page("next")));
  const truncated = page();
  truncated.nodes[0].workflows.entries[0].object.isTruncated = true;
  assert.throws(() => audit(() => truncated));
});
const sha = "a".repeat(40),
  base = "b".repeat(40),
  head = "c".repeat(40),
  tree = "d".repeat(40),
  repo = { full_name: "org/sample" };
const env = {
  GITHUB_SHA: sha,
  BEFORE: base,
  GITHUB_REPOSITORY: repo.full_name,
  DEFAULT_BRANCH: "main",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_RUN_ATTEMPT: "1",
  FORCED: "false",
  GITHUB_WORKFLOW_REF: "org/sample/.github/workflows/ci.yml@refs/heads/main",
  EXPECTED_JOB: "check",
  EXPECTED_STEP: "done",
};
const pr = {
  merged_at: "now",
  merge_commit_sha: sha,
  base: { ref: "main", repo },
  head: { repo, sha: head },
  number: 3,
};
const run = {
  conclusion: "success",
  event: "pull_request",
  path: ".github/workflows/ci.yml",
  head_sha: head,
  head_repository: repo,
  display_title: "PR #3 base " + base,
  id: 2,
  run_attempt: 3,
};
const job = {
  name: "check",
  conclusion: "success",
  steps: [{ name: "done", conclusion: "success" }],
};
async function verify({
  params = {},
  pulls = [pr],
  prior = run,
  jobs = [job],
  total = jobs.length,
  content = tree,
} = {}) {
  const replies = {
    [`commits/${sha}/pulls`]: pulls,
    [`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=1`]:
      { workflow_runs: [prior] },
    [`git/commits/${head}`]: { tree: { sha: content } },
    "actions/runs/2/attempts/3/jobs?per_page=100": { jobs, total_count: total },
  };
  return verified({ ...env, ...params }, tree, async (path) => replies[path]);
}
test("requires the original base, same tree, same source and completed suite", async () => {
  assert.equal(await verify(), true);
  for (const item of [
    { params: { GITHUB_EVENT_NAME: "workflow_dispatch" } },
    { params: { FORCED: "true" } },
    { params: { GITHUB_RUN_ATTEMPT: "2" } },
    { params: { BEFORE: "0".repeat(40) } },
    { pulls: [] },
    { pulls: [pr, pr] },
    { pulls: [{ ...pr, head: { ...pr.head, repo: null } }] },
    { prior: { ...run, display_title: "old" } },
    { prior: { ...run, path: "other" } },
    { prior: { ...run, conclusion: "failure" } },
    { jobs: [job, job] },
    { total: 101 },
    { jobs: [{ ...job, steps: [{ name: "done", conclusion: "skipped" }] }] },
    { content: base },
  ])
    assert.equal(await verify(item), false);
});

test("only new findings per repository and workflow cause alerts", () => {
  const before = [
    { repo: "a", workflows: [{ name: "pr.yml", issues: ["missing-timeout"] }] },
  ];
  const after = structuredClone(before);
  after[0].workflows[0].issues.push("review-runner");
  after.push({ repo: "b", workflows: before[0].workflows });
  assert.deepEqual(
    regressions(before, after).map((x) => [x.repo, x.code, x.blocking]),
    [
      ["a", "review-runner", false],
      ["b", "missing-timeout", true],
    ],
  );
  assert.deepEqual(regressions(before, before), []);
});
