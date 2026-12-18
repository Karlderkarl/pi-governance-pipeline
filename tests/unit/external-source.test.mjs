// external-source.test.mjs — INV-24: an external issue source starts no run
// until a human, or --yes, has acknowledged it. Not even its command runs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { calls, commits, run, scenario } from "../fixtures/engine.mjs";
import { CONTRACT } from "../fixtures/project.mjs";

const COMMAND = "echo ran > .git/source-ran; echo 'one: external issue'";
const FORMS = {
	"trust: external": `{ command: "${COMMAND}", trust: external }`,
	"no trust given": `{ command: "${COMMAND}" }`,
	"!command": `"!${COMMAND}"`,
};
const project = (source) => scenario(undefined, { contract: CONTRACT.replace("source: tasks.md", `source: ${source}`) });

// The engine asks on process.stdin: a terminal that answers, or none.
async function withStdin(answer, action) {
	const original = Object.getOwnPropertyDescriptor(process, "stdin");
	const stdin = new PassThrough();
	stdin.isTTY = answer !== null;
	if (answer !== null) stdin.write(`${answer}\n`);
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	try {
		return await action();
	} finally {
		Object.defineProperty(process, "stdin", original);
	}
}

function assertNothingStarted(root, { rc, output }, why) {
	assert.equal(rc, 1, `${why}: ${output}`);
	assert.deepEqual(calls(root), [], `${why}: a model ran`);
	assert.ok(!existsSync(join(root, ".git", "source-ran")), `${why}: the source command ran`);
	assert.ok(!existsSync(join(root, ".pipeline", "state", "one.json")), `${why}: a budget was opened`);
	assert.equal(commits(root), 2, why);
}

test("without a terminal and without --yes, every external form refuses", async () => {
	for (const [name, source] of Object.entries(FORMS)) {
		const root = project(source);
		const result = await withStdin(null, () => run(root));
		assertNothingStarted(root, result, name);
		assert.match(result.output, /is external .*pass --yes/);
	}
});

test("an ISSUE_SOURCE command from the environment is external too", async () => {
	const root = scenario();
	const result = await withStdin(null, () => run(root, { env: { ISSUE_SOURCE: `!${COMMAND}` } }));
	assertNothingStarted(root, result, "ISSUE_SOURCE");
});

test("a declined or empty answer at the terminal refuses", async () => {
	for (const answer of ["n", "", "no"]) {
		const root = project(FORMS["trust: external"]);
		const result = await withStdin(answer, () => run(root));
		assertNothingStarted(root, result, `answer "${answer}"`);
		assert.match(result.output, /aborted at the safety gate \(external issue source\)/);
	}
});

test("a confirmed answer or --yes starts the run", async () => {
	for (const [answer, flags] of [["y", {}], [null, { assumeYes: true }]]) {
		const root = project(FORMS["trust: external"]);
		const { rc, output } = await withStdin(answer, () => run(root, { flags }));
		assert.equal(rc, 0, output);
		assert.match(output, /^approved: one/m);
		assert.ok(existsSync(join(root, ".git", "source-ran")));
	}
});
