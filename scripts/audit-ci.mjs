import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { inspect, blocking } from "./ci-policy.mjs";

// Read Git objects only. Never check out, import or execute audited code.
const query = `query($cursor:String){
 organization(login:"acecore-systems"){
 repositories(first:15,after:$cursor,isArchived:false,orderBy:{field:NAME,direction:ASC}){
 totalCount pageInfo{hasNextPage endCursor}
 nodes{name isEmpty defaultBranchRef{name target{oid}}
 root:object(expression:"HEAD:"){...on Tree{entries{name}}}
 gh:object(expression:"HEAD:.github"){...on Tree{entries{name}}}
 docs:object(expression:"HEAD:docs"){...on Tree{entries{name}}}
 workflows:object(expression:"HEAD:.github/workflows"){...on Tree{entries{name type object{...on Blob{isBinary isTruncated text}}}}}
 }
 }
 }
}`;
function page(cursor) {
  const args = [
    "api",
    "graphql",
    "--hostname",
    "github.com",
    "-f",
    "query=" + query,
  ];
  if (cursor) args.push("-f", "cursor=" + cursor);
  const result = JSON.parse(
    execFileSync("gh", args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 60000,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  if (result.errors) throw new Error("Incomplete GitHub response");
  return result.data.organization.repositories;
}
export function audit(fetchPage = page) {
  const rows = [];
  let cursor, total;
  do {
    const data = fetchPage(cursor);
    total ??= data.totalCount;
    if (data.totalCount !== total) throw new Error("Repository count changed");
    for (const repo of data.nodes) {
      if (!repo.isEmpty && (!repo.defaultBranchRef || !repo.root?.entries))
        throw new Error("Missing repository tree");
      const names = (tree) =>
        (tree?.entries ?? []).map((e) => e.name.toLowerCase());
      const root = names(repo.root),
        gh = names(repo.gh);
      if (gh.includes("workflows") && !repo.workflows?.entries)
        throw new Error("Missing workflow tree");
      const templates = [...root, ...gh, ...names(repo.docs)].some((n) =>
        /^pull_request_template(\.md|\.txt)?$/.test(n),
      );
      const workflows = (repo.workflows?.entries ?? [])
        .filter((e) => /\.ya?ml$/i.test(e.name))
        .map(({ name, object, type }) => {
          if (
            type !== "blob" ||
            object?.isBinary ||
            object?.isTruncated ||
            typeof object?.text !== "string"
          )
            throw new Error("Unreadable workflow");
          return { name, issues: inspect(object.text) };
        });
      rows.push({
        repo: repo.name,
        sha: repo.defaultBranchRef?.target.oid ?? null,
        localTemplate: templates,
        agentFile:
          root.includes("agents.md") ||
          gh.includes("copilot-instructions.md") ||
          root.includes("claude.md"),
        workflows,
      });
    }
    cursor = data.pageInfo.hasNextPage ? data.pageInfo.endCursor : null;
  } while (cursor);
  if (
    !total ||
    new Set(rows.map((r) => r.repo)).size !== total ||
    rows.length !== total
  )
    throw new Error("Incomplete repository inventory");
  return rows;
}
export function regressions(before, after) {
  if (!Array.isArray(before) || !before.length)
    throw new Error("Invalid inventory");
  const old = new Map(before.map((r) => [r.repo, r]));
  return after.flatMap((r) => {
    const workflows = new Map(
      (old.get(r.repo)?.workflows ?? []).map((w) => [w.name, w.issues]),
    );
    return r.workflows.flatMap((w) =>
      w.issues
        .filter((code) => !workflows.get(w.name)?.includes(code))
        .map((code) => ({
          repo: r.repo,
          file: w.name,
          code,
          blocking: blocking(code),
        })),
    );
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 0) console.log(JSON.stringify(audit(), null, 2));
    else if (args.length === 2) {
      const [before, after] = args.map((file) =>
        JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")),
      );
      const changes = regressions(before, after);
      console.log(JSON.stringify(changes, null, 2));
      if (changes.some((c) => c.blocking)) process.exitCode = 2;
    } else throw new Error("Expected two files");
  } catch {
    console.error(
      "Audit incomplete. Verify input files, gh access and repository inventory. No partial report written.",
    );
    process.exitCode = 1;
  }
}
