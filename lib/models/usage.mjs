// usage.mjs — which configured roles may not report token usage?
//
// pi reports usage for every provider it ships; what can break that is the
// operator's own models.json. Claude Code reports it with every answer.

import { harnessFor, providerOf } from "../harness/adapter.mjs";
import { THINKING_LEVELS } from "../contract/parse.mjs";
import { piOverrides } from "./model-ids.mjs";

// One sentence per provider whose usage is missing or cannot be relied on.
export function usageGaps(models, spec, env) {
	const gaps = new Map();
	const add = (reason, role) => gaps.set(reason, [...(gaps.get(reason) ?? []), role]);
	const overrides = piOverrides(env);
	for (const [role, ref] of Object.entries(models)) {
		if (harnessFor(ref, spec) !== "pi") continue;
		const provider = providerOf(ref);
		if (!provider) add("no provider is configured, so whether it reports token usage is not known", role);
		else if (overrides === null) add("pi's models.json cannot be parsed, so whether a provider reports token usage is not known", role);
		else {
			const own = overrides[provider];
			if (!own) continue;
			const id = ref.slice(provider.length + 1);
			const i = id.lastIndexOf(":");
			const bare = i !== -1 && THINKING_LEVELS.has(id.slice(i + 1)) ? id.slice(0, i) : id;
			const model = (Array.isArray(own.models) ? own.models : []).find((m) => m?.id === bare) ?? own.modelOverrides?.[bare];
			const streams = model?.compat?.supportsUsageInStreaming ?? own.compat?.supportsUsageInStreaming;
			if (streams === false) add(`provider ${provider} delivers no token usage (supportsUsageInStreaming: false in pi's models.json)`, role);
			else if (streams === undefined && (model?.baseUrl ?? own.baseUrl)) add(`provider ${provider} is a custom endpoint, and whether it reports token usage is not known`, role);
		}
	}
	return [...gaps].map(([reason, roles]) => `${reason} (${roles.join(", ")})`);
}
