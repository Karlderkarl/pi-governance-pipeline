// store.mjs — counters and budget, owned by the harness.
//
// One file per root issue under .pipeline/state/. Written after every
// mutation, not at the end: a crashed run must resume with its counters
// intact, or the budget silently resets. No model ever holds these numbers.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { acquireRunLock } from "./lock.mjs";

export function statePath(dir, rootId) {
	return join(dir, "state", `${rootId}.json`);
}

export function validateState(state, rootId) {
	const map = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
	const count = (x) => Number.isSafeInteger(x) && x >= 0;
	const bad = (field) => { throw Object.assign(new Error(`invalid state ${rootId}: ${field}`), { code: "PIPELINE_CONTROL" }); };
	if (!map(state) || state.root_id !== rootId) bad("root_id");
	if (!count(state.runs_used) || !count(state.max_runs_per_tree) || state.max_runs_per_tree < 1 || state.runs_used > state.max_runs_per_tree) bad("tree budget");
	if (state.max_tokens_per_tree !== undefined && (!count(state.max_tokens_per_tree) || state.max_tokens_per_tree < 1)) bad("max_tokens_per_tree");
	if (state.max_runtime_minutes !== undefined && (!count(state.max_runtime_minutes) || state.max_runtime_minutes < 1)) bad("max_runtime_minutes");
	if (state.runtime_ms !== undefined && !count(state.runtime_ms)) bad("runtime_ms");
	if (state.usage !== undefined) {
		const u = state.usage;
		if (!map(u) || Object.keys(freshUsage()).some((field) => !count(u[field])) || u.confirmed_unknown_calls > u.unknown_calls) bad("usage");
	}
	if (!count(state.depth) || !map(state.issues) || !state.issues[rootId]) bad("issues/depth");
	for (const [id, issue] of Object.entries(state.issues)) {
		if (!map(issue) || !count(issue.attempts_controller) || !count(issue.attempts_master)) bad(`issue ${id} counters`);
		if (!["open", "done", "blocked", "split", "paused"].includes(issue.status)) bad(`issue ${id} status`);
		if (issue.review_pause !== undefined && typeof issue.review_pause !== "string") bad(`issue ${id} review_pause`);
		if (issue.usage_pause !== undefined && typeof issue.usage_pause !== "string") bad(`issue ${id} usage_pause`);
		// implement_runs counts what ran; it is independent of the routing
		// counter, which a take_over or a budget edit can move either way.
		if (issue.implement_runs !== undefined && !count(issue.implement_runs)) bad(`issue ${id} implement_runs`);
		if (issue.taken_over !== undefined && typeof issue.taken_over !== "boolean") bad(`issue ${id} taken_over`);
		if (issue.depth !== undefined && !count(issue.depth)) bad(`issue ${id} depth`);
		if (issue.children !== undefined && (!Array.isArray(issue.children) || issue.children.some((child) => typeof child !== "string" || !state.issues[child]))) bad(`issue ${id} children`);
		if (issue.parent != null && (typeof issue.parent !== "string" || !state.issues[issue.parent])) bad(`issue ${id} parent`);
		if (issue.contributors !== undefined && (!Array.isArray(issue.contributors) || issue.contributors.some((m) => typeof m !== "string"))) bad(`issue ${id} contributors`);
		const seen = new Set([id]);
		let parent = issue.parent;
		while (parent != null) {
			if (seen.has(parent)) bad(`issue ${id} parent cycle`);
			seen.add(parent);
			parent = state.issues[parent]?.parent;
		}
	}
	return state;
}

// Every tree's state, keyed by root id; an unreadable file is reported, not thrown.
export function readAllStates(pipelineDir) {
	const dir = join(pipelineDir, "state");
	if (!existsSync(dir)) return {};
	const out = {};
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
		try {
			out[file.replace(/\.json$/, "")] = loadState(pipelineDir, file.replace(/\.json$/, ""));
		} catch (error) {
			out[file.replace(/\.json$/, "")] = { error: `unreadable state file: ${error.message}` };
		}
	}
	return out;
}

export function loadState(dir, rootId) {
	const path = statePath(dir, rootId);
	if (!existsSync(path)) throw new Error(`no state for ${rootId}; run \`state init\` first`);
	try { return validateState(JSON.parse(readFileSync(path, "utf8")), rootId); }
	catch (error) { throw Object.assign(new Error(`state ${path}: ${error.message}`), { code: "PIPELINE_CONTROL" }); }
}

export function saveState(dir, rootId, state) {
	validateState(state, rootId);
	const path = statePath(dir, rootId);
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		try { writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`); fsyncSync(fd); }
		finally { closeSync(fd); }
		renameSync(temp, path);
	} finally { rmSync(temp, { force: true }); }
	return state;
}

// attempts_controller routes (implement until it reaches the ceiling, then
// implement_master); implement_runs counts the implement attempts that ran.
// States written before implement_runs existed lack it: their real count
// cannot be reconstructed, so it stays absent instead of being guessed.
const freshIssue = (extra = {}) => ({ attempts_controller: 0, attempts_master: 0, implement_runs: 0, status: "open", ...extra });

export function ensureIssue(state, issueId, extra = {}) {
	return (state.issues[issueId] ??= freshIssue(extra));
}

// init is a no-op when the file exists: max_runs_per_tree is frozen at tree
// creation. A resource limit that resets when someone edits a file is not a
// limit; `budget --set` is the deliberate way to raise it.
export function initState(dir, rootId, config) {
	if (existsSync(statePath(dir, rootId))) return loadState(dir, rootId);
	const state = {
		root_id: rootId,
		runs_used: 0,
		max_runs_per_tree: config.budgets.max_runs_per_tree,
		depth: 0,
		issues: { [rootId]: freshIssue() },
	};
	trackBudgets(state, config, 0);
	return saveState(dir, rootId, state);
}

// ---- optional token and runtime budgets ------------------------------------
// Nothing below is written to a tree whose contract never set these budgets.

// input_tokens and output_tokens hold what providers reported. A call without
// a usable report is counted in unknown_calls, never as zero tokens.
// pending_calls are reserved and not settled yet: what a killed engine leaves
// there was spent by somebody, so the next run counts it as unknown.
function freshUsage(earlier = 0) {
	return { calls: earlier, input_tokens: 0, output_tokens: 0, unknown_calls: earlier, confirmed_unknown_calls: 0, pending_calls: 0 };
}

// Freeze the configured limits into a tree that has none yet, as
// max_runs_per_tree is frozen. `earlier`: model calls known to have happened
// before anybody counted.
function trackBudgets(state, config, earlier) {
	const { max_tokens_per_tree: tokens, max_runtime_minutes: minutes } = config.budgets;
	if (tokens !== undefined) {
		state.max_tokens_per_tree ??= tokens;
		state.usage ??= freshUsage(earlier);
	}
	if (minutes !== undefined) {
		state.max_runtime_minutes ??= minutes;
		state.runtime_ms ??= 0;
	}
}

function settlePending(state) {
	if (!state.usage?.pending_calls) return;
	state.usage.calls += state.usage.pending_calls;
	state.usage.unknown_calls += state.usage.pending_calls;
	state.usage.pending_calls = 0;
}

// Before the first model call of a run on this tree. The run lock guarantees
// that a pending call found here belongs to an engine that is gone.
export function openBudgets(dir, rootId, config) {
	const state = loadState(dir, rootId);
	const before = JSON.stringify(state);
	// A tree that predates its token budget has spent tokens nobody counted.
	trackBudgets(state, config, Math.max(1, state.runs_used));
	settlePending(state);
	return JSON.stringify(state) === before ? state : saveState(dir, rootId, state);
}

export function reserveCalls(dir, rootId, n) {
	const state = loadState(dir, rootId);
	if (!state.usage) return;
	state.usage.pending_calls += n;
	saveState(dir, rootId, state);
}

// The calls that ran side by side, settled in one write. Each entry is
// { input, output, complete } as reported, null for a call that reported
// nothing, or false for a process that never started.
export function settleCalls(dir, rootId, reports) {
	const state = loadState(dir, rootId);
	const u = state.usage;
	if (!u) return;
	u.pending_calls -= reports.length;
	for (const r of reports) {
		if (r === false) continue;
		u.calls += 1;
		if (!r?.complete) u.unknown_calls += 1;
		u.input_tokens += r?.input ?? 0;
		u.output_tokens += r?.output ?? 0;
	}
	saveState(dir, rootId, state);
}

export function addRuntime(dir, rootId, ms) {
	const state = loadState(dir, rootId);
	if (state.runtime_ms === undefined) return;
	state.runtime_ms += ms;
	saveState(dir, rootId, state);
}

// The optional budgets as they stand: null for one the contract does not set.
// The contract switches a budget on and off, the state holds its value.
export function optionalBudgets(state, config) {
	const { max_tokens_per_tree: tokens, max_runtime_minutes: minutes } = config.budgets;
	const u = state.usage ?? freshUsage(Math.max(1, state.runs_used));
	const used = u.input_tokens + u.output_tokens;
	const max = state.max_tokens_per_tree ?? tokens;
	const maxMinutes = state.max_runtime_minutes ?? minutes;
	const ms = state.runtime_ms ?? 0;
	return {
		tokens: tokens === undefined ? null : { used, max, exhausted: used >= max, unknown: u.unknown_calls - u.confirmed_unknown_calls, pending: u.pending_calls },
		runtime: minutes === undefined ? null : { ms, maxMinutes, exhausted: ms >= maxMinutes * 60_000 },
	};
}

// A human raises the limits, or accepts that some calls stay uncounted. All
// of one command or none of it: everything is checked before the one write.
export function changeBudgets(dir, rootId, config, { runs, tokens, minutes, confirmUsage = false }) {
	const state = loadState(dir, rootId);
	if (runs !== undefined) {
		if (runs < state.runs_used) throw new Error(`cannot lower max_runs_per_tree to ${runs}; ${state.runs_used} runs already used`);
		state.max_runs_per_tree = runs;
	}
	for (const [value, field] of [[tokens, "max_tokens_per_tree"], [minutes, "max_runtime_minutes"], [confirmUsage || undefined, "max_tokens_per_tree"]]) {
		if (value !== undefined && config.budgets[field] === undefined) throw new Error(`budgets.${field} is not set in the contract, so there is nothing to change`);
	}
	if (tokens !== undefined || minutes !== undefined || confirmUsage) {
		trackBudgets(state, config, Math.max(1, state.runs_used));
		settlePending(state);
	}
	if (tokens !== undefined) {
		const used = state.usage.input_tokens + state.usage.output_tokens;
		if (tokens < used) throw new Error(`cannot lower max_tokens_per_tree to ${tokens}; ${used} tokens already used`);
		state.max_tokens_per_tree = tokens;
	}
	if (minutes !== undefined) {
		if (minutes * 60_000 < state.runtime_ms) throw new Error(`cannot lower max_runtime_minutes to ${minutes}; ${Math.ceil(state.runtime_ms / 60_000)} minutes already used`);
		state.max_runtime_minutes = minutes;
	}
	if (confirmUsage) state.usage.confirmed_unknown_calls = state.usage.unknown_calls;
	return saveState(dir, rootId, state);
}

export function setUsagePause(dir, rootId, issueId, reason) {
	const state = loadState(dir, rootId);
	const issue = ensureIssue(state, issueId);
	issue.status = reason ? "paused" : "open";
	if (reason) issue.usage_pause = reason;
	else delete issue.usage_pause;
	return saveState(dir, rootId, state);
}

export function setIssueStatus(dir, rootId, issueId, status) {
	const state = loadState(dir, rootId);
	const issue = ensureIssue(state, issueId);
	if (status) issue.status = status;
	return saveState(dir, rootId, state);
}

export function recordAttempt(dir, rootId, issueId, kind, model = null) {
	if (!["controller", "master"].includes(kind)) throw new Error(`attempt kind must be controller or master; got ${kind}`);
	const state = loadState(dir, rootId);
	if (state.runs_used >= state.max_runs_per_tree) throw new Error(`Tree budget exhausted for ${rootId}`);
	const issue = ensureIssue(state, issueId);
	if (model) issue.contributors = [...new Set([...(issue.contributors ?? []), model])];
	issue[`attempts_${kind}`] += 1;
	if (kind === "controller" && issue.implement_runs !== undefined) issue.implement_runs += 1;
	// One implementation attempt, whoever implemented it.
	state.runs_used += 1;
	return saveState(dir, rootId, state);
}

export function setReviewPause(dir, rootId, issueId, reason) {
	const state = loadState(dir, rootId);
	const issue = ensureIssue(state, issueId);
	issue.status = reason ? "paused" : "open";
	if (reason) issue.review_pause = reason;
	else delete issue.review_pause;
	return saveState(dir, rootId, state);
}

// Implement attempts that actually ran, or null for a state that predates the
// counter: attempts_controller is a routing value a take_over raises without
// an attempt, so it is no substitute.
export function implementRuns(issue) {
	return issue.implement_runs ?? null;
}

export function attemptsOf(dir, rootId, issueId) {
	const state = loadState(dir, rootId);
	const issue = state.issues[issueId] ?? freshIssue();
	return {
		controller: issue.attempts_controller,
		master: issue.attempts_master,
		implementRuns: implementRuns(issue),
		takenOver: issue.taken_over === true,
		status: issue.status ?? "open",
		depth: issue.depth ?? 0,
		parent: issue.parent ?? null,
	};
}

export function setContributors(dir, rootId, issueId, models) {
	const state = loadState(dir, rootId);
	ensureIssue(state, issueId).contributors = [...new Set(models)];
	return saveState(dir, rootId, state);
}

// The master takes over: the implement path is exhausted by decision, not
// by counting further attempts. runs_used and implement_runs are untouched —
// no attempt happened here. The routing counter is only ever raised: a
// lowered ceiling must not pull it back below attempts already recorded.
// taken_over marks a path cut short, so a take_over on the implement_master
// path after implement ran its full budget does not claim one.
export function escalate(dir, rootId, issueId, config) {
	const state = loadState(dir, rootId);
	const issue = ensureIssue(state, issueId);
	const ceiling = config.budgets.max_attempts_implement;
	if (issue.attempts_controller < ceiling) {
		issue.taken_over = true;
		issue.attempts_controller = ceiling;
	}
	return saveState(dir, rootId, state);
}

export function budgetOf(dir, rootId) {
	const state = loadState(dir, rootId);
	const left = state.max_runs_per_tree - state.runs_used;
	return { runs_used: state.runs_used, runs_left: left, exhausted: left <= 0 };
}

// A split registers the children in the parent's tree: same file, same
// budget, attempts of their own. The parent's status becomes `split`.
export function registerSplit(dir, rootId, parentId, childIds) {
	const state = loadState(dir, rootId);
	const parent = ensureIssue(state, parentId);
	const depth = (parent.depth ?? 0) + 1;
	parent.status = "split";
	parent.children = childIds;
	for (const id of childIds) {
		state.issues[id] = freshIssue({ parent: parentId, depth });
	}
	if (depth > (state.depth ?? 0)) state.depth = depth;
	return saveState(dir, rootId, state);
}

const BUDGET_FLAGS = new Set(["--set", "--set-tokens", "--set-runtime", "--confirm-usage"]);

// CLI surface used by lib/governance.mjs. Kept argument-compatible with the
// 1.0.x `governance.mjs state ...` commands.
export function stateCommand(args, config) {
	const [sub, dir] = args;
	const readOnly = ["show", "attempts"].includes(sub) || (sub === "budget" && !args.some((a) => BUDGET_FLAGS.has(a)));
	if (!dir || readOnly) return stateCommandUnlocked(args, config);
	const abs = resolve(dir);
	mkdirSync(abs, { recursive: true });
	const release = acquireRunLock(basename(abs) === ".pipeline" ? dirname(abs) : abs);
	try { return stateCommandUnlocked(args, config); } finally { release(); }
}

function stateCommandUnlocked(args, config) {
	const [sub, dir, rootId, ...rest] = args;
	if (!sub || !dir || !rootId) return { usage: true };
	switch (sub) {
		case "init":
			return initState(dir, rootId, config);
		case "show":
			return loadState(dir, rootId);
		case "issue": {
			const [issueId, status] = rest;
			if (!issueId) return { usage: true };
			// Reopening a split parent resumes the split. `open` would send it
			// through implement again, with its children ignored.
			const reopened = status === "open" && loadState(dir, rootId).issues[issueId]?.children?.length ? "split" : status;
			return setIssueStatus(dir, rootId, issueId, reopened);
		}
		case "attempt": {
			const [issueId, kind] = rest;
			if (!issueId || !["controller", "master"].includes(kind)) return { usage: true };
			return recordAttempt(dir, rootId, issueId, kind);
		}
		case "attempts": {
			const [issueId] = rest;
			if (!issueId) return { usage: true };
			const a = attemptsOf(dir, rootId, issueId);
			// `controller` stays the routing counter it always was; the attempts
			// that ran are added beside it (null for a state that predates them).
			return { controller: a.controller, master: a.master, implement_runs: a.implementRuns, taken_over: a.takenOver, status: a.status };
		}
		case "escalate": {
			const [issueId] = rest;
			if (!issueId) return { usage: true };
			return escalate(dir, rootId, issueId, config);
		}
		case "split": {
			const [parentId, ...children] = rest;
			if (!parentId || children.length === 0) return { usage: true };
			return registerSplit(dir, rootId, parentId, children);
		}
		case "budget": {
			// A misspelt flag must not read as "show me the budget".
			if (rest.some((a) => a.startsWith("--") && !BUDGET_FLAGS.has(a))) return { usage: true };
			const valueOf = (flag, field) => {
				const at = rest.indexOf(flag);
				if (at === -1) return undefined;
				const n = Number(rest[at + 1]);
				if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${field} must be an integer >= 1; got ${rest[at + 1]}`);
				return n;
			};
			const runs = valueOf("--set", "max_runs_per_tree");
			const tokens = valueOf("--set-tokens", "max_tokens_per_tree");
			const minutes = valueOf("--set-runtime", "max_runtime_minutes");
			const confirmUsage = rest.includes("--confirm-usage");
			if (rest.some((a) => BUDGET_FLAGS.has(a))) return changeBudgets(dir, rootId, config, { runs, tokens, minutes, confirmUsage });
			const b = budgetOf(dir, rootId);
			const { tokens: t, runtime: r } = optionalBudgets(loadState(dir, rootId), config);
			const budget = { runs_used: b.runs_used, runs_left: b.runs_left };
			if (t) Object.assign(budget, { tokens_used: t.used, tokens_left: Math.max(0, t.max - t.used), unknown_calls: t.unknown, pending_calls: t.pending });
			if (r) Object.assign(budget, { runtime_minutes_used: Math.floor(r.ms / 60_000), runtime_minutes_left: Math.max(0, Math.ceil(r.maxMinutes - r.ms / 60_000)) });
			return { budget, exit: b.exhausted || t?.exhausted || t?.unknown || t?.pending || r?.exhausted ? 3 : 0 };
		}
		default:
			return { usage: true };
	}
}
