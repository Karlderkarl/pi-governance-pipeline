// reviewer-vendors.test.mjs — INV-09: the vendor of a model comes from its id,
// not from the route, and an id without a known vendor proves no diversity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runDoctor } from "../../lib/cli/doctor.mjs";
import { manufacturerOf, sameModel } from "../../lib/contract/vendor.mjs";
import { scenario } from "../fixtures/engine.mjs";
import { CONTRACT } from "../fixtures/project.mjs";

const m = (provider, model) => ({ provider, model });

test("the vendor is read from the normalised id, whatever the provider", () => {
	for (const [vendor, ...ids] of [
		["anthropic", "claude-opus-5-5", "anthropic/claude-opus-5.5:batch", "~anthropic/claude-opus-latest", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "Claude-Haiku-4-5:high"],
		["openai", "gpt-5", "openai/gpt-oss-120b", "o3-mini", "gpt-6.1-sol:xhigh", "chatgpt-4o-latest", "codex-mini"],
		["google", "gemini-4-argon", "google/gemma-4", "models/gemini-2.5-pro"],
		["meta", "meta-llama/llama-4-maverick", "accounts/fireworks/models/llama-v3p1-8b", "meta.llama3-1-70b-instruct-v1:0", "unsloth/Llama-3.3-70B"],
		["deepseek", "deepseek/deepseek-v4.1-flash", "deepseek-r1-distill-llama-70b"],
		["nvidia", "nvidia/llama-3.1-nemotron-70b", "nemotron-4"],
		["zai", "z-ai/glm-5.3-flash", "zai-org/GLM-5"],
		["mistral", "mistralai/mistral-5-flash", "codestral-2", "devstral-small"],
		["alibaba", "qwen/qwen4-35b", "qwq-32b"], ["xai", "x-ai/grok-5", "grok-5"], ["moonshot", "moonshotai/kimi-k3", "kimi-k3"], ["amazon", "amazon.nova-pro-v1:0"],
	]) for (const id of ids) for (const provider of ["openrouter", "github-copilot", "anthropic"]) {
		assert.equal(manufacturerOf(m(provider, id)), vendor, id);
	}
	for (const id of ["auto", "openrouter/auto", "my-finetune", "security", "cello3", "supernova-2", "ollama-x", ""]) assert.equal(manufacturerOf(m("google", id)), null, id);
	assert.equal(manufacturerOf(undefined), null);
});

test("one model under two routes' spellings is one model; a different or unknown one is not", () => {
	const opus = m("anthropic", "claude-opus-4-5");
	for (const other of [m("openrouter", "anthropic/claude-opus-4.5"), m("amazon-bedrock", "us.anthropic.claude-opus-4-5-20251101-v1:0"), m("openrouter", "anthropic/claude-opus-4.5:batch"), m("anthropic", "claude-opus-4-5:high")]) {
		assert.ok(sameModel(opus, other), other.model);
	}
	assert.ok(!sameModel(opus, m("anthropic", "claude-opus-4-6")));
	assert.ok(!sameModel(m("a", "custom"), m("b", "custom")), "equal names of unknown makers prove nothing");
});

const doctor = (models) => runDoctor({ root: scenario(undefined, { contract: CONTRACT.replace(/models:\n[\s\S]*?(?=issues:)/, `models:\n${models}\n`) }) }).lines;
const entry = ([provider, model]) => `{ provider: ${provider}, model: ${model} }`;
const panel = (security, quality, correctness, rest = "") => `${rest}  review:\n    security: ${entry(security)}\n    quality: ${entry(quality)}\n    correctness: ${entry(correctness)}`;
const about = (lines, re) => lines.filter((l) => re.test(l));

test("doctor warns when every reviewer runs one vendor's models, through any mix of providers", () => {
	const lines = doctor(panel(["anthropic", "claude-opus-5-5"], ["openrouter", "anthropic/claude-sonnet-5.5"], ["amazon-bedrock", "us.anthropic.claude-haiku-4-5-v1:0"]));
	assert.equal(about(lines, /^WARN .*models\.review\.\* uses a single provider \(anthropic\)/).length, 1, lines.join("\n"));
	assert.equal(about(lines, /^PASS reviewers span/).length, 0);
});

test("doctor passes a panel of several vendors behind one provider", () => {
	for (const provider of ["openrouter", "github-copilot"]) {
		const lines = doctor(panel([provider, "claude-opus-5.5"], [provider, "gpt-6.1-sol"], [provider, "claude-haiku-4.5"]));
		assert.equal(about(lines, /^PASS reviewers span 2 model vendors: anthropic, openai/).length, 1, lines.join("\n"));
		assert.equal(about(lines, /^WARN .*(single provider|independence is not shown)/).length, 0, lines.join("\n"));
	}
});

test("an unknown vendor does not count as diversity, but does not hide proven diversity either", () => {
	const unproven = doctor(panel(["openai", "gpt-5"], ["openrouter", "openai/gpt-6"], ["acme", "house-model"]));
	assert.equal(about(unproven, /^WARN reviewer independence is not shown: the vendor of review\.correctness \(house-model\).*every other reviewer is from openai/).length, 1, unproven.join("\n"));
	const proven = doctor(panel(["openai", "gpt-5"], ["google", "gemini-4"], ["acme", "house-model"]));
	assert.equal(about(proven, /^PASS reviewers span 2/).length, 1, proven.join("\n"));
	assert.equal(about(proven, /not shown/).length, 0);
});

test("doctor warns when implement_master is the model of implement, also through another route", () => {
	const reviewers = [["openai", "gpt-5"], ["google", "gemini-4"], ["openai", "gpt-6"]];
	const pair = (a, b) => doctor(panel(...reviewers, `  implement: ${entry(a)}\n  implement_master: ${entry(b)}\n`));
	const warned = (lines) => about(lines, /^WARN .*implement_master .* equals models\.implement;/).length;
	assert.equal(warned(pair(["anthropic", "claude-opus-5-5"], ["anthropic", "claude-opus-5-5"])), 1);
	assert.equal(warned(pair(["anthropic", "claude-opus-5-5"], ["openrouter", "anthropic/claude-opus-5.5"])), 1);
	assert.equal(warned(pair(["anthropic", "claude-opus-5-5"], ["anthropic", "claude-fable-5-2"])), 0);
});
