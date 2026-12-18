// model-ids.test.mjs — INV-30: an id its provider provably does not offer
// fails doctor and refuses a real run; anything short of proof only warns.
// Every answer comes from a mocked fetch.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { doctorCommand } from "../../lib/cli/doctor.mjs";
import { MODEL_LIST_TIMEOUT_MS, checkModelIds } from "../../lib/models/model-ids.mjs";
import { calls, run, scenario, stubEnv } from "../fixtures/engine.mjs";
import { CONTRACT } from "../fixtures/project.mjs";

const KEYS = { ANTHROPIC_API_KEY: "key-anthropic", OPENAI_API_KEY: "key-openai", GEMINI_API_KEY: "key-google", OPENROUTER_API_KEY: "key-openrouter" };
const agentDir = (models) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-agent-"));
	if (models !== undefined) writeFileSync(join(dir, "models.json"), typeof models === "string" ? models : JSON.stringify(models));
	return dir;
};
const ENV = { ...KEYS, PI_CODING_AGENT_DIR: agentDir() };

const anthropic = (ids, has_more = false) => ({ data: ids.map((id) => ({ id })), has_more });
const openai = (ids) => ({ object: "list", data: ids.map((id) => ({ id })) });
const google = (ids, nextPageToken) => ({ models: ids.map((id) => ({ name: `models/${id}` })), nextPageToken });
const openrouter = (ids, total = ids.length) => ({ data: ids.map((id) => ({ id, canonical_slug: `${id}-20260101` })), total_count: total, links: { next: null } });

// host fragment -> body, or a function for anything that is not a 200.
function mockFetch(bodies) {
	const requests = [];
	const fetchImpl = async (url, options) => {
		requests.push({ url, ...options });
		const body = Object.entries(bodies).find(([host]) => url.includes(host))?.[1];
		if (typeof body === "function") return body();
		if (body === undefined) throw new Error(`unexpected request ${url}`);
		return { ok: true, status: 200, json: async () => body };
	};
	return { fetchImpl, requests };
}

const config = (models) => ({ models });
const one = (provider, model) => config({ implement: { provider, model } });
const check = (cfg, bodies, env = ENV, extra = {}) => {
	const { fetchImpl, requests } = mockFetch(bodies);
	return checkModelIds(cfg, { env, fetchImpl, ...extra }).then((results) => ({ results, requests }));
};

test("a listed id passes and an id missing from a complete list fails, for every known provider", async () => {
	for (const [provider, host, body] of [
		["anthropic", "api.anthropic.com", anthropic(["claude-opus-5-5"])],
		["openai", "api.openai.com", openai(["gpt-6.1-sol"])],
		["google", "generativelanguage.googleapis.com", google(["gemini-4-argon"])],
		["openrouter", "openrouter.ai", openrouter(["z-ai/glm-5.3"])],
	]) {
		const listed = body.data?.[0].id ?? body.models[0].name.slice(7);
		const ok = await check(one(provider, listed), { [host]: body });
		assert.deepEqual(ok.results.map((r) => r.level), ["PASS"], provider);
		const bad = await check(one(provider, "nope-9.9"), { [host]: body });
		assert.deepEqual(bad.results.map((r) => r.level), ["FAIL"], provider);
		assert.match(bad.results[0].message, /nope-9\.9 \(implement\) does not exist/);
	}
});

test("each provider is asked once, whatever the number of roles, and never sees another's key", async () => {
	const cfg = config({
		research: { provider: "openai", model: "gpt-1" }, implement: { provider: "anthropic", model: "c-1" }, implement_master: { provider: "openai", model: "gpt-2" }, master_review: { provider: "anthropic", model: "c-2" },
		review: { security: { provider: "openai", model: "gpt-1" }, quality: { provider: "anthropic", model: "c-1", thinking: "high" }, correctness: { provider: "openai", model: "gpt-3:low" } },
	});
	const { results, requests } = await check(cfg, { "api.openai.com": openai(["gpt-1", "gpt-2"]), "api.anthropic.com": anthropic(["c-1", "c-2"]) });
	assert.equal(requests.length, 2);
	const fails = results.filter((r) => r.level === "FAIL");
	assert.equal(fails.length, 1);
	assert.match(fails[0].message, /openai\/gpt-3 \(review\.correctness\)/, "a thinking suffix is not part of the id");
	for (const r of requests) {
		const own = r.url.includes("anthropic") ? "key-anthropic" : "key-openai";
		const sent = JSON.stringify(r.headers);
		assert.ok(sent.includes(own) && !Object.values(KEYS).some((k) => k && k !== own && sent.includes(k)), sent);
		assert.ok(!r.url.includes("key-"), "no key in a URL");
		assert.equal(r.redirect, "error");
	}
	assert.doesNotMatch(JSON.stringify(results), /key-/);
});

test("every unclear case warns with its reason and never fails", async () => {
	const missing = "nope-9.9";
	const dead = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
	for (const [name, reason, cfg, bodies, env] of [
		["no list endpoint", /no model-list endpoint is known/, one("my-proxy", missing), {}],
		["no provider", /names no provider/, config({ implement: { model: missing } }), {}],
		["incomplete anthropic", /list is incomplete/, one("anthropic", missing), { anthropic: anthropic(["claude-1"], true) }],
		["incomplete google", /list is incomplete/, one("google", missing), { googleapis: google(["gemini-1"], "more") }],
		["incomplete openrouter", /list is incomplete/, one("openrouter", missing), { openrouter: openrouter(["a/b-1"], 2) }],
		["custom endpoint in models.json", /custom endpoint is configured \(baseUrl in pi's models\.json\)/, one("openai", missing), {}, { ...ENV, PI_CODING_AGENT_DIR: agentDir({ providers: { openai: { baseUrl: "http://localhost:1" } } }) }],
		["custom endpoint in the environment", /custom endpoint is configured \(ANTHROPIC_BASE_URL\)/, one("anthropic", missing), {}, { ...ENV, ANTHROPIC_BASE_URL: "http://localhost:1" }],
		["unreadable models.json", /models\.json cannot be parsed/, one("openai", missing), {}, { ...ENV, PI_CODING_AGENT_DIR: agentDir("{ // comment") }],
		["id of the operator's own", /defined in pi's models\.json/, one("openrouter", missing), { openrouter: openrouter(["a/b-1"]) }, { ...ENV, PI_CODING_AGENT_DIR: agentDir({ providers: { openrouter: { models: [{ id: missing }] } } }) }],
		["dated alias", /alias of claude-opus-4-5-20251101/, one("anthropic", "claude-opus-4-5"), { anthropic: anthropic(["claude-opus-4-5-20251101"]) }],
		["latest alias", /looks like an alias/, one("anthropic", "claude-3-5-haiku-latest"), { anthropic: anthropic(["claude-1"]) }],
		["family alias", /looks like an alias/, one("anthropic", "sonnet"), { anthropic: anthropic(["claude-1"]) }],
		["variant suffix", /variant or preset suffix/, one("openrouter", "a/b-1:nitro"), { openrouter: openrouter(["a/b-1"]) }],
		["permanent slug", /permanent name/, one("openrouter", "a/b-1-20260101"), { openrouter: openrouter(["a/b-1"]) }],
		["case", /only in case/, one("openai", "GPT-1"), { openai: openai(["gpt-1"]) }],
		["unreachable", /could not be fetched \(fetch failed, ENOTFOUND\)/, one("openai", missing), { openai: dead }],
		["server error", /HTTP 503/, one("openai", missing), { openai: () => ({ ok: false, status: 503 }) }],
		["rejected key", /HTTP 401/, one("openai", missing), { openai: () => ({ ok: false, status: 401 }) }],
		["not a list", /could not be fetched/, one("openai", missing), { openai: { object: "list" } }],
		["empty list", /not a model list/, one("openai", missing), { openai: openai([]) }],
		["no key", /no API key in OPENAI_API_KEY/, one("openai", missing), {}, { PI_CODING_AGENT_DIR: ENV.PI_CODING_AGENT_DIR }],
		["no OpenRouter key", /no API key in OPENROUTER_API_KEY, so only the public list/, one("openrouter", missing), { openrouter: openrouter(["a/b-1"]) }, { ...ENV, OPENROUTER_API_KEY: "" }],
		["custom endpoint of one model", /custom endpoint is configured \(baseUrl of this model/, one("openai", missing), {}, { ...ENV, PI_CODING_AGENT_DIR: agentDir({ providers: { openai: { modelOverrides: { [missing]: { baseUrl: "http://localhost:1" } } } } }) }],
		["custom endpoint of an own model", /custom endpoint is configured \(baseUrl of this model/, one("openai", "gpt-1"), {}, { ...ENV, PI_CODING_AGENT_DIR: agentDir({ providers: { openai: { models: [{ id: "gpt-1", baseUrl: "http://localhost:1" }] } } }) }],
		["offline", /PI_OFFLINE is set/, one("openai", missing), {}, { ...ENV, PI_OFFLINE: "1" }],
	]) {
		const { results, requests } = await check(cfg, bodies, env);
		assert.deepEqual(results.map((r) => r.level), ["WARN"], `${name}: ${JSON.stringify(results)}`);
		assert.match(results[0].message, reason, name);
		assert.ok(requests.length <= 1, `${name}: retried`);
	}
	assert.deepEqual((await check(config({}), {})).results, [], "unmapped roles have no id to check");
});

test("a custom endpoint of one model does not excuse the provider's other ids; the public OpenRouter list still confirms", async () => {
	const env = { ...ENV, PI_CODING_AGENT_DIR: agentDir({ providers: { openai: { modelOverrides: { "own-1": { baseUrl: "http://localhost:1" } } } } }) };
	const cfg = config({ implement: { provider: "openai", model: "own-1" }, research: { provider: "openai", model: "nope-2" } });
	const { results } = await check(cfg, { openai: openai(["gpt-1"]) }, env);
	assert.deepEqual(results.map((r) => r.level), ["WARN", "FAIL"]);
	assert.match(results[1].message, /openai\/nope-2/);
	const listed = await check(one("openrouter", "a/b-1"), { openrouter: openrouter(["a/b-1"]) }, { ...ENV, OPENROUTER_API_KEY: "" });
	assert.deepEqual(listed.results.map((r) => r.level), ["PASS"]);
});

test("the timeout covers headers and body, warns, and is not retried", async () => {
	assert.ok(MODEL_LIST_TIMEOUT_MS > 0 && MODEL_LIST_TIMEOUT_MS <= 30_000);
	const never = () => new Promise(() => {});
	for (const body of [never, () => ({ ok: true, status: 200, json: never })]) {
		const { results, requests } = await check(one("openai", "gpt-1"), { openai: body }, ENV, { timeoutMs: 30 });
		assert.deepEqual(results.map((r) => r.level), ["WARN"]);
		assert.match(results[0].message, /no answer within 0\.03s/);
		assert.equal(requests.length, 1);
		assert.ok(requests[0].signal.aborted, "the request is abandoned, not left open");
	}
});

// ---------------------------------------------------------- doctor and run

const LISTS = {
	anthropic: anthropic(["impl", "correctness"]),
	openai: openai(["research", "quality"]),
	googleapis: google(["master", "judge", "security"]),
};
const online = (root) => stubEnv(root, { ...ENV, PI_OFFLINE: "", ANTHROPIC_BASE_URL: "", OPENAI_BASE_URL: "" });

async function doctor(root, options) {
	const write = process.stdout.write;
	let out = "";
	process.stdout.write = (text) => { out += text; return true; };
	try {
		return { rc: await doctorCommand([], { root, env: online(root), ...options }), out };
	} finally {
		process.stdout.write = write;
	}
}

test("doctor reports the check and exits 1 on a missing id", async () => {
	const root = scenario();
	const good = mockFetch(LISTS);
	const ok = await doctor(root, { fetchImpl: good.fetchImpl });
	assert.equal(ok.rc, 0, ok.out);
	assert.match(ok.out, /^PASS model ids listed by anthropic: impl, correctness$/m);
	assert.equal(good.requests.length, 3);

	const unclear = await doctor(root, { fetchImpl: mockFetch({ ...LISTS, openai: openai(["research"]) }).fetchImpl });
	assert.equal(unclear.rc, 0, "a warning does not fail doctor");
	assert.match(unclear.out, /^WARN .*\(quality\): .*alias/m, "a name without a version stays unclear");

	writeFileSync(join(root, "AGENTS.md"), CONTRACT.replace("model: quality", "model: quality-7"));
	const gone = await doctor(root, { fetchImpl: mockFetch(LISTS).fetchImpl });
	assert.equal(gone.rc, 1);
	assert.match(gone.out, /^FAIL model openai\/quality-7 \(review\.quality\) does not exist/m);
});

test("a real run refuses a missing id before any model call; a dry-run asks nobody", async () => {
	const root = scenario();
	writeFileSync(join(root, "AGENTS.md"), CONTRACT.replace("model: quality", "model: quality-7"));
	const real = mockFetch(LISTS);
	const refused = await run(root, { env: online(root), fetchImpl: real.fetchImpl });
	assert.equal(refused.rc, 2, refused.output);
	assert.match(refused.output, /^model error: model openai\/quality-7/m);
	assert.equal(real.requests.length, 3);
	assert.deepEqual(calls(root), []);
	assert.ok(!existsSync(join(root, ".pipeline", "state", "one.json")), "no budget was touched");

	const dry = mockFetch(LISTS);
	assert.equal((await run(root, { flags: { dryRun: true }, env: online(root), fetchImpl: dry.fetchImpl })).rc, 0);
	assert.equal(dry.requests.length, 0);
});

test("an unclear result warns and the run goes on", async () => {
	const root = scenario();
	const { rc, output } = await run(root, { env: online(root), fetchImpl: async () => { throw new TypeError("fetch failed"); } });
	assert.equal(rc, 0, output);
	assert.match(output, /^warning: model ids not verified for openai .*fetch failed/m);
	assert.match(output, /^approved: one/m);
});

