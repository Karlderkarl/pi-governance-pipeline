// validate.mjs — generation-time and start-time validation of the contract.
//
// Runtime is too late: a correlated reviewer set only shows up as bad
// reviews, never as an error. Errors refuse the run (exit 2); warnings name
// configurations that are legal but defeat the design.

import { BUDGET_ALIASES, REVIEWERS, ROLES, eachMappedRole, modelIdentity, modelRef, thinkingRef, THINKING_LEVELS, usesAlias, vendorOf } from "./parse.mjs";
import { manufacturerOf, sameModel } from "./vendor.mjs";

const SEVERITIES = new Set(["critical", "high", "medium", "low"]);

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const present = (v) => v !== undefined;

// A known field with the wrong type is a mistake, not absence: `implement:
// sonnet` would otherwise run the default model, and `no_self_review: "true"`
// would count as on for the validator and off for the loop (which compares
// `=== true`). Checked on the parsed YAML before defaults are merged in, so a
// value that exists but is unusable cannot masquerade as a missing one.
function typeErrors(raw, errors) {
	if (!isMap(raw)) return;
	const bad = (field, expected, v) => errors.push(`AGENTS.md ${field} must be ${expected}; got ${JSON.stringify(v)}`);
	if (present(raw.models) && !isMap(raw.models)) return bad("models", "a map of roles", raw.models);
	const m = raw.models ?? {};
	for (const role of ROLES) {
		if (present(m[role]) && !isMap(m[role])) bad(`models.${role}`, "a map { provider: <provider>, model: <id> }", m[role]);
	}
	if (present(m.review) && !isMap(m.review)) bad("models.review", "a map of reviewer roles", m.review);
	else {
		for (const r of REVIEWERS) {
			if (present(m.review?.[r]) && !isMap(m.review[r])) bad(`models.review.${r}`, "a map { provider: <provider>, model: <id> }", m.review[r]);
		}
	}
	if (present(m.constraints) && !isMap(m.constraints)) bad("models.constraints", "a map", m.constraints);
	else if (present(m.constraints?.no_self_review) && typeof m.constraints.no_self_review !== "boolean") {
		bad("models.constraints.no_self_review", "true or false, unquoted", m.constraints.no_self_review);
	}
	if (present(raw.budgets) && !isMap(raw.budgets)) bad("budgets", "a map of integer fields", raw.budgets);
	if (present(raw.review) && !isMap(raw.review)) bad("review", "a map with blocking_severities and followup_severities", raw.review);
}

export function validate(config, source = {}, env = process.env) {
	const errors = [];
	const warnings = [];
	const m = config.models ?? {};

	const version = config.contract_version;
	if (version !== 1 && version !== 2) {
		errors.push(`AGENTS.md contract_version must be 1 or 2; got ${JSON.stringify(version)}`);
	}
	for (const d of source.decisions ?? []) {
		errors.push(`AGENTS.md ${d.path} still carries the marker [${d.marker}]; decide it in /govern before the pipeline can run`);
	}
	typeErrors(source.raw ?? config, errors);

	const impl = modelRef(m.implement);
	const master = modelRef(m.implement_master);
	// Compared by the model they name: an aggregator prefix or a thinking
	// level does not make a second model.
	const same = (a, b) => Boolean(a && b) && modelIdentity(a) === modelIdentity(b);
	// Model diversity is a recommendation, not a requirement: a project with
	// access to one model must still be able to run. Warn, never refuse.
	if (same(impl, master) || sameModel(m.implement, m.implement_master)) {
		warnings.push(`AGENTS.md models.implement_master (${master}) equals models.implement; escalation only retries with the same model — a different model is recommended`);
	}
	const providers = new Set();
	let mappedReviewerCount = 0;
	for (const r of REVIEWERS) {
		const entry = m.review?.[r];
		if (!entry || typeof entry !== "object" || !entry.model) continue;
		mappedReviewerCount++;
		const provider = entry.provider;
		if (typeof provider !== "string" || provider === "") {
			// Without a provider the diversity set and no_self_review identity
			// are both guessing. Name the role so the operator can fill it in.
			errors.push(
				`AGENTS.md models.review.${r} has a model but no provider; reviewers must name a provider so diversity and no_self_review can compare them`,
			);
			continue;
		}
		// The vendor, not the route: openrouter/google/x and openrouter/anthropic/y
		// are two providers' models behind one API, and a claude model is
		// Anthropic's on Bedrock too. The route only stands in for an id whose
		// maker is unknown; doctor says so, see panelDiversity().
		providers.add(manufacturerOf(entry) ?? vendorOf(modelRef(entry)) ?? provider);
	}
	if (mappedReviewerCount === 1) {
		// One mapped reviewer is one provider by construction; naming the
		// provider would send the operator after the wrong fix.
		warnings.push(
			"AGENTS.md maps only one models.review.* role; at least two mapped reviewers on two providers are recommended",
		);
	} else if (providers.size === 1) {
		warnings.push(
			`AGENTS.md models.review.* uses a single provider (${[...providers][0]}); reviewers spanning at least two are recommended, since one vendor's models tend to share blind spots`,
		);
	}

	const b = config.budgets;
	// The loader normalised the names; messages use the one the author wrote.
	const written = isMap(source.raw?.budgets) ? source.raw.budgets : {};
	for (const [alias, name] of Object.entries(BUDGET_ALIASES)) {
		if (Object.hasOwn(written, alias) && Object.hasOwn(written, name)) {
			errors.push(`AGENTS.md budgets sets both ${name} and its deprecated name ${alias}; they are one setting — remove ${alias}`);
		}
	}
	const implementField = usesAlias(written, "max_attempts_controller") ? "max_attempts_controller" : "max_attempts_implement";
	const requireInt = (field, v, min) => {
		if (!Number.isInteger(v) || v < min) {
			errors.push(`AGENTS.md budgets.${field} must be an integer >= ${min}; got ${JSON.stringify(v)}`);
			return false;
		}
		return true;
	};
	const implementOk = requireInt(implementField, b.max_attempts_implement, 1);
	const masterOk = requireInt("max_attempts_master", b.max_attempts_master, 1);
	const treeOk = requireInt("max_runs_per_tree", b.max_runs_per_tree, 1);
	const splitOk = requireInt("max_split_depth", b.max_split_depth, 0);
	// No default, so a written key is a limit somebody wanted: an empty or
	// unusable value is refused instead of running without one.
	for (const field of ["max_tokens_per_tree", "max_runtime_minutes"]) if (Object.hasOwn(b, field)) requireInt(field, b[field], 1);
	if (implementOk && masterOk && treeOk && b.max_runs_per_tree < b.max_attempts_implement + b.max_attempts_master) {
		errors.push(
			`AGENTS.md budgets.max_runs_per_tree (${b.max_runs_per_tree}) is below ${implementField} + max_attempts_master (${b.max_attempts_implement + b.max_attempts_master}); no issue could ever finish`,
		);
	}
	if (splitOk && b.max_split_depth > 1 && env.PIPELINE_ALLOW_DEEP_SPLIT !== "1") {
		errors.push(
			`AGENTS.md budgets.max_split_depth is ${b.max_split_depth}; depth above 1 grows exponentially. Set PIPELINE_ALLOW_DEEP_SPLIT=1 to override deliberately`,
		);
	}

	const requireSeverityList = (field, v) => {
		if (!Array.isArray(v)) {
			errors.push(
				`AGENTS.md ${field} must be an array of severity strings (critical, high, medium, low); got ${JSON.stringify(v)}. Write [critical, high] or a block sequence`,
			);
			return;
		}
		for (const item of v) {
			if (!SEVERITIES.has(String(item).toLowerCase())) {
				errors.push(`AGENTS.md ${field} contains unknown severity (${item}); expected critical, high, medium, low`);
			}
		}
	};
	requireSeverityList("review.blocking_severities", config.review.blocking_severities);
	requireSeverityList("review.followup_severities", config.review.followup_severities);
	// The two lists must partition the four severities. gate.mjs blocks on an
	// unlisted known severity, but the operator should learn that here, not
	// from a blocked run whose gate JSON names a severity nobody configured.
	if (Array.isArray(config.review.blocking_severities) && Array.isArray(config.review.followup_severities)) {
		const norm = (list) => list.map((s) => String(s).toLowerCase());
		const bl = norm(config.review.blocking_severities);
		const fl = norm(config.review.followup_severities);
		const missing = [...SEVERITIES].filter((s) => !bl.includes(s) && !fl.includes(s));
		if (missing.length > 0) {
			errors.push(
				`AGENTS.md review.blocking_severities and review.followup_severities together must cover critical, high, medium, low; missing: ${missing.join(", ")} — a finding at an unlisted severity is neither blocking nor a follow-up`,
			);
		}
		const both = bl.filter((s) => fl.includes(s));
		if (both.length > 0) {
			warnings.push(`AGENTS.md review lists ${both.join(", ")} as both blocking and follow-up; blocking wins at the gate`);
		}
	}

	eachMappedRole(m, (path, entry) => {
		// A role that is written down but names no model would run the default
		// model as if it were unmapped — silently, and with `provider` looking
		// like a complete entry. Absence is the documented default; a half
		// entry is a mistake.
		if (!entry.model) {
			errors.push(`AGENTS.md models.${path} is mapped but has no model; write { provider: <provider>, model: <id> } or remove the role`);
			return;
		}
		// Presence is not enough. modelRef() interpolates these two fields into
		// `provider/model`, so a nested map or a number reaches the harness as
		// `anthropic/[object Object]` — routing that validates, passes doctor,
		// and only fails at the first model call, two attempts of tree budget
		// later. The reviewer roles have required a string provider since 1.2.0;
		// every other role was left out. An unquoted `model: 4.5` lands here too
		// (YAML reads it as a float), which is why the message says to quote it.
		for (const [field, value] of [["model", entry.model], ["provider", entry.provider]]) {
			if (field === "provider" && value === undefined) continue;
			if (typeof value !== "string" || value.trim() === "") {
				errors.push(
					`AGENTS.md models.${path}.${field} must be a non-empty string; got ${JSON.stringify(value)} — quote the value if it looks like a number`,
				);
			}
		}
		const thinking = thinkingRef(entry);
		if (!thinking) return;
		if (!THINKING_LEVELS.has(thinking)) {
			errors.push(
				`AGENTS.md models.${path}.thinking (${thinking}) is not a pi thinking level (off, minimal, low, medium, high, xhigh, max)`,
			);
		}
	});

	// ---- v2 fields: issues and gates -------------------------------------
	validateIssues(config, errors, warnings);
	validateGates(config, errors, warnings);

	// Warnings: legal configurations that defeat the point of the design.
	const masterReview = modelRef(m.master_review);
	if (same(master, masterReview)) {
		warnings.push(
			`AGENTS.md models.master_review (${masterReview}) equals models.implement_master; the escalated model would review its own work`,
		);
	}
	// A models: block that only carries constraints is not a routing map:
	// every role still runs the default, and the operator asked for a map.
	if (source.hadModelsBlock) {
		let mapped = 0;
		eachMappedRole(m, () => {
			mapped++;
		});
		if (mapped === 0) {
			warnings.push(
				"AGENTS.md has a `models:` block but no role is mapped; every role runs the default model — a constraints-only block is not a routing map",
			);
		}
	}
	const noSelfReview = m.constraints?.no_self_review ?? true;
	const mappedReviewers = REVIEWERS.filter((r) => modelRef(m.review?.[r]));
	// An unmapped review role runs pi's default model, and so does an unmapped
	// implement role. no_self_review compares refs; two unset roles never
	// collide, and a mapped implement never equals the string "default" either.
	// With fewer than two mapped reviewers the gate may approve a self-review.
	// Model diversity is a recommendation, so this warns even when
	// no_self_review is written down; it never refuses the run.
	if (noSelfReview && mappedReviewers.length < 2) {
		warnings.push(
			`AGENTS.md maps ${mappedReviewers.length} of ${REVIEWERS.length} models.review.* roles; the rest run the default model, as does an unmapped models.implement. no_self_review cannot drop a reviewer it cannot tell apart from the implementer, so the gate may approve a diff that reviewed itself. Mapping at least two models.review.* roles is recommended.`,
		);
	}
	if (noSelfReview) {
		for (const r of REVIEWERS) {
			const reviewer = modelRef(m.review?.[r]);
			if (!reviewer) continue;
			if (same(reviewer, impl)) {
				warnings.push(
					`AGENTS.md models.review.${r} (${reviewer}) equals models.implement; no_self_review drops it at run time, leaving fewer reviewers`,
				);
			}
			// The dangerous direction: the reviewer runs on the implement path's
			// attempts and is dropped exactly when the master path starts — its
			// last verdict would otherwise linger and deadlock the issue.
			if (same(reviewer, master)) {
				warnings.push(
					`AGENTS.md models.review.${r} (${reviewer}) equals models.implement_master; no_self_review drops it on the escalated path, where a lingering verdict would deadlock the issue`,
				);
			}
		}
		// Panel floor: one surviving reviewer is no independent check, and the
		// runtime gate blocks below two. Warn at generation time, not mid-run.
		for (const [label, implModel] of [
			["implement", impl],
			["implement_master", master],
		]) {
			if (!implModel) continue;
			const collisions = REVIEWERS.filter((r) => same(modelRef(m.review?.[r]), implModel)).length;
			if (collisions > REVIEWERS.length - 2) {
				warnings.push(
					`AGENTS.md: ${collisions} of ${REVIEWERS.length} reviewers equal models.${label} (${implModel}); dropping them would leave fewer than MIN_REVIEWERS on that path, so they review that path's diffs anyway and independence is not verified there — other reviewer models are recommended`,
				);
			}
		}
	}
	return { errors, warnings };
}

function validateIssues(config, errors, warnings) {
	const issues = config.issues;
	const v2 = config.contract_version === 2;
	if (issues === null || issues === undefined) {
		if (v2) errors.push("AGENTS.md issues.source is required in contract version 2 (a tasks.md path, or { command: ... })");
		return;
	}
	if (typeof issues !== "object" || Array.isArray(issues)) {
		errors.push(`AGENTS.md issues must be a map with a source field; got ${JSON.stringify(issues)}`);
		return;
	}
	const src = issues.source;
	if (src === null || src === undefined || src === "") {
		errors.push("AGENTS.md issues.source is missing; write a tasks.md path or { command: \"...\" }");
		return;
	}
	if (typeof src === "string") {
		// A file outside the repository is not committed with approved work
		// and does not travel with the project. Legal, but rarely meant.
		if (/^([A-Za-z]:)?[\\/]/.test(src) || src.split(/[\\/]/).includes("..")) {
			warnings.push(`AGENTS.md issues.source (${src}) points outside the repository; it will not be committed with approved work`);
		}
		return;
	}
	if (typeof src === "object" && !Array.isArray(src)) {
		if (typeof src.command !== "string" || src.command.trim() === "") {
			errors.push("AGENTS.md issues.source.command must be a non-empty command string");
		}
		if (src.trust !== undefined && src.trust !== "external" && src.trust !== "internal") {
			errors.push(`AGENTS.md issues.source.trust must be external or internal; got ${JSON.stringify(src.trust)}`);
		}
		return;
	}
	errors.push(`AGENTS.md issues.source must be a path string or a { command: ... } map; got ${JSON.stringify(src)}`);
}

function validateGates(config, errors, warnings) {
	const gates = config.gates;
	const v2 = config.contract_version === 2;
	if (gates === null || gates === undefined) {
		if (v2) {
			errors.push(
				"AGENTS.md gates is required in contract version 2; list the deterministic gates (lint, test, ...) or write `gates: []` to run without one on purpose",
			);
		}
		return;
	}
	if (!Array.isArray(gates)) {
		errors.push(`AGENTS.md gates must be a list of { name, run } entries; got ${JSON.stringify(gates)}`);
		return;
	}
	const names = new Set();
	gates.forEach((g, i) => {
		if (!g || typeof g !== "object" || Array.isArray(g)) {
			errors.push(`AGENTS.md gates[${i}] must be a { name, run } map; got ${JSON.stringify(g)}`);
			return;
		}
		if (typeof g.name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(g.name)) {
			errors.push(`AGENTS.md gates[${i}].name must be a short identifier (letters, digits, _ . -); got ${JSON.stringify(g.name)}`);
		} else if (names.has(g.name)) {
			errors.push(`AGENTS.md gates[${i}].name (${g.name}) is used twice`);
		} else names.add(g.name);
		if (typeof g.run !== "string" || g.run.trim() === "") {
			errors.push(`AGENTS.md gates[${i}].run must be a non-empty shell command; got ${JSON.stringify(g.run)}`);
		}
	});
	if (v2 && gates.length === 0) {
		warnings.push("AGENTS.md gates is empty on purpose; model review is the only gate for every run");
	}
}
