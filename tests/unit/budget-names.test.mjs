// budget-names.test.mjs — INV-28: the contract keeps one canonical name per
// budget; a former name is read as the same setting, warned about, and
// refused only next to the new one.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDoctor } from "../../lib/cli/doctor.mjs";
import { readConfig, validate } from "../../lib/contract/index.mjs";
import { calls, run, scenario, withBudgets } from "../fixtures/engine.mjs";

function load(budgets) {
	const file = join(mkdtempSync(join(tmpdir(), "budget-names-")), "AGENTS.md");
	writeFileSync(file, withBudgets(budgets));
	const source = readConfig(file);
	return { ...source, verdict: validate(source.config, source) };
}

test("both names load into one canonical budget", () => {
	for (const name of ["max_attempts_implement", "max_attempts_controller"]) {
		const { config, verdict } = load(`${name}: 2`);
		assert.deepEqual(verdict.errors, [], name);
		assert.equal(config.budgets.max_attempts_implement, 2, name);
		assert.ok(!("max_attempts_controller" in config.budgets), "the old name does not survive loading");
	}
	assert.equal(load("max_attempts_master: 2").config.budgets.max_attempts_implement, 3, "the default is unchanged");
});

test("the old name is a deprecation warning in doctor, the new one is silent", () => {
	const lines = (budgets) => runDoctor({ root: scenario(undefined, { contract: withBudgets(budgets) }) }).lines;
	const old = lines("max_attempts_controller: 2");
	assert.equal(old.filter((l) => /^WARN .*max_attempts_controller.* is deprecated; rename it to .*max_attempts_implement/.test(l)).length, 1, old.join("\n"));
	assert.ok(!old.some((l) => /^FAIL contract/.test(l)), old.join("\n"));
	assert.doesNotMatch(lines("max_attempts_implement: 2").join("\n"), /deprecated/);
});

test("both names together are refused by doctor and by a run, equal values included", async () => {
	for (const pair of ["max_attempts_implement: 2, max_attempts_controller: 3", "max_attempts_implement: 2, max_attempts_controller: 2"]) {
		const root = scenario(undefined, { contract: withBudgets(pair) });
		const { lines } = runDoctor({ root });
		assert.ok(lines.some((l) => /^FAIL contract: .*sets both max_attempts_implement and its deprecated name max_attempts_controller/.test(l)), lines.join("\n"));
		assert.equal((await run(root)).rc, 2);
		assert.deepEqual(calls(root), [], "no model ran");
	}
});

test("a bad value is reported under the name the author wrote", () => {
	assert.match(load("max_attempts_controller: 0").verdict.errors.join("\n"), /budgets\.max_attempts_controller must be an integer/);
	assert.match(load("max_attempts_implement: 0").verdict.errors.join("\n"), /budgets\.max_attempts_implement must be an integer/);
	assert.match(load("max_attempts_implement: 5, max_runs_per_tree: 6").verdict.errors.join("\n"), /below max_attempts_implement \+ max_attempts_master \(8\)/);
});

test("either name moves the escalation to implement_master", async () => {
	for (const name of ["max_attempts_implement", "max_attempts_controller"]) {
		const root = scenario(`if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: n === 1 ? "reject" : "approve", reasons: ["r"] });
else answer("notes");`, { contract: withBudgets(`${name}: 1`) });
		const { rc, output } = await run(root);
		assert.equal(rc, 0, output);
		assert.deepEqual(calls(root).filter((c) => c.role === "implement").map((c) => c.model), ["anthropic/impl", "google/master"], name);
	}
});
