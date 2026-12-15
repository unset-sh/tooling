import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runBlocks } from "./repo.mjs";

const workflow = new URL("../workflows/shared/ci/branch-policy.yml", import.meta.url);
const repository = "unset-sh/example";

function pullRequest(base = "staging", head = "feature", headRepository = repository) {
  return { repository: { full_name: repository }, pull_request: {
    base: { ref: base, repo: { full_name: repository } },
    head: { ref: head, repo: { full_name: headRepository } },
  } };
}

function run(t, event, eventName = "pull_request", flow = "staged", workBranches = "staging") {
  assert.ok(existsSync(workflow), "the reusable branch-policy workflow must exist");
  const [version, ...scripts] = runBlocks(readFileSync(workflow, "utf8"));
  assert.equal(version, 'test "$(bun --version)" = 1.4.4', "the policy runs on the pinned Bun, not the runner's latest");
  assert.ok(scripts[0].includes("const { readFileSync }"), "exercise the complete ordinary PR policy check");
  const folder = mkdtempSync(join(tmpdir(), "branch-policy-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const eventPath = join(folder, "event.json");
  writeFileSync(eventPath, typeof event === "string" ? event : JSON.stringify(event));
  // GitHub writes the step to a file and runs `bun {0}` on it, as this does.
  const script = join(folder, "policy");
  writeFileSync(script, scripts[0]);
  return spawnSync(process.execPath, [script], {
    cwd: folder, encoding: "utf8", env: {
      GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: eventName, GITHUB_REPOSITORY: repository,
      ...(flow === null ? {} : { FLOW: flow }),
      ...(workBranches === null ? {} : { WORK_BRANCHES: workBranches }),
    },
  });
}

test("feature work and fork contributions can target staging", (t) => {
  for (const headRepository of [repository, "contributor/example"]) {
    const result = run(t, pullRequest("staging", "feature", headRepository));
    assert.equal(result.status, 0, result.stderr);
  }
});

test("only same-repository staging can promote to main", (t) => {
  const accepted = run(t, pullRequest("main", "staging"));
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const event of [pullRequest("main", "feature"), pullRequest("main", "staging", "contributor/example")]) {
    const result = run(t, event);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /same-repository staging/);
  }
});

test("the policy step reads its flow only from the workflow input, defaulting to staged", () => {
  const yaml = readFileSync(workflow, "utf8");
  assert.match(yaml, /\n      flow:\n(?:        #.*\n)*        type: string\n        default: staged\n/);
  assert.match(yaml, /\n        env:\n          FLOW: \$\{\{ inputs\.flow \}\}\n/);
});

test("main flow accepts feature, fork and staging heads into main only", (t) => {
  for (const [head, headRepository] of [["feature", repository], ["feature", "contributor/example"], ["staging", repository]]) {
    const result = run(t, pullRequest("main", head, headRepository), "pull_request", "main");
    assert.equal(result.status, 0, result.stderr);
  }
  for (const base of ["staging", "master", "release"]) {
    const result = run(t, pullRequest(base), "pull_request", "main");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must target main/);
  }
  assert.equal(run(t, pullRequest("main"), "push", "main").status, 1);
});

test("the policy step reads its work branches only from the workflow input, defaulting to staging", () => {
  const yaml = readFileSync(workflow, "utf8");
  assert.match(yaml, /\n      work-branches:\n(?:        #.*\n)*        type: string\n        default: staging\n/);
  assert.match(yaml, /\n          WORK_BRANCHES: \$\{\{ inputs\.work-branches \}\}\n/);
});

test("listed work branches accept feature and fork work and merge queues in the staged flow", (t) => {
  for (const base of ["staging", "chat"]) {
    for (const headRepository of [repository, "contributor/example"]) {
      const result = run(t, pullRequest(base, "feature", headRepository), "pull_request", "staged", "staging,chat");
      assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(run(t, mergeGroup(base), "merge_group", "staged", "staging,chat").status, 0);
  }
  const unlisted = run(t, pullRequest("chat"));
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stderr, /must target staging or main/);
  assert.equal(run(t, mergeGroup("chat"), "merge_group").status, 1);
  const promotion = run(t, pullRequest("main", "chat"), "pull_request", "staged", "staging,chat");
  assert.equal(promotion.status, 1);
  assert.match(promotion.stderr, /same-repository staging/);
  const queuedPromotion = run(t, mergeGroup("main"), "merge_group", "staged", "staging,chat");
  assert.equal(queuedPromotion.status, 1);
  assert.match(queuedPromotion.stderr, /promote to main by pull request/);
});

test("missing or malformed work branches fail closed", (t) => {
  for (const workBranches of [null, "", "main", "staging,main", "staging,", ",staging", "staging,staging", "Staging",
    "staging, chat", "feat/x", "-chat", "chat-", "a--b"]) {
    for (const event of [pullRequest("staging"), pullRequest("main", "staging")]) {
      const result = run(t, event, "pull_request", "staged", workBranches);
      assert.equal(result.status, 1, String(workBranches));
      assert.match(result.stderr, /Invalid work branches/);
    }
  }
});

test("a missing or unknown flow fails closed", (t) => {
  for (const flow of [null, "", "Main", "staged ", "release"]) {
    for (const event of [pullRequest("staging"), pullRequest("main", "staging")]) {
      const result = run(t, event, "pull_request", flow);
      assert.equal(result.status, 1, String(flow));
      assert.match(result.stderr, /Unknown branch flow/);
    }
  }
});

function mergeGroup(base = "staging", head = `refs/heads/gh-readonly-queue/${base}/pr-9-${"a".repeat(40)}`) {
  return { repository: { full_name: repository }, merge_group: {
    base_ref: `refs/heads/${base}`, head_ref: head, head_sha: "b".repeat(40),
  } };
}

test("a merge-queue entry into staging passes the staged flow, and into main only the main flow", (t) => {
  assert.equal(run(t, mergeGroup("staging"), "merge_group").status, 0);
  const promotion = run(t, mergeGroup("main"), "merge_group");
  assert.equal(promotion.status, 1);
  assert.match(promotion.stderr, /promote to main by pull request/);
  assert.equal(run(t, mergeGroup("main"), "merge_group", "main").status, 0);
  const wrong = run(t, mergeGroup("staging"), "merge_group", "main");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /must target main/);
  for (const flow of [null, "release"]) assert.match(run(t, mergeGroup(), "merge_group", flow).stderr, /Unknown branch flow/);
});

test("a merge-queue entry without its queue ref, head or repository fails closed", (t) => {
  const invalid = [null, {}, { repository: { full_name: repository } }, mergeGroup("master"), mergeGroup("release"),
    mergeGroup("staging", "refs/heads/feature"), mergeGroup("staging", `refs/heads/gh-readonly-queue/main/pr-9-${"a".repeat(40)}`)];
  const noHead = mergeGroup();
  delete noHead.merge_group.head_sha;
  const otherRepository = mergeGroup();
  otherRepository.repository.full_name = "other/example";
  invalid.push(noHead, otherRepository, pullRequest());
  for (const event of invalid) assert.equal(run(t, event, "merge_group").status, 1, JSON.stringify(event));
  // A pull_request event shaped like a merge group is still checked as a pull request.
  assert.equal(run(t, mergeGroup(), "pull_request").status, 1);
});

test("unsupported PR bases and non-PR events cannot satisfy the check", (t) => {
  assert.equal(run(t, pullRequest("master")).status, 1);
  assert.equal(run(t, pullRequest("release")).status, 1);
  assert.equal(run(t, pullRequest(), "push").status, 1);
  assert.equal(run(t, pullRequest(), "pull_request_target").status, 1);
});

test("missing, malformed or mismatched PR metadata fails closed", (t) => {
  const invalid = [null, {}, "{", { repository: { full_name: repository } }];
  for (const field of ["base", "head"]) {
    for (const value of [null, {}, { ref: "staging" }, { ref: 5, repo: { full_name: repository } }]) {
      const event = pullRequest();
      event.pull_request[field] = value;
      invalid.push(event);
    }
  }
  const wrongBase = pullRequest();
  wrongBase.pull_request.base.repo.full_name = "other/example";
  invalid.push(wrongBase);
  const wrongRepository = pullRequest();
  wrongRepository.repository.full_name = "other/example";
  invalid.push(wrongRepository);
  for (const event of invalid) assert.equal(run(t, event).status, 1, JSON.stringify(event));
});

test("branch metadata is data, not executable shell text", (t) => {
  const result = run(t, pullRequest("staging", "$(exit 77);`exit 78`"));
  assert.equal(result.status, 0, result.stderr);
});

test("the anonymous dispatch loader refuses foreign identity before Git or any checkout", (t) => {
  const script = runBlocks(readFileSync(workflow, "utf8"))[2];
  const root = mkdtempSync(join(tmpdir(), "policy-loader-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const defaults = { PATH: process.env.PATH, GITHUB_REPOSITORY: "unset-sh/docs", GITHUB_REF: "refs/heads/automation/docs-tooling",
    GITHUB_SHA: "a".repeat(40), WORKFLOW_REPOSITORY: "unset-sh/tooling", WORKFLOW_SHA: "b".repeat(40),
    PULL_REQUEST: "12", EXPECTED_HEAD: "a".repeat(40), EXPECTED_BASE: "c".repeat(40), RUNNER_TEMP: root };
  for (const override of [{ WORKFLOW_REPOSITORY: "outside/tooling" }, { WORKFLOW_SHA: "main" }, { EXPECTED_HEAD: "main" },
    { GITHUB_REPOSITORY: "outside/docs" }, { GITHUB_REF: "refs/heads/feature" }, { PULL_REQUEST: "$(exit 77)" }, { GITHUB_SHA: "d".repeat(40) }]) {
    const result = spawnSync("bash", ["-c", script], { env: { ...defaults, ...override }, cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Invalid|Unsupported/);
  }
  assert.deepEqual(readdirSync(root), []);
});
