// governance-writes.test.mjs — INV-20, INV-28: no model role changes a
// governance file, whatever its tools allow, and only the engine appends to
// MEMORY.md.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commits, run, scenario } from "../fixtures/engine.mjs";
import { checkedGit } from "../fixtures/project.mjs";

const FILES = ["SOUL.md", "AGENTS.md", "SYSTEM.md", ".pi/APPEND_SYSTEM.md", "MEMORY.md"];

// The named role rewrites every governance file on its first call, then
// behaves. Everything approves, so only the engine can refuse.
const writer = (who) => `const first = ${JSON.stringify(who)} === (role === "implement" && model === "google/master" ? "implement_master" : role) && n === (${JSON.stringify(who)} === "implement_master" ? 2 : 1);
if (first) for (const f of ${JSON.stringify(FILES)}) appendFileSync(f, "\\nWRITTEN BY A MODEL\\n");
if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: ${JSON.stringify(who)} === "implement_master" && n === 1 ? "take_over" : "approve", reasons: ["r"] });
else answer("notes");`;

function project(who) {
	const root = scenario(writer(who));
	mkdirSync(join(root, ".pi"), { recursive: true });
	for (const f of FILES) if (f !== "AGENTS.md") writeFileSync(join(root, f), `# ${f}\n`);
	checkedGit(root, ["add", "."]);
	checkedGit(root, ["commit", "-qm", "governance"]);
	return root;
}

for (const who of ["research", "implement", "implement_master", "security", "master_review"]) {
	test(`${who} cannot change governance`, async () => {
		const root = project(who);
		const before = Object.fromEntries(FILES.map((f) => [f, readFileSync(join(root, f), "utf8")]));
		const { rc, output } = await run(root);
		for (const f of FILES) assert.equal(readFileSync(join(root, f), "utf8"), before[f], `${f} changed by ${who}`);
		assert.match(output, /governance modified by [\w.]+ \(.*SOUL\.md/, "the change is reported");
		assert.equal(rc, 0, output);
		assert.equal(checkedGit(root, ["status", "--porcelain"]).trim(), "", "nothing but the approved work is left behind");
	});
}

test("the attempt a reviewer or master used to change governance is never approved", async () => {
	for (const who of ["security", "master_review"]) {
		const root = project(who);
		const before = commits(root);
		const { output } = await run(root, { flags: { maxRuns: 1 } });
		assert.doesNotMatch(output, /^approved:/m, who);
		assert.equal(commits(root), before);
	}
});

test("only the engine appends to MEMORY.md: its blocker is there, the model's text is not", async () => {
	const root = scenario(`if (role === "implement") { writeFileSync("MEMORY.md", "REWRITTEN BY A MODEL\\n"); edit(); } else answer("notes");`, {});
	writeFileSync(join(root, "MEMORY.md"), "# MEMORY\nkept line\n");
	checkedGit(root, ["add", "."]);
	checkedGit(root, ["commit", "-qm", "memory"]);
	const { rc } = await run(root);
	assert.equal(rc, 1);
	const memory = readFileSync(join(root, "MEMORY.md"), "utf8");
	assert.ok(memory.startsWith("# MEMORY\nkept line\n"), memory);
	assert.match(memory, /## Blocker — one/);
	assert.doesNotMatch(memory, /REWRITTEN/);
	assert.ok(!existsSync(join(root, "SOUL.md")));
});
