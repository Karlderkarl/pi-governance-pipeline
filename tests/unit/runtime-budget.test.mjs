// runtime-budget.test.mjs — INV-31: active time counts against
// max_runtime_minutes, the time between runs does not; and what the contract,
// doctor, dry-run and state CLI say about both optional budgets.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDoctor } from "../../lib/cli/doctor.mjs";
import { formatStatus } from "../../lib/cli/status.mjs";
import { readConfig, validate } from "../../lib/contract/index.mjs";
import { calls, roles, run, scenario, state, stubEnv, withBudgets } from "../fixtures/engine.mjs";
import { budget, reopen } from "../fixtures/metered.mjs";

const MINUTE = 60_000;
// A clock that moves by `step` minutes whenever the engine looks at it.
const clock = (step, start = 0) => {
	let t = start;
	return () => (t += step * MINUTE);
};

test("the runtime budget stops before the next call, blocks like the tree budget, and is raised by state budget", async () => {
	const root = scenario(undefined, { contract: withBudgets("max_runtime_minutes: 30") });
	const first = await run(root, { now: clock(10) });
	assert.equal(first.rc, 1);
	assert.match(first.output, /Runtime budget exhausted: the tree one was active for 30 of 30 minutes/);
	const started = roles(root);
	assert.ok(started.length > 0 && !started.includes("master_review"), started.join());
	assert.equal(state(root).issues.one.status, "blocked");
	assert.deepEqual(Object.keys(state(root)).filter((k) => /usage|tokens/.test(k)), [], "no token accounting without its key");
	assert.equal(budget(root).rc, 3);
	assert.match(formatStatus({ one: state(root) }), /\/30 minutes active/);

	assert.match(budget(root, "--set-runtime", "5").err, /cannot lower max_runtime_minutes to 5/);
	assert.equal(budget(root, "--set-runtime", "600").rc, 0);
	assert.equal(reopen(root), 0);
	const second = await run(root, { now: clock(1) });
	assert.equal(second.rc, 0, second.output);
	assert.match(second.output, /^approved: one/m);
});

test("time between two runs is not active time", async () => {
	const root = scenario(`if (role === "implement") edit();\nelse if (reviewer) answer(APPROVE);\nelse if (role === "master_review") answer({ decision: n === 1 ? "reject" : "approve", reasons: ["x"] });\nelse answer("notes");`, { contract: withBudgets("max_runtime_minutes: 100") });
	await run(root, { flags: { maxRuns: 1 }, now: clock(1) });
	const before = state(root).runtime_ms;
	assert.ok(before > 0);
	// The next run starts a year later by the same clock.
	const { rc, output } = await run(root, { now: clock(1, 525_600 * MINUTE) });
	assert.equal(rc, 0, output);
	assert.ok(state(root).runtime_ms - before < 20 * MINUTE, `${state(root).runtime_ms - before}`);
});

test("a real clock records the time a role takes", async () => {
	const root = scenario(undefined, { contract: withBudgets("max_runtime_minutes: 100") });
	const started = performance.now();
	assert.equal((await run(root)).rc, 0);
	const { runtime_ms: ms } = state(root);
	assert.ok(ms > 100 && ms <= performance.now() - started, `${ms}`);
});

test("the contract takes both keys as optional positive integers", () => {
	const check = (budgets) => {
		const file = join(mkdtempSync(join(tmpdir(), "pipeline-contract-")), "AGENTS.md");
		writeFileSync(file, withBudgets(budgets));
		const source = readConfig(file);
		return { errors: validate(source.config, source).errors, warnings: source.warnings, budgets: source.config.budgets };
	};
	const none = check("max_split_depth: 1");
	assert.ok(!("max_tokens_per_tree" in none.budgets) && !("max_runtime_minutes" in none.budgets));
	const both = check("max_tokens_per_tree: 5000000, max_runtime_minutes: 240");
	assert.deepEqual([both.errors, both.warnings.filter((w) => /unknown contract key/.test(w))], [[], []]);
	for (const key of ["max_tokens_per_tree", "max_runtime_minutes"]) {
		for (const bad of ["0", "-1", "1.5", "5M", "true", "null"]) {
			assert.match(check(`${key}: ${bad}`).errors.join("\n"), new RegExp(`budgets\\.${key} must be an integer >= 1`), `${key}: ${bad}`);
		}
	}
});

test("a dry-run shows the configured limits and writes no state", async () => {
	const set = await run(scenario(undefined, { contract: withBudgets("max_tokens_per_tree: 5000000, max_runtime_minutes: 240") }), { flags: { dryRun: true } });
	assert.match(set.output, /^\[dry-run\] budgets: .*max_runs_per_tree 25.*max_tokens_per_tree 5000000, max_runtime_minutes 240$/m);
	const root = scenario();
	const unset = await run(root, { flags: { dryRun: true } });
	assert.match(unset.output, /max_tokens_per_tree not set, max_runtime_minutes not set$/m);
	assert.deepEqual(calls(root), []);
});

test("doctor warns about a provider without usage reports, only when a token budget is set", () => {
	const models = { providers: { google: { compat: { supportsUsageInStreaming: false } }, openai: { baseUrl: "http://127.0.0.1:1/v1" }, anthropic: { modelOverrides: { impl: { compat: { supportsUsageInStreaming: false } } } } } };
	const lines = (contract) => {
		const root = scenario(undefined, { contract });
		writeFileSync(join(root, "models.json"), JSON.stringify(models));
		return runDoctor({ root, env: stubEnv(root, { PI_CODING_AGENT_DIR: root }) }).lines.filter((l) => /max_tokens_per_tree/.test(l));
	};
	assert.deepEqual(lines(withBudgets("max_runtime_minutes: 5")), []);
	const found = lines(withBudgets("max_tokens_per_tree: 5"));
	assert.ok(found.every((l) => l.startsWith("WARN ")));
	assert.match(found.join("\n"), /provider google delivers no token usage.*\(implement_master, master_review, review\.security\)/);
	assert.match(found.join("\n"), /provider anthropic delivers no token usage.*\(implement\)/);
	assert.match(found.join("\n"), /provider openai is a custom endpoint.*\(research, review\.quality\)/);
	const unmapped = withBudgets("max_tokens_per_tree: 5").replace(/  research: .*\n/, "");
	assert.match(lines(unmapped).join("\n"), /no provider is configured.*\(research\)/);
});

test("state budget refuses what it cannot mean", async () => {
	const root = scenario();
	await run(root);
	for (const args of [["--set-tokens", "5"], ["--set-runtime", "5"], ["--confirm-usage"]]) {
		const r = budget(root, ...args);
		assert.equal(r.rc, 1, args.join(" "));
		assert.match(r.err, /is not set in the contract/);
	}
	assert.equal(budget(root, "--set-token", "5").rc, 1, "a misspelt flag is not a query");
	assert.equal(budget(root, "--set", "30").rc, 0);
});
