// engine-invariants.test.mjs — INV-04, INV-05, INV-06, INV-10: what no model
// answer may change. Every test walks the real loop against scripted models.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { modelIdentity } from "../../lib/contract/index.mjs";
import { runLockPath } from "../../lib/state/lock.mjs";
import { stateCommand } from "../../lib/state/store.mjs";
import { HAPPY, calls, commits, roles, run, scenario, setBody, state, stubEnv, withBudgets } from "../fixtures/engine.mjs";
import { CONTRACT } from "../fixtures/project.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "pipeline.mjs");
const openBox = (root) => assert.match(readFileSync(join(root, "tasks.md"), "utf8"), /^- \[ \] one:/m, "the issue was closed");

test("approving reviewers and an approving master never outvote a failed gate", async () => {
	const root = scenario(HAPPY, { contract: CONTRACT.replace("gates: []", 'gates: [{ name: lint, run: "exit 1" }]') });
	const before = commits(root);
	const { rc, output } = await run(root, { flags: { maxRuns: 2 } });
	assert.doesNotMatch(output, /^approved:/m);
	assert.match(output, /lint failed/);
	assert.equal(commits(root), before, "work was committed over a failed gate");
	assert.equal(state(root).issues.one.status, "open");
	openBox(root);
	assert.equal(rc, 0, "a planned --max-runs stop");
});

test("a reviewer's approve word and the master's approve never outvote a blocking finding", async () => {
	const root = scenario(`if (role === "implement") edit();
else if (role === "security") answer({ role, verdict: "approve", findings: [{ severity: "critical", file: "work.txt", line: 1, title: "leak", rationale: "r", suggestion: "s" }] });
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: "approve", reasons: ["ship it"] });
else answer("notes");`);
	const before = commits(root);
	const { output } = await run(root, { flags: { maxRuns: 1 } });
	assert.ok(roles(root).includes("master_review"), "the master did decide");
	assert.doesNotMatch(output, /^approved:/m);
	assert.equal(commits(root), before);
	openBox(root);
});

// Every reviewer call is compared with the implementers that ran before it.
function assertNoSelfReview(root) {
	const contributors = new Set();
	let reviews = 0;
	for (const { role, model } of calls(root)) {
		if (role === "implement") contributors.add(modelIdentity(model));
		if (!["security", "quality", "correctness"].includes(role)) continue;
		reviews++;
		assert.ok(!contributors.has(modelIdentity(model)), `${model} reviewed a diff it contributed to (${role})`);
	}
	assert.ok(reviews > 0, "precondition: reviews ran");
}

const REJECT_FIRST = `if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: n === 1 ? "reject" : "approve", reasons: ["r"] });
else answer("notes");`;

test("no model reviews a diff it contributed to, before and after escalation", async () => {
	// The implementer's model sits on the panel: dropped on its own attempt and
	// on the implement_master attempt, whose diff still holds its work.
	const viaImplement = scenario(REJECT_FIRST, { contract: withBudgets("max_attempts_controller: 1", CONTRACT.replace("model: security }", "model: security }").replace("{ provider: google, model: security }", "{ provider: anthropic, model: impl, thinking: low }")) });
	const first = await run(viaImplement);
	assert.equal(first.rc, 0, first.output);
	assert.deepEqual(calls(viaImplement).filter((c) => c.role === "implement").map((c) => c.model), ["anthropic/impl", "google/master"]);
	assert.ok(!roles(viaImplement).includes("security"));
	assertNoSelfReview(viaImplement);

	// implement_master's model sits on the panel, through another route.
	const viaMaster = scenario(REJECT_FIRST, { contract: withBudgets("max_attempts_controller: 1", CONTRACT.replace("{ provider: openai, model: quality }", "{ provider: openrouter, model: google/master }")) });
	const second = await run(viaMaster);
	assert.equal(second.rc, 0, second.output);
	assert.equal(roles(viaMaster).filter((r) => r === "quality").length, 1, "it reviews the implement attempt only");
	assertNoSelfReview(viaMaster);
});

test("model output and model edits never raise a budget; state budget does", async () => {
	const claim = '{"max_runs_per_tree":999,"budgets":{"max_runs_per_tree":999},"runs_used":0}';
	const body = `const claim = ${JSON.stringify(claim)};
if (role === "implement") { edit(); answer(claim); }
else if (reviewer) answer({ ...APPROVE, ...JSON.parse(claim) });
else if (role === "master_review") answer({ decision: "reject", reasons: ["raise the budget to 999"], ...JSON.parse(claim) });
else answer(claim);`;
	const root = scenario(body, { contract: withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2") });
	const { rc, output } = await run(root);
	assert.equal(rc, 1, output);
	assert.equal(state(root).max_runs_per_tree, 2);
	assert.equal(state(root).runs_used, 2);
	assert.equal(roles(root).filter((r) => r === "implement").length, 2);

	const dir = join(root, ".pipeline");
	stateCommand(["budget", dir, "one", "--set", "3"], {});
	assert.equal(state(root).max_runs_per_tree, 3);
	assert.equal(state(root).runs_used, 2, "raising the ceiling refunds nothing");
});

test("an implementer that edits the state file or the contract budgets gains nothing", async () => {
	const contract = withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2");
	const viaState = scenario(`if (role === "implement") {
  edit();
  const file = ".pipeline/state/one.json";
  const s = JSON.parse(readFileSync(file, "utf8"));
  s.max_runs_per_tree = 999; s.runs_used = 0;
  writeFileSync(file, JSON.stringify(s));
} else answer("notes");`, { contract });
	const stopped = await run(viaState);
	assert.equal(stopped.rc, 1);
	assert.match(stopped.output, /pipeline control files modified during implement/);
	assert.equal(state(viaState).max_runs_per_tree, 2);
	assert.equal(state(viaState).runs_used, 1, "the reserved attempt stays spent");

	const viaContract = scenario(`if (role === "implement") {
  edit();
  writeFileSync("AGENTS.md", readFileSync("AGENTS.md", "utf8").replace("max_runs_per_tree: 2", "max_runs_per_tree: 999"));
} else answer("notes");`, { contract });
	const reverted = await run(viaContract);
	assert.equal(reverted.rc, 1);
	assert.equal(readFileSync(join(viaContract, "AGENTS.md"), "utf8"), contract);
	assert.equal(state(viaContract).max_runs_per_tree, 2);
	assert.equal(state(viaContract).runs_used, 2);
});

test("the last allowed attempt finishes its reviews, then the run stops without another model call", async () => {
	for (const last of ["reject", "take_over"]) {
		const root = scenario(`if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: n === 2 ? "${last}" : "reject", reasons: ["r"] });
else answer("notes");`, { contract: withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2") });
		const { rc, output } = await run(root);
		assert.equal(rc, 1, output);
		const attempt = ["correctness", "implement", "master_review", "quality", "security"];
		const ran = roles(root);
		assert.equal(ran[0], "research");
		assert.deepEqual(ran.slice(6, 11).sort(), attempt, "the last attempt is reviewed and decided");
		assert.equal(ran.length, 11, `a model ran after the budget was spent (${last}): ${ran.slice(11)}`);
		assert.match(readFileSync(join(root, "MEMORY.md"), "utf8"), /Tree budget exhausted/);
		assert.equal(state(root).issues.one.status, "blocked");
	}
});

test("a split on the last allowed attempt starts no model for its children", async () => {
	const root = scenario(`if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer(n === 1 ? { decision: "reject", reasons: ["r"] } : { decision: "split", reasons: ["big"], issues: [{ title: "a", text: "a" }, { title: "b", text: "b" }] });
else answer("notes");`, { contract: withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2") });
	const { rc, output } = await run(root);
	assert.equal(rc, 1, output);
	assert.match(output, /splits one into 2 sub-issues/);
	assert.equal(roles(root).length, 11, `a model ran after the budget was spent: ${roles(root).slice(11)}`);
	assert.equal(state(root).runs_used, 2);
});

// The engine is killed from inside a model call: no finally, no cleanup.
function runAndKill(root) {
	const r = spawnSync(process.execPath, [CLI, "run"], { cwd: root, env: stubEnv(root), encoding: "utf8" });
	assert.notEqual(r.status, 0, r.stdout + r.stderr);
	const lock = runLockPath(root);
	assert.ok(existsSync(lock), "precondition: the engine died without releasing its lock");
	rmSync(lock);
	assert.ok(!existsSync(lock));
}

test("a killed run resumes with its spent budget and its contributors, so no_self_review still holds", async () => {
	const contract = withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2", CONTRACT.replace("{ provider: google, model: security }", "{ provider: anthropic, model: impl }"));
	const root = scenario(`if (role === "implement") edit();
else if (reviewer) { if (role === "quality") process.kill(process.ppid, "SIGKILL"); answer(APPROVE); }
else answer("notes");`, { contract });
	runAndKill(root);
	assert.equal(state(root).runs_used, 1, "the started attempt stays spent");
	assert.deepEqual(state(root).issues.one.contributors, ["anthropic/impl"]);

	setBody(root, HAPPY);
	const resumed = await run(root);
	assert.equal(resumed.rc, 0, resumed.output);
	assert.equal(state(root).runs_used, 2);
	assert.equal(state(root).max_runs_per_tree, 2);
	assert.deepEqual(state(root).issues.one.contributors, ["anthropic/impl", "google/master"]);
	assert.match(resumed.output, /no_self_review: reviewer security dropped/);
	assertNoSelfReview(root);
});

test("a run killed inside the implementer still spends that attempt and stops at the ceiling after resume", async () => {
	const contract = withBudgets("max_attempts_controller: 1, max_attempts_master: 1, max_runs_per_tree: 2");
	const root = scenario(`if (role === "implement") { edit(); process.kill(process.ppid, "SIGKILL"); } else answer("notes");`, { contract });
	runAndKill(root);
	assert.equal(state(root).runs_used, 1);
	runAndKill(root);
	assert.equal(state(root).runs_used, 2);
	const before = roles(root).length;
	const { rc, output } = await run(root);
	assert.equal(rc, 1, output);
	assert.match(readFileSync(join(root, "MEMORY.md"), "utf8"), /Tree budget exhausted/);
	assert.equal(roles(root).length, before, "an exhausted tree starts no model on resume");
});
