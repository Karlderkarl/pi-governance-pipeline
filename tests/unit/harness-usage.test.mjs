// harness-usage.test.mjs — INV-31: what a harness reported about its tokens is
// counted once, and what it did not report is never read as zero.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { invokeRole, parseHarnessSpec } from "../../lib/harness/adapter.mjs";
import * as claude from "../../lib/harness/claude-code.mjs";
import * as pi from "../../lib/harness/pi.mjs";

const usage = (input, output, read = 0, write = 0, reasoning = undefined) => ({ input, output, cacheRead: read, cacheWrite: write, reasoning, totalTokens: input + output + read + write });
const ZERO = usage(0, 0);
const message = (u, text = "done", extra = {}) => ({ role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text }], usage: u, stopReason: "stop", ...extra });
const turn = (m) => [
	{ type: "message_start", message: { ...m, content: [], usage: ZERO } },
	{ type: "message_update", usage: m.usage, assistantMessageEvent: { type: "text_delta", delta: "x" } },
	{ type: "message_end", message: m },
	{ type: "turn_end", message: m, toolResults: [] },
];
const stream = (...events) => ({ stdout: Buffer.from([{ type: "session", version: 3, id: "x" }, ...events.flat(), { type: "agent_end", messages: events.flat().filter((e) => e.type === "message_end").map((e) => e.message) }].map((e) => JSON.stringify(e)).join("\n") + "\n") });

test("pi: every request counts once; cache counts as input and reasoning stays inside output", () => {
	const out = pi.parseOutput(stream(turn(message(usage(100, 20, 300, 40, 15), "first")), turn(message(usage(10, 5), "second"))));
	assert.deepEqual(out, { text: "second\n", usage: { input: 450, output: 25, complete: true } });
});

test("pi: a request without a report makes the sum a lower bound, not a smaller number", () => {
	for (const missing of [ZERO, undefined, { input: 5 }, usage(-5, 1)]) {
		const out = pi.parseOutput(stream(turn(message(usage(100, 20))), turn(message(missing))));
		assert.deepEqual(out.usage, { input: 100, output: 20, complete: false }, JSON.stringify(missing));
	}
	assert.deepEqual(pi.parseOutput(stream(turn(message(usage(50, 0))))).usage, { input: 50, output: 0, complete: false }, "input alone says nothing about output");
	assert.deepEqual(pi.parseOutput(stream(turn(message(usage(50, 3), "", { stopReason: "error" })), turn(message(usage(50, 9))))).usage, { input: 100, output: 12, complete: false }, "a request that broke off midway");
	const whole = turn(message(usage(1, 1)));
	for (const [why, events] of Object.entries({
		"cut off inside a message": [whole, turn(message(usage(9, 9))).slice(0, 2)],
		"no request at all": [],
		"an unreadable line": [whole, "{broken"],
		"a failed summary": [{ type: "compaction_end", errorMessage: "overloaded" }, whole],
		"a repeated summary": [{ type: "summarization_retry_attempt_start" }, whole],
	})) assert.equal(pi.parseOutput(stream(events)).usage.complete, false, why);
	assert.deepEqual(pi.parseOutput(stream([{ type: "compaction_end", result: { summary: "s", usage: usage(7, 3) } }], whole)).usage, { input: 8, output: 4, complete: true });
});

test("pi: the answer and the failure are those of text mode", () => {
	const ended = (stopReason, errorMessage) => pi.parseOutput(stream(turn(message(usage(1, 1), "text", { stopReason, errorMessage }))));
	assert.deepEqual([ended("error", "529 overloaded").text, ended("error", "529 overloaded").failure], ["", "529 overloaded"]);
	assert.equal(ended("aborted").failure, "Request aborted");
	assert.equal(ended("length").text, "text\n");
	assert.match(ended("length").failure, /truncated/);
	assert.equal(pi.parseOutput(stream(turn(message(usage(1, 1))), [{ type: "message_end", message: { role: "toolResult", content: [] } }])).text, "");
	assert.deepEqual(pi.parseOutput({ stdout: Buffer.from('{"verdict":"approve"}') }), { text: '{"verdict":"approve"}' }, "plain output stays plain output");
});

test("pi: the event stream is asked for only when usage is", () => {
	const plain = { isolation: "judge", model: "a/b", trusted: false };
	assert.ok(!pi.buildArgs(plain).includes("--mode"));
	const args = pi.buildArgs({ ...plain, usage: true });
	assert.equal(args[args.indexOf("--mode") + 1], "json");
	assert.deepEqual(args.filter((a) => !["--mode", "json"].includes(a)), pi.buildArgs(plain));
});

test("claude: all models of the process, cache included, or nothing", () => {
	const parse = (extra) => claude.parseOutput({ stdout: Buffer.from(JSON.stringify({ type: "result", result: "ok", ...extra })) });
	const single = { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 85, output_tokens: 7, server_tool_use: { web_search_requests: 1 } };
	assert.deepEqual(parse({ usage: single }).usage, { input: 100, output: 7, complete: true });
	const perModel = { a: { inputTokens: 10, outputTokens: 7, cacheCreationInputTokens: 90, contextWindow: 200000, maxOutputTokens: 64000, costUSD: 1 }, b: { inputTokens: 3, outputTokens: 1 } };
	assert.deepEqual(parse({ usage: single, modelUsage: perModel }).usage, { input: 103, output: 8, complete: true });
	assert.deepEqual(parse({ usage: { ...single, cache_read_input_tokens: null } }).usage, { input: 15, output: 7, complete: true }, "no cache is not a gap");
	for (const [extra, input, output] of [
		[{ usage: { input_tokens: 25 } }, 25, 0],
		[{ usage: { output_tokens: 7 } }, 0, 7],
		[{ usage: { input_tokens: 25, output_tokens: null } }, 25, 0],
		[{ usage: { input_tokens: 25, output_tokens: 7, cache_read_input_tokens: "9" } }, 25, 7],
		[{ usage: single, modelUsage: { ...perModel, c: { inputTokens: 4 } } }, 107, 8],
		[{ usage: single, is_error: true }, 100, 7],
	]) assert.deepEqual(parse(extra).usage, { input, output, complete: false }, JSON.stringify(extra));
	for (const extra of [{}, { usage: {} }, { usage: { input_tokens: 0, output_tokens: 0 } }]) assert.equal(parse(extra).usage, undefined);
});

async function invoke(body, options = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pipeline-usage-"));
	const stub = join(dir, "pi.mjs");
	writeFileSync(stub, body);
	const outPath = join(dir, "answer");
	const result = await invokeRole({ spec: parseHarnessSpec("pi"), role: "research", model: "a/b", promptText: "p", outPath, cwd: dir, trusted: false, timeoutMs: 0, env: { ...process.env, PIPELINE_PI_BIN: stub }, usage: true, ...options });
	return { ...result, text: readFileSync(outPath, "utf8") };
}
const print = (events) => `process.stdout.write(${JSON.stringify(stream(events).stdout.toString())});`;

test("invokeRole: a failed request fails the role, and no process is no call", async () => {
	const good = print(turn(message(usage(3, 4))));
	assert.deepEqual((await invoke(good)).usage, { input: 3, output: 4, complete: true });
	const failed = await invoke(print(turn(message(ZERO, "", { stopReason: "error", errorMessage: "401 bad key" }))));
	assert.deepEqual([failed.status, failed.firstLine, failed.text, failed.usage.complete], [1, "401 bad key", "", false]);
	assert.equal((await invoke(`${good} process.exitCode = 3;`)).usage.complete, false);
	assert.equal((await invoke("console.log('plain');")).usage, null);
	const hung = await invoke(`${good} setTimeout(() => {}, 60000);`, { timeoutMs: 1500 });
	assert.deepEqual([hung.status, hung.usage], [124, { input: 3, output: 4, complete: false }]);
	assert.equal((await invoke(good, { env: { PATH: "", PIPELINE_PI_BIN: "/nowhere/pi" } })).usage, false);
});
