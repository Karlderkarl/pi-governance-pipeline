// token-budget.test.mjs — INV-31: every model call of a tree counts against
// max_tokens_per_tree, unknown usage pauses the run, and nothing changes for a
// contract without the key.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { formatStatus } from "../../lib/cli/status.mjs";
import { calls, commits, roles, run, scenario, setBody, state, withBudgets } from "../fixtures/engine.mjs";
import { budget, metered, reopen } from "../fixtures/metered.mjs";

const PER_ROLE = { research: [1, 2], implement: [10, 20], security: [100, 200], quality: [1000, 2000], correctness: [10000, 20000], master_review: [100000, 200000] };
const memory = (root) => readFileSync(join(root, "MEMORY.md"), "utf8");
const project = (tokens, limit, body, options = {}) => scenario(metered(tokens, body), { contract: withBudgets(`max_tokens_per_tree: ${limit}`), ...options });

test("without the key nothing is asked for, recorded or shown", async () => {
	const root = scenario(metered(PER_ROLE, `if (process.argv.includes("json")) throw new Error("usage asked for");\nif (role === "implement") edit();\nelse if (reviewer) answer(APPROVE);\nelse if (role === "master_review") answer({ decision: "approve", reasons: ["ok"] });\nelse answer("notes");`));
	const { rc, output } = await run(root);
	assert.equal(rc, 0, output);
	assert.deepEqual(Object.keys(state(root)), ["root_id", "runs_used", "max_runs_per_tree", "depth", "issues"]);
	assert.doesNotMatch(output + formatStatus({ one: state(root) }), /token|usage|minutes/i);
	assert.equal(budget(root).out, '{"runs_used":1,"runs_left":24}\n');
});

test("research, implement, every parallel reviewer, a retry and the master are all counted, once", async () => {
	const root = project(PER_ROLE, 10_000_000, `if (role === "implement") edit();
else if (role === "quality" && n === 1) answer("no json here");
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: "approve", reasons: ["ok"] });
else answer("notes");`);
	const { rc, output } = await run(root);
	assert.equal(rc, 0, output);
	assert.equal(calls(root).length, 7);
	assert.deepEqual(state(root).usage, { calls: 7, input_tokens: 112111, output_tokens: 224222, unknown_calls: 0, confirmed_unknown_calls: 0, pending_calls: 0 });
	assert.match(formatStatus({ one: state(root) }), /336333\/10000000 tokens\n/);
	assert.equal(JSON.parse(budget(root).out).tokens_left, 10_000_000 - 336333);
});

test("a call may overrun the budget; after it none starts, the issue blocks, and state budget resumes it", async () => {
	const root = project({ any: [400, 100] }, 900);
	const first = await run(root);
	assert.equal(first.rc, 1);
	assert.deepEqual(roles(root), ["research", "implement"], "1000 of 900 tokens: no reviewer starts");
	assert.match(first.output, /Token budget exhausted: the tree one used 1000 of 900 tokens/);
	assert.match(memory(root), /## Blocker — one[\s\S]*Token budget exhausted/);
	assert.equal(state(root).issues.one.status, "blocked");
	assert.equal(budget(root).rc, 3);

	assert.equal((await run(root)).rc, 0, "a blocked issue is skipped");
	assert.match(budget(root, "--set-tokens", "999").err, /cannot lower max_tokens_per_tree to 999; 1000 tokens already used/);
	assert.equal(budget(root, "--set-tokens", "100000").rc, 0);
	assert.equal(reopen(root), 0);
	assert.equal(state(root).issues.one.status, "open");
	const second = await run(root);
	assert.equal(second.rc, 0, second.output);
	assert.match(second.output, /^approved: one/m);
	assert.equal(state(root).usage.input_tokens + state(root).usage.output_tokens, 500 * calls(root).length);
});

test("the limit is frozen in the tree; a later contract edit does not move it", async () => {
	const root = project({ any: [400, 100] }, 900);
	await run(root);
	writeFileSync(join(root, "AGENTS.md"), withBudgets("max_tokens_per_tree: 5000000"));
	assert.equal(budget(root).rc, 3);
	assert.equal(state(root).max_tokens_per_tree, 900);
});

test("unknown usage pauses before the next call, names the reason, and waits for a human", async () => {
	const root = project({ any: [4, 1], implement: null }, 100000);
	const first = await run(root);
	assert.equal(first.rc, 1);
	assert.deepEqual(roles(root), ["research", "implement"]);
	assert.match(first.output, /warning: implement on anthropic\/impl reported no complete token usage; recorded as unknown/);
	assert.match(first.output, /error: Token usage unknown: 1 model call\(s\) of the tree one reported no complete usage.*Paused.*--confirm-usage/);
	const s = state(root);
	assert.deepEqual([s.issues.one.status, s.usage.unknown_calls, s.usage.input_tokens + s.usage.output_tokens], ["paused", 1, 5]);
	assert.match(formatStatus({ one: s }), /1 call\(s\) with unknown usage[\s\S]*paused.*Token usage unknown/);
	assert.match(readFileSync(join(root, "work.txt"), "utf8"), /change 1/, "the work is retained");

	const again = await run(root);
	assert.deepEqual([again.rc, calls(root).length], [1, 2], "a restart asks again and calls nobody");
	assert.equal(memory(root).match(/## Usage pause — one/g).length, 1);
	assert.equal(budget(root).rc, 3);

	setBody(root, metered({ any: [4, 1] }));
	assert.equal(budget(root, "--confirm-usage").rc, 0);
	const resumed = await run(root);
	assert.equal(resumed.rc, 0, resumed.output);
	assert.match(resumed.output, /usage pause resolved for one/);
	assert.deepEqual([state(root).usage.unknown_calls, state(root).usage.confirmed_unknown_calls], [1, 1], "confirmed, not forgotten");
});

test("an unknown last call finishes its issue and stops the run before the next one, in later runs too", async () => {
	const root = project({ any: [4, 1], master_review: null }, 100000, undefined, { tasks: "- [ ] one: first issue\n- [ ] two: second issue\n" });
	const first = await run(root);
	assert.equal(first.rc, 1, first.output);
	assert.match(first.output, /^approved: one/m);
	assert.match(first.output, /stopped: token usage unknown: 1 model call\(s\) of the tree one .*one --confirm-usage/);
	assert.match(first.output, /not started: two/);
	assert.equal(calls(root).length, 6);
	assert.equal((await run(root)).rc, 1);
	assert.equal(calls(root).length, 6, "a restart calls nobody");

	assert.equal(budget(root, "--confirm-usage").rc, 0);
	setBody(root, metered({ any: [4, 1] }));
	const resumed = await run(root);
	assert.equal(resumed.rc, 0, resumed.output);
	assert.match(resumed.output, /^approved: two/m);
});

test("a refused budget command changes nothing, and a query does not hide calls a killed run left", async () => {
	const root = project({ any: [4, 1], implement: null }, 100000);
	await run(root);
	const file = join(root, ".pipeline", "state", "one.json");
	const s = state(root);
	Object.assign(s, { runs_used: 2 });
	writeFileSync(file, JSON.stringify(s));
	for (const args of [["--confirm-usage", "--set", "1"], ["--set", "30", "--set-tokens", "1"], ["--confirm-usage", "--set-runtime", "5"]]) {
		const before = readFileSync(file, "utf8");
		assert.equal(budget(root, ...args).rc, 1, args.join(" "));
		assert.equal(readFileSync(file, "utf8"), before, args.join(" "));
	}
	assert.equal(budget(root, "--confirm-usage", "--set", "30", "--set-tokens", "200000").rc, 0);
	const all = state(root);
	assert.deepEqual([all.max_runs_per_tree, all.max_tokens_per_tree, all.usage.confirmed_unknown_calls], [30, 200000, 1]);
	assert.equal(budget(root).rc, 0);

	all.usage.pending_calls = 3;
	writeFileSync(file, JSON.stringify(all));
	const asked = budget(root);
	assert.deepEqual([asked.rc, JSON.parse(asked.out).pending_calls], [3, 3]);
	assert.match(formatStatus({ one: state(root) }), /3 started and not settled/);
});

test("a confirmation covers the calls it saw, not the next unknown one", async () => {
	const root = project({ any: [4, 1], implement: null }, 100000);
	await run(root);
	budget(root, "--confirm-usage");
	const { rc, output } = await run(root);
	assert.equal(rc, 1);
	assert.match(output, /Token usage unknown: 1 model call/);
});

test("a pause that ends in an exhausted budget blocks and drops the pause reason", async () => {
	const root = project({ any: [4, 1], implement: null }, 100000);
	await run(root);
	const s = state(root);
	s.usage.input_tokens = 200000;
	writeFileSync(join(root, ".pipeline", "state", "one.json"), JSON.stringify(s));
	const { rc, output } = await run(root);
	assert.equal(rc, 1);
	assert.match(output, /Token budget exhausted/);
	assert.deepEqual([state(root).issues.one.status, state(root).issues.one.usage_pause, calls(root).length], ["blocked", undefined, 2]);
});

test("without the token budget in the contract, unknown usage stops nothing", async () => {
	const root = project({ any: [4, 1], implement: null }, 100000);
	await run(root);
	writeFileSync(join(root, "AGENTS.md"), withBudgets("max_split_depth: 1"));
	const { rc, output } = await run(root);
	assert.equal(rc, 0, output);
	// The calls made meanwhile are on record as unknown, should the key return.
	assert.equal(state(root).usage.unknown_calls, 1 + calls(root).length - 2);
});

test("calls that a killed engine had started, and those before the budget existed, are unknown", async () => {
	const killed = project({ any: [4, 1] }, 100000, `if (role === "implement") { edit(); process.exit(0); }\nanswer("notes");`);
	await run(killed);
	const file = join(killed, ".pipeline", "state", "one.json");
	const s = state(killed);
	s.issues.one.status = "open";
	s.usage.pending_calls = 3;
	writeFileSync(file, JSON.stringify(s));
	const before = calls(killed).length;
	const resumed = await run(killed);
	assert.match(resumed.output, /Token usage unknown: 3 model call/);
	assert.equal(calls(killed).length, before);
	assert.equal(state(killed).usage.pending_calls, 0);

	const late = scenario(`if (role === "implement") edit();\nelse if (reviewer) answer(APPROVE);\nelse if (role === "master_review") answer({ decision: "reject", reasons: ["no"] });\nelse answer("notes");`);
	await run(late, { flags: { maxRuns: 1 } });
	writeFileSync(join(late, "AGENTS.md"), withBudgets("max_tokens_per_tree: 100000"));
	const counted = calls(late).length;
	assert.match((await run(late)).output, /Token usage unknown/);
	assert.equal(calls(late).length, counted);
});

test("sub-issues of a split spend the root's token budget", async () => {
	const body = `if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer(n === 1 ? { decision: "split", reasons: ["big"], issues: [{ title: "a", text: "a" }, { title: "b", text: "b" }] } : { decision: "approve", reasons: ["ok"] });
else answer("notes");`;
	// Six calls per issue, ten tokens each: the parent and the first child fit.
	const root = project({ any: [9, 1] }, 120, body);
	const { rc, output } = await run(root);
	assert.equal(rc, 1, output);
	assert.equal(calls(root).length, 12);
	const s = state(root);
	assert.equal(s.usage.input_tokens + s.usage.output_tokens, 120);
	const children = s.issues.one.children.map((id) => s.issues[id].status);
	assert.deepEqual(children, ["done", "blocked"]);
	assert.ok(commits(root) >= 3);
});
