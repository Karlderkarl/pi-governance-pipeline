// vendor.mjs — who made a model, read from its id and nothing else.
//
// The provider is the route, not the maker: OpenRouter, Bedrock or GitHub
// Copilot serve several makers' models, and one maker's model is reachable
// through several of them. A fixed table, so the answer is the same on every
// machine; an id it does not know has no maker here, and is no evidence of
// diversity.

import { REVIEWERS, THINKING_LEVELS } from "./parse.mjs";

// Maker prefixes as catalogues write them: `<maker>/<model>` or `<maker>.<model>`.
const PREFIXES = {
	anthropic: "anthropic", openai: "openai", google: "google", "meta-llama": "meta", meta: "meta",
	mistralai: "mistral", mistral: "mistral", deepseek: "deepseek", "deepseek-ai": "deepseek",
	qwen: "alibaba", alibaba: "alibaba", "x-ai": "xai", xai: "xai", "z-ai": "zai", zai: "zai", "zai-org": "zai", thudm: "zai",
	moonshotai: "moonshot", moonshot: "moonshot", cohere: "cohere", amazon: "amazon", microsoft: "microsoft",
	nvidia: "nvidia", minimax: "minimax", minimaxai: "minimax", ai21: "ai21", "ibm-granite": "ibm", ibm: "ibm",
};

// Model families, for ids without a maker prefix. The first match wins, so a
// derived model (nemotron, a deepseek distill) stands before its base.
const FAMILIES = [
	[/claude/, "anthropic"],
	[/nemotron/, "nvidia"],
	[/deepseek/, "deepseek"],
	[/gpt-?(\d|oss)|chatgpt|codex|o[1-9](?![a-z0-9])/, "openai"],
	[/gemini|gemma/, "google"],
	[/llama/, "meta"],
	[/(mis|mix|minis|magis|devs|codes|pix|vox)tral/, "mistral"],
	[/qwen|qwq|qvq/, "alibaba"],
	[/grok/, "xai"],
	[/glm/, "zai"],
	[/kimi/, "moonshot"],
	[/command-(a|r)|aya/, "cohere"],
	[/nova-|titan-/, "amazon"],
	[/phi-?\d/, "microsoft"],
	[/minimax/, "minimax"],
	[/jamba/, "ai21"],
	[/granite/, "ibm"],
].map(([family, vendor]) => [new RegExp(`(^|[^a-z0-9])(${family.source})`), vendor]);

// Lower case, without a thinking level and without a `~` alias mark.
function normalise(model) {
	if (typeof model !== "string") return "";
	const i = model.lastIndexOf(":");
	return (i !== -1 && THINKING_LEVELS.has(model.slice(i + 1)) ? model.slice(0, i) : model).trim().toLowerCase().replace(/^~/, "");
}

// The maker of the model a role entry names, or null.
export function manufacturerOf(entry) {
	const id = normalise(entry?.model);
	if (id === "") return null;
	const segments = id.split("/");
	const name = segments.pop();
	for (const prefix of [...segments, ...name.split(".").slice(0, -1)]) {
		if (Object.hasOwn(PREFIXES, prefix)) return PREFIXES[prefix];
	}
	return FAMILIES.find(([family]) => family.test(name))?.[1] ?? null;
}

// One model under the spellings of different routes: `claude-opus-4-5`,
// `anthropic/claude-opus-4.5:batch` and `us.anthropic.claude-opus-4-5-20251101-v1:0`.
function bareName(entry) {
	const parts = normalise(entry.model).split("/").pop().replace(/:.*$/, "").split(".");
	const prefix = parts.findIndex((p) => Object.hasOwn(PREFIXES, p));
	return parts.slice(prefix + 1).join("-").replace(/-v\d+$/, "").replace(/-\d{8}$/, "");
}

// Do two role entries name the same model, whatever the route? False when the
// maker of either is unknown: equal names alone prove nothing then.
export function sameModel(a, b) {
	const maker = manufacturerOf(a);
	return maker !== null && maker === manufacturerOf(b) && bareName(a) === bareName(b);
}

// What doctor adds to the contract's own single-vendor warning: the makers the
// panel can be shown to span, and the reviewers that show nothing.
export function panelDiversity(config) {
	const makers = new Set();
	const unknown = [];
	let mapped = 0;
	for (const role of REVIEWERS) {
		const entry = config.models?.review?.[role];
		if (entry?.model) mapped++;
		const maker = manufacturerOf(entry);
		if (maker) makers.add(maker);
		else unknown.push(`review.${role} (${entry?.model ?? "default model"})`);
	}
	if (mapped === 0) return null; // the contract check already says so
	if (makers.size >= 2) return { level: "PASS", message: `reviewers span ${makers.size} model vendors: ${[...makers].join(", ")}` };
	if (unknown.length === 0) return null; // one vendor: the contract check warns
	return {
		level: "WARN",
		message: `reviewer independence is not shown: the vendor of ${unknown.join(", ")} cannot be determined from the model id and does not count as diversity${makers.size ? `; every other reviewer is from ${[...makers][0]}` : ""}`,
	};
}
