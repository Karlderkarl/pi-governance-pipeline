// status.mjs — `pipeline status`: counters, tree budget, per-issue state.
// The extension's /pipeline-status prints the same text through statusText.

import { join } from "node:path";
import { implementRuns, readAllStates } from "../state/store.mjs";

export { readAllStates as readStates };

// The attempts that ran, when the state records them. An older state has
// only the routing counter, which a take_over raises without an attempt, so
// it is shown for what it is rather than as a count of runs.
function implementLabel(issue) {
	const runs = implementRuns(issue);
	const label = runs === null ? `implement path ${issue.attempts_controller}` : `implement ${runs}`;
	return issue.taken_over ? `${label} then taken over` : label;
}

// Token and runtime budgets, for a tree that has them.
function optionalLabel(s) {
	let label = "";
	if (s.max_tokens_per_tree !== undefined && s.usage) {
		const open = s.usage.unknown_calls - s.usage.confirmed_unknown_calls;
		const notes = [
			open ? `${open} call(s) with unknown usage` : "",
			s.usage.confirmed_unknown_calls ? `${s.usage.confirmed_unknown_calls} unknown confirmed` : "",
			s.usage.pending_calls ? `${s.usage.pending_calls} started and not settled` : "",
		].filter(Boolean);
		label += `, ${s.usage.input_tokens + s.usage.output_tokens}/${s.max_tokens_per_tree} tokens${notes.length ? ` (${notes.join(", ")})` : ""}`;
	}
	if (s.max_runtime_minutes !== undefined) label += `, ${Math.floor((s.runtime_ms ?? 0) / 60_000)}/${s.max_runtime_minutes} minutes active`;
	return label;
}

export function formatStatus(states) {
	const keys = Object.keys(states);
	if (keys.length === 0) return "No pipeline state in .pipeline/state — nothing has run in this project yet.\n";
	return `${keys
		.map((root) => {
			const s = states[root];
			if (s.error) return `${root}: ERROR: ${s.error}`;
			const issues = Object.entries(s.issues ?? {})
				.map(([id, i]) => `    ${id}: ${i.status} (${implementLabel(i)}, implement_master ${i.attempts_master}${i.parent ? `, child of ${i.parent}` : ""})${i.review_pause ?? i.usage_pause ? ` — ${i.review_pause ?? i.usage_pause}` : ""}`)
				.join("\n");
			return `${root}: ${s.runs_used}/${s.max_runs_per_tree} runs used, depth ${s.depth}${optionalLabel(s)}\n${issues}`;
		})
		.join("\n\n")}\n`;
}

export function statusText(pipelineDir) {
	return formatStatus(readAllStates(pipelineDir));
}

export async function statusCommand(argv, { root = process.cwd() } = {}) {
	const pipelineDir = join(root, ".pipeline");
	const states = readAllStates(pipelineDir);
	const exit = Object.values(states).some((s) => s.error) ? 1 : 0;
	if (argv.includes("--json")) {
		process.stdout.write(`${JSON.stringify(states, null, 2)}\n`);
		return exit;
	}
	process.stdout.write(formatStatus(states));
	return exit;
}
