// pi.mjs — the pi harness: one role, one `pi -p` process, one fresh context.
//
// Flags per isolation class (pi 0.85):
//   all          -p --no-session      one pi -p is one session file; a 55-call issue
//                                     would otherwise leave 55 sessions
//   reviewer     -nc -t read,grep,find,ls --no-approve -ne -ns -np
//                -nc keeps AGENTS.md out (panel size, roles, implementer model).
//                --no-approve keeps .pi/APPEND_SYSTEM.md out: -nc only drops
//                context files, and SYSTEM.md is trust-gated, so --approve or a
//                saved trust decision would put it back. -ne -ns -np drop
//                extension, skill and prompt-template discovery, global ones
//                included: an extension may register a tool under a built-in
//                name or inject context before the agent starts.
//   research     -t read,grep,find,ls --no-approve -ne -ns -np
//                                     no extension can override a read tool or
//                                     run hooks, including under saved trust
//   judge        --no-tools --no-approve -ne -ns -np
//                                     the diff is inline after per-file truncation;
//                                     the verdict must not be reachable from a
//                                     project extension or .pi/APPEND_SYSTEM.md,
//                                     so judges get the reviewers' trust and
//                                     discovery flags (AGENTS.md stays loaded)
//   non-implementers also get explicit empty --system-prompt and
//                --append-system-prompt values. Pi then uses its built-in base
//                prompt without discovering global or project SYSTEM.md files.
//                Auth, model configuration and provider selection stay available.
//   with a token budget: pi's JSON mode, the only one that reports usage. The
//                                     answer is read from the events exactly as
//                                     text mode prints it
//   implementer  (all tools)           the only class that gets --approve, and
//                                     only after the startup gate
//
// The prompt goes in on stdin: interpolating it onto argv exceeds macOS
// ARG_MAX once the master sees the diff plus every reviewer JSON.

import { resolveCommand, spawnCapture } from "../util/exec.mjs";

export const BINARY = "pi";
export const READ_ONLY_TOOLS = "read,grep,find,ls";

export function resolve(env = process.env) {
	return resolveCommand(BINARY, env.PIPELINE_PI_BIN, env);
}

export function buildArgs({ isolation, model, trusted, usage = false }) {
	const args = ["-p", "--no-session"];
	if (usage) args.push("--mode", "json");
	switch (isolation) {
		case "reviewer":
			args.push("-nc", "-t", READ_ONLY_TOOLS, "--no-approve", "-ne", "-ns", "-np");
			break;
		case "research":
			args.push("-t", READ_ONLY_TOOLS, "--no-approve", "-ne", "-ns", "-np");
			break;
		case "judge":
			args.push("--no-tools", "--no-approve", "-ne", "-ns", "-np");
			break;
		default:
			break;
	}
	if (["reviewer", "research", "judge"].includes(isolation)) {
		args.push("--system-prompt", "", "--append-system-prompt", "");
	}
	// Only the implementer is ever trusted. Reviewers and judges say
	// --no-approve explicitly rather than relying on the absence of --approve;
	// research is read-only and needs no project tooling either.
	if (trusted && isolation === "implementer") args.push("--approve");
	if (model && model !== "default") args.push("--model", model);
	return args;
}

// The resolved spec is passed through whole: a .cmd shim carries the script
// path in `cmdScript`, and dropping it would launch a bare cmd.exe.
export function launch(resolved, args, { promptText, cwd, env, timeoutMs }) {
	return spawnCapture({ ...resolved, args: [...resolved.args, ...args] }, { stdin: promptText, cwd, env, timeoutMs });
}

// pi -p prints the answer; that text is the role's output. With a usage report
// asked for, stdout is an event stream that opens with a session header.
export function parseOutput(result) {
	const text = result.stdout.toString("utf8");
	if (!/^\s*\{"type":"session"/.test(text)) return { text };
	return readEvents(text);
}

// The last message, as text mode prints it, and the tokens of every model
// request in the stream. Each request is counted at its message_end only:
// message_update, turn_end and agent_end repeat the same numbers.
function readEvents(text) {
	const usage = { input: 0, output: 0, complete: true };
	let requests = 0;
	let open = false;
	let last = null;
	const count = (u) => {
		requests++;
		const total = u?.totalTokens;
		const output = u?.output;
		// pi starts every message at zeros, so zeros mean "not reported". The
		// total covers fresh input, cache reads and writes, and output;
		// reasoning is part of output. A request has input and gets output, so a
		// report with only one of them is no report of the other.
		if (!Number.isSafeInteger(total) || !Number.isSafeInteger(output) || output < 0 || output > total) {
			usage.complete = false;
			return;
		}
		usage.input += total - output;
		usage.output += output;
		if (output === 0 || output === total) usage.complete = false;
	};
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			usage.complete = false; // it may have been the one that carried usage
			continue;
		}
		const assistant = event?.message?.role === "assistant";
		if (event?.type === "message_start" && assistant) open = true;
		else if (event?.type === "message_end") {
			last = event.message;
			if (assistant) {
				open = false;
				count(last.usage);
				// Broken off: what it reported until then is not the final number.
				if (last.stopReason === "error" || last.stopReason === "aborted") usage.complete = false;
			}
		} else if (event?.type === "compaction_end" && (event.result || event.errorMessage || event.aborted)) count(event.result?.usage);
		// A repeated summary request: the one before it failed without a report.
		else if (event?.type === "summarization_retry_attempt_start") usage.complete = false;
	}
	if (open || requests === 0) usage.complete = false;
	if (last?.role !== "assistant") return { text: "", usage };
	// JSON mode exits 0 where text mode reports a failed request and exits 1.
	// A truncated answer fails here for every pi version; older ones exit 0.
	if (last.stopReason === "error" || last.stopReason === "aborted") return { text: "", usage, failure: last.errorMessage || `Request ${last.stopReason}` };
	const answer = (Array.isArray(last.content) ? last.content : []).filter((c) => c?.type === "text").map((c) => `${c.text}\n`).join("");
	if (last.stopReason === "length") return { text: answer, usage, failure: "Response was truncated: the model reached its output token limit." };
	return { text: answer, usage };
}
