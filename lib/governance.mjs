#!/usr/bin/env node
// governance.mjs — command-line facade over lib/contract and lib/state.
// Argument-compatible with the 1.0.x script of the same name, so operators
// and the parity suite can keep calling it:
//
//   node governance.mjs config  <AGENTS.md>              -> merged config as JSON
//   node governance.mjs model   <AGENTS.md> <role.path>  -> "provider/model", "provider/model:thinking", or "default"
//   node governance.mjs models  <AGENTS.md>              -> JSON map of every role to its invoke ref
//   node governance.mjs state init     <dir> <root_id>
//   node governance.mjs state show     <dir> <root_id>
//   node governance.mjs state issue    <dir> <root_id> <issue_id> [status]
//   node governance.mjs state attempt  <dir> <root_id> <issue_id> controller|master
//   node governance.mjs state attempts <dir> <root_id> <issue_id> -> counters + status as JSON
//   node governance.mjs state escalate <dir> <root_id> <issue_id> -> force the master path
//   node governance.mjs state split    <dir> <root_id> <parent_id> <child_id>...
//   node governance.mjs state budget   <dir> <root_id> [--set n] -> exit 0 = budget left, 3 = exhausted
//        [--set-tokens n] [--set-runtime minutes]   raise the optional budgets of the contract
//        [--confirm-usage]                          accept model calls whose token usage is unknown
//
// Exit codes: 0 ok, 1 usage/IO error, 2 contract validation failed, 3 budget exhausted.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RETIRED_ROLES, REVIEWERS, ROLES, readConfig, resolveAllModels, resolveModel, validate } from "./contract/index.mjs";
import { stateCommand } from "./state/store.mjs";

function usage() {
	process.stderr.write(
		[
			"usage:",
			"  governance.mjs config  <AGENTS.md>",
			"  governance.mjs model   <AGENTS.md> <role.path>",
			"  governance.mjs models  <AGENTS.md>",
			"  governance.mjs state init|show|budget <dir> <root_id>",
			"  governance.mjs state budget   <dir> <root_id> --set <n> | --set-tokens <n> | --set-runtime <minutes> | --confirm-usage",
			"  governance.mjs state issue    <dir> <root_id> <issue_id> [status]",
			"  governance.mjs state attempt  <dir> <root_id> <issue_id> controller|master",
			"  governance.mjs state attempts <dir> <root_id> <issue_id>",
			"  governance.mjs state escalate <dir> <root_id> <issue_id>",
			"  governance.mjs state split    <dir> <root_id> <parent_id> <child_id>...",
			"",
			`roles: ${ROLES.join(", ")}, review.${REVIEWERS.join(", review.")}`,
		].join("\n") + "\n",
	);
	process.exit(1);
}

// Warnings from `state` calls are printed once per pipeline directory: the
// loop calls state several times per attempt, and the same text eighteen
// times per issue is noise. Errors stay loud every time.
export function emitValidation(config, source = {}, opts = {}) {
	const { errors, warnings } = validate(config, source);
	const extra = opts.extraWarnings ?? [];
	const allWarnings = [...extra, ...warnings];
	let toPrint = allWarnings;
	const dir = opts.dedupDir;
	if (dir) {
		mkdirSync(dir, { recursive: true });
		const marker = join(dir, ".contract-warning-fingerprint");
		const fingerprint = `${allWarnings.join("\n")}\n`;
		if (existsSync(marker) && readFileSync(marker, "utf8") === fingerprint) {
			toPrint = [];
		} else {
			writeFileSync(marker, fingerprint);
		}
	}
	for (const w of toPrint) {
		const tagged = w.startsWith("contract warning:") || w.startsWith("warning:") ? w : `contract warning: ${w}`;
		process.stderr.write(`${tagged}\n`);
	}
	if (errors.length > 0) {
		for (const e of errors) process.stderr.write(`contract error: ${e}\n`);
		process.exit(2);
	}
}

function main(argv) {
	const [command, ...args] = argv;
	if (!command) usage();
	if (command === "models") {
		const [agentsPath] = args;
		if (!agentsPath) usage();
		const { config, warnings } = readConfig(agentsPath);
		for (const w of warnings) process.stderr.write(`warning: ${w}\n`);
		process.stdout.write(`${JSON.stringify(resolveAllModels(config))}\n`);
		return;
	}
	if (command === "config" || command === "model") {
		const [agentsPath, rolePath] = args;
		if (!agentsPath) usage();
		const source = readConfig(agentsPath);
		for (const w of source.warnings) process.stderr.write(`warning: ${w}\n`);
		if (command === "model") {
			if (!rolePath) usage();
			// A retired role routes nothing; "default" would tell a caller it runs.
			if (Object.hasOwn(RETIRED_ROLES, rolePath)) throw new Error(`role ${rolePath} is no longer run: ${RETIRED_ROLES[rolePath]}`);
			process.stdout.write(`${resolveModel(source.config, rolePath)}\n`);
			return;
		}
		emitValidation(source.config, source);
		process.stdout.write(`${JSON.stringify(source.config, null, 2)}\n`);
		return;
	}
	if (command === "state") {
		// The run reads AGENTS_FILE; the recovery commands must read the same file.
		const source = readConfig(process.env.GOVERNANCE_AGENTS || process.env.AGENTS_FILE || "AGENTS.md");
		const dedupDir = args[1];
		emitValidation(source.config, source, {
			extraWarnings: source.warnings.map((w) => (w.startsWith("warning:") ? w : `warning: ${w}`)),
			dedupDir,
		});
		const result = stateCommand(args, source.config);
		// `true` asks for the help text; a state may carry a `usage` map of its own.
		if (result?.usage === true) usage();
		if (result?.budget) {
			process.stdout.write(`${JSON.stringify(result.budget)}\n`);
			process.exit(result.exit);
		}
		if (result) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}
	usage();
}

try {
	main(process.argv.slice(2));
} catch (error) {
	const contract = error.code === "CONTRACT";
	process.stderr.write(`${contract ? "contract error" : "error"}: ${error.message}\n`);
	process.exit(contract ? 2 : 1);
}
