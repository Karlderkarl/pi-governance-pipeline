// budget.mjs — the optional token and runtime budgets around every model call.
//
// Checked before a call, never during one: a call that is running may take the
// tree over its limit, and after it no new one starts. Calls are reserved in
// the state file before they start and settled together when they are done,
// because the state may not change while a role runs (guardControl), and
// because a killed engine must leave a trace of what it had started.

import { fileURLToPath } from "node:url";
import { addRuntime, loadState, openBudgets, optionalBudgets, readAllStates, reserveCalls, settleCalls } from "../state/store.mjs";

const FACADE = fileURLToPath(new URL("../governance.mjs", import.meta.url));

// kind "exhausted" ends the issue like the tree budget does; "unknown" pauses
// the run with the work retained.
export class BudgetStop extends Error {
	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

// Whether a token budget is set, and with it whether roles must report usage.
export const countsTokens = (ctx) => ctx.config.budgets.max_tokens_per_tree !== undefined;

// Active time of one tree, from here until stopClock. Only a running engine
// has a clock, so the time between two runs is never in it.
export function startClock(ctx, root) {
	openBudgets(ctx.pipelineDir, root, ctx.config);
	if (ctx.clock || loadState(ctx.pipelineDir, root).runtime_ms === undefined) return;
	ctx.clock = { root, last: ctx.now(), onExit: () => tick(ctx) };
	// Ctrl-C ends the engine through process.exit; the step it interrupts was
	// active time too. A hard kill loses the time of that step.
	process.on("exit", ctx.clock.onExit);
}

function tick(ctx) {
	if (!ctx.clock) return;
	const now = ctx.now();
	const ms = Math.max(0, Math.round(now - ctx.clock.last));
	ctx.clock.last = now;
	if (ms > 0) addRuntime(ctx.pipelineDir, ctx.clock.root, ms);
}

export function stopClock(ctx) {
	if (!ctx.clock) return;
	process.off("exit", ctx.clock.onExit);
	try {
		tick(ctx);
	} catch (error) {
		// Often on the way out of another failure, which must stay the one reported.
		ctx.warn(`warning: the active time of ${ctx.clock.root} could not be recorded (${error.message})`);
	}
	ctx.clock = null;
}

const commandFor = (root, flag) => `node "${FACADE}" state budget .pipeline ${root} ${flag}`;

// Unknown usage pauses the run, not only its tree: an issue whose last call was
// the unknown one is finished, and the next issue belongs to another tree. Null,
// or why no issue of `root` may start. Its own tree is left to checkBudgets. A
// pending call in any other tree was started by an engine that is gone.
export function unknownElsewhere(ctx, root) {
	if (!countsTokens(ctx)) return null;
	const open = Object.entries(readAllStates(ctx.pipelineDir))
		.filter(([id, s]) => id !== root && s.usage)
		.map(([id, s]) => [id, s.usage.unknown_calls - s.usage.confirmed_unknown_calls + s.usage.pending_calls])
		.filter(([, n]) => n > 0);
	if (open.length === 0) return null;
	return {
		reason: `token usage unknown: ${open.map(([id, n]) => `${n} model call(s) of the tree ${id}`).join(", ")} reported no complete usage, and max_tokens_per_tree is set`,
		advice: `Check the provider's own usage page, then accept the gap with ${open.map(([id]) => `\`${commandFor(id, "--confirm-usage")}\``).join(" and ")} or remove budgets.max_tokens_per_tree from the contract, and run again.`,
	};
}

export function checkBudgets(ctx, root) {
	tick(ctx);
	const { tokens, runtime } = optionalBudgets(loadState(ctx.pipelineDir, root), ctx.config);
	const command = (flag) => commandFor(root, flag);
	if (tokens?.exhausted) throw new BudgetStop("exhausted", `Token budget exhausted: the tree ${root} used ${tokens.used} of ${tokens.max} tokens (max_tokens_per_tree). Raise it with \`${command("--set-tokens <n>")}\` and reopen the issue.`);
	if (runtime?.exhausted) throw new BudgetStop("exhausted", `Runtime budget exhausted: the tree ${root} was active for ${Math.floor(runtime.ms / 60_000)} of ${runtime.maxMinutes} minutes (max_runtime_minutes). Raise it with \`${command("--set-runtime <minutes>")}\` and reopen the issue.`);
	if (tokens?.unknown) throw new BudgetStop("unknown", `Token usage unknown: ${tokens.unknown} model call(s) of the tree ${root} reported no complete usage, so max_tokens_per_tree cannot be enforced (${tokens.used} tokens are known). Paused before the next model call; work is retained. Check the provider's own usage page, then accept the gap with \`${command("--confirm-usage")}\` or remove budgets.max_tokens_per_tree from the contract, and run again.`);
}

// Run role launches side by side as one unit of accounting. Returns what
// Promise.allSettled returns.
export async function callModels(ctx, root, launches) {
	reserveCalls(ctx.pipelineDir, root, launches.length);
	const settled = await Promise.allSettled(launches.map((launch) => launch()));
	settleCalls(ctx.pipelineDir, root, settled.map((r) => (r.status === "fulfilled" ? r.value.usage : null)));
	tick(ctx);
	return settled;
}
