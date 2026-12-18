// model-ids.mjs — do the configured model ids exist at their provider?
//
// Asks the provider's own model list, once per provider and call, with a fixed
// timeout and no retry. pi's catalogue is no evidence: pi sends an id it does
// not know to the provider anyway ("Using custom model id"), and a new model
// is missing there until pi is updated.
//
// FAIL needs proof: a successful answer, a list that is complete, and no
// entry the id could mean. Everything short of that is a WARN with its reason.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { eachMappedRole, THINKING_LEVELS } from "../contract/parse.mjs";

export const MODEL_LIST_TIMEOUT_MS = 10_000;

const bearer = (key) => ({ authorization: `Bearer ${key}` });

// `custom`: variables that send this provider's requests somewhere else.
const PROVIDERS = {
	anthropic: {
		url: "https://api.anthropic.com/v1/models?limit=1000",
		key: "ANTHROPIC_API_KEY",
		headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
		custom: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"],
		read: (body) => ({ ids: body.data.map((m) => m.id), complete: body.has_more === false }),
	},
	openai: {
		url: "https://api.openai.com/v1/models",
		key: "OPENAI_API_KEY",
		headers: bearer,
		custom: ["OPENAI_BASE_URL"],
		// Not paginated; a paging marker would mean that changed.
		read: (body) => ({ ids: body.data.map((m) => m.id), complete: body.object === "list" && !body.has_more }),
	},
	google: {
		url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
		key: "GEMINI_API_KEY",
		headers: (key) => ({ "x-goog-api-key": key }),
		custom: ["GOOGLE_GEMINI_BASE_URL"],
		read: (body) => ({ ids: body.models.map((m) => m.name.replace(/^models\//, "")), complete: !body.nextPageToken }),
	},
	openrouter: {
		url: "https://openrouter.ai/api/v1/models",
		key: "OPENROUTER_API_KEY",
		keyOptional: true, // the list is public; without a key it only informs
		headers: bearer,
		custom: [],
		read: (body) => ({
			ids: body.data.map((m) => m.id),
			aliases: body.data.map((m) => m.canonical_slug).filter(Boolean),
			complete: body.total_count === body.data.length && !body.links?.next,
		}),
	},
};

const offline = (env) => /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? "");

// What pi's own models.json says about a provider: another endpoint, or model
// ids of the operator's own. Only the presence of these fields is read.
export function piOverrides(env) {
	const file = join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "models.json");
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return {};
	}
	try {
		return JSON.parse(text).providers ?? {};
	} catch {
		return null;
	}
}

async function fetchList(spec, { env, fetchImpl, timeoutMs }) {
	const key = env[spec.key];
	const controller = new AbortController();
	let timer;
	// Raced as well as aborted: the deadline holds for the body too, and for a
	// transport that ignores the signal.
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`no answer within ${timeoutMs / 1000}s`));
			controller.abort();
		}, timeoutMs);
	});
	const query = async () => {
		// A redirect would carry the key to another host.
		const response = await fetchImpl(spec.url, { headers: key ? spec.headers(key) : {}, redirect: "error", signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const list = spec.read(await response.json());
		if (!Array.isArray(list.ids) || list.ids.length === 0 || list.ids.some((id) => typeof id !== "string")) throw new Error("the answer is not a model list");
		return list;
	};
	try {
		return await Promise.race([query(), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

const undated = (id) => id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");

// Why an id that is not listed verbatim may still be accepted, or null.
function aliasReason(id, list) {
	if (list.aliases?.includes(id)) return "it is the permanent name of a listed model";
	const near = list.ids.find((other) => other.toLowerCase() === id.toLowerCase());
	if (near) return `it differs from ${near} only in case`;
	const dated = list.ids.find((other) => undated(other) === undated(id));
	if (dated) return `it looks like an alias of ${dated}`;
	if (/[:@[]/.test(id)) return "it carries a variant or preset suffix the list need not name";
	if (/(^|[-/~])latest$/.test(id) || !/\d/.test(id.slice(id.lastIndexOf("/") + 1))) return "it looks like an alias, which the list need not name";
	return null;
}

// "x:high" is model x at a thinking level, as pi reads it.
function bareId(model) {
	const i = model.lastIndexOf(":");
	return i !== -1 && THINKING_LEVELS.has(model.slice(i + 1)) ? model.slice(0, i) : model;
}

// provider -> model id -> roles that use it. "" stands for a missing provider.
function configuredModels(config) {
	const out = new Map();
	eachMappedRole(config.models ?? {}, (role, entry) => {
		const provider = entry.provider ?? "";
		const id = bareId(String(entry.model));
		if (!out.has(provider)) out.set(provider, new Map());
		const ids = out.get(provider);
		ids.set(id, [...(ids.get(id) ?? []), role]);
	});
	return out;
}

// The check for one contract: [{ level: "PASS" | "WARN" | "FAIL", message }].
export async function checkModelIds(config, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = MODEL_LIST_TIMEOUT_MS } = {}) {
	const configured = configuredModels(config);
	if (configured.size === 0) return [];
	if (offline(env)) return [{ level: "WARN", message: "model ids not checked: PI_OFFLINE is set" }];
	const overrides = piOverrides(env);
	const results = await Promise.all([...configured].map(async ([provider, ids]) => {
		const names = [...ids.keys()].join(", ");
		const unchecked = (reason, which = names) => ({ level: "WARN", message: `model ids not verified for ${provider || "(no provider)"} (${which}): ${reason}` });
		if (provider === "") return [unchecked("the role names no provider, so there is no list to ask")];
		const spec = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : null;
		if (!spec) return [unchecked("no model-list endpoint is known for this provider")];
		if (overrides === null) return [unchecked("pi's models.json cannot be parsed, so a custom endpoint cannot be ruled out")];
		const own = overrides[provider] ?? {};
		const redirected = spec.custom.find((name) => env[name]);
		if (own.baseUrl || redirected) return [unchecked(`a custom endpoint is configured (${own.baseUrl ? "baseUrl in pi's models.json" : redirected})`)];
		// One model can live elsewhere while its provider does not; the public
		// list says nothing about it, listed or not.
		const ownModels = Array.isArray(own.models) ? own.models : [];
		const elsewhere = [...ids.keys()].filter((id) => ownModels.find((m) => m?.id === id)?.baseUrl || own.modelOverrides?.[id]?.baseUrl);
		const out = elsewhere.map((id) => unchecked("a custom endpoint is configured (baseUrl of this model in pi's models.json)", id));
		const asked = [...ids].filter(([id]) => !elsewhere.includes(id));
		if (asked.length === 0) return out;
		const notAsked = (reason) => [...out, unchecked(reason, asked.map(([id]) => id).join(", "))];
		if (!env[spec.key] && !spec.keyOptional) return notAsked(`no API key in ${spec.key} (keys in pi's auth store are not read)`);
		let list;
		try {
			list = await fetchList(spec, { env, fetchImpl, timeoutMs });
		} catch (error) {
			return notAsked(`the model list could not be fetched (${[error.message, error.cause?.code].filter(Boolean).join(", ")})`);
		}
		const ownIds = new Set(ownModels.map((m) => m?.id));
		const found = [];
		for (const [id, roles] of asked) {
			if (list.ids.includes(id)) {
				found.push(id);
				continue;
			}
			const reason = ownIds.has(id) ? "it is defined in pi's models.json" : (aliasReason(id, list) ?? (list.complete ? null : "the provider's list is incomplete")
				?? (env[spec.key] ? null : `there is no API key in ${spec.key}, so only the public list was asked; check the id for a typo`));
			if (reason) out.push(unchecked(`not in the provider's list, but ${reason}`, id));
			else out.push({ level: "FAIL", message: `model ${provider}/${id} (${roles.join(", ")}) does not exist: ${provider} lists ${list.ids.length} models and this is none of them; fix the id in AGENTS.md (a real run refuses to start)` });
		}
		if (found.length) out.unshift({ level: "PASS", message: `model ids listed by ${provider}: ${found.join(", ")}` });
		return out;
	}));
	return results.flat();
}
