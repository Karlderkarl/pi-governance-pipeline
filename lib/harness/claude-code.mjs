// claude-code.mjs — the Claude Code harness for roles mapped to Anthropic
// models. Flags checked against `claude --help` of the installed CLI; the
// adapter is exercised against a stub in the test suite and carries no live
// verification in this release. Treat it as experimental.
//
//   all          -p --output-format json        one result object; its `result` is the answer
//   reviewer     --safe-mode --permission-mode dontAsk --tools Read Grep Glob
//                --safe-mode disables CLAUDE.md, skills, plugins, hooks, MCP
//                servers and custom commands: the equivalent of pi's
//                -nc -ne -ns -np --no-approve.
//   research     --permission-mode dontAsk --tools Read Grep Glob
//   judge        --safe-mode --tools ""        no tools; the diff is inline
//   implementer  --permission-mode acceptEdits, or bypassPermissions once the
//                startup gate has passed (the counterpart of pi's --approve)
//
// `provider/model:thinking` is reduced to the model id; Claude Code's own
// settings decide the effort level.

import { resolveCommand, spawnCapture } from "../util/exec.mjs";

export const BINARY = "claude";
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

export function resolve(env = process.env) {
	return resolveCommand(BINARY, env.PIPELINE_CLAUDE_BIN, env);
}

export function modelIdOf(modelRef) {
	if (!modelRef || modelRef === "default") return null;
	let id = modelRef;
	const slash = id.indexOf("/");
	if (slash !== -1) id = id.slice(slash + 1);
	const colon = id.lastIndexOf(":");
	if (colon !== -1) id = id.slice(0, colon);
	return id;
}

export function buildArgs({ isolation, model, trusted }) {
	const args = ["-p", "--output-format", "json"];
	const id = modelIdOf(model);
	if (id) args.push("--model", id);
	// `--tools <tools...>` is variadic: it consumes every following argument
	// until the next flag. The tool list is therefore collected here and
	// appended last, deliberately, rather than relying on it happening to be
	// written last in each branch — a flag added after it would silently be
	// read as a tool name.
	let tools = null;
	switch (isolation) {
		case "reviewer":
			args.push("--safe-mode", "--permission-mode", "dontAsk");
			tools = READ_ONLY_TOOLS;
			break;
		case "research":
			args.push("--permission-mode", "dontAsk");
			tools = READ_ONLY_TOOLS;
			break;
		case "judge":
			args.push("--safe-mode");
			tools = [""]; // "" disables every tool
			break;
		default:
			args.push("--permission-mode", trusted ? "bypassPermissions" : "acceptEdits");
			break;
	}
	if (tools) args.push("--tools", ...tools);
	return args;
}

export function launch(resolved, args, { promptText, cwd, env, timeoutMs }) {
	return spawnCapture({ ...resolved, args: [...resolved.args, ...args] }, { stdin: promptText, cwd, env, timeoutMs });
}

// `--output-format json` prints one object whose `result` is the answer.
// Anything else is passed through verbatim.
export function parseOutput(result) {
	const raw = result.stdout.toString("utf8");
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start === -1 || end <= start) return { text: raw };
	try {
		const obj = JSON.parse(raw.slice(start, end + 1));
		if (obj && typeof obj === "object" && typeof obj.result === "string") return { text: obj.result, ...usageOf(obj) };
	} catch {}
	return { text: raw };
}

// Input (fresh, cache writes, cache reads) and output of every model the
// process used; the per-model breakdown also covers helper models, the plain
// `usage` object is the fallback. Each report must name input and output with
// usable numbers; otherwise what it does name is only a lower bound. Cache
// fields are optional: absent or null means no cache was involved.
function usageOf(obj) {
	const perModel = Object.values(obj.modelUsage ?? {});
	const usage = { input: 0, output: 0, complete: true };
	if (obj.is_error) usage.complete = false;
	for (const u of perModel.length ? perModel : [obj.usage ?? {}]) {
		const sum = { input: 0, output: 0 };
		const named = new Set();
		for (const [field, value] of Object.entries(u ?? {})) {
			const plain = /^(input|output)_?tokens$/i.exec(field)?.[1].toLowerCase();
			const kind = plain ?? (/^cache\w*_?input_?tokens$/i.test(field) ? "input" : null);
			if (!kind || (!plain && value === null)) continue;
			if (Number.isSafeInteger(value) && value >= 0) {
				sum[kind] += value;
				if (plain) named.add(plain);
			} else usage.complete = false;
		}
		if (named.size < 2 || sum.input === 0 || sum.output === 0) usage.complete = false;
		usage.input += sum.input;
		usage.output += sum.output;
	}
	return usage.input + usage.output > 0 ? { usage } : {};
}
